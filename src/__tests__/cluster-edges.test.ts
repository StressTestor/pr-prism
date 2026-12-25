import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rowsCompared = vi.hoisted(() => [] as number[]);
vi.mock("../cosine-rows.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../cosine-rows.js")>();
  return {
    ...original,
    createCosineRows: () => {
      const cosineRows = original.createCosineRows();
      let calls = 0;
      return ((vectors, visit, rows) => {
        // The first set is the search for pairs, the others are the statistics of each cluster.
        if (calls++ === 0 && rows !== undefined) rowsCompared.push(rows);
        return cosineRows(vectors, visit, rows);
      }) as import("../cosine-rows.js").CosineRows;
    },
  };
});

import { findDuplicateClusters } from "../cluster.js";
import { VectorStore } from "../store.js";
import type { PRItem } from "../types.js";

const DIMS = 6;
const REPO = "a/b";
let dir: string;
let path: string;
let store: VectorStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prism-edges-"));
  path = join(dir, "prism.db");
  store = new VectorStore(path, DIMS);
  rowsCompared.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function mulberry(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function put(number: number, embedding: Float32Array | null, repo = REPO): void {
  store.upsert({
    id: `${repo}:issue:${number}`,
    type: "issue",
    number,
    repo,
    title: `item ${number}`,
    bodySnippet: "",
    embedding,
    metadata: { author: "someone" },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  });
}

function clusters(threshold = 0.9, from = store, repo: string | string[] = REPO) {
  const items = from.getAllItemsMulti([repo].flat()) as unknown as PRItem[];
  return findDuplicateClusters(from, items, { threshold, repo }).map((c) => ({
    items: c.items.map((item) => `${item.repo}#${item.number}`),
    best: c.bestPick.number,
    avg: c.avgSimilarity,
    min: c.minSimilarity,
  }));
}

/** The answer of a database that has the same vectors and nothing saved. */
function fromScratch(threshold = 0.9, repo: string | string[] = REPO) {
  const fresh = new Proxy(store, {
    get(target, key) {
      if (key === "getClusterEdges") return () => undefined;
      if (key === "saveClusterEdges") return () => {};
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const seen = rowsCompared.length;
  const answer = clusters(threshold, fresh, repo);
  rowsCompared.length = seen;
  return answer;
}

const point = (rnd: () => number) => Float32Array.from({ length: DIMS }, () => rnd() - 0.5);

function fill(count: number, rnd = mulberry(1)): void {
  for (let number = 1; number <= count; number++) put(number, point(rnd));
}

describe("saved cluster edges", () => {
  it("compares nothing when no vector changed, also in the next process", () => {
    fill(80);
    const first = clusters();
    expect(first.length).toBeGreaterThan(0);
    expect(rowsCompared).toEqual([80]);
    store.close();
    store = new VectorStore(path, DIMS);
    expect(clusters()).toEqual(first);
    expect(rowsCompared).toEqual([80]);
  });

  it("compares only new and changed vectors", () => {
    fill(80);
    clusters();
    const rnd = mulberry(2);
    put(5, point(rnd));
    put(81, point(rnd));
    expect(clusters()).toEqual(fromScratch());
    expect(rowsCompared).toEqual([80, 2]);
  });

  it("notices a vector that something else replaced", () => {
    fill(40);
    clusters();
    store.upsertEmbeddingOnly(`${REPO}:issue:1`, store.getEmbedding(`${REPO}:issue:2`) as Float32Array);
    expect(clusters()).toEqual(fromScratch());
    expect(rowsCompared).toEqual([40, 1]);
  });

  it("answers like a full comparison through random changes", () => {
    for (let seed = 1; seed <= 25; seed++) {
      const rnd = mulberry(seed);
      const thresholds = [0.7, 0.85, 0.95];
      const repos = [REPO, "c/d"];
      for (let step = 0; step < 12; step++) {
        for (let change = Math.floor(rnd() * 12); change > 0; change--) {
          const number = 1 + Math.floor(rnd() * 60);
          const repo = repos[Math.floor(rnd() * 2)];
          const kind = rnd();
          const other = store.getEmbedding(`${REPO}:issue:${1 + Math.floor(rnd() * 60)}`);
          if (kind < 0.1) put(number, null, repo);
          else if (kind < 0.2) put(number, new Float32Array(DIMS), repo);
          else if (kind < 0.45 && other) put(number, other, repo);
          else put(number, point(rnd), repo);
        }
        const threshold = thresholds[Math.floor(rnd() * 3)];
        const scope = rnd() < 0.3 ? repos : REPO;
        expect(clusters(threshold, store, scope)).toEqual(fromScratch(threshold, scope));
      }
    }
  });

  it("keeps thresholds apart", () => {
    fill(60);
    expect(clusters(0.95)).toEqual(fromScratch(0.95));
    expect(clusters(0.7)).toEqual(fromScratch(0.7));
    expect(clusters(0.95)).toEqual(fromScratch(0.95));
    expect(rowsCompared).toEqual([60, 60]);
  });

  it("starts over when the saved data is damaged", () => {
    fill(40);
    const expected = clusters();
    const db = new Database(path);
    const { data } = db.prepare("SELECT data FROM cluster_edges").get() as { data: Buffer };
    const flipped = Buffer.from(data);
    flipped[flipped.length - 1] ^= 1;
    for (const damaged of [Buffer.alloc(0), Buffer.alloc(40), data.subarray(0, data.length - 8), flipped]) {
      db.prepare("UPDATE cluster_edges SET data = ?").run(damaged);
      expect(clusters()).toEqual(expected);
    }
    db.close();
    expect(rowsCompared).toEqual([40, 40, 40, 40, 40]);
  });

  it("answers at once, without saving, while another process holds the write lock", () => {
    fill(40);
    const other = new Database(path);
    other.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    const answer = clusters();
    expect(performance.now() - start).toBeLessThan(2000);
    other.exec("ROLLBACK");
    other.close();
    expect(answer).toEqual(fromScratch());
    expect(clusters()).toEqual(answer);
    expect(clusters()).toEqual(answer);
    expect(rowsCompared).toEqual([40, 40]);
  });

  it("keeps the last eight entries", () => {
    fill(10);
    for (let step = 0; step < 12; step++) clusters(0.5 + step / 100);
    const db = new Database(path);
    expect(db.prepare("SELECT COUNT(*) FROM cluster_edges").pluck().get()).toBe(8);
    db.close();
  });
});
