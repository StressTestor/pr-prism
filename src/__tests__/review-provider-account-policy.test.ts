/**
 * One account per provider endpoint. Spreading one provider's traffic over several
 * keys to raise its rate or concurrency limit (and moving a 429 onto the next key)
 * is the limit bypass provider terms prohibit, e.g. Featherless's "exceeding any
 * rate limits" and "bypassing any protective measures". Accounts on different
 * providers stay allowed: each runs within its own provider's limits.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { operationsCLI } from "../review-operations/cli.js";
import { loadMultiAccountProfilesFromEnv } from "../review-scheduler.js";

const ONE_PER_ENDPOINT = /one account per provider endpoint/;

describe("v4 review accounts: one per provider endpoint", () => {
  it("rejects two Featherless shorthand keys", () => {
    expect(() => loadMultiAccountProfilesFromEnv({ FEATHERLESS_API_KEY_1: "k1", FEATHERLESS_API_KEY_2: "k2" })).toThrow(
      ONE_PER_ENDPOINT,
    );
  });

  it("rejects two REVIEW_ACCOUNT_N entries that resolve to the same endpoint", () => {
    expect(() =>
      loadMultiAccountProfilesFromEnv({
        REVIEW_ACCOUNT_1_PROVIDER: "featherless",
        REVIEW_ACCOUNT_1_KEY: "k1",
        REVIEW_ACCOUNT_2_PROVIDER: "featherless",
        REVIEW_ACCOUNT_2_KEY: "k2",
        REVIEW_ACCOUNT_2_BASE_URL: "https://api.featherless.ai/v1/",
      }),
    ).toThrow(ONE_PER_ENDPOINT);
  });

  it("accepts one account on each of two providers", () => {
    const profiles = loadMultiAccountProfilesFromEnv({
      REVIEW_ACCOUNT_1_PROVIDER: "featherless",
      REVIEW_ACCOUNT_1_KEY: "k1",
      REVIEW_ACCOUNT_2_PROVIDER: "openai",
      REVIEW_ACCOUNT_2_KEY: "k2",
    });
    expect(profiles.map((p) => p.provider)).toEqual(["featherless", "openai"]);
  });

  it("accepts a single Featherless shorthand key", () => {
    expect(loadMultiAccountProfilesFromEnv({ FEATHERLESS_API_KEY_1: "k1" })).toHaveLength(1);
  });
});

describe("v5 review accounts: one per provider endpoint", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects two accounts on the same endpoint origin before any GitHub or provider call", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    vi.stubEnv("KEY_A", "a");
    vi.stubEnv("KEY_B", "b");
    vi.stubEnv("GITHUB_TOKEN", "ghp_dummy");
    vi.stubEnv(
      "PRISM_REVIEW_ACCOUNTS",
      JSON.stringify([
        { id: "a", model: "m", endpoint: "https://api.featherless.ai/v1/chat/completions", keyEnv: "KEY_A" },
        { id: "b", model: "m", endpoint: "https://api.featherless.ai/v1/chat/completions", keyEnv: "KEY_B" },
      ]),
    );
    const operationsDb = join(mkdtempSync(join(tmpdir(), "prism-v5-policy-")), "ops.sqlite");
    await expect(
      operationsCLI({ repo: "o/r", type: "pr", allOpen: true, maxNewCalls: "1", operationsDb }),
    ).rejects.toThrow(ONE_PER_ENDPOINT);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
