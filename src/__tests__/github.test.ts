import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { accountIsBot, GitHubClient, itemClosedAt, restPRState } from "../github.js";
import { createWriteGate } from "../write-gate.js";

function fakeOctokit() {
  return {
    issues: {
      addLabels: vi.fn(async () => ({})),
      removeLabel: vi.fn(async () => ({})),
      getLabel: vi.fn(async () => {
        throw new Error("not found");
      }),
      createLabel: vi.fn(async () => ({})),
    },
  };
}

describe("GitHubClient write gate", () => {
  it("default (dry-run) constructor: asserts no Octokit write method executes for applyLabel, removeLabel, or ensureLabel", async () => {
    const client = new GitHubClient("t", "o", "r"); // default gate is dry-run
    const oct = fakeOctokit();
    (client as unknown as { octokit: unknown }).octokit = oct;

    // Execute all three mutations
    await client.applyLabel(5, "bug");
    await client.removeLabel(5, "wontfix");
    await client.ensureLabel("new-label", "ffffff", "desc");

    // Existence lookup is read-only and allowed
    expect(oct.issues.getLabel).toHaveBeenCalledTimes(1);
    expect(oct.issues.getLabel).toHaveBeenCalledWith({ owner: "o", repo: "r", name: "new-label" });

    // Assert NO write methods are called
    expect(oct.issues.addLabels).not.toHaveBeenCalled();
    expect(oct.issues.removeLabel).not.toHaveBeenCalled();
    expect(oct.issues.createLabel).not.toHaveBeenCalled();
  });

  it("default (dry-run) constructor: ensureLabel performs read existence check and skips write when label exists", async () => {
    const client = new GitHubClient("t", "o", "r");
    const oct = {
      issues: {
        getLabel: vi.fn(async () => ({ data: { name: "existing" } })),
        createLabel: vi.fn(async () => ({})),
        addLabels: vi.fn(async () => ({})),
        removeLabel: vi.fn(async () => ({})),
      },
    };
    (client as unknown as { octokit: unknown }).octokit = oct;

    await client.ensureLabel("existing", "ffffff", "desc");

    expect(oct.issues.getLabel).toHaveBeenCalledTimes(1);
    expect(oct.issues.createLabel).not.toHaveBeenCalled();
    expect(oct.issues.addLabels).not.toHaveBeenCalled();
    expect(oct.issues.removeLabel).not.toHaveBeenCalled();
  });

  it("authorized apply mode: executes expected Octokit write methods without unexpected additional writes", async () => {
    const client = new GitHubClient("t", "o", "r", createWriteGate("apply"));
    const oct = fakeOctokit();
    (client as unknown as { octokit: unknown }).octokit = oct;

    // 1. applyLabel mutation
    await client.applyLabel(42, "bug");
    expect(oct.issues.addLabels).toHaveBeenCalledTimes(1);
    expect(oct.issues.addLabels).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      issue_number: 42,
      labels: ["bug"],
    });

    // 2. removeLabel mutation
    await client.removeLabel(42, "duplicate");
    expect(oct.issues.removeLabel).toHaveBeenCalledTimes(1);
    expect(oct.issues.removeLabel).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      issue_number: 42,
      name: "duplicate",
    });

    // 3. ensureLabel mutation when label does not exist
    await client.ensureLabel("enhancement", "00ff00", "Feature requests");
    expect(oct.issues.getLabel).toHaveBeenCalledTimes(1);
    expect(oct.issues.getLabel).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      name: "enhancement",
    });
    expect(oct.issues.createLabel).toHaveBeenCalledTimes(1);
    expect(oct.issues.createLabel).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      name: "enhancement",
      color: "00ff00",
      description: "Feature requests",
    });

    // Assert exact call counts — no unexpected additional writes occurred
    expect(oct.issues.addLabels).toHaveBeenCalledTimes(1);
    expect(oct.issues.removeLabel).toHaveBeenCalledTimes(1);
    expect(oct.issues.createLabel).toHaveBeenCalledTimes(1);
    expect(oct.issues.getLabel).toHaveBeenCalledTimes(1);
  });

  it("authorized apply mode: ensureLabel performs read and avoids createLabel when label already exists", async () => {
    const client = new GitHubClient("t", "o", "r", createWriteGate("apply"));
    const oct = {
      issues: {
        getLabel: vi.fn(async () => ({ data: { name: "already-exists" } })),
        createLabel: vi.fn(async () => ({})),
        addLabels: vi.fn(async () => ({})),
        removeLabel: vi.fn(async () => ({})),
      },
    };
    (client as unknown as { octokit: unknown }).octokit = oct;

    await client.ensureLabel("already-exists", "000000", "Existing description");

    expect(oct.issues.getLabel).toHaveBeenCalledTimes(1);
    expect(oct.issues.createLabel).not.toHaveBeenCalled();
    expect(oct.issues.addLabels).not.toHaveBeenCalled();
    expect(oct.issues.removeLabel).not.toHaveBeenCalled();
  });

  it("applyLabel never sends an empty list, which github takes as remove all labels", async () => {
    const client = new GitHubClient("t", "o", "r", createWriteGate("apply"));
    const oct = fakeOctokit();
    (client as unknown as { octokit: unknown }).octokit = oct;

    await client.applyLabel(5, []);

    expect(oct.issues.addLabels).not.toHaveBeenCalled();
  });

  it("a dry-run gate journals every label of a combined request", async () => {
    const gate = createWriteGate("dry-run");
    await new GitHubClient("t", "o", "r", gate).applyLabel(5, ["duplicate", "top-pick"]);
    expect(gate.journal).toEqual([{ kind: "label", target: "#5 +duplicate +top-pick" }]);
  });
});

describe("restPRState (REST merged detection)", () => {
  it("maps a PR with merged_at to 'merged' (REST state is only open/closed)", () => {
    expect(restPRState({ state: "closed", merged_at: "2026-01-01T00:00:00Z" })).toBe("merged");
  });

  it("keeps the REST state when the PR is not merged", () => {
    expect(restPRState({ state: "open", merged_at: null })).toBe("open");
    expect(restPRState({ state: "closed", merged_at: null })).toBe("closed");
  });
});

// Test the CI status mapping logic (extracted from github.ts for testability)
function mapCIStatus(state: string | null | undefined): "success" | "failure" | "pending" | "unknown" {
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "unknown";
  }
}

function hasTestFiles(filenames: string[]): boolean {
  return filenames.some((f) => /test|spec|__tests__/i.test(f));
}

describe("mapCIStatus", () => {
  it("maps SUCCESS to success", () => {
    expect(mapCIStatus("SUCCESS")).toBe("success");
  });

  it("maps FAILURE to failure", () => {
    expect(mapCIStatus("FAILURE")).toBe("failure");
  });

  it("maps ERROR to failure", () => {
    expect(mapCIStatus("ERROR")).toBe("failure");
  });

  it("maps PENDING to pending", () => {
    expect(mapCIStatus("PENDING")).toBe("pending");
  });

  it("maps EXPECTED to pending", () => {
    expect(mapCIStatus("EXPECTED")).toBe("pending");
  });

  it("maps null to unknown", () => {
    expect(mapCIStatus(null)).toBe("unknown");
    expect(mapCIStatus(undefined)).toBe("unknown");
  });
});

describe("hasTestFiles", () => {
  it("detects test files", () => {
    expect(hasTestFiles(["src/index.ts", "src/__tests__/index.test.ts"])).toBe(true);
    expect(hasTestFiles(["src/foo.spec.js"])).toBe(true);
    expect(hasTestFiles(["test/unit.js"])).toBe(true);
  });

  it("returns false when no test files", () => {
    expect(hasTestFiles(["src/index.ts", "src/utils.ts", "README.md"])).toBe(false);
  });

  it("handles empty array", () => {
    expect(hasTestFiles([])).toBe(false);
  });
});

describe("GraphQL response → PRItem mapping", () => {
  it("correctly maps a full GraphQL PR node", () => {
    const node = {
      number: 42,
      title: "Fix auth flow",
      body: "Fixes the login redirect issue",
      state: "OPEN",
      author: { login: "testuser" },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-02-01T00:00:00Z",
      additions: 50,
      deletions: 10,
      changedFiles: 3,
      labels: { nodes: [{ name: "bug" }] },
      reviews: { totalCount: 2 },
      files: {
        totalCount: 3,
        nodes: [{ path: "src/auth.ts" }, { path: "src/__tests__/auth.test.ts" }, { path: "README.md" }],
      },
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    };

    // Simulate the mapping from fetchPRsGraphQL
    const fileNodes: string[] = node.files.nodes.map((f) => f.path);
    const foundTests = hasTestFiles(fileNodes);
    const hasTests = foundTests ? true : node.files.totalCount > 100 ? undefined : false;
    const ciStatus = mapCIStatus(node.commits.nodes[0].commit.statusCheckRollup.state);

    expect(ciStatus).toBe("success");
    expect(hasTests).toBe(true);
    expect(node.reviews.totalCount).toBe(2);
    expect(node.state.toLowerCase()).toBe("open");
    expect(node.labels.nodes.map((l: any) => l.name)).toEqual(["bug"]);
  });

  it("handles truncated file list (100+ files, no tests in first 100)", () => {
    const fileNodes = Array.from({ length: 100 }, (_, i) => `src/file${i}.ts`);
    const fileTotalCount = 150;
    const foundTests = hasTestFiles(fileNodes);
    // 100+ files and no test found — default to undefined (neutral)
    const hasTests = foundTests ? true : fileTotalCount > 100 ? undefined : false;
    expect(hasTests).toBeUndefined();
  });

  it("handles truncated file list (100+ files, tests found in first 100)", () => {
    const fileNodes = [...Array.from({ length: 99 }, (_, i) => `src/file${i}.ts`), "src/__tests__/foo.test.ts"];
    const fileTotalCount = 150;
    const foundTests = hasTestFiles(fileNodes);
    const hasTests = foundTests ? true : fileTotalCount > 100 ? undefined : false;
    expect(hasTests).toBe(true);
  });
});

describe("mapClosingIssues", () => {
  const repo = "owner/repo";

  it("maps same-repo closingIssuesReferences nodes to issue numbers", async () => {
    const { mapClosingIssues } = await import("../github.js");
    const refs = {
      nodes: [
        { number: 7, repository: { nameWithOwner: "owner/repo" } },
        { number: 8, repository: { nameWithOwner: "owner/repo" } },
      ],
    };
    expect(mapClosingIssues(refs, repo)).toEqual([7, 8]);
  });

  it("drops cross-repo closing refs instead of aliasing them onto same-repo numbers", async () => {
    const { mapClosingIssues } = await import("../github.js");
    const refs = {
      nodes: [
        { number: 7, repository: { nameWithOwner: "owner/OTHER" } },
        { number: 9, repository: { nameWithOwner: "owner/repo" } },
      ],
    };
    expect(mapClosingIssues(refs, repo)).toEqual([9]);
  });

  it("returns known-empty (not undefined) for missing or empty refs", async () => {
    const { mapClosingIssues } = await import("../github.js");
    expect(mapClosingIssues({ nodes: [] }, repo)).toEqual([]);
    expect(mapClosingIssues(null, repo)).toEqual([]);
    expect(mapClosingIssues(undefined, repo)).toEqual([]);
  });
});

describe("accountIsBot", () => {
  it("reads GitHub's GraphQL account type", () => {
    expect(accountIsBot({ __typename: "Bot" })).toBe(true);
    expect(accountIsBot({ __typename: "User" })).toBe(false);
  });

  it("reads GitHub's REST account type", () => {
    expect(accountIsBot({ type: "Bot" })).toBe(true);
    expect(accountIsBot({ type: "User" })).toBe(false);
  });

  it("returns undefined for a missing account rather than claiming human", () => {
    // GitHub returns no author for a deleted account. Recording `false` there
    // asserts "definitely a person" and suppresses the login fallback.
    expect(accountIsBot(null)).toBeUndefined();
    expect(accountIsBot(undefined)).toBeUndefined();
  });

  it("returns undefined when the account carries no type at all", () => {
    expect(accountIsBot({})).toBeUndefined();
  });
});

describe("itemClosedAt", () => {
  it("reads the REST closed_at field", () => {
    expect(itemClosedAt({ closed_at: "2026-07-23T10:18:00Z" })).toBe("2026-07-23T10:18:00Z");
  });

  it("reads the GraphQL closedAt field", () => {
    expect(itemClosedAt({ closedAt: "2026-07-23T10:18:00Z" })).toBe("2026-07-23T10:18:00Z");
  });

  it("returns undefined for an item that is still open", () => {
    expect(itemClosedAt({ closed_at: null })).toBeUndefined();
  });
});

describe("closedAt wiring", () => {
  // itemClosedAt being correct is worth nothing if a query stops asking for the
  // field or a mapper stops calling it. Both failures are silent: every item
  // hydrates with closedAt undefined, isIncidentClosed returns false for
  // everything, and the whole incident feature dies with all tests green.
  const queriesSource = readFileSync(new URL("../github/graphql/queries.ts", import.meta.url), "utf-8");
  const itemsSource = readFileSync(new URL("../github/normalization/items.ts", import.meta.url), "utf-8");

  it("both GraphQL queries still request closedAt", () => {
    const queryBlocks = queriesSource.split("author { login __typename }").length - 1;
    expect(queryBlocks).toBe(2);
    expect(queriesSource.match(/^\s+closedAt$/gm)?.length).toBe(2);
  });

  it("every PRItem construction site populates closedAt", () => {
    // Normalization mapping sites: GraphQL PR, GraphQL Issue, REST PR, REST Issue.
    const constructions = itemsSource.match(/author: \w+\??\.\w+\?\.login \|\| "unknown"/g) ?? [];
    const closedAtCalls = itemsSource.match(/closedAt: itemClosedAt\(/g) ?? [];
    expect(constructions.length).toBe(4);
    expect(closedAtCalls.length).toBe(constructions.length);
  });
});
