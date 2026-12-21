/**
 * Shared fixture for in-process CLI tests of the Jev decision layer.
 *
 * Builds a temp working directory holding prism.config.yaml, a primary store
 * with the given items, and paths for the decisions and queue databases.
 * `runInFixture` switches cwd and a scrubbed process.env for the duration of
 * one command, then restores both.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VectorStore } from "../store.js";

export const FIXTURE_DIMENSIONS = 1536;
export const FIXTURE_EMBEDDING_MODEL = "text-embedding-3-small";

export interface FixtureItem {
  number: number;
  type?: "pr" | "issue";
  title?: string;
  /** Full body as GitHub returned it. Stored truncated like `prism scan` does. */
  body?: string;
  state?: string;
  labels?: string[];
  createdAt?: string;
  updatedAt?: string;
  closesIssues?: number[];
  headRefOid?: string;
  /** Overrides metadata.bodyLength; `null` omits it to mimic legacy rows. */
  bodyLength?: number | null;
}

export interface JevCliFixture {
  dir: string;
  dbPath: string;
  decisionsDbPath: string;
  queueDbPath: string;
  cleanup: () => void;
}

export function createJevCliFixture(opts: {
  repo?: string;
  configYaml?: string;
  items: FixtureItem[];
  snippetLength?: number;
}): JevCliFixture {
  const dir = mkdtempSync(join(tmpdir(), "prism-jev-cli-"));
  const repo = opts.repo ?? "fixture-owner/fixture-repo";
  const configYaml = opts.configYaml ?? `repo: ${repo}\n`;
  writeFileSync(join(dir, "prism.config.yaml"), configYaml);

  const dbPath = join(dir, "data", "prism.db");
  const store = new VectorStore(dbPath, FIXTURE_DIMENSIONS, FIXTURE_EMBEDDING_MODEL);
  const snippetLength = opts.snippetLength ?? 500;
  for (const item of opts.items) {
    const type = item.type ?? "pr";
    const body = item.body ?? `Body for item ${item.number}`;
    const metadata: Record<string, unknown> = {
      author: `author-${item.number}`,
      state: item.state ?? "open",
      labels: item.labels ?? [],
      closesIssues: item.closesIssues,
      headRefOid: item.headRefOid,
    };
    if (item.bodyLength !== null) {
      metadata.bodyLength = item.bodyLength ?? body.length;
    }
    // Every embedding is distinct so clustering never groups fixture items.
    const embedding = new Float32Array(FIXTURE_DIMENSIONS);
    embedding[item.number % FIXTURE_DIMENSIONS] = 1;
    store.upsert({
      id: `${repo}:${type}:${item.number}`,
      type,
      number: item.number,
      repo,
      title: item.title ?? `Item ${item.number}`,
      bodySnippet: body.slice(0, snippetLength),
      embedding,
      metadata,
      createdAt: item.createdAt ?? `2026-01-${String((item.number % 28) + 1).padStart(2, "0")}T00:00:00Z`,
      updatedAt: item.updatedAt ?? `2026-02-${String((item.number % 28) + 1).padStart(2, "0")}T00:00:00Z`,
    });
  }
  store.close();

  return {
    dir,
    dbPath,
    decisionsDbPath: join(dir, "data", "decisions.db"),
    queueDbPath: join(dir, "data", "queue.db"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const SCRUBBED_ENV_KEYS = [
  "DECISION_ENABLED",
  "DECISION_PROVIDER",
  "DECISION_MODEL",
  "TYPESAFE_API_KEY",
  "TYPESAFE_BASE_URL",
  "PRISM_DB_PATH",
  "PRISM_DATA_DIR",
  "PRISM_DECISIONS_DB_PATH",
  "PRISM_QUEUE_DB_PATH",
];

/**
 * Runs `fn` with cwd set to the fixture dir and an env carrying only dummy
 * credentials plus `env`. Restores cwd and process.env afterwards.
 */
export async function runInFixture<T>(
  fixture: JevCliFixture,
  fn: () => Promise<T>,
  env: Record<string, string> = {},
): Promise<T> {
  const prevCwd = process.cwd();
  const savedEnv = { ...process.env };
  try {
    for (const key of SCRUBBED_ENV_KEYS) delete process.env[key];
    process.env.GITHUB_TOKEN = "ghp_fixture_dummy";
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.EMBEDDING_API_KEY = "fixture-dummy";
    process.env.EMBEDDING_MODEL = FIXTURE_EMBEDDING_MODEL;
    process.env.EMBEDDING_DIMENSIONS = String(FIXTURE_DIMENSIONS);
    Object.assign(process.env, env);
    process.chdir(fixture.dir);
    return await fn();
  } finally {
    process.chdir(prevCwd);
    process.env = savedEnv;
  }
}
