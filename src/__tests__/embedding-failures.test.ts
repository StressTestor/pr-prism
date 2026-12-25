import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmbeddingProvider } from "../embeddings.js";
import { ProviderError, parseRetryAfter } from "../errors.js";

const providers = [
  { provider: "openai", model: "custom", apiKey: "secret-key", dimensions: 2 },
  { provider: "ollama", model: "custom" },
  { provider: "voyageai", model: "custom", apiKey: "secret-key" },
];

describe.each(providers)("embedding requests to $provider", (config) => {
  let sent: string[][];
  let answer: (() => Response) | undefined;

  beforeEach(() => {
    sent = [];
    answer = undefined;
    const fetchStub = async (url: string, init: RequestInit) => {
      const { input } = JSON.parse(String(init.body)) as { input: string[] };
      sent.push(input);
      if (answer) return answer();
      const vectors = input.map(() => [1, 2]);
      return Response.json(
        url.endsWith("/api/embed") ? { embeddings: vectors } : { data: vectors.map((embedding) => ({ embedding })) },
      );
    };
    vi.stubGlobal("fetch", vi.fn(fetchStub));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** What embedBatch throws when the provider answers like this. */
  async function errorFor(response: () => Response): Promise<ProviderError> {
    answer = undefined;
    const embedder = await createEmbeddingProvider(config);
    answer = response;
    const error = await embedder.embedBatch(["one", "two"]).then(
      () => undefined,
      (e) => e,
    );
    expect(error).toBeInstanceOf(ProviderError);
    return error;
  }

  it("carry the status and the wait the provider asks for", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const limited = (retryAfter?: string) => () =>
      new Response("slow down", { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });

    expect(await errorFor(limited("7"))).toMatchObject({ statusCode: 429, retryAfterMs: 7_000 });
    expect(await errorFor(limited("Thu, 01 Jan 2026 00:01:30 GMT"))).toMatchObject({ retryAfterMs: 90_000 });
    expect((await errorFor(limited())).retryAfterMs).toBeUndefined();
    expect((await errorFor(limited())).detail).toBe("429 slow down");
    const starting = () => new Response("", { status: 503, headers: { "retry-after": "20" } });
    expect(await errorFor(starting)).toMatchObject({ statusCode: 503, retryAfterMs: 20_000 });
  });

  it("carry the provider's own words, safe to print", async () => {
    const said = `{"error": {"message": "\u001b[2Jinput\r\n is   too long",\u0007 "key": "${config.apiKey ?? "none"}", "id": "sk-abcdefghijkl"}}`;
    for (const status of [400, 403, 500]) {
      const { detail } = await errorFor(() => new Response(said, { status }));
      expect(detail).toMatch(new RegExp(`^${status} \\{"error": \\{"message": " \\[2Jinput is too long", "key": "`));
      expect(detail).not.toMatch(/sk-abc|secret-key/);
    }
    const long = await errorFor(() => new Response("word ".repeat(1000), { status: 400 }));
    expect(long.detail!.length).toBeLessThanOrEqual(200);
    expect((await errorFor(() => new Response("", { status: 500 }))).detail).toBeUndefined();
  });

  it("mark an answer without usable vectors as answered, not as failed", async () => {
    expect((await errorFor(() => Response.json({ message: "hi" }))).statusCode).toBe(200);
  });

  it("repair a text that was cut through an emoji and leave whole ones alone", async () => {
    const embedder = await createEmbeddingProvider(config);
    await embedder.embedBatch(["cut here \ud83d", "whole \ud83d\ude42"]);
    expect(sent.at(-1)).toEqual(["cut here \ufffd", "whole \ud83d\ude42"]);
  });
});

describe("a 429 with a code for used-up credit", () => {
  afterEach(() => vi.unstubAllGlobals());

  const noCredit = { message: "You exceeded your current quota.", type: "insufficient_quota", code: null };
  const overBudget = { message: "Limit reached.", type: "x", code: "project_spend_limit_exceeded" };
  const suspended = { message: "Check your balance.", type: "exceeded_current_quota_error" };
  const perMinute = { message: "Rate limit reached: Limit 40000", type: "tokens", code: "rate_limit_exceeded" };

  async function errorFrom(config: { provider: string; baseUrl?: string }, error: object): Promise<ProviderError> {
    const embedder = await createEmbeddingProvider({ model: "custom", apiKey: "k", dimensions: 2, ...config });
    const answer = Response.json({ error }, { status: 429, headers: { "retry-after": "5" } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(answer));
    return embedder.embedBatch(["one"]).then(
      () => undefined,
      (e) => e,
    );
  }

  it.each([
    ["OpenAI", { provider: "openai" }, noCredit],
    ["OpenAI", { provider: "openai" }, overBudget],
    ["OpenAI in the EU", { provider: "openai", baseUrl: "https://eu.api.openai.com/v1" }, noCredit],
    ["Kimi", { provider: "kimi" }, suspended],
    ["Kimi, international", { provider: "openai", baseUrl: "https://api.moonshot.ai/v1" }, suspended],
  ])("is no rate limit at %s", async (_label, config, error) => {
    expect(await errorFrom(config, error)).toMatchObject({ statusCode: 402, reason: "Credit or quota used up (429)" });
  });

  it.each([
    // Documents insufficient_quota for a limit per minute.
    ["Alibaba", { provider: "openai", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" }],
    ["a host that only looks like OpenAI", { provider: "openai", baseUrl: "https://api.openai.com.example.net/v1" }],
    ["a local server", { provider: "openai", baseUrl: "http://localhost:8080/v1" }],
    ["Jina", { provider: "jina" }],
    ["Voyage", { provider: "voyageai" }],
  ])("is an ordinary rate limit at %s", async (_label, config) => {
    expect(await errorFrom(config, noCredit)).toMatchObject({ statusCode: 429, retryAfterMs: 5_000 });
  });

  it("leaves an ordinary rate limit at OpenAI alone", async () => {
    expect((await errorFrom({ provider: "openai" }, perMinute)).statusCode).toBe(429);
  });
});

describe("a body that does not arrive whole", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function errorFor(response: Response): Promise<ProviderError> {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const embedder = await createEmbeddingProvider(providers[0]);
    return embedder.embedBatch(["one"]).then(
      () => undefined,
      (e) => e,
    );
  }

  it("is a network error when the connection was lost", async () => {
    const lost = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":['));
        controller.error(new TypeError("terminated"));
      },
    });
    const error = await errorFor(new Response(lost));
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.message).toBe("OpenAI Embeddings: terminated");
    expect(error.statusCode).toBeUndefined();
  });

  it("is an unusable answer when it is complete but not JSON", async () => {
    const error = await errorFor(new Response("<html>sign in</html>"));
    expect(error.message).toMatch(/body is not valid JSON/);
    expect(error.statusCode).toBe(200);
  });
});

describe("parseRetryAfter", () => {
  it.each([
    ["7", 7_000],
    ["1.5", 1_500],
    ["0", 0],
    ["-3", 0],
    ["Thu, 01 Jan 2015 00:00:00 GMT", 0],
    ["soon", undefined],
    ["Infinity", undefined],
    ["", undefined],
    [null, undefined],
    [undefined, undefined],
  ])("reads %j as %j ms", (value, ms) => {
    expect(parseRetryAfter(value)).toBe(ms);
  });
});
