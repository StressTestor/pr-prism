/**
 * Seeding the review queue is all or nothing: the three commands that seed hand their
 * jobs to enqueueJobs, which stores them in one transaction.
 */
import { join } from "node:path";
import Database from "better-sqlite3";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHousekeepingCommand } from "../cli/commands/housekeeping.js";
import { registerPipelineCommand } from "../cli/commands/pipeline.js";
import { JevDecisionStore } from "../decisions/decision-store.js";
import { MockDecisionProvider } from "../decisions/mock-provider.js";
import { evaluateJevFirstItem } from "../decisions/triage-v2.js";
import { DurableReviewQueue, type EnqueueReviewJobInput } from "../review-queue.js";
import type { PRItem } from "../types.js";
import { createJevCliFixture, type JevCliFixture, runInFixture } from "./jev-cli-fixture.js";

const REPO = "fixture-owner/fixture-repo";
const ITEMS = [1, 2, 3, 4];

let fixture: JevCliFixture;

beforeEach(() => {
  fixture = createJevCliFixture({ repo: REPO, items: ITEMS.map((number) => ({ number, type: "pr" as const })) });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fixture.cleanup();
});

function job(itemNumber: number, over: Partial<EnqueueReviewJobInput> = {}): EnqueueReviewJobInput {
  return {
    repo: REPO,
    itemType: "pr",
    itemNumber,
    title: `t${itemNumber}`,
    priorityBand: "P2_MODERATE",
    priorityScore: 10,
    inputFingerprint: `fp${itemNumber}`,
    promptSchemaVersion: "v1",
    payload: { isOpen: true },
    ...over,
  };
}

/** Runs SQL on the queue file over a separate connection, as another process would. */
function onQueueFile<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(fixture.queueDbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const storedJobs = () =>
  onQueueFile((db) => db.prepare("SELECT item_number, title, status FROM review_jobs ORDER BY item_number").all());

/** Makes storing one item fail the way a full disk or a constraint would, without touching the code under test. */
function refuseItem(itemNumber: number, action: "ABORT" | "ROLLBACK" = "ABORT"): void {
  new DurableReviewQueue(fixture.queueDbPath).close();
  onQueueFile((db) =>
    db.exec(`
      CREATE TRIGGER refuse_item BEFORE INSERT ON review_jobs WHEN NEW.item_number = ${itemNumber}
      BEGIN SELECT RAISE(${action}, 'item refused'); END
    `),
  );
}

describe("enqueueJobs", () => {
  it("stores and reports the same as enqueueJob called once per job", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const run = (seed: (queue: DurableReviewQueue, jobs: EnqueueReviewJobInput[]) => unknown[]) => {
      const queue = new DurableReviewQueue(":memory:");
      const claimable = job(1, { priorityScore: 20 });
      queue.enqueueJob(claimable);
      const claimed = queue.claimNextJobForAccount("acct-1", 1_000, Date.now());
      queue.completeJobWithCheckpoint({
        jobId: claimed!.jobId,
        accountId: "acct-1",
        leaseId: claimed!.leaseId,
        provider: "p",
        model: "m",
        keyFingerprint: "k",
        result: { summary: "s" },
      });
      // Reviewed already, new, queued already, and the same item twice in one batch.
      queue.enqueueJob(job(3));
      const results = seed(queue, [
        claimable,
        job(2),
        job(3, { title: "renamed" }),
        job(4),
        job(4, { title: "again" }),
      ]);
      const jobs = queue.listJobs();
      queue.close();
      return { results, jobs };
    };

    const batch = run((queue, jobs) => queue.enqueueJobs(jobs));
    const oneByOne = run((queue, jobs) => jobs.map((j) => queue.enqueueJob(j)));
    expect(batch).toEqual(oneByOne);
    expect(batch.results).toHaveLength(5);
    expect(batch.results[0]).toEqual({ jobId: `${REPO}:pr:1`, status: "completed", checkpointReused: true });
    now.mockRestore();
  });

  it.each(["ABORT", "ROLLBACK"] as const)("stores nothing when one job fails (%s)", (action) => {
    refuseItem(3, action);
    const queue = new DurableReviewQueue(fixture.queueDbPath);
    queue.enqueueJob(job(1));
    const before = storedJobs();

    expect(() => queue.enqueueJobs([job(1, { title: "renamed" }), job(2), job(3), job(4)])).toThrow("item refused");
    expect(storedJobs()).toEqual(before);

    // The connection is left usable, with no transaction open.
    queue.enqueueJobs([job(2)]);
    expect(storedJobs()).toHaveLength(2);
    queue.close();
  });

  it("does not wait for the write lock when there is nothing to store", () => {
    const queue = new DurableReviewQueue(fixture.queueDbPath);
    onQueueFile((other) => {
      other.exec("BEGIN IMMEDIATE");
      expect(queue.enqueueJobs([])).toEqual([]);
    });
    queue.close();
  });
});

describe("commands that seed the review queue", () => {
  const COMMANDS = {
    "housekeeping plan": ["housekeeping", "plan", "--seed-queue", "--out"],
    "housekeeping run": ["housekeeping", "run", "--seed-queue", "--out-dir"],
    "pipeline run": ["pipeline", "run", "--from", "7", "--to", "7", "--out-dir"],
  };

  async function seedDecisions(): Promise<void> {
    const store = new JevDecisionStore(fixture.decisionsDbPath);
    for (const number of ITEMS) {
      const item = {
        repo: REPO,
        number,
        type: "pr",
        title: `Item ${number}`,
        body: "",
        author: "a",
        state: "open",
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      } as PRItem;
      const record = await evaluateJevFirstItem(item, new MockDecisionProvider());
      // Moderate complexity puts every item into a review group once --jev-routing is on.
      record.derived.complexityTier = "moderate";
      store.upsertDecision(record);
    }
    store.close();
  }

  async function run(name: keyof typeof COMMANDS, ...extra: string[]): Promise<void> {
    const program = new Command();
    program.exitOverride();
    registerHousekeepingCommand(program);
    registerPipelineCommand(program);
    const paths = [
      "--db",
      fixture.dbPath,
      "--decisions-db",
      fixture.decisionsDbPath,
      "--queue-db",
      fixture.queueDbPath,
    ];
    await runInFixture(fixture, () =>
      program.parseAsync(["node", "prism", ...COMMANDS[name], join(fixture.dir, "out"), ...paths, ...extra]),
    );
  }

  for (const name of Object.keys(COMMANDS) as Array<keyof typeof COMMANDS>) {
    it(`${name} seeds every job (positive control)`, async () => {
      await seedDecisions();
      await run(name, "--jev-routing");
      expect(storedJobs()).toHaveLength(ITEMS.length);
    });

    it(`${name} fails and seeds nothing when one job cannot be stored`, async () => {
      await seedDecisions();
      refuseItem(3);
      await expect(run(name, "--jev-routing")).rejects.toThrow("item refused");
      expect(storedJobs()).toEqual([]);
    });

    it(`${name} with no job to seed works while another process is writing to the queue`, async () => {
      new DurableReviewQueue(fixture.queueDbPath).close();
      const other = new Database(fixture.queueDbPath);
      other.exec("BEGIN IMMEDIATE");
      try {
        await run(name);
      } finally {
        other.close();
      }
      expect(storedJobs()).toEqual([]);
    });
  }
});
