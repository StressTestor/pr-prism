import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkEmbeddingReachability, probeGitHub } from "../doctor.js";
import { withRetryBackoff } from "../github/retry.js";

const realFetch = globalThis.fetch;
const closers: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) close();
});

/** A loopback server, so silence, stalls and drops are real ones. Returns its origin. */
async function localServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Makes every deadline pass within milliseconds and records how long the code asked for. */
function shortenDeadlines() {
  const real = AbortSignal.timeout.bind(AbortSignal);
  return vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(50));
}

describe("embedding doctor check", () => {
  it("performs a real cloud probe, validates it, and reports actual dimensions without vector content", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: [{ index: 0, embedding: [0.12345, 0.98765] }] }),
      text: () => Promise.resolve(""),
    });
    vi.stubGlobal("fetch", fetchMock);

    const check = await checkEmbeddingReachability({
      provider: "openai",
      apiKey: "doctor-key",
      model: "custom",
      baseUrl: "https://compatible.example/v1",
      dimensions: 2,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(check).toEqual({ name: "embedding", status: "pass", detail: "openai (custom, 2 dims)" });
    expect(JSON.stringify(check)).not.toContain("0.12345");
    expect(JSON.stringify(check)).not.toContain("0.98765");
  });

  it("returns a failed check when the provider probe fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network unavailable")));
    const check = await checkEmbeddingReachability({
      provider: "openai",
      apiKey: "doctor-key",
      model: "custom",
      dimensions: 2,
    });
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("network unavailable");
  });

  it("includes a sanitized ProviderError remedy for authentication failures", async () => {
    const secret = "doctor-secret-key";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(`unauthorized ${secret}`),
      }),
    );

    const check = await checkEmbeddingReachability({
      provider: "openai",
      apiKey: secret,
      model: "custom",
      dimensions: 2,
    });

    expect(check.status).toBe("fail");
    expect(check.detail).toContain("Invalid API key");
    expect(check.detail).toContain("Check EMBEDDING_API_KEY in your .env");
    expect(check.detail).not.toContain(secret);
  });

  it("does not probe Ollama twice after initialization", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ embeddings: [[1, 2, 3]] }),
      text: () => Promise.resolve(""),
    });
    vi.stubGlobal("fetch", fetchMock);
    const check = await checkEmbeddingReachability({ provider: "ollama", model: "nomic-embed-text" });
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("3 dims");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("fails the single Ollama probe when the returned vector is invalid", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ embeddings: [[1, Number.NaN]] }),
      text: () => Promise.resolve(""),
    });
    vi.stubGlobal("fetch", fetchMock);
    const check = await checkEmbeddingReachability({ provider: "ollama", model: "nomic-embed-text" });
    expect(check.status).toBe("fail");
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("embedding deadline", () => {
  const hosted = [
    { provider: "openai", model: "text-embedding-3-small" },
    { provider: "kimi", model: "moonshot-embed" },
    { provider: "jina", model: "jina-embeddings-v3" },
    { provider: "voyageai", model: "voyage-2" },
  ];
  const selfHosted = [
    { name: "ollama", provider: "ollama", model: "nomic-embed-text" },
    { name: "http://gpu-box:11434", provider: "ollama", model: "nomic-embed-text", baseUrl: "http://gpu-box:11434" },
    {
      name: "http://127.0.0.1:1234/v1",
      provider: "openai",
      model: "m",
      dimensions: 2,
      baseUrl: "http://127.0.0.1:1234/v1",
    },
  ];

  /** Never answers, and like fetch gives up only when its signal says so. */
  const silentFetch = (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  const detail = async (config: Parameters<typeof checkEmbeddingReachability>[0]) => {
    const check = await checkEmbeddingReachability({ apiKey: "key", ...config });
    expect(check).toMatchObject({ name: "embedding", status: "fail" });
    return check.detail;
  };

  it.each(hosted)("gives the hosted $provider API 20 s", async (config) => {
    vi.stubGlobal("fetch", silentFetch);
    const deadlines = shortenDeadlines();

    expect(await detail(config)).toBe(
      `Timed out after 20 s waiting for ${config.provider}. Check your internet connection or the provider's status page, then try again`,
    );
    expect(deadlines.mock.calls).toEqual([[20_000]]);
  });

  it.each(selfHosted)("gives $name 180 s, because its first request may load a model", async ({ name, ...config }) => {
    vi.stubGlobal("fetch", silentFetch);
    const deadlines = shortenDeadlines();

    expect(await detail(config)).toBe(
      `Timed out after 180 s waiting for ${name}. Check or restart that server, then try again`,
    );
    expect(deadlines.mock.calls).toEqual([[180_000]]);
  });

  it("treats a provider that ignores EMBEDDING_BASE_URL as hosted even when one is set", async () => {
    vi.stubGlobal("fetch", silentFetch);
    const deadlines = shortenDeadlines();

    expect(await detail({ ...hosted[2], baseUrl: "http://127.0.0.1:1234/v1" })).toContain("waiting for jina.");
    expect(deadlines.mock.calls).toEqual([[20_000]]);
  });

  it.each([
    ["ollama", "nomic-embed-text"],
    ["openai", "m"],
  ])("times out when an %s server stalls halfway through its answer", async (provider, model) => {
    const baseUrl = await localServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "5000" });
      res.write("{");
    });
    shortenDeadlines();

    expect(await detail({ provider, model, baseUrl, dimensions: 2 })).toContain(
      `Timed out after 180 s waiting for ${baseUrl}.`,
    );
  });

  it("says what to check when no connection comes about", async () => {
    // Node's fetch gives up on a dead address by itself after 10 s; only its cause carries a code
    const cause = Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.assign(new TypeError("fetch failed"), { cause })));

    expect(await detail(hosted[2])).toBe("Could not reach jina. Check your internet connection, VPN or proxy");
    expect(await detail(selfHosted[1])).toBe(
      "Could not reach http://gpu-box:11434. Check that it is running and that EMBEDDING_BASE_URL is right",
    );
  });

  it("does not talk about a loading model when the address is dead", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // fetch allows 10 s for a connection and notices up to a second late
    vi.stubGlobal(
      "fetch",
      () => new Promise((_resolve, reject) => setTimeout(() => reject(new TypeError("fetch failed")), 11_000)),
    );

    const check = checkEmbeddingReachability(selfHosted[1]);
    await vi.advanceTimersByTimeAsync(11_000);
    expect((await check).detail).toContain("Could not reach http://gpu-box:11434.");
    expect(warn).not.toHaveBeenCalled();
  });

  it("says after 15 s that a model may still be loading, and passes when the answer comes", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let respond = (_response: Response) => {};
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (respond = resolve)));

    const check = checkEmbeddingReachability({ provider: "ollama", model: "nomic-embed-text" });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(warn.mock.calls).toEqual([["Still waiting for ollama, it may be loading the model. Giving up after 180 s"]]);

    await vi.advanceTimersByTimeAsync(100_000);
    respond(Response.json({ embeddings: [[1, 2, 3]] }));
    expect((await check).status).toBe("pass");
    expect(warn).toHaveBeenCalledOnce();
  });

  it("leaves no timer behind that would hold up the exit", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async () => Response.json({ embeddings: [[1, 2, 3]] }));

    expect((await checkEmbeddingReachability({ provider: "ollama", model: "nomic-embed-text" })).status).toBe("pass");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("GitHub probe", () => {
  const QUOTA = { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4999" };
  const usedUp = (resetInMinutes: number) => ({
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + resetInMinutes * 60),
  });

  function answer(status: number, body: unknown = [], headers: Record<string, string> = QUOTA) {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  }

  /** What Node's fetch throws when no HTTP answer arrives. */
  function noAnswer(code: string, message: string) {
    return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(message), { code }) });
  }

  /** Answers request n with step n; the last step repeats. */
  function stubGitHub(...steps: Array<() => Response | Error>) {
    let n = 0;
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => {
      const result = steps[Math.min(n++, steps.length - 1)]();
      if (result instanceof Error) throw result;
      return result;
    });
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  const probe = () => probeGitHub("token", "acme", "huge");
  const failure = () =>
    probe().then(
      () => expect.fail("the probe passed"),
      (error) => error,
    );

  beforeEach(() => {
    // octokit logs every failed request
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("reads one pull request and returns the remaining quota", async () => {
    const github = stubGitHub(() => answer(200, [{ number: 1 }]));

    expect(await probe()).toMatchObject({ remaining: 4999, limit: 5000 });
    expect(github).toHaveBeenCalledOnce();
    expect(github.mock.calls[0][0]).toBe(
      "https://api.github.com/repos/acme/huge/pulls?state=open&sort=updated&direction=desc&per_page=1&page=1",
    );
  });

  it.each([
    ["a 502", () => answer(502, { message: "Server Error" }, {})],
    ["a dropped connection", () => noAnswer("UND_ERR_SOCKET", "other side closed")],
    ["a reset connection", () => noAnswer("ECONNRESET", "read ECONNRESET")],
  ])("asks once more, a second after %s", async (_label, first) => {
    vi.useFakeTimers();
    const github = stubGitHub(first, () => answer(200));

    const result = probe();
    await vi.advanceTimersByTimeAsync(999);
    expect(github).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(await result).toMatchObject({ remaining: 4999 });
    expect(github).toHaveBeenCalledTimes(2);
  });

  it("gives up after a second 5xx and points to the status page", async () => {
    vi.useFakeTimers();
    const github = stubGitHub(() => answer(502, { message: "Server Error" }, {}));

    const result = failure();
    await vi.advanceTimersByTimeAsync(60_000);

    expect((await result).message).toBe(
      "GitHub returned HTTP 502 after a retry. Check https://www.githubstatus.com and try again later",
    );
    expect(github).toHaveBeenCalledTimes(2);
  });

  it("gives up when the connection drops a second time", async () => {
    vi.useFakeTimers();
    const github = stubGitHub(() => noAnswer("UND_ERR_SOCKET", "other side closed"));

    const result = failure();
    await vi.advanceTimersByTimeAsync(60_000);

    expect((await result).message).toBe(
      "Could not reach api.github.com: other side closed. Check your internet connection, VPN or proxy",
    );
    expect(github).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["ENOTFOUND", "getaddrinfo ENOTFOUND api.github.com"],
    ["EAI_AGAIN", "getaddrinfo EAI_AGAIN api.github.com"],
    ["ECONNREFUSED", "connect ECONNREFUSED 140.82.112.6:443"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate"],
  ])("reports %s at once", async (code, message) => {
    const github = stubGitHub(() => noAnswer(code, message));

    expect((await failure()).message).toBe(
      `Could not reach api.github.com: ${message}. Check your internet connection, VPN or proxy`,
    );
    expect(github).toHaveBeenCalledOnce();
  });

  it("does not blame the network for a request that could not be sent", async () => {
    // what fetch says about a token with a character that no header can carry
    const github = stubGitHub(() => new TypeError("Cannot convert argument to a ByteString"));
    expect((await failure()).message).toBe("Cannot convert argument to a ByteString");
    expect(github).toHaveBeenCalledOnce();
  });

  it("names the error code when the system gives no message", async () => {
    // Node reports a host with several refused addresses as an AggregateError with an empty message
    stubGitHub(() => noAnswer("ECONNREFUSED", ""));
    expect((await failure()).message).toContain("Could not reach api.github.com: ECONNREFUSED.");
  });

  it.each([
    ["a 429 with retry-after", 429, { "retry-after": "60" }, "slow down", "60 s"],
    ["a 429 with a used-up quota", 429, usedUp(37), "no", "37 min"],
    ["a 403 with a used-up quota", 403, usedUp(37), "no", "37 min"],
    ["a used-up quota that has just been refilled", 403, usedUp(-1), "no", "a minute"],
    ["a secondary limit with retry-after", 403, { ...QUOTA, "retry-after": "180" }, "no", "3 min"],
    ["a secondary limit that names no time", 403, QUOTA, "You have exceeded a secondary rate limit.", "a minute"],
  ])("reports %s at once and says when to try again", async (_label, status, headers, message, wait) => {
    const github = stubGitHub(() => answer(status, { message }, headers));

    expect((await failure()).message).toBe(`GitHub rate limit reached. Try again in ${wait}`);
    expect(github).toHaveBeenCalledOnce();
  });

  it.each([
    [401, "Bad credentials"],
    [403, "Resource not accessible by personal access token"],
  ])("says the same as a scan about a %i", async (status, message) => {
    const github = stubGitHub(() => answer(status, { message }));
    const scanError = await withRetryBackoff(() => Promise.reject({ status, message })).catch((error) => error);

    expect(scanError.message).toMatch(/^GitHub: /);
    expect(await failure()).toMatchObject({ message: scanError.message, statusCode: status });
    expect(github).toHaveBeenCalledOnce();
  });

  it("passes a 404 on as it is", async () => {
    stubGitHub(() => answer(404, { message: "Not Found" }));
    expect(await failure()).toMatchObject({ message: "Not Found", status: 404 });
  });

  it.each([
    ["a login page", () => new Response("<html>please log in</html>", { headers: { "content-type": "text/html" } })],
    ["some other JSON", () => answer(200, { login: "required" }, {})],
  ])("does not take %s for an answer from GitHub", async (_label, page) => {
    stubGitHub(page);
    expect((await failure()).message).toBe(
      "The answer for api.github.com did not come from GitHub. Check for a proxy or a network login page",
    );
  });

  it.each([
    ["never answers", () => {}],
    [
      // octokit turns an abort during the body into an empty, successful answer
      "stalls halfway through its answer",
      (_req: http.IncomingMessage, res: http.ServerResponse) => {
        res.writeHead(200, { "content-type": "application/json", "content-length": "5000", ...QUOTA });
        res.write("[");
      },
    ],
  ])("times out after 10 s when GitHub %s", async (_label, handler) => {
    const origin = await localServer(handler);
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      realFetch(url.replace("https://api.github.com", origin), init),
    );
    const deadlines = shortenDeadlines();

    expect((await failure()).message).toBe(
      "Timed out after 10 s waiting for api.github.com. Check your internet connection, VPN or proxy, or https://www.githubstatus.com",
    );
    expect(deadlines.mock.calls).toEqual([[10_000]]);
  });
});
