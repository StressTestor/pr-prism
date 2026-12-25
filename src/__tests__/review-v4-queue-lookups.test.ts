/**
 * Checkpoint lookups and claims must not walk the whole queue, and must still pick
 * exactly the row the whole-queue versions picked. The reference functions below are
 * those earlier versions, run against the same data.
 */
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {
  type ClaimedReviewJob,
  DurableReviewQueue,
  type ReviewCheckpointRecord,
  type ReviewClaimFilter,
  type ReviewItemType,
  type ReviewJobRecord,
} from "../review-queue.js";

const T0 = 1_800_000_000_000;
const REVIEWED = '{"summary":"s"}';

const dbOf = (queue: DurableReviewQueue): Database.Database => (queue as any).db;

/** Deterministic generator (mulberry32), so a failing seed can be replayed. */
function random(seed: number) {
  let s = seed;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { next, below, pick: <T>(options: readonly T[]): T => options[below(options.length)] };
}

function addCheckpoint(
  queue: DurableReviewQueue,
  c: { repo?: string; itemType?: string; itemNumber: number; fingerprint: string; completedAt?: string } & {
    status?: string | null;
    result?: string;
  },
) {
  const { repo = "o/r", itemType = "pr", itemNumber, fingerprint, completedAt = "2026-01-01T00:00:00.000Z" } = c;
  dbOf(queue)
    .prepare(`
      INSERT INTO review_checkpoints (
        checkpoint_key, job_id, repo, item_type, item_number, input_fingerprint, prompt_schema_version,
        account_id, provider, model, result_json, completed_at, checkpoint_status
      ) VALUES (?, ?, ?, ?, ?, ?, 'v1', 'acct', 'p', 'm', ?, ?, ?)
    `)
    .run(
      `${repo}:${itemType}:${itemNumber}:${fingerprint}:v1`,
      `${repo}:${itemType}:${itemNumber}`,
      repo,
      itemType,
      itemNumber,
      fingerprint,
      c.result ?? REVIEWED,
      completedAt,
      c.status === undefined ? "completed" : c.status,
    );
}

function enqueue(
  queue: DurableReviewQueue,
  itemNumber: number,
  over: Partial<Parameters<DurableReviewQueue["enqueueJob"]>[0]> = {},
) {
  return queue.enqueueJob({
    repo: "o/r",
    itemType: "pr",
    itemNumber,
    title: `t${itemNumber}`,
    priorityBand: "P2_MODERATE",
    priorityScore: 100 - itemNumber,
    inputFingerprint: `fp${itemNumber}`,
    promptSchemaVersion: "v1",
    payload: { isOpen: true },
    ...over,
  });
}

/**
 * Queries for queued jobs while `fn` runs, and the rows they hand to JS. Every query starts at the
 * top of the queue again. Throws instead of hanging if a claim never ends.
 */
function queueReads(queue: DurableReviewQueue, fn: () => void): { queries: number; rows: number } {
  const db = dbOf(queue);
  const prepare = db.prepare.bind(db);
  const reads = { queries: 0, rows: 0 };
  const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    if (!/SELECT[\s\S]*FROM review_jobs[\s\S]*status = 'queued'/.test(sql)) return statement;
    const iterate = statement.iterate.bind(statement);
    function* counted(...args: unknown[]) {
      reads.queries++;
      for (const row of iterate(...args)) {
        if (++reads.rows > 1_000) throw new Error("claim keeps fetching candidates");
        yield row;
      }
    }
    statement.iterate = counted;
    statement.all = (...args: unknown[]) => [...counted(...args)];
    statement.get = (...args: unknown[]) => {
      for (const row of counted(...args)) return row;
    };
    return statement;
  }) as typeof db.prepare);
  try {
    fn();
    return reads;
  } finally {
    spy.mockRestore();
  }
}

describe("getLatestValidCheckpoint", () => {
  function referenceLookup(queue: DurableReviewQueue, repo: string, itemNumber: number) {
    const row = dbOf(queue)
      .prepare(
        `SELECT * FROM review_checkpoints
         WHERE repo = ? AND item_number = ? AND (checkpoint_status IS NULL OR checkpoint_status != 'invalid')
         ORDER BY completed_at DESC LIMIT 1`,
      )
      .get(repo, itemNumber);
    return (row as ReviewCheckpointRecord) || null;
  }

  it("searches the index by repo, item type and item number", () => {
    const queue = new DurableReviewQueue(":memory:");
    const spy = vi.spyOn(dbOf(queue), "prepare");
    queue.getLatestValidCheckpoint("o/r", 1);
    const statements = spy.mock.calls.map(([sql]) => sql);
    spy.mockRestore();
    expect(statements).toHaveLength(1);

    const plan = dbOf(queue).prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all("o/r", 1) as Array<{ detail: string }>;
    expect(plan[0].detail).toMatch(
      /^SEARCH review_checkpoints USING INDEX idx_review_checkpoints_lookup \(repo=\? AND item_type=\? AND item_number=\?/,
    );
    queue.close();
  });

  it("returns the same row as a walk over every checkpoint of the repo", () => {
    const seen = { rows: 0, none: 0, tieAcrossTypes: 0, tieWithinType: 0, newestInvalid: 0, legacyStatus: 0 };
    for (let seed = 1; seed <= 60; seed++) {
      const { below, pick } = random(seed);
      const queue = new DurableReviewQueue(":memory:");
      const stored = new Set<string>();
      for (let i = 0; i < 40; i++) {
        const c = {
          repo: pick(["o/r", "o/s"]),
          itemType: pick(["pr", "issue"]),
          itemNumber: 1 + below(5),
          fingerprint: `fp${below(6)}`,
          completedAt: `2026-01-0${1 + below(3)}T00:00:00.000Z`,
          status: pick(["completed", "completed", null, "invalid"]),
        };
        const key = `${c.repo}:${c.itemType}:${c.itemNumber}:${c.fingerprint}`;
        if (stored.has(key)) continue;
        stored.add(key);
        addCheckpoint(queue, c);
      }

      for (const repo of ["o/r", "o/s", "o/none"]) {
        for (let n = 1; n <= 6; n++) {
          const expected = referenceLookup(queue, repo, n);
          expect(queue.getLatestValidCheckpoint(repo, n), `seed ${seed}, ${repo}#${n}`).toEqual(expected);

          const rows = dbOf(queue)
            .prepare("SELECT * FROM review_checkpoints WHERE repo = ? AND item_number = ? ORDER BY completed_at DESC")
            .all(repo, n) as ReviewCheckpointRecord[];
          const tied = rows.filter(
            (r) => r.completed_at === expected?.completed_at && r.checkpoint_status !== "invalid",
          );
          seen.rows += expected ? 1 : 0;
          seen.none += expected ? 0 : 1;
          seen.tieAcrossTypes += new Set(tied.map((r) => r.item_type)).size > 1 ? 1 : 0;
          seen.tieWithinType += tied.filter((r) => r.item_type === expected?.item_type).length > 1 ? 1 : 0;
          seen.newestInvalid += expected && rows[0].completed_at > expected.completed_at ? 1 : 0;
          seen.legacyStatus += expected?.checkpoint_status === null ? 1 : 0;
        }
      }
      queue.close();
    }
    // Every case has to occur, or the comparison above proves nothing about it.
    for (const [name, hits] of Object.entries(seen)) expect(hits, name).toBeGreaterThan(20);
  });

  it("only looks at pull request and issue checkpoints", () => {
    const queue = new DurableReviewQueue(":memory:");
    addCheckpoint(queue, { itemNumber: 1, fingerprint: "a", itemType: "discussion" });
    expect(queue.getLatestValidCheckpoint("o/r", 1)).toBeNull();
    queue.close();
  });
});

describe("claimNextJobForAccount", () => {
  const LEASE = 30_000;

  function referenceClaim(
    queue: DurableReviewQueue,
    accountId: string,
    nowMs: number,
    filter: ReviewClaimFilter | undefined,
    seen: Record<string, number>,
  ): ClaimedReviewJob | null {
    const db = dbOf(queue);
    return db
      .transaction(() => {
        queue.recoverExpiredLeases(nowMs);
        const lease = db.prepare("SELECT * FROM account_leases WHERE account_id = ?").get(accountId) as
          | { expires_at: number }
          | undefined;
        if (lease && lease.expires_at > nowMs) {
          seen.accountBusy++;
          return null;
        }

        const candidates = (withFilter: boolean, belowLimit: boolean) => {
          const type = withFilter && filter?.itemType ? " AND item_type = ?" : "";
          const open =
            withFilter && filter?.openOnly
              ? " AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.isOpen') END) = 'true'"
              : "";
          return db
            .prepare(`
              SELECT * FROM review_jobs
              WHERE status = 'queued'${belowLimit ? " AND attempts < max_attempts" : ""}${type}${open}
              ORDER BY priority_score DESC, item_number ASC
            `)
            .all(...(type ? [filter?.itemType] : [])) as ReviewJobRecord[];
        };
        const matching = candidates(true, true);
        if (matching[0]?.job_id !== candidates(false, true)[0]?.job_id) seen.headFilteredOut++;
        if (matching[0]?.job_id !== candidates(true, false)[0]?.job_id) seen.headAtAttemptLimit++;

        const isoNow = new Date(nowMs).toISOString();
        for (const job of matching) {
          const cp = db
            .prepare("SELECT * FROM review_checkpoints WHERE checkpoint_key = ?")
            .get(
              `${job.repo}:${job.item_type}:${job.item_number}:${job.input_fingerprint}:${job.prompt_schema_version}`,
            ) as ReviewCheckpointRecord | undefined;
          if (cp) {
            if (
              cp.checkpoint_status !== "invalid" &&
              cp.result_json &&
              cp.result_json !== "{}" &&
              !cp.result_json.includes('"rawContent":')
            ) {
              db.prepare("UPDATE review_jobs SET status = 'completed', updated_at = ? WHERE job_id = ?").run(
                isoNow,
                job.job_id,
              );
              seen.alreadyReviewed++;
              continue;
            }
            seen.unusableReview++;
          }
          if (
            matching.some(
              (m) =>
                m.job_id !== job.job_id && m.priority_score === job.priority_score && m.item_number === job.item_number,
            )
          ) {
            seen.fullTie++;
          }

          const leaseId = randomUUID();
          db.prepare(
            "INSERT INTO account_leases (account_id, job_id, lease_id, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)",
          ).run(accountId, job.job_id, leaseId, nowMs, nowMs + LEASE);
          db.prepare(`
            UPDATE review_jobs
            SET status = 'claimed', claimed_by_account = ?, lease_id = ?, lease_expires_at = ?,
                attempts = attempts + 1, updated_at = ?
            WHERE job_id = ?
          `).run(accountId, leaseId, nowMs + LEASE, isoNow, job.job_id);
          let payload: unknown = job.payload_json;
          try {
            payload = JSON.parse(job.payload_json);
          } catch {
            // non-JSON payloads are handed over as stored
          }
          seen.claimed++;
          return {
            jobId: job.job_id,
            repo: job.repo,
            itemType: job.item_type,
            itemNumber: job.item_number,
            title: job.title,
            priorityBand: job.priority_band,
            priorityScore: job.priority_score,
            inputFingerprint: job.input_fingerprint,
            promptSchemaVersion: job.prompt_schema_version,
            payload,
            leaseId,
            leaseExpiresAt: nowMs + LEASE,
            attempts: job.attempts + 1,
            maxAttempts: job.max_attempts,
            accountId,
          };
        }
        seen.nothingLeft++;
        return null;
      })
      .immediate();
  }

  /** Two repos, both item types, few scores and few numbers: equal score plus equal number is common. */
  function randomQueue(seed: number): DurableReviewQueue {
    const { next, below, pick } = random(seed);
    const queue = new DurableReviewQueue(":memory:");
    const checkpoints = [
      { status: "completed", result: REVIEWED },
      { status: null, result: REVIEWED },
      { status: "invalid", result: REVIEWED },
      { status: "completed", result: "{}" },
      { status: "completed", result: '{"rawContent":"x"}' },
    ];
    for (let i = 0; i < 30; i++) {
      const repo = pick(["o/s", "o/r"]);
      const itemType = pick<ReviewItemType>(["pr", "issue"]);
      const itemNumber = 1 + below(9);
      const fingerprint = `fp${itemNumber}`;
      const { jobId } = enqueue(queue, itemNumber, {
        repo,
        itemType,
        priorityScore: below(3),
        maxAttempts: 1 + below(3),
        payload: pick<Record<string, unknown> | string>([{ isOpen: true }, { isOpen: false }, {}, "not json"]),
      });
      if (next() < 0.1) {
        dbOf(queue).prepare("UPDATE review_jobs SET attempts = max_attempts WHERE job_id = ?").run(jobId);
      }
      if (next() < 0.3 && !queue.getCheckpoint(repo, itemType, itemNumber, fingerprint, "v1")) {
        addCheckpoint(queue, { repo, itemType, itemNumber, fingerprint, ...pick(checkpoints) });
      }
    }
    // enqueueJob stamps the wall clock; everything after this point is driven by nowMs.
    dbOf(queue).prepare("UPDATE review_jobs SET created_at = 'seeded', updated_at = 'seeded'").run();
    return queue;
  }

  /** Claims, completions, failures and expiring leases in a random order. Lease ids are random, so they are masked. */
  function drive(
    queue: DurableReviewQueue,
    seed: number,
    claim: (accountId: string, nowMs: number, filter?: ReviewClaimFilter) => ClaimedReviewJob | null,
  ): unknown[] {
    const { next, below, pick } = random(seed + 10_000);
    const held = new Map<string, ClaimedReviewJob>();
    const log: unknown[] = [];
    let nowMs = T0;
    for (let step = 0; step < 60; step++) {
      nowMs += below(20_000);
      const accountId = `acct-${1 + below(3)}`;
      const job = held.get(accountId);
      if (!job || next() < 0.4) {
        const claimed = claim(
          accountId,
          nowMs,
          pick<ReviewClaimFilter | undefined>([
            undefined,
            { itemType: "pr" },
            { openOnly: true },
            { itemType: "issue", openOnly: true },
          ]),
        );
        if (claimed) held.set(accountId, claimed);
        log.push(claimed && { ...claimed, leaseId: "masked" });
        continue;
      }
      held.delete(accountId);
      const call = { ...job, accountId, provider: "p", model: "m", keyFingerprint: "k", nowMs };
      log.push(
        next() < 0.6
          ? queue.completeJobWithCheckpoint({ ...call, result: { summary: "s" } })
          : queue.releaseJobOnFailure({
              ...call,
              failureKind: pick(["request_rejected", "auth_failed", "credit_exhausted", "transient_error"]),
            }),
      );
    }
    const tables = [
      "SELECT *, lease_id IS NOT NULL AS lease_id FROM review_jobs ORDER BY rowid",
      `SELECT l.*, l.lease_id = j.lease_id AS lease_id FROM account_leases l
       LEFT JOIN review_jobs j ON j.job_id = l.job_id ORDER BY l.account_id`,
      "SELECT * FROM review_checkpoints ORDER BY checkpoint_key",
      "SELECT * FROM account_usage_ledger ORDER BY id",
    ];
    for (const sql of tables) log.push(dbOf(queue).prepare(sql).all());
    return log;
  }

  it("claims, skips and leaves behind exactly what a pass over every queued job did", () => {
    const seen = {
      claimed: 0,
      nothingLeft: 0,
      accountBusy: 0,
      alreadyReviewed: 0,
      unusableReview: 0,
      headFilteredOut: 0,
      headAtAttemptLimit: 0,
      fullTie: 0,
    };
    for (let seed = 1; seed <= 20; seed++) {
      const reference = randomQueue(seed);
      const expected = drive(reference, seed, (account, now, filter) =>
        referenceClaim(reference, account, now, filter, seen),
      );
      reference.close();

      const queue = randomQueue(seed);
      const actual = drive(queue, seed, (account, now, filter) =>
        queue.claimNextJobForAccount(account, LEASE, now, filter),
      );
      queue.close();
      expect(actual, `seed ${seed}`).toEqual(expected);
    }
    // Every branch has to be taken, or the comparison above proves nothing about it.
    for (const [name, hits] of Object.entries(seen)) expect(hits, name).toBeGreaterThan(20);
  });

  it("reads only the job it claims, however many are queued", () => {
    const queue = new DurableReviewQueue(":memory:");
    for (let n = 1; n <= 50; n++) enqueue(queue, n);
    const reads = queueReads(queue, () => {
      expect(queue.claimNextJobForAccount("acct-1", LEASE, T0)?.itemNumber).toBe(1);
    });
    expect(reads).toEqual({ queries: 1, rows: 1 });
    queue.close();
  });

  it("reads one more job for each one that was already reviewed", () => {
    const queue = new DurableReviewQueue(":memory:");
    for (let n = 1; n <= 50; n++) enqueue(queue, n);
    for (const n of [1, 2, 3]) addCheckpoint(queue, { itemNumber: n, fingerprint: `fp${n}` });
    const reads = queueReads(queue, () => {
      expect(queue.claimNextJobForAccount("acct-1", LEASE, T0)?.itemNumber).toBe(4);
    });
    expect(reads).toEqual({ queries: 1, rows: 4 });
    expect(queue.getQueueStats()).toMatchObject({ completed: 3, claimed: 1, queued: 46 });
    queue.close();
  });

  it("walks past the jobs its filter skips once, however many matching ones were already reviewed", () => {
    const queue = new DurableReviewQueue(":memory:");
    for (let n = 1; n <= 40; n++) enqueue(queue, n, { itemType: "issue" });
    for (let n = 41; n <= 80; n++) enqueue(queue, n);
    for (let n = 41; n <= 79; n++) addCheckpoint(queue, { itemNumber: n, fingerprint: `fp${n}` });
    const reads = queueReads(queue, () => {
      expect(queue.claimNextJobForAccount("acct-1", LEASE, T0, { itemType: "pr" })?.itemNumber).toBe(80);
    });
    expect(reads).toEqual({ queries: 1, rows: 40 });
    expect(queue.getQueueStats()).toMatchObject({ completed: 39, claimed: 1, queued: 40 });
    queue.close();
  });

  describe("a reviewed job that cannot be marked completed is passed over", () => {
    it("when its job_id is NULL, which SQLite allows in a TEXT primary key", () => {
      const queue = new DurableReviewQueue(":memory:");
      for (const n of [1, 2, 3]) enqueue(queue, n);
      for (const n of [1, 2]) addCheckpoint(queue, { itemNumber: n, fingerprint: `fp${n}` });
      dbOf(queue).prepare("UPDATE review_jobs SET job_id = NULL WHERE item_number IN (1, 2)").run();
      queueReads(queue, () => {
        expect(queue.claimNextJobForAccount("acct-1", LEASE, T0)?.itemNumber).toBe(3);
        expect(queue.claimNextJobForAccount("acct-2", LEASE, T0)).toBeNull();
      });
      queue.close();
    });

    it("when a damaged index still lists it as queued after the update", () => {
      const queue = new DurableReviewQueue(":memory:");
      const db = dbOf(queue);
      for (const n of [1, 2]) enqueue(queue, n);
      addCheckpoint(queue, { itemNumber: 1, fingerprint: "fp1" });

      // Delete job 1 while the index is detached, so its entry stays behind, then store
      // the job again under the same rowid with another score: two entries for one row.
      const job = db.prepare("SELECT * FROM review_jobs WHERE item_number = 1").get() as ReviewJobRecord;
      const index = db
        .prepare("SELECT * FROM sqlite_master WHERE name = 'idx_review_jobs_status_priority'")
        .get() as Record<string, unknown>;
      const editSchema = (edit: () => void) => {
        db.pragma("writable_schema = ON");
        edit();
        db.pragma("writable_schema = RESET");
      };
      db.unsafeMode(true);
      editSchema(() => db.prepare("DELETE FROM sqlite_master WHERE name = ?").run(index.name));
      db.prepare("DELETE FROM review_jobs WHERE item_number = 1").run();
      editSchema(() =>
        db.prepare("INSERT INTO sqlite_master VALUES (@type, @name, @tbl_name, @rootpage, @sql)").run(index),
      );
      db.unsafeMode(false);
      const columns = Object.keys(job);
      db.prepare(
        `INSERT INTO review_jobs (rowid, ${columns.join(", ")}) VALUES (1, ${columns.map((c) => `@${c}`).join(", ")})`,
      ).run({ ...job, priority_score: job.priority_score - 0.5 });
      expect(JSON.stringify(db.pragma("integrity_check"))).toContain("wrong # of entries in index");

      queueReads(queue, () => {
        expect(queue.claimNextJobForAccount("acct-1", LEASE, T0)?.itemNumber).toBe(2);
        expect(queue.claimNextJobForAccount("acct-2", LEASE, T0)).toBeNull();
      });
      expect(queue.getJob("o/r:pr:1")?.status).toBe("completed");
      queue.close();
    });
  });
});
