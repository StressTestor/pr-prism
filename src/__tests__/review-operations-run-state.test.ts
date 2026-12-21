/**
 * A v5 run whose worker rejected must not be recorded like a clean stop, and the
 * worker's error must surface even when recording the run state also fails
 * (a broken database fails both, and the first error is the cause).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Account, Evidence, Kind, Source } from "../review-operations/contracts.js";
import { hash } from "../review-operations/contracts.js";
import { blobHash, coverageManifest } from "../review-operations/integrity.js";
import { runOperations } from "../review-operations/runner.js";
import { OperationsStore } from "../review-operations/store.js";

const dirs: string[] = [];
const stores: OperationsStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) if (s.db.open) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const repo = "example/project";
function evidence(number: number): Evidence {
  const e: Evidence = {
    repo,
    kind: "pr",
    number,
    state: "open",
    title: `Item ${number}`,
    body: "body",
    author: "contributor",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-02",
    head: "head1",
    base: "base1",
    labels: [],
    comments: [],
    events: [],
    files: [{ path: "src/a.ts", patch: "@@ -1 +1 @@\n-old\n+new\n", status: "modified" }],
    limitations: [],
    observedAt: "2026-01-03",
  };
  e.files[0].source = {
    before: "old\n",
    after: "new\n",
    baseBlob: blobHash(Buffer.from("old\n")),
    headBlob: blobHash(Buffer.from("new\n")),
    baseMode: "100644",
    headMode: "100644",
  };
  e.coverage = { version: 1, expectedFiles: 1, mergeBase: "base1", manifestHash: hash(coverageManifest(e.files)) };
  return e;
}

const answer = { summary: "Unverified candidate", category: "human_review", findings: [], uncertainty: [] };
const account: Account = {
  id: "a",
  model: "fake-model",
  endpoint: "https://invalid.example/v1/chat/completions",
  keyEnv: "FAKE_KEY",
  leaseKey: "lease-a",
};
const source: Source = { inventory: async () => [], get: async (_r, _k, n) => evidence(n) };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "prism-v5-runstate-"));
  dirs.push(dir);
  const store = new OperationsStore(join(dir, "v5.sqlite"));
  stores.push(store);
  store.put(evidence(1));
  return { dir, store };
}

const run = (store: OperationsStore, dir: string) =>
  runOperations({
    store,
    source,
    model: async () => ({ value: answer }),
    accounts: [account],
    repo,
    kind: "pr" as Kind,
    runId: "run",
    budget: 10,
    output: join(dir, "drafts"),
  });

const runState = (store: OperationsStore) =>
  (store.db.prepare("SELECT state FROM v5_runs WHERE id='run'").get() as { state: string }).state;

/** Make the worker's claim throw a database-level error, as a locked or vanished db would. */
function breakClaim(store: OperationsStore, error: Error) {
  store.claim = () => {
    throw error;
  };
}

describe("v5 run state after a worker rejects", () => {
  it("positive control: a clean run with budget left is recorded as stopped", async () => {
    const { store, dir } = setup();
    await run(store, dir);
    expect(runState(store)).toBe("stopped");
  });

  it("records the run as failed and rethrows the worker's error", async () => {
    const { store, dir } = setup();
    const cause = new Error("disk I/O error");
    breakClaim(store, cause);
    await expect(run(store, dir)).rejects.toBe(cause);
    expect(runState(store)).toBe("failed");
  });

  it("still rethrows the worker's error when recording the run state also fails", async () => {
    const { store, dir } = setup();
    const cause = new Error("disk I/O error");
    breakClaim(store, cause);
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = ((sql: string) => {
      // Only the end-of-run write; the run-start write (state='running') must still work.
      if (sql === "UPDATE v5_runs SET state=? WHERE id=?") throw new Error("state write failed");
      return prepare(sql);
    }) as typeof store.db.prepare;
    await expect(run(store, dir)).rejects.toBe(cause);
  });
});
