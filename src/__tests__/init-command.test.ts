import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerInitCommand } from "../cli/commands/init.js";
import { captureProcessEnv, restoreProcessEnv } from "./cli-test-env.js";

const originalCwd = process.cwd();
const originalEnv = captureProcessEnv();
let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "prism-init-command-"));
  process.chdir(workdir);
  process.env.GITHUB_TOKEN = "t";
  process.env.EMBEDDING_PROVIDER = "openai";
  process.env.EMBEDDING_API_KEY = "k";
  process.env.EMBEDDING_MODEL = "m";
  process.env.EMBEDDING_DIMENSIONS = "2";
  delete process.env.EMBEDDING_BASE_URL;
  // init copies a provider key it finds in the environment into .env
  for (const name of ["JINA", "OPENAI", "VOYAGE", "ANTHROPIC", "KIMI"]) delete process.env[`${name}_API_KEY`];
});

afterEach(() => {
  process.chdir(originalCwd);
  restoreProcessEnv(originalEnv);
  rmSync(workdir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Runs `prism init` with GitHub answering as given; Ollama is off and the embedding provider is healthy. */
async function verifyLines(github: () => Promise<Response>) {
  const askGitHub = vi.fn(github);
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.startsWith("https://api.github.com/")) return askGitHub();
    if (url.startsWith("https://api.openai.com/")) return Response.json({ data: [{ index: 0, embedding: [1, 2] }] });
    throw new TypeError("fetch failed");
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const program = new Command();
  registerInitCommand(program);
  await program.parseAsync(["node", "prism", "init", "-y", "--repo", "acme/huge"]);
  const lines = log.mock.calls.flatMap((call) => String(call[0]).split("\n"));
  const line = (name: string) => lines.find((l) => l.includes(` ${name}`) && /[✓✗⚠]/.test(l)) ?? "absent";
  return { github: line("github"), embedding: line("embedding"), requests: askGitHub.mock.calls.length };
}

const answer = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json({ message }, { status, headers });

describe("init setup verification", () => {
  it("passes both checks on a healthy setup", async () => {
    const seen = await verifyLines(async () => Response.json([]));
    expect(seen.github).toMatch(/✓ .*github$/);
    expect(seen.embedding).toMatch(/✓ .*embedding$/);
    expect(seen.requests).toBe(1);
  });

  it("keeps the message for a token without the scopes", async () => {
    const seen = await verifyLines(async () => answer(403, "Resource not accessible by personal access token"));
    expect(seen.github).toContain("GitHub: Token lacks required scopes");
  });

  it("asks GitHub once when there is no internet, and still checks the embeddings", async () => {
    const seen = await verifyLines(async () => {
      const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" });
      throw Object.assign(new TypeError("fetch failed"), { cause });
    });
    expect(seen.github).toContain("Could not reach api.github.com");
    expect(seen.requests).toBe(1);
    expect(seen.embedding).toMatch(/✓ .*embedding$/);
  });

  it("reports a rate limit at once and says when to try again", async () => {
    const seen = await verifyLines(async () => answer(429, "slow down", { "retry-after": "60" }));
    expect(seen.github).toContain("GitHub rate limit reached. Try again in 60 s");
    expect(seen.requests).toBe(1);
  });
});
