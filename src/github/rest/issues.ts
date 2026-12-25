import type { PRItem } from "../../types.js";
import { normalizeRestIssue } from "../normalization/items.js";
import type { FetchOptions, GitHubContext } from "../types.js";

/**
 * The cursor from GitHub's next link. It names the last row read, so the listing keeps its place when an issue that was
 * already read closes. A page number would then skip one row.
 */
function nextCursor(link: string | undefined): string | undefined {
  const next = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  return (next && URL.canParse(next) && new URL(next).searchParams.get("after")) || undefined;
}

export async function fetchIssues(context: GitHubContext, opts: FetchOptions = {}): Promise<PRItem[]> {
  const { since, state = "open", maxItems = 5000, batchSize, onProgress } = opts;
  const items: PRItem[] = [];
  let page = 1;
  let after: string | undefined;
  const repoFull = `${context.owner}/${context.repo}`;
  const seenNumbers = new Set<number>();

  // Fixed for the whole listing: GitHub counts `page` in units of `per_page`, so a smaller size on a later page
  // points back at rows already read.
  const perPage = Math.min(batchSize ?? 100, maxItems, 100);

  while (items.length < maxItems) {
    const response = await context.withBackoff(() =>
      context.octokit.issues.listForRepo({
        owner: context.owner,
        repo: context.repo,
        state: state === "all" ? "all" : state === "merged" ? "closed" : state,
        sort: "updated",
        direction: "desc",
        per_page: perPage,
        page,
        ...(after ? { after } : {}),
      }),
    );

    context.rateLimiter.updateFromHeaders(response.headers as Record<string, string>);

    if (!response.data || response.data.length === 0) break;

    for (const issue of response.data) {
      if (issue.pull_request) continue;
      if (items.length >= maxItems) break;

      if (since && new Date(issue.updated_at) < new Date(since)) {
        onProgress?.(items.length, items.length);
        return items;
      }

      if (seenNumbers.has(issue.number)) {
        continue;
      }
      seenNumbers.add(issue.number);

      items.push(normalizeRestIssue(issue, repoFull));
    }

    onProgress?.(items.length, maxItems);
    if (items.length >= maxItems) break;

    const next = nextCursor(response.headers.link);
    // That was the last page. Asking for one more by number fails on a list of over 10,000 rows.
    if (after && !next) break;
    after = next;
    page++;
  }

  return items;
}
