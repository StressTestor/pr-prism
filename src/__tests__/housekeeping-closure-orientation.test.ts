import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerHousekeepingCommand } from "../cli/commands/housekeeping.js";
import { orientClosurePair } from "../housekeeping/closure-verification.js";
import type { PRItem } from "../types.js";
import { createJevCliFixture, runInFixture } from "./jev-cli-fixture.js";

function item(number: number, type: "pr" | "issue", state: string, closesIssues?: number[]): PRItem {
  return {
    repo: "acme/widgets",
    number,
    type,
    state,
    title: `${type} ${number}`,
    body: "",
    author: "someone",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    labels: [],
    closesIssues,
  } as unknown as PRItem;
}

describe("closure pair orientation", () => {
  it("puts the issue a PR closes first and the PR second, whichever order discovery emitted", () => {
    const issue = item(41, "issue", "open");
    const pr = item(42, "pr", "merged", [41]);
    expect(orientClosurePair(pr, issue)?.map((i) => i.number)).toEqual([41, 42]);
    expect(orientClosurePair(issue, pr)?.map((i) => i.number)).toEqual([41, 42]);
  });

  it("leaves pairs without a closing reference in discovery order", () => {
    const a = item(10, "pr", "open");
    const b = item(11, "pr", "merged");
    expect(orientClosurePair(a, b)?.map((i) => i.number)).toEqual([10, 11]);
  });

  it("returns undefined when either side is missing", () => {
    expect(orientClosurePair(undefined, item(1, "issue", "open"))).toBeUndefined();
  });

  it("housekeeping closures verifies an open issue closed by a merged PR's closing reference", async () => {
    const f = createJevCliFixture({
      items: [
        { number: 41, type: "issue", state: "open" },
        { number: 42, type: "pr", state: "merged", closesIssues: [41] },
      ],
    });
    try {
      const out = join(f.dir, "closures.json");
      const program = new Command();
      program.exitOverride();
      registerHousekeepingCommand(program);
      await runInFixture(f, () =>
        program.parseAsync(["node", "prism", "housekeeping", "closures", "--db", f.dbPath, "--out", out]),
      );
      const data = JSON.parse(readFileSync(out, "utf8"));
      const pair = data.candidates.find(
        (c: any) => c.sourceItem.number === 41 && c.proposedCanonicalItem.number === 42,
      );
      expect(pair, JSON.stringify(data.candidates)).toBeDefined();
      expect(pair.closureVerified).toBe(true);
      expect(data.candidates.some((c: any) => c.sourceItem.number === 42)).toBe(false);
    } finally {
      f.cleanup();
    }
  });
});
