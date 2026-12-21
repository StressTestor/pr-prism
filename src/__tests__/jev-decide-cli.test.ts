/**
 * In-process tests for `prism decide`: activation gate, truncation honesty,
 * and repository resolution. The real Jev provider class is replaced with a
 * recording fake so no test can reach the TypeSafe API.
 */
import { existsSync } from "node:fs";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const jevCalls: Array<{ state: unknown; questions: string[] }> = [];

vi.mock("../decisions/jev-provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../decisions/jev-provider.js")>();
  const { MockDecisionProvider } = await import("../decisions/mock-provider.js");
  class RecordingJevProvider extends MockDecisionProvider {
    constructor() {
      super({ model: actual.DEFAULT_JEV_MODEL });
    }
    override async evaluate(request: any, options?: any): Promise<any> {
      jevCalls.push({ state: request.state, questions: Object.keys(request.questions) });
      return super.evaluate(request, options);
    }
  }
  return { ...actual, JevDecisionProvider: RecordingJevProvider };
});

import { registerDecideCommand } from "../cli/commands/decide.js";
import { JevDecisionStore } from "../decisions/decision-store.js";
import { prepareJevFirstState } from "../decisions/triage-v2.js";
import { STORED_BODY_SNIPPET_MAX_CHARS } from "../store.js";
import type { PRItem } from "../types.js";
import { createJevCliFixture, type JevCliFixture, runInFixture } from "./jev-cli-fixture.js";

function program(): Command {
  const p = new Command();
  p.exitOverride();
  registerDecideCommand(p);
  return p;
}

describe("prism decide evaluate: activation gate", () => {
  let fixture: JevCliFixture;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    jevCalls.length = 0;
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    fixture?.cleanup();
  });

  it("refuses to call Jev when decisions are disabled by default, and says how to enable it", async () => {
    fixture = createJevCliFixture({ items: [{ number: 1 }] });

    await expect(
      runInFixture(
        fixture,
        () =>
          program().parseAsync([
            "node",
            "prism",
            "decide",
            "evaluate",
            "1",
            "--db",
            fixture.dbPath,
            "--decisions-db",
            fixture.decisionsDbPath,
          ]),
        { TYPESAFE_API_KEY: "dummy-key" },
      ),
    ).rejects.toThrow(/Jev decisions are disabled.*decisions\.enabled: true.*DECISION_ENABLED=true/s);

    expect(jevCalls).toHaveLength(0);
    expect(existsSync(fixture.decisionsDbPath)).toBe(false);
  });

  it("refuses when decisions.enabled is explicitly false in prism.config.yaml", async () => {
    fixture = createJevCliFixture({
      configYaml: "repo: fixture-owner/fixture-repo\ndecisions:\n  enabled: false\n",
      items: [{ number: 1 }],
    });

    await expect(
      runInFixture(
        fixture,
        () =>
          program().parseAsync([
            "node",
            "prism",
            "decide",
            "evaluate",
            "1",
            "--db",
            fixture.dbPath,
            "--decisions-db",
            fixture.decisionsDbPath,
          ]),
        { TYPESAFE_API_KEY: "dummy-key" },
      ),
    ).rejects.toThrow(/Jev decisions are disabled/);
    expect(jevCalls).toHaveLength(0);
  });

  it("positive control: calls Jev exactly once per item when decisions.enabled is true in config", async () => {
    fixture = createJevCliFixture({
      configYaml: "repo: fixture-owner/fixture-repo\ndecisions:\n  enabled: true\n",
      items: [{ number: 1 }],
    });

    await runInFixture(
      fixture,
      () =>
        program().parseAsync([
          "node",
          "prism",
          "decide",
          "evaluate",
          "1",
          "--db",
          fixture.dbPath,
          "--decisions-db",
          fixture.decisionsDbPath,
        ]),
      { TYPESAFE_API_KEY: "dummy-key" },
    );

    expect(jevCalls).toHaveLength(1);
  });

  it("positive control: DECISION_ENABLED=true in the environment also enables Jev", async () => {
    fixture = createJevCliFixture({ items: [{ number: 1 }] });

    await runInFixture(
      fixture,
      () =>
        program().parseAsync([
          "node",
          "prism",
          "decide",
          "evaluate",
          "1",
          "--db",
          fixture.dbPath,
          "--decisions-db",
          fixture.decisionsDbPath,
        ]),
      { TYPESAFE_API_KEY: "dummy-key", DECISION_ENABLED: "true" },
    );

    expect(jevCalls).toHaveLength(1);
  });

  it("dry-run stays available while disabled and makes no Jev calls", async () => {
    fixture = createJevCliFixture({ items: [{ number: 1 }] });

    await runInFixture(fixture, () =>
      program().parseAsync([
        "node",
        "prism",
        "decide",
        "evaluate",
        "--all",
        "--dry-run",
        "--db",
        fixture.dbPath,
        "--decisions-db",
        fixture.decisionsDbPath,
      ]),
    );

    expect(jevCalls).toHaveLength(0);
  });

  it("--mock runs offline while disabled and never touches the Jev provider", async () => {
    fixture = createJevCliFixture({ items: [{ number: 1 }] });

    await runInFixture(fixture, () =>
      program().parseAsync([
        "node",
        "prism",
        "decide",
        "evaluate",
        "1",
        "--mock",
        "--db",
        fixture.dbPath,
        "--decisions-db",
        fixture.decisionsDbPath,
      ]),
    );

    expect(jevCalls).toHaveLength(0);
    const store = new JevDecisionStore(fixture.decisionsDbPath);
    try {
      expect(store.getAllDecisions("fixture-owner/fixture-repo")).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

describe("Jev input truncation is reported truthfully", () => {
  let fixture: JevCliFixture;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    jevCalls.length = 0;
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    fixture?.cleanup();
  });

  it("prepareJevFirstState flags a body cut upstream to a snippet shorter than its full length", () => {
    const snippet = "x".repeat(500);
    const prepared = prepareJevFirstState(
      {
        number: 7,
        type: "issue",
        title: "t",
        body: snippet,
        repo: "o/r",
        author: "a",
        state: "open",
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      } as PRItem,
      { fullBodyLength: 3000 },
    );
    expect(prepared.fullBodyLength).toBe(3000);
    expect(prepared.effectiveBodyLength).toBe(500);
    expect(prepared.isInputTruncated).toBe(true);
    expect(prepared.state.is_description_truncated).toBe(true);
  });

  it("prepareJevFirstState does not flag a body sent in full", () => {
    const body = "y".repeat(800);
    const prepared = prepareJevFirstState(
      {
        number: 8,
        type: "pr",
        title: "t",
        body,
        repo: "o/r",
        author: "a",
        state: "open",
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      } as PRItem,
      { fullBodyLength: 800 },
    );
    expect(prepared.isInputTruncated).toBe(false);
  });

  it("decide evaluate stores isInputTruncated=true and the real length for a body longer than the stored snippet", async () => {
    fixture = createJevCliFixture({ items: [{ number: 11, body: "z".repeat(3000) }] });

    await runInFixture(fixture, () =>
      program().parseAsync([
        "node",
        "prism",
        "decide",
        "evaluate",
        "11",
        "--mock",
        "--db",
        fixture.dbPath,
        "--decisions-db",
        fixture.decisionsDbPath,
      ]),
    );

    const store = new JevDecisionStore(fixture.decisionsDbPath);
    try {
      const [decision] = store.getAllDecisions("fixture-owner/fixture-repo");
      expect(decision.item.fullBodyLength).toBe(3000);
      expect(decision.item.effectiveBodyLength).toBe(STORED_BODY_SNIPPET_MAX_CHARS);
      expect(decision.item.isInputTruncated).toBe(true);
    } finally {
      store.close();
    }
  });

  it("decide evaluate treats a legacy row at the snippet cap with no recorded length as truncated", async () => {
    fixture = createJevCliFixture({ items: [{ number: 12, body: "q".repeat(3000), bodyLength: null }] });

    await runInFixture(fixture, () =>
      program().parseAsync([
        "node",
        "prism",
        "decide",
        "evaluate",
        "12",
        "--mock",
        "--db",
        fixture.dbPath,
        "--decisions-db",
        fixture.decisionsDbPath,
      ]),
    );

    const store = new JevDecisionStore(fixture.decisionsDbPath);
    try {
      const [decision] = store.getAllDecisions("fixture-owner/fixture-repo");
      expect(decision.item.isInputTruncated).toBe(true);
    } finally {
      store.close();
    }
  });

  it("decide evaluate does not flag a short body that was stored whole", async () => {
    fixture = createJevCliFixture({ items: [{ number: 13, body: "short body" }] });

    await runInFixture(fixture, () =>
      program().parseAsync([
        "node",
        "prism",
        "decide",
        "evaluate",
        "13",
        "--mock",
        "--db",
        fixture.dbPath,
        "--decisions-db",
        fixture.decisionsDbPath,
      ]),
    );

    const store = new JevDecisionStore(fixture.decisionsDbPath);
    try {
      const [decision] = store.getAllDecisions("fixture-owner/fixture-repo");
      expect(decision.item.isInputTruncated).toBe(false);
    } finally {
      store.close();
    }
  });
});
