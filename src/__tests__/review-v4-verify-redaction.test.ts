/**
 * --verify-accounts error text is shown in the terminal and in JSON output, so
 * provider response bodies must not leak key-shaped strings or run unbounded.
 *
 * Key-shaped fixtures are assembled at runtime from fake fragments so no
 * credential-looking literal sits in the source.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactKeyShaped } from "../errors.js";
import { type ReviewAccountProfile, verifyAccountsIndependently } from "../review-scheduler.js";

const fake = (prefix: string, len: number) => prefix + "Q7".repeat(Math.ceil(len / 2)).slice(0, len);

const KEY = fake("fake-account-key-", 16);
const OPENAI_STYLE = fake(["s", "k"].join("") + "-proj-", 24);
const GITHUB_STYLE = fake(["g", "h", "p"].join("") + "_", 36);
const LONG_TOKEN = "a1b2c3d4e5f6".repeat(4);

const profile: ReviewAccountProfile = {
  accountId: "acct-1",
  provider: "featherless",
  model: "m",
  apiKey: KEY,
  baseUrl: "http://fake-provider.invalid/v1",
};

afterEach(() => vi.unstubAllGlobals());

function assertSafe(message: string | undefined) {
  expect(message).toBeDefined();
  for (const secret of [KEY, OPENAI_STYLE, GITHUB_STYLE, LONG_TOKEN]) {
    expect(message).not.toContain(secret);
  }
  expect((message as string).length).toBeLessThanOrEqual(300);
}

describe("verifyAccountsIndependently redacts provider error text", () => {
  it("HTTP error body", async () => {
    const body = JSON.stringify({
      error: `Invalid key ${KEY}. Did you mean ${OPENAI_STYLE}?`,
      request: { headers: { authorization: `Bearer ${KEY}` }, api_key: "plain-secret-value" },
      trace: LONG_TOKEN,
      github: GITHUB_STYLE,
      padding: "x".repeat(5000),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 401 })),
    );
    const report = await verifyAccountsIndependently([profile]);
    const msg = report.accounts[0].errorMessage;
    assertSafe(msg);
    expect(msg).not.toContain("plain-secret-value");
    expect(msg).toContain("[REDACTED]");
  });

  it("thrown network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(`connect failed, Authorization: Bearer ${KEY} token=${OPENAI_STYLE} ${"y".repeat(2000)}`);
      }),
    );
    const report = await verifyAccountsIndependently([profile]);
    assertSafe(report.accounts[0].errorMessage);
  });

  it("custom probe result", async () => {
    const report = await verifyAccountsIndependently([profile], async () => ({
      ok: false,
      errorMessage: `probe said ${KEY} / ${OPENAI_STYLE} / ${GITHUB_STYLE} ${"z".repeat(1000)}`,
    }));
    assertSafe(report.accounts[0].errorMessage);
  });
});

describe("redactKeyShaped", () => {
  it("leaves ordinary error text and model ids alone", () => {
    const text = "Model Qwen/Qwen3-Coder-30B-A3B-Instruct not available on this plan (402)";
    expect(redactKeyShaped(text)).toBe(text);
  });

  it("keeps request ids and long hyphenated model ids", () => {
    const text =
      "request 550e8400-e29b-41d4-a716-446655440000 failed for model deepseek-ai-DeepSeek-R1-Distill-Qwen-32B-Instruct-v2";
    expect(redactKeyShaped(text)).toBe(text);
  });

  it("still redacts a long unseparated alphanumeric token", () => {
    expect(redactKeyShaped(`trace ${LONG_TOKEN} end`)).toBe("trace [REDACTED] end");
  });

  // Diagnostics a provider puts in error text, built from hex fragments.
  const HEX32 = "0123456789abcdef".repeat(2);

  it.each([
    ["an underscore request id", `Rate limit reached. Request ID: req_${HEX32}`],
    ["a request_ id", `upstream failed, request_${HEX32}`],
    ["a message id", `message msg_${HEX32} could not be completed`],
    ["a trace id", `see trace_${HEX32} in logs`],
    ["a sha256 digest", `artifact digest sha256:${"0f".repeat(32)} mismatch`],
    ["a sha1 digest", `object sha1:${"0f".repeat(20)} missing`],
    ["a max_token field", '{"error":"max_token=4096 exceeds the limit"}'],
    ["a max_tokens field", '{"error":"max_tokens=4096 exceeds the limit"}'],
  ])("keeps %s", (_label, text) => {
    expect(redactKeyShaped(text)).toBe(text);
  });

  it("still redacts bare long hex with no identifying context (it could be a hex key)", () => {
    expect(redactKeyShaped(`value ${"0f".repeat(32)} rejected`)).toBe("value [REDACTED] rejected");
  });

  it("still redacts credential-named fields", () => {
    expect(redactKeyShaped("token: placeholder-value")).toBe("token: [REDACTED]");
    expect(redactKeyShaped('{"access_token":"placeholder-value"}')).toBe('{"access_token":"[REDACTED]"}');
  });
});
