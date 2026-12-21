/**
 * The maintainer write layer is internal. The package entry must not hand
 * consumers a live GitHub transport, and an action only requests apply when
 * the caller says so explicitly: the ambient PRISM_APPLY / PRISM_WRITE opt-in
 * (meant for the label and server paths) must not arm maintainer actions.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as pkg from "../index.js";
import { ACTION_CHECKPOINTS, prepareAction } from "../maintainer/actions.js";

function verifiedPlan() {
  return {
    kind: "post_comment" as const,
    target: { repo: "o/r", number: 7, type: "issue" as const },
    proposedBody: "hello",
    requiresWrite: true,
    checkpoints: Object.keys(ACTION_CHECKPOINTS).map((step) => ({
      step: Number(step),
      description: ACTION_CHECKPOINTS[Number(step)],
      verified: true,
    })),
  };
}

describe("maintainer write layer public surface", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("the package entry does not export the live Octokit transport", () => {
    expect((pkg as Record<string, unknown>).OctokitMaintainerTransport).toBeUndefined();
  });

  it("positive control: the package entry still exports the maintainer helpers", () => {
    expect(typeof (pkg as Record<string, unknown>).prepareAction).toBe("function");
  });

  it.each([
    ["PRISM_APPLY", "1"],
    ["PRISM_WRITE", "apply"],
  ])("ambient %s=%s does not make a verified action apply", (name, value) => {
    vi.stubEnv(name, value);
    const prepared = prepareAction(verifiedPlan() as any);
    expect(prepared.gate.mode).toBe("dry-run");
  });

  it("positive control: an explicit apply on a fully verified action does apply", () => {
    const prepared = prepareAction(verifiedPlan() as any, { mode: "apply" });
    expect(prepared.gate.mode).toBe("apply");
  });
});
