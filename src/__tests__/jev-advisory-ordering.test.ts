/**
 * Jev is advisory only: without an explicit opt-in, the maintainer worklist
 * order, the backlog report order, and review-queue seeding must be identical
 * whether or not Jev decisions exist. Each opt-in path has a positive control
 * proving the seeded decisions are strong enough to change the outcome.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHousekeepingCommand } from "../cli/commands/housekeeping.js";
import { registerMaintainerCommand } from "../cli/commands/maintainer.js";
import { registerPipelineCommand } from "../cli/commands/pipeline.js";
import { JevDecisionStore } from "../decisions/decision-store.js";
import { MockDecisionProvider } from "../decisions/mock-provider.js";
import { evaluateJevFirstItem, type JevPriorityTier } from "../decisions/triage-v2.js";
import { generateBacklogJson } from "../maintainer/reports.js";
import type { MaintainerItem } from "../maintainer/types.js";
import { DurableReviewQueue } from "../review-queue.js";
import type { PRItem } from "../types.js";
import { createJevCliFixture, type JevCliFixture, runInFixture } from "./jev-cli-fixture.js";

const REPO = "fixture-owner/fixture-repo";
// Tiers invert number order so any urgency-driven sort is visible.
const TIERS: Record<number, JevPriorityTier> = { 1: "critical", 2: "high", 3: "medium", 4: "low" };

async function seedDecisions(decisionsDbPath: string): Promise<void> {
  const store = new JevDecisionStore(decisionsDbPath);
  try {
    for (const [num, tier] of Object.entries(TIERS)) {
      const item = {
        repo: REPO,
        number: Number(num),
        type: "pr",
        title: `Item ${num}`,
        body: `Body for item ${num}`,
        author: `author-${num}`,
        state: "open",
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      } as PRItem;
      const record = await evaluateJevFirstItem(item, new MockDecisionProvider());
      record.derived.priorityTier = tier;
      // Moderate complexity routes every item into INTERMEDIATE_REVIEW when Jev routing is used.
      record.derived.complexityTier = "moderate";
      store.upsertDecision(record);
    }
  } finally {
    store.close();
  }
}

function newFixture(): JevCliFixture {
  return createJevCliFixture({ repo: REPO, items: [1, 2, 3, 4].map((number) => ({ number, type: "pr" as const })) });
}

describe("maintainer worklist default order ignores Jev", () => {
  let withJev: JevCliFixture;
  let withoutJev: JevCliFixture;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let logged: string[];

  beforeEach(async () => {
    withJev = newFixture();
    withoutJev = newFixture();
    await seedDecisions(withJev.decisionsDbPath);
    logged = [];
    logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    withJev.cleanup();
    withoutJev.cleanup();
  });

  async function worklistOrder(f: JevCliFixture, extra: string[] = []): Promise<number[]> {
    logged.length = 0;
    const p = new Command();
    p.exitOverride();
    registerMaintainerCommand(p);
    await runInFixture(f, () =>
      p.parseAsync([
        "node",
        "prism",
        "maintainer",
        "worklist",
        "--format",
        "json",
        "--db",
        f.dbPath,
        "--decisions-db",
        f.decisionsDbPath,
        "--queue-db",
        f.queueDbPath,
        ...extra,
      ]),
    );
    return JSON.parse(logged.join("\n")).items.map((i: MaintainerItem) => i.number);
  }

  it("orders items identically with and without Jev decisions when no sort is requested", async () => {
    const a = await worklistOrder(withJev);
    const b = await worklistOrder(withoutJev);
    expect(a).toHaveLength(4);
    expect(a).toEqual(b);
  });

  it("still shows Jev urgency as an advisory field", async () => {
    logged.length = 0;
    await worklistOrder(withJev);
    const items = JSON.parse(logged.join("\n")).items as MaintainerItem[];
    expect(items.find((i) => i.number === 1)?.urgency).toBe("critical");
  });

  it("positive control: explicit --sort urgency orders by Jev tier", async () => {
    const byUrgency = await worklistOrder(withJev, ["--sort", "urgency"]);
    expect(byUrgency).toEqual([1, 2, 3, 4]);
    expect(byUrgency).not.toEqual(await worklistOrder(withJev));
  });
});

describe("backlog report order ignores Jev urgency", () => {
  function item(number: number, urgency: JevPriorityTier | null, qualityScore: number | null): MaintainerItem {
    return {
      repo: REPO,
      number,
      type: "pr",
      url: `https://github.com/${REPO}/pull/${number}`,
      title: `Item ${number}`,
      state: "open",
      author: "a",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      labels: [],
      category: null,
      categoryConfidence: null,
      urgency,
      technicalDomain: null,
      advisoryRoute: null,
      escalateToDeepReview: null,
      evidenceQuality: null,
      securityRisk: null,
      breakingChangeRisk: null,
      dataLossRisk: null,
      missingInformation: null,
      hasJevDecision: urgency !== null,
      jevDecisionAge: urgency !== null ? "fresh" : "none",
      clusterId: null,
      clusterSize: 0,
      isDuplicateCandidate: false,
      isConfirmedDuplicate: false,
      isSupersededCandidate: false,
      clusterMinSimilarity: null,
      clusterConfidence: null,
      hasDeepReview: false,
      deepReviewAge: "none",
      reviewRecommendation: null,
      reviewConfidence: null,
      qualityScore,
      suggestedAction: "monitor",
      readyForAction: false,
      sourceBackedFacts: [],
      modelRecommendations: [],
    } as MaintainerItem;
  }

  it("prioritizedPrs order is identical with and without Jev urgency", () => {
    const scores: Record<number, number> = { 1: 0.2, 2: 0.4, 3: 0.6, 4: 0.8 };
    const withUrgency = [1, 2, 3, 4].map((n) => item(n, TIERS[n], scores[n]));
    const withoutUrgency = [1, 2, 3, 4].map((n) => item(n, null, scores[n]));
    const a = generateBacklogJson(withUrgency, REPO, { generatedAt: "x" }).prioritizedPrs.map((i) => i.number);
    const b = generateBacklogJson(withoutUrgency, REPO, { generatedAt: "x" }).prioritizedPrs.map((i) => i.number);
    expect(a).toEqual(b);
  });
});

describe("review-queue seeding ignores Jev unless --jev-routing is passed", () => {
  let withJev: JevCliFixture;
  let withoutJev: JevCliFixture;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    withJev = newFixture();
    withoutJev = newFixture();
    await seedDecisions(withJev.decisionsDbPath);
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    withJev.cleanup();
    withoutJev.cleanup();
  });

  function seededJobs(f: JevCliFixture): Array<{ number: number; band: string; score: number }> {
    const queue = new DurableReviewQueue(f.queueDbPath);
    try {
      return queue
        .listJobs()
        .map((j) => ({ number: j.item_number, band: j.priority_band, score: j.priority_score }))
        .sort((x, y) => x.number - y.number);
    } finally {
      queue.close();
    }
  }

  function planOrder(file: string): Array<{ number: number; group: string; band: string }> {
    const plan = JSON.parse(readFileSync(file, "utf8"));
    return plan.entries.map((e: { number: number; actionGroup: string; priorityBand: string }) => ({
      number: e.number,
      group: e.actionGroup,
      band: e.priorityBand,
    }));
  }

  async function runHousekeeping(f: JevCliFixture, sub: "plan" | "run", extra: string[] = []): Promise<string> {
    const p = new Command();
    p.exitOverride();
    registerHousekeepingCommand(p);
    const out = join(f.dir, `${sub}-out`);
    const args = sub === "plan" ? ["--out", join(out, "triage-plan.json")] : ["--out-dir", out];
    await runInFixture(f, () =>
      p.parseAsync([
        "node",
        "prism",
        "housekeeping",
        sub,
        "--seed-queue",
        "--db",
        f.dbPath,
        "--decisions-db",
        f.decisionsDbPath,
        "--queue-db",
        f.queueDbPath,
        ...args,
        ...extra,
      ]),
    );
    return join(out, "triage-plan.json");
  }

  async function runPipelineStage7(f: JevCliFixture, extra: string[] = []): Promise<string> {
    const p = new Command();
    p.exitOverride();
    registerPipelineCommand(p);
    const out = join(f.dir, "pipeline-out");
    await runInFixture(f, () =>
      p.parseAsync([
        "node",
        "prism",
        "pipeline",
        "run",
        "--from",
        "7",
        "--to",
        "7",
        "--db",
        f.dbPath,
        "--decisions-db",
        f.decisionsDbPath,
        "--queue-db",
        f.queueDbPath,
        "--out-dir",
        out,
        ...extra,
      ]),
    );
    return join(out, "triage-plan.json");
  }

  for (const sub of ["plan", "run"] as const) {
    it(`housekeeping ${sub} --seed-queue seeds and plans identically with and without Jev decisions`, async () => {
      const planA = await runHousekeeping(withJev, sub);
      const planB = await runHousekeeping(withoutJev, sub);
      expect(seededJobs(withJev)).toEqual(seededJobs(withoutJev));
      expect(planOrder(planA)).toEqual(planOrder(planB));
    });

    it(`positive control: housekeeping ${sub} --seed-queue --jev-routing seeds from Jev routing`, async () => {
      await runHousekeeping(withJev, sub, ["--jev-routing"]);
      await runHousekeeping(withoutJev, sub, ["--jev-routing"]);
      expect(seededJobs(withJev).map((j) => j.number)).toEqual([1, 2, 3, 4]);
      expect(seededJobs(withJev)).not.toEqual(seededJobs(withoutJev));
    });
  }

  it("pipeline run stage 7 seeds and plans identically with and without Jev decisions", async () => {
    const planA = await runPipelineStage7(withJev);
    const planB = await runPipelineStage7(withoutJev);
    expect(seededJobs(withJev)).toEqual(seededJobs(withoutJev));
    expect(planOrder(planA)).toEqual(planOrder(planB));
  });

  function seededOpenFlags(f: JevCliFixture): Array<boolean | undefined> {
    const queue = new DurableReviewQueue(f.queueDbPath);
    try {
      return queue.listJobs().map((j) => JSON.parse(j.payload_json ?? "{}").isOpen);
    } finally {
      queue.close();
    }
  }

  // --open-only filters on payload.isOpen; a seeder that omits it makes the filter select nothing.
  for (const sub of ["plan", "run"] as const) {
    it(`housekeeping ${sub} --seed-queue records isOpen on every seeded job`, async () => {
      await runHousekeeping(withJev, sub, ["--jev-routing"]);
      const flags = seededOpenFlags(withJev);
      expect(flags.length).toBeGreaterThan(0);
      expect(flags.every((f) => f === true)).toBe(true);
    });
  }

  it("pipeline run stage 7 records isOpen on every seeded job", async () => {
    await runPipelineStage7(withJev, ["--jev-routing"]);
    const flags = seededOpenFlags(withJev);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.every((f) => f === true)).toBe(true);
  });

  it("positive control: pipeline run stage 7 with --jev-routing seeds from Jev routing", async () => {
    await runPipelineStage7(withJev, ["--jev-routing"]);
    expect(seededJobs(withJev).map((j) => j.number)).toEqual([1, 2, 3, 4]);
  });
});
