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
  json,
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
  let whileEmbedding: (() => void) | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-repeat-"));
    store = new VectorStore(join(dir, "prism.db"), DIMENSIONS, "test-model");
    github = new FakeGitHub();
    sleeps = [];
    stderr = "";
    whileEmbedding = undefined;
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
    const ctx = scanContext(store, client, maxItems);
    const { embedBatch } = ctx.embedder;
    ctx.embedder.embedBatch = async (texts) => {
      whileEmbedding?.();
      return embedBatch(texts);
    };
    try {
      await runScan(ctx, { ...opts, json: true });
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
      expect([count("prs"), count("issues"), count("nodes")]).toEqual([1, 1, 4]);
      const [refresh] = github.requests.filter((r) => String(r.variables.ids).startsWith("PullRequest"));
      expect(refresh.fields).not.toContain("body");
      expect(refresh.fields).not.toContain("files");
      // only the newest PR is inside the ten minute overlap, so only that one comes from the listing alone
      const [askedPRs, askedIssues] = ["PullRequest", "Issue"].map((kind) =>
        askedIds().filter((id) => id.startsWith(kind)),
      );
      expect(new Set(askedPRs)).toEqual(new Set(prs.slice(0, 249).map((p) => p.node.id)));
      // the spot check
      expect(new Set(askedIssues).size).toBe(100);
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
    });

    it("finds a PR again that was hidden for a while, although its update time did not change", async () => {
      const { prs } = fill(20, 1);
      await scan();
      github.remove(prs[4]);
      await scan();
      await scan();
      github.items.set(prs[4].node.id, prs[4]);
      github.updateSilently(prs[4], { reviews: { totalCount: 2 } });

      expect(await scan()).toEqual({ newItems: 0, skipped: 21, total: 21 });
      expect(meta(prs[4]).reviewCount).toBe(2);
    });
  });

  describe("the spot check of issues", () => {
    /** Changes an issue in the past, so that the listing had every chance to return it, and leaves it out of there. */
    const changeUnlisted = (issue: FakeItem) => {
      const { now } = github;
      github.now -= DAY / 2;
      github.updateInPlace(issue, { title: `edited ${issue.node.number}` });
      github.now = now;
    };

    it("stores a changed issue that the list left out, and trusts the list further", async () => {
      const { issues } = fill(1, 80);
      await scan();
      github.now += DAY;
      github.add("Issue");
      changeUnlisted(issues[7]);

      expect(await scan()).toEqual({ newItems: 2, skipped: 80, total: 82 });

      expect(row(issues[7]).title).toBe(`edited ${issues[7].node.number}`);
      await scan();
      expect(stderr).not.toContain("Full pass");
    });

    it("has everything read again when several are missing from the list", async () => {
      const { issues } = fill(1, 80);
      await scan();
      github.now += DAY;
      github.add("Issue");
      for (const issue of issues.slice(10, 14)) changeUnlisted(issue);

      await scan();
      expect(stderr).toContain("4 of 79 issues checked at random had changed without being in GitHub's list");
      await scan();
      expect(stderr).toContain("Full pass");
      await scan();
      expect(stderr).not.toContain("Full pass");
    });

    it("is not alarmed by issues that closed, were deleted, or change while it runs", async () => {
      const { issues } = fill(1, 80);
      await scan();
      github.now += DAY;
      const last = github.add("Issue");
      for (const issue of issues.slice(0, 10)) github.close(issue);
      for (const issue of issues.slice(10, 20)) github.items.delete(issue.node.id);
      github.update(last);
      github.now += 1000;
      for (const issue of issues.slice(20, 30)) github.updateInPlace(issue, { title: "just now" });

      expect(await scan()).toMatchObject({ newItems: 1 });
      expect(stderr).not.toContain("checked at random");
      await scan();
      expect(stderr).not.toContain("Full pass");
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

    it("gets to every open issue without a vector, also when there are more than max_prs rows to ask for", async () => {
      const { issues } = fill(1, 20);
      await scan({}, 20);
      github.now += DAY;
      for (const issue of issues.slice(10)) github.close(issue);
      for (let i = 0; i < 10; i++) github.add("Issue");
      await scan({}, 20);
      // what `prism re-embed` of another repo in the same database does
      (store as any).db.prepare("DELETE FROM vec_items").run();

      await scan({}, 20);
      await scan({}, 20);

      const open = github.list("Issue");
      expect(open).toHaveLength(20);
      expect(open.filter((issue) => !store.getEmbedding(row(issue).id))).toEqual([]);
      expect(await scan({}, 20)).toMatchObject({ newItems: 0 });
      // the spot check, of issues that have a vector
      expect(new Set(askedIds())).toEqual(new Set(issues.slice(0, 10).map((issue) => issue.node.id)));
    });

    it("asks once for an issue that turns out to be closed", async () => {
      const { issues } = fill(5, 20);
      await scan();
      github.now += DAY;
      github.close(issues[3]);
      dropVector(issues[3]);

      expect(await scan()).toEqual({ newItems: 0, skipped: 24, total: 24 });
      expect(askedIds()).toContain(issues[3].node.id);

      for (let i = 0; i < 2; i++) {
        await scan();
        expect(askedIds()).not.toContain(issues[3].node.id);
      }
    });

    it("asks again for an issue that was closed, came back and could not be embedded", async () => {
      const { issues } = fill(5, 20);
      await scan();
      github.now += DAY;
      github.close(issues[3]);
      dropVector(issues[3]);
      await scan();
      github.now += DAY;
      github.reopen(issues[3]);
      // a later one, so that the next scan does not list the first again
      github.now += DAY;
      github.update(issues[5]);
      const upsert = store.upsert.bind(store);
      const spy = vi.spyOn(store, "upsert").mockImplementation((item) => {
        upsert(item);
        if (item.number === issues[3].node.number) dropVector(issues[3]);
      });
      await scan();
      spy.mockRestore();
      expect(store.getEmbedding(row(issues[3]).id)).toBeUndefined();

      expect((await scan()).newItems).toBe(1);
      expect(askedIds()).toContain(issues[3].node.id);
      expect(store.getEmbedding(row(issues[3]).id)).toBeDefined();
    });

    it("asks again for an issue that GitHub did not find", async () => {
      const { issues } = fill(5, 20);
      await scan();
      dropVector(issues[3]);
      github.remove(issues[3]);
      expect((await scan()).newItems).toBe(0);
      github.items.set(issues[3].node.id, issues[3]);

      expect((await scan()).newItems).toBe(1);
      expect(store.getEmbedding(row(issues[3]).id)).toBeDefined();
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

  describe("when GitHub leaves something out", () => {
    const rows = (type: "pr" | "issue") => store.getAllItems(REPO).filter((item) => item.type === type).length;
    const hasRecord = () => JSON.parse(store.getMeta(`scan_record:${REPO}`) ?? "null")?.openPRs !== undefined;

    /** Reworks the first answer to a request that fits. */
    function tamper(fits: (request: FakeRequest) => boolean, rework: (body: any, request: FakeRequest) => void) {
      let done = false;
      github.intercept = async (request, _count, answer) => {
        if (done || !fits(request)) return;
        done = true;
        const body = await answer().json();
        rework(body, request);
        return json(body);
      };
    }

    const lists = [
      ["prs", "pullRequests"],
      ["issues", "issues"],
    ] as const;
    type Gap = [name: string, page: 1 | 2, returned: number, rework: (list: any, request: FakeRequest) => void];
    const gaps: Gap[] = [
      [
        "a first page without rows",
        1,
        0,
        (list) => Object.assign(list, { nodes: [], pageInfo: { hasNextPage: false } }),
      ],
      ["a second page without rows", 2, 100, (list) => Object.assign(list, { nodes: [] })],
      ["no cursor for the third page", 2, 200, (list) => Object.assign(list.pageInfo, { endCursor: null })],
      ["the same cursor twice", 2, 200, (list, r) => Object.assign(list.pageInfo, { endCursor: r.variables.cursor })],
    ];
    it.each(
      lists.flatMap(([kind, field]) => gaps.map((gap) => [kind, gap[0], field, gap[1], gap[2], gap[3]] as const)),
    )("stores what it got but builds nothing on it (%s: %s)", async (kind, _name, field, page, returned, rework) => {
      fill(250, 250);
      tamper(
        (r) => r.kind === kind && (r.variables.cursor === null) === (page === 1),
        (body, r) => rework(body.data.repository[field], r),
      );

      expect(await scan()).toEqual({ newItems: 250 + returned, skipped: 0, total: 250 + returned });
      expect(stderr).toMatch(/ended early.* reads everything again/);
      expect(hasRecord()).toBe(false);

      await scan();
      expect(count("nodes")).toBe(0);
      expect([rows("pr"), rows("issue")]).toEqual([250, 250]);
      expect(stderr).not.toContain("ended early");
      await scan();
      expect(count("nodes")).toBeGreaterThan(0);
    });

    it("accepts a last page that is empty because its items closed", async () => {
      const { prs } = fill(101, 1);
      github.intercept = (request) => {
        if (request.kind === "prs" && request.variables.cursor) github.close(prs[0]);
      };
      await scan();
      expect(count("prs")).toBe(2);
      expect(stderr).not.toContain("ended early");
      expect(hasRecord()).toBe(true);
    });

    it("does the same when the list of new PRs of a repeat scan ends early", async () => {
      fill(20, 1);
      await scan();
      const added = Array.from({ length: 150 }, () => {
        github.now += 60_000;
        return github.add("PullRequest");
      });
      tamper(
        (r) => r.kind === "prs" && r.variables.cursor !== null,
        (body) => Object.assign(body.data.repository.pullRequests, { nodes: [] }),
      );

      // the 50 PRs without a row are not among the unchanged ones
      expect(await scan()).toEqual({ newItems: 100, skipped: 21, total: 121 });
      expect(stderr).toMatch(/ended early.* reads everything again/);

      await scan();
      expect(added.filter((pr) => !row(pr))).toEqual([]);
    });

    const isOpen = (id: string) => github.items.get(id)?.node.state === "OPEN";
    /** GitHub claims not to know any PR of the first batch of open ones that is asked for by id. */
    const loseBatch = () =>
      tamper(
        (r) => r.kind === "nodes" && r.variables.ids.every(isOpen),
        (body, r) => {
          body.data.nodes = r.variables.ids.map(() => null);
          body.errors = r.variables.ids.map((_: string, i: number) => ({ type: "NOT_FOUND", path: ["nodes", i] }));
        },
      );

    it.each([
      5000, 200,
    ])("notices a batch of known PRs that wrongly came back as not found (max_prs %i)", async (cap) => {
      const { prs } = fill(250, 5);
      const inRange = prs.slice(-cap);
      await scan({}, cap);
      loseBatch();

      const found = inRange.length - 100 + 5;
      expect(await scan({}, cap)).toEqual({ newItems: 0, skipped: found, total: found });
      expect(stderr).toMatch(/100 open PRs.* reads everything again/);

      for (const pr of prs) github.updateSilently(pr, { statusCheckRollup: { state: "FAILURE" } });
      await scan({}, cap);
      expect(inRange.filter((pr) => meta(pr).ciStatus !== "failure")).toEqual([]);
    });

    it.each([
      ["an open one changed after them", 0, 100],
      ["no open one changed", 130, 49],
    ])("does not let PRs that closed before the scan make up for missing ones (%s)", async (_name, from, lost) => {
      const { prs } = fill(250, 5);
      await scan();
      github.now += DAY;
      for (const pr of prs.slice(from, from + 120)) github.close(pr);
      github.now += DAY;
      if (from === 0) github.update(prs[249], { title: "later" });
      loseBatch();
      await scan();
      expect(stderr).toMatch(new RegExp(`${lost} open PRs.* reads everything again`));
    });

    it("counts a PR once that the list returned and the lookup by id did not", async () => {
      const { prs } = fill(20, 1);
      await scan();
      for (const pr of [prs[4], prs[5]]) {
        github.now += DAY;
        github.update(pr);
      }
      tamper(
        (r) => r.kind === "nodes",
        (body, r) => {
          const i = r.variables.ids.indexOf(prs[4].node.id);
          body.data.nodes[i] = null;
          body.errors = [{ type: "NOT_FOUND", path: ["nodes", i] }];
        },
      );
      await scan();

      expect(await scan()).toEqual({ newItems: 0, skipped: 21, total: 21 });
      expect(askedIds().filter((id) => id === prs[4].node.id)).toHaveLength(1);
    });

    it("notices a full pass that ends far below GitHub's own count", async () => {
      fill(250, 5);
      tamper(
        (r) => r.kind === "prs",
        (body) => Object.assign(body.data.repository.pullRequests.pageInfo, { hasNextPage: false }),
      );
      expect(await scan()).toEqual({ newItems: 105, skipped: 0, total: 105 });
      expect(stderr).toMatch(/150 open PRs.* reads everything again/);
      await scan();
      expect(rows("pr")).toBe(250);
      await scan();
      expect(count("nodes")).toBeGreaterThan(0);
    });

    it("is not alarmed by a few PRs that move while a full pass runs", { timeout: 20_000 }, async () => {
      const { prs } = fill(600, 1);
      github.intercept = (request) => {
        if (request.kind !== "prs" || !request.variables.cursor || prs[0].node.title === "moved") return;
        github.now += DAY;
        for (const pr of prs.slice(0, 6)) github.update(pr, { title: "moved" });
      };
      expect((await scan()).newItems).toBe(595);
      expect(hasRecord()).toBe(true);

      expect((await scan()).newItems).toBe(6);
      expect(count("nodes")).toBeGreaterThan(0);
      expect(hasRecord()).toBe(true);
      expect(prs.slice(0, 6).map((pr) => row(pr).title)).toEqual(Array(6).fill("moved"));
    });

    it("leaves a small gap of a full pass to the next scan, which knows better", { timeout: 20_000 }, async () => {
      fill(606, 1);
      tamper(
        (r) => r.kind === "prs" && count("prs") === 6,
        (body) => Object.assign(body.data.repository.pullRequests.pageInfo, { hasNextPage: false }),
      );
      expect((await scan()).newItems).toBe(601);
      expect(hasRecord()).toBe(true);
      await scan();
      expect(stderr).toMatch(/6 open PRs.* reads everything again/);
      await scan();
      expect(rows("pr")).toBe(606);
    });

    it("gets used to PRs that GitHub always counts and never lists", async () => {
      const { prs } = fill(250, 5);
      let neverListed = 40;
      github.intercept = async (request, _count, answer) => {
        if (request.kind !== "prs") return;
        const body = await answer().json();
        body.data.repository.pullRequests.totalCount += neverListed;
        return json(body);
      };
      await scan();
      expect(hasRecord()).toBe(false);
      for (const opts of [{}, { full: true }, { useRest: true }, {}]) {
        await scan(opts);
        expect(stderr).not.toContain("reads everything again");
        if (!opts.useRest) expect(stderr).toMatch(/40 more open PRs than it returned.* due a day after/);
      }
      for (let i = 0; i < 3; i++) {
        github.now += DAY;
        github.close(prs[i]);
        github.add("PullRequest");
        await scan();
        expect(count("nodes")).toBeGreaterThan(0);
        expect(stderr).not.toContain("reads everything again");
      }
      // once GitHub stops counting them, another 40 are news again
      neverListed = 0;
      await scan();
      neverListed = 40;
      await scan();
      expect(stderr).toMatch(/40 open PRs.* reads everything again/);
    });

    it.each([
      [40, 0.9, 0],
      [40, 1.1, 3],
      [0, 1.1, 0],
    ])("with %i PRs that GitHub never lists, reads everything again after a day (%d days later)", async (neverListed, days, listPages) => {
      vi.useFakeTimers({ now: new Date("2026-12-24T18:00:00Z"), toFake: ["Date"] });
      fill(250, 5);
      github.intercept = async (request, _count, answer) => {
        if (request.kind !== "prs") return;
        const body = await answer().json();
        body.data.repository.pullRequests.totalCount += neverListed;
        return json(body);
      };
      await scan();
      await scan({ full: true });
      vi.setSystemTime(Date.now() + days * DAY);

      await scan();

      if (listPages > 0) {
        expect([count("prs"), count("nodes")]).toEqual([listPages, 0]);
        expect(stderr).toMatch(/none in the last day/);
      } else expect(count("nodes")).toBeGreaterThan(0);
    });

    it("does not take PRs that close while it runs for missing ones", async () => {
      const { prs } = fill(250, 5);
      await scan();
      github.now += DAY;
      github.intercept = (request) => {
        if (request.kind !== "nodes" || prs[0].node.state === "CLOSED") return;
        for (const pr of prs.slice(0, 40)) github.close(pr);
      };
      expect(await scan()).toEqual({ newItems: 0, skipped: 215, total: 215 });
      expect(hasRecord()).toBe(true);
    });

    it("does not take older PRs that come into range over max_prs for missing ones", async () => {
      const { prs } = fill(100, 1);
      await scan({}, 40);
      for (let i = 0; i < 3; i++) {
        github.now += DAY;
        for (const pr of prs.slice(80 + 5 * i, 85 + 5 * i)) github.close(pr);
        const { skipped } = await scan({}, 40);
        expect(count("nodes")).toBeGreaterThan(0);
        expect(hasRecord()).toBe(true);
        // they have no row, so they are not among the unchanged ones either
        expect(skipped).toBe(1 + 40 - 5 * (i + 1));
      }
    });
  });

  describe("when another scan of the same database runs at the same time", () => {
    it.each([
      ["keeps a newer version that it stores while this one reads", "2027-01-01T00:00:00Z", "reads", "theirs"],
      ["keeps a newer version that it stores while this one embeds", "2027-01-01T00:00:00Z", "embeds", "theirs"],
      ["replaces an older version", "2026-06-01T00:00:01Z", "embeds", "ours"],
    ])("%s", async (_name, updatedAt, phase, expected) => {
      const { prs, issues } = fill(20, 20);
      await scan();
      github.now += DAY;
      const both = [prs[2], issues[2]];
      for (const item of both) github.update(item, { title: "ours" });
      const storeTheirs = () => {
        for (const item of both) {
          const theirs = { ...row(item), title: "theirs", updatedAt };
          store.upsert({ ...theirs, embedding: new Float32Array(DIMENSIONS).fill(1) });
        }
      };
      if (phase === "reads") github.intercept = () => storeTheirs();
      else whileEmbedding = storeTheirs;

      await scan();

      expect(both.map((item) => row(item).title)).toEqual([expected, expected]);
    });

    it("still stores an item whose update time went back on GitHub, and only once", async () => {
      const { issues } = fill(1, 20);
      github.add("Issue");
      await scan();
      const ahead = { ...row(issues[19]), title: "ahead", updatedAt: "2027-01-01T00:00:00Z" };
      store.upsert({ ...ahead, embedding: new Float32Array(DIMENSIONS).fill(1) });
      github.update(issues[19], { title: "back" });

      expect((await scan()).newItems).toBe(1);
      expect(row(issues[19]).title).toBe("back");
      expect((await scan()).newItems).toBe(0);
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

    it("in every run of a weekly job, which starts a little earlier than a week after its last one ended", async () => {
      vi.useFakeTimers({ now: new Date("2026-01-05T09:00:00Z"), toFake: ["Date"] });
      fill(120, 1);
      github.intercept = () => void vi.setSystemTime(Date.now() + 20_000);
      for (let week = 0; week < 4; week++) {
        vi.setSystemTime(Date.parse("2026-01-05T09:00:00Z") + week * 7 * DAY);
        await scan();
        expect(isFull(), `week ${week}`).toBe(true);
      }
    });

    it("when the last one is more than 6.5 days old, however many repeat scans ran since", async () => {
      vi.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z"), toFake: ["Date"] });
      fill(120, 1);
      await scan();
      vi.setSystemTime(new Date("2026-12-07T11:00:00Z"));
      await scan();
      expect(isFull()).toBe(false);
      vi.setSystemTime(new Date("2026-12-07T13:00:00Z"));
      await scan();
      expect(isFull()).toBe(true);
      expect(stderr).toContain("6.5 days");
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

    // how many were stored before that depends on the batches
    const { newItems, skipped, total } = await scan();
    expect(newItems).toBeGreaterThanOrEqual(7);
    expect([newItems + skipped, total]).toEqual([40, 40]);
    expect([...prs, ...issues].filter((item) => row(item).title === "edited")).toHaveLength(10);
  });
});
