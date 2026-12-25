import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubClient } from "../github.js";
import { applyLabelActions, type LabelAction } from "../labels.js";
import { runDupes, runDupesMulti, runVision } from "../pipeline.js";
import { VectorStore } from "../store.js";
import type { PipelineContext } from "../types.js";
import { createWriteGate } from "../write-gate.js";

interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  labels: string[];
  at: number;
}

/**
 * The parts of GitHub a label run touches, behind fetch so the real client and Octokit are under test.
 * Labels persist between runs. The filtered listing behaves as measured on a large public repo: it ignores
 * case but returns the stored spelling, mixes PRs with issues, and hands out cursor links while refusing
 * bare page numbers. It lists only open items unless asked for all.
 */
function fakeGitHub() {
  const items = new Map<number, { labels: string[]; closed: boolean }>();
  const seen: Seen[] = [];
  let inFlight = 0;

  const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json; charset=utf-8", "x-ratelimit-remaining": "4999", ...headers },
    });

  const list = (query: URLSearchParams) => {
    if (query.has("page") && !query.has("after")) return json({ message: "use cursor based pagination" }, 422);
    const asked = (query.get("labels") ?? "").toLowerCase().split(",");
    const matching = [...items]
      .filter(([, item]) => query.get("state") === "all" || !item.closed)
      .filter(([, item]) => asked.every((name) => item.labels.some((label) => label.toLowerCase() === name)))
      .sort(([a], [b]) => b - a);
    const start = Number(query.get("after") ?? 0);
    const end = start + Number(query.get("per_page") ?? 30);
    const page = matching.slice(start, end).map(([number, item]) => ({
      number,
      state: item.closed ? "closed" : "open",
      labels: item.labels.map((name) => ({ name })),
      ...(number % 2 === 0 ? { pull_request: {} } : {}),
    }));
    if (end >= matching.length) return json(page);
    const next = new URLSearchParams(query);
    next.set("after", String(end));
    next.set("page", String(Number(query.get("page") ?? 1) + 1));
    return json(page, 200, { link: `<https://api.github.com/repositories/1/issues?${next}>; rel="next"` });
  };

  const hub = {
    items,
    seen,
    json,
    list,
    latencyMs: 0,
    maxInFlight: 0,
    /** Lets a test answer a request itself. Return undefined to get the normal answer. */
    intercept: (_request: Seen): Response | undefined => undefined,

    put(numbers: number[], label: string, closed = false) {
      for (const number of numbers) {
        const item = items.get(number) ?? { labels: [], closed };
        item.labels.push(label);
        items.set(number, item);
      }
    },

    fetch: async (input: string | URL, init: { method: string; body?: string }) => {
      const url = new URL(input);
      const labels: string[] = init.body ? (JSON.parse(init.body).labels ?? []) : [];
      const request = { method: init.method, path: url.pathname, query: url.searchParams, labels, at: Date.now() };
      seen.push(request);
      hub.maxInFlight = Math.max(hub.maxInFlight, ++inFlight);
      if (hub.latencyMs > 0) await new Promise((r) => setTimeout(r, hub.latencyMs));
      inFlight--;

      const intercepted = hub.intercept(request);
      if (intercepted) return intercepted;
      if (request.method === "GET" && url.pathname.endsWith("/issues")) return list(url.searchParams);

      const target = url.pathname.match(/\/issues\/(\d+)\/labels(?:\/(.+))?$/);
      if (!target) return json({ name: "exists" });
      const item = items.get(Number(target[1])) ?? { labels: [], closed: false };
      items.set(Number(target[1]), item);
      const same = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();
      if (request.method === "DELETE") item.labels = item.labels.filter((l) => !same(decodeURIComponent(target[2]))(l));
      for (const label of labels) if (!item.labels.some(same(label))) item.labels.push(label);
      return json(item.labels.map((name) => ({ name })));
    },

    /** Every write so far, such as "#2 +a +b" or "#2 -a". */
    writes: () =>
      seen
        .filter((r) => r.method !== "GET" && r.path.includes("/issues/"))
        .map((r) => {
          const [, number, removed] = r.path.match(/\/issues\/(\d+)\/labels(?:\/(.+))?$/) ?? [];
          const change = removed ? `-${decodeURIComponent(removed)}` : r.labels.map((l) => `+${l}`).join(" ");
          return `#${number} ${change}`;
        }),

    /** The label asked for by every listing request so far. */
    listings: () => seen.filter((r) => r.path.endsWith("/issues")).map((r) => r.query.get("labels")),
  };
  return hub;
}

const add = (number: number, label: string): LabelAction => ({ number, action: "add", label, reason: "test" });
const remove = (number: number, label: string): LabelAction => ({ number, action: "remove", label, reason: "test" });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

let hub: ReturnType<typeof fakeGitHub>;

beforeEach(() => {
  vi.useFakeTimers();
  hub = fakeGitHub();
  vi.stubGlobal("fetch", hub.fetch);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Runs to the end on the fake clock, so pauses and retry waits cost no real time. */
async function settle<T>(work: Promise<T>): Promise<T> {
  let pending = true;
  const done = work.finally(() => {
    pending = false;
  });
  done.catch(() => {});
  while (pending) await vi.advanceTimersByTimeAsync(1000);
  return done;
}

function apply(actions: LabelAction[], gate = createWriteGate("apply")) {
  return settle(applyLabelActions(new GitHubClient("token", "o", "r", gate), actions));
}

describe("applyLabelActions", () => {
  it("returns actions without calling github in dry run mode", async () => {
    const mockGithub = {
      applyLabel: vi.fn(),
      removeLabel: vi.fn(),
    } as any;

    const actions: LabelAction[] = [
      { number: 1, action: "add", label: "test", reason: "test" },
      { number: 2, action: "remove", label: "test", reason: "test" },
    ];

    const result = await applyLabelActions(mockGithub, actions, true);
    expect(result).toEqual(actions);
    expect(mockGithub.applyLabel).not.toHaveBeenCalled();
    expect(mockGithub.removeLabel).not.toHaveBeenCalled();
  });

  it("sends nothing to github, not even a read, in dry run mode", async () => {
    await settle(applyLabelActions(new GitHubClient("token", "o", "r"), [add(1, "a")], true));
    expect(hub.seen).toEqual([]);
  });

  it("never writes through a dry-run gate", async () => {
    hub.put([1], "a");
    await apply([add(1, "a"), add(2, "a"), add(2, "b")], createWriteGate("dry-run"));
    expect(hub.writes()).toEqual([]);
  });

  it("sends nothing when every item already has its label", async () => {
    hub.put([1, 2], "aligned");
    hub.put([3], "drifting");
    const sent = await apply([add(1, "aligned"), add(3, "drifting"), add(2, "aligned")]);
    expect(hub.writes()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("sends only the labels that are missing", async () => {
    hub.put([1, 3], "aligned");
    const sent = await apply([add(1, "aligned"), add(2, "aligned"), add(3, "drifting")]);
    expect(hub.writes()).toEqual(["#2 +aligned", "#3 +drifting"]);
    expect(sent).toEqual([add(2, "aligned"), add(3, "drifting")]);
  });

  it("sends all labels of one item in one request, items in first-seen order", async () => {
    const actions = [add(7, "dup"), add(4, "dup"), add(9, "dup"), add(4, "top")];
    const sent = await apply(actions);
    expect(hub.writes()).toEqual(["#7 +dup", "#4 +dup +top", "#9 +dup"]);
    expect(sent).toHaveLength(4);
  });

  it("puts back a label that a person removed since the last run", async () => {
    const actions = range(1, 3).map((n) => add(n, "aligned"));
    await apply(actions);
    hub.items.get(2)!.labels = [];
    hub.seen.length = 0;
    await apply(actions);
    expect(hub.writes()).toEqual(["#2 +aligned"]);
  });

  it("treats names that differ only in case as the same label", async () => {
    hub.put([1], "Prism:Aligned");
    await apply([add(1, "prism:aligned"), add(2, "dup"), add(2, "DUP")]);
    expect(hub.writes()).toEqual(["#2 +dup"]);
  });

  it("sends a label whose name contains a comma, which the listing filter cannot ask for", async () => {
    hub.put([1], "size: s, m");
    hub.put([1], "aligned");
    await apply([add(1, "size: s, m"), add(1, "aligned")]);
    expect(hub.listings()).toEqual(["aligned"]);
    expect(hub.writes()).toEqual(["#1 +size: s, m"]);
  });

  it("reads every page of a label, open and closed items alike", async () => {
    hub.put(range(1, 120), "aligned", true);
    hub.put(range(121, 250), "aligned");
    await apply(range(1, 251).map((n) => add(n, "aligned")));
    expect(hub.listings()).toHaveLength(3);
    expect(hub.writes()).toEqual(["#251 +aligned"]);
  });

  it("stops reading once every wanted item is found", async () => {
    hub.put(range(1, 500), "aligned");
    await apply([add(500, "aligned"), add(450, "aligned")]);
    expect(hub.listings()).toHaveLength(1);
    expect(hub.writes()).toEqual([]);
  });

  it("gives up on a listing that costs more than it saves", async () => {
    hub.put(range(1000, 9999), "aligned");
    await apply(range(1, 20).map((n) => add(n, "aligned")));
    // 90 pages exist. Sending 20 labels is far cheaper than reading them all.
    expect(hub.listings().length).toBeLessThanOrEqual(2);
    expect(hub.writes()).toHaveLength(20);
  });

  it("keeps reading a long listing while its pages still find wanted items", async () => {
    hub.put(range(1, 3000), "aligned");
    await apply(range(1, 300).map((n) => add(n * 10, "aligned")));
    expect(hub.listings()).toHaveLength(30);
    expect(hub.writes()).toEqual([]);
  });

  it("does not trust a listed item that lacks the label", async () => {
    hub.intercept = (r) =>
      r.method === "GET"
        ? hub.json([
            { number: 1, labels: [{ name: "other" }] },
            { number: 2, labels: [] },
          ])
        : undefined;
    await apply([add(1, "aligned"), add(2, "aligned")]);
    expect(hub.writes()).toEqual(["#1 +aligned", "#2 +aligned"]);
  });

  it("sends the items a short page left out", async () => {
    hub.put(range(1, 150), "aligned");
    // The first page comes back with 3 of its 100 items but still links to the second.
    hub.intercept = (r) => {
      if (r.method !== "GET" || r.query.has("after")) return undefined;
      const full = hub.list(r.query);
      const labels = [{ name: "aligned" }];
      return hub.json(
        [150, 149, 148].map((number) => ({ number, labels })),
        200,
        {
          link: full.headers.get("link")!,
        },
      );
    };
    await apply(range(1, 150).map((n) => add(n, "aligned")));
    expect(hub.writes()).toEqual(range(51, 147).map((n) => `#${n} +aligned`));
  });

  it("ends when github keeps repeating one page, and sends what it never saw", async () => {
    hub.put(range(1, 150), "aligned");
    hub.intercept = (r) => {
      if (r.method !== "GET") return undefined;
      const first = new URLSearchParams(r.query);
      first.delete("after");
      first.delete("page");
      return hub.list(first);
    };
    await apply(range(1, 150).map((n) => add(n, "aligned")));
    expect(hub.writes()).toEqual(range(1, 50).map((n) => `#${n} +aligned`));
  });

  it("retries a failed page and carries on from it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    hub.put(range(1, 250), "aligned");
    const failures = [502, 429];
    hub.intercept = (r) =>
      r.query.get("after") === "100" && failures.length > 0
        ? hub.json({ message: "try again" }, failures.shift(), { "retry-after": "7" })
        : undefined;
    await apply(range(1, 250).map((n) => add(n, "aligned")));
    expect(hub.listings()).toHaveLength(5);
    expect(hub.writes()).toEqual([]);
  });

  it("waits for the hourly limit to reset when it runs out during the listing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    hub.put(range(1, 150), "aligned");
    const reset = Math.floor(Date.now() / 1000) + 600;
    hub.intercept = (r) => {
      if (r.query.has("after")) {
        return Date.now() / 1000 < reset ? hub.json({ message: "API rate limit exceeded" }, 403) : undefined;
      }
      const lastAllowed = hub.list(r.query);
      lastAllowed.headers.set("x-ratelimit-remaining", "0");
      lastAllowed.headers.set("x-ratelimit-reset", String(reset));
      return lastAllowed;
    };
    await apply(range(1, 150).map((n) => add(n, "aligned")));
    expect(hub.writes()).toEqual([]);
  });

  it("sends every label, with a warning, when github cannot list any", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    hub.put([1, 2], "aligned");
    hub.put([3], "drifting");
    hub.intercept = (r) => (r.method === "GET" ? hub.json({ message: "bad gateway" }, 502) : undefined);
    const actions = [add(1, "aligned"), add(2, "aligned"), add(3, "drifting")];
    const sent = await apply(actions);
    expect(hub.writes()).toEqual(["#1 +aligned", "#2 +aligned", "#3 +drifting"]);
    expect(sent).toEqual(actions);
    expect(warn.mock.calls.at(-1)?.[0]).toContain("bad gateway");
  });

  it("keeps what it read before and after a label whose listing fails halfway", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    hub.put([201], "off");
    hub.put(range(1, 120), "aligned");
    hub.put([202], "drifting");
    hub.intercept = (r) => (r.query.has("after") ? hub.json({ message: "bad gateway" }, 502) : undefined);
    await apply([add(201, "off"), ...range(1, 120).map((n) => add(n, "aligned")), add(202, "drifting")]);
    // "aligned" gets one good page, which holds #21 to #120, and five tries at the next.
    expect(hub.writes()).toEqual(range(1, 20).map((n) => `#${n} +aligned`));
    expect(hub.listings()).toEqual(["off", ...Array(6).fill("aligned"), "drifting"]);
  });

  it("stops asking once github refuses the token", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    hub.put([1], "aligned");
    hub.put([2], "drifting");
    hub.intercept = (r) => (r.method === "GET" ? hub.json({ message: "Resource not accessible" }, 403) : undefined);
    await apply([add(1, "aligned"), add(2, "drifting")]);
    expect(hub.listings()).toEqual(["aligned"]);
    expect(hub.writes()).toEqual(["#1 +aligned", "#2 +drifting"]);
  });

  it("writes one at a time, 200 ms after the previous answer, once the listing is done", async () => {
    hub.latencyMs = 300;
    const start = Date.now();
    await apply([add(1, "a"), add(2, "b"), add(3, "a")]);
    expect(hub.seen.map((r) => [r.method, r.at - start])).toEqual([
      ["GET", 0],
      ["GET", 300],
      ["POST", 600],
      ["POST", 1100],
      ["POST", 1600],
    ]);
    expect(hub.maxInFlight).toBe(1);
  });

  it("sends every removal, without asking what is there", async () => {
    await apply([remove(1, "a"), remove(2, "a")]);
    expect(hub.seen.map((r) => r.method)).toEqual(["DELETE", "DELETE"]);
    expect(hub.writes()).toEqual(["#1 -a", "#2 -a"]);
  });

  it("puts a label back when the same run removes it first", async () => {
    hub.put([1], "a");
    await apply([remove(1, "a"), add(1, "a")]);
    expect(hub.writes()).toEqual(["#1 -a", "#1 +a"]);
  });

  it("does not merge an add into a request from before a removal", async () => {
    await apply([add(1, "a"), remove(1, "b"), add(1, "b")]);
    expect(hub.writes()).toEqual(["#1 +a", "#1 -b", "#1 +b"]);
  });
});

describe("label summary", () => {
  let dir: string;
  let store: VectorStore;
  let lines: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-labels-"));
    store = new VectorStore(join(dir, "prism.db"), 4, "test-model");
    lines = [];
    vi.spyOn(console, "log").mockImplementation((line = "") => {
      lines.push(String(line));
    });
    writeFileSync(join(dir, "VISION.md"), "# Vision\n\nKeep the gateway stable and small.\n");
    for (const [repo, number] of [
      ["o/one", 1],
      ["o/one", 2],
      ["o/one", 3],
      ["o/two", 1],
    ] as const) {
      store.upsert({
        id: `${repo}:issue:${number}`,
        type: "issue",
        number,
        repo,
        title: "Gateway drops messages",
        bodySnippet: "Body",
        embedding: new Float32Array([1, 0, 0, 0]),
        metadata: { author: "alice", state: "open", labels: [] },
        createdAt: `2026-01-0${number}T00:00:00Z`,
        updatedAt: `2026-01-0${number}T00:00:00Z`,
      });
    }
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function context(): PipelineContext {
    return {
      config: {
        thresholds: { duplicate_similarity: 0.85, aligned: 0.65, drifting: 0.4 },
        labels: { duplicate: "dup", aligned: "aligned", drifting: "drifting", off_vision: "off", top_pick: "top" },
        cluster: { include_bot_authors: false, bot_authors: [] },
      },
      env: { GITHUB_TOKEN: "token" },
      owner: "o",
      repo: "one",
      repoFull: "o/one",
      github: new GitHubClient("token", "o", "one"),
      store,
      embedder: { dimensions: 4, embed: vi.fn(), embedBatch: async (t: string[]) => t.map(() => [1, 0, 0, 0]) },
    } as unknown as PipelineContext;
  }

  const summary = () => lines.filter((line) => /appl(y|ied) \d+ labels/i.test(line)).map((line) => line.trim());

  interface Case {
    command: string;
    run: (opts: { applyLabels?: boolean; dryRun?: boolean }) => Promise<unknown>;
    dry: string[];
    first: string[];
    again: string[];
  }

  it.each<Case>([
    {
      command: "vision",
      run: (opts) => runVision(context(), { ...opts, doc: join(dir, "VISION.md") }),
      dry: ["Would apply 3 labels"],
      first: ["Applied 3 labels, 0 already there"],
      again: ["Applied 0 labels, 3 already there"],
    },
    {
      command: "dupes",
      run: (opts) => runDupes(context(), opts),
      dry: ["Would apply 4 labels"],
      first: ["Applied 4 labels, 0 already there"],
      again: ["Applied 0 labels, 4 already there"],
    },
    {
      command: "dupes across repos",
      run: (opts) => runDupesMulti(context(), ["o/one", "o/two"], opts),
      dry: ["Would apply 4 labels on o/one", "Would apply 1 labels on o/two"],
      first: ["Applied 4 labels on o/one, 0 already there", "Applied 1 labels on o/two, 0 already there"],
      again: ["Applied 0 labels on o/one, 4 already there", "Applied 1 labels on o/two, 0 already there"],
    },
  ])("$command reports labels sent and labels already there", async ({ run, dry, first, again }) => {
    // The fake tracks items by number only. Answering for o/two here keeps it from sharing o/one's labels.
    hub.intercept = (r) => (r.path.startsWith("/repos/o/two/issues") ? hub.json([]) : undefined);

    await settle(run({ dryRun: true }));
    expect(summary()).toEqual(dry);
    expect(hub.writes()).toEqual([]);

    lines.length = 0;
    await settle(run({ applyLabels: true }));
    expect(summary()).toEqual(first);

    lines.length = 0;
    await settle(run({ applyLabels: true }));
    expect(summary()).toEqual(again);
  });
});
