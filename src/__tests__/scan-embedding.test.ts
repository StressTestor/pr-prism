import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareEmbeddingText } from "../embeddings.js";
import { ProviderError } from "../errors.js";
import { runScan } from "../pipeline.js";
import { VectorStore } from "../store.js";
import type { EmbeddingProvider, PipelineContext, PRItem } from "../types.js";

const REPO = "acme/widgets";
const MODEL = "stub-model";
const API_KEY = "configured-key-1";
const BATCH = 4;

function item(number: number, over: Partial<PRItem> = {}): PRItem {
  return {
    number,
    type: number % 2 ? "pr" : "issue",
    repo: REPO,
    title: `item ${number}`,
    body: `body of item ${number}`,
    state: "open",
    author: "someone",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    labels: [],
    ...over,
  };
}

const items = (count: number) => Array.from({ length: count }, (_, i) => item(i + 1));
const textOf = (it: PRItem) => prepareEmbeddingText(it, MODEL);

/** Differs per text and is never zero, so a vector stored for the wrong text or left empty shows. */
function vectorFor(text: string): number[] {
  const digest = createHash("sha256").update(text).digest();
  return [digest[0] + 1, digest[1], digest[2], digest[3]];
}

type Fault = (texts: string[], call: number) => unknown;
type ScanSettings = { model?: string; json?: boolean };

/** Answers every text with vectorFor, unless the fault returns an error for this call. */
function stubEmbedder(fault: Fault = () => undefined) {
  const calls: string[][] = [];
  const embedBatch = async (texts: string[]) => {
    calls.push([...texts]);
    const error = fault(texts, calls.length);
    if (error) throw error;
    return texts.map(vectorFor);
  };
  const embedder: EmbeddingProvider = {
    dimensions: 4,
    embedBatch,
    embed: async (text) => (await embedBatch([text]))[0],
  };
  return { embedder, calls };
}

describe("scan: embedding and storing", () => {
  let dir: string;
  let store: VectorStore;
  let sleeps: number[];
  let output: string;

  /** One scan over exactly these items. REST, because that path reads the listing and nothing else from GitHub. */
  async function scan(fetched: PRItem[], embedder: EmbeddingProvider, into = store, settings: ScanSettings = {}) {
    output = "";
    const ctx = {
      config: { batch_size: BATCH, max_prs: 100 },
      env: { EMBEDDING_PROVIDER: "openai", EMBEDDING_MODEL: settings.model ?? MODEL, EMBEDDING_API_KEY: API_KEY },
      repoFull: REPO,
      github: {
        formatRateLimitWarning: () => undefined,
        fetchPRs: async () => fetched.filter((it) => it.type === "pr"),
        fetchIssues: async () => fetched.filter((it) => it.type === "issue"),
        getRateLimit: () => ({ remaining: 5000, limit: 5000, resetAt: new Date(0) }),
      },
      store: into,
      embedder,
    } as unknown as PipelineContext;
    await runScan(ctx, { useRest: true, json: settings.json });
  }

  /** The order in which a scan of these items embeds them. */
  const scanOrder = (list: PRItem[]) => [
    ...list.filter((it) => it.type === "pr"),
    ...list.filter((it) => it.type === "issue"),
  ];

  const rows = (from = store) => from.getAllItems(REPO).map(({ embedding: _none, ...row }) => row);
  const vectors = (from = store) => [...from.getAllEmbeddings(REPO)].map(([id, vector]) => [id, [...vector]]);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-scan-embedding-"));
    store = new VectorStore(join(dir, "prism.db"), 4, MODEL);
    sleeps = [];
    output = "";
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0, ...args: unknown[]) => {
      if (ms < 1000) return realSetTimeout(run, ms, ...args);
      sleeps.push(ms);
      return realSetTimeout(run, 0);
    }) as typeof setTimeout);
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    vi.spyOn(console, "log").mockImplementation((...args) => {
      output += `${args.join(" ")}\n`;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe("with a provider that works", () => {
    it("sends every text once, in fetch order and in full batches, and stores rows and vectors", async () => {
      const fetched = items(9);
      const { embedder, calls } = stubEmbedder();

      await scan(fetched, embedder);

      const order = scanOrder(fetched);
      expect(calls).toEqual([order.slice(0, 4), order.slice(4, 8), order.slice(8)].map((batch) => batch.map(textOf)));
      expect(sleeps).toEqual([]);
      expect(rows().map((row) => row.number)).toEqual(order.map((it) => it.number));
      for (const it of fetched) {
        const raw = vectorFor(textOf(it));
        const length = Math.hypot(...raw);
        const stored = store.getEmbedding(`${REPO}:${it.type}:${it.number}`);
        expect([...stored!]).toEqual(raw.map((x) => expect.closeTo(x / length, 6)));
      }
      expect(store.getMeta("embed_checkpoint")).toBe("9");
      expect(store.getMeta("embed_total")).toBe("9");
      expect(store.getMeta("last_embed_date")).toBeDefined();
      expect(output).toContain("Embedded 9 new items (0 unchanged, 9 total)\n");
    });

    it("sends nothing for unchanged items and only the text that moved for a changed one", async () => {
      await scan(items(9), stubEmbedder().embedder);
      const again = stubEmbedder();
      await scan(items(9), again.embedder);
      expect(again.calls).toEqual([]);
      expect(output).toContain("Embedded 0 new items (9 unchanged, 9 total)\n");

      const changed = item(6, { title: "reworded", updatedAt: "2026-01-03T00:00:00Z" });
      const third = stubEmbedder();
      await scan([...items(5), changed, ...items(9).slice(6)], third.embedder);
      expect(third.calls).toEqual([[textOf(changed)]]);
      expect(output).toContain("Embedded 1 new items (8 unchanged, 9 total)\n");
    });
  });

  // Nine items in batches of four: the last batch holds a single one.
  const fetched = items(9);
  const order = scanOrder(fetched);
  const batches = [order.slice(0, 4), order.slice(4, 8), order.slice(8)];
  const positions = [
    ["first", 0],
    ["middle", 1],
    ["last", 2],
  ] as const;

  const failure = (status?: number) => new ProviderError("Stub", `status ${status}`, "Do something about it", status);
  const longOutage = [1_000, 2_000, 4_000, 8_000, 16_000];

  /** Rows and vectors that uninterrupted scans of the same listings leave behind. */
  async function cleanState(...listings: PRItem[][]) {
    const clean = new VectorStore(join(dir, `clean-${Math.random()}.db`), 4, MODEL);
    try {
      for (const listing of listings) await scan(listing, stubEmbedder().embedder, clean);
      return { rows: rows(clean), vectors: vectors(clean) };
    } finally {
      clean.close();
    }
  }

  async function expectHealthyRescanToFinish(remaining: PRItem[], listing = fetched, before: PRItem[][] = []) {
    const { embedder, calls } = stubEmbedder();
    await scan(listing, embedder);
    expect(calls.flat()).toEqual(remaining.map(textOf));
    expect({ rows: rows(), vectors: vectors() }).toEqual(await cleanState(...before, listing));
  }

  describe.each(positions)("when the provider stops working in the %s batch", (_label, position) => {
    const stored = batches.slice(0, position).flat();
    const rest = batches.slice(position).flat();

    async function expectStop(status: number | undefined, requests: number, waits: number[]) {
      const { embedder, calls } = stubEmbedder((_, call) => (call > position ? failure(status) : undefined));
      await expect(scan(fetched, embedder)).rejects.toThrow(`Stub: status ${status}. `);
      expect(calls).toHaveLength(position + requests);
      expect(sleeps).toEqual(waits);
      expect(output).toContain(`Embedding stopped, ${stored.length} of 9 items are stored.`);
      expect(output).not.toContain("Embedded");
      expect(rows().map((row) => row.number)).toEqual(stored.map((it) => it.number));
      expect(vectors()).toHaveLength(stored.length);
      await expectHealthyRescanToFinish(rest);
    }

    it.each([401, 402, 404])("%i ends the scan with one request and no wait", (status) => expectStop(status, 1, []));

    it.each([408, 500, 502, 503, 504, undefined])("%s for good ends it after about 30 s", (status) =>
      expectStop(status, 7, longOutage));

    it("429 for good ends it after ten minutes", () => {
      const cuts = batches[position].length === 4 ? 2 : 0; // to two texts, then to one
      return expectStop(429, 11 + cuts, new Array(10).fill(60_000));
    });

    it.each([400, 403, 422, 200])("%i for every request ends it with the control text", (status) =>
      expectStop(status, 2, []));
  });

  describe.each(positions)("when the provider has a bad moment in the %s batch", (_label, position) => {
    it.each([
      ["429", 429, [60_000]],
      ["502", 502, [1_000, 2_000]],
      ["a dropped connection", undefined, [1_000, 2_000]],
    ])("%s is waited out and leaves no trace", async (_name, status, waits) => {
      const { embedder, calls } = stubEmbedder((_, call) =>
        call > position && call <= position + waits.length ? failure(status) : undefined,
      );
      await scan(fetched, embedder);
      expect(calls).toHaveLength(batches.length + waits.length);
      expect(sleeps).toEqual(waits);
      expect(output).toContain("Embedded 9 new items (0 unchanged, 9 total)\n");
      expect({ rows: rows(), vectors: vectors() }).toEqual(await cleanState(fetched));
    });
  });

  it("gets through a limit per minute that no full batch fits into", async () => {
    const { embedder, calls } = stubEmbedder((texts) => (texts.length > 2 ? failure(429) : undefined));
    await scan(fetched, embedder);
    expect(calls.map((texts) => texts.length)).toEqual([4, 4, 2, 2, 2, 2, 1]);
    expect(sleeps).toEqual([60_000]);
    expect(output).toContain("Embedded 9 new items (0 unchanged, 9 total)\n");
    expect({ rows: rows(), vectors: vectors() }).toEqual(await cleanState(fetched));
  });

  describe.each(positions)("when one text of the %s batch cannot be embedded", (_label, position) => {
    const bad = batches[position][batches[position].length >> 1];
    const id = `${REPO}:${bad.type}:${bad.number}`;
    const rejecting = (status: number, text = textOf(bad)) =>
      stubEmbedder((texts) => (texts.includes(text) ? failure(status) : undefined));

    it.each([400, 403, 413, 422, 200, 500])("%i leaves that item without a vector and nothing else", async (status) => {
      await scan(fetched, rejecting(status).embedder);

      expect(sleeps).toEqual(status === 500 ? longOutage : []);
      expect(output).toContain(`Embedded 8 new items (0 unchanged, 9 total) (no vector for #${bad.number}: `);
      expect(rows().map((row) => row.number)).toEqual(order.map((it) => it.number));
      expect(store.getEmbedding(id)).toBeUndefined();
      expect(vectors()).toHaveLength(8);
      await expectHealthyRescanToFinish([bad]);
    });

    it("is asked about again by the next scan, which still ends well", async () => {
      await scan(fetched, rejecting(400).embedder);
      const again = rejecting(400);
      await scan(fetched, again.embedder);
      expect(again.calls[0]).toEqual([textOf(bad)]);
      expect(again.calls).toHaveLength(2);
      expect(output).toContain(`Embedded 0 new items (8 unchanged, 9 total) (no vector for #${bad.number}: `);
    });

    it("drops the vector of an earlier text", async () => {
      await scan(fetched, stubEmbedder().embedder);
      expect(store.getEmbedding(id)).toBeDefined();

      const reworded = { ...bad, title: "reworded", updatedAt: "2026-01-03T00:00:00Z" };
      const listing = fetched.map((it) => (it.number === bad.number ? reworded : it));
      await scan(listing, rejecting(400, textOf(reworded)).embedder);
      expect(store.getItem(id)?.title).toBe("reworded");
      expect(store.getEmbedding(id)).toBeUndefined();
      expect(vectors()).toHaveLength(8);
      await expectHealthyRescanToFinish([reworded], listing, [fetched]);
    });
  });

  describe("after a scan that stopped because a setting was wrong", () => {
    const path = () => join(dir, "corrected.db");

    async function stopWith(dimensions: number, model: string) {
      const wrong = new VectorStore(path(), dimensions, model);
      const { embedder } = stubEmbedder(() => failure(404));
      await expect(scan(fetched, { ...embedder, dimensions }, wrong, { model })).rejects.toThrow("Stub: status 404. ");
      wrong.close();
    }

    it.each([
      ["model name", 4, "mistyped"],
      ["number of dimensions", 7, MODEL],
      ["provider", 7, "model-of-another-provider"],
    ])("the scan with the right %s works", async (_label, dimensions, model) => {
      await stopWith(dimensions, model);
      const corrected = new VectorStore(path(), 4, MODEL);
      try {
        await scan(fetched, stubEmbedder().embedder, corrected);
        expect({ rows: rows(corrected), vectors: vectors(corrected) }).toEqual(await cleanState(fetched));
      } finally {
        corrected.close();
      }
    });
  });

  describe("while the first scan of a database waits for its first answer", () => {
    const path = () => join(dir, "shared.db");
    const contents = (from: VectorStore) => ({ rows: rows(from), vectors: vectors(from) });
    let first: VectorStore;
    let answer: () => void;
    let waiting: Promise<void>;

    beforeEach(async () => {
      first = new VectorStore(path(), 4, MODEL);
      const { embedder } = stubEmbedder();
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      await new Promise<void>((asked) => {
        const embedBatch = async (texts: string[]) => {
          asked();
          await answered;
          return embedder.embedBatch(texts);
        };
        waiting = scan(fetched, { ...embedder, embedBatch }, first);
        waiting.catch(() => {});
      });
    });
    afterEach(() => first.close());

    it("a command with another vector size leaves its table alone", async () => {
      new VectorStore(path(), 7, MODEL).close();
      answer();
      await waiting;
      expect(contents(first)).toEqual(await cleanState(fetched));
    });

    it.each([
      ["model", 4, "other-model"],
      ["vector size", 7, MODEL],
    ])("a scan with another %s takes the database over, and the first one stores nothing", async (_label, size, model) => {
      const second = new VectorStore(path(), size, model);
      const sized = async (texts: string[]) => texts.map((t) => [...vectorFor(t), 1, 1, 1].slice(0, size));
      const embedder = { dimensions: size, embedBatch: sized, embed: async (text: string) => (await sized([text]))[0] };
      await scan(items(3), embedder, second, { model });
      const before = contents(second);

      answer();
      await expect(waiting).rejects.toThrow(
        `another scan of this database runs with other embedding settings: ${model}, ${size} dimensions`,
      );
      expect(output).toContain("Embedding stopped, 0 of 9 items are stored.");
      expect(before.vectors).toHaveLength(3);
      expect(contents(second)).toEqual(before);
      expect(second.getMeta("embedding_model")).toBe(model);
      second.close();
    });

    it("a scan with the same settings gets along with it", async () => {
      const second = new VectorStore(path(), 4, MODEL);
      await scan(items(3), stubEmbedder().embedder, second);
      second.close();
      answer();
      await waiting;
      expect(rows(first)).toHaveLength(9);
      expect(vectors(first)).toEqual((await cleanState(fetched)).vectors);
    });
  });

  it("stores nothing more once a re-embed has moved the database to other settings", async () => {
    const { embedder } = stubEmbedder((_, call) => {
      if (call === 2) store.setMeta("embedding_config_hash", "of the re-embed");
      return undefined;
    });
    await expect(scan(fetched, embedder)).rejects.toThrow("another scan of this database runs with other embedding");
    expect(rows().map((row) => row.number)).toEqual(batches[0].map((it) => it.number));
  });

  it("stores a batch as a whole or not at all", async () => {
    const upsert = store.upsert.bind(store);
    let count = 0;
    vi.spyOn(store, "upsert").mockImplementation((row) => {
      if (++count === BATCH + 3) throw new Error("disk full");
      upsert(row);
    });
    await expect(scan(fetched, stubEmbedder().embedder)).rejects.toThrow("disk full");
    expect(rows().map((row) => row.number)).toEqual(batches[0].map((it) => it.number));
    expect(vectors()).toHaveLength(BATCH);
  });

  it("is not blocked by a text that is always answered 503 with a retry-after", async () => {
    const bad = batches[0][2];
    const busy = failure(503);
    busy.retryAfterMs = 5_000;
    await scan(fetched, stubEmbedder((texts) => (texts.includes(textOf(bad)) ? busy : undefined)).embedder);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(60_000);
    expect(output).toContain(`Embedded 8 new items (0 unchanged, 9 total) (no vector for #${bad.number}: `);
    await expectHealthyRescanToFinish([bad]);
  });

  describe("what it says about a text without a vector", () => {
    const [first, second] = [order[1], order[3]];
    const refusing = (refusal: ProviderError) =>
      stubEmbedder((texts) => (texts.some((t) => t === textOf(first) || t === textOf(second)) ? refusal : undefined));

    it("names the provider's reason for the first one", async () => {
      const refusal = failure(400);
      refusal.detail = "400 This model's maximum context length is 512 tokens";
      await scan(fetched, refusing(refusal).embedder);
      expect(output).toContain(
        `(no vector for #${first.number}, #${second.number}: left out of clustering, the next scan tries again. ` +
          `Reason for #${first.number}: 400 This model's maximum context length is 512 tokens)\n`,
      );
    });

    it("falls back to the kind of failure, on one line, short, without keys and control characters", async () => {
      const noise = `Answer is not JSON (<html>\r\n\u001b[31m ${API_KEY} sk-abcdefghijklmnop \u0007${"x ".repeat(500)}`;
      await scan(fetched, refusing(new ProviderError("Stub", noise, "", 200)).embedder);
      const line = output.split("\n").find((l) => l.includes("Reason for"))!;
      expect(line).toContain("Reason for #3: Answer is not JSON (<html> [31m [REDACTED] [REDACTED] x x ");
      expect(line).toMatch(/\.\.\.\)$/);
      expect(line.length).toBeLessThan(400);
    });

    it("counts them in the JSON line", async () => {
      const json = () => JSON.parse(output.split("\n").find((l) => l.startsWith("{"))!);
      await scan(fetched, refusing(failure(400)).embedder, store, { json: true });
      expect(json()).toMatchObject({ command: "scan", newItems: 9, withoutVector: 2 });
      await scan(fetched, stubEmbedder().embedder, store, { json: true });
      expect(json()).toMatchObject({ newItems: 2, skipped: 7, withoutVector: 0 });
    });
  });

  it("keeps the old row together with the old vector for updated items it did not get to", async () => {
    await scan(fetched, stubEmbedder().embedder);
    const before = { rows: rows(), vectors: new Map(store.getAllEmbeddings(REPO)) };

    const listing = fetched.map((it) => ({ ...it, title: `${it.title}, v2`, updatedAt: "2026-01-03T00:00:00Z" }));
    const { embedder } = stubEmbedder((_, call) => (call > 1 ? failure(402) : undefined));
    await expect(scan(listing, embedder)).rejects.toThrow("Stub: status 402. ");

    for (const [i, row] of rows().entries()) {
      const reached = i < BATCH;
      const vector = store.getEmbedding(row.id);
      expect(row.title.endsWith(", v2")).toBe(reached);
      if (reached) expect(vector).not.toEqual(before.vectors.get(row.id));
      else expect([row, vector]).toEqual([before.rows[i], before.vectors.get(row.id)]);
    }
    const updatedOrder = scanOrder(listing);
    await expectHealthyRescanToFinish(updatedOrder.slice(BATCH), listing, [fetched]);
  });

  it("embeds items again whose stored vector is all zeros", async () => {
    await scan(fetched, stubEmbedder().embedder);
    const zeroed = [order[1], order[6], order[8]];
    for (const it of zeroed) store.upsertEmbeddingOnly(`${REPO}:${it.type}:${it.number}`, new Float32Array(4));

    const { embedder, calls } = stubEmbedder();
    await scan(fetched, embedder);
    expect(calls).toEqual([zeroed.map(textOf)]);
    expect(output).toContain(
      "Skipping 6 unchanged items, resuming 3 items with missing embeddings, embedding 3 new/up",
    );
    expect({ rows: rows(), vectors: vectors() }).toEqual(await cleanState(fetched));
  });

  it("stores no all-zero vector when the provider answers with one", async () => {
    const zeroFor = textOf(order[2]);
    const embedBatch = async (texts: string[]) => texts.map((t) => (t === zeroFor ? [0, 0, 0, 0] : vectorFor(t)));
    await scan(fetched, { dimensions: 4, embedBatch, embed: async (text) => (await embedBatch([text]))[0] });
    expect(vectors()).toHaveLength(8);
    expect(output).toContain(`(no vector for #${order[2].number}: `);
    await expectHealthyRescanToFinish([order[2]]);
  });
});
