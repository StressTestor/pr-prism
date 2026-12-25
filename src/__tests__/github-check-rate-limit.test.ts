import { Octokit } from "@octokit/rest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubClient } from "../github.js";

const sleep = vi.fn(async () => {});

function client(fetch: (url: string, init: RequestInit) => Promise<Response>): GitHubClient {
  const github = new GitHubClient("token", "owner", "repo", undefined, sleep);
  (github as unknown as { octokit: Octokit }).octokit = new Octokit({ request: { fetch } });
  return github;
}

afterEach(() => {
  vi.restoreAllMocks();
  sleep.mockClear();
});

describe("checkRateLimit", () => {
  it("reads the hourly budget with one request, also when it is used up", async () => {
    const urls: string[] = [];
    const github = client(async (url) => {
      urls.push(url);
      const core = { limit: 5000, remaining: 0, used: 5000, reset: 1_800_000_000 };
      return Response.json({ resources: { core, search: {} }, rate: core });
    });
    expect(await github.checkRateLimit()).toEqual({
      limit: 5000,
      remaining: 0,
      resetAt: new Date(1_800_000_000_000),
    });
    expect(urls).toEqual(["https://api.github.com/rate_limit"]);
  });

  it.each([401, 403, 404, 429, 502])("gives up at once on a %i", async (status) => {
    let requests = 0;
    const github = client(async () => {
      requests++;
      return Response.json({ message: "no" }, { status });
    });
    await expect(github.checkRateLimit()).rejects.toThrow();
    expect(requests).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("gives up when GitHub does not answer", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    const github = client((_url, init) => {
      init.signal?.throwIfAborted();
      return new Promise(() => {});
    });
    await expect(github.checkRateLimit()).rejects.toThrow();
    expect(timeout).toHaveBeenCalledWith(5000);
  });
});
