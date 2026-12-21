/**
 * --max-jobs is a hard cap on provider calls dispatched by the V4 scheduler,
 * counting failures and retries, across every concurrent worker loop.
 */
import { describe, expect, it } from "vitest";
import { ReviewValidationError } from "../review/validation-error.js";
import { DurableReviewQueue } from "../review-queue.js";
import { MultiProviderReviewScheduler, type ReviewAccountProfile } from "../review-scheduler.js";

function profiles(n: number, extra: Partial<ReviewAccountProfile> = {}): ReviewAccountProfile[] {
  return Array.from({ length: n }, (_, i) => ({
    accountId: `acct-${i + 1}`,
    provider: "featherless" as const,
    model: "m",
    apiKey: `fake-key-${i + 1}`,
    ...extra,
  }));
}

function enqueue(queue: DurableReviewQueue, n: number) {
  for (let i = 1; i <= n; i++) {
    queue.enqueueJob({
      repo: "o/r",
      itemType: "pr",
      itemNumber: i,
      title: `PR ${i}`,
      priorityBand: "P2_MODERATE",
      priorityScore: 100 - i,
      inputFingerprint: `fp-${i}`,
      promptSchemaVersion: "v1",
      payload: { isOpen: true, diff: "x" },
    });
  }
}

const ok = { result: { summary: "s", recommendation: "merge" }, finishReason: "stop" };
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("--max-jobs caps dispatched provider calls", () => {
  it("maxJobs 1 across 5 accounts dispatches exactly 1 call", async () => {
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 10);
    let calls = 0;
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(5), {
      pollIntervalMs: 1,
      maxJobs: 1,
      workerFn: async () => {
        calls++;
        await delay(30);
        return ok;
      },
    });
    const result = await scheduler.run();
    expect(calls).toBe(1);
    expect(result.dispatchedCalls).toBe(1);
    queue.close();
  });

  it("maxJobs 1 with an always-failing worker dispatches exactly 1 call", async () => {
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 10);
    let calls = 0;
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(1), {
      pollIntervalMs: 1,
      maxJobs: 1,
      workerFn: async () => {
        calls++;
        throw new ReviewValidationError("truncated_generation", "m", "length", 12288, "truncated");
      },
    });
    await scheduler.run();
    expect(calls).toBe(1);
    // The unspent jobs were never claimed, so they keep their full attempt budget.
    expect(queue.listJobs("queued").every((j) => j.attempts <= 1)).toBe(true);
    queue.close();
  });

  it("retries count against the cap", async () => {
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 2);
    let calls = 0;
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(1), {
      pollIntervalMs: 1,
      maxJobs: 3,
      workerFn: async () => {
        calls++;
        if (calls <= 2) throw Object.assign(new Error("upstream 503"), { statusCode: 503 });
        return ok;
      },
    });
    const result = await scheduler.run();
    expect(calls).toBe(3);
    expect(result.dispatchedCalls).toBe(3);
    expect(result.completedJobs).toBe(1);
    queue.close();
  });

  it("holds under concurrent loops per account (light tier, 2 loops x 5 accounts)", async () => {
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 20);
    let calls = 0;
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(5, { maxConcurrent: 2 }), {
      pollIntervalMs: 1,
      maxJobs: 3,
      workerFn: async () => {
        calls++;
        await delay(10);
        return ok;
      },
    });
    await scheduler.run();
    expect(calls).toBe(3);
    queue.close();
  });

  it("reaching the cap does not abort another account's in-flight call", async () => {
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 5);
    const abortedOnReturn: Record<string, boolean> = {};
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(2), {
      pollIntervalMs: 1,
      maxJobs: 2,
      workerFn: async (job, profile, _cred, signal) => {
        await delay(profile.accountId === "acct-1" ? 1 : 60);
        abortedOnReturn[job.jobId] = Boolean(signal?.aborted);
        return ok;
      },
    });
    const result = await scheduler.run();
    expect(result.dispatchedCalls).toBe(2);
    expect(Object.values(abortedOnReturn)).toEqual([false, false]);
    expect(result.completedJobs).toBe(2);
    queue.close();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects maxJobs=%s", (bad) => {
    const queue = new DurableReviewQueue(":memory:");
    expect(() => new MultiProviderReviewScheduler(queue, profiles(1), { maxJobs: bad })).toThrow(
      /maxJobs must be a positive integer/,
    );
    queue.close();
  });

  it("no maxJobs means no cap", async () => {
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 4);
    let calls = 0;
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(1), {
      pollIntervalMs: 1,
      workerFn: async () => {
        calls++;
        return ok;
      },
    });
    const result = await scheduler.run();
    expect(calls).toBe(4);
    expect(result.dispatchedCalls).toBe(4);
    queue.close();
  });
});
