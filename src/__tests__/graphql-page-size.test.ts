import { describe, expect, it, vi } from "vitest";
import { GitHubClient } from "../github.js";

type Kind = "pr" | "issue";

function page(kind: Kind, n: number, hasNext: boolean) {
  const node = {
    id: `${kind}_${n}`,
    number: n,
    title: `${kind} ${n}`,
    state: "OPEN",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  };
  const conn = { totalCount: 10, pageInfo: { hasNextPage: hasNext, endCursor: `c${n}` }, nodes: [node] };
  return { repository: kind === "pr" ? { pullRequests: conn } : { issues: conn } };
}

function rateLimitError() {
  const err: any = new Error("rate limited");
  err.status = 429;
  err.response = { headers: { "retry-after": "1" } };
  return err;
}

function badGateway() {
  const err: any = new Error("HTTP 502 Bad Gateway");
  err.status = 502;
  return err;
}

// Page 1 fails once with `firstError` (a 502 by default), then every request succeeds.
// Returns the page sizes requested, in order.
async function run(kind: Kind, pages: number, firstError: () => any = badGateway): Promise<number[]> {
  const client = new GitHubClient("mock-token", "owner", "repo", undefined, vi.fn().mockResolvedValue(undefined));
  const sizes: number[] = [];
  let served = 0;
  (client as any).octokit = {
    graphql: vi.fn().mockImplementation(async (_q: string, vars: any) => {
      sizes.push(vars.pageSize);
      if (sizes.length === 1) throw firstError();
      served++;
      return page(kind, served, served < pages);
    }),
  };
  if (kind === "pr") await client.fetchPRsGraphQL();
  else await client.fetchIssuesGraphQL();
  return sizes;
}

describe.each(["pr", "issue"] as const)("GraphQL %s page size", (kind) => {
  it("starts at 100, halves on a transient error, and grows back after consecutive successes", async () => {
    const sizes = await run(kind, 5);
    // 100 fails -> retry at 50 -> two more pages at 50 -> recovered to 100
    expect(sizes).toEqual([100, 50, 50, 50, 100, 100]);
  });

  it("keeps the page size when the retry was a rate-limit wait, not a heavy-page failure", async () => {
    const sizes = await run(kind, 3, rateLimitError);
    expect(sizes).toEqual([100, 100, 100, 100]);
  });
});
