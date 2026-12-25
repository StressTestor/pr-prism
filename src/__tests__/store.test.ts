import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { VectorStore } from "../store.js";

function tmpDb(): string {
  const dir = mkdtempSync(resolve(tmpdir(), "prism-test-"));
  return resolve(dir, "test.db");
}

const ITEM = {
  id: "test/repo:pr:1",
  type: "pr" as const,
  number: 1,
  repo: "test/repo",
  title: "T",
  bodySnippet: "B",
  metadata: {},
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};

describe("VectorStore", () => {
  const dbs: string[] = [];

  afterEach(() => {
    for (const db of dbs) {
      try {
        rmSync(resolve(db, ".."), { recursive: true, force: true });
      } catch {}
    }
    dbs.length = 0;
  });

  it("getMeta/setMeta round-trip", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 384);
    store.setMeta("test_key", "test_value");
    expect(store.getMeta("test_key")).toBe("test_value");
    store.setMeta("test_key", "updated");
    expect(store.getMeta("test_key")).toBe("updated");
    expect(store.getMeta("nonexistent")).toBeUndefined();
    store.close();
  });

  it("throws on embedding model mismatch", () => {
    const path = tmpDb();
    dbs.push(path);
    const store1 = new VectorStore(path, 384, "model-a");
    store1.setMeta("embedding_model", "model-a");
    store1.upsert({ ...ITEM, embedding: new Float32Array(384).fill(0.1) });
    store1.close();

    expect(() => new VectorStore(path, 384, "model-b")).toThrow("embedding model changed");
  });

  describe("a database a scan left without a single vector", () => {
    /** What a scan writes before its first request, here with settings that turn out to be wrong. */
    function afterStoppedScan(): string {
      const path = tmpDb();
      dbs.push(path);
      const store = new VectorStore(path, 384, "mistyped");
      store.setMeta("embedding_model", "mistyped");
      store.close();
      return path;
    }

    /** Whether running this commits anything to the database. */
    function writes(path: string, run: () => void): boolean {
      const watcher = new Database(path);
      const version = () => watcher.pragma("data_version", { simple: true });
      const before = version();
      run();
      const changed = version() !== before;
      watcher.close();
      return changed;
    }

    it("opens with another model", () => {
      const path = afterStoppedScan();
      const store = new VectorStore(path, 384, "corrected");
      store.upsertEmbeddingOnly("test:pr:1", new Float32Array(384).fill(0.1));
      expect(store.hasEmbeddings()).toBe(true);
      store.close();
    });

    it("is refused with another model once it holds an item, even one without a vector", () => {
      const path = afterStoppedScan();
      const store = new VectorStore(path, 384, "mistyped");
      store.upsert({ ...ITEM, embedding: null });
      store.close();
      expect(() => new VectorStore(path, 384, "corrected")).toThrow(
        "embedding model changed from mistyped to corrected. run `prism re-embed`",
      );
    });

    it("takes the configured vector size when a scan asks for it", () => {
      const path = afterStoppedScan();
      const store = new VectorStore(path, 8, "corrected");
      store.resizeEmptyVecItems();
      store.upsertEmbeddingOnly("test:pr:1", new Float32Array(8).fill(0.1));
      expect(store.search(new Float32Array(8).fill(0.1), 1).map((hit) => hit.id)).toEqual(["test:pr:1"]);
      store.close();
      expect(() => new VectorStore(path, 384)).toThrow("dimension mismatch: database has 8-dim embeddings");
    });

    it("is not changed by opening it, whatever the settings", () => {
      const path = afterStoppedScan();
      expect(writes(path, () => new VectorStore(path).close())).toBe(false);
      expect(writes(path, () => new VectorStore(path, 384, "corrected").close())).toBe(false);
      expect(writes(path, () => new VectorStore(path, 8, "corrected").close())).toBe(false);
      const resize = () => {
        const store = new VectorStore(path, 8);
        store.resizeEmptyVecItems();
        store.close();
      };
      expect(writes(path, resize)).toBe(true); // the watcher does notice a change
      expect(writes(path, resize)).toBe(false);
    });

    it("keeps its size when another process has stored a vector by then", () => {
      const path = afterStoppedScan();
      const late = new VectorStore(path, 8);
      const early = new VectorStore(path, 384);
      early.upsertEmbeddingOnly("test:pr:1", new Float32Array(384).fill(0.1));
      late.resizeEmptyVecItems();
      expect(early.getEmbedding("test:pr:1")).toHaveLength(384);
      early.close();
      late.close();
    });
  });

  it("no mismatch when model matches", () => {
    const path = tmpDb();
    dbs.push(path);
    const store1 = new VectorStore(path, 384, "model-a");
    store1.setMeta("embedding_model", "model-a");
    store1.close();

    const store2 = new VectorStore(path, 384, "model-a");
    expect(store2.getMeta("embedding_model")).toBe("model-a");
    store2.close();
  });

  it("skips model check when no model specified", () => {
    const path = tmpDb();
    dbs.push(path);
    const store1 = new VectorStore(path, 384, "model-a");
    store1.setMeta("embedding_model", "model-a");
    store1.close();

    // No model param = skip check (used by status command)
    const store2 = new VectorStore(path, 384);
    expect(store2.getMeta("embedding_model")).toBe("model-a");
    store2.close();
  });

  it("dropVecItems and initVecItems", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 384);
    store.dropVecItems();
    store.initVecItems();
    // Should not throw
    const results = store.search(new Float32Array(384), 5);
    expect(results).toEqual([]);
    store.close();
  });

  it("upsertEmbeddingOnly", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 384);
    const emb = new Float32Array(384).fill(0.1);
    store.upsertEmbeddingOnly("test:pr:1", emb);
    const retrieved = store.getEmbedding("test:pr:1");
    expect(retrieved).toBeDefined();
    expect(retrieved!.length).toBe(384);
    store.close();
  });

  it("detects whether the database contains any embeddings", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 4);
    expect(store.hasEmbeddings()).toBe(false);
    store.upsertEmbeddingOnly("other/repo:pr:1", new Float32Array([1, 0, 0, 0]));
    expect(store.hasEmbeddings()).toBe(true);
    store.close();
  });

  it("dimension mismatch throws", () => {
    const path = tmpDb();
    dbs.push(path);
    const store1 = new VectorStore(path, 384);
    store1.upsertEmbeddingOnly("test:pr:1", new Float32Array(384).fill(0.1));
    store1.close();

    expect(() => new VectorStore(path, 1024)).toThrow("dimension mismatch");
  });

  it("read-only mode (undefined dimensions) detects existing dims", () => {
    const path = tmpDb();
    dbs.push(path);
    const store1 = new VectorStore(path, 384);
    store1.upsertEmbeddingOnly("test:pr:1", new Float32Array(384).fill(0.1));
    store1.close();

    // undefined dimensions = read-only, should auto-detect 384
    const store2 = new VectorStore(path, undefined);
    const emb = store2.getEmbedding("test:pr:1");
    expect(emb).toBeDefined();
    expect(emb!.length).toBe(384);
    store2.close();
  });

  it("getAllEmbeddings returns all embeddings for repo", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 4);
    store.upsert({
      id: "test/repo:pr:1",
      type: "pr",
      number: 1,
      repo: "test/repo",
      title: "T",
      bodySnippet: "B",
      embedding: new Float32Array([1, 2, 3, 4]),
      metadata: {},
      createdAt: "2025-01-01",
      updatedAt: "2025-01-01",
    });
    store.upsert({
      id: "test/repo:pr:2",
      type: "pr",
      number: 2,
      repo: "test/repo",
      title: "T2",
      bodySnippet: "B2",
      embedding: new Float32Array([5, 6, 7, 8]),
      metadata: {},
      createdAt: "2025-01-01",
      updatedAt: "2025-01-01",
    });

    const embeddings = store.getAllEmbeddings("test/repo");
    expect(embeddings.size).toBe(2);
    expect(embeddings.get("test/repo:pr:1")!.length).toBe(4);
    store.close();
  });

  it("getStats returns correct counts", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 4);
    store.upsert({
      id: "r:pr:1",
      type: "pr",
      number: 1,
      repo: "r",
      title: "T",
      bodySnippet: "B",
      embedding: new Float32Array([1, 0, 0, 0]),
      metadata: {},
      createdAt: "2025-01-01",
      updatedAt: "2025-01-01",
    });
    store.upsert({
      id: "r:issue:1",
      type: "issue",
      number: 1,
      repo: "r",
      title: "T",
      bodySnippet: "B",
      embedding: new Float32Array([0, 1, 0, 0]),
      metadata: {},
      createdAt: "2025-01-01",
      updatedAt: "2025-01-01",
    });

    const stats = store.getStats("r");
    expect(stats.prs).toBe(1);
    expect(stats.issues).toBe(1);
    expect(stats.totalItems).toBe(2);
    store.close();
  });

  it("empty store returns empty stats", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 4);
    const stats = store.getStats("nonexistent");
    expect(stats.totalItems).toBe(0);
    expect(stats.prs).toBe(0);
    store.close();
  });

  it("hydrates headRefOid from metadata in getAllItems and the multi-repo path", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 4);
    const mk = (repo: string, n: number, oid: string) => ({
      id: `${repo}:pr:${n}`,
      type: "pr" as const,
      number: n,
      repo,
      title: "T",
      bodySnippet: "B",
      embedding: new Float32Array([1, 2, 3, 4]),
      metadata: { headRefOid: oid },
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    });
    store.upsert(mk("o/a", 1, "oidA"));
    store.upsert(mk("o/b", 2, "oidB"));

    const single = store.getAllItems("o/a") as unknown as Array<{ headRefOid?: string }>;
    expect(single[0].headRefOid).toBe("oidA");

    const multi = store.getAllItemsMulti(["o/a", "o/b"]) as unknown as Array<{
      number: number;
      headRefOid?: string;
    }>;
    expect(multi.find((i) => i.number === 1)?.headRefOid).toBe("oidA");
    expect(multi.find((i) => i.number === 2)?.headRefOid).toBe("oidB");
    store.close();
  });
});

describe("closesIssues metadata round-trip", () => {
  const dbs: string[] = [];

  afterEach(() => {
    for (const db of dbs) {
      try {
        rmSync(resolve(db, ".."), { recursive: true, force: true });
      } catch {}
    }
    dbs.length = 0;
  });

  function seeded(path: string, closesIssues?: number[]) {
    const store = new VectorStore(path, 2, "test-model");
    store.upsert({
      id: "owner/repo:pr:10",
      type: "pr",
      number: 10,
      repo: "owner/repo",
      title: "a pr",
      bodySnippet: "body",
      embedding: new Float32Array([1, 0]),
      metadata: { author: "dev", state: "open", labels: [], ...(closesIssues !== undefined ? { closesIssues } : {}) },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    });
    return store;
  }

  it("surfaces closesIssues on getAllItems and getAllItemsMulti", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = seeded(path, [7, 8]);
    expect((store.getAllItems("owner/repo")[0] as any).closesIssues).toEqual([7, 8]);
    expect((store.getAllItemsMulti(["owner/repo", "owner/other"])[0] as any).closesIssues).toEqual([7, 8]);
    store.close();
  });

  it("leaves closesIssues undefined for pre-upgrade rows", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = seeded(path);
    expect((store.getAllItems("owner/repo")[0] as any).closesIssues).toBeUndefined();
    store.close();
  });

  it("refreshMetadata updates metadata without touching the embedding", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = seeded(path);
    store.refreshMetadata("owner/repo:pr:10", {
      author: "dev",
      state: "open",
      labels: [],
      ciStatus: "failure",
      closesIssues: [7],
    });
    const item = store.getAllItems("owner/repo")[0] as any;
    expect(item.closesIssues).toEqual([7]);
    expect(item.ciStatus).toBe("failure");
    expect(store.getEmbedding("owner/repo:pr:10")).toEqual(new Float32Array([1, 0]));
    store.close();
  });

  it("getIdsWithoutEmbedding lists only this repo's rows whose vector is gone", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = seeded(path);
    expect(store.getIdsWithoutEmbedding("owner/repo")).toEqual([]);
    store.dropVecItems();
    store.initVecItems();
    expect(store.getIdsWithoutEmbedding("owner/repo")).toEqual(["owner/repo:pr:10"]);
    expect(store.getIdsWithoutEmbedding("other/repo")).toEqual([]);
    store.close();
  });

  it("refreshMetadata on a missing id is a no-op", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = seeded(path);
    store.refreshMetadata("owner/repo:pr:999", { closesIssues: [1] });
    expect(store.getAllItems("owner/repo")).toHaveLength(1);
    store.close();
  });

  it("hydrates closedAt so incident windows can be applied without a rescan", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 4);
    store.upsert({
      id: "odysseus-dev/odysseus#5559",
      type: "pr",
      number: 5559,
      repo: "odysseus-dev/odysseus",
      title: "fix(rag): skip hidden dirs",
      bodySnippet: "",
      embedding: new Float32Array(4),
      metadata: { state: "closed", closedAt: "2026-07-23T10:18:00Z" },
      createdAt: "2026-07-20T00:00:00Z",
      updatedAt: "2026-07-23T10:18:00Z",
    });

    const [item] = store.getAllItems("odysseus-dev/odysseus") as any[];

    expect(item.closedAt).toBe("2026-07-23T10:18:00Z");
  });

  it("marks items closed inside a configured incident window", () => {
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 4, undefined, {
      incidentWindows: [{ start: "2026-07-23T00:00:00Z", end: "2026-07-24T00:00:00Z", reason: "visibility flip" }],
    });
    const base = {
      type: "pr" as const,
      repo: "odysseus-dev/odysseus",
      title: "t",
      bodySnippet: "",
      embedding: new Float32Array(4),
      createdAt: "2026-07-20T00:00:00Z",
      updatedAt: "2026-07-23T10:18:00Z",
    };
    store.upsert({
      ...base,
      id: "a",
      number: 1,
      metadata: { state: "closed", closedAt: "2026-07-23T10:18:00Z" },
    });
    store.upsert({
      ...base,
      id: "b",
      number: 2,
      metadata: { state: "closed", closedAt: "2026-07-01T00:00:00Z" },
    });

    const items = store.getAllItems("odysseus-dev/odysseus") as any[];
    const byNumber = new Map(items.map((i) => [i.number, i.incidentClosed]));

    expect(byNumber.get(1)).toBe(true);
    expect(byNumber.get(2)).toBe(false);
  });

  it("marks them on the multi-repo read path too", () => {
    // getAllItemsMulti duplicates the hydration literal for the >1 repo branch,
    // and that copy is what cross-repo `dupes` uses. An omission there is
    // invisible from the single-repo tests above.
    const path = tmpDb();
    dbs.push(path);
    const store = new VectorStore(path, 4, undefined, {
      incidentWindows: [{ start: "2026-07-23T00:00:00Z", end: "2026-07-24T00:00:00Z", reason: "visibility flip" }],
    });
    const base = {
      type: "pr" as const,
      title: "t",
      bodySnippet: "",
      embedding: new Float32Array(4),
      createdAt: "2026-07-20T00:00:00Z",
      updatedAt: "2026-07-23T10:18:00Z",
    };
    store.upsert({
      ...base,
      id: "a",
      number: 1,
      repo: "owner/one",
      metadata: { state: "closed", closedAt: "2026-07-23T10:18:00Z" },
    });
    store.upsert({
      ...base,
      id: "b",
      number: 2,
      repo: "owner/two",
      metadata: { state: "closed", closedAt: "2026-07-01T00:00:00Z" },
    });

    const items = store.getAllItemsMulti(["owner/one", "owner/two"]) as any[];
    const byNumber = new Map(items.map((i) => [i.number, i.incidentClosed]));
    expect(byNumber.get(1)).toBe(true);
    expect(byNumber.get(2)).toBe(false);
  });
});

describe("bot authorship round-trip", () => {
  it("survives a store write and read, so filtering does not need a rescan", () => {
    const db = tmpDb();
    const store = new VectorStore(db, 2);
    store.upsert({
      id: "test/repo:pr:1",
      type: "pr",
      number: 1,
      repo: "test/repo",
      title: "chore(deps): bump",
      bodySnippet: "b",
      embedding: new Float32Array([1, 0]),
      metadata: { author: "dependabot[bot]", authorIsBot: true, state: "open", labels: [] },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    const [read] = store.getAllItems("test/repo") as unknown as Array<{
      author: string;
      authorIsBot?: boolean;
    }>;
    store.close();
    expect(read.author).toBe("dependabot[bot]");
    expect(read.authorIsBot).toBe(true);
  });
});

describe("vector geometry", () => {
  const dbs: string[] = [];
  afterEach(() => {
    for (const db of dbs) {
      try {
        rmSync(resolve(db, ".."), { recursive: true, force: true });
      } catch {}
    }
    dbs.length = 0;
  });

  function open(dims = 2) {
    const p = tmpDb();
    dbs.push(p);
    return new VectorStore(p, dims);
  }

  function put(store: VectorStore, id: string, emb: number[]) {
    store.upsert({
      id,
      type: "pr",
      number: Number(id.split(":").pop()),
      repo: "o/r",
      title: id,
      bodySnippet: "",
      embedding: new Float32Array(emb),
      metadata: { author: "a", state: "open" },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
  }

  it("search similarity matches exact cosine, not 1 - L2", () => {
    // The table is L2. `1 - distance` is not cosine at any scale: for unit
    // vectors L2 = sqrt(2 - 2cos), so a 0.85 threshold on `1 - d` silently
    // meant cosine ~0.989 and pruned every genuine near-duplicate below that.
    const store = open(2);
    put(store, "o/r:pr:1", [1, 0]);
    put(store, "o/r:pr:2", [Math.cos(0.3), Math.sin(0.3)]); // cos ~= 0.9553
    const hits = store.search(new Float32Array([1, 0]), 10, 0.9);
    store.close();
    expect(hits.map((h) => h.id)).toContain("o/r:pr:2");
  });

  it("normalises on write, so a provider returning unnormalised vectors still works", () => {
    // pr-prism does not require providers to return unit vectors, and the
    // cosine conversion is only valid for them.
    const store = open(2);
    put(store, "o/r:pr:1", [3, 0]); // magnitude 3
    put(store, "o/r:pr:2", [7, 0]); // magnitude 7, identical direction
    const hits = store.search(new Float32Array([5, 0]), 10, 0.99);
    store.close();
    expect(hits.map((h) => h.id).sort()).toEqual(["o/r:pr:1", "o/r:pr:2"]);
  });

  it("refuses to search a store written under an older geometry", () => {
    // A database written before normalisation holds raw vectors; searching it
    // with the corrected formula returns confidently wrong similarities.
    const p = tmpDb();
    dbs.push(p);
    const store = new VectorStore(p, 2);
    put(store, "o/r:pr:1", [1, 0]);
    store.setMeta("vector_geometry_version", "0");
    store.close();

    const reopened = new VectorStore(p, 2);
    expect(() => reopened.search(new Float32Array([1, 0]), 10, 0.5)).toThrow(/geometry/i);
    reopened.close();
  });

  it("backfills an older store in place", () => {
    const p = tmpDb();
    dbs.push(p);
    const store = new VectorStore(p, 2);
    put(store, "o/r:pr:1", [3, 0]);
    store.setMeta("vector_geometry_version", "0");
    store.close();

    const reopened = new VectorStore(p, 2);
    const migrated = reopened.backfillVectorGeometry();
    const hits = reopened.search(new Float32Array([1, 0]), 10, 0.99);
    reopened.close();
    expect(migrated).toBe(1);
    expect(hits.map((h) => h.id)).toContain("o/r:pr:1");
  });
});
