import { rateLimitWaitSeconds } from "../retry.js";
import type { GitHubContext } from "../types.js";

/**
 * The same context with a ceiling on requests in flight, shared by everything that uses it.
 *
 * Once GitHub refuses a request over a rate limit, nothing is sent until that request has waited as told, and from
 * then on requests go one at a time. A request that fails for good stops all the others: the caller needs every answer.
 */
export function limitInFlight(context: GitHubContext, max: number): GitHubContext {
  let limit = max;
  let inFlight = 0;
  let refusedAndWaiting = 0;
  let stopped = false;
  let queue: Array<() => void> = [];

  const wakeAll = () => {
    const waiting = queue;
    queue = [];
    for (const resume of waiting) resume();
  };

  const takeTurn = async () => {
    while (!stopped && (refusedAndWaiting > 0 || inFlight >= limit)) {
      await new Promise<void>((resume) => queue.push(resume));
    }
    if (stopped) throw new Error("Stopped because another request failed");
    inFlight++;
  };

  return {
    ...context,
    async withBackoff(fn) {
      let refused = false;
      try {
        return await context.withBackoff(async (attempt, retry) => {
          if (refused) refusedAndWaiting--;
          refused = false;
          await takeTurn();
          try {
            return await fn(attempt, retry);
          } catch (err) {
            if (rateLimitWaitSeconds(err) !== undefined) {
              refused = true;
              refusedAndWaiting++;
              limit = 1;
            }
            throw err;
          } finally {
            inFlight--;
            wakeAll();
          }
        });
      } catch (err) {
        stopped = true;
        wakeAll();
        throw err;
      }
    },
  };
}
