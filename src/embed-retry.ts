import { classifyFetchError, ProviderError } from "./errors.js";
import { isZeroVector } from "./similarity.js";
import type { EmbeddingProvider } from "./types.js";

/** Waits before a request is sent again while the provider is in trouble, 31 s in total. */
const RETRY_WAITS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
/** Ends the retries early when each request takes long to fail: fetch gives up on a silent server only after 300 s. */
const RETRY_WINDOW_MS = 30_000;

const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;
/** Longest wait for a rate limit without one accepted request in between. */
const MAX_RATE_LIMIT_WAIT_MS = 10 * 60_000;

/** Nothing is wrong with this text. If it fails as well, the items are not to blame. */
const CONTROL = ["hello"];
/** Long enough for Ollama to load its model again. */
const CONTROL_LIMIT_MS = 60_000;

/**
 * What an HTTP status says about the cause. Error texts differ per provider, so they decide nothing.
 * - account: key, credit, permission or model. Every further request gets the same answer.
 * - provider: no answer at all, or an error on the provider's side. Likely to pass.
 * - refused: the provider works and does not accept this request.
 * - unusable: the provider answered, but not with one vector per text.
 */
type Fault = "account" | "rate-limit" | "provider" | "refused" | "unusable";

function faultOf(status: number | undefined): Fault {
  if (status === undefined || status === 408 || status >= 500) return "provider";
  if (status === 429) return "rate-limit";
  if (status >= 401 && status <= 404) return "account";
  return status >= 400 ? "refused" : "unusable";
}

type Answer =
  | { vectors: number[][]; fault?: undefined }
  | { vectors?: undefined; fault: Exclude<Fault, "account" | "rate-limit">; error: ProviderError };

export interface BatchEmbedderOptions {
  /** Called before every wait with the reason, for a progress line. */
  onWait?: (reason: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Wraps a provider for a scan: sends each batch, and decides by status code what to do when that fails.
 *
 * Rate limits and trouble on the provider's side are waited out, within limits. Texts are blamed only after a harmless
 * control text went through. The batch is then halved until the bad text is alone, and only that one comes back as null.
 * Everything else rejects, with an error that says what to do: no later batch would fare better.
 */
export function createBatchEmbedder(
  embedder: EmbeddingProvider,
  { onWait, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: BatchEmbedderOptions = {},
): (texts: string[]) => Promise<Array<number[] | null>> {
  let rateLimitWaitedMs = 0;
  // Some servers answer a text they cannot embed with a 500. Once that is known, such an error is looked into at once:
  // 31 s of retries in every batch that holds one would add up to hours.
  let textsCauseServerErrors = false;

  async function waitOutRateLimit(error: ProviderError): Promise<void> {
    const asked = error.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS;
    // Refused again after the wait it asked for: wait as long as all waits so far, up to a minute.
    const ms = Math.max(asked, 1_000, Math.min(rateLimitWaitedMs, DEFAULT_RATE_LIMIT_WAIT_MS));
    if (rateLimitWaitedMs + ms > MAX_RATE_LIMIT_WAIT_MS) {
      // A long wait is worth passing on. A short one was asked for again and again and did not help.
      throw stopError(
        error,
        asked > DEFAULT_RATE_LIMIT_WAIT_MS
          ? `Try again after ${new Date(Date.now() + asked).toLocaleString()}`
          : `No request was accepted in ${Math.round(rateLimitWaitedMs / 60_000)} min. Try again in an hour. If it stops ` +
              "at the same place again, one batch may be over the limit: lower batch_size in prism.config.yaml",
      );
    }
    onWait?.(`Rate limited, waiting ${Math.ceil(ms / 1000)}s...`);
    await sleep(ms);
    rateLimitWaitedMs += ms;
  }

  /** One request, repeated only while the provider answers 429. */
  async function request(texts: string[]): Promise<Answer> {
    for (;;) {
      try {
        const answer = embedder.embedBatch(texts);
        const vectors = await (texts === CONTROL ? within(CONTROL_LIMIT_MS, answer) : answer);
        rateLimitWaitedMs = 0;
        assertUsable(vectors, texts.length);
        return { vectors };
      } catch (caught) {
        const error = asProviderError(caught);
        const fault = faultOf(error.statusCode);
        if (fault === "account") throw stopError(error);
        if (fault !== "rate-limit") return { fault, error };
        await waitOutRateLimit(error);
      }
    }
  }

  async function requestWithRetries(texts: string[]): Promise<Answer> {
    let answer = await request(texts);
    const failingSince = Date.now();
    for (const [i, ms] of RETRY_WAITS_MS.entries()) {
      if (answer.fault !== "provider" || Date.now() - failingSince > RETRY_WINDOW_MS) break;
      onWait?.(`Error (${answer.error.message.slice(0, 60)}), retry ${i + 1}/${RETRY_WAITS_MS.length}...`);
      await sleep(ms);
      answer = await request(texts);
    }
    return answer;
  }

  async function embedBatch(texts: string[]): Promise<Array<number[] | null>> {
    const retried = !textsCauseServerErrors;
    const answer = await (retried ? requestWithRetries(texts) : request(texts));
    if (answer.vectors) return answer.vectors;

    const { fault } = answer;
    const waitedAlready = retried && fault === "provider";
    const control = await (waitedAlready ? request(CONTROL) : requestWithRetries(CONTROL));
    if (!control.vectors) throw stopError(control.error);
    textsCauseServerErrors ||= fault === "provider";

    if (texts.length === 1) {
      // The provider works, so unless it refused this very text the failure may have been a passing one.
      const again = fault === "refused" ? answer : await request(texts);
      return again.vectors ?? [null];
    }
    const half = Math.ceil(texts.length / 2);
    return [...(await embedBatch(texts.slice(0, half))), ...(await embedBatch(texts.slice(half)))];
  }

  return embedBatch;
}

/** Ends the scan. The provider's own error stays reachable as the cause. */
function stopError(error: ProviderError, advice = error.remedy): Error {
  return new Error(`${error.message}. ${advice}`, { cause: error });
}

function unusableAnswer(reason: string): ProviderError {
  return new ProviderError("Embedding provider", reason, "Check the API base URL and that the model embeds text", 200);
}

/** Not every provider class checks its answers. An all-zero vector would be stored, and match nothing. */
function assertUsable(vectors: number[][], count: number): void {
  if (vectors.length !== count) throw unusableAnswer(`Returned ${vectors.length} vectors for ${count} texts`);
  if (vectors.some((vector) => !vector || isZeroVector(vector))) throw unusableAnswer("Returned an all-zero vector");
}

/** Provider classes let some errors through as they are: a lost connection, or a body that is not JSON. */
function asProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof SyntaxError) return unusableAnswer(`Answer is not JSON (${error.message})`);
  return classifyFetchError("Embedding provider", error);
}

/** Rejects when there is no answer in time. The request itself is not cancelled. */
function within<T>(ms: number, answer: Promise<T>): Promise<T> {
  const limit = AbortSignal.timeout(ms);
  const silence = new Promise<never>((_, reject) => {
    limit.addEventListener("abort", () =>
      reject(
        new ProviderError(
          "Embedding provider",
          `No answer to a one-word test within ${ms / 1000} s`,
          "Check that it is running and reachable",
        ),
      ),
    );
  });
  return Promise.race([answer, silence]);
}
