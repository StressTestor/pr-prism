import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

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

// The GitHub probe stays real, so the errors have the shape production produces.
vi.mock("../doctor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../doctor.js")>()),
  checkEmbeddingReachability: async () => ({ name: "embedding", status: "pass", detail: "ok" }),
}));

import { registerDoctorCommand } from "../cli/commands/doctor.js";

async function githubDetail(status: number, headers: Record<string, string> = {}): Promise<string> {
  return failedDetail(async () => new Response(JSON.stringify({ message: `HTTP ${status}` }), { status, headers }));
}

async function failedDetail(fetchMock: () => Promise<Response>): Promise<string> {
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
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
  vi.unstubAllGlobals();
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

  it("reports a used-up rate limit on 403, not missing scopes", async () => {
    const detail = await githubDetail(403, { "x-ratelimit-remaining": "0", "retry-after": "90" });
    expect(detail).toBe("GitHub rate limit reached. Try again in 90 s");
  });

  it("asks GitHub once when there is no internet", async () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" });
    const fetchMock = vi.fn().mockRejectedValue(Object.assign(new TypeError("fetch failed"), { cause }));
    expect(await failedDetail(fetchMock)).toContain("Could not reach api.github.com");
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
