import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

const httpError = vi.hoisted(() => ({ status: 0 }));

vi.mock("../config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config.js")>();
  return {
    ...actual,
    loadConfig: () => ({ repo: "owner/repo" }),
    getRepos: () => ["owner/repo"],
    loadEnvConfig: () => ({
      GITHUB_TOKEN: "t",
      EMBEDDING_PROVIDER: "ollama",
      EMBEDDING_MODEL: "m",
      LLM_PROVIDER: "ollama",
      LLM_MODEL: "m",
    }),
  };
});

vi.mock("../doctor.js", () => ({
  checkEmbeddingReachability: async () => ({ name: "embedding", status: "pass", detail: "ok" }),
}));

// Real retry wrapper, so the thrown error has the shape production produces.
vi.mock("../github.js", async () => {
  const { withRetryBackoff } = await import("../github/retry.js");
  class GitHubClient {
    async fetchPRs() {
      return withRetryBackoff(async () => {
        const err: any = new Error(`HTTP ${httpError.status}`);
        err.status = httpError.status;
        throw err;
      });
    }
    getRateLimit() {
      return { remaining: 1, limit: 1 };
    }
  }
  return { GitHubClient };
});

import { registerDoctorCommand } from "../cli/commands/doctor.js";

async function githubDetail(status: number): Promise<string> {
  httpError.status = status;
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const program = new Command();
  registerDoctorCommand(program);
  await program.parseAsync(["node", "prism", "doctor", "--json"]);
  const out = logSpy.mock.calls.map((c) => String(c[0])).find((l) => l.includes('"command":"doctor"'));
  expect(out).toBeDefined();
  const check = JSON.parse(out as string).checks.find((c: any) => c.name === "github");
  expect(check.status).toBe("fail");
  return check.detail;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("doctor github token check", () => {
  it("reports an invalid or expired token on 401", async () => {
    expect(await githubDetail(401)).toContain("Token invalid or expired");
  });

  it("reports missing scopes on 403", async () => {
    expect(await githubDetail(403)).toContain("Token lacks required scopes");
  });

  it("reports an inaccessible repository on 404", async () => {
    expect(await githubDetail(404)).toContain("owner/repo not found or not accessible");
  });
});
