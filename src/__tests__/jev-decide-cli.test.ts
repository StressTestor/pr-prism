/**
 * In-process tests for `prism decide`: activation gate, truncation honesty,
 * and repository resolution. The real Jev provider class is replaced with a
 * recording fake so no test can reach the TypeSafe API.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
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
import { registerPipelineCommand } from "../cli/commands/pipeline.js";
import { JevDecisionStore } from "../decisions/decision-store.js";
import { loadOdysseusEvaluationInventory } from "../decisions/evaluation-study.js";
import { prepareJevFirstState } from "../decisions/triage-v2.js";
import { STORED_BODY_SNIPPET_MAX_CHARS } from "../store.js";
import type { PRItem } from "../types.js";
import { createJevCliFixture, type JevCliFixture, runInFixture } from "./jev-cli-fixture.js";

/** `decide evaluate --mock` stores rows under this model so they never share a key with paid rows. */
const MOCK_MODEL = "mock-jev-1.14.0";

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
      expect(store.getAllDecisions("fixture-owner/fixture-repo", MOCK_MODEL)).toHaveLength(1);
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
      const [decision] = store.getAllDecisions("fixture-owner/fixture-repo", MOCK_MODEL);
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
      const [decision] = store.getAllDecisions("fixture-owner/fixture-repo", MOCK_MODEL);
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
      const [decision] = store.getAllDecisions("fixture-owner/fixture-repo", MOCK_MODEL);
      expect(decision.item.isInputTruncated).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("decide show/status resolve the repository instead of assuming one", () => {
  let fixture: JevCliFixture;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let logged: string[];

  beforeEach(() => {
    logged = [];
    logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    fixture?.cleanup();
  });

  // Seeds through the (faked) Jev provider so the row is stored under the default model.
  async function seedMockDecision(f: JevCliFixture, number: number): Promise<void> {
    await runInFixture(
      f,
      () =>
        program().parseAsync([
          "node",
          "prism",
          "decide",
          "evaluate",
          String(number),
          "--db",
          f.dbPath,
          "--decisions-db",
          f.decisionsDbPath,
        ]),
      { TYPESAFE_API_KEY: "dummy-key", DECISION_ENABLED: "true" },
    );
    logged.length = 0;
  }

  it("status reads decisions for the repo configured in prism.config.yaml", async () => {
    fixture = createJevCliFixture({ items: [{ number: 21 }] });
    await seedMockDecision(fixture, 21);

    await runInFixture(fixture, () =>
      program().parseAsync(["node", "prism", "decide", "status", "--json", "--decisions-db", fixture.decisionsDbPath]),
    );

    const metrics = JSON.parse(logged.join("\n"));
    expect(metrics.repo).toBe("fixture-owner/fixture-repo");
    expect(metrics.totalDecisions).toBe(1);
  });

  it("show finds a decision for the configured repo without --repo", async () => {
    fixture = createJevCliFixture({ items: [{ number: 22 }] });
    await seedMockDecision(fixture, 22);

    await runInFixture(fixture, () =>
      program().parseAsync([
        "node",
        "prism",
        "decide",
        "show",
        "22",
        "--json",
        "--decisions-db",
        fixture.decisionsDbPath,
      ]),
    );

    const decision = JSON.parse(logged.join("\n"));
    expect(decision.item.repo).toBe("fixture-owner/fixture-repo");
    expect(decision.item.number).toBe(22);
  });

  it("status fails loud asking for --repo when no config and no --repo is given", async () => {
    fixture = createJevCliFixture({ items: [{ number: 23 }] });
    await seedMockDecision(fixture, 23);
    rmSync(join(fixture.dir, "prism.config.yaml"));

    await expect(
      runInFixture(fixture, () =>
        program().parseAsync([
          "node",
          "prism",
          "decide",
          "status",
          "--json",
          "--decisions-db",
          fixture.decisionsDbPath,
        ]),
      ),
    ).rejects.toThrow(/--repo/);
    expect(logged.join("\n")).not.toContain("odysseus");
  });

  it("an explicit --repo still wins over the configured repo", async () => {
    fixture = createJevCliFixture({ items: [{ number: 24 }] });
    await seedMockDecision(fixture, 24);

    await runInFixture(fixture, () =>
      program().parseAsync([
        "node",
        "prism",
        "decide",
        "status",
        "--json",
        "--repo",
        "someone-else/other",
        "--decisions-db",
        fixture.decisionsDbPath,
      ]),
    );

    const metrics = JSON.parse(logged.join("\n"));
    expect(metrics.repo).toBe("someone-else/other");
    expect(metrics.totalDecisions).toBe(0);
  });
});

describe("evaluation-study inventory has no built-in repository", () => {
  it("rejects a call without a repo before opening any database", () => {
    expect(() =>
      loadOdysseusEvaluationInventory({
        canonicalDbPath: "/nonexistent/canonical.db",
        sidecarDbPath: "/nonexistent/sidecar.db",
        qwenRouterDbPath: "/nonexistent/router.db",
      } as Parameters<typeof loadOdysseusEvaluationInventory>[0]),
    ).toThrow(/repo is required/);
  });
});

describe("pipeline status counts decisions for the configured repo", () => {
  let fixture: JevCliFixture;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let logged: string[];

  beforeEach(() => {
    logged = [];
    logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    fixture?.cleanup();
  });

  it("reports the decision stored under prism.config.yaml's repo without --repo", async () => {
    fixture = createJevCliFixture({ items: [{ number: 31 }] });
    await runInFixture(
      fixture,
      () =>
        program().parseAsync([
          "node",
          "prism",
          "decide",
          "evaluate",
          "31",
          "--db",
          fixture.dbPath,
          "--decisions-db",
          fixture.decisionsDbPath,
        ]),
      { TYPESAFE_API_KEY: "dummy-key", DECISION_ENABLED: "true" },
    );
    logged.length = 0;

    const p = new Command();
    p.exitOverride();
    registerPipelineCommand(p);
    await runInFixture(fixture, () =>
      p.parseAsync([
        "node",
        "prism",
        "pipeline",
        "status",
        "--json",
        "--db",
        fixture.dbPath,
        "--decisions-db",
        fixture.decisionsDbPath,
        "--queue-db",
        fixture.queueDbPath,
      ]),
    );

    const status = JSON.parse(logged.join("\n"));
    expect(status.databases.decisionsDb.decisions).toBe(1);
  });
});

describe("prism decide evaluate --mock: offline rows stay distinct from paid rows", () => {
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

  function evaluate(extra: string[], env?: Record<string, string>) {
    return runInFixture(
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
          ...extra,
        ]),
      env,
    );
  }

  it("stores a mock decision under a mock model name", async () => {
    fixture = createJevCliFixture({ items: [{ number: 1 }] });
    await evaluate(["--mock"]);

    const store = new JevDecisionStore(fixture.decisionsDbPath);
    const [decision] = store.getAllDecisions("fixture-owner/fixture-repo", MOCK_MODEL);
    store.close();
    expect(decision.provenance.provider).toBe("mock");
    expect(decision.provenance.model).toBe(MOCK_MODEL);
  });

  it("status counts mock rows only when asked with --mock", async () => {
    fixture = createJevCliFixture({ items: [{ number: 1 }] });
    await evaluate(["--mock"]);
    const logged: string[] = [];
    logSpy.mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    const status = async (extra: string[]) => {
      logged.length = 0;
      await runInFixture(fixture, () =>
        program().parseAsync([
          "node",
          "prism",
          "decide",
          "status",
          "--json",
          "--decisions-db",
          fixture.decisionsDbPath,
          ...extra,
        ]),
      );
      return JSON.parse(logged.join("\n")).totalDecisions;
    };
    expect(await status([])).toBe(0);
    expect(await status(["--mock"])).toBe(1);
  });

  it("a mock run does not overwrite a paid decision for the same item", async () => {
    fixture = createJevCliFixture({
      configYaml: "repo: fixture-owner/fixture-repo\ndecisions:\n  enabled: true\n",
      items: [{ number: 1 }],
    });
    await evaluate([], { TYPESAFE_API_KEY: "dummy-key" });
    expect(jevCalls).toHaveLength(1);
    await evaluate(["--mock"]);

    const store = new JevDecisionStore(fixture.decisionsDbPath);
    const decisions = [
      ...store.getAllDecisions("fixture-owner/fixture-repo"),
      ...store.getAllDecisions("fixture-owner/fixture-repo", MOCK_MODEL),
    ];
    store.close();
    expect(decisions.map((d) => d.provenance.model).sort()).toEqual(["jev-1.14.0", "mock-jev-1.14.0"]);
  });
});

describe("prism decide evaluate --max-items", () => {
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

  it.each(["-1", "0", "abc", "1.5"])("rejects %s before any Jev call", async (value) => {
    fixture = createJevCliFixture({
      configYaml: "repo: fixture-owner/fixture-repo\ndecisions:\n  enabled: true\n",
      items: [{ number: 1 }, { number: 2 }, { number: 3 }],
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
            "--all",
            "--max-items",
            value,
            "--db",
            fixture.dbPath,
            "--decisions-db",
            fixture.decisionsDbPath,
          ]),
        { TYPESAFE_API_KEY: "dummy-key" },
      ),
    ).rejects.toThrow(/--max-items must be a positive integer/);
    expect(jevCalls).toHaveLength(0);
  });

  it("positive control: --max-items 2 evaluates exactly two items", async () => {
    fixture = createJevCliFixture({
      configYaml: "repo: fixture-owner/fixture-repo\ndecisions:\n  enabled: true\n",
      items: [{ number: 1 }, { number: 2 }, { number: 3 }],
    });
    await runInFixture(
      fixture,
      () =>
        program().parseAsync([
          "node",
          "prism",
          "decide",
          "evaluate",
          "--all",
          "--max-items",
          "2",
          "--db",
          fixture.dbPath,
          "--decisions-db",
          fixture.decisionsDbPath,
        ]),
      { TYPESAFE_API_KEY: "dummy-key" },
    );
    expect(jevCalls).toHaveLength(2);
  });
});
