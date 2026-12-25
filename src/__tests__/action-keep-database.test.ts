import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
}

const action = parse(readFileSync(new URL("../../action/action.yml", import.meta.url), "utf-8"));
const steps: Step[] = action.runs.steps;
const at = (name: string) => {
  const index = steps.findIndex((step) => step.name === name);
  expect(index, name).toBeGreaterThanOrEqual(0);
  return index;
};

describe("keep-database in the github action", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-action-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the step the way the runner does, with a `prism` that only knows its version. */
  function prefix(version: string, provider: string, model: string): string {
    writeFileSync(join(dir, "prism"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    const output = join(dir, "output");
    writeFileSync(output, "");
    execFileSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", steps[at("Name the kept database")].run ?? ""],
      {
        env: {
          PATH: `${dir}${delimiter}${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          EMBEDDING_PROVIDER: provider,
          EMBEDDING_MODEL: model,
        },
      },
    );
    return readFileSync(output, "utf-8").trim();
  }

  it("is off by default, and then no cache step runs", () => {
    expect(action.inputs["keep-database"].default).toBe("false");
    const cacheSteps = steps.filter((step) => step.uses?.startsWith("actions/cache"));
    expect(cacheSteps).toHaveLength(2);
    for (const step of cacheSteps) expect(step.if).toMatch(/^inputs\.keep-database == 'true' && /);
  });

  it("restores before the scan and saves after the last command that writes, never from a pull request", () => {
    expect(at("Restore the kept database")).toBeLessThan(at("Scan repository"));
    expect(at("Save the kept database")).toBeGreaterThan(at("Find duplicates"));
    const condition = steps[at("Save the kept database")].if;
    expect(condition).toContain("github.event_name != 'pull_request'");
    expect(condition).toContain("github.event_name != 'pull_request_target'");
  });

  it("caches the database file alone, never the .env with the keys", () => {
    for (const name of ["Restore the kept database", "Save the kept database"]) {
      expect(steps[at(name)].with?.path).toBe("data/prism.db");
    }
  });

  it("names the cache after the version, the provider and the model", () => {
    const name = prefix("4.0.0", "jina", "jina-embeddings-v3");
    expect(name).toMatch(/^prefix=prism-triage-db-[0-9a-f]{16}-$/);
    expect(prefix("4.0.0", "jina", "jina-embeddings-v3")).toBe(name);
    expect(prefix("4.1.0", "jina", "jina-embeddings-v3")).not.toBe(name);
    expect(prefix("4.0.0", "openai", "jina-embeddings-v3")).not.toBe(name);
    expect(prefix("4.0.0", "jina", "a,b $(touch x)")).toMatch(/^prefix=prism-triage-db-[0-9a-f]{16}-$/);
  });
});
