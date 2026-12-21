/**
 * --prs-only / --issues-only / --open-only must filter at claim time: jobs that
 * do not match are never claimed, never charged an attempt, never ledgered.
 */
import { describe, expect, it } from "vitest";
import { DurableReviewQueue } from "../review-queue.js";
import { MultiProviderReviewScheduler, type ReviewAccountProfile } from "../review-scheduler.js";

const profile: ReviewAccountProfile = {
  accountId: "acct-1",
  provider: "featherless",
  model: "m",
  apiKey: "fake-key",
};

function enq(queue: DurableReviewQueue, n: number, itemType: "pr" | "issue", score: number, payload: unknown) {
  queue.enqueueJob({
    repo: "o/r",
    itemType,
    itemNumber: n,
    title: `t${n}`,
    priorityBand: "P2_MODERATE",
    priorityScore: score,
    inputFingerprint: `fp${n}`,
    promptSchemaVersion: "v",
    payload: payload as Record<string, unknown> | string,
  });
}

const ok = async (job: { itemType: string }) => ({
  result:
    job.itemType === "pr" ? { summary: "s", recommendation: "merge" } : { summary: "s", issueAction: "confirm_bug" },
  finishReason: "stop",
});

describe("scheduler filters at claim time", () => {
  it("--prs-only never claims or charges queued issues", { timeout: 5_000 }, async () => {
    const queue = new DurableReviewQueue(":memory:");
    for (let i = 1; i <= 3; i++) enq(queue, 100 + i, "issue", 90, { isOpen: true });
    for (let i = 1; i <= 2; i++) enq(queue, i, "pr", 10, { isOpen: true });

    const seen: string[] = [];
    const scheduler = new MultiProviderReviewScheduler(queue, [profile], {
      pollIntervalMs: 1,
      filterItemType: "pr",
      workerFn: async (job) => {
        seen.push(job.jobId);
        return ok(job);
      },
    });
    await scheduler.run();

    expect(seen.sort()).toEqual(["o/r:pr:1", "o/r:pr:2"]);
    for (let i = 1; i <= 3; i++) {
      const job = queue.getJob(`o/r:issue:${100 + i}`);
      expect(job?.status).toBe("queued");
      expect(job?.attempts).toBe(0);
      expect(job?.last_error).toBeNull();
    }
    expect(queue.getUsageSummaryByAccount()["acct-1"]?.totalRequests).toBe(2);
    queue.close();
  });

  it("--issues-only never claims queued PRs", { timeout: 5_000 }, async () => {
    const queue = new DurableReviewQueue(":memory:");
    enq(queue, 1, "pr", 90, { isOpen: true });
    enq(queue, 2, "issue", 10, { isOpen: true });
    const seen: string[] = [];
    const scheduler = new MultiProviderReviewScheduler(queue, [profile], {
      pollIntervalMs: 1,
      filterItemType: "issue",
      workerFn: async (job) => {
        seen.push(job.jobId);
        return ok(job);
      },
    });
    await scheduler.run();
    expect(seen).toEqual(["o/r:issue:2"]);
    expect(queue.getJob("o/r:pr:1")?.attempts).toBe(0);
    expect(queue.getJob("o/r:pr:1")?.status).toBe("queued");
    queue.close();
  });

  it(
    "--open-only only claims payloads with isOpen === true and tolerates non-JSON payloads",
    { timeout: 5_000 },
    async () => {
      const queue = new DurableReviewQueue(":memory:");
      enq(queue, 1, "pr", 90, { isOpen: false });
      enq(queue, 2, "pr", 80, {});
      enq(queue, 3, "pr", 70, "not json at all");
      enq(queue, 4, "pr", 60, { isOpen: true });
      const seen: string[] = [];
      const scheduler = new MultiProviderReviewScheduler(queue, [profile], {
        pollIntervalMs: 1,
        filterOpenOnly: true,
        workerFn: async (job) => {
          seen.push(job.jobId);
          return ok(job);
        },
      });
      await scheduler.run();
      expect(seen).toEqual(["o/r:pr:4"]);
      for (const n of [1, 2, 3]) {
        const job = queue.getJob(`o/r:pr:${n}`);
        expect(job?.status).toBe("queued");
        expect(job?.attempts).toBe(0);
      }
      queue.close();
    },
  );

  it("claimNextJobForAccount honours the filter directly", () => {
    const queue = new DurableReviewQueue(":memory:");
    enq(queue, 1, "issue", 90, { isOpen: true });
    enq(queue, 2, "pr", 10, { isOpen: true });
    const claimed = queue.claimNextJobForAccount("acct-1", 1_000, Date.now(), { itemType: "pr" });
    expect(claimed?.jobId).toBe("o/r:pr:2");
    expect(queue.getJob("o/r:issue:1")?.attempts).toBe(0);
    queue.close();
  });

  it("dry-run listing and the run agree on what --open-only selects", () => {
    const queue = new DurableReviewQueue(":memory:");
    enq(queue, 1, "pr", 90, { isOpen: false });
    enq(queue, 2, "pr", 80, {});
    enq(queue, 3, "pr", 60, { isOpen: true });
    const listed = queue.listJobsByFilter({ status: ["queued"], isOpen: true }).map((j) => j.job_id);
    expect(listed).toEqual(["o/r:pr:3"]);
    expect(queue.countClaimableJobs({ openOnly: true })).toBe(1);
    queue.close();
  });
});
