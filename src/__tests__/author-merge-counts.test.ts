/**
 * Author merge counts for the scorer: batched GraphQL lookups, their fallbacks and their cache.
 * The fake GitHub answers both the single and the aliased query, so most tests describe behaviour
 * rather than a query shape. Fake timers make every wait measurable.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTHOR_MERGE_COUNT_QUERY } from "../github/index.js";
import { GitHubClient } from "../github.js";
import { buildScorerContext } from "../scorer.js";
import { VectorStore } from "../store.js";
import type { PRItem } from "../types.js";

const REPO = "owner/repo";
const LATENCY_MS = 250;

/** Merged PRs per author on the fake GitHub: fixed per name, and 0 only for a login that does not exist. */
const mergesOf = (author: string) =>
  author === "nobody" ? 0 : 1 + ([...author].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 40);

const names = (n: number) => Array.from({ length: n }, (_, i) => `user${i}`);

const itemsBy = (authors: string[]) => authors.map((author, i) => ({ number: i + 1, author })) as PRItem[];

const httpError = (status: number, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { status, response: { headers } });

/** What octokit throws for a 200 reply with errors. GitHub sends `data: null` for the whole request. */
const graphqlError = (message: string, errors: object[] = [{}]) =>
  Object.assign(new Error(`Request failed due to following response errors:\n - ${message}`), {
    errors: errors.map((error) => ({ message, ...error })),
    data: null,
  });

/** Returns the error a request fails with, or undefined to answer it. `keys` are the aliases of the authors. */
type Fail = (authors: string[], call: number, keys: string[]) => Error | undefined;

/** The search for each of `bad` errors, and GitHub names its alias in the error path. */
const errorsFor =
  (...bad: string[]): Fail =>
  (authors, _call, keys) => {
    const failed = keys.filter((_, i) => bad.includes(authors[i]));
    return failed.length > 0
      ? graphqlError(
          "boom",
          failed.map((key) => ({ path: [key] })),
        )
      : undefined;
  };

function fakeGitHub({
  latency = () => LATENCY_MS,
  fail = () => undefined,
}: {
  latency?: (call: number) => number;
  fail?: Fail;
} = {}) {
  const log = {
    requests: [] as string[][],
    queries: [] as string[],
    variables: [] as Record<string, string>[],
    maxInFlight: 0,
  };
  let inFlight = 0;
  const graphql = async (query: string, variables: Record<string, string>) => {
    const fields = [...query.matchAll(/(?:(\w+):\s*)?search\(query:\s*\$(\w+)/g)].map(([, alias, variable]) => ({
      key: alias ?? "search",
      author: /^repo:owner\/repo type:pr author:(.*) is:merged$/.exec(variables[variable])![1],
    }));
    const authors = fields.map((f) => f.author);
    log.requests.push(authors);
    log.queries.push(query);
    log.variables.push(variables);
    const call = log.requests.length;
    log.maxInFlight = Math.max(log.maxInFlight, ++inFlight);
    await new Promise((r) => setTimeout(r, latency(call)));
    inFlight--;
    const error = fail(
      authors,
      call,
      fields.map((f) => f.key),
    );
    if (error) throw error;
    return Object.fromEntries(fields.map((f) => [f.key, { issueCount: mergesOf(f.author) }]));
  };
  const client = new GitHubClient("mock-token", "owner", "repo");
  (client as any).octokit = { graphql };
  return { client, log };
}

/** Runs `work` on fake timers and returns its result with the time it took on that clock. */
async function timed<T>(work: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = Date.now();
  const done = work().then((result) => ({ result, ms: Date.now() - start }));
  await vi.runAllTimersAsync();
  return done;
}

describe("author merge counts", () => {
  let dir: string;
  let store: VectorStore;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    dir = mkdtempSync(resolve(tmpdir(), "prism-authors-"));
    store = new VectorStore(resolve(dir, "test.db"), 4);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const cached = (author: string) => store.getCachedAuthorMergeCount(REPO, author);

  /** Builds the scorer context for `authors` and checks every count and cache entry, with `failed` as 0 and uncached. */
  async function lookUp(authors: string[], fake: ReturnType<typeof fakeGitHub>, failed: string[] = []) {
    const { result, ms } = await timed(() => buildScorerContext(itemsBy(authors), fake.client, store, REPO));
    expect(Object.fromEntries(result.authorMergeCounts)).toEqual(
      Object.fromEntries(authors.map((a) => [a, failed.includes(a) ? 0 : mergesOf(a)])),
    );
    expect(Object.fromEntries(authors.map((a) => [a, cached(a)]))).toEqual(
      Object.fromEntries(authors.map((a) => [a, failed.includes(a) ? undefined : mergesOf(a)])),
    );
    return ms;
  }

  describe("requests", () => {
    it("looks up 50 authors in 2 requests side by side, with no pause", async () => {
      const fake = fakeGitHub();
      const ms = await lookUp(names(50), fake);
      expect(fake.log.requests.map((authors) => authors.length)).toEqual([25, 25]);
      expect(fake.log.maxInFlight).toBe(2);
      expect(ms).toBe(LATENCY_MS);
    });

    it("never has more than 2 requests in flight, however long the list", async () => {
      const fake = fakeGitHub();
      const authors = names(123);
      const { result, ms } = await timed(() => fake.client.getAuthorMergeCountsGraphQL(authors));
      expect([...result]).toEqual(authors.map((a) => [a, mergesOf(a)]));
      expect(fake.log.requests).toHaveLength(5);
      expect(fake.log.maxInFlight).toBe(2);
      expect(ms).toBe(3 * LATENCY_MS);
    });

    it("returns the counts in the order asked, whichever reply comes first", async () => {
      const { client } = fakeGitHub({ latency: (call) => 1000 - call * 100 });
      const { result } = await timed(() => client.getAuthorMergeCountsGraphQL(names(50)));
      expect([...result.keys()]).toEqual(names(50));
    });

    it("asks for the 50 most frequent authors, most frequent first, and scores them in that order", async () => {
      // user0 has 1 item, user59 has 60: first seen is least frequent
      const authors = names(60).flatMap((name, i) => Array.from({ length: i + 1 }, () => name));
      const expected = names(60).reverse().slice(0, 50);
      const fake = fakeGitHub({ latency: (call) => 1000 - call * 100 });
      const { result } = await timed(() => buildScorerContext(itemsBy(authors), fake.client, store, REPO));
      expect(fake.log.requests.flat()).toEqual(expected);
      expect([...result.authorMergeCounts]).toEqual(expected.map((a) => [a, mergesOf(a)]));
    });

    it("sends author names as variables and never puts them in the query text", async () => {
      const odd = 'we"ird\\name) { x }';
      const fake = fakeGitHub();
      await lookUp([odd, "plain"], fake);
      expect(fake.log.requests).toEqual([[odd, "plain"]]);
      expect(Object.values(fake.log.variables[0])).toEqual([
        `repo:owner/repo type:pr author:${odd} is:merged`,
        "repo:owner/repo type:pr author:plain is:merged",
      ]);
      for (const text of [odd, "we", "plain", "owner"]) expect(fake.log.queries[0]).not.toContain(text);
    });
  });

  describe("cache", () => {
    it("asks only for authors without a fresh cached count", async () => {
      const authors = names(12);
      store.cacheAuthorMergeCount(REPO, "user3", 77);
      vi.advanceTimersByTime(25 * 60 * 60 * 1000);
      store.cacheAuthorMergeCount(REPO, "user1", 99);
      store.cacheAuthorMergeCount(REPO, "user8", 0);
      const fake = fakeGitHub();
      const { result } = await timed(() => buildScorerContext(itemsBy(authors), fake.client, store, REPO));
      expect(fake.log.requests).toEqual([authors.filter((a) => a !== "user1" && a !== "user8")]);
      const known: Record<string, number> = { user1: 99, user8: 0 };
      expect([...result.authorMergeCounts]).toEqual(authors.map((a) => [a, known[a] ?? mergesOf(a)]));
      expect(cached("user1")).toBe(99);
      expect(cached("user3")).toBe(mergesOf("user3"));
    });

    it("sends nothing when every count is cached or no item has an author", async () => {
      await lookUp(names(50), fakeGitHub());
      const fake = fakeGitHub();
      expect(await lookUp(names(50), fake)).toBe(0);
      const none = await buildScorerContext(itemsBy(["", "unknown"]), fake.client, store, REPO);
      expect(none.authorMergeCounts.size).toBe(0);
      expect(fake.log.requests).toHaveLength(0);
    });

    it("does not cache a failed lookup, so the next run asks again for that author only", async () => {
      await lookUp(names(50), fakeGitHub({ fail: errorsFor("user31") }), ["user31"]);
      expect(warn.mock.calls.flat().join("\n")).toContain("no merge count for 1 of 50 authors");
      const healthy = fakeGitHub();
      await lookUp(names(50), healthy);
      expect(healthy.log.requests).toEqual([["user31"]]);
    });

    it("caches the 0 GitHub answers for a login that does not exist", async () => {
      await lookUp(["user1", "nobody"], fakeGitHub());
      expect(cached("nobody")).toBe(0);
      expect(warn).not.toHaveBeenCalled();
      const fake = fakeGitHub();
      await lookUp(["user1", "nobody"], fake);
      expect(fake.log.requests).toHaveLength(0);
    });
  });

  describe("failures", () => {
    it.each([
      ["one author", ["user7"], 3],
      ["two authors of one batch", ["user3", "user7"], 3],
      ["one author in each batch", ["user7", "user30"], 4],
    ])("drops %s named in an error and asks again for the rest", async (_name, bad, requests) => {
      const fake = fakeGitHub({ fail: errorsFor(...bad) });
      const ms = await lookUp(names(50), fake, bad);
      expect(fake.log.requests).toHaveLength(requests);
      expect(ms).toBe(2 * LATENCY_MS);
    });

    it("narrows a batch down to the failing author when the error names nobody", async () => {
      const fake = fakeGitHub({ fail: (asked) => (asked.includes("user7") ? graphqlError("boom") : undefined) });
      await lookUp(names(10), fake, ["user7"]);
      expect(fake.log.requests).toContainEqual(["user7"]);
      expect(fake.log.requests.length).toBeLessThanOrEqual(9);
    });

    it("halves the batch when the error names everybody in it", async () => {
      const fake = fakeGitHub({
        fail: (asked, ...rest) => (asked.length > 10 ? errorsFor(...asked)(asked, ...rest) : undefined),
      });
      await lookUp(names(25), fake);
      expect(fake.log.requests.map((asked) => asked.length)).toEqual([25, 13, 12, 7, 6, 6, 6]);
    });

    it.each([
      ["a 502", httpError(502)],
      ["a dropped connection", Object.assign(new Error("other side closed"), { status: 500 })],
      ["a timeout reported in a 200 reply", graphqlError("This may be the result of a timeout, or a GitHub bug.")],
    ])("retries %s with half the authors", async (_name, error) => {
      const fake = fakeGitHub({ fail: (_asked, call) => (call === 1 ? error : undefined) });
      const ms = await lookUp(names(10), fake);
      expect(fake.log.requests.map((asked) => asked.length)).toEqual([10, 5, 5]);
      expect(ms).toBe(5000 + 2 * LATENCY_MS);
    });

    it("waits out a 429 with the batch unchanged while the other batch goes on", async () => {
      const fake = fakeGitHub({
        fail: (_asked, call) => (call === 1 ? httpError(429, { "retry-after": "7" }) : undefined),
      });
      const ms = await lookUp(names(50), fake);
      expect(fake.log.requests).toHaveLength(3);
      expect(fake.log.requests[2]).toEqual(fake.log.requests[0]);
      expect(ms).toBe(7000 + 2 * LATENCY_MS);
    });

    it("gives up on a 429 that never clears after one retry schedule", async () => {
      const fake = fakeGitHub({ fail: () => httpError(429, { "retry-after": "60" }) });
      const ms = await lookUp(names(50), fake, names(50));
      // Whether the backoff also sits out the wait after its last try is its own business
      expect([4, 5]).toContain(Math.floor(ms / 60_000));
      expect(fake.log.requests).toHaveLength(10);
    });

    it.each([
      ["401", httpError(401)],
      ["403", httpError(403)],
    ])("does not follow up %s with smaller batches", async (_name, error) => {
      const fake = fakeGitHub({ fail: () => error });
      const ms = await lookUp(names(50), fake, names(50));
      expect(fake.log.requests).toHaveLength(2);
      expect(ms).toBe(LATENCY_MS);
    });

    it("does not follow up a rate limit in a 200 reply with smaller batches", async () => {
      const error = graphqlError("API rate limit exceeded for user ID 1.", [{ type: "RATE_LIMITED" }]);
      const fake = fakeGitHub({ fail: () => error });
      await lookUp(names(50), fake, names(50));
      // The backoff may give up at once or wait and ask again, for the same authors
      expect(new Set(fake.log.requests.map((authors) => authors.length))).toEqual(new Set([25]));
      expect(fake.log.requests.length).toBeLessThanOrEqual(10);
    });

    it("still asks for a batch that has waited out its 429 after another batch was refused", async () => {
      const errors = [httpError(429, { "retry-after": "7" }), httpError(403)];
      const fake = fakeGitHub({ fail: (_asked, call) => errors[call - 1] });
      await lookUp(names(50), fake, names(50).slice(25));
      expect(fake.log.requests).toHaveLength(3);
    });

    it("treats an author missing from the reply as a failed lookup", async () => {
      const fake = fakeGitHub();
      const { graphql } = (fake.client as any).octokit;
      (fake.client as any).octokit.graphql = async (query: string, variables: Record<string, string>) =>
        Object.fromEntries(Object.entries(await graphql(query, variables)).slice(1));
      await lookUp(names(3), fake, ["user0"]);
    });

    it("gets every count right when an outage ends within the retry schedule", async () => {
      const start = Date.now();
      const fake = fakeGitHub({ fail: () => (Date.now() - start < 45_000 ? httpError(502) : undefined) });
      await lookUp(names(50), fake);
      expect(fake.log.maxInFlight).toBeLessThanOrEqual(2);
    });

    it.each([1, 2, 3, 10, 25, 26, 50])("bounds the wait of a full outage with %i authors", async (n) => {
      const fake = fakeGitHub({ fail: () => httpError(502) });
      const ms = await lookUp(names(n), fake, names(n));
      // One lookup alone retries for 5 + 10 + 15 + 20 s. One author after the other, that adds up.
      const oneByOne = n * (50_000 + 5 * LATENCY_MS);
      expect(ms).toBeLessThanOrEqual(Math.min(oneByOne, 70_000));
      expect(fake.log.requests.length).toBeLessThanOrEqual(Math.min(5 * n, 12));
    });

    it("stops early when every search errors, instead of working down to single authors", async () => {
      const fake = fakeGitHub({ fail: () => graphqlError("boom") });
      await lookUp(names(50), fake, names(50));
      expect(fake.log.requests.length).toBeLessThanOrEqual(12);
    });

    it.each([
      ["one author", ["user4"]],
      ["two neighbours", ["user4", "user5"]],
      ["one author in every batch", ["user0", "user25"]],
      ["both halves of a batch", ["user0", "user20"]],
    ])("keeps the other counts when the search for %s always times out", async (_name, bad) => {
      const fake = fakeGitHub({ fail: (asked) => (asked.some((a) => bad.includes(a)) ? httpError(504) : undefined) });
      await lookUp(names(50), fake, bad);
      expect(fake.log.maxInFlight).toBeLessThanOrEqual(2);
    });
  });
});

describe("GitHubClient.getAuthorMergeCountGraphQL", () => {
  it("still looks up one author with its own query, and maps a failure to 0", async () => {
    const { client, log } = fakeGitHub({ latency: () => 0, fail: errorsFor("bad") });
    expect(await client.getAuthorMergeCountGraphQL("alice")).toBe(mergesOf("alice"));
    expect(await client.getAuthorMergeCountGraphQL("bad")).toBe(0);
    expect(log.queries).toEqual([AUTHOR_MERGE_COUNT_QUERY, AUTHOR_MERGE_COUNT_QUERY]);
    expect(log.variables[0]).toEqual({ q: "repo:owner/repo type:pr author:alice is:merged" });
  });
});
