/**
 * Commands that never embed must not wait for Ollama, and leaving out its size probe must not cost a check that
 * protects the database.
 *
 * Ollama is a fetch stub that records every embedding request. Any other request is recorded and refused.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCompareCommand } from "../cli/commands/compare.js";
import { registerDecideCommand } from "../cli/commands/decide.js";
import { registerDupesCommand } from "../cli/commands/dupes.js";
import { registerHousekeepingCommand } from "../cli/commands/housekeeping.js";
import { registerMaintainerCommand } from "../cli/commands/maintainer.js";
import { registerPipelineCommand } from "../cli/commands/pipeline.js";
import { registerRankCommand } from "../cli/commands/rank.js";
import { registerReEmbedCommand } from "../cli/commands/re-embed.js";
import { registerReportCommand } from "../cli/commands/report.js";
import { registerReviewCommand } from "../cli/commands/review.js";
import { registerScanCommand } from "../cli/commands/scan.js";
import { registerTriageCommand } from "../cli/commands/triage.js";
import { registerVisionCommand } from "../cli/commands/vision.js";
import { createPipelineContext, runScan, runVision } from "../pipeline.js";
import type { VectorStore } from "../store.js";
import type { PipelineContext, PRItem } from "../types.js";

const REPO = "owner/repo";
const MODEL = "embeddinggemma";
const NATIVE = 8;
const SIZE_KEY = `embedding_native_dimensions:ollama:${MODEL}`;
const DB = join("data", "prism.db");

let dir: string;
let savedCwd: string;
let savedEnv: NodeJS.ProcessEnv;
let ollama: { dims: number; down: boolean; requests: string[][] };
let otherRequests: string[];
let out: string[];
const opened: VectorStore[] = [];

beforeEach(() => {
  savedCwd = process.cwd();
  savedEnv = { ...process.env };
  dir = realpathSync(mkdtempSync(join(tmpdir(), "prism-deferred-")));
  process.chdir(dir);
  for (const key of Object.keys(process.env)) {
    if (/^(EMBEDDING|LLM|PRISM|GITHUB|DECISION|TYPESAFE)_/.test(key)) delete process.env[key];
  }
  setEnv({ GITHUB_TOKEN: "fake", EMBEDDING_PROVIDER: "ollama", EMBEDDING_MODEL: MODEL, LLM_PROVIDER: "ollama" });
  writeFileSync("prism.config.yaml", `repo: ${REPO}\nvision_doc: ./VISION.md\n`);
  writeFileSync("VISION.md", "# Vision\nA local triage tool that keeps maintainers in control of their backlog.\n");

  ollama = { dims: NATIVE, down: false, requests: [] };
  otherRequests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.endsWith("/api/embed")) {
        otherRequests.push(url);
        throw new Error(`unexpected request to ${url}`);
      }
      const texts: string[] = JSON.parse(String(init?.body)).input;
      ollama.requests.push(texts);
      if (ollama.down) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      return new Response(JSON.stringify({ embeddings: texts.map((text) => vector(text, ollama.dims)) }));
    }),
  );

  // Scores, reports and the author cache all read the clock.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T00:00:00Z") });
  out = [];
  vi.spyOn(console, "log").mockImplementation((...args) => void out.push(args.join(" ")));
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.chdir(savedCwd);
  process.env = savedEnv;
  rmSync(dir, { recursive: true, force: true });
});

type Env = Record<string, string | undefined>;

function setEnv(values: Env): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Deterministic and never zero; texts that differ in length point in different directions. */
function vector(text: string, dims: number): number[] {
  return Array.from({ length: dims }, (_, i) => (i === text.length % dims ? 1 : 0.1));
}

function item(number: number, type: "pr" | "issue", title: string): PRItem {
  return {
    type,
    number,
    repo: REPO,
    title,
    body: "Same body for every item",
    author: "tester",
    state: "open",
    labels: [],
    additions: 10,
    deletions: 1,
    changedFiles: 1,
    ciStatus: "success",
    reviewCount: 1,
    hasTests: true,
    nodeId: `node-${number}`,
    headRefOid: String(number).padStart(40, "0"),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  };
}

const ITEMS = [
  item(1, "pr", "Fix crash on login"),
  item(2, "issue", "Fix crash at login"),
  item(3, "pr", "Add a dark theme to settings"),
];

function fakeGitHub(items: PRItem[]): PipelineContext["github"] {
  return {
    formatRateLimitWarning: () => null,
    fetchPRs: async () => items.filter((i) => i.type === "pr"),
    fetchIssues: async () => items.filter((i) => i.type === "issue"),
    getRateLimit: () => ({ remaining: 100, limit: 100 }),
  } as unknown as PipelineContext["github"];
}

async function open(options?: Parameters<typeof createPipelineContext>[1]): Promise<PipelineContext> {
  const ctx = await createPipelineContext(undefined, options);
  opened.push(ctx.store);
  return ctx;
}

/** A finished scan the way a library caller runs it, then a clean slate for counting requests. */
async function scan(items: PRItem[] = ITEMS): Promise<void> {
  const ctx = await createPipelineContext();
  await runScan({ ...ctx, github: fakeGitHub(items) }, { useRest: true });
  ctx.store.cacheAuthorMergeCount(REPO, "tester", 3);
  ctx.store.close();
  ollama.requests.length = 0;
}

function metadata(sql: string): unknown[] {
  const db = new Database(DB);
  try {
    const statement = db.prepare(sql);
    return statement.reader ? statement.pluck().all() : [statement.run().changes];
  } finally {
    db.close();
  }
}

/** Leaves the database as a version that did not record the size would have written it. */
function forgetNativeSize(): void {
  metadata("DELETE FROM prism_meta WHERE key LIKE 'embedding_native_dimensions%'");
}

const failure = (attempt: Promise<unknown>): Promise<string> =>
  attempt.then(
    () => "no error",
    (error: Error) => error.message,
  );

const fileHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function cli(...args: string[]): Promise<string[]> {
  const program = new Command();
  program.exitOverride();
  for (const register of [
    registerCompareCommand,
    registerDecideCommand,
    registerDupesCommand,
    registerHousekeepingCommand,
    registerMaintainerCommand,
    registerPipelineCommand,
    registerRankCommand,
    registerReEmbedCommand,
    registerReportCommand,
    registerReviewCommand,
    registerScanCommand,
    registerTriageCommand,
    registerVisionCommand,
  ]) {
    register(program);
  }
  out.length = 0;
  await program.parseAsync(["node", "prism", ...args]);
  return [...out];
}

describe("a context without options, as library callers create it", () => {
  it("asks for the vector size and can scan into a database that does not exist yet", async () => {
    const ctx = await open();
    expect(ollama.requests).toEqual([["dimension probe"]]);
    expect(ctx.embedder.dimensions).toBe(NATIVE);
    expect(ctx.store.hasEmbeddings()).toBe(false);

    await runScan({ ...ctx, github: fakeGitHub(ITEMS) }, { useRest: true });
    expect(ctx.store.getAllEmbeddings(REPO).size).toBe(ITEMS.length);
    expect(ctx.store.getMeta("embedding_dimensions")).toBe(String(NATIVE));
  });

  it("still asks when a scan has recorded the size, because a scan must not start without its provider", async () => {
    await scan();
    await open();
    expect(ollama.requests).toEqual([["dimension probe"]]);

    ollama.down = true;
    expect(await failure(open())).toBe("Ollama: Connection refused");
  });

  it("leaves no database behind when the provider cannot be reached", async () => {
    ollama.down = true;
    expect(await failure(open())).toBe("Ollama: Connection refused");
    expect(existsSync(DB)).toBe(false);
  });
});

describe("recording the native vector size", () => {
  it("is done by a scan, before truncation, even when nothing is new", async () => {
    setEnv({ EMBEDDING_DIMENSIONS: "4" });
    await scan();
    expect(metadata(`SELECT value FROM prism_meta WHERE key = '${SIZE_KEY}'`)).toEqual([String(NATIVE)]);

    forgetNativeSize();
    await scan();
    expect(metadata(`SELECT value FROM prism_meta WHERE key = '${SIZE_KEY}'`)).toEqual([String(NATIVE)]);
    expect(metadata("SELECT value FROM prism_meta WHERE key = 'embedding_dimensions'")).toEqual(["4"]);
  });

  it("is done by re-embed", async () => {
    await scan();
    forgetNativeSize();
    setEnv({ EMBEDDING_MODEL: "other-model" });
    await cli("re-embed");
    expect(metadata("SELECT key || '=' || value FROM prism_meta WHERE key LIKE 'embedding_native%'")).toEqual([
      `embedding_native_dimensions:ollama:other-model=${NATIVE}`,
    ]);
  });

  it("is left out for providers that know their size without a request", async () => {
    setEnv({ EMBEDDING_PROVIDER: "jina", EMBEDDING_API_KEY: "fake", EMBEDDING_MODEL: "jina-embeddings-v3" });
    await scan([]);
    expect(metadata("SELECT key FROM prism_meta WHERE key LIKE 'embedding_native%'")).toEqual([]);
  });
});

describe("deferEmbedder", () => {
  it("opens a scanned database without a request, with the same dimensions", async () => {
    await scan();
    ollama.down = true;
    const ctx = await open({ deferEmbedder: true });
    expect(ctx.embedder.dimensions).toBe(NATIVE);
    expect(ctx.store.getAllEmbeddings(REPO).size).toBe(ITEMS.length);
    expect(ollama.requests).toEqual([]);
  });

  it("opens a truncated database without a request while EMBEDDING_DIMENSIONS is still set", async () => {
    setEnv({ EMBEDDING_DIMENSIONS: "4" });
    await scan();
    const ctx = await open({ deferEmbedder: true });
    expect(ctx.embedder.dimensions).toBe(4);
    expect(ollama.requests).toEqual([]);
  });

  it("reads the size from the database given by dbPath", async () => {
    await scan();
    const ctx = await open({ deferEmbedder: true, dbPath: join(dir, "data", "prism.db") });
    expect(ctx.store.getAllItems(REPO)).toHaveLength(ITEMS.length);
    expect(ollama.requests).toEqual([]);

    await open({ deferEmbedder: true, dbPath: join(dir, "other.db") });
    expect(ollama.requests).toEqual([["dimension probe"]]);
  });

  it.each<[string, Env, Env, string]>([
    [
      "EMBEDDING_DIMENSIONS differs from the stored vectors",
      {},
      { EMBEDDING_DIMENSIONS: "4" },
      "dimension mismatch: database has 8-dim embeddings but provider uses 4. run `prism re-embed`",
    ],
    [
      "EMBEDDING_DIMENSIONS was removed after a truncated scan",
      { EMBEDDING_DIMENSIONS: "4" },
      { EMBEDDING_DIMENSIONS: undefined },
      "dimension mismatch: database has 4-dim embeddings but provider uses 8. run `prism re-embed`",
    ],
    [
      "EMBEDDING_DIMENSIONS is larger than the model's own size",
      {},
      { EMBEDDING_DIMENSIONS: "16" },
      "EMBEDDING_DIMENSIONS (16) exceeds model's native dimensions (8). use a value <= 8",
    ],
    [
      "EMBEDDING_MODEL changed",
      {},
      { EMBEDDING_MODEL: "nomic-embed-text" },
      "embedding model changed from embeddinggemma to nomic-embed-text. run `prism re-embed`",
    ],
  ])("refuses in the same words, without a request, when %s", async (_case, scanEnv, laterEnv, text) => {
    setEnv(scanEnv);
    await scan();
    setEnv(laterEnv);
    const before = fileHash(DB);

    const asking = await failure(open());
    expect(ollama.requests).toHaveLength(1);
    ollama.requests.length = 0;
    ollama.down = true;
    const deferred = await failure(open({ deferEmbedder: true }));

    expect(deferred).toContain(text);
    expect(deferred).toBe(asking);
    expect(ollama.requests).toEqual([]);
    expect(fileHash(DB)).toBe(before);
    expect(readdirSync("data")).toEqual(["prism.db"]);
  });

  it("refuses a changed model without a request even when an older version wrote the database", async () => {
    await scan();
    forgetNativeSize();
    setEnv({ EMBEDDING_MODEL: "nomic-embed-text" });
    ollama.down = true;
    expect(await failure(open({ deferEmbedder: true }))).toContain(
      "embedding model changed from embeddinggemma to nomic-embed-text",
    );
    expect(ollama.requests).toEqual([]);
  });

  it("names the changed model, not its size, when both differ", async () => {
    await scan();
    setEnv({ EMBEDDING_MODEL: "wider-model" });
    ollama.dims = 16;
    expect(await failure(open())).toContain("dimension mismatch: database has 8-dim embeddings but provider uses 16");
    expect(await failure(open({ deferEmbedder: true }))).toContain(
      "embedding model changed from embeddinggemma to wider-model",
    );
  });

  describe("asks as before when the database does not say", () => {
    it("because there is no database yet", async () => {
      ollama.down = true;
      expect(await failure(open({ deferEmbedder: true }))).toBe("Ollama: Connection refused");
      expect(existsSync(DB)).toBe(false);

      ollama.down = false;
      const ctx = await open({ deferEmbedder: true });
      expect(ollama.requests).toHaveLength(2);
      // The vector table has to exist, or `stats` and `doctor` fail on the database this command created.
      expect(ctx.store.getAllEmbeddings(REPO).size).toBe(0);
    });

    it("because an older version wrote it", async () => {
      setEnv({ EMBEDDING_DIMENSIONS: "4" });
      await scan();
      forgetNativeSize();
      setEnv({ EMBEDDING_DIMENSIONS: undefined });

      expect(await failure(open({ deferEmbedder: true }))).toContain(
        "dimension mismatch: database has 4-dim embeddings but provider uses 8",
      );
      expect(ollama.requests).toEqual([["dimension probe"]]);
    });

    it("because the recorded size is not a size", async () => {
      await scan();
      metadata(`UPDATE prism_meta SET value = 'unknown' WHERE key = '${SIZE_KEY}'`);
      await open({ deferEmbedder: true });
      expect(ollama.requests).toEqual([["dimension probe"]]);
    });

    it("because an older version re-embedded it with another model", async () => {
      await scan();
      setEnv({ EMBEDDING_MODEL: "other-model" });
      await cli("re-embed");
      metadata("DELETE FROM prism_meta WHERE key LIKE '%:other-model'");
      ollama.requests.length = 0;

      await open({ deferEmbedder: true });
      expect(ollama.requests).toEqual([["dimension probe"]]);
    });

    it("because the file is not a database, which opening the store then reports", async () => {
      await scan([]);
      writeFileSync(DB, "not a database ".repeat(500));
      const asking = await failure(open());
      expect(asking).toContain("not a database");
      expect(await failure(open({ deferEmbedder: true }))).toBe(asking);
    });
  });

  it("keeps the configuration errors of providers that never needed a request", async () => {
    setEnv({ EMBEDDING_PROVIDER: "openai", EMBEDDING_MODEL: "text-embedding-3-small" });
    expect(await failure(open({ deferEmbedder: true }))).toBe("EMBEDDING_API_KEY required for OpenAI");
  });

  describe("when something embeds after all", () => {
    it("probes once, on the first embed, and truncates as configured", async () => {
      setEnv({ EMBEDDING_DIMENSIONS: "4" });
      await scan();
      const { embedder } = await open({ deferEmbedder: true });

      expect(await embedder.embedBatch(["a", "bb"])).toEqual([
        vector("a", NATIVE).slice(0, 4),
        vector("bb", NATIVE).slice(0, 4),
      ]);
      expect(await embedder.embed("ccc")).toEqual(vector("ccc", NATIVE).slice(0, 4));
      expect(ollama.requests).toEqual([["dimension probe"], ["a", "bb"], ["ccc"]]);
    });

    it("refuses a model whose size changed under the same name before any vector is used", async () => {
      await scan();
      const before = fileHash(DB);
      ollama.dims = 16;
      const asking = await failure(open());
      expect(asking).toContain("dimension mismatch: database has 8-dim embeddings but provider uses 16");

      const ctx = await open({ deferEmbedder: true });
      ollama.requests.length = 0;
      expect(await failure(runVision(ctx, { json: true }))).toBe(asking);
      expect(await failure(ctx.embedder.embed("a"))).toBe(asking);
      expect(ollama.requests).toEqual([["dimension probe"]]);
      ctx.store.close();
      expect(fileHash(DB)).toBe(before);
    });

    it("tries again after a failed first embed", async () => {
      await scan();
      const { embedder } = await open({ deferEmbedder: true });
      ollama.down = true;
      expect(await failure(embedder.embed("a"))).toBe("Ollama: Connection refused");
      ollama.down = false;
      expect(await embedder.embed("a")).toEqual(vector("a", NATIVE));
    });
  });
});

describe("commands that never embed", () => {
  it.each(
    [
      "dupes --json",
      "dupes --cluster 1",
      "rank --json",
      "compare 1 2 --json",
      "review --show 1",
      "maintainer worklist --format json",
      "maintainer show 1 --format json",
      "maintainer duplicates --format json",
      "maintainer prepare 1 --format markdown",
      "maintainer report --format json -o maintainer.json",
      "housekeeping relationships --json",
      "housekeeping closures --json",
      "housekeeping calibrate --json",
      "housekeeping plan --json",
      "housekeeping run -o out",
      "decide evaluate --all --dry-run --json",
      "pipeline plan --json",
      "pipeline status --json",
      "pipeline run -o out",
    ].map((line) => [line]),
  )("prism %s prints the same with Ollama stopped", async (line) => {
    await scan();
    const running = await cli(...line.split(" "));
    ollama.down = true;
    const stopped = await cli(...line.split(" "));

    expect(running.join("\n")).not.toBe("");
    expect(stopped).toEqual(running);
    expect(ollama.requests).toEqual([]);
    expect(otherRequests).toEqual([]);
  });

  it("pipeline status counts the stored items with Ollama stopped", async () => {
    await scan();
    ollama.down = true;
    expect(JSON.parse((await cli("pipeline", "status", "--json")).join("\n")).databases.prismDb.items).toBe(3);
  });
});

describe("commands that embed", () => {
  it.each(
    ["scan", "triage", "vision --json", "report --json", "re-embed"].map((line) => [line]),
  )("prism %s stops before doing any work when Ollama is down", async (line) => {
    await scan();
    const before = fileHash(DB);
    ollama.down = true;
    expect(await failure(cli(...line.split(" ")))).toBe("Ollama: Connection refused");
    expect(ollama.requests).toEqual([["dimension probe"]]);
    expect(otherRequests).toEqual([]);
    expect(fileHash(DB)).toBe(before);
  });
});
