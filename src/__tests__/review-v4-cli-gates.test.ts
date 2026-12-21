/**
 * `prism review` V4 / legacy CLI gates: --dry-run never reaches a provider, and
 * flags a path does not implement fail loudly instead of being ignored.
 *
 * Every outbound path is faked: reviewer, deep reviewer, GitHub client and
 * embeddings are module mocks, and global fetch is a spy that records calls.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  reviewPR: vi.fn(),
  reviewPRDeep: vi.fn(),
  reviewIssueDeep: vi.fn(),
  getPR: vi.fn(),
  fetchDiff: vi.fn(),
  createEmbeddingProvider: vi.fn(),
}));

vi.mock("../reviewer.js", () => ({ reviewPR: spies.reviewPR }));
vi.mock("../deep-reviewer.js", () => ({
  assertReadOnlyGitHubClient: <T>(client: T) => client,
  reviewPRDeep: spies.reviewPRDeep,
  reviewIssueDeep: spies.reviewIssueDeep,
}));
vi.mock("../github.js", () => ({
  GitHubClient: class {
    getPR = spies.getPR;
    fetchDiff = spies.fetchDiff;
  },
}));
vi.mock("../embeddings.js", () => ({ createEmbeddingProvider: spies.createEmbeddingProvider }));

const { registerReviewCommand } = await import("../cli/commands/review.js");
const { DurableReviewQueue } = await import("../review-queue.js");

const CREDENTIAL_PREFIXES = ["REVIEW_ACCOUNT_", "FEATHERLESS_", "LLM_", "EMBEDDING_", "GITHUB_", "PRISM_", "OPENAI_"];

let savedEnv: NodeJS.ProcessEnv;
let savedCwd: string;
let dir: string;
let fetchSpy: ReturnType<typeof vi.fn>;
let logs: string[];

function scrubEnv() {
  for (const key of Object.keys(process.env)) {
    if (CREDENTIAL_PREFIXES.some((p) => key.startsWith(p))) delete process.env[key];
  }
}

beforeEach(() => {
  savedEnv = { ...process.env };
  savedCwd = process.cwd();
  scrubEnv();
  dir = mkdtempSync(join(tmpdir(), "prism-review-gates-"));
  process.chdir(dir);
  writeFileSync(join(dir, "prism.config.yaml"), "repo: fake-owner/fake-repo\n");
  process.env.GITHUB_TOKEN = "ghp_fake";
  process.env.LLM_PROVIDER = "openai";
  process.env.LLM_API_KEY = "fake-llm-key";
  process.env.LLM_MODEL = "fake-model";
  process.env.EMBEDDING_PROVIDER = "openai";
  process.env.EMBEDDING_API_KEY = "fake-embed-key";
  process.env.PRISM_DB_PATH = join(dir, "prism.db");

  for (const spy of Object.values(spies)) spy.mockReset();
  spies.reviewPR.mockResolvedValue({ summary: "s", concerns: [], recommendation: "merge", confidence: 0.5 });
  spies.reviewPRDeep.mockResolvedValue({ summary: "s", findings: [], recommendation: "merge", confidence: 0.5 });
  spies.getPR.mockResolvedValue({
    number: 123,
    type: "pr",
    title: "t",
    body: "b",
    author: "a",
    additions: 1,
    deletions: 1,
    updatedAt: new Date().toISOString(),
  });
  spies.fetchDiff.mockResolvedValue("diff --git a b");
  spies.createEmbeddingProvider.mockResolvedValue({
    dimensions: 4,
    embed: vi.fn(),
    embedBatch: vi.fn(),
  });

  fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchSpy);

  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args) => {
    logs.push(args.join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args) => {
    logs.push(args.join(" "));
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  process.chdir(savedCwd);
  rmSync(dir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function run(...args: string[]) {
  const program = new Command();
  program.exitOverride();
  registerReviewCommand(program);
  return program.parseAsync(["node", "prism", "review", ...args]);
}

function expectNoProviderCalls() {
  expect(spies.reviewPR).not.toHaveBeenCalled();
  expect(spies.reviewPRDeep).not.toHaveBeenCalled();
  expect(spies.reviewIssueDeep).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
}

function seedQueue(file: string) {
  const queue = new DurableReviewQueue(file);
  for (let i = 1; i <= 3; i++) {
    queue.enqueueJob({
      repo: "o/r",
      itemType: "pr",
      itemNumber: i,
      title: `PR ${i}`,
      priorityBand: "P2_MODERATE",
      priorityScore: 10 - i,
      inputFingerprint: `fp-${i}`,
      promptSchemaVersion: "v1",
      payload: { isOpen: true },
    });
  }
  queue.close();
}

describe("harness sanity", () => {
  it("without --dry-run the legacy single review reaches reviewPR (positive control)", async () => {
    await run("123");
    expect(spies.reviewPR).toHaveBeenCalledTimes(1);
  });
});

describe("--dry-run makes no provider call on the legacy path", () => {
  it("review 123 --dry-run", async () => {
    await run("123", "--dry-run");
    expectNoProviderCalls();
    expect(spies.getPR).not.toHaveBeenCalled();
    expect(spies.createEmbeddingProvider).not.toHaveBeenCalled();
    expect(logs.join("\n")).toMatch(/dry-run/i);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("review 123 --deep --dry-run", async () => {
    await run("123", "--deep", "--dry-run");
    expectNoProviderCalls();
  });

  it("review 7 --type issue --dry-run", async () => {
    await run("7", "--type", "issue", "--dry-run");
    expectNoProviderCalls();
  });

  it("review --top 2 --dry-run", async () => {
    await run("--top", "2", "--dry-run");
    expectNoProviderCalls();
    expect(spies.createEmbeddingProvider).not.toHaveBeenCalled();
  });

  it("review 123 --dry-run --json prints a plan", async () => {
    await run("123", "--dry-run", "--json");
    expectNoProviderCalls();
    const plan = JSON.parse(logs.join("\n"));
    expect(plan).toMatchObject({ dryRun: true, number: 123, itemType: "pr", provider: "openai", model: "fake-model" });
  });
});

describe("--verify-accounts --dry-run lists accounts without probing", () => {
  it("sends no ping and shows fingerprints", async () => {
    process.env.REVIEW_ACCOUNT_1_KEY = "fake-account-key-1";
    // one account per provider endpoint: the second account is on a different provider
    process.env.REVIEW_ACCOUNT_2_PROVIDER = "openai";
    process.env.REVIEW_ACCOUNT_2_KEY = "fake-account-key-2";
    await run("--verify-accounts", "--dry-run", "--json");
    expect(fetchSpy).not.toHaveBeenCalled();
    const out = JSON.parse(logs.join("\n"));
    expect(out.dryRun).toBe(true);
    expect(out.accounts).toHaveLength(2);
    expect(out.accounts[0].keyFingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(out)).not.toContain("fake-account-key-1");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("without --dry-run it does probe (positive control)", async () => {
    process.env.REVIEW_ACCOUNT_1_KEY = "fake-account-key-1";
    await run("--verify-accounts", "--json");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("flags a path does not implement fail loudly", () => {
  it.each([
    ["--max-jobs", "1"],
    ["--tier", "light"],
    ["--max-tokens", "100"],
    ["--prs-only"],
    ["--issues-only"],
    ["--open-only"],
    ["--verify-models"],
    ["--account-stats"],
    ["--resume"],
  ])("legacy review 123 %s", async (...flag) => {
    await expect(run("123", ...flag)).rejects.toThrow(/--queue-db/);
    expectNoProviderCalls();
  });

  it("legacy --dry-run --max-jobs fails instead of printing a plan that ignores the cap", async () => {
    await expect(run("123", "--dry-run", "--max-jobs", "1")).rejects.toThrow(/--max-jobs/);
  });

  it.each([
    ["--max-jobs", "1"],
    ["--tier", "light"],
    ["--queue-db", "q.sqlite"],
    ["--model", "x"],
  ])("--verify-accounts with %s", async (...flag) => {
    process.env.REVIEW_ACCOUNT_1_KEY = "fake-account-key-1";
    await expect(run("--verify-accounts", ...flag)).rejects.toThrow(/--verify-accounts/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("--queue-db rejects a positional item number", async () => {
    await expect(run("123", "--queue-db", join(dir, "q.sqlite"))).rejects.toThrow(/--queue-db/);
    expectNoProviderCalls();
  });

  it.each([
    ["--top", "3"],
    ["--show", "3"],
    ["--deep"],
    ["--repo", "a/b"],
    ["--type", "issue"],
  ])("--queue-db rejects legacy-only %s", async (...flag) => {
    await expect(run("--queue-db", join(dir, "q.sqlite"), ...flag)).rejects.toThrow(/--queue-db/);
    expectNoProviderCalls();
  });

  it("--queue-db --dry-run --quarantine-smoke-test is rejected and the queue is untouched", async () => {
    const file = join(dir, "q.sqlite");
    seedQueue(file);
    const before = createHash("sha256").update(readFileSync(file)).digest("hex");
    await expect(run("--queue-db", file, "--dry-run", "--quarantine-smoke-test")).rejects.toThrow(/--dry-run/);
    expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(before);
  });

  it("--queue-db --dry-run rejects an unknown tier instead of falling back", async () => {
    const file = join(dir, "q.sqlite");
    seedQueue(file);
    await expect(run("--queue-db", file, "--dry-run", "--tier", "bogus")).rejects.toThrow(/--tier/);
  });
});

describe("--max-jobs / --max-tokens must be positive integers", () => {
  it.each(["0", "-1", "1.5", "abc", "3abc", ""])("--max-jobs %j is rejected before any call", async (bad) => {
    const file = join(dir, "q.sqlite");
    seedQueue(file);
    process.env.REVIEW_ACCOUNT_1_KEY = "fake-account-key-1";
    await expect(run("--queue-db", file, "--max-jobs", bad)).rejects.toThrow(/--max-jobs must be a positive integer/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["0", "12k"])("--max-tokens %j is rejected", async (bad) => {
    const file = join(dir, "q.sqlite");
    seedQueue(file);
    await expect(run("--queue-db", file, "--dry-run", "--max-tokens", bad)).rejects.toThrow(
      /--max-tokens must be a positive integer/,
    );
  });

  it("a valid --max-jobs caps the real queue run, preflight probes aside", async () => {
    const file = join(dir, "q.sqlite");
    seedQueue(file);
    process.env.REVIEW_ACCOUNT_1_KEY = "fake-account-key-1";
    process.env.REVIEW_ACCOUNT_1_BASE_URL = "http://fake-provider.invalid/v1";
    fetchSpy.mockImplementation(async () => new Response("upstream down", { status: 503 }));
    await run("--queue-db", file, "--max-jobs", "1", "--json");
    // 1 pre-flight probe fails the launch gate before any review call.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(2);

    fetchSpy.mockReset();
    let call = 0;
    fetchSpy.mockImplementation(async () => {
      call++;
      // call 1 = pre-flight probe; later calls are review requests that all fail.
      return call === 1 ? new Response("{}", { status: 200 }) : new Response("upstream down", { status: 503 });
    });
    process.exitCode = undefined;
    await run("--queue-db", file, "--max-jobs", "1", "--json");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
describe("queue --dry-run leaves the database alone", () => {
  it("does not create a missing queue database", async () => {
    const file = join(dir, "nested", "missing.sqlite");
    await expect(run("--queue-db", file, "--dry-run")).rejects.toThrow(/not found/);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dir, "nested"))).toBe(false);
  });

  it("reads an existing queue without changing the database file", async () => {
    const file = join(dir, "q.sqlite");
    seedQueue(file);
    const before = createHash("sha256").update(readFileSync(file)).digest("hex");
    await run("--queue-db", file, "--dry-run", "--json");
    const plan = JSON.parse(logs.join("\n"));
    expect(plan.totalQueued).toBe(3);
    expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(before);
    expect(readdirSync(dir).filter((f) => f.startsWith("q.sqlite") && !/-(wal|shm)$/.test(f))).toEqual(["q.sqlite"]);
    expectNoProviderCalls();
  });

  it("does not claim zero database mutations in the text output", async () => {
    const file = join(dir, "q.sqlite");
    seedQueue(file);
    await run("--queue-db", file, "--dry-run");
    const text = logs.join("\n");
    expect(text).not.toMatch(/Zero database mutations/);
    expect(text).toMatch(/read-only/i);
  });
});

describe("--open-only on a queue whose payloads never record isOpen", () => {
  it("warns that nothing matches instead of silently doing nothing", async () => {
    const file = join(dir, "q.sqlite");
    const queue = new DurableReviewQueue(file);
    queue.enqueueJob({
      repo: "o/r",
      itemType: "pr",
      itemNumber: 1,
      title: "PR 1",
      priorityBand: "P2_MODERATE",
      priorityScore: 1,
      inputFingerprint: "fp-1",
      promptSchemaVersion: "v1",
      payload: { tier: "complex", actionGroup: "INTERMEDIATE_REVIEW" },
    });
    queue.close();
    await run("--queue-db", file, "--dry-run", "--open-only");
    expect(logs.join("\n")).toMatch(/--open-only matches 0 of 1 queued job/);
    expectNoProviderCalls();
  });
});
