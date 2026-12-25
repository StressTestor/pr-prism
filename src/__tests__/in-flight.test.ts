import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { limitInFlight } from "../github/graphql/in-flight.js";
import { withRetryBackoff } from "../github/retry.js";
import type { GitHubContext } from "../github/types.js";

const refusal = () =>
  Object.assign(new Error("slow down"), { status: 403, response: { headers: { "retry-after": "60" } } });
const badGateway = () => Object.assign(new Error("Bad Gateway"), { status: 502 });

/** Lets every promise that can settle do so. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A context whose requests and retry waits only finish when the test says so. */
function manualContext(max: number) {
  const sent: Array<{ name: string; answer: (value: unknown) => void; fail: (err: Error) => void }> = [];
  const sleeps: Array<{ ms: number; wake: () => void }> = [];
  const base = {
    withBackoff: (fn: Parameters<GitHubContext["withBackoff"]>[0]) =>
      withRetryBackoff(fn, undefined, (ms) => new Promise((wake) => sleeps.push({ ms, wake }))),
  } as GitHubContext;
  const limited = limitInFlight(base, max);
  const request = (name: string) =>
    limited.withBackoff(() => new Promise((answer, fail) => sent.push({ name, answer, fail })));
  return { request, sent, sleeps, names: () => sent.map((s) => s.name) };
}

describe("limitInFlight", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends at most max requests at a time, in the order they were asked for", async () => {
    const { request, sent, names } = manualContext(2);
    const all = Promise.all(["a", "b", "c", "d"].map(request));
    await settle();
    expect(names()).toEqual(["a", "b"]);

    sent[1].answer("B");
    await settle();
    expect(names()).toEqual(["a", "b", "c"]);

    sent[0].answer("A");
    sent[2].answer("C");
    await settle();
    sent[3].answer("D");
    expect(await all).toEqual(["A", "B", "C", "D"]);
  });

  it("sends nothing while a refused request waits, then goes one at a time", async () => {
    const { request, sent, sleeps, names } = manualContext(3);
    const all = Promise.all(["a", "b", "c", "d", "e"].map(request));
    await settle();
    expect(names()).toEqual(["a", "b", "c"]);

    sent[0].fail(refusal());
    sent[1].answer("B");
    sent[2].answer("C");
    await settle();
    expect(sleeps.map((s) => s.ms)).toEqual([60_000]);
    expect(names()).toEqual(["a", "b", "c"]);

    sleeps[0].wake();
    await settle();
    expect(names()).toEqual(["a", "b", "c", "a"]);

    sent[3].answer("A");
    await settle();
    expect(names()).toEqual(["a", "b", "c", "a", "d"]);
    sent[4].answer("D");
    await settle();
    expect(names()).toEqual(["a", "b", "c", "a", "d", "e"]);
    sent[5].answer("E");
    expect(await all).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("waits for the longest of several refusals before it sends again", async () => {
    const { request, sent, sleeps, names } = manualContext(3);
    const all = Promise.all(["a", "b", "c"].map(request));
    await settle();
    for (const s of sent.slice(0, 3)) s.fail(refusal());
    await settle();
    expect(sleeps).toHaveLength(3);

    sleeps[0].wake();
    sleeps[1].wake();
    await settle();
    expect(names()).toEqual(["a", "b", "c"]);

    sleeps[2].wake();
    await settle();
    expect(sent).toHaveLength(4);
    sent[3].answer("first");
    await settle();
    expect(sent).toHaveLength(5);
    sent[4].answer("second");
    await settle();
    expect(sent).toHaveLength(6);
    sent[5].answer("third");
    expect((await all).sort()).toEqual(["first", "second", "third"]);
  });

  it("lets others go on while a request waits after a server error", async () => {
    const { request, sent, sleeps, names } = manualContext(1);
    const all = Promise.all(["a", "b"].map(request));
    await settle();
    sent[0].fail(badGateway());
    await settle();
    expect(names()).toEqual(["a", "b"]);

    sent[1].answer("B");
    sleeps[0].wake();
    await settle();
    expect(names()).toEqual(["a", "b", "a"]);
    sent[2].answer("A");
    expect(await all).toEqual(["A", "B"]);
  });

  it("retries an answer that was cut off on the way", async () => {
    const { request, sent, sleeps } = manualContext(1);
    const result = request("a");
    await settle();
    // octokit hands back undefined when the body is not complete JSON
    sent[0].answer(undefined);
    await settle();
    expect(sleeps.map((s) => s.ms)).toEqual([5000]);

    sleeps[0].wake();
    await settle();
    sent[1].answer("A");
    expect(await result).toBe("A");
  });

  it("sends nothing more after a request failed for good", async () => {
    const { request, sent, sleeps } = manualContext(2);
    const results = Promise.allSettled(["a", "b", "c"].map(request));
    await settle();
    sent[0].fail(badGateway());
    await settle();
    expect(sent.map((s) => s.name)).toEqual(["a", "b", "c"]);

    sent[1].fail(Object.assign(new Error("Bad credentials"), { status: 401 }));
    await settle();
    // "a" was only waiting for its retry
    sleeps[0].wake();
    sent[2].answer("C");
    const outcome = await results;
    expect(outcome.map((r) => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(sent).toHaveLength(3);
    expect(sleeps).toHaveLength(1);
  });

  it("fails requests that wait for their turn when a refusal outlasts every retry", async () => {
    const { request, sent, sleeps } = manualContext(1);
    const results = Promise.allSettled(["a", "b"].map(request));
    for (let attempt = 0; attempt < 5; attempt++) {
      await settle();
      sent[attempt].fail(refusal());
      await settle();
      sleeps[attempt]?.wake();
    }
    const outcome = await results;
    expect(outcome.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(sent.map((s) => s.name)).toEqual(["a", "a", "a", "a", "a"]);
  });
});
