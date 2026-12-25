import { Octokit } from "@octokit/rest";
import { createEmbeddingProvider, type ProviderConfig } from "./embeddings.js";
import { ProviderError } from "./errors.js";
import { RateLimiter } from "./github/rate-limit.js";
import type { RateLimitInfo } from "./types.js";

export interface DoctorCheck {
  name: "embedding";
  status: "pass" | "fail";
  detail: string;
}

const EMBEDDING_PROBE_TEXT = "prism doctor";

/**
 * A server the user runs may load the model before it answers its first request. 180 s is enough for a 4.7 GB
 * model (qwen3-embedding, the largest that init looks for) from a disk that reads 30 MB/s.
 */
const MODEL_LOAD_DEADLINE_MS = 180_000;
/** A hosted API has nothing to load. None documents a limit of its own, so this leaves room for a slow link. */
const HOSTED_DEADLINE_MS = 20_000;
/** Later than fetch's own 10 s limit for a connection, so a dead address is reported without this hint. */
const LOADING_HINT_MS = 15_000;

function embeddingEndpoint({ provider, baseUrl }: ProviderConfig) {
  // the other providers ignore a base URL
  if (provider === "ollama" || (provider === "openai" && baseUrl)) {
    return {
      name: baseUrl || provider,
      mayLoadModel: true,
      deadlineMs: MODEL_LOAD_DEADLINE_MS,
      ifSilent: "Check or restart that server, then try again",
      ifUnreachable: "Check that it is running and that EMBEDDING_BASE_URL is right",
    };
  }
  return {
    name: provider,
    mayLoadModel: false,
    deadlineMs: HOSTED_DEADLINE_MS,
    ifSilent: "Check your internet connection or the provider's status page, then try again",
    ifUnreachable: "Check your internet connection, VPN or proxy",
  };
}

function sanitizedDetail(error: unknown, apiKey?: string): string {
  let value: string;
  if (error && typeof error === "object" && "reason" in error) {
    const reason = String((error as { reason: unknown }).reason);
    const remedy = "remedy" in error ? String((error as { remedy: unknown }).remedy) : "";
    value = remedy ? `${reason}. ${remedy}` : reason;
  } else {
    value = error instanceof Error ? error.message : String(error);
  }
  return apiKey ? value.split(apiKey).join("[REDACTED]") : value;
}

export async function checkEmbeddingReachability(config: ProviderConfig): Promise<DoctorCheck> {
  const { name, mayLoadModel, deadlineMs, ifSilent, ifUnreachable } = embeddingEndpoint(config);
  const limit = `${deadlineMs / 1000} s`;
  const signal = AbortSignal.timeout(deadlineMs);
  const hint = mayLoadModel
    ? setTimeout(
        () => console.warn(`Still waiting for ${name}, it may be loading the model. Giving up after ${limit}`),
        LOADING_HINT_MS,
      )
    : undefined;
  try {
    const embedder = await createEmbeddingProvider({ ...config, signal });
    let actualDimensions = embedder.dimensions;

    // Ollama initialization already performs an embedding request to discover dimensions.
    if (config.provider !== "ollama") {
      const vector = await embedder.embed(EMBEDDING_PROBE_TEXT);
      if (
        !Array.isArray(vector) ||
        vector.length === 0 ||
        vector.length !== embedder.dimensions ||
        !vector.every((value) => typeof value === "number" && Number.isFinite(value))
      ) {
        throw new Error("embedding probe returned an invalid vector");
      }
      actualDimensions = vector.length;
    } else if (!Number.isInteger(actualDimensions) || actualDimensions <= 0) {
      throw new Error("embedding probe returned invalid dimensions");
    }

    return {
      name: "embedding",
      status: "pass",
      detail: `${config.provider} (${config.model}, ${actualDimensions} dims)`,
    };
  } catch (error) {
    let detail = sanitizedDetail(error, config.apiKey);
    if (signal.aborted) {
      detail = `Timed out after ${limit} waiting for ${name}. ${ifSilent}`;
    } else if (error instanceof ProviderError && error.reason === "fetch failed") {
      // all that Node's fetch says about a connection that did not come about or broke
      detail = `Could not reach ${name}. ${ifUnreachable}`;
    }
    return { name: "embedding", status: "fail", detail };
  } finally {
    clearTimeout(hint);
  }
}

/** GitHub ends an API request itself after 10 s, so anything slower is the network. */
const GITHUB_DEADLINE_MS = 10_000;
const QUICK_RETRY_MS = 1_000;
const DROPPED_CONNECTION = ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"];

/**
 * One small read for commands whose user is waiting to hear whether GitHub works. The scan's retry loop sits out
 * outages and rate limits for minutes; this makes one quick second try and then says what is wrong.
 */
export async function probeGitHub(token: string, owner: string, repo: string): Promise<RateLimitInfo> {
  const signal = AbortSignal.timeout(GITHUB_DEADLINE_MS);
  const octokit = new Octokit({ auth: token, request: { signal } });
  const read = () =>
    octokit.pulls.list({ owner, repo, state: "open", sort: "updated", direction: "desc", per_page: 1, page: 1 });
  try {
    const response = await read().catch(async (error) => {
      if (!isWorthASecondTry(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, QUICK_RETRY_MS));
      return read();
    });
    // octokit returns "" instead of an error when the deadline passes while it reads the body, so that ends up here too
    if (!Array.isArray(response.data)) {
      throw new Error(
        "The answer for api.github.com did not come from GitHub. Check for a proxy or a network login page",
      );
    }
    const limiter = new RateLimiter();
    limiter.updateFromHeaders(response.headers as Record<string, string>);
    return limiter.get();
  } catch (error) {
    if (!signal.aborted) throw explainGitHubFailure(error);
    throw new Error(
      `Timed out after ${GITHUB_DEADLINE_MS / 1000} s waiting for api.github.com. ` +
        "Check your internet connection, VPN or proxy, or https://www.githubstatus.com",
    );
  }
}

// octokit gives a request that got no answer the status 500 as well; only a real answer has a response
function isWorthASecondTry(error: any): boolean {
  return error.response ? error.status >= 500 : DROPPED_CONNECTION.includes(error.cause?.cause?.code);
}

function explainGitHubFailure(error: any): Error {
  const { status, response, message } = error;
  if (!response) {
    // a failed connection has the system's error as its inner cause; a request that was never sent has none
    const system = error.cause?.cause;
    if (!system) return error;
    return new Error(
      `Could not reach api.github.com: ${message || system.code}. Check your internet connection, VPN or proxy`,
    );
  }
  if (status >= 500) {
    return new Error(
      `GitHub returned HTTP ${status} after a retry. Check https://www.githubstatus.com and try again later`,
    );
  }
  const { headers } = response;
  const limited = headers["x-ratelimit-remaining"] === "0" || headers["retry-after"] || /rate limit/i.test(message);
  if (status === 429 || (status === 403 && limited)) {
    return new Error(`GitHub rate limit reached. Try again in ${rateLimitWait(headers)}`);
  }
  if (status === 401) {
    return new ProviderError("GitHub", "Authentication failed (401)", "Check your GITHUB_TOKEN", status);
  }
  if (status === 403) {
    return new ProviderError("GitHub", "Token lacks required scopes", "Check the scopes of your GITHUB_TOKEN", status);
  }
  return error;
}

/** GitHub's documented order: retry-after, then the reset of a used-up quota, otherwise at least a minute. */
function rateLimitWait(headers: Record<string, string | undefined>): string {
  const usedUp = headers["x-ratelimit-remaining"] === "0";
  const untilReset = usedUp ? Number(headers["x-ratelimit-reset"]) - Date.now() / 1000 : 0;
  const seconds = Number(headers["retry-after"] ?? untilReset);
  if (!(seconds > 0)) return "a minute";
  return seconds > 120 ? `${Math.ceil(seconds / 60)} min` : `${Math.ceil(seconds)} s`;
}
