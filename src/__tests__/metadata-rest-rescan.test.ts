import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { itemMetadata, preserveItemMetadata } from "../metadata.js";
import { runScan } from "../pipeline.js";
import { VectorStore } from "../store.js";
import type { PRItem } from "../types.js";

function baseItem(overrides: Partial<PRItem>): PRItem {
  return {
    number: 7,
    type: "pr",
    repo: "owner/repo",
    title: "PR",
    body: "body",
    state: "open",
    author: "alice",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    labels: [],
    ...overrides,
  };
}

function ctxFor(store: VectorStore, github: Record<string, unknown>) {
  return {
    config: { max_prs: 100, batch_size: 50, thresholds: { duplicate_similarity: 0.85 } },
    env: {
      GITHUB_TOKEN: "mock-token",
      EMBEDDING_PROVIDER: "ollama",
      EMBEDDING_MODEL: "test-model",
      LLM_PROVIDER: "ollama",
      LLM_MODEL: "m",
    },
    owner: "owner",
    repo: "repo",
    repoFull: "owner/repo",
    github: { getRateLimit: () => ({ remaining: 5000, limit: 5000 }), formatRateLimitWarning: () => null, ...github },
    store,
    embedder: {
      dimensions: 2,
      embed: async () => [1, 0],
      embedBatch: async (texts: string[]) => texts.map(() => [1, 0]),
    },
  } as any;
}

const graphqlItem = baseItem({
  ciStatus: "success",
  reviewCount: 3,
  hasTests: true,
  additions: 10,
  deletions: 2,
  changedFiles: 3,
  closesIssues: [42],
  headRefOid: "sha-1",
  nodeId: "PR_1",
});

// What a REST scan observes: no CI, reviews, test signal or linked issues.
function restItem(overrides: Partial<PRItem>): PRItem {
  return baseItem({ headRefOid: "sha-1", nodeId: "PR_1", ...overrides });
}

async function scenario(second: PRItem) {
  const dir = mkdtempSync(resolve(tmpdir(), "prism-rest-rescan-"));
  const store = new VectorStore(resolve(dir, "t.db"), 2, "test-model");
  try {
    await runScan(
      ctxFor(store, { fetchPRsGraphQL: async () => [graphqlItem], fetchIssuesGraphQL: async () => [] }),
      {},
    );
    await runScan(ctxFor(store, { fetchPRs: async () => [second], fetchIssues: async () => [] }), { useRest: true });
    return store.getByNumber("owner/repo", 7)?.metadata as Record<string, unknown>;
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("REST rescan of a GraphQL-scanned item", () => {
  it("clears ciStatus, reviewCount and closesIssues when the item is unchanged (refresh path)", async () => {
    const meta = await scenario(restItem({}));
    expect(meta.ciStatus).toBeUndefined();
    expect(meta.reviewCount).toBeUndefined();
    expect(meta.closesIssues).toBeUndefined();
  });

  it("clears ciStatus, reviewCount and closesIssues when the item changed (upsert path)", async () => {
    const meta = await scenario(restItem({ updatedAt: "2026-01-05T00:00:00Z", body: "edited" }));
    expect(meta.ciStatus).toBeUndefined();
    expect(meta.reviewCount).toBeUndefined();
    expect(meta.closesIssues).toBeUndefined();
  });

  it("keeps head-derived signals only while the head commit is unchanged", async () => {
    const same = await scenario(restItem({}));
    expect(same.hasTests).toBe(true);
    expect(same.additions).toBe(10);
    expect(same.changedFiles).toBe(3);

    const moved = await scenario(restItem({ headRefOid: "sha-2", updatedAt: "2026-01-05T00:00:00Z" }));
    expect(moved.hasTests).toBeUndefined();
    expect(moved.additions).toBeUndefined();
    expect(moved.changedFiles).toBeUndefined();
  });

  it("does not claim graphql provenance once no graphql-only field survives", () => {
    const fresh = itemMetadata(restItem({}), "rest");
    const merged = preserveItemMetadata(fresh, { ...itemMetadata(graphqlItem, "graphql"), headRefOid: "sha-other" });
    expect(merged.provenance).toBe("rest");
  });
});
