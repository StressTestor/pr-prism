import { afterEach, describe, expect, it, vi } from "vitest";
import { createBatchEmbedder } from "../embed-retry.js";
import { ProviderError } from "../errors.js";

const MINUTE = 60_000;

function httpError(status?: number, retryAfterMs?: number): ProviderError {
  const error = new ProviderError("Stub", `status ${status}`, "Do something about it", status);
  error.retryAfterMs = retryAfterMs;
  return error;
}

/** What the stub does with one request: throw the returned error, answer with the returned vectors, or answer normally. */
type Script = (texts: string[], call: number) => Error | number[][] | Promise<number[][]> | undefined;

function setup(script: Script = () => undefined) {
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const notes: string[] = [];
  const embedBatch = async (texts: string[]) => {
    calls.push(texts);
    const outcome = script(texts, calls.length);
    if (outcome instanceof Error) throw outcome;
    return outcome ?? texts.map((text) => [text.length, 1]);
  };
  const embedOrRefuse = createBatchEmbedder(
    { dimensions: 2, embedBatch, embed: async (text) => (await embedBatch([text]))[0] },
    {
      onWait: (reason) => notes.push(reason),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  /** The vectors, with null for a text that was refused. */
  const embed = async (list: string[]) =>
    (await embedOrRefuse(list)).map((vector) => (vector instanceof ProviderError ? null : vector));
  /** Requests that carried the caller's texts, as opposed to the control text. */
  const sent = () => calls.filter((texts) => texts.every((text) => text.startsWith("t")));
  return { embed, embedOrRefuse, calls, sent, sleeps, notes, slept: () => sleeps.reduce((sum, ms) => sum + ms, 0) };
}

const texts = (count: number) => Array.from({ length: count }, (_, i) => `t${String(i).padStart(2, "0")}`);
const vectorsOf = (list: string[]) => list.map((text) => [text.length, 1]);
const isControl = (list: string[]) => !list[0].startsWith("t");

afterEach(() => {
  vi.useRealTimers();
});

describe("createBatchEmbedder", () => {
  it("sends a batch once and returns its vectors when the provider answers", async () => {
    const { embed, calls, sleeps, notes } = setup();
    expect(await embed(texts(50))).toEqual(vectorsOf(texts(50)));
    expect(calls).toEqual([texts(50)]);
    expect(sleeps).toEqual([]);
    expect(notes).toEqual([]);
  });

  describe("answers that no waiting changes", () => {
    it.each([401, 402, 404])("stops at once on %i and says what is wrong and what to do", async (status) => {
      const { embed, calls, sleeps } = setup(() => httpError(status));
      await expect(embed(texts(50))).rejects.toThrow(`Stub: status ${status}. Do something about it`);
      expect(calls).toHaveLength(1);
      expect(sleeps).toEqual([]);
    });

    it("keeps the provider's error reachable for callers", async () => {
      const refused = httpError(401);
      const { embed } = setup(() => refused);
      await expect(embed(texts(2))).rejects.toMatchObject({ cause: refused });
    });
  });

  describe("rate limits (429)", () => {
    it("waits as long as the provider asks and sends the same batch again", async () => {
      const { embed, calls, sleeps, notes } = setup((_, call) => (call === 1 ? httpError(429, 7_000) : undefined));
      expect(await embed(texts(5))).toEqual(vectorsOf(texts(5)));
      expect(calls).toEqual([texts(5), texts(5)]);
      expect(sleeps).toEqual([7_000]);
      expect(notes).toEqual(["Rate limited, waiting 7s..."]);
    });

    it("waits a minute when the provider does not say how long", async () => {
      const { embed, sleeps } = setup((_, call) => (call <= 2 ? httpError(429) : undefined));
      await embed(texts(1));
      expect(sleeps).toEqual([MINUTE, MINUTE]);
    });

    it("gives up after ten minutes without one accepted request", async () => {
      const { embed, calls, slept } = setup(() => httpError(429));
      await expect(embed(texts(1))).rejects.toThrow(
        /^Stub: status 429\. No request was accepted in 10 min\. Try again in an hour$/,
      );
      expect(slept()).toBe(10 * MINUTE);
      expect(calls).toHaveLength(11);
    });

    it("does not start a wait that is longer than that, and names the time to try again", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 20, 0, 0) });
      const { embed, calls, sleeps } = setup(() => httpError(429, 120 * MINUTE));
      const at = new Date(2026, 11, 24, 22, 0, 0).toLocaleString();
      await expect(embed(texts(5))).rejects.toThrow(`Try again after ${at}`);
      expect(calls).toHaveLength(1);
      expect(sleeps).toEqual([]);
    });

    it("names that time as well when the wait does not fit into what is left", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 20, 0, 0) });
      const { embed, sleeps } = setup((_, call) => httpError(429, call === 1 ? 5_000 : 9.95 * MINUTE));
      const at = new Date(2026, 11, 24, 20, 9, 57).toLocaleString();
      await expect(embed(texts(5))).rejects.toThrow(`Try again after ${at}`);
      expect(sleeps).toEqual([5_000]);
    });

    it("starts counting again after every accepted request", async () => {
      // Nine minutes of refusals before each batch: far past the limit in total, never without progress in between.
      const { embed, slept } = setup((_, call) => (call % 10 ? httpError(429) : undefined));
      for (let batch = 0; batch < 5; batch++) await embed(texts(1));
      expect(slept()).toBe(45 * MINUTE);
    });

    it("does not hammer a provider that keeps refusing after a wait of zero", async () => {
      const { embed, calls, sleeps } = setup(() => httpError(429, 0));
      await expect(embed(texts(50))).rejects.toThrow(/status 429/);
      expect(sleeps.slice(0, 8)).toEqual([1_000, 1_000, 2_000, 4_000, 8_000, 16_000, 28_000, MINUTE]);
      expect(Math.max(...sleeps)).toBe(MINUTE);
      expect(calls.length).toBeLessThan(25);
    });
  });

  describe("a batch that alone is over a limit per minute", () => {
    /** Accepts `perMinute` texts in any 60 s. The clock moves with the waits. `retryAfterMs` is what a refusal asks for. */
    function limited(perMinute: number, retryAfterMs?: number, usedAtStart = 0) {
      const accepted: Array<[at: number, count: number]> = [[0, usedAtStart]];
      const bench = setup((list) => {
        const now = bench.slept();
        const used = accepted.filter(([at]) => now - at < MINUTE).reduce((sum, [, count]) => sum + count, 0);
        if (used + list.length > perMinute) return httpError(429, retryAfterMs);
        accepted.push([now, list.length]);
        return undefined;
      });
      const sizes = () => bench.calls.map((list) => list.length);
      return { ...bench, sizes, acceptedSizes: () => accepted.slice(1).map(([, count]) => count) };
    }

    it("is halved once it was refused for a full minute, and the rest of the scan starts at the size that went through", async () => {
      const { embed, sizes, sleeps, slept, calls } = limited(19);
      expect(await embed(texts(50))).toEqual(vectorsOf(texts(50)));
      expect(sizes().slice(0, 5)).toEqual([50, 50, 25, 25, 13]);
      expect(sleeps.slice(0, 2)).toEqual([MINUTE, MINUTE]);

      const [sent, waited] = [calls.length, slept()];
      expect(await embed(texts(50))).toEqual(vectorsOf(texts(50)));
      // 13, 13, 13 and 11 texts, each a minute after the one before: refused once, then accepted.
      expect(sizes().slice(sent)).toEqual([13, 13, 13, 13, 13, 13, 11, 11]);
      expect(slept() - waited).toBe(4 * MINUTE);
    });

    it.each([1_000, 20_000])("waits as told until that minute is over: %i ms", async (retryAfterMs) => {
      const { embed, sizes, slept } = limited(30, retryAfterMs);
      expect(await embed(texts(50))).toEqual(vectorsOf(texts(50)));
      const half = sizes().indexOf(25);
      expect(
        sizes()
          .slice(0, half)
          .every((size) => size === 50),
      ).toBe(true);
      expect(slept()).toBe(2 * MINUTE); // one before the cut, one between the halves
    });

    it("is not what a short wait means when the limit is only used up", async () => {
      // A gateway that always asks for 1 s although its window is a minute. Cutting here would leave single texts for good.
      const { embed, acceptedSizes } = limited(100, 1_000, 100);
      for (let batch = 0; batch < 10; batch++) expect(await embed(texts(50))).toEqual(vectorsOf(texts(50)));
      expect(acceptedSizes()).toEqual(new Array(10).fill(50));
    });

    it("never blames a text", async () => {
      const { embed, sizes, slept } = limited(0);
      await expect(embed(texts(50))).rejects.toThrow(
        "Stub: status 429. No request was accepted in 10 min. Try again in an hour",
      );
      expect(sizes().at(-1)).toBe(1);
      expect(slept()).toBe(10 * MINUTE);
    });

    it("is something else than a batch that holds a refused text: after that one, the next is sent whole", async () => {
      const { embed, calls } = setup((list) => (list.includes("t17") ? httpError(400) : undefined));
      await embed(texts(50));
      const next = texts(100).slice(50);
      await embed(next);
      expect(calls.at(-1)).toEqual(next);
    });
  });

  describe("a provider that says when it is back (503 with a retry-after)", () => {
    it("is given that time before the same batch is sent again", async () => {
      const { embed, calls, sleeps, notes } = setup((_, call) => (call === 1 ? httpError(503, 45_000) : undefined));
      expect(await embed(texts(5))).toEqual(vectorsOf(texts(5)));
      expect(calls).toEqual([texts(5), texts(5)]);
      expect(sleeps).toEqual([45_000]);
      expect(notes).toEqual(["Provider not ready, waiting 45s..."]);
    });

    it("is given up on after a minute, when the control text is refused as well", async () => {
      const { embed, calls, sent, sleeps } = setup(() => httpError(503, 20_000));
      await expect(embed(texts(5))).rejects.toThrow("Stub: status 503. Do something about it");
      expect(sleeps).toEqual([20_000, 20_000, 20_000]);
      expect(sent()).toHaveLength(4);
      expect(calls).toHaveLength(5);
    });

    it("gets that minute for the control text, too, when it is the first to be refused like this", async () => {
      const { embed, sleeps } = setup((list, call) => {
        if (call === 2) return httpError(503, 20_000);
        return list.includes("t01") ? httpError(400) : undefined;
      });
      expect(await embed(texts(2))).toEqual([[3, 1], null]);
      expect(sleeps).toEqual([20_000]);
    });

    it("may mean a single text: that one is found, for one minute per scan", async () => {
      const { embed, slept } = setup((list) => (list.includes("t03") ? httpError(503, 5_000) : undefined));
      const expected = texts(8).map((text) => (text === "t03" ? null : [3, 1]));
      for (let batch = 0; batch < 4; batch++) expect(await embed(texts(8))).toEqual(expected);
      expect(slept()).toBe(MINUTE);
    });

    it("is not taken for a bad text when it needs a moment later in the scan", async () => {
      let notReady = 0;
      const { embed, sleeps } = setup((list) => {
        if (notReady-- > 0) return httpError(503, 7_000);
        return list.includes("t03") ? httpError(500) : undefined;
      });
      await embed(texts(8));
      sleeps.length = 0;
      notReady = 3;
      expect(await embed(["t10", "t11"])).toEqual(vectorsOf(["t10", "t11"]));
      expect(sleeps).toEqual([7_000, 7_000]);
    });

    it("does not change what happens after other server errors", async () => {
      const { embed, sleeps } = setup((_, call) => (call === 1 ? httpError(500, 45_000) : undefined));
      await embed(texts(5));
      expect(sleeps).toEqual([1_000]);
    });
  });

  describe("trouble on the provider's side", () => {
    it.each([
      ["500", 500],
      ["502", 502],
      ["503", 503],
      ["504", 504],
      ["408", 408],
      ["a network error", undefined],
    ])("retries the same batch after %s", async (_label, status) => {
      const { embed, calls, sleeps } = setup((_, call) => (call <= 3 ? httpError(status) : undefined));
      expect(await embed(texts(5))).toEqual(vectorsOf(texts(5)));
      expect(calls).toEqual([texts(5), texts(5), texts(5), texts(5)]);
      expect(sleeps).toEqual([1_000, 2_000, 4_000]);
    });

    it("stops when the control text fails too after about 30 s of retries", async () => {
      const { embed, calls, sent, sleeps } = setup(() => httpError(503));
      await expect(embed(texts(5))).rejects.toThrow("Stub: status 503. Do something about it");
      expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
      expect(sent()).toHaveLength(6);
      expect(calls).toHaveLength(7);
      expect(isControl(calls[6])).toBe(true);
    });

    it("does not send a batch six times when every request takes minutes to fail", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { embed, sent, sleeps } = setup(() => {
        vi.setSystemTime(Date.now() + 5 * MINUTE);
        return httpError(undefined);
      });
      await expect(embed(texts(5))).rejects.toThrow(/Stub/);
      expect(sent()).toHaveLength(2);
      expect(sleeps).toEqual([1_000]);
    });

    it("does not wait for the control text for longer than a minute", async () => {
      const limit = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
      const { embed } = setup((list) => {
        if (!isControl(list)) return httpError(503);
        queueMicrotask(() => limit.abort());
        return new Promise(() => {});
      });
      await expect(embed(texts(5))).rejects.toThrow("No answer to a one-word test within 60 s");
      expect(timeout).toHaveBeenCalledWith(MINUTE);
      timeout.mockRestore();
    });
  });

  describe("a text the provider cannot embed", () => {
    const rejecting = (bad: string[], status: number | undefined): Script => {
      return (list) => (list.some((text) => bad.includes(text)) ? httpError(status) : undefined);
    };
    const expected = (count: number, bad: string[]) =>
      texts(count).map((text) => (bad.includes(text) ? null : [text.length, 1]));

    it.each([
      400, 403, 413, 422, 424,
    ])("is found by halving, without waiting, when it is answered %i", async (status) => {
      const { embed, sent, sleeps } = setup(rejecting(["t17"], status));
      expect(await embed(texts(50))).toEqual(expected(50, ["t17"]));
      expect(sleeps).toEqual([]);
      expect(sent().filter((list) => list.length === 1 && list[0] === "t17")).toHaveLength(1);
      expect(sent().length).toBeLessThanOrEqual(13);
    });

    it.each([
      ["first", "t00"],
      ["last", "t49"],
    ])("is found when it is the %s of the batch", async (_label, bad) => {
      const { embed } = setup(rejecting([bad], 400));
      expect(await embed(texts(50))).toEqual(expected(50, [bad]));
    });

    it.each([403, 500, 200])("comes back as the error that refused it: %i", async (status) => {
      const { embedOrRefuse } = setup(rejecting(["t01"], status));
      const [good, refused] = await embedOrRefuse(texts(2));
      expect(good).toEqual([3, 1]);
      expect(refused).toMatchObject({ name: "ProviderError", statusCode: status });
    });

    it("is found when it is the only text", async () => {
      const { embed, sleeps } = setup(rejecting(["t00"], 400));
      expect(await embed(texts(1))).toEqual([null]);
      expect(sleeps).toEqual([]);
    });

    it("does not take its neighbours with it when several are bad", async () => {
      const bad = ["t00", "t01", "t20", "t48", "t49"];
      const { embed } = setup(rejecting(bad, 422));
      expect(await embed(texts(50))).toEqual(expected(50, bad));
    });

    it("is found when it is answered with a server error, once the control text shows the provider works", async () => {
      const { embed, sleeps, calls } = setup(rejecting(["t17"], 500));
      expect(await embed(texts(50))).toEqual(expected(50, ["t17"]));
      expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
      expect(calls.findIndex(isControl)).toBe(6);
    });

    it("costs the 30 s of retries once per scan, not once per batch", async () => {
      const { embed, sleeps } = setup(rejecting(["t03"], 500));
      for (let batch = 0; batch < 4; batch++) expect(await embed(texts(8))).toEqual(expected(8, ["t03"]));
      expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    });

    it("still waits out an outage that starts after such a text was found", async () => {
      let down = 0;
      const { embed, sleeps } = setup((list) => {
        if (down > 0) {
          down--;
          return httpError(503);
        }
        return list.includes("t03") ? httpError(500) : undefined;
      });
      await embed(texts(8));
      sleeps.length = 0;
      down = 4;
      expect(await embed(["t10", "t11"])).toEqual(vectorsOf(["t10", "t11"]));
      expect(sleeps).toEqual([1_000, 2_000, 4_000]);
    });

    it.each([
      ["too few vectors", (list: string[]) => vectorsOf(list).slice(1)],
      ["an all-zero vector", (list: string[]) => list.map((text) => (text === "t17" ? [0, 0] : [text.length, 1]))],
      ["an empty vector", (list: string[]) => list.map((text) => (text === "t17" ? [] : [text.length, 1]))],
      ["a response the provider class rejected", () => httpError(200)],
      ["a body that is not JSON", () => new SyntaxError("Unexpected token '<'")],
    ])("is found when it makes the provider answer with %s", async (_label, answer) => {
      const { embed, sleeps } = setup((list) => (list.includes("t17") ? answer(list) : undefined));
      expect(await embed(texts(50))).toEqual(expected(50, ["t17"]));
      expect(sleeps).toEqual([]);
    });

    it("is not confused with a good text that ran into a passing error", async () => {
      // t03 always fails, and on top of that every 7th request does. Never the first control text: that one decides.
      for (const status of [400, 500]) {
        const { embed } = setup((list, call) => {
          if (call % 7 === 6) return httpError(502);
          return list.includes("t03") ? httpError(status) : undefined;
        });
        for (let batch = 0; batch < 20; batch++) expect(await embed(texts(8))).toEqual(expected(8, ["t03"]));
      }
    });
  });

  describe("a provider that refuses every text", () => {
    it.each([
      ["400", () => httpError(400)],
      ["403", () => httpError(403)],
      ["422", () => httpError(422)],
      ["vectors of the wrong size", () => httpError(200)],
      ["all-zero vectors", (list: string[]) => list.map(() => [0, 0])],
    ])("stops after the control text instead of blaming the texts: %s", async (_label, answer) => {
      const { embed, calls, sleeps } = setup(answer);
      await expect(embed(texts(50))).rejects.toThrow();
      expect(calls).toHaveLength(2);
      expect(sleeps).toEqual([]);
    });

    it("waits when the control text only ran into a passing error", async () => {
      const { embed, sleeps } = setup((list, call) => {
        if (call === 2 || call === 3) return httpError(502);
        return list.includes("t01") ? httpError(400) : undefined;
      });
      expect(await embed(texts(2))).toEqual([[3, 1], null]);
      expect(sleeps).toEqual([1_000, 2_000]);
    });
  });
});
