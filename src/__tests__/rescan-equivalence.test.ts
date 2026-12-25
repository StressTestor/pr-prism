import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScan } from "../pipeline.js";
import { VectorStore } from "../store.js";
import { DIMENSIONS, FakeGitHub, type FakeItem, scanContext } from "./fake-github.js";

/** More seeds for a longer local run: RESCAN_SEEDS=200 npx vitest run rescan-equivalence */
const SEEDS = Array.from({ length: Number(process.env.RESCAN_SEEDS ?? 3) }, (_, i) => i + 1);
const ROUNDS = 7;

/** mulberry32 */
function randomFrom(seed: number) {
  let s = seed;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  return { next, int, pick: <T>(from: T[]): T | undefined => from[int(from.length)] };
}
type Random = ReturnType<typeof randomFrom>;

/** One random thing that happens on GitHub. */
function change(github: FakeGitHub, random: Random): void {
  // zero now and then, so several items share one second
  github.now += random.int(4) * random.int(1200) * 1000;
  const tag = random.int(1e6);
  const pr = random.pick(github.list("PullRequest"));
  const issue = random.pick(github.list("Issue"));
  const closedPR = random.pick(github.list("PullRequest", ["CLOSED"]));
  const closedIssue = random.pick(github.list("Issue", ["CLOSED"]));
  const target = random.pick(github.list("Issue"));
  const on = (item: FakeItem | undefined, act: (item: FakeItem) => void) => () => item && act(item);
  const refs = (numbers: number[], repo = "owner/repo") => ({
    totalCount: numbers.length,
    nodes: numbers.map((number) => ({ number, repository: { nameWithOwner: repo } })),
  });

  const actions: Array<() => void> = [
    () => github.add("PullRequest", { body: "x".repeat(random.int(900)) }),
    () => github.add("Issue", { author: null }),
    on(pr, (p) => github.update(p, { title: `edited ${tag}`, labels: { nodes: [{ name: `l${tag}` }] } })),
    on(pr, (p) =>
      github.update(p, {
        headRefOid: `sha-${tag}`,
        additions: tag,
        changedFiles: 3,
        files: { totalCount: 1, nodes: [{ path: random.int(2) ? "src/a.test.ts" : "src/b.ts" }] },
        statusCheckRollup: null,
      }),
    ),
    on(pr, (p) => github.updateInPlace(p, { body: `edited in place ${tag}` })),
    on(pr, (p) => github.close(p)),
    on(pr, (p) => github.remove(p)),
    on(closedPR, (p) => github.reopen(p)),
    on(pr, (p) =>
      github.updateSilently(p, { statusCheckRollup: random.pick([null, { state: "SUCCESS" }, { state: "ERROR" }]) }),
    ),
    on(pr, (p) => github.updateSilently(p, { statusCheckRollup: { state: "FAILURE" } })),
    on(pr, (p) => github.updateSilently(p, { reviews: { totalCount: random.int(5) } })),
    on(pr, (p) => github.updateSilently(p, { labels: { nodes: [{ name: `renamed ${tag}` }] } })),
    on(pr, (p) => github.updateSilently(p, { closingIssuesReferences: refs(target ? [target.node.number] : []) })),
    on(pr, (p) => github.updateSilently(p, { closingIssuesReferences: refs([tag], "other/repo") })),
    on(pr, (p) =>
      github.updateSilently(p, { author: random.int(3) ? { login: `new${tag}`, __typename: "User" } : null }),
    ),
    on(issue, (i) => github.update(i, { body: `edited ${tag}`, labels: { nodes: [] } })),
    on(issue, (i) => github.close(i)),
    on(issue, (i) => github.remove(i)),
    on(closedIssue, (i) => github.reopen(i)),
  ];
  actions[random.int(actions.length)]();
}

async function scan(dbPath: string, github: FakeGitHub, opts: { full?: boolean } = {}, failAfterRows = Infinity) {
  const store = new VectorStore(dbPath, DIMENSIONS, "test-model");
  const upsert = store.upsert.bind(store);
  let stored = 0;
  store.upsert = (item) => {
    if (stored++ >= failAfterRows) throw new Error("killed");
    upsert(item);
  };
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
  github.requests = [];
  try {
    await runScan(scanContext(store, github.client()), { ...opts, json: true });
  } finally {
    log.mockRestore();
    store.close();
  }
  const { newItems, skipped, total } = JSON.parse(lines.find((line) => line.startsWith("{"))!);
  return { counts: { newItems, skipped, total }, kinds: new Set(github.requests.map((r) => r.kind)) };
}

/** Everything a scan stores: each items column in insertion order, and each vector. */
function contents(dbPath: string) {
  const db = new Database(dbPath);
  sqliteVec.load(db);
  const items = db.prepare("SELECT rowid, * FROM items ORDER BY rowid").all();
  const vectors = db.prepare("SELECT id, hex(embedding) AS vector FROM vec_items ORDER BY id").all();
  db.close();
  return { items, vectors };
}

function loseVectors(dbPath: string, random: Random, count: number): void {
  const store = new VectorStore(dbPath, DIMENSIONS, "test-model");
  const ids = store.getAllItems("owner/repo").map((item) => item.id);
  for (let i = 0; i < count; i++) {
    (store as any).db.prepare("DELETE FROM vec_items WHERE id = ?").run(random.pick(ids));
  }
  store.close();
}

describe("a repeat scan against a full pass over the same changes", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-rescan-"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(SEEDS)("stores the same rows and vectors and reports the same counts (seed %i)", async (seed) => {
    const random = randomFrom(seed);
    const github = new FakeGitHub();
    for (let i = 0; i < 330; i++) {
      github.now += random.int(1800) * 1000;
      github.add(random.next() < 0.65 ? "PullRequest" : "Issue");
    }
    const db = join(dir, "repeat.db");
    const fullDb = join(dir, "full.db");
    await scan(db, github);

    for (let round = 1; round <= ROUNDS; round++) {
      const where = `seed ${seed}, round ${round}`;
      if (random.next() < 0.4) {
        // things change while a scan runs, and enough time passes per request to outlast the marker's overlap
        github.intercept = () => {
          github.now += random.int(600) * 1000;
          for (let i = random.int(4); i > 0; i--) change(github, random);
        };
        await scan(db, github);
        github.intercept = undefined;
      }
      for (let i = random.int(30); i > 0; i--) change(github, random);
      if (random.next() < 0.3)
        await scan(db, github, {}, random.int(8)).catch((err) => expect(err.message).toBe("killed"));
      if (random.next() < 0.4) loseVectors(db, random, 1 + random.int(12));

      copyFileSync(db, fullDb);
      const full = await scan(fullDb, github, { full: true });
      const repeat = await scan(db, github);

      expect(full.kinds, where).not.toContain("nodes");
      expect(repeat.kinds, where).toContain("nodes");
      expect(contents(db), where).toEqual(contents(fullDb));
      expect(repeat.counts, where).toEqual(full.counts);
    }
  });
});
