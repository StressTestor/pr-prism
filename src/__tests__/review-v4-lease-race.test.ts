/**
 * A worker whose lease expired must not be able to overwrite a job that another
 * account has since re-claimed. Time is driven through the nowMs params.
 */
import { describe, expect, it } from "vitest";
import { DurableReviewQueue } from "../review-queue.js";

const LEASE = 1_000;
const T0 = 1_700_000_000_000;

function setup() {
  const queue = new DurableReviewQueue(":memory:");
  queue.enqueueJob({
    repo: "o/r",
    itemType: "pr",
    itemNumber: 1,
    title: "PR 1",
    priorityBand: "P2_MODERATE",
    priorityScore: 50,
    inputFingerprint: "fp-1",
    promptSchemaVersion: "v1",
    payload: { isOpen: true },
  });
  const stale = queue.claimNextJobForAccount("acct-a", LEASE, T0);
  if (!stale) throw new Error("setup: acct-a claim failed");
  // acct-a's lease expires; acct-b re-claims the same job.
  const fresh = queue.claimNextJobForAccount("acct-b", LEASE, T0 + LEASE + 1);
  if (!fresh) throw new Error("setup: acct-b re-claim failed");
  expect(fresh.jobId).toBe(stale.jobId);
  expect(fresh.leaseId).not.toBe(stale.leaseId);
  return { queue, stale, fresh };
}

function leaseRows(queue: DurableReviewQueue) {
  return queue.listActiveLeases(T0).map((l) => [l.account_id, l.job_id]);
}

describe("stale lease cannot overwrite a re-claimed job", () => {
  it("completeJobWithCheckpoint with a stale lease leaves the new claim intact", () => {
    const { queue, stale, fresh } = setup();
    const applied = queue.completeJobWithCheckpoint({
      jobId: stale.jobId,
      accountId: "acct-a",
      leaseId: stale.leaseId,
      provider: "featherless",
      model: "m",
      keyFingerprint: "fp-a",
      result: { summary: "stale", recommendation: "merge" },
      nowMs: T0 + LEASE + 2,
    });
    expect(applied).toBe(false);

    const job = queue.getJob(stale.jobId);
    expect(job?.status).toBe("claimed");
    expect(job?.claimed_by_account).toBe("acct-b");
    expect(job?.lease_id).toBe(fresh.leaseId);
    expect(leaseRows(queue)).toEqual([["acct-b", stale.jobId]]);
    expect(queue.getCheckpoint("o/r", "pr", 1, "fp-1", "v1")).toBeNull();

    // The paid call still happened, so the ledger records it.
    expect(queue.getUsageSummaryByAccount()["acct-a"]?.totalRequests).toBe(1);
    queue.close();
  });

  it("releaseJobOnFailure with a stale lease leaves the new claim intact and nobody else can claim it", () => {
    const { queue, stale, fresh } = setup();
    const applied = queue.releaseJobOnFailure({
      jobId: stale.jobId,
      accountId: "acct-a",
      leaseId: stale.leaseId,
      provider: "featherless",
      model: "m",
      keyFingerprint: "fp-a",
      failureKind: "transient_error",
      errorMessage: "timeout",
      nowMs: T0 + LEASE + 2,
    });
    expect(applied).toBe(false);

    const job = queue.getJob(stale.jobId);
    expect(job?.status).toBe("claimed");
    expect(job?.claimed_by_account).toBe("acct-b");
    expect(job?.lease_id).toBe(fresh.leaseId);
    expect(job?.attempts).toBe(2);
    expect(leaseRows(queue)).toEqual([["acct-b", stale.jobId]]);

    // A third account must not be handed the job acct-b is still working on.
    expect(queue.claimNextJobForAccount("acct-c", LEASE, T0 + LEASE + 3)).toBeNull();
    queue.close();
  });

  it("the current lease holder still completes normally", () => {
    const { queue, fresh } = setup();
    const applied = queue.completeJobWithCheckpoint({
      jobId: fresh.jobId,
      accountId: "acct-b",
      leaseId: fresh.leaseId,
      provider: "featherless",
      model: "m",
      keyFingerprint: "fp-b",
      result: { summary: "ok", recommendation: "merge" },
      nowMs: T0 + LEASE + 2,
    });
    expect(applied).toBe(true);
    expect(queue.getJob(fresh.jobId)?.status).toBe("completed");
    expect(leaseRows(queue)).toEqual([]);
    queue.close();
  });

  it("a stale release does not delete a newer lease held by the same account", () => {
    const queue = new DurableReviewQueue(":memory:");
    for (const n of [1, 2]) {
      queue.enqueueJob({
        repo: "o/r",
        itemType: "pr",
        itemNumber: n,
        title: `PR ${n}`,
        priorityBand: "P2_MODERATE",
        priorityScore: 100 - n,
        inputFingerprint: `fp-${n}`,
        promptSchemaVersion: "v1",
        payload: {},
      });
    }
    const first = queue.claimNextJobForAccount("acct-a", LEASE, T0);
    // acct-b takes job 1 after acct-a's lease lapses, acct-a then claims job 2.
    const byB = queue.claimNextJobForAccount("acct-b", LEASE, T0 + LEASE + 1);
    const second = queue.claimNextJobForAccount("acct-a", LEASE, T0 + LEASE + 1);
    expect(byB?.jobId).toBe(first?.jobId);
    expect(second?.itemNumber).toBe(2);

    queue.releaseJobOnFailure({
      jobId: first!.jobId,
      accountId: "acct-a",
      leaseId: first!.leaseId,
      provider: "featherless",
      model: "m",
      keyFingerprint: "fp-a",
      failureKind: "transient_error",
      nowMs: T0 + LEASE + 2,
    });

    const leases = leaseRows(queue).sort();
    expect(leases).toEqual([
      ["acct-a", second!.jobId],
      ["acct-b", first!.jobId],
    ]);
    queue.close();
  });
});

describe("stale complete on a job nobody holds", () => {
  it("is applied when the lease expired and the job sits queued without a new claim", () => {
    const queue = new DurableReviewQueue(":memory:");
    queue.enqueueJob({
      repo: "o/r",
      itemType: "pr",
      itemNumber: 1,
      title: "PR 1",
      priorityBand: "P2_MODERATE",
      priorityScore: 50,
      inputFingerprint: "fp-1",
      promptSchemaVersion: "v1",
      payload: {},
    });
    const stale = queue.claimNextJobForAccount("acct-a", LEASE, T0);
    queue.recoverExpiredLeases(T0 + LEASE + 1);
    expect(queue.getJob(stale!.jobId)?.status).toBe("queued");
    const applied = queue.completeJobWithCheckpoint({
      jobId: stale!.jobId,
      accountId: "acct-a",
      leaseId: stale!.leaseId,
      provider: "featherless",
      model: "m",
      keyFingerprint: "fp-a",
      result: { summary: "late but valid", recommendation: "merge" },
      nowMs: T0 + LEASE + 2,
    });
    expect(applied).toBe(true);
    expect(queue.getJob(stale!.jobId)?.status).toBe("completed");
    queue.close();
  });

  it("is refused once the job reached a terminal state", () => {
    const { queue, stale, fresh } = setup();
    queue.completeJobWithCheckpoint({
      jobId: fresh.jobId,
      accountId: "acct-b",
      leaseId: fresh.leaseId,
      provider: "featherless",
      model: "m",
      keyFingerprint: "fp-b",
      result: { summary: "from b", recommendation: "merge" },
      nowMs: T0 + LEASE + 2,
    });
    queue.quarantineSmokeTestCheckpoints([fresh.jobId]);
    const applied = queue.completeJobWithCheckpoint({
      jobId: stale.jobId,
      accountId: "acct-a",
      leaseId: stale.leaseId,
      provider: "featherless",
      model: "m",
      keyFingerprint: "fp-a",
      result: { summary: "from a", recommendation: "merge" },
      nowMs: T0 + LEASE + 3,
    });
    expect(applied).toBe(false);
    expect(queue.getJob(stale.jobId)?.status).toBe("invalid");
    queue.close();
  });
});
