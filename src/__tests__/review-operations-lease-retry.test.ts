import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Account, Evidence, Kind, Model, Source } from "../review-operations/contracts.js";
import { batches, hash } from "../review-operations/contracts.js";
import { blobHash, coverageManifest } from "../review-operations/integrity.js";
import { runOperations } from "../review-operations/runner.js";
import { LeaseLostError, OperationsStore } from "../review-operations/store.js";

const dirs: string[] = [];
const stores: OperationsStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) if (s.db.open) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "prism-v5-lease-"));
  dirs.push(dir);
  const store = new OperationsStore(join(dir, "v5.sqlite"));
  stores.push(store);
  return { dir, store };
}
const repo = "example/project";
const evidence = (number: number, extra: Partial<Evidence> = {}): Evidence => {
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
    ...extra,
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
};
const perItem = batches(evidence(1)).length;
const answer = { summary: "Unverified candidate", category: "human_review", findings: [], uncertainty: [] };
const account = (id: string): Account => ({
  id,
  model: "fake-model",
  endpoint: "https://invalid.example/v1/chat/completions",
  keyEnv: "FAKE_KEY",
  leaseKey: `lease-${id}`,
});
const sourceOf = (get: (n: number) => Evidence): Source => ({
  inventory: async () => [],
  get: async (_r, _k, n) => get(n),
});
const expireLeases = (store: OperationsStore) =>
  store.db.prepare("UPDATE v5_jobs SET expires=? WHERE owner IS NOT NULL").run(Date.now() - 1);
const run = (
  store: OperationsStore,
  dir: string,
  source: Source,
  model: Model,
  extra: Partial<Parameters<typeof runOperations>[0]> = {},
) =>
  runOperations({
    store,
    source,
    model,
    accounts: [account("a")],
    repo,
    kind: "pr" as Kind,
    runId: "run",
    budget: 10,
    output: join(dir, "drafts"),
    ...extra,
  });
const jobsOf = (store: OperationsStore) =>
  store.jobs(repo, "pr").map((j) => ({ number: j.number, state: j.state, reason: j.reason, owner: j.owner }));

describe("Worker lease loss", () => {
  it("settles a lease lost during a paid call as uncertain, recoverable and acknowledgeable", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    store.put(evidence(2));
    let calls = 0;
    await expect(
      run(store, dir, sourceOf(evidence), async () => {
        calls++;
        expireLeases(store);
        return { value: answer };
      }),
    ).resolves.toBeDefined();
    expect(calls).toBe(1);
    const attempts = store.db.prepare("SELECT id,state FROM v5_attempts").all() as { id: string; state: string }[];
    expect(attempts).toEqual([{ id: expect.any(String), state: "uncertain" }]);
    expect(jobsOf(store)[0]).toMatchObject({ number: 1, state: "paused", reason: "uncertain_request", owner: null });
    expect(store.db.prepare("SELECT state FROM v5_runs").get()).not.toEqual({ state: "running" });
    expect(store.db.prepare("SELECT COUNT(*) n FROM v5_leases").get()).toEqual({ n: 0 });

    // The charged attempt blocks the account until an operator acknowledges it.
    await run(
      store,
      dir,
      sourceOf(evidence),
      async () => {
        calls++;
        return { value: answer };
      },
      { runId: "second" },
    );
    expect(calls).toBe(1);
    store.recover(repo, "pr");
    store.acknowledgeUncertain(repo, "pr", attempts[0].id);
    await run(
      store,
      dir,
      sourceOf(evidence),
      async () => {
        calls++;
        return { value: answer };
      },
      { runId: "third" },
    );
    // Acknowledged retry redoes item 1 in full, then item 2.
    expect(calls).toBe(1 + 2 * perItem);
    expect(store.snapshot(repo, "pr").counts.completed_current).toBe(2);
    expect(store.snapshot(repo, "pr").runs.every((r) => r.state !== "running")).toBe(true);
  });

  it("returns a job whose lease expired before any paid call to the claimable queue", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    let gets = 0;
    let calls = 0;
    const source = sourceOf((n) => {
      if (gets++ === 0) expireLeases(store);
      return evidence(n);
    });
    await run(store, dir, source, async () => {
      calls++;
      return { value: answer };
    });
    expect(calls).toBe(0);
    expect(jobsOf(store)[0]).toMatchObject({ state: "partial", reason: "recovered_checkpoint", owner: null });
    await run(
      store,
      dir,
      source,
      async () => {
        calls++;
        return { value: answer };
      },
      { runId: "second" },
    );
    expect(calls).toBe(perItem);
    expect(store.snapshot(repo, "pr").counts.completed_current).toBe(1);
  });

  it("lets sibling workers finish when one worker loses its lease", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    store.put(evidence(2));
    let siblingFinished = false;
    const model: Model = async (acct) => {
      if (acct.id === "a") {
        store.db.prepare("UPDATE v5_jobs SET expires=? WHERE owner IS NOT NULL AND number=1").run(Date.now() - 1);
        return { value: answer };
      }
      await new Promise((r) => setTimeout(r, 50));
      siblingFinished = true;
      return { value: answer };
    };
    await expect(
      run(store, dir, sourceOf(evidence), model, { accounts: [account("a"), account("b")] }),
    ).resolves.toBeDefined();
    expect(siblingFinished).toBe(true);
    expect(jobsOf(store).find((j) => j.number === 2)).toMatchObject({ state: "completed_current", owner: null });
    expect(jobsOf(store).find((j) => j.number === 1)).toMatchObject({ state: "paused", reason: "uncertain_request" });
    expect(store.db.prepare("SELECT state FROM v5_runs").get()).not.toEqual({ state: "running" });
  });

  it("settles an in-flight attempt when another process marked the job stale during the call", () => {
    const { store } = setup();
    store.put(evidence(1));
    store.startRun("r", 5);
    const job = store.claim(repo, "pr", "w")!;
    const attempt = store.reserve("r", job, "a", "m", 0, "h", "w", 3)!;
    // A concurrent reconcile observes new evidence, then the suspended worker's lease lapses.
    store.put(evidence(1, { body: "edited" }));
    expireLeases(store);
    expect(() => store.finish(attempt, "completed", answer, undefined, undefined, "w")).toThrow(LeaseLostError);
    store.release(job.id, "w");
    expect(store.db.prepare("SELECT state FROM v5_attempts WHERE id=?").get(attempt)).toEqual({ state: "uncertain" });
    store.acknowledgeUncertain(repo, "pr", attempt);
  });

  it("recover settles an attempt stranded on an ownerless non-active job", () => {
    const { store } = setup();
    store.put(evidence(1));
    store.startRun("r", 5);
    const job = store.claim(repo, "pr", "dead")!;
    const attempt = store.reserve("r", job, "a", "m", 0, "h", "dead", 3)!;
    // Shape left by the previous release() when the job had gone stale mid-call.
    store.db.prepare("UPDATE v5_jobs SET owner=NULL,expires=NULL,state='stale' WHERE id=?").run(job.id);
    expect(store.recover(repo, "pr").uncertain).toBe(1);
    store.acknowledgeUncertain(repo, "pr", attempt);
    expect(jobsOf(store)[0]).toMatchObject({ state: "stale" });
  });

  it("recover sweeps an orphaned active job left by an older release", () => {
    const { store } = setup();
    store.put(evidence(1));
    store.startRun("r", 5);
    const job = store.claim(repo, "pr", "dead")!;
    const attempt = store.reserve("r", job, "a", "m", 0, "h", "dead", 3)!;
    // Shape left behind by the previous release(): owner cleared, state still active.
    store.db.prepare("UPDATE v5_jobs SET owner=NULL,expires=NULL WHERE id=?").run(job.id);
    expect(store.recover(repo, "pr")).toEqual({ resumed: 0, uncertain: 1 });
    expect(jobsOf(store)[0]).toMatchObject({ state: "paused", reason: "uncertain_request" });
    store.acknowledgeUncertain(repo, "pr", attempt);
    expect(jobsOf(store)[0]).toMatchObject({ state: "partial", reason: "recovered_checkpoint" });
  });
});

describe("Transient failure retry", () => {
  const ok: Model = async () => ({ value: answer });
  it.each(["Provider HTTP 503", "Provider HTTP 429"])("retries a job after %s in a later run", async (message) => {
    const { store, dir } = setup();
    store.put(evidence(1));
    let calls = 0;
    await run(store, dir, sourceOf(evidence), async () => {
      calls++;
      throw new Error(message);
    });
    expect(calls).toBe(1);
    expect(jobsOf(store)[0]).toMatchObject({ state: "partial", reason: "transient_failure" });
    expect(store.db.prepare("SELECT state FROM v5_attempts").all()).toEqual([{ state: "failed" }]);
    await run(store, dir, sourceOf(evidence), ok, { runId: "second" });
    expect(store.snapshot(repo, "pr").counts.completed_current).toBe(1);
  });

  it("does not let a sibling re-claim a transiently failed job in the same run", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    let calls = 0;
    await run(
      store,
      dir,
      sourceOf(evidence),
      async () => {
        calls++;
        throw new Error("Provider HTTP 502");
      },
      { accounts: [account("a"), account("b"), account("c")] },
    );
    expect(calls).toBe(1);
  });

  it("caps paid retries per job and then fails it permanently", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    let calls = 0;
    const broken: Model = async () => {
      calls++;
      throw new Error("Provider HTTP 500");
    };
    for (let i = 0; i < 6; i++) await run(store, dir, sourceOf(evidence), broken, { runId: `r${i}` });
    expect(calls).toBe(3);
    expect(jobsOf(store)[0]).toMatchObject({ state: "failed", reason: "retry_limit" });
  });

  it("keeps permanent provider failures failed", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    let calls = 0;
    const denied: Model = async () => {
      calls++;
      throw new Error("Provider HTTP 401");
    };
    await run(store, dir, sourceOf(evidence), denied);
    await run(store, dir, sourceOf(evidence), denied, { runId: "second" });
    expect(calls).toBe(1);
    expect(jobsOf(store)[0]).toMatchObject({ state: "failed", reason: "provider_refused" });
  });

  it("parks GitHub cooldowns without counting them and stops all workers from claiming", async () => {
    const { store, dir } = setup();
    for (let n = 1; n <= 4; n++) store.put(evidence(n));
    let gets = 0;
    let cooling = true;
    const source = sourceOf((n) => {
      gets++;
      if (cooling)
        throw Object.assign(new Error("GitHub rate/permission limit (403); cooldown"), { retryAt: Date.now() + 60000 });
      return evidence(n);
    });
    await run(store, dir, source, ok, { accounts: [account("a"), account("b")] });
    expect(gets).toBeLessThanOrEqual(2);
    const parked = ["github_cooldown", "github_window_exceeded"];
    expect(jobsOf(store).filter((j) => j.state === "partial" && parked.includes(j.reason ?? "")).length).toBe(gets);
    // Cooldowns are systemic, not the item's fault: many of them never exhaust the retry cap.
    for (let i = 0; i < 4; i++) await run(store, dir, source, ok, { runId: `cool${i}` });
    cooling = false;
    await run(store, dir, source, ok, { runId: "after" });
    expect(store.snapshot(repo, "pr").counts.completed_current).toBe(4);
  });

  it("retries GitHub server errors seen before any paid call", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    let fail = true;
    const source = sourceOf((n) => {
      if (fail) throw new Error("GitHub read failed (502); inventory is incomplete");
      return evidence(n);
    });
    await run(store, dir, source, ok);
    expect(jobsOf(store)[0]).toMatchObject({ state: "partial", reason: "transient_failure" });
    fail = false;
    await run(store, dir, source, ok, { runId: "second" });
    expect(store.snapshot(repo, "pr").counts.completed_current).toBe(1);
  });

  it("does not count unpaid GitHub failures toward the paid retry cap", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    const source = sourceOf(() => {
      throw new Error("GitHub read failed (502); inventory is incomplete");
    });
    for (let i = 0; i < 5; i++) await run(store, dir, source, ok, { runId: `gh${i}` });
    expect(jobsOf(store)[0]).toMatchObject({ state: "partial", reason: "transient_failure" });
    expect(store.snapshot(repo, "pr").runs.reduce((n, r) => n + r.spent, 0)).toBe(0);
  });

  it("marks a job cancelled before any paid call as recoverable", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    const controller = new AbortController();
    const source = sourceOf(() => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });
    await run(store, dir, source, ok, { signal: controller.signal });
    expect(jobsOf(store)[0]).toMatchObject({ state: "paused", reason: "cancelled" });
    expect(store.recover(repo, "pr").resumed).toBe(1);
  });
});

describe("Checkpoint reuse across evidence versions", () => {
  const big = (ci: string, extra: Partial<Evidence> = {}) =>
    evidence(1, { body: "B".repeat(30000), events: [{ event: "CI_changed", state: ci }], ...extra });

  it("reuses paid batches whose reviewed content did not change after a CI flip", async () => {
    const { store, dir } = setup();
    expect(batches(big("pending"))).toHaveLength(3);
    store.put(big("pending"));
    let ci = "pending";
    let calls = 0;
    const model: Model = async () => {
      calls++;
      ci = "success";
      return { value: answer };
    };
    await run(
      store,
      dir,
      sourceOf(() => big(ci)),
      model,
    );
    expect(calls).toBe(1);
    // Only the batch containing the CI event changed; the body prefix and the file are unchanged.
    expect(store.snapshot(repo, "pr").estimatedMinimumEvidenceBatches).toBe(2);
    await run(
      store,
      dir,
      sourceOf(() => big(ci)),
      model,
      { runId: "second" },
    );
    expect(calls).toBe(3);
    expect(store.snapshot(repo, "pr").counts.completed_current).toBe(1);
    const manifest = JSON.parse(
      readFileSync(join(dir, "drafts", readdirSync(join(dir, "drafts")).find((f) => f.endsWith(".json"))!), "utf8"),
    );
    expect(manifest.reusedCheckpoints).toHaveLength(1);
    expect(manifest.attempts).toHaveLength(2);
  });

  it("does not reuse checkpoints across a head change", async () => {
    const { store, dir } = setup();
    store.put(big("pending"));
    let head = "head1";
    let calls = 0;
    const model: Model = async () => {
      calls++;
      head = "head2";
      return { value: answer };
    };
    await run(
      store,
      dir,
      sourceOf(() => big("pending", { head })),
      model,
    );
    expect(calls).toBe(1);
    await run(
      store,
      dir,
      sourceOf(() => big("pending", { head })),
      model,
      { runId: "second" },
    );
    expect(calls).toBe(4);
  });

  it("keeps reviewing other items after one goes stale", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    store.put(evidence(2));
    let calls = 0;
    const source = sourceOf((n) => (n === 1 ? evidence(1, { body: "edited" }) : evidence(n)));
    await run(store, dir, source, async () => {
      calls++;
      return { value: answer };
    });
    // Item 2 is reviewed in the same run; refreshed item 1 waits for the next run.
    expect(calls).toBe(perItem);
    expect(jobsOf(store).find((j) => j.number === 2)).toMatchObject({ state: "completed_current" });
    expect(
      jobsOf(store)
        .filter((j) => j.number === 1)
        .map((j) => j.state)
        .sort(),
    ).toEqual(["pending", "stale"]);
  });
});

describe("Draft markdown export", () => {
  it("fences model output with a fence longer than any backtick run it contains", async () => {
    const { store, dir } = setup();
    store.put(evidence(1));
    const hostile = { ...answer, summary: "done\n```\n# injected heading\n`````" };
    await run(store, dir, sourceOf(evidence), async () => ({ value: hostile }));
    const drafts = join(dir, "drafts");
    const markdown = readFileSync(join(drafts, readdirSync(drafts).find((f) => f.endsWith(".md"))!), "utf8");
    const fences = markdown.split("\n").filter((line) => /^`{3,}/.test(line));
    expect(fences).toHaveLength(2);
    const [open, close] = fences;
    expect(open).toMatch(/^`+json$/);
    expect(close).toBe(open.replace("json", ""));
    const body = markdown.slice(markdown.indexOf(open) + open.length + 1, markdown.lastIndexOf(close));
    expect(body).toContain("`````");
    const longest = Math.max(...(body.match(/`+/g) ?? [""]).map((run) => run.length));
    expect(close.length).toBeGreaterThan(longest);
    expect(JSON.parse(body).attempts[0].result).toContain("`````");
  });
});
