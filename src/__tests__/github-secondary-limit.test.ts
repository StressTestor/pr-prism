import { Octokit } from "@octokit/rest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "../errors.js";
import { GitHubClient } from "../github/client.js";
import { withRetryBackoff } from "../github/retry.js";

const SECONDARY = "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

/** Sends one GraphQL request through the real octokit, so errors have the shape the app meets in production. */
function graphqlAnswering(...answers: Answer[]) {
  const fetch = vi.fn(async () => {
    const { status, body, headers } = answers.shift()!;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  });
  const octokit = new Octokit({ request: { fetch } });
  return { fetch, send: () => octokit.graphql("query { viewer { login } }") };
}

const OK = { status: 200, body: { data: { viewer: { login: "a" } } } };
const fullBudget = () => ({ remaining: 5000, limit: 5000, resetAt: new Date() });

describe("GitHub refusals over a rate limit", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["403 with retry-after", { status: 403, body: { message: "slow down" }, headers: { "retry-after": "17" } }, 17_000],
    ["403 that names the secondary limit and no time", { status: 403, body: { message: SECONDARY } }, 60_000],
    [
      "200 with a RATE_LIMITED error and retry-after",
      {
        status: 200,
        body: { errors: [{ type: "RATE_LIMITED", message: SECONDARY }] },
        headers: { "retry-after": "23" },
      },
      23_000,
    ],
    [
      "200 with a RATE_LIMITED error and no time",
      { status: 200, body: { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user." }] } },
      60_000,
    ],
    ["429 without retry-after", { status: 429, body: { message: "Too many requests" } }, 60_000],
  ])("waits as told on %s, then retries", async (_name, refusal, waitMs) => {
    const { fetch, send } = graphqlAnswering(refusal, OK);
    const sleep = vi.fn(async () => {});
    const reasons: Array<string | undefined> = [];

    const result = await withRetryBackoff(
      (_attempt, retry) => {
        reasons.push(retry.reason);
        return send();
      },
      fullBudget,
      sleep,
    );

    expect(result).toEqual({ viewer: { login: "a" } });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls).toEqual([[waitMs]]);
    // "rate-limit" tells the pagers to keep their page size: the request was not too heavy
    expect(reasons).toEqual([undefined, "rate-limit"]);
  });

  it.each([
    ["200, RATE_LIMITED", 200, { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user." }] }],
    ["200, RATE_LIMIT", 200, { errors: [{ type: "RATE_LIMIT", message: "API rate limit already exceeded." }] }],
    [
      "200, only a code",
      200,
      { errors: [{ code: "graphql_rate_limit", message: "API rate limit already exceeded." }] },
    ],
    ["403", 403, { message: "API rate limit exceeded for user ID 1." }],
  ])("waits until the reset time when the hourly budget is used up (%s)", async (_name, status, body) => {
    vi.useFakeTimers({ now: new Date("2026-12-24T18:00:00Z"), toFake: ["Date"] });
    const reset = String(Date.parse("2026-12-24T18:20:00Z") / 1000);
    const { send } = graphqlAnswering(
      { status, body, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } },
      OK,
    );
    const sleep = vi.fn(async () => {});

    await withRetryBackoff(send, fullBudget, sleep);

    expect(sleep.mock.calls).toEqual([[20 * 60_000 + 1000]]);
  });

  describe("a client whose hourly budget is used up", () => {
    const refusedUntil = (reset: string): Answer => ({
      status: 403,
      body: { message: "API rate limit exceeded for user ID 1." },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse(reset) / 1000) },
    });
    const sleep = vi.fn(async () => {});
    const client = () => new GitHubClient("token", "owner", "repo", undefined, sleep);
    beforeEach(() => {
      sleep.mockClear();
      vi.useFakeTimers({ now: new Date("2026-12-24T18:00:00Z"), toFake: ["Date"] });
    });

    it("says when to come back if GitHub has not answered anything yet", async () => {
      const { fetch, send } = graphqlAnswering(refusedUntil("2026-12-24T18:20:00Z"), OK);
      const time = new Date("2026-12-24T18:20:01Z").toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

      await expect(client().withBackoff(send)).rejects.toThrow(`Hourly API budget used up until ${time}`);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it("waits until the reset if GitHub has answered before", async () => {
      const { send } = graphqlAnswering(OK, refusedUntil("2026-12-24T18:20:00Z"), OK);
      const github = client();
      await github.withBackoff(send);

      await github.withBackoff(send);

      expect(sleep.mock.calls).toEqual([[20 * 60_000 + 1000]]);
    });

    it("waits for a reset that is less than a minute away", async () => {
      const { send } = graphqlAnswering(refusedUntil("2026-12-24T18:00:30Z"), OK);

      await client().withBackoff(send);

      expect(sleep.mock.calls).toEqual([[31_000]]);
    });
  });

  it("still reports a plain 403 as a missing scope, at once", async () => {
    const { fetch, send } = graphqlAnswering({
      status: 403,
      body: { message: "Resource not accessible by personal access token" },
      headers: { "x-ratelimit-remaining": "4999" },
    });
    const sleep = vi.fn(async () => {});

    const failure = withRetryBackoff(send, fullBudget, sleep);

    await expect(failure).rejects.toThrow(ProviderError);
    await expect(failure).rejects.toThrow("Token lacks required scopes");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry a GraphQL error of another type", async () => {
    const { fetch, send } = graphqlAnswering({
      status: 200,
      body: { data: null, errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] },
    });
    const sleep = vi.fn(async () => {});

    await expect(withRetryBackoff(send, fullBudget, sleep)).rejects.toThrow("Resource not accessible");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("gives up after five refusals without a last pointless wait", async () => {
    const refusal = { status: 403, body: { message: SECONDARY }, headers: { "retry-after": "5" } };
    const { fetch, send } = graphqlAnswering(refusal, refusal, refusal, refusal, refusal);
    const sleep = vi.fn(async () => {});

    await expect(withRetryBackoff(send, fullBudget, sleep)).rejects.toThrow(/rate limit/i);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(sleep).toHaveBeenCalledTimes(4);
  });
});
