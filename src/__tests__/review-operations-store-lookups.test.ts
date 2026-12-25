import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { batches, type Evidence, hash } from "../review-operations/contracts.js";
import { blobHash, coverageManifest } from "../review-operations/integrity.js";
import { OperationsStore } from "../review-operations/store.js";

const INDEX = "v5_attempts_incomplete";
const REPO = "example/project";
const dirs: string[] = [];
const stores: OperationsStore[] = [];
function open(file: string, readonly = false) {
  const store = new OperationsStore(file, readonly);
  stores.push(store);
  return store;
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "prism-lookups-"));
  dirs.push(dir);
  const file = join(dir, "v5.sqlite");
  return { dir, file, store: open(file) };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function evidence(number: number, files = 2, extra: Partial<Evidence> = {}): Evidence {
  const e: Evidence = {
    repo: REPO,
    kind: "pr",
    number,
    state: "open",
    title: `Item ${number}`,
    body: "body",
    author: "contributor",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-02",
    head: `head${number}`,
    base: "base",
    labels: [],
    comments: [],
    events: [],
    files: Array.from({ length: files }, (_, i) => {
      const before = `old ${number} ${i}\n`;
      const after = `new ${number} ${i}\n`.repeat(i + 1);
      return {
        path: `src/${i}.ts`,
        patch: `@@ -1 +1 @@\n-${before}+${after}`,
        status: "modified",
        source: {
          before,
          after,
          baseBlob: blobHash(Buffer.from(before)),
          headBlob: blobHash(Buffer.from(after)),
          baseMode: "100644",
          headMode: "100644",
        },
      };
    }),
    limitations: [],
    observedAt: "2026-01-03",
    ...extra,
  };
  e.coverage = {
    version: 1,
    expectedFiles: e.files.length,
    mergeBase: "base",
    manifestHash: hash(coverageManifest(e.files)),
  };
  return e;
}
// Inserts one attempt per listed batch, all inside the last-hour throughput window unless told otherwise.
function attempts(store: OperationsStore, job: string, e: Evidence, state: string, which: number[], finished: number) {
  const plan = batches(e);
  for (const batch of which)
    store.db
      .prepare(
        "INSERT INTO v5_attempts(id,run,job,account,model,batch,batch_hash,state,result,started,finished,latency) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        `${job.slice(0, 8)}-${state}-${batch}`,
        "run",
        job,
        "account",
        "model",
        batch,
        plan[batch].hash,
        state,
        "{}",
        finished - 10000,
        finished,
        5000,
      );
}
const evidenceParses = (spy: { mock: { calls: unknown[][] } }, stored: Set<string>) =>
  spy.mock.calls.filter(([text]) => typeof text === "string" && stored.has(text)).length;

describe("V5 attempt lookups", () => {
  it("claims, reserves, settles and acknowledges without scanning the attempts table", () => {
    const { store } = setup();
    for (let n = 1; n <= 3; n++) store.put(evidence(n));
    store.startRun("run", 10);
    // Collect the statements the store really runs, so this test cannot drift from them.
    const used = new Set<string>();
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = ((sql: string) => {
      used.add(sql);
      return prepare(sql);
    }) as typeof store.db.prepare;
    const job = store.claim(REPO, "pr", "worker")!;
    const attempt = store.reserve("run", job, "account", "model", 0, "hash", "worker", 3)!;
    expect(attempt).toBeDefined();
    expect(store.release(job.id, "worker")).toBe(true);
    store.recover(REPO, "pr");
    expect(store.paidFailures(job.id)).toBe(0);
    store.acknowledgeUncertain(REPO, "pr", attempt);
    store.db.prepare = prepare as typeof store.db.prepare;

    const lookups = [...used].filter((sql) => /v5_attempts\b/.test(sql) && !sql.startsWith("INSERT"));
    expect(lookups.length).toBeGreaterThanOrEqual(8);
    for (const sql of lookups) {
      const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split("?").length - 1).fill("x")) as {
        detail: string;
      }[];
      expect(plan.map((row) => row.detail).filter((detail) => /^SCAN (a|v5_attempts)\b/.test(detail))).toEqual([]);
    }
  });
  it("leaves insertion order to every query that lists attempts", () => {
    const { store } = setup();
    const e = evidence(1);
    const job = store.put(e);
    const now = Date.now();
    // Same start time on purpose: only insertion order separates these rows.
    attempts(store, job, e, "uncertain_acknowledged", [0], now);
    attempts(store, job, e, "failed", [1], now);
    attempts(store, job, e, "completed", [0, 1, 2], now);
    const inserted = store.db.prepare("SELECT id FROM v5_attempts ORDER BY rowid").pluck().all();
    // The draft export in runner.ts reads a job's attempts without an ORDER BY.
    expect(store.db.prepare("SELECT id FROM v5_attempts WHERE job=?").pluck().all(job)).toEqual(inserted);
    expect(store.snapshot(REPO, "pr").attempts.map((a) => a.id)).toEqual(inserted);
  });
  it("adds the index to an existing file on a writable open only, without a schema version change or backup", () => {
    const { dir, file, store } = setup();
    const e = evidence(1);
    const job = store.put(e);
    attempts(store, job, e, "completed", [0], Date.now());
    store.db.exec(`DROP INDEX ${INDEX}`);
    const version = store.db.pragma("user_version", { simple: true });
    const indexed = (s: OperationsStore) =>
      s.db.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?").pluck().get(INDEX);

    const reader = open(file, true);
    expect(indexed(reader)).toBe(0);
    const before = reader.snapshot(REPO, "pr");
    expect(before.requests.reserved).toBe(1);
    expect(indexed(reader)).toBe(0);

    const writer = open(file);
    expect(indexed(writer)).toBe(1);
    expect(writer.db.pragma("user_version", { simple: true })).toBe(version);
    expect(readdirSync(dir).filter((name) => name.endsWith(".backup"))).toEqual([]);
    expect(reader.snapshot(REPO, "pr")).toEqual(before);
  });
});

describe("V5 snapshot evidence reads", () => {
  it("parses each job's evidence once however many attempts it has", () => {
    const { store } = setup();
    const now = Date.now();
    const put = (e: Evidence, state: string, completed: number[]) => {
      const id = store.put(e);
      attempts(store, id, e, "completed", completed, now - 1000);
      store.set(id, state as never);
      return id;
    };
    const pending = evidence(1, 6);
    const pendingId = put(pending, "pending", [0, 1, 2, 3, 4]);
    put(evidence(2, 6), "completed_current", [0, 1, 2, 3, 4, 5, 6]);
    const old = evidence(3, 6);
    put(old, "pending", [0, 1, 2]);
    put({ ...old, comments: [{ id: 1 }] }, "partial", []);
    store.db.prepare("UPDATE v5_jobs SET reason='budget_stop' WHERE state='partial'").run();
    store.db
      .prepare("UPDATE v5_jobs SET owner='w',expires=?,state='active' WHERE id=?")
      .run(Date.now() + 60000, pendingId);
    const stored = new Set(store.jobs(REPO, "pr").map((j) => j.evidence));
    expect(stored.size).toBe(4);

    const parse = vi.spyOn(JSON, "parse");
    const snap = store.snapshot(REPO, "pr");
    expect(evidenceParses(parse, stored)).toBe(4);
    expect(snap.throughput.evidenceCharsPerSecond).toBeGreaterThan(0);
    expect(snap.active[0].totalBatches).toBe(batches(pending).length);
    // Batches 0 to 2 of the older version of item 3 count for the newer one, except batch 0, which holds the comments.
    expect(snap.estimatedMinimumEvidenceBatches).toBe(2 + (batches(old).length - 2));
  });
  it("counts recent evidence characters of finished and superseded items", () => {
    const { store } = setup();
    const now = Date.now();
    const done = evidence(1, 3);
    const doneId = store.put(done);
    attempts(store, doneId, done, "completed", [0, 1, 2, 3], now - 20000);
    store.set(doneId, "completed_current");
    const stale = evidence(2, 3);
    const staleId = store.put(stale);
    attempts(store, staleId, stale, "completed", [1, 2], now - 1000);
    store.put({ ...stale, head: "moved" });

    const snap = store.snapshot(REPO, "pr");
    const length = (e: Evidence, which: number[]) => which.reduce((n, i) => n + batches(e)[i].text.length, 0);
    const chars = length(done, [0, 1, 2, 3]) + length(stale, [1, 2]);
    expect(snap.throughput.windowSeconds).toBe(29);
    expect(snap.throughput.evidenceCharsPerSecond).toBeCloseTo(chars / 29, 9);
    const backlog = batches({ ...stale, head: "moved" }).reduce((n, b) => n + b.text.length, 0);
    expect(snap.eta.backlogSeconds).toBeCloseTo(backlog / (chars / 29), 9);
    expect(snap.counts).toEqual({ completed_current: 1, pending: 1 });
    expect(snap.staleItems).toBe(1);
  });
  it("reports the batch count of an owned item in any state, and ignores evidence no figure needs", () => {
    const { store } = setup();
    const e = evidence(1, 4, { health: { remaining: "4999", reset: "1767225600" } });
    const id = store.put(e);
    store.set(id, "blocked");
    store.db.prepare("UPDATE v5_jobs SET owner='w',expires=0 WHERE id=?").run(id);
    // A superseded version without attempts is never read, so damage there cannot break the status.
    const old = store.put(evidence(2));
    store.put(evidence(2, 2, { body: "edited" }));
    store.db.prepare("UPDATE v5_jobs SET evidence='not json' WHERE id=?").run(old);

    const snap = store.snapshot(REPO, "pr");
    expect(snap.active).toHaveLength(1);
    expect(snap.active[0]).toMatchObject({ number: 1, state: "blocked", totalBatches: 5, leaseExpired: true });
    expect(snap.rateLimit).toEqual({ remaining: "4999", reset: "1767225600" });
    expect(snap.totalOpen).toBe(2);
    expect(snap.missingCurrent).toBe(2);
  });
});
