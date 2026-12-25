import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScan } from "../pipeline.js";
import { VectorStore } from "../store.js";
import {
  badGateway,
  cutOff,
  DIMENSIONS,
  dropped,
  emptyAnswer,
  FakeGitHub,
  type FakeItem,
  type FakeRequest,
  partlyAnswered,
  REPO,
  refused200,
  refused403,
  scanContext,
} from "./fake-github.js";

const DAY = 24 * 3_600_000;

describe("repeat scan", () => {
  let dir: string;
  let store: VectorStore;
  let github: FakeGitHub;
  let sleeps: number[];
  let stderr: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-repeat-"));
    store = new VectorStore(join(dir, "prism.db"), DIMENSIONS, "test-model");
    github = new FakeGitHub();
    sleeps = [];
    stderr = "";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += chunk;
      return true;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Items one hour apart, oldest first. */
  function fill(prs: number, issues: number): { prs: FakeItem[]; issues: FakeItem[] } {
    const add = (kind: "PullRequest" | "Issue") => {
      github.now += 3_600_000;
      return github.add(kind);
    };
    return {
      issues: Array.from({ length: issues }, () => add("Issue")),
      prs: Array.from({ length: prs }, () => add("PullRequest")),
    };
  }

  async function scan(opts: Parameters<typeof runScan>[1] = {}, maxItems?: number) {
    github.requests = [];
    github.maxInFlight = 0;
    stderr = "";
    sleeps = [];
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
    const client = github.client(async (ms) => void sleeps.push(ms));
    try {
      await runScan(scanContext(store, client, maxItems), { ...opts, json: true });
    } finally {
      log.mockRestore();
    }
    const { newItems, skipped, total } = JSON.parse(lines.find((line) => line.startsWith("{"))!);
    return { newItems, skipped, total };
  }

  const row = (item: FakeItem) => store.getByNumber(REPO, item.node.number)!;
  const meta = (item: FakeItem) => row(item).metadata as Record<string, any>;
  const dropVector = (item: FakeItem) =>
    (store as any).db.prepare("DELETE FROM vec_items WHERE id = ?").run(row(item).id);
  const count = (kind: FakeRequest["kind"]) => github.requests.filter((r) => r.kind === kind).length;
  const askedIds = () => github.requests.filter((r) => r.kind === "nodes").flatMap((r) => r.variables.ids as string[]);
  const everything = () => JSON.stringify(store.getAllItems(REPO)) + store.getMeta(`scan_record:${REPO}`);

  describe("what it reads", () => {
    it("reads the newest page of each listing in full and refreshes every other open PR by id", async () => {
      const { prs } = fill(250, 150);
      await scan();
      expect([count("prs"), count("issues"), count("nodes")]).toEqual([3, 2, 0]);

      const counts = await scan();

      expect(counts).toEqual({ newItems: 0, skipped: 400, total: 400 });
      expect([count("prs"), count("issues"), count("nodes")]).toEqual([1, 1, 3]);
      const [refresh] = github.requests.filter((r) => r.kind === "nodes");
      expect(refresh.fields).not.toContain("body");
      expect(refresh.fields).not.toContain("files");
      // only the newest PR is inside the ten minute overlap, so only that one comes from the listing alone
      expect(new Set(askedIds())).toEqual(new Set(prs.slice(0, 249).map((p) => p.node.id)));
    });

    it("picks up CI, reviews, labels, closing refs and author of a PR that did not move", async () => {
      const { prs, issues } = fill(20, 3);
      prs[2].node.files = { totalCount: 1, nodes: [{ path: "src/a.test.ts" }] };
      await scan();
      const embeddingBefore = store.getEmbedding(row(prs[2]).id);
      github.updateSilently(prs[2], {
        statusCheckRollup: { state: "ERROR" },
        reviews: { totalCount: 4 },
        labels: { nodes: [{ name: "renamed" }] },
        closingIssuesReferences: {
          totalCount: 1,
          nodes: [{ number: issues[0].node.number, repository: { nameWithOwner: REPO } }],
        },
        author: { login: "renamed-bot", __typename: "Bot" },
      });

      expect(await scan()).toEqual({ newItems: 0, skipped: 23, total: 23 });

      expect(meta(prs[2])).toMatchObject({
        ciStatus: "failure",
        reviewCount: 4,
        labels: ["renamed"],
        closesIssues: [issues[0].node.number],
        author: "renamed-bot",
        authorIsBot: true,
        additions: prs[2].node.additions,
        hasTests: true,
        bodyLength: prs[2].node.body.length,
      });
      expect(store.getEmbedding(row(prs[2]).id)).toEqual(embeddingBefore);
    });

    it("embeds new and edited items", async () => {
      const { prs, issues } = fill(20, 20);
      await scan();
      github.now += DAY;
      github.update(prs[3], { title: "a new title" });
      github.update(issues[3], { body: "a new body" });
      const added = github.add("Issue");

      expect(await scan()).toEqual({ newItems: 3, skipped: 38, total: 41 });

      expect(row(prs[3]).title).toBe("a new title");
      expect(row(issues[3]).bodySnippet).toBe("a new body");
      expect(row(added).title).toBe(added.node.title);
    });

    it("stores new PRs in the order GitHub lists them, whatever updatedAt they report", async () => {
      fill(20, 1);
      await scan();
      github.now += DAY;
      const first = github.add("PullRequest");
      github.now += DAY;
      const second = github.add("PullRequest");
      github.now += DAY;
      github.updateInPlace(first);

      await scan();

      const stored = (store as any).db.prepare("SELECT number FROM items ORDER BY rowid DESC LIMIT 2").all();
      expect(stored.map((r: { number: number }) => r.number)).toEqual([first.node.number, second.node.number]);
    });

    it("reads a PR in full when it moved but kept its old place in the listing", async () => {
      const { prs } = fill(120, 1);
      await scan();
      github.now += DAY;
      github.updateInPlace(prs[2], { title: "moved in place" });

      expect(await scan()).toEqual({ newItems: 1, skipped: 120, total: 121 });
      expect(row(prs[2]).title).toBe("moved in place");

      // its row is now newer than everything listed, yet the listing still has it near the bottom
      github.updateSilently(prs[2], { reviews: { totalCount: 9 } });
      expect(await scan()).toEqual({ newItems: 0, skipped: 121, total: 121 });
      expect(meta(prs[2]).reviewCount).toBe(9);
    });

    it("reads a PR in full when only its head commit differs", async () => {
      const { prs } = fill(20, 1);
      await scan();
      github.updateSilently(prs[2], {
        headRefOid: "sha-late",
        additions: 777,
        files: { totalCount: 1, nodes: [{ path: "src/late.test.ts" }] },
      });

      await scan();

      expect(meta(prs[2])).toMatchObject({ headRefOid: "sha-late", additions: 777, hasTests: true });
    });

    it("does not start over when the newest items closed and nothing newer came", async () => {
      const { prs, issues } = fill(250, 150);
      await scan();
      github.close(prs.at(-1)!);
      github.close(issues.at(-1)!);
      await scan();
      await scan();
      expect([count("prs"), count("issues")]).toEqual([1, 1]);
    });

    it("finds an item that GitHub listed a few minutes late", async () => {
      fill(20, 20);
      await scan();
      github.now -= 5 * 60_000;
      const late = [github.add("PullRequest"), github.add("Issue")];

      expect(await scan()).toEqual({ newItems: 2, skipped: 40, total: 42 });
      for (const item of late) expect(row(item)).toBeDefined();
    });

    it("does not write over a row that another scan stored in the meantime", async () => {
      const { prs } = fill(20, 1);
      await scan();
      github.updateSilently(prs[2], { reviews: { totalCount: 3 } });
      const newer = { updatedAt: "2027-01-01T00:00:00Z", metadata: { ...meta(prs[2]), bodyLength: 999 } };
      github.intercept = (request) => {
        if (request.kind === "nodes")
          store.upsert({ ...row(prs[2]), ...newer, embedding: new Float32Array(DIMENSIONS).fill(1) });
      };

      await scan();

      expect(row(prs[2])).toMatchObject(newer);
    });

    it("finds what came in while a slow repeat scan was running", async () => {
      const { prs, issues } = fill(20, 20);
      await scan();
      github.now += DAY;
      dropVector(issues[2]);
      const late: FakeItem[] = [];
      github.intercept = (request) => {
        // the listing of that kind was answered before, so what is read by id can be newer than what the listing missed
        for (const item of [prs[2], issues[2]]) {
          if (!request.variables.ids?.includes(item.node.id) || late.some((l) => l.kind === item.kind)) continue;
          late.push(github.add(item.kind));
          github.now += 3_600_000;
          github.update(item, { title: "edited" });
        }
      };
      await scan();
      for (const item of [prs[2], issues[2]]) expect(row(item).title).toBe("edited");
      expect(late.map(row)).toEqual([undefined, undefined]);

      github.intercept = undefined;
      await scan();
      expect(late.map((item) => row(item)?.title)).toEqual(late.map((item) => item.node.title));
    });

    it("finds what changed while a slow scan was running", async () => {
      const { prs } = fill(250, 5);
      let opened: FakeItem | undefined;
      github.intercept = (request) => {
        github.now += 20 * 60_000;
        if (request.kind === "prs" && request.variables.cursor && !opened) {
          opened = github.add("PullRequest");
          github.now += 40 * 60_000;
          // a deep row that reports a time after the PR above was opened must not hide it from the next scan
          github.updateInPlace(prs[0], { title: "moved in place" });
        }
      };
      await scan();
      expect(row(opened!)).toBeUndefined();
      github.intercept = undefined;

      await scan();

      expect(row(opened!).title).toBe(opened!.node.title);
      expect(count("nodes")).toBeGreaterThan(0);
    });
  });

  describe("PRs that are no longer open", () => {
    it("leaves the row of a closed PR alone and does not ask for it again", async () => {
      const { prs } = fill(20, 1);
      await scan();
      const before = JSON.stringify(row(prs[4]));
      github.now += DAY;
      github.close(prs[4]);

      expect(await scan()).toEqual({ newItems: 0, skipped: 20, total: 20 });
      expect(askedIds()).toContain(prs[4].node.id);
      expect(JSON.stringify(row(prs[4]))).toBe(before);

      await scan();
      expect(askedIds()).not.toContain(prs[4].node.id);
      expect(askedIds()).toContain(prs[5].node.id);
    });

    it("brings a reopened PR back", async () => {
      const { prs } = fill(20, 1);
      await scan();
      github.now += DAY;
      github.close(prs[4]);
      await scan();
      github.now += DAY;
      github.reopen(prs[4]);

      expect(await scan()).toEqual({ newItems: 1, skipped: 20, total: 21 });
      // once something newer is on record it is one of the known open PRs again
      github.now += DAY;
      github.add("PullRequest");
      await scan();
      github.updateSilently(prs[4], { reviews: { totalCount: 2 } });
      await scan();
      expect(askedIds()).toContain(prs[4].node.id);
      expect(meta(prs[4]).reviewCount).toBe(2);
    });

    it("counts a PR that is reopened while the scan runs", async () => {
      const { prs } = fill(3, 0);
      github.add("PullRequest");
      await scan();
      github.close(prs[0]);
      github.close(prs[1]);
      github.now += DAY;
      github.intercept = (request) => {
        if (request.kind === "nodes" && prs[0].node.state === "CLOSED") github.reopen(prs[0]);
      };

      const { newItems, skipped, total } = await scan();

      expect(newItems).toBe(1);
      expect(total).toBe(newItems + skipped);
      expect(total).toBe(3);
    });

    it("treats a deleted PR as gone and keeps the rest of its batch", async () => {
      const { prs } = fill(20, 1);
      await scan();
      const before = JSON.stringify(row(prs[4]));
      github.remove(prs[4]);
      github.updateSilently(prs[5], { reviews: { totalCount: 3 } });

      expect(await scan()).toEqual({ newItems: 0, skipped: 20, total: 20 });
      expect(JSON.stringify(row(prs[4]))).toBe(before);
      expect(meta(prs[5]).reviewCount).toBe(3);

      await scan();
      expect(askedIds()).not.toContain(prs[4].node.id);
    });
  });

  describe("rows without a vector", () => {
    it("reads PRs and issues that lost their vector in full and embeds them", async () => {
      const { prs, issues } = fill(20, 20);
      await scan();
      const pr = store.getEmbedding(row(prs[3]).id);
      const issue = store.getEmbedding(row(issues[3]).id);
      dropVector(prs[3]);
      dropVector(issues[3]);

      expect(await scan()).toEqual({ newItems: 2, skipped: 38, total: 40 });

      expect(store.getEmbedding(row(prs[3]).id)).toEqual(pr);
      expect(store.getEmbedding(row(issues[3]).id)).toEqual(issue);
    });

    it("does not take over the new number of an issue that moved to another repository", async () => {
      const { issues } = fill(5, 20);
      await scan();
      const before = JSON.stringify(row(issues[3]));
      dropVector(issues[3]);
      github.updateSilently(issues[3], { number: 7001 });

      await scan();

      expect(store.getByNumber(REPO, 7001)).toBeUndefined();
      expect(JSON.stringify(store.getItem("owner/repo:issue:4"))).toBe(before);
    });

    it("tries an open issue again when an earlier scan ended without a vector for it", async () => {
      const { issues } = fill(5, 20);
      const upsert = store.upsert.bind(store);
      store.upsert = (item) => {
        upsert(item);
        if (item.number === issues[3].node.number) dropVector(issues[3]);
      };
      await scan();
      await scan();
      expect(askedIds()).toContain(issues[3].node.id);

      store.upsert = upsert;
      expect(await scan()).toEqual({ newItems: 1, skipped: 24, total: 25 });
      expect(store.getEmbedding(row(issues[3]).id)).toBeDefined();
    });

    it("asks once for an issue that turns out to be closed", async () => {
      const { issues } = fill(5, 20);
      await scan();
      github.now += DAY;
      github.close(issues[3]);
      dropVector(issues[3]);

      expect(await scan()).toEqual({ newItems: 0, skipped: 24, total: 24 });
      expect(askedIds()).toContain(issues[3].node.id);

      await scan();
      expect(askedIds()).not.toContain(issues[3].node.id);
    });
  });

  describe("max_prs", () => {
    it("refreshes no more than max_prs PRs, newest first, and counts like a full pass", async () => {
      const { prs, issues } = fill(30, 30);
      await scan({}, 20);
      github.now += DAY;
      const added = [github.add("PullRequest"), github.add("PullRequest")];
      for (const pr of prs) github.updateSilently(pr, { reviews: { totalCount: 7 } });

      expect(await scan({}, 20)).toEqual({ newItems: 2, skipped: 38, total: 40 });

      expect(row(added[1])).toBeDefined();
      // 18 old PRs still fit under the two new ones; the two pushed out are no longer in view
      expect(meta(prs[12]).reviewCount).toBe(7);
      expect(meta(prs[11]).reviewCount).toBe(0);
      expect(row(issues[9])).toBeUndefined();
    });

    it("drops the PR whose place is past max_prs, even if it reports a newer updatedAt", async () => {
      const { prs } = fill(20, 1);
      await scan({}, 20);
      github.now += DAY;
      github.updateInPlace(prs[0], { title: "edited" });
      github.add("PullRequest");

      expect(await scan({}, 20)).toEqual({ newItems: 1, skipped: 20, total: 21 });
      // a full pass would not reach it either
      expect(row(prs[0]).title).toBe("PullRequest 2");
    });
  });

  describe("when GitHub misbehaves", () => {
    it("never has more than four requests in flight", async () => {
      fill(500, 5);
      await scan();
      expect(github.maxInFlight).toBe(1);
      await scan();
      expect(github.maxInFlight).toBe(4);
    });

    it("halves the batch after a server error and still refreshes every PR", async () => {
      const { prs } = fill(300, 1);
      await scan();
      for (const pr of prs) github.updateSilently(pr, { reviews: { totalCount: 5 } });
      let failed = 0;
      github.intercept = (request) => (request.kind === "nodes" && failed++ < 2 ? badGateway() : undefined);

      await scan();

      const sizes = github.requests.filter((r) => r.kind === "nodes").map((r) => r.variables.ids.length);
      expect(sizes.slice(0, 2)).toEqual([100, 100]);
      expect(sizes.filter((n) => n === 50).length).toBeGreaterThanOrEqual(2);
      expect(prs.every((pr) => meta(pr).reviewCount === 5)).toBe(true);
      expect(sleeps).toEqual([5000, 5000]);
    });

    it.each([
      ["403", refused403],
      ["200 with an error", refused200],
    ])("waits as told after a %s refusal and goes on one request at a time", async (_name, refused) => {
      const { prs } = fill(500, 1);
      await scan();
      for (const pr of prs) github.updateSilently(pr, { reviews: { totalCount: 5 } });
      const inFlightAfterwards: number[] = [];
      let refusedOnce = false;
      github.intercept = (request) => {
        if (refusedOnce) inFlightAfterwards.push(github.inFlight);
        if (request.kind !== "nodes" || refusedOnce) return;
        refusedOnce = true;
        return refused(42);
      };

      await scan();

      expect(sleeps).toEqual([42_000]);
      // up to three others were already on their way when the refusal came
      expect(inFlightAfterwards.length).toBeGreaterThanOrEqual(6);
      expect(inFlightAfterwards.slice(3)).toEqual(inFlightAfterwards.slice(3).map(() => 1));
      expect(prs.every((pr) => meta(pr).reviewCount === 5)).toBe(true);
    });

    it("asks for less when a query went over GitHub's resource limits and only part of it came back", async () => {
      const { prs } = fill(300, 1);
      await scan();
      for (const pr of prs) github.updateSilently(pr, { reviews: { totalCount: 5 } });
      let failed = false;
      github.intercept = (request) => {
        if (request.kind !== "nodes" || failed) return;
        failed = true;
        return partlyAnswered();
      };

      await scan();

      expect(github.requests.filter((r) => r.kind === "nodes").map((r) => r.variables.ids.length)).toContain(50);
      expect(prs.every((pr) => meta(pr).reviewCount === 5)).toBe(true);
    });

    it("asks for a page of a full pass again, half as large, when it came back empty", async () => {
      fill(250, 5);
      let emptied = false;
      github.intercept = (request) => {
        if (request.kind !== "prs" || !request.variables.cursor || emptied) return;
        emptied = true;
        return emptyAnswer();
      };

      expect(await scan()).toEqual({ newItems: 255, skipped: 0, total: 255 });

      const pages = github.requests.filter((r) => r.kind === "prs").map((r) => r.variables.pageSize);
      expect(pages).toEqual([100, 100, 50, 50, 50]);
      expect(sleeps).toEqual([5000]);
    });

    it("asks for a batch by id again, half as large, when it came back empty", async () => {
      const { prs } = fill(150, 1);
      await scan();
      for (const pr of prs) github.updateSilently(pr, { reviews: { totalCount: 5 } });
      let emptied = false;
      github.intercept = (request) => {
        if (request.kind !== "nodes" || emptied) return;
        emptied = true;
        return emptyAnswer();
      };

      await scan();

      const batches = github.requests.filter((r) => r.kind === "nodes").map((r) => r.variables.ids.length);
      expect(batches.sort((a, b) => b - a)).toEqual([100, 50, 50, 49]);
      expect(prs.every((pr) => meta(pr).reviewCount === 5)).toBe(true);
      expect(sleeps).toEqual([5000]);
    });

    it("retries an answer that was cut off on the way", async () => {
      const { prs } = fill(20, 1);
      await scan();
      github.updateSilently(prs[2], { reviews: { totalCount: 5 } });
      let cut = false;
      github.intercept = (request) => {
        if (request.kind !== "nodes" || cut) return;
        cut = true;
        return cutOff();
      };

      await scan();

      expect(meta(prs[2]).reviewCount).toBe(5);
      expect(sleeps).toEqual([5000]);
    });

    it("changes nothing when a request keeps failing", async () => {
      const { prs, issues } = fill(300, 20);
      await scan();
      github.now += DAY;
      for (const pr of prs) github.updateSilently(pr, { reviews: { totalCount: 5 } });
      github.update(issues[1], { title: "edited" });
      const before = everything();
      github.intercept = (_request, n) => {
        if (n > 3) throw dropped();
      };

      await expect(scan()).rejects.toThrow("other side closed");
      expect(everything()).toBe(before);

      github.intercept = undefined;
      expect(await scan()).toEqual({ newItems: 1, skipped: 319, total: 320 });
      expect(prs.every((pr) => meta(pr).reviewCount === 5)).toBe(true);
    });

    it("fails on any other GraphQL error, even next to usable data", async () => {
      fill(20, 1);
      await scan();
      const before = everything();
      github.intercept = (request) => {
        if (request.kind !== "nodes") return;
        const nodes = request.variables.ids.map(() => null);
        const errors = [
          { type: "NOT_FOUND", path: ["nodes", 0], message: "gone" },
          { type: "FORBIDDEN", path: ["nodes", 1], message: "Resource not accessible" },
        ];
        return new Response(JSON.stringify({ data: { nodes }, errors }), {
          headers: { "content-type": "application/json" },
        });
      };

      await expect(scan()).rejects.toThrow("Resource not accessible");
      expect(everything()).toBe(before);
    });
  });

  describe("when a full pass runs instead", () => {
    const isFull = () => count("nodes") === 0 && count("prs") === 2;

    it("on a database no scan of this version has finished", async () => {
      fill(120, 1);
      await scan();
      (store as any).db.prepare("DELETE FROM prism_meta WHERE key LIKE 'scan_record%'").run();

      await scan();
      expect(isFull()).toBe(true);
      expect(stderr).toMatch(/full pass/i);
      await scan();
      expect(isFull()).toBe(false);
    });

    it("with --full", async () => {
      const { issues } = fill(120, 5);
      await scan();
      github.updateSilently(issues[0], { labels: { nodes: [{ name: "renamed" }] } });

      // the accepted difference: an issue that did not move is not read again until the next full pass
      await scan();
      expect(meta(issues[0]).labels).toEqual(["triage"]);
      await scan({ full: true });
      expect(isFull()).toBe(true);
      expect(meta(issues[0]).labels).toEqual(["renamed"]);
    });

    it("when max_prs changed", async () => {
      fill(120, 1);
      await scan({}, 5000);
      await scan({}, 6000);
      expect(isFull()).toBe(true);
      expect(stderr).toContain("max_prs");
      await scan({}, 6000);
      expect(isFull()).toBe(false);
    });

    it("when the last one is more than seven days old, however many repeat scans ran since", async () => {
      vi.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z"), toFake: ["Date"] });
      fill(120, 1);
      await scan();
      vi.setSystemTime(new Date("2026-12-07T23:00:00Z"));
      await scan();
      expect(isFull()).toBe(false);
      vi.setSystemTime(new Date("2026-12-08T01:00:00Z"));
      await scan();
      expect(isFull()).toBe(true);
      expect(stderr).toContain("7 days");
    });

    it.each(["nodeId", "headRefOid"])("when an open PR is stored without its %s", async (field) => {
      const { prs } = fill(120, 1);
      await scan();
      const stored = row(prs[3]);
      store.refreshMetadata(stored.id, { ...stored.metadata, [field]: undefined });

      await scan();
      expect(isFull()).toBe(true);
      expect(meta(prs[3])[field]).toBeDefined();
    });

    it.each(["not json", "{}", '{"version":1,"openPRs":"all"}', "null"])("when the record reads %s", async (broken) => {
      fill(120, 1);
      await scan();
      store.setMeta(`scan_record:${REPO}`, broken);
      await scan();
      expect(isFull()).toBe(true);
      await scan();
      expect(isFull()).toBe(false);
    });

    it("after a --rest scan, which stores bots under another name", async () => {
      const { prs, issues } = fill(120, 5);
      github.updateSilently(issues[0], { author: { login: "helper", __typename: "Bot" } });
      await scan();
      await scan({ useRest: true });
      expect(github.requests.every((r) => r.kind === "rest")).toBe(true);
      expect(meta(issues[0]).author).toBe("helper[bot]");
      expect(meta(prs[0]).ciStatus).toBeUndefined();

      await scan();
      expect(isFull()).toBe(true);
      expect(meta(issues[0]).author).toBe("helper");
      expect(meta(prs[0]).ciStatus).toBe("pending");
      await scan();
      expect(isFull()).toBe(false);
    });

    it.each([{ since: "7d" }, { state: "all" }])("with %o, which leaves the record as it was", async (opts) => {
      fill(120, 1);
      await scan();
      const record = store.getMeta(`scan_record:${REPO}`);

      await scan(opts);
      expect(count("nodes")).toBe(0);
      expect(stderr).not.toMatch(/full pass/i);
      expect(store.getMeta(`scan_record:${REPO}`)).toBe(record);

      await scan();
      expect(isFull()).toBe(false);
    });
  });

  it("does not move the record when storing fails half way", async () => {
    const { prs, issues } = fill(20, 20);
    await scan();
    const record = store.getMeta(`scan_record:${REPO}`);
    github.now += DAY;
    for (const item of [...prs.slice(0, 5), ...issues.slice(0, 5)]) github.update(item, { title: "edited" });
    const upsert = store.upsert.bind(store);
    let stored = 0;
    const spy = vi.spyOn(store, "upsert").mockImplementation((item) => {
      if (stored++ === 3) throw new Error("killed");
      upsert(item);
    });
    await expect(scan()).rejects.toThrow("killed");
    expect(store.getMeta(`scan_record:${REPO}`)).toBe(record);
    spy.mockRestore();

    expect(await scan()).toEqual({ newItems: 7, skipped: 33, total: 40 });
    expect([...prs, ...issues].filter((item) => row(item).title === "edited")).toHaveLength(10);
  });
});
