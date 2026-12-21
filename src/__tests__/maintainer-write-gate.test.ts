import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Octokit } from "@octokit/rest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ActionPlan,
  type MaintainerActionKind,
  type PreparedAction,
  prepareAction,
  verifyCheckpoint,
} from "../maintainer/actions.js";
import { readAuditLog } from "../maintainer/audit.js";
import { type LabelResult, OctokitMaintainerTransport } from "../maintainer/github-transport.js";
import { MockMaintainerTransport } from "../maintainer/mock-transport.js";
import { MaintainerActionPipeline } from "../maintainer/pipeline.js";
import { createWriteGate, type WriteMode } from "../write-gate.js";

const UPDATED_AT = "2026-10-27T10:00:00.000Z";
const REPO = "owner/repo";
const NUMBER = 77;
const WRITE_METHODS = ["postComment", "submitPrReview", "closeItem", "applyLabel"];

type PlanInput = Omit<ActionPlan, "checkpoints" | "previewText">;

function planFor(kind: MaintainerActionKind, overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    kind,
    target: {
      repo: REPO,
      number: NUMBER,
      type: "pr",
      currentState: "open",
      updatedAt: UPDATED_AT,
    },
    proposedBody: kind === "apply_label" || kind === "close_item" ? undefined : `body for ${kind}`,
    proposedLabels: kind === "apply_label" ? ["needs-info", "triage"] : undefined,
    draftSource: "test",
    requiresWrite: true,
    ...overrides,
  };
}

function verifyAll(prepared: PreparedAction): PreparedAction {
  let current = prepared;
  for (let step = 1; step <= 9; step++) {
    current = verifyCheckpoint(current, step);
  }
  return current;
}

function prepareVerified(kind: MaintainerActionKind, mode: WriteMode, overrides: Partial<PlanInput> = {}) {
  return verifyAll(prepareAction(planFor(kind, overrides), { mode }));
}

function liveTransport(): MockMaintainerTransport {
  return new MockMaintainerTransport({
    isDryRun: false,
    mockState: { number: NUMBER, state: "open", updatedAt: UPDATED_AT },
  });
}

function dryRunTransport(): MockMaintainerTransport {
  return new MockMaintainerTransport({
    isDryRun: true,
    mockState: { number: NUMBER, state: "open", updatedAt: UPDATED_AT },
  });
}

function writeCalls(transport: MockMaintainerTransport) {
  return transport.calls.filter((c) => WRITE_METHODS.includes(c.method));
}

/** Expected transport write calls for a fully verified apply of each action kind. */
const EXPECTED_WRITES: Record<MaintainerActionKind, Array<{ method: string; args: unknown[] }>> = {
  post_comment: [{ method: "postComment", args: [REPO, NUMBER, "body for post_comment"] }],
  request_changes: [
    {
      method: "submitPrReview",
      args: [REPO, NUMBER, { event: "REQUEST_CHANGES", body: "body for request_changes" }],
    },
  ],
  submit_pr_review_comment: [
    {
      method: "submitPrReview",
      args: [REPO, NUMBER, { event: "COMMENT", body: "body for submit_pr_review_comment" }],
    },
  ],
  close_item: [{ method: "closeItem", args: [REPO, NUMBER, "pr"] }],
  apply_label: [
    { method: "applyLabel", args: [REPO, NUMBER, "needs-info"] },
    { method: "applyLabel", args: [REPO, NUMBER, "triage"] },
  ],
};

const ALL_KINDS = Object.keys(EXPECTED_WRITES) as MaintainerActionKind[];

describe("maintainer write gate", () => {
  let tmpDir: string;
  let auditPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-write-gate-"));
    auditPath = path.join(tmpDir, "audit.jsonl");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("dry-run gate never reaches a live transport", () => {
    it.each(
      ALL_KINDS,
    )("%s: dry-run mode with all 9 checkpoints makes zero write calls on a live transport", async (kind) => {
      const transport = liveTransport();
      const pipeline = new MaintainerActionPipeline(transport, { auditPath });
      const prepared = prepareVerified(kind, "dry-run");
      expect(prepared.gate.mode).toBe("dry-run");

      const result = await pipeline.execute(prepared);

      expect(writeCalls(transport)).toEqual([]);
      expect(result.success).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(result.auditRecord.result).toBe("dry_run");

      const log = readAuditLog(auditPath);
      expect(log).toHaveLength(1);
      expect(log[0].result).toBe("dry_run");
      expect(log[0].dryRun).toBe(true);
      expect(log[0].actionKind).toBe(kind);
    });

    it.each(
      ALL_KINDS,
    )("%s: requiresWrite=false in apply mode makes zero write calls on a live transport", async (kind) => {
      const transport = liveTransport();
      const pipeline = new MaintainerActionPipeline(transport, { auditPath });
      const prepared = prepareVerified(kind, "apply", { requiresWrite: false });
      expect(prepared.gate.mode).toBe("dry-run");

      const result = await pipeline.execute(prepared);

      expect(writeCalls(transport)).toEqual([]);
      expect(result.dryRun).toBe(true);
      expect(readAuditLog(auditPath).map((r) => r.result)).toEqual(["dry_run"]);
    });

    it.each(ALL_KINDS)("%s: incomplete checkpoints are blocked before any transport call", async (kind) => {
      const transport = liveTransport();
      const pipeline = new MaintainerActionPipeline(transport, { auditPath });
      let prepared = prepareAction(planFor(kind), { mode: "apply" });
      for (let step = 1; step <= 8; step++) {
        prepared = verifyCheckpoint(prepared, step);
      }

      const result = await pipeline.execute(prepared);

      expect(transport.calls).toEqual([]);
      expect(result.success).toBe(false);
      expect(result.auditRecord.result).toBe("blocked");
      expect(readAuditLog(auditPath).map((r) => r.result)).toEqual(["blocked"]);
    });

    it("dry-run mode makes zero GitHub mutations through an apply-gated Octokit transport", async () => {
      const mutation = () => vi.fn(async () => ({ data: { id: 1, html_url: "https://example.invalid" } }));
      const fakeOctokit = {
        issues: {
          createComment: mutation(),
          update: mutation(),
          addLabels: mutation(),
          get: vi.fn(async () => ({ data: { number: NUMBER, state: "open", updated_at: UPDATED_AT } })),
        },
        pulls: {
          createReview: mutation(),
          update: mutation(),
          get: vi.fn(async () => ({ data: { number: NUMBER, state: "open", merged: false, updated_at: UPDATED_AT } })),
        },
      };
      const transport = new OctokitMaintainerTransport({
        octokit: fakeOctokit as unknown as Octokit,
        gate: createWriteGate("apply"),
      });
      expect(transport.isDryRun).toBe(false);
      const pipeline = new MaintainerActionPipeline(transport, { auditPath });

      for (const kind of ALL_KINDS) {
        const result = await pipeline.execute(prepareVerified(kind, "dry-run"));
        expect(result.dryRun).toBe(true);
      }

      expect(fakeOctokit.issues.createComment).not.toHaveBeenCalled();
      expect(fakeOctokit.issues.update).not.toHaveBeenCalled();
      expect(fakeOctokit.issues.addLabels).not.toHaveBeenCalled();
      expect(fakeOctokit.pulls.createReview).not.toHaveBeenCalled();
      expect(fakeOctokit.pulls.update).not.toHaveBeenCalled();
    });
  });

  describe("dry-run transport preview", () => {
    it.each(
      ALL_KINDS,
    )("%s: dry-run mode dispatches to a dry-run transport for preview and audits dry_run", async (kind) => {
      const transport = dryRunTransport();
      const pipeline = new MaintainerActionPipeline(transport, { auditPath });

      const result = await pipeline.execute(prepareVerified(kind, "dry-run"));

      expect(writeCalls(transport).map((c) => ({ method: c.method, args: c.args }))).toEqual(EXPECTED_WRITES[kind]);
      expect(result.dryRun).toBe(true);
      expect(readAuditLog(auditPath).map((r) => [r.result, r.dryRun])).toEqual([["dry_run", true]]);
    });
  });

  describe("fully verified apply", () => {
    it.each(ALL_KINDS)("%s: makes exactly the expected transport write calls and audits success", async (kind) => {
      const transport = liveTransport();
      const pipeline = new MaintainerActionPipeline(transport, { auditPath });
      const prepared = prepareVerified(kind, "apply");
      expect(prepared.gate.mode).toBe("apply");

      const result = await pipeline.execute(prepared);

      expect(writeCalls(transport).map((c) => ({ method: c.method, args: c.args }))).toEqual(EXPECTED_WRITES[kind]);
      expect(result.success).toBe(true);
      expect(result.dryRun).toBe(false);
      expect(result.readbackState).toBeDefined();

      const log = readAuditLog(auditPath);
      expect(log).toHaveLength(1);
      expect(log[0].result).toBe("success");
      expect(log[0].dryRun).toBe(false);
      expect(log[0].actionKind).toBe(kind);
      expect(log[0].checkpointsVerified).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });
  });

  describe("audit record is guaranteed before a live write", () => {
    it("refuses a live write when no audit path is configured", async () => {
      const transport = liveTransport();
      const pipeline = new MaintainerActionPipeline(transport);

      const result = await pipeline.execute(prepareVerified("close_item", "apply"));

      expect(writeCalls(transport)).toEqual([]);
      expect(result.success).toBe(false);
      expect(result.auditRecord.result).toBe("blocked");
      expect(result.error).toMatch(/audit/i);
    });

    it("refuses a live write when the audit path cannot be written", async () => {
      const transport = liveTransport();
      // A directory at the audit path makes appending fail.
      const unwritable = path.join(tmpDir, "audit-dir");
      fs.mkdirSync(unwritable);
      const pipeline = new MaintainerActionPipeline(transport, { auditPath: unwritable });

      const outcome = await pipeline.execute(prepareVerified("close_item", "apply")).catch((err: unknown) => err);

      expect(writeCalls(transport)).toEqual([]);
      expect(outcome).not.toBeInstanceOf(Error);
      const result = outcome as Awaited<ReturnType<MaintainerActionPipeline["execute"]>>;
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/audit/i);
    });
  });

  describe("apply_label partial failure", () => {
    class FailingLabelTransport extends MockMaintainerTransport {
      override async applyLabel(repo: string, number: number, label: string): Promise<LabelResult> {
        if (label === "triage") {
          throw new Error("label API failed");
        }
        return super.applyLabel(repo, number, label);
      }
    }

    it("records labels applied before the failure in the audit record", async () => {
      const transport = new FailingLabelTransport({
        isDryRun: false,
        mockState: { number: NUMBER, state: "open", updatedAt: UPDATED_AT },
      });
      const pipeline = new MaintainerActionPipeline(transport, { auditPath });

      const result = await pipeline.execute(prepareVerified("apply_label", "apply"));

      expect(writeCalls(transport).map((c) => c.args[2])).toEqual(["needs-info"]);
      expect(result.success).toBe(false);
      const log = readAuditLog(auditPath);
      expect(log).toHaveLength(1);
      expect(log[0].result).toBe("error");
      expect(log[0].resultDetail).toContain("label API failed");
      expect(log[0].resultDetail).toContain("needs-info");
    });
  });

  describe("missing requested mode resolves to dry-run", () => {
    it("a JSON round trip of a dry-run action does not unlock apply when checkpoints are verified", () => {
      const prepared = prepareAction(planFor("post_comment"), { mode: "dry-run" });
      const roundTripped = JSON.parse(JSON.stringify(prepared)) as PreparedAction;

      const verified = verifyAll(roundTripped);

      expect(verified.gate.mode).toBe("dry-run");
    });

    it("a JSON round-tripped dry-run action makes zero writes on a live transport", async () => {
      const transport = liveTransport();
      const pipeline = new MaintainerActionPipeline(transport, { auditPath });
      const prepared = prepareAction(planFor("close_item"), { mode: "dry-run" });

      const verified = verifyAll(JSON.parse(JSON.stringify(prepared)) as PreparedAction);
      const result = await pipeline.execute(verified);

      expect(writeCalls(transport)).toEqual([]);
      expect(result.dryRun).toBe(true);
    });

    it("execute does not trust a serialized apply gate that lost its requested mode", async () => {
      const transport = liveTransport();
      const pipeline = new MaintainerActionPipeline(transport, { auditPath });
      const verified = prepareVerified("close_item", "apply");
      expect(verified.gate.mode).toBe("apply");

      const roundTripped = JSON.parse(JSON.stringify(verified)) as PreparedAction;
      expect(roundTripped.gate.mode).toBe("apply");
      const result = await pipeline.execute(roundTripped);

      expect(writeCalls(transport)).toEqual([]);
      expect(result.dryRun).toBe(true);
      expect(readAuditLog(auditPath).map((r) => r.result)).toEqual(["dry_run"]);
    });
  });
});

describe("OctokitMaintainerTransport apply path", () => {
  function fakeOctokit() {
    const mutation = () => vi.fn(async () => ({ data: { id: 9, html_url: "https://example.invalid/x" } }));
    return {
      issues: {
        createComment: mutation(),
        update: mutation(),
        addLabels: mutation(),
        get: vi.fn(),
      },
      pulls: {
        createReview: mutation(),
        update: mutation(),
        get: vi.fn(),
      },
    };
  }

  function applyTransport(octokit: ReturnType<typeof fakeOctokit>) {
    return new OctokitMaintainerTransport({
      octokit: octokit as unknown as Octokit,
      gate: createWriteGate("apply"),
    });
  }

  it("postComment calls issues.createComment with the body", async () => {
    const octokit = fakeOctokit();
    const res = await applyTransport(octokit).postComment(REPO, NUMBER, "hello");
    expect(octokit.issues.createComment).toHaveBeenCalledExactlyOnceWith({
      owner: "owner",
      repo: "repo",
      issue_number: NUMBER,
      body: "hello",
    });
    expect(res.dryRun).toBe(false);
  });

  it.each([
    "COMMENT",
    "REQUEST_CHANGES",
  ] as const)("submitPrReview %s calls pulls.createReview with that event", async (event) => {
    const octokit = fakeOctokit();
    const res = await applyTransport(octokit).submitPrReview(REPO, NUMBER, { event, body: "review body" });
    expect(octokit.pulls.createReview).toHaveBeenCalledExactlyOnceWith({
      owner: "owner",
      repo: "repo",
      pull_number: NUMBER,
      event,
      body: "review body",
    });
    expect(res.dryRun).toBe(false);
  });

  it("closeItem closes a PR through pulls.update", async () => {
    const octokit = fakeOctokit();
    await applyTransport(octokit).closeItem(REPO, NUMBER, "pr");
    expect(octokit.pulls.update).toHaveBeenCalledExactlyOnceWith({
      owner: "owner",
      repo: "repo",
      pull_number: NUMBER,
      state: "closed",
    });
    expect(octokit.issues.update).not.toHaveBeenCalled();
  });

  it("closeItem closes an issue through issues.update", async () => {
    const octokit = fakeOctokit();
    await applyTransport(octokit).closeItem(REPO, NUMBER, "issue");
    expect(octokit.issues.update).toHaveBeenCalledExactlyOnceWith({
      owner: "owner",
      repo: "repo",
      issue_number: NUMBER,
      state: "closed",
    });
    expect(octokit.pulls.update).not.toHaveBeenCalled();
  });

  it("applyLabel calls issues.addLabels with a single label", async () => {
    const octokit = fakeOctokit();
    await applyTransport(octokit).applyLabel(REPO, NUMBER, "triage");
    expect(octokit.issues.addLabels).toHaveBeenCalledExactlyOnceWith({
      owner: "owner",
      repo: "repo",
      issue_number: NUMBER,
      labels: ["triage"],
    });
  });

  it("a dry-run gate makes no Octokit calls for any write method", async () => {
    const octokit = fakeOctokit();
    const transport = new OctokitMaintainerTransport({ octokit: octokit as unknown as Octokit });
    expect(transport.isDryRun).toBe(true);
    await transport.postComment(REPO, NUMBER, "x");
    await transport.submitPrReview(REPO, NUMBER, { event: "COMMENT", body: "x" });
    await transport.closeItem(REPO, NUMBER, "issue");
    await transport.applyLabel(REPO, NUMBER, "x");
    for (const fn of [
      octokit.issues.createComment,
      octokit.issues.update,
      octokit.issues.addLabels,
      octokit.pulls.createReview,
      octokit.pulls.update,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});
