import { ProviderError } from "../../errors.js";
import type { GitHubContext } from "../types.js";
import { AUTHOR_MERGE_COUNT_QUERY, mergeCountsRequest, searchAlias } from "./queries.js";

/** GitHub runs the searches of a request one after another, about 60 ms each, and cuts it off after 10 s. */
const AUTHORS_PER_REQUEST = 25;
const MAX_BATCHES_AT_ONCE = 2;
/** Requests in a row without a result before the other authors are given up: about a minute of waiting in an outage. */
const MAX_REQUESTS_WITHOUT_RESULT = 12;

function mergedPRsBy(context: GitHubContext, author: string): string {
  return `repo:${context.owner}/${context.repo} type:pr author:${author} is:merged`;
}

function halves(authors: string[]): [string[], string[]] {
  const middle = Math.ceil(authors.length / 2);
  return [authors.slice(0, middle), authors.slice(middle)];
}

export async function getAuthorMergeCountGraphQL(context: GitHubContext, author: string): Promise<number> {
  try {
    const result: any = await context.withBackoff(() =>
      context.octokit.graphql(AUTHOR_MERGE_COUNT_QUERY, {
        q: mergedPRsBy(context, author),
      }),
    );
    context.rateLimiter.updateFromGraphQL((result as any).extensions);
    return result.search.issueCount;
  } catch {
    return 0;
  }
}

/**
 * Merged PR counts for many authors, in the order given. An author whose lookup failed is
 * left out, so that a caller can tell a failure from a real 0.
 */
export async function getAuthorMergeCountsGraphQL(
  context: GitHubContext,
  authors: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const queue: string[][] = [];
  for (let i = 0; i < authors.length; i += AUTHORS_PER_REQUEST) queue.push(authors.slice(i, i + AUTHORS_PER_REQUEST));
  const running = new Set<Promise<void>>();
  let withoutResult = 0;
  let stopped = false;

  // A failed batch puts authors back in the queue. Of two plain workers one would be gone by then,
  // and an outage would take twice as long, so this runs again whenever there is more to send.
  const sendQueued = (): void => {
    while (!stopped && queue.length > 0 && running.size < MAX_BATCHES_AT_ONCE) {
      const sent: Promise<void> = fetchBatch(queue.shift()!).finally(() => {
        running.delete(sent);
        sendQueued();
      });
      running.add(sent);
    }
  };

  // Keeps its slot while withBackoff waits, so that a rate limit holds up the queue as well
  const fetchBatch = async (batch: string[]): Promise<void> => {
    let asked = batch;
    try {
      const result: any = await context.withBackoff(async (_attempt, retry) => {
        if (withoutResult >= MAX_REQUESTS_WITHOUT_RESULT) {
          stopped = true;
          throw new Error("Author lookups stopped, GitHub returns no results");
        }
        // As for pages of PRs, only a transient failure (502/504, timeout) says the request was too heavy
        if (retry?.reason === "transient" && asked.length > 1) {
          const [first, second] = halves(asked);
          asked = first;
          queue.push(second);
          sendQueued();
        }
        withoutResult++;
        return context.octokit.graphql(...mergeCountsRequest(asked.map((author) => mergedPRsBy(context, author))));
      });
      withoutResult = 0;
      context.rateLimiter.updateFromGraphQL(result.extensions);
      asked.forEach((author, i) => {
        const count = result[searchAlias(i)]?.issueCount;
        if (typeof count === "number") counts.set(author, count);
      });
    } catch (err: any) {
      // A refused token or a rate limit hits every request alike, so send no more of them.
      // A 429 that never clears leaves withBackoff as a plain "Max retries exceeded", without its status.
      const limited = err.errors?.some((e: any) => e.type === "RATE_LIMITED") || err.message === "Max retries exceeded";
      if (err instanceof ProviderError || limited) {
        stopped = true;
        return;
      }
      // One failing search costs the whole batch its answers. GitHub names it in the error path.
      const rest = asked.filter((_, i) => !err.errors?.some((e: any) => e.path?.[0] === searchAlias(i)));
      if (rest.length > 0 && rest.length < asked.length) queue.push(rest);
      else if (asked.length > 1) queue.push(...halves(asked));
    }
  };

  sendQueued();
  while (running.size > 0) await Promise.race(running);

  return new Map(authors.filter((author) => counts.has(author)).map((author) => [author, counts.get(author)!]));
}
