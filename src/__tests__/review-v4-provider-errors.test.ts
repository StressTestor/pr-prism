/**
 * V4 scheduler: HTTP status classification through the real request path.
 *
 * No workerFn is injected, so jobs go through defaultExecuteJob and
 * classifyHttpError exactly as a live run would. fetch is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyHttpError } from "../errors.js";
import { DurableReviewQueue } from "../review-queue.js";
import { classifyProviderError, MultiProviderReviewScheduler, type ReviewAccountProfile } from "../review-scheduler.js";

function profiles(n: number): ReviewAccountProfile[] {
  return Array.from({ length: n }, (_, i) => ({
    accountId: `acct-${i + 1}`,
    provider: "featherless" as const,
    model: "fake-model",
    apiKey: `fake-key-${i + 1}`,
    baseUrl: "http://fake-provider.invalid/v1",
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

function okBody() {
  return new Response(
    JSON.stringify({
      model: "fake-model",
      choices: [
        { finish_reason: "stop", message: { content: JSON.stringify({ summary: "s", recommendation: "merge" }) } },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }),
    { status: 200 },
  );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => {
    throw new Error("unexpected network call");
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("classifyHttpError carries the HTTP status", () => {
  it.each([400, 401, 402, 403, 404, 422, 429, 500, 502, 503, 504])("status %i lands on statusCode", (status) => {
    const err = classifyHttpError("featherless", status, "body");
    expect(err.statusCode).toBe(status);
  });

  it("keeps the human-readable reason strings", () => {
    expect(classifyHttpError("x", 401, "").reason).toBe("Invalid API key");
    expect(classifyHttpError("x", 429, "").reason).toBe("Rate limited");
    expect(classifyHttpError("x", 503, "").reason).toContain("Server error");
  });
});

describe("classifyProviderError decides by status first", () => {
  const cases: Array<[number, string, boolean]> = [
    [400, "request_rejected", false],
    [422, "request_rejected", false],
    [401, "auth_failed", true],
    [403, "auth_failed", true],
    [402, "credit_exhausted", true],
    [429, "rate_limited", false],
    // 404 means this account's endpoint or model is wrong, not the job
    [404, "auth_failed", true],
    [408, "transient_error", false],
    [409, "request_rejected", false],
    [413, "request_rejected", false],
    [500, "transient_error", false],
    [503, "transient_error", false],
  ];
  it.each(cases)("HTTP %i -> %s (disableAccount=%s)", (status, kind, disable) => {
    const c = classifyProviderError(classifyHttpError("featherless", status, "body text"));
    expect(c.kind).toBe(kind);
    expect(c.disableAccount).toBe(disable);
    expect(c.httpStatus).toBe(status);
    if (kind === "request_rejected") expect(c.retryableOnOtherAccount).toBe(false);
  });

  it("a 5xx whose body mentions billing stays transient and does not disable the account", () => {
    const err = Object.assign(new Error("billing service hiccup, balance unknown"), { statusCode: 500 });
    const c = classifyProviderError(err);
    expect(c.kind).toBe("transient_error");
    expect(c.disableAccount).toBe(false);
  });

  it("falls back to message heuristics only when no status is present", () => {
    expect(classifyProviderError(new Error("upgrade_required")).kind).toBe("auth_failed");
    expect(classifyProviderError(new Error("socket hang up")).kind).toBe("transient_error");
  });
});

describe("scheduler run over the real request path", () => {
  it("HTTP 400 rejects the job permanently after one call, no other-account cycling", async () => {
    fetchMock.mockImplementation(async () => new Response('{"error":"bad request"}', { status: 400 }));
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 1);
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(3), { pollIntervalMs: 1 });
    await scheduler.run();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queue.getJob("o/r:pr:1")?.status).toBe("rejected_permanent");
    queue.close();
  });

  it("HTTP 422 rejects the job permanently after one call", async () => {
    fetchMock.mockImplementation(async () => new Response("unprocessable", { status: 422 }));
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 1);
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(2), { pollIntervalMs: 1 });
    await scheduler.run();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queue.getJob("o/r:pr:1")?.status).toBe("rejected_permanent");
    queue.close();
  });

  it.each([
    401, 402, 403,
  ])("HTTP %i disables the failing account after one call; the job finishes on a healthy account", async (status) => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).Authorization;
      if (auth === "Bearer fake-key-1") return new Response('{"error":"upgrade_required"}', { status });
      return okBody();
    });
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 2);
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(2), { pollIntervalMs: 1 });
    const result = await scheduler.run();
    const badCalls = fetchMock.mock.calls.filter(
      ([, init]) =>
        (init as RequestInit & { headers: Record<string, string> }).headers.Authorization === "Bearer fake-key-1",
    );
    expect(badCalls.length).toBeLessThanOrEqual(1);
    expect(result.disabledAccounts).toContain("acct-1");
    expect(queue.getJob("o/r:pr:1")?.status).toBe("completed");
    expect(queue.getJob("o/r:pr:2")?.status).toBe("completed");
    queue.close();
  });

  it("HTTP 403 on the only account disables it after a single call", async () => {
    fetchMock.mockImplementation(async () => new Response("Forbidden", { status: 403 }));
    const queue = new DurableReviewQueue(":memory:");
    enqueue(queue, 3);
    const scheduler = new MultiProviderReviewScheduler(queue, profiles(1), { pollIntervalMs: 1 });
    const result = await scheduler.run();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.disabledAccounts).toEqual(["acct-1"]);
    expect(queue.getQueueStats().queued).toBe(3);
    queue.close();
  });
});
