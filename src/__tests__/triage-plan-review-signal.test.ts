import { describe, expect, it } from "vitest";
import type { JevFirstDecisionRecord } from "../decisions/triage-v2.js";
import { jevReviewSignal } from "../housekeeping/triage-plan.js";

function decision(complexityTier: string, advisoryRoute = "routine_review", escalate = false): JevFirstDecisionRecord {
  return {
    derived: { complexityTier },
    routing: { advisoryRoute, escalateToDeepReview: escalate, escalationReasons: escalate ? ["gate"] : [] },
  } as unknown as JevFirstDecisionRecord;
}

describe("jevReviewSignal", () => {
  it("routes each tier jev actually emits (simple | moderate | complex)", () => {
    expect(jevReviewSignal(decision("simple"))?.signal).toBe("LIGHT_REVIEW");
    expect(jevReviewSignal(decision("moderate"))?.signal).toBe("INTERMEDIATE_REVIEW");
    expect(jevReviewSignal(decision("complex"))?.signal).toBe("COMPLEX_REVIEW_NEEDED");
  });

  it("documentation-only routes are light regardless of tier", () => {
    expect(jevReviewSignal(decision("complex", "documentation_only"))?.signal).toBe("LIGHT_REVIEW");
  });

  it("an unknown tier with an escalation route goes to the maintainer with its reasons", () => {
    const out = jevReviewSignal(decision("unknown", "security_escalation", true));
    expect(out?.signal).toBe("MAINTAINER_DECISION");
    expect(out?.reasons).toEqual(["gate"]);
  });

  it("returns undefined when nothing applies", () => {
    expect(jevReviewSignal(decision("unknown", "routine_review"))).toBeUndefined();
  });
});
