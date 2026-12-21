import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The context factory needs real env and an embedder; these tests only exercise store opening and repo resolution.
vi.mock("../pipeline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline.js")>();
  return {
    ...actual,
    createPipelineContext: async (repo?: string) => ({
      repoFull: repo ?? "ctx/repo",
      store: { getAllItems: () => [], close: () => {} },
    }),
  };
});

import { registerHousekeepingCommand } from "../cli/commands/housekeeping.js";
import { registerPipelineCommand } from "../cli/commands/pipeline.js";
import { JevDecisionStore } from "../decisions/decision-store.js";

let dir: string;
let prevCwd: string;
let prevEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "prism-cmd-errors-")));
  prevCwd = process.cwd();
  prevEnv = { ...process.env };
  delete process.env.PRISM_DATA_DIR;
  delete process.env.PRISM_DB_PATH;
  process.chdir(dir);
});

afterEach(() => {
  process.chdir(prevCwd);
  process.env = prevEnv;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function program(): Command {
  const p = new Command();
  p.exitOverride();
  registerPipelineCommand(p);
  registerHousekeepingCommand(p);
  return p;
}

function writeGarbage(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "this is not a sqlite database, just text padding ".repeat(200));
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  vi.spyOn(console, "warn").mockImplementation((...a) => void err.push(a.join(" ")));
  vi.spyOn(process.stderr, "write").mockImplementation((c: any) => {
    err.push(String(c));
    return true;
  });
  return { out, err };
}

describe("pipeline status repo resolution", () => {
  it("counts decisions for the configured repo instead of a hardcoded default", async () => {
    writeFileSync(join(dir, "prism.config.yaml"), "repo: acme/widgets\n");
    writeFileSync(join(dir, "prism.db"), "");
    const decisionsDb = join(dir, "decisions.db");
    new JevDecisionStore(decisionsDb).close();
    const count = vi
      .spyOn(JevDecisionStore.prototype, "getAllDecisions")
      .mockImplementation((r: string) => (r === "acme/widgets" ? ([{}] as any) : []));

    const { out } = capture();
    await program().parseAsync([
      "node",
      "prism",
      "pipeline",
      "status",
      "--db",
      join(dir, "prism.db"),
      "--decisions-db",
      decisionsDb,
      "--json",
    ]);
    expect(count).toHaveBeenCalledWith("acme/widgets");
    expect(out.join("\n")).not.toContain("odysseus");
  });

  it("fails loudly asking for --repo when no repository is configured", async () => {
    const decisionsDb = join(dir, "decisions.db");
    new JevDecisionStore(decisionsDb).close();
    capture();
    await expect(
      program().parseAsync(["node", "prism", "pipeline", "status", "--decisions-db", decisionsDb, "--json"]),
    ).rejects.toThrow(/--repo/);
  });
});

describe("unreadable stores are reported, not swallowed", () => {
  it("pipeline status warns on stderr when the decisions database cannot be read", async () => {
    writeFileSync(join(dir, "prism.config.yaml"), "repo: acme/widgets\n");
    const decisionsDb = join(dir, "decisions.db");
    writeGarbage(decisionsDb);
    const { err, out } = capture();
    await program().parseAsync(["node", "prism", "pipeline", "status", "--decisions-db", decisionsDb, "--json"]);
    expect(err.join("\n")).toContain(decisionsDb);
    expect(() => JSON.parse(out.join("\n"))).not.toThrow();
  });

  it("housekeeping closures fails when the decisions database cannot be opened", async () => {
    writeFileSync(join(dir, "prism.config.yaml"), "repo: acme/widgets\n");
    writeFileSync(join(dir, "prism.db"), "");
    const decisionsDb = join(dir, "decisions.db");
    writeGarbage(decisionsDb);
    capture();
    await expect(
      program().parseAsync([
        "node",
        "prism",
        "housekeeping",
        "closures",
        "--db",
        join(dir, "prism.db"),
        "--decisions-db",
        decisionsDb,
      ]),
    ).rejects.toThrow(/decisions database/);
  });

  it("pipeline run fails when the decisions database cannot be opened", async () => {
    writeFileSync(join(dir, "prism.config.yaml"), "repo: acme/widgets\n");
    writeFileSync(join(dir, "prism.db"), "");
    const decisionsDb = join(dir, "decisions.db");
    writeGarbage(decisionsDb);
    capture();
    await expect(
      program().parseAsync([
        "node",
        "prism",
        "pipeline",
        "run",
        "--db",
        join(dir, "prism.db"),
        "--decisions-db",
        decisionsDb,
        "--out-dir",
        join(dir, "out"),
      ]),
    ).rejects.toThrow(/decisions database/);
  });
});
