import { ProviderError } from "../errors.js";
import type { RateLimitInfo } from "../types.js";

/** Why the current call is a retry. Only "transient" retries indicate a request that was too heavy. */
export type RetryReason = "transient" | "rate-limit";

export interface RetryInfo {
  /** Reason the previous attempt failed; undefined on the first attempt. */
  reason?: RetryReason;
}

/** Nothing came back, as when GitHub answers a heavy GraphQL query with HTTP 200 and an empty or cut-off body. */
class EmptyResponseError extends Error {
  constructor() {
    super("API returned empty response");
  }
}

/**
 * How long to wait when GitHub refused a request over a rate limit; undefined for every other error.
 * A refusal is a 429, a 403 that carries retry-after, names the secondary limit or comes with an empty budget, or HTTP
 * 200 with a GraphQL rate-limit error, for which octokit keeps the headers on the error itself.
 */
export function rateLimitWaitSeconds(err: any): number | undefined {
  const headers = err.response?.headers ?? err.headers ?? {};
  const retryAfter = parseInt(headers["retry-after"], 10);
  const budgetIsEmpty = headers["x-ratelimit-remaining"] === "0";
  const refused =
    err.status === 429 ||
    (err.status === 403 && (retryAfter >= 0 || budgetIsEmpty)) ||
    /secondary rate limit/i.test(err.message || "") ||
    (Array.isArray(err.errors) && err.errors.some(isRateLimitError));
  if (!refused) return undefined;
  if (retryAfter >= 0) return retryAfter;

  const resetAt = parseInt(headers["x-ratelimit-reset"], 10);
  if (budgetIsEmpty && resetAt > 0) {
    return Math.max(0, Math.ceil(resetAt - Date.now() / 1000)) + 1;
  }
  return 60;
}

/** GitHub documents RATE_LIMITED and also sends RATE_LIMIT with a code. */
const isRateLimitError = (e: any) =>
  e?.type === "RATE_LIMITED" || e?.type === "RATE_LIMIT" || e?.code === "graphql_rate_limit";

/** Longest wait for a new hourly budget before the first answer. Later there is work to lose, so any wait is worth it. */
const MAX_FIRST_WAIT_SECONDS = 60;

const hourlyBudgetIsEmpty = (err: any) => (err.response?.headers ?? err.headers)?.["x-ratelimit-remaining"] === "0";

/** `hadAnswer` tells whether GitHub has answered anything yet. */
export async function withRetryBackoff<T>(
  fn: (attempt: number, retry: RetryInfo) => Promise<T>,
  getRateLimit?: () => RateLimitInfo,
  sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  hadAnswer: () => boolean = () => true,
): Promise<T> {
  let reason: RetryReason | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const result = await fn(attempt, { reason });
      if (result === undefined || result === null) {
        throw new EmptyResponseError();
      }
      return result;
    } catch (err: any) {
      // 401 Unauthorized — authentication failure: fail immediately, never retry
      if (err.status === 401) {
        throw new ProviderError(
          "GitHub",
          "Authentication failed (401)",
          "Check your GITHUB_TOKEN or generate a new token at https://github.com/settings/tokens",
          401,
        );
      }
      // Refused over a rate limit: wait as long as GitHub says and retry
      const waitSeconds = rateLimitWaitSeconds(err);
      if (waitSeconds !== undefined) {
        if (waitSeconds > MAX_FIRST_WAIT_SECONDS && hourlyBudgetIsEmpty(err) && !hadAnswer()) {
          const resetAt = new Date(Date.now() + waitSeconds * 1000);
          const time = resetAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          throw new ProviderError(
            "GitHub",
            `Hourly API budget used up until ${time}`,
            "Run the command again after that",
            err.status,
          );
        }
        if (attempt === 4) {
          throw new ProviderError(
            "GitHub",
            "Still over the rate limit after 5 tries",
            "Wait a few minutes and run the command again",
            err.status,
          );
        }
        console.warn(`Rate limited${err.status ? ` (${err.status})` : ""}. Waiting ${waitSeconds}s...`);
        await sleepFn(waitSeconds * 1000);
        reason = "rate-limit";
        continue;
      }
      // 403 with rate limit exhausted — wait for reset
      const rl = getRateLimit?.();
      if (err.status === 403 && rl && rl.remaining === 0) {
        const waitMs = Math.max(0, rl.resetAt.getTime() - Date.now()) + 1000;
        console.warn(`Rate limited. Waiting ${Math.ceil(waitMs / 1000)}s until reset...`);
        await sleepFn(waitMs);
        reason = "rate-limit";
        continue;
      }
      // 403 permission error (not rate limit) — fail with actionable message
      if (err.status === 403) {
        throw new ProviderError(
          "GitHub",
          "Token lacks required scopes",
          "Needs `repo` for private repos, `public_repo` for public. Generate at https://github.com/settings/tokens",
          403,
        );
      }
      // Transient errors (500, 502, 503, 504, timeouts, network transport) — retry with backoff
      // A GraphQL query over GitHub's resource limits is one too: the pagers ask for less on the retry
      const errStatus = err.status || err.response?.status;
      const errMsg = err.message || "";
      const isTransient =
        err instanceof EmptyResponseError ||
        errStatus === 500 ||
        errStatus === 502 ||
        errStatus === 503 ||
        errStatus === 504 ||
        errMsg.includes("500") ||
        errMsg.includes("502") ||
        errMsg.includes("503") ||
        errMsg.includes("504") ||
        err.code === "ECONNRESET" ||
        err.code === "ETIMEDOUT" ||
        err.code === "ECONNREFUSED" ||
        err.code === "UND_ERR_CONNECT_TIMEOUT" ||
        err.name === "AbortError" ||
        err.name === "TimeoutError" ||
        /timeout|hang up|reset|resource limits/i.test(errMsg);

      if (attempt < 4 && isTransient) {
        const delay = (attempt + 1) * 5000;
        console.warn(`Transient error (${errStatus || errMsg.slice(0, 40)}). Retrying in ${delay / 1000}s...`);
        await sleepFn(delay);
        reason = "transient";
        continue;
      }
      throw err;
    }
  }
  throw new Error("Max retries exceeded");
}
