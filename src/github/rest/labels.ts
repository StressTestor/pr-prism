import type { GitHubContext, GitHubWriteContext } from "../types.js";

/** Label writes that fit in the time of one listing page: 1.1 s for 100 items against roughly 0.5 s, rounded up. */
const WRITES_PER_PAGE = 3;

/** Share of the wanted writes that a listing may cost on top of what it saves. */
const LISTING_ALLOWANCE = 0.1;

/**
 * Yields each number in `wanted` that GitHub lists with `label` right now, issues and PRs in any state.
 *
 * An item counts only if the returned item itself carries the label. A short, repeated or garbled
 * page can therefore leave items out, but never add one, and what came before an error still holds.
 *
 * Reading stops when the pages have cost LISTING_ALLOWANCE more than they saved. That caps what a
 * label carried by thousands of other items can add to a small run.
 */
export async function* fetchItemsWithLabel(
  context: GitHubContext,
  label: string,
  wanted: ReadonlySet<number>,
): AsyncGenerator<number> {
  // The labels filter splits its value on commas, so such a name cannot be asked for.
  if (label.includes(",")) return;

  // Follows GitHub's own next links: on a large repo it answers high page numbers with a 422.
  const pages = context.octokit.paginate
    .iterator(context.octokit.issues.listForRepo, {
      owner: context.owner,
      repo: context.repo,
      labels: label,
      state: "all",
      sort: "updated",
      direction: "desc",
      per_page: 100,
    })
    [Symbol.asyncIterator]();

  const found = new Set<number>();
  const worthReading = (pagesRead: number) =>
    found.size < wanted.size && pagesRead * WRITES_PER_PAGE <= found.size + wanted.size * LISTING_ALLOWANCE;

  for (let pagesRead = 0; worthReading(pagesRead); pagesRead++) {
    const page = await context.withBackoff(() => pages.next());
    if (page.done) break;
    context.rateLimiter.updateFromHeaders(page.value.headers as Record<string, string>);
    for (const item of page.value.data) {
      if (!wanted.has(item.number)) continue;
      const names = item.labels.map((l) => (typeof l === "string" ? l : (l.name ?? "")));
      if (names.some((name) => name.toLowerCase() === label.toLowerCase())) {
        found.add(item.number);
        yield item.number;
      }
    }
  }
}

/** Adds one or several labels to an item in a single request. */
export async function applyLabel(context: GitHubWriteContext, number: number, label: string | string[]): Promise<void> {
  const labels = typeof label === "string" ? [label] : label;
  // GitHub takes an empty list as "remove all labels".
  if (labels.length === 0) return;
  await context.gate.guard({
    kind: "label",
    target: `#${number} ${labels.map((name) => `+${name}`).join(" ")}`,
    run: () =>
      context.withBackoff(() =>
        context.octokit.issues.addLabels({
          owner: context.owner,
          repo: context.repo,
          issue_number: number,
          labels,
        }),
      ),
  });
}

export async function removeLabel(context: GitHubWriteContext, number: number, label: string): Promise<void> {
  try {
    await context.gate.guard({
      kind: "label",
      target: `#${number} -${label}`,
      run: () =>
        context.withBackoff(() =>
          context.octokit.issues.removeLabel({
            owner: context.owner,
            repo: context.repo,
            issue_number: number,
            name: label,
          }),
        ),
    });
  } catch {
    // Label might not exist
  }
}

export async function ensureLabel(
  context: GitHubWriteContext,
  label: string,
  color: string,
  description: string,
): Promise<void> {
  try {
    await context.octokit.issues.getLabel({
      owner: context.owner,
      repo: context.repo,
      name: label,
    });
  } catch {
    await context.gate.guard({
      kind: "label-ensure",
      target: label,
      run: () =>
        context.octokit.issues.createLabel({
          owner: context.owner,
          repo: context.repo,
          name: label,
          color,
          description,
        }),
    });
  }
}
