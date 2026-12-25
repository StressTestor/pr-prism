import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Account, type Evidence, fingerprint, type Kind } from "../review-operations/contracts.js";
import { OperationsGitHub } from "../review-operations/github.js";
import { blobHash, coverageProblems, hasUnreadFile } from "../review-operations/integrity.js";
import { reconcile, runOperations } from "../review-operations/runner.js";
import { OperationsStore } from "../review-operations/store.js";

const repo = "example/project";
const later = "2026-02-01T00:00:00Z";
const today = new Date().toISOString();
const sha = (text: string) => createHash("sha1").update(text).digest("hex");
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

// GitHub embeds about a hundred fields here, most of them URLs. These are the ones that can change.
const repository = (fullName: string) => ({
  id: 1,
  full_name: fullName,
  private: false,
  owner: { login: fullName.split("/")[0], id: 2 },
  description: "Fixture",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  pushed_at: "2026-01-01T00:00:00Z",
  size: 100,
  stargazers_count: 10,
  watchers_count: 10,
  forks_count: 2,
  archived: false,
  open_issues_count: 5,
  forks: 2,
  open_issues: 5,
  watchers: 10,
  default_branch: "main",
  network_count: 2,
  subscribers_count: 3,
});
const comment = (id: number) => ({
  id,
  user: { login: "reviewer" },
  body: `comment ${id}`,
  created_at: "2026-01-02T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
});
const item = (number: number) => ({
  id: 100 + number,
  number,
  state: "open",
  title: "Fixture",
  body: "body",
  user: { login: "contributor" },
  labels: [{ name: "bug" }],
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  closed_at: null,
});

const file = (after: string) => ({
  path: "a.ts",
  type: "blob",
  mode: "100644",
  before: "old\n",
  after,
  patch: `@@ -1 +1 @@\n-old\n+${after}`,
});

// PR 1 and issue 2 on a fake GitHub. Tests change `world`, and the next request sees the change.
function github({ crossReference = false } = {}) {
  const base = repository(repo);
  const fork = repository("contributor/project");
  const world = {
    repository: base,
    fork,
    pull: {
      ...item(1),
      merged: false,
      draft: false,
      changed_files: 1,
      mergeable: true as boolean | null,
      mergeable_state: "clean",
      rebaseable: true as boolean | null,
      merge_commit_sha: sha("test merge"),
      head: { sha: sha("head"), repo: fork },
      base: { sha: sha("base"), repo: base },
    },
    issue: item(2),
    linkedIssue: { ...item(3), repository: base },
    mergeBase: sha("merge base"),
    files: [file("new\n")],
    // Numbers of further PRs. Each is a copy of PR 1 with its own head commit and file content, updated recently
    // enough for an incremental scan to list it.
    others: [] as number[],
    comments: [comment(1), comment(2)],
    timeline: [{ id: 11, event: "labeled", actor: { login: "reviewer" } }] as Record<string, unknown>[],
    reviews: [{ id: 21, user: { login: "reviewer" }, state: "APPROVED", submitted_at: "2026-01-02T00:00:00Z" }],
    ci: "success",
    listing: undefined as unknown[][] | undefined,
    beforeRequest: () => {},
    fault: (_route: string): Response | Error | undefined => undefined,
    requests: 0,
  };
  const pulls = () => [
    { pull: world.pull, files: world.files },
    ...world.others.map((number) => ({
      pull: {
        ...world.pull,
        id: 100 + number,
        number,
        updated_at: today,
        head: { sha: sha(`head ${number}`), repo: fork },
      },
      files: [file(`new ${number}\n`)],
    })),
  ];
  if (crossReference)
    world.timeline.push({
      event: "cross-referenced",
      actor: { login: "reviewer" },
      created_at: "2026-01-02T00:00:00Z",
      source: { type: "issue", issue: world.linkedIssue },
    });
  const trees = new Map<string, unknown[]>();
  const respond = (route: string, page: number): unknown => {
    const git = /^git\/(commits|trees|blobs)\/(.+)$/.exec(route);
    if (git?.[1] === "commits") {
      const head = pulls().find((p) => p.pull.head.sha === git[2]);
      const tree = (head?.files ?? world.files).map((f) => ({
        path: f.path,
        type: f.type,
        mode: f.mode,
        sha: blobHash(Buffer.from(head ? f.after : f.before)),
      }));
      const id = sha(JSON.stringify(tree));
      trees.set(id, tree);
      return { sha: git[2], tree: { sha: id } };
    }
    if (git?.[1] === "trees") return { tree: trees.get(git[2]), truncated: false };
    if (git) {
      const bytes = pulls()
        .flatMap((p) => p.files.flatMap((f) => [Buffer.from(f.before), Buffer.from(f.after)]))
        .find((b) => blobHash(b) === git[2])!;
      return { sha: git[2], size: bytes.length, encoding: "base64", content: bytes.toString("base64") };
    }
    if (route === "pulls") return world.listing ? world.listing[page - 1] : pulls().map((p) => p.pull);
    if (route === "issues") return [world.issue];
    if (route === "issues/2") return world.issue;
    const pull = /^pulls\/(\d+)(\/files|\/reviews)?$/.exec(route);
    const found = pull && pulls().find((p) => p.pull.number === Number(pull[1]));
    if (found && !pull[2]) return found.pull;
    if (found && pull[2] === "/reviews") return world.reviews;
    if (found)
      return found.files.map((f) => ({
        filename: f.path,
        status: "modified",
        patch: f.patch,
        sha: blobHash(Buffer.from(f.after)),
      }));
    if (/^issues\/\d+\/comments$/.test(route)) return world.comments;
    if (/^issues\/\d+\/timeline$/.test(route)) return world.timeline;
    if (route.startsWith("compare/")) return { merge_base_commit: { sha: world.mergeBase } };
    if (/^commits\/.+\/status$/.test(route)) return { state: world.ci, statuses: [] };
    throw new Error(`Unmocked request ${route}`);
  };
  const request = async (input: URL) => {
    world.requests++;
    world.beforeRequest();
    const url = new URL(input);
    const route = url.pathname.slice(`/repos/${repo}/`.length);
    const fault = world.fault(route);
    if (fault instanceof Error) throw fault;
    if (fault) return fault;
    const page = Number(url.searchParams.get("page") ?? 1);
    const body = JSON.stringify(respond(route, page));
    const headers: Record<string, string> = {};
    if (url.pathname.endsWith("/pulls") && world.listing && page < world.listing.length) {
      url.searchParams.set("page", String(page + 1));
      headers.link = `<${url}>; rel="next"`;
    }
    return new Response(body, { headers });
  };
  return { world, client: () => new OperationsGitHub("fake", request as unknown as typeof fetch) };
}
type World = ReturnType<typeof github>["world"];
type Change = [name: string, apply: (w: World) => void];

function operations(client: () => OperationsGitHub, kind: Kind = "pr", workers = 1) {
  const dir = mkdtempSync(join(tmpdir(), "prism-freshness-"));
  const store = new OperationsStore(join(dir, "v5.sqlite"));
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const model = vi.fn(async (_account: Account, _evidence: Evidence) => ({
    value: { summary: "Unverified", category: "human_review", findings: [], uncertainty: [] },
  }));
  const accounts = Array.from({ length: workers }, (_, i) => ({
    id: `fake ${i}`,
    model: "fake",
    endpoint: "https://model.invalid",
    keyEnv: "FAKE",
  }));
  const start = Date.now();
  return {
    store,
    model,
    // Finished reviews are probed at most every five minutes, so each run starts six minutes after the last one.
    reconcile: (run: number) => reconcile(store, client(), repo, kind, start + run * 6 * 60000),
    review: (run: number, { output = join(dir, "drafts"), budget = 40 } = {}) =>
      runOperations({ store, source: client(), model, accounts, repo, kind, runId: `run ${run}`, budget, output }),
    counts: () => store.snapshot(repo, kind).counts,
    // Moves the clock for leases, stored events and cooldowns too. Timers stay real.
    atHour: (hours: number) => vi.setSystemTime(start + hours * 3600000),
    states: () =>
      store
        .jobs(repo, kind)
        .filter((j) => j.state !== "stale")
        .map((j) => `#${j.number} ${[j.state, j.reason].filter(Boolean).join("/")}`),
    // An existing file in place of the output folder, so nothing can be written there.
    unwritable: () => {
      writeFileSync(join(dir, "file"), "");
      return join(dir, "file");
    },
  };
}

const star = (w: World) => {
  w.repository.stargazers_count++;
  w.repository.watchers_count++;
  w.repository.watchers++;
  w.repository.updated_at = later;
};
const push = (w: World) => {
  w.repository.pushed_at = later;
  w.repository.updated_at = later;
  w.repository.size += 7;
};
const newIssue = (w: World) => {
  w.repository.open_issues_count++;
  w.repository.open_issues++;
};
const newFork = (w: World) => {
  w.repository.forks_count++;
  w.repository.forks++;
  w.repository.network_count++;
  w.repository.subscribers_count++;
};
const mergeCheck = (w: World) =>
  Object.assign(w.pull, {
    mergeable: null,
    mergeable_state: "unknown",
    rebaseable: null,
    merge_commit_sha: sha("next test merge"),
  });
const onRepository: Change[] = [
  ["a star", star],
  ["a push", push],
  ["a new issue", newIssue],
  ["a fork and a subscriber", newFork],
];
const onPull: Change[] = [
  ...onRepository,
  ["a push to the contributor's fork", (w) => Object.assign(w.fork, { pushed_at: later, size: 107 })],
  ["GitHub checking again whether the PR merges", mergeCheck],
];

describe("Repository activity leaves a finished review alone", () => {
  for (const [kind, crossReference, changes] of [
    ["pr", false, onPull],
    ["pr", true, onPull],
    ["issue", true, onRepository],
  ] as const)
    it.each(changes)(`${kind}, cross-reference ${crossReference}: %s`, async (_name, apply) => {
      const { world, client } = github({ crossReference });
      const { model, reconcile, review, counts } = operations(client, kind);
      await reconcile(0);
      await review(0);
      expect(model).toHaveBeenCalled();
      expect(counts()).toEqual({ completed_current: 1 });

      apply(world);
      model.mockClear();
      await reconcile(1);
      expect(counts()).toEqual({ completed_current: 1 });
      const requests = world.requests;
      await review(1);
      expect(model).not.toHaveBeenCalled();
      expect(world.requests).toBe(requests);
    });
});

describe("Collecting evidence from a busy repository", () => {
  it.each([
    ["pr", 1],
    ["issue", 2],
  ] as const)("collects a complete %s on the first try", async (kind, number) => {
    const quiet = await github({ crossReference: true }).client().get(repo, kind, number);
    const { world, client } = github({ crossReference: true });
    world.beforeRequest = () => {
      for (const [, apply] of onPull) apply(world);
      world.pull.mergeable = world.requests % 2 ? null : true;
      world.pull.merge_commit_sha = sha(`test merge ${world.requests}`);
    };
    const source = client();
    const evidence = await source.get(repo, kind, number);
    expect(coverageProblems(evidence)).toEqual([]);
    expect(fingerprint(evidence)).toBe(fingerprint(quiet));
    expect(await source.probe(evidence)).toBe(false);
  });
  it("accepts a PR that shifted to the next listing page while counters moved", async () => {
    const { world, client } = github();
    world.listing = [[world.pull], [world.pull, { ...world.pull, id: 109, number: 9 }]];
    world.beforeRequest = () => star(world);
    expect(await client().inventory(repo, "pr")).toEqual([1, 9]);
  });
  it("keeps everything but the counters of a cross-referenced repository", async () => {
    const { world, client } = github({ crossReference: true });
    const evidence = await client().get(repo, "pr", 1);
    const event = evidence.events.find((e: any) => e.event === "cross-referenced") as any;
    expect(event.source.issue).toStrictEqual({
      ...world.linkedIssue,
      repository: {
        id: 1,
        full_name: repo,
        private: false,
        owner: { login: "example", id: 2 },
        description: "Fixture",
        created_at: "2026-01-01T00:00:00Z",
        archived: false,
        default_branch: "main",
      },
    });
  });
});

describe("Evidence collected again with the same fingerprint", () => {
  it("is sent back once and then stays finished", async () => {
    const { world, client } = github();
    const { model, reconcile, review, counts } = operations(client);
    await reconcile(0);
    await review(0);
    expect(counts()).toEqual({ completed_current: 1 });
    model.mockClear();

    // Repository settings count as a change, but the evidence of a PR does not contain them.
    world.repository.archived = true;
    await reconcile(1);
    expect(counts()).toEqual({ pending: 1 });
    await review(1);
    expect(counts()).toEqual({ completed_current: 1 });
    for (const run of [2, 3]) {
      await reconcile(run);
      expect(counts()).toEqual({ completed_current: 1 });
    }
    expect(model).not.toHaveBeenCalled();
  });
  it("refreshes the stored observation and leaves state, owner and attempts as they were", async () => {
    const { client } = github();
    const { store } = operations(client);
    const evidence = await client().get(repo, "pr", 1);
    store.put(evidence);
    store.startRun("run", 5);
    const job = store.claim(repo, "pr", "worker")!;
    const attempt = store.reserve("run", job, "account", "model", 0, "batch", "worker", 3)!;
    const rows = () => ({
      jobs: store.jobs(repo, "pr").map(({ evidence: _evidence, ...columns }) => columns),
      current: store.db.prepare("SELECT * FROM v5_current").all(),
      attempts: store.db.prepare("SELECT * FROM v5_attempts").all(),
      leases: store.db.prepare("SELECT * FROM v5_leases").all(),
    });
    const observeAgain = (observedAt: string) => {
      const before = rows();
      const again = { ...evidence, observedAt, health: { ...evidence.health!, probes: [{ route: "r", digest: "d" }] } };
      store.put(again);
      expect(rows()).toEqual(before);
      expect(JSON.parse(store.jobs(repo, "pr")[0].evidence)).toEqual(JSON.parse(JSON.stringify(again)));
    };
    expect(rows().jobs).toMatchObject([{ state: "active", owner: "worker" }]);
    observeAgain("2026-02-01T00:00:00.000Z");
    store.finish(attempt, "completed", {}, 1, undefined, "worker");
    store.ownedSet(job.id, "worker", "completed_current");
    store.release(job.id, "worker");
    expect(rows().jobs).toMatchObject([{ state: "completed_current", owner: null }]);
    observeAgain("2026-02-02T00:00:00.000Z");
  });
});

const answer = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers });
const newFile = `git/blobs/${blobHash(Buffer.from("new\n"))}`;
const noAccess = () => answer({ message: "Resource not accessible" }, 403, { "x-ratelimit-remaining": "4999" });

describe("A file that could not be read", () => {
  it.each([
    [true, "GitHub read failed (404); inventory is incomplete"],
    [true, "GitHub read failed (408); inventory is incomplete"],
    [true, "GitHub read failed (502); inventory is incomplete"],
    [true, "fetch failed"],
    [true, "terminated"],
    [true, "The operation was aborted due to timeout"],
    [true, "Unexpected end of JSON input"],
    [true, "Unterminated string in JSON at position 11 (line 1 column 12)"],
    [true, `Unexpected token '<', "<a b: c"... is not valid JSON`],
    [false, "GitHub read failed (403); inventory is incomplete"],
    [false, "GitHub read failed (401); inventory is incomplete"],
    [false, "Base blob checksum mismatch"],
  ])("may be readable later (%s): %s", (expected, message) => {
    const limitations = [`Source unavailable for docs: JSON notes.md: ${message}`];
    expect(hasUnreadFile({ limitations } as unknown as Evidence)).toBe(expected);
  });
  it.each([
    ["a server error", () => answer({}, 502)],
    ["a 404", () => answer({}, 404)],
    ["a 408", () => answer({}, 408)],
    ["an answer that was cut off", () => new Response('{"sha":"abc')],
    ["a page instead of an answer", () => new Response("<html>unicorn</html>")],
    ["a dropped connection", () => new TypeError("fetch failed")],
    ["a connection dropped inside a response", () => new TypeError("terminated")],
    ["a timeout", () => new DOMException("The operation was aborted due to timeout", "TimeoutError")],
  ])("is read again in the next run after %s", async (_name, fault) => {
    const { world, client } = github();
    const { model, reconcile, review, counts } = operations(client);
    world.fault = (route) => (route === newFile ? fault() : undefined);
    await reconcile(0);
    await review(0);
    expect(counts()).toEqual({ partial: 1 });
    expect(model).not.toHaveBeenCalled();
    world.fault = () => undefined;
    await reconcile(1);
    await review(1);
    expect(counts()).toEqual({ completed_current: 1 });
  });
  it("is read again every six hours while it stays unreadable, without a model call, and other PRs are reviewed", async () => {
    const { world, client } = github();
    const { model, reconcile, review, counts } = operations(client);
    world.others = [11, 12];
    let reads = 0;
    // Another fault each time, so the text in the evidence and its fingerprint change as well.
    const faults = [() => answer({}, 502), () => new TypeError("fetch failed"), () => new Response('{"sha":"abc')];
    world.fault = (route) => (route === newFile ? faults[reads++ % 3]() : undefined);
    // Runs are six minutes apart: the first new try comes at once, and the next one 60 runs after that.
    for (const [run, expected] of [
      [0, 1],
      [1, 2],
      [2, 2],
      [60, 2],
      [61, 3],
      [62, 3],
      [121, 4],
    ]) {
      await reconcile(run);
      await review(run);
      expect([run, reads]).toEqual([run, expected]);
      expect(counts()).toEqual({ partial: 1, completed_current: 2 });
    }
    expect(new Set(model.mock.calls.map(([, evidence]) => evidence.number))).toEqual(new Set([11, 12]));
  });
  it("starts over with an immediate try after it was readable in between", async () => {
    const { world, client } = github();
    const { reconcile, review, counts } = operations(client);
    const unreadable = (route: string) => (route === newFile ? answer({}, 502) : undefined);
    const readable = () => undefined;
    world.fault = unreadable;
    await reconcile(0);
    await review(0);
    world.fault = readable;
    await reconcile(1);
    await review(1);
    expect(counts()).toEqual({ completed_current: 1 });
    world.comments.push(comment(3));
    world.fault = unreadable;
    await reconcile(2);
    await review(2);
    expect(counts()).toEqual({ partial: 1 });
    world.fault = readable;
    await reconcile(3);
    await review(3);
    expect(counts()).toEqual({ completed_current: 1 });
  });
  it("does not cost finished batches when it fails in the middle of a review", async () => {
    const { world, client } = github();
    const { model, reconcile, review, counts } = operations(client);
    await reconcile(0);
    await review(0, { budget: 1 });
    // The next run starts with an empty cache, so its first check reads the file again.
    world.fault = (route) => (route === newFile ? answer({}, 404) : undefined);
    await reconcile(1);
    await review(1);
    expect(counts()).toEqual({ pending: 1 });
    world.fault = () => undefined;
    await reconcile(2);
    await review(2);
    expect(counts()).toEqual({ completed_current: 1 });
    expect(model).toHaveBeenCalledTimes(2);
  });
  it.each<Change>([
    ["is binary", (w) => Object.assign(w.files[0], { after: "a\0b" })],
    ["is a submodule", (w) => Object.assign(w.files[0], { type: "commit", mode: "160000" })],
    [
      "has the wrong checksum",
      (w) => {
        w.fault = (route) =>
          route === newFile
            ? answer({ sha: newFile.slice(10), size: 5, encoding: "base64", content: "d3Jvbmc=" })
            : undefined;
      },
    ],
    [
      "is in a truncated folder listing",
      (w) => {
        w.fault = (route) => (route.startsWith("git/trees/") ? answer({ tree: [], truncated: true }) : undefined);
      },
    ],
    [
      "is refused by GitHub",
      (w) => {
        w.fault = (route) => (route === newFile ? noAccess() : undefined);
      },
    ],
  ])("is left alone when it %s", async (_name, apply) => {
    const { world, client } = github();
    const { reconcile, review, counts } = operations(client);
    apply(world);
    await reconcile(0);
    await review(0);
    await reconcile(1);
    expect(counts()).toEqual({ partial: 1 });
    const requests = world.requests;
    await review(1);
    expect(world.requests).toBe(requests);
  });
  it("does not block the PRs behind it when GitHub always refuses it", async () => {
    const { world, client } = github();
    const { reconcile, review, counts } = operations(client);
    world.others = [11, 12];
    world.fault = (route) => (route === newFile ? noAccess() : undefined);
    await reconcile(0);
    await review(0);
    expect(counts()).toEqual({ partial: 1, completed_current: 2 });
    world.others = [11, 12, 13];
    await reconcile(1);
    await review(1);
    expect(counts()).toEqual({ partial: 1, completed_current: 3 });
  });
});

describe("A failed review", () => {
  it.each<[string, (w: World, calls: () => number) => void]>([
    [
      "a GitHub token that expired between two model calls",
      (w, calls) => {
        w.fault = () => (calls() ? answer({ message: "Bad credentials" }, 401) : undefined);
      },
    ],
    [
      "a comparison that was not found",
      (w) => {
        w.fault = (route) => (route.startsWith("compare/") ? answer({}, 404) : undefined);
      },
    ],
  ])("gets another chance after six hours: %s", async (_name, breakGitHub) => {
    const { world, client } = github();
    const { model, reconcile, review, states, atHour } = operations(client);
    breakGitHub(world, () => model.mock.calls.length);
    await reconcile(0);
    await review(0);
    expect(states()).toEqual(["#1 failed/remote_or_export_failure"]);
    world.fault = () => undefined;
    atHour(5.9);
    await review(1);
    expect(states()).toEqual(["#1 failed/remote_or_export_failure"]);
    atHour(6.1);
    await review(2);
    expect(states()).toEqual(["#1 completed_current"]);
    // One call for each of the two batches: the one finished before the failure is not paid again.
    expect(model).toHaveBeenCalledTimes(2);
  });
  it("gets another chance after six hours: an output folder that could not be written", async () => {
    const { client } = github();
    const { model, reconcile, review, states, atHour, unwritable } = operations(client);
    await reconcile(0);
    await review(0, { output: unwritable() });
    expect(states()).toEqual(["#1 failed/remote_or_export_failure"]);
    atHour(6.1);
    await review(1);
    expect(states()).toEqual(["#1 completed_current"]);
    expect(model).toHaveBeenCalledTimes(2);
  });
  it.each([401, 402, 403])("gets another chance after six hours: provider HTTP %i", async (status) => {
    const { client } = github();
    const { model, reconcile, review, states, atHour } = operations(client);
    model.mockRejectedValueOnce(new Error(`Provider HTTP ${status}`));
    await reconcile(0);
    await review(0);
    expect(states()).toEqual(["#1 failed/provider_refused"]);
    atHour(5.9);
    await review(1);
    expect(model).toHaveBeenCalledTimes(1);
    atHour(6.1);
    await review(2);
    expect(states()).toEqual(["#1 completed_current"]);
    expect(model).toHaveBeenCalledTimes(3);
  });
  it("stays failed after invalid model output", async () => {
    const { client } = github();
    const { model, reconcile, review, states, atHour } = operations(client);
    model.mockResolvedValueOnce({ value: { merge: true } } as any);
    await reconcile(0);
    await review(0);
    atHour(48);
    await review(1);
    expect(states()).toEqual(["#1 failed/provider_or_schema_failure"]);
    expect(model).toHaveBeenCalledTimes(1);
  });
  it("stays failed after the retry limit", async () => {
    const { client } = github();
    const { model, reconcile, review, states, atHour } = operations(client);
    model.mockRejectedValue(new Error("Provider HTTP 503"));
    await reconcile(0);
    for (const run of [0, 1, 2]) await review(run);
    atHour(48);
    await review(3);
    expect(states()).toEqual(["#1 failed/retry_limit"]);
    expect(model).toHaveBeenCalledTimes(3);
  });
  it("is not completed for evidence that changed in the meantime", async () => {
    const { world, client } = github();
    const { store, model, reconcile, review, states, atHour, unwritable } = operations(client);
    await reconcile(0);
    await review(0, { output: unwritable() }); // Every batch is paid and only the export failed.
    const reviewed = store.jobs(repo, "pr").find((j) => j.state === "failed")!;
    model.mockClear();
    world.comments[0].body = "edited";
    atHour(6.1);
    await review(1); // Without a scan before it, so only the runner's own check can notice the edit.
    expect(store.jobs(repo, "pr").find((j) => j.id === reviewed.id)?.state).toBe("stale");
    expect(states()).toEqual(["#1 pending"]);
    expect(model).not.toHaveBeenCalled();
  });
  it("does not block the PRs behind it when it fails every time", async () => {
    const { world, client } = github();
    const { reconcile, review, states, atHour } = operations(client);
    world.others = [11, 12];
    const comparison = `compare/${world.pull.base.sha}...${world.pull.head.sha}`;
    world.fault = (route) => (route === comparison ? answer({}, 404) : undefined);
    await reconcile(0);
    await review(0);
    expect(states()).toEqual(["#1 failed/remote_or_export_failure", "#11 pending", "#12 pending"]);
    atHour(24);
    await review(1);
    expect(states()).toEqual(["#1 failed/remote_or_export_failure", "#11 completed_current", "#12 completed_current"]);
  });
  it("costs one attempt per run while the provider keeps refusing", async () => {
    const { world, client } = github();
    const { model, reconcile, review, states, atHour } = operations(client);
    world.others = [11, 12];
    model.mockRejectedValue(new Error("Provider HTTP 402"));
    await reconcile(0);
    for (const run of [0, 1, 2]) {
      atHour(run * 7);
      await review(run);
      expect(model).toHaveBeenCalledTimes(run + 1);
    }
    expect(states()).toEqual(["#1 failed/provider_refused", "#11 pending", "#12 pending"]);
  });
  it("does not reach the retry limit through refusals", async () => {
    const { client } = github();
    const { model, reconcile, review, states, atHour } = operations(client);
    await reconcile(0);
    model.mockRejectedValue(new Error("Provider HTTP 402"));
    for (const run of [0, 1, 2]) {
      atHour(run * 7);
      await review(run);
    }
    atHour(21);
    model.mockRejectedValue(new Error("Provider HTTP 503"));
    await review(3);
    expect(model).toHaveBeenCalledTimes(4);
    expect(states()).toEqual(["#1 partial/transient_failure"]);
  });
  it("is left alone while another process works on it", async () => {
    const { client } = github();
    const { store, model, reconcile, review, states, atHour, unwritable } = operations(client);
    await reconcile(0);
    await review(0, { output: unwritable() });
    model.mockClear();
    atHour(6.1);
    expect(store.retryFailed(repo, "pr", Date.now() - 6 * 3600000)).toBe(1);
    const claimed = store.claim(repo, "pr", "other process");
    expect(claimed).toBeDefined();
    await review(1);
    expect(states()).toEqual(["#1 active/retry_after_failure"]);
    expect(store.jobs(repo, "pr").find((j) => j.id === claimed!.id)?.owner).toBe("other process");
    expect(model).not.toHaveBeenCalled();
  });
});

describe("A rate limit", () => {
  const limited = () => answer({}, 429);
  it("puts a review that had a window to itself behind the others", async () => {
    const { world, client } = github();
    const { model, reconcile, review, states } = operations(client);
    world.others = [11, 12];
    world.fault = (route) => (route === newFile ? limited() : undefined);
    await reconcile(0);
    await review(0);
    expect(states()).toEqual(["#1 partial/github_window_exceeded", "#11 pending", "#12 pending"]);
    world.fault = () => undefined;
    await review(1);
    expect(states()).toEqual(["#1 completed_current", "#11 completed_current", "#12 completed_current"]);
    expect(model.mock.calls.map(([, evidence]) => evidence.number)).toEqual([11, 11, 12, 12, 1, 1]);
  });
  it("lets a review keep its place when others had used part of the window", async () => {
    const { world, client } = github();
    const { model, reconcile, review, states } = operations(client);
    world.others = [11, 12];
    // The limit hits after the first of two calls for PR 11.
    world.fault = () => (model.mock.calls.length === 3 ? limited() : undefined);
    await reconcile(0);
    await review(0);
    expect(states()).toEqual(["#1 completed_current", "#11 partial/github_cooldown", "#12 pending"]);
    world.fault = () => undefined;
    await review(1);
    expect(model.mock.calls.map(([, evidence]) => evidence.number)).toEqual([1, 1, 11, 11, 12, 12]);
  });
  it("puts a review that never has a window to itself behind the others the second time", async () => {
    const { world, client } = github();
    const { store, reconcile, review, states, atHour } = operations(client);
    world.others = [11, 12];
    world.fault = (route) => (/\b11\b/.test(route) ? limited() : undefined);
    // PR 1 is back in the queue before every run and goes first, as after a new comment.
    const requeueFirst = () => store.set(store.jobs(repo, "pr").find((j) => j.number === 1)!.id, "pending");
    await reconcile(0);
    await review(0);
    expect(states()).toEqual(["#1 completed_current", "#11 partial/github_cooldown", "#12 pending"]);
    atHour(1);
    requeueFirst();
    await review(1);
    expect(states()).toEqual(["#1 completed_current", "#11 partial/github_window_exceeded", "#12 pending"]);
    atHour(2);
    requeueFirst();
    await review(2);
    expect(states()).toEqual(["#1 completed_current", "#11 failed/github_window_exceeded", "#12 completed_current"]);
  });
  it("gives an oversized review a rest of six hours after any further try without a finished call", async () => {
    const { world, client } = github();
    const { reconcile, review, states, atHour } = operations(client);
    world.others = [11];
    world.fault = (route) => (route === newFile ? limited() : undefined);
    await reconcile(0);
    await review(0);
    expect(states()).toEqual(["#1 partial/github_window_exceeded", "#11 pending"]);
    // PR 11 goes first and uses part of the window. In a busy repository that is so in every run.
    atHour(1);
    await review(1);
    expect(states()).toEqual(["#1 failed/github_window_exceeded", "#11 completed_current"]);
    const requests = world.requests;
    atHour(6.9);
    await review(2);
    expect(world.requests).toBe(requests);
    // Back after six hours, still behind the others, and with one try only.
    world.others = [11, 12];
    atHour(7.1);
    await reconcile(71);
    await review(3);
    expect(states()).toEqual(["#1 failed/github_window_exceeded", "#11 completed_current", "#12 completed_current"]);
    world.fault = () => undefined;
    atHour(13.2);
    await review(4);
    expect(states()).toEqual(["#1 completed_current", "#11 completed_current", "#12 completed_current"]);
  });
  it("does not count tries while the cooldown is still running", async () => {
    const { world, client } = github();
    const { reconcile, review, states, atHour } = operations(client);
    world.fault = (route) => (route === newFile ? limited() : undefined);
    await reconcile(0);
    for (const run of [0, 1, 2]) await review(run);
    expect(states()).toEqual(["#1 partial/github_window_exceeded"]);
    atHour(1);
    await review(3);
    expect(states()).toEqual(["#1 failed/github_window_exceeded"]);
  });
  it("leaves the order of all other reviews alone and puts those that got nowhere last", async () => {
    const { world, client } = github();
    const { store, reconcile } = operations(client);
    world.others = [11, 12, 13, 14, 15];
    await reconcile(0);
    const id = (number: number) => store.jobs(repo, "pr").find((j) => j.number === number)!.id;
    store.set(id(1), "pending", "github_window_exceeded"); // Back after a rest.
    store.set(id(11), "partial", "github_window_exceeded");
    store.set(id(12), "partial", "github_cooldown");
    store.set(id(14), "pending", "retry_after_failure");
    store.set(id(15), "partial", "transient_failure");
    const claimed = Array.from({ length: 6 }, (_, i) => store.claim(repo, "pr", `worker ${i}`)?.number);
    expect(claimed).toEqual([12, 13, 14, 15, 11, 1]);
  });
  it("does not stop a review that finishes one call in every window", async () => {
    const { world, client } = github();
    const { model, reconcile, review, states } = operations(client);
    world.files = [file(`${"long line ".repeat(6000)}\n`)];
    await reconcile(0);
    let run = 0;
    for (; run < 20 && !states().includes("#1 completed_current"); run++) {
      const before = model.mock.calls.length;
      world.fault = () => (model.mock.calls.length > before ? limited() : undefined);
      await review(run);
      expect(model.mock.calls.length - before).toBeLessThanOrEqual(1);
      expect(states()).toEqual([expect.stringMatching(/^#1 (partial.github_window_exceeded|completed_current)$/)]);
    }
    const batchesReviewed = new Set(model.mock.calls.map((call) => (call as unknown[])[2])).size;
    expect(batchesReviewed).toBeGreaterThan(5);
    expect(model).toHaveBeenCalledTimes(batchesReviewed);
    expect(run).toBe(batchesReviewed + 1);
  });
  it.each([
    ["429", () => answer({}, 429)],
    ["403 without remaining requests", () => answer({}, 403, { "x-ratelimit-remaining": "0" })],
    ["403 with retry-after", () => answer({}, 403, { "retry-after": "30" })],
    ["403 that only says so", () => answer({ message: "You have exceeded a secondary rate limit." }, 403)],
  ])("on a file (%s) parks the PR until the next run", async (_name, limit) => {
    const { world, client } = github();
    const { store, reconcile, review, counts } = operations(client);
    world.fault = (route) => (route === newFile ? limit() : undefined);
    await reconcile(0);
    await review(0);
    expect(store.jobs(repo, "pr").map((j) => [j.state, j.reason])).toEqual([["partial", "github_window_exceeded"]]);
    world.fault = () => undefined;
    await reconcile(1);
    await review(1);
    expect(counts()).toEqual({ completed_current: 1 });
  });
  it.each([
    ["while they collect evidence", 1],
    ["between their model calls", 5],
  ])("stops three workers %s, and every PR finishes in the next run", async (_name, position) => {
    const { world, client } = github();
    const { reconcile, review, counts } = operations(client, "pr", 3);
    world.others = [11, 12];
    let reads = 0;
    world.fault = (route) =>
      route.endsWith("/reviews") && ++reads === position
        ? answer({}, 403, { "x-ratelimit-remaining": "0" })
        : undefined;
    await reconcile(0);
    await review(0);
    expect(counts()).toEqual({ partial: 3 });
    await reconcile(1);
    await review(1);
    expect(counts()).toEqual({ completed_current: 3 });
  });
  it("is not assumed for a token that may not read contents: one PR waits, and all finish once it may", async () => {
    const { world, client } = github();
    const { model, reconcile, review, counts } = operations(client);
    world.others = [11, 12];
    world.fault = (route) => (/^(compare|git)\//.test(route) ? noAccess() : undefined);
    await reconcile(0);
    await review(0);
    expect(counts()).toEqual({ partial: 1, pending: 2 });
    expect(model).not.toHaveBeenCalled();
    world.fault = () => undefined;
    await reconcile(1);
    await review(1);
    expect(counts()).toEqual({ completed_current: 3 });
  });
});

// The check the runner makes before every model call and before completion.
async function current(source: OperationsGitHub, before: Evidence) {
  try {
    const fresh = await source.get(repo, before.kind, before.number);
    return fresh.state === "open" && fingerprint(fresh) === fingerprint(before);
  } catch (error) {
    if (String(error).includes("identity mismatch")) return false;
    throw error;
  }
}
async function collected(kind: Kind, options?: { crossReference: boolean }) {
  const { world, client } = github(options);
  const source = client();
  const before = await source.get(repo, kind, kind === "pr" ? 1 : 2);
  expect(await current(source, before)).toBe(true);
  expect(await source.probe(before)).toBe(false);
  return { world, source, before };
}

describe("Real changes still end a finished review", () => {
  const changes: Change[] = [
    ["head id only", (w) => Object.assign(w.pull.head, { sha: sha("other head") })],
    ["base id only", (w) => Object.assign(w.pull.base, { sha: sha("other base") })],
    [
      "push to the PR",
      (w) => {
        Object.assign(w.pull, { updated_at: later });
        Object.assign(w.pull.head, { sha: sha("pushed") });
        Object.assign(w.files[0], { after: "newer\n", patch: "@@ -1 +1 @@\n-old\n+newer" });
        Object.assign(w, { ci: "pending" });
        w.timeline.push({ id: 12, event: "head_ref_force_pushed" });
      },
    ],
    ["file edited", (w) => Object.assign(w.files[0], { patch: "@@ -1 +1 @@\n-old\n+edited" })],
    ["file added", (w) => w.files.push({ ...w.files[0], path: "b.ts" })],
    ["file renamed", (w) => Object.assign(w.files[0], { path: "renamed.ts" })],
    ["comment edited", (w) => Object.assign(w.comments[0], { body: "edited" })],
    ["first comment deleted", (w) => w.comments.shift()],
    ["last comment deleted", (w) => w.comments.pop()],
    ["review added", (w) => w.reviews.push({ ...w.reviews[0], id: 22 })],
    ["approval dismissed", (w) => Object.assign(w.reviews[0], { state: "DISMISSED" })],
    ["CI status", (w) => Object.assign(w, { ci: "failure" })],
    ["closed", (w) => Object.assign(w.pull, { state: "closed", closed_at: later })],
    ["merged", (w) => Object.assign(w.pull, { state: "closed", closed_at: later, merged: true })],
    ["repository renamed", (w) => Object.assign(w.repository, { full_name: "example/renamed" })],
    ["the PR's own updated_at", (w) => Object.assign(w.pull, { updated_at: later })],
    ["a comment's own updated_at", (w) => Object.assign(w.comments[0], { updated_at: later })],
  ];
  it.each(changes)("PR: %s", async (_name, apply) => {
    const { world, source, before } = await collected("pr");
    apply(world);
    expect(await current(source, before)).toBe(false);
    expect(await source.probe(before)).toBe(true);
  });
  it("PR: another merge base for the same two commits", async () => {
    const { world, source, before } = await collected("pr");
    world.mergeBase = sha("other merge base");
    expect(await current(source, before)).toBe(false);
  });
  it.each<Change>([
    ["the issue's own updated_at", (w) => Object.assign(w.issue, { updated_at: later })],
    ["a comment's own updated_at", (w) => Object.assign(w.comments[0], { updated_at: later })],
    ["the cross-referenced issue's own updated_at", (w) => Object.assign(w.linkedIssue, { updated_at: later })],
  ])("issue: %s", async (_name, apply) => {
    const { world, source, before } = await collected("issue", { crossReference: true });
    apply(world);
    expect(await current(source, before)).toBe(false);
    expect(await source.probe(before)).toBe(true);
  });
  it.each<Change>([
    ["private", (w) => Object.assign(w.repository, { private: true })],
    ["archived", (w) => Object.assign(w.repository, { archived: true })],
    ["on another default branch", (w) => Object.assign(w.repository, { default_branch: "develop" })],
  ])("repository: now %s", async (_name, apply) => {
    const { world, source, before } = await collected("pr");
    apply(world);
    expect(await source.probe(before)).toBe(true);
  });
});
