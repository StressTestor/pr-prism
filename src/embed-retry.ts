import { classifyFetchError, ProviderError } from "./errors.js";
import { isZeroVector } from "./similarity.js";
import type { EmbeddingProvider } from "./types.js";

/** Waits before a request is sent again while the provider is in trouble, 31 s in total. */
const RETRY_WAITS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
/** Ends the retries early when each request takes long to fail: fetch gives up on a silent server only after 300 s. */
const RETRY_WINDOW_MS = 30_000;

/** Rate limits count per minute: that long is waited when the provider does not say how long. */
const RATE_LIMIT_WINDOW_MS = 60_000;
/** Longest wait as told, without one accepted request in between. */
const MAX_WAIT_AS_TOLD_MS = 10 * RATE_LIMIT_WINDOW_MS;

/** Nothing is wrong with this text. If it fails as well, the items are not to blame. */
const CONTROL = ["hello"];
/** Long enough for Ollama to load its model again. */
const CONTROL_LIMIT_MS = 60_000;

/**
 * What an HTTP status says about the cause. Error texts differ per provider, so they decide nothing.
 * - account: key, credit or model. Every further request gets the same answer.
 * - later: a rate limit, or a provider that says when it is back.
 * - provider: no answer at all, or an error on the provider's side. Likely to pass.
 * - refused: the provider works and does not accept this request. 403 can mean the key, or a text that was flagged.
 * - unusable: the provider answered, but not with one vector per text.
 * No status says "too large": that shows when a batch is still over the rate limit after a full minute.
 */
type Fault = "account" | "later" | "provider" | "refused" | "unusable" | "too large";

/** A 503 with a retry-after: the provider is not ready and says when it will be. */
function saysWhenReady({ statusCode, retryAfterMs }: ProviderError): boolean {
  return statusCode === 503 && retryAfterMs !== undefined;
}

function faultOf(error: ProviderError): Fault {
  const status = error.statusCode;
  if (status === 429 || saysWhenReady(error)) return "later";
  if (status === undefined || status === 408 || status >= 500) return "provider";
  if (status === 401 || status === 402 || status === 404) return "account";
  return status >= 400 ? "refused" : "unusable";
}

type Answer =
  | { vectors: number[][]; fault?: undefined }
  | { vectors?: undefined; fault: Exclude<Fault, "account" | "later">; error: ProviderError };

export interface BatchEmbedderOptions {
  /** Called before every wait with the reason, for a progress line. */
  onWait?: (reason: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Wraps a provider for a scan: sends each batch, and decides by status code what to do when that fails.
 *
 * Rate limits and trouble on the provider's side are waited out, within limits. A batch that alone is over the limit per
 * minute is cut to a size that goes through, and later batches start at that size. Texts are blamed only after a harmless
 * control text went through. The batch is then halved until the bad text is alone, and only that one comes back as the
 * error that refused it. Everything else rejects, with an error that says what to do: no later batch would fare better.
 */
export function createBatchEmbedder(
  embedder: EmbeddingProvider,
  { onWait, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: BatchEmbedderOptions = {},
): (texts: string[]) => Promise<Array<number[] | ProviderError>> {
  let waitedAsToldMs = 0;
  let maxTexts = Number.POSITIVE_INFINITY;
  // Some servers answer a text they cannot embed with a 500. Once that is known, such an error is looked into at once:
  // 31 s of retries in every batch that holds one would add up to hours.
  let textsCauseServerErrors = false;

  /** @returns how long the request has waited now, `soFarMs` included */
  async function waitAsTold(error: ProviderError, soFarMs: number): Promise<number> {
    const asked = error.retryAfterMs ?? RATE_LIMIT_WINDOW_MS;
    // Refused again after the wait it asked for: wait as long as all waits so far, but look again when the minute is over.
    const restOfMinute = soFarMs < RATE_LIMIT_WINDOW_MS ? RATE_LIMIT_WINDOW_MS - soFarMs : RATE_LIMIT_WINDOW_MS;
    const ms = Math.max(asked, 1_000, Math.min(waitedAsToldMs, restOfMinute));
    if (waitedAsToldMs + ms > MAX_WAIT_AS_TOLD_MS) {
      // A long wait is worth passing on. A short one was asked for again and again and did not help.
      throw stopError(
        error,
        asked > RATE_LIMIT_WINDOW_MS
          ? `Try again after ${new Date(Date.now() + asked).toLocaleString()}`
          : `No request was accepted in ${Math.round(waitedAsToldMs / 60_000)} min. Try again in an hour`,
      );
    }
    const why = error.statusCode === 429 ? "Rate limited" : "Provider not ready";
    onWait?.(`${why}, waiting ${Math.ceil(ms / 1000)}s...`);
    await sleep(ms);
    waitedAsToldMs += ms;
    return soFarMs + ms;
  }

  /**
   * One request, repeated while the provider says to come back later. A 503 is waited for one minute, or not at all with
   * `patient` false, and then counts as trouble on the provider's side: the control text shows whether a text causes it.
   */
  async function request(texts: string[], patient = true): Promise<Answer> {
    let waitedMs = 0;
    for (;;) {
      try {
        const answer = embedder.embedBatch(texts);
        const vectors = await (texts === CONTROL ? within(CONTROL_LIMIT_MS, answer) : answer);
        waitedAsToldMs = 0;
        assertUsable(vectors, texts.length);
        return { vectors };
      } catch (caught) {
        const error = asProviderError(caught);
        const fault = faultOf(error);
        if (fault === "account") throw stopError(error);
        if (fault !== "later") return { fault, error };
        const minuteOver = waitedMs >= RATE_LIMIT_WINDOW_MS;
        if (saysWhenReady(error)) {
          if (minuteOver || !patient) return { fault: "provider", error };
        } else if (minuteOver && texts.length > 1) {
          // Nothing went through for a minute, so nothing counts against the limit but this batch. Judging earlier would
          // be wrong with gateways that always ask for a second: single texts would be left for the rest of the scan.
          return { fault: "too large", error };
        }
        waitedMs = await waitAsTold(error, waitedMs);
      }
    }
  }

  async function requestWithRetries(texts: string[]): Promise<Answer> {
    let answer = await request(texts);
    const failingSince = Date.now();
    for (const [i, ms] of RETRY_WAITS_MS.entries()) {
      // A 503 that says when to come back has had its minute already.
      if (answer.fault !== "provider" || saysWhenReady(answer.error)) break;
      if (Date.now() - failingSince > RETRY_WINDOW_MS) break;
      onWait?.(`Error (${answer.error.message.slice(0, 60)}), retry ${i + 1}/${RETRY_WAITS_MS.length}...`);
      await sleep(ms);
      answer = await request(texts);
    }
    return answer;
  }

  async function embedInParts(texts: string[], size: number): Promise<Array<number[] | ProviderError>> {
    const answers: Array<number[] | ProviderError> = [];
    for (let i = 0; i < texts.length; i += size) answers.push(...(await embedBatch(texts.slice(i, i + size))));
    return answers;
  }

  async function embedBatch(texts: string[]): Promise<Array<number[] | ProviderError>> {
    if (texts.length > maxTexts) return embedInParts(texts, maxTexts);
    const half = Math.ceil(texts.length / 2);
    const retried = !textsCauseServerErrors;
    const answer = await (retried ? requestWithRetries(texts) : request(texts, false));
    if (answer.vectors) return answer.vectors;

    const { fault } = answer;
    if (fault === "too large") {
      maxTexts = half;
      return embedInParts(texts, half);
    }
    const waitedAlready = retried && fault === "provider";
    const control = await (waitedAlready ? request(CONTROL, false) : requestWithRetries(CONTROL));
    if (!control.vectors) throw stopError(control.error);
    textsCauseServerErrors ||= fault === "provider";

    if (texts.length === 1) {
      // The provider works, so unless it refused this very text the failure may have been a passing one.
      const again = fault === "refused" ? answer : await request(texts, false);
      return again.vectors ?? [again.error];
    }
    return embedInParts(texts, half);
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
