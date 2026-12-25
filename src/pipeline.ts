import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import chalk from "chalk";
import Table from "cli-table3";
import ora from "ora";
import { findDuplicateClusters } from "./cluster.js";
import { getRepos, getVisionDoc, loadConfig, loadEnvConfig, parseRepo } from "./config.js";
import { createBatchEmbedder } from "./embed-retry.js";
import {
  createEmbeddingProvider,
  effectiveEmbeddingConfigHash,
  type ProviderConfig,
  prepareEmbeddingText,
} from "./embeddings.js";
import { ProviderError, providerExcerpt } from "./errors.js";
import type { Changes, ScanSeen } from "./github/graphql/index.js";
import type { ListingEnd } from "./github/types.js";
import { GitHubClient } from "./github.js";
import { applyLabelActions, ensureLabelsExist, type LabelAction, labelSummary } from "./labels.js";
import { type ItemMetadata, itemMetadata, preserveItemMetadata, refreshedMetadata } from "./metadata.js";
import { classifyClusterRelation } from "./relations.js";
import { escapeTableCell, sanitizeTitle } from "./sanitize.js";
import { dropScanRecord, planScan, saveScanRecord, seenInFull } from "./scan-record.js";
import { buildScorerContext, rankPRs } from "./scorer.js";
import { cosineSimilarity, isZeroVector } from "./similarity.js";
import {
  nativeDimensionsKey,
  recordedNativeDimensions,
  STORED_BODY_SNIPPET_MAX_CHARS,
  VECTOR_GEOMETRY_VERSION,
  VectorStore,
} from "./store.js";
import type { EmbeddingProvider, PipelineContext, PRItem, StoreItem } from "./types.js";
import { checkVisionAlignment } from "./vision.js";
import { createWriteGate, resolveWriteMode } from "./write-gate.js";

/** One gate for a label-write block: apply only when --apply-labels and not --dry-run. */
function labelWriteGate(opts: { applyLabels?: boolean; dryRun?: boolean }) {
  return createWriteGate(resolveWriteMode({ apply: opts.applyLabels, dryRun: opts.dryRun }));
}

export type { PipelineContext };

// ── helpers ─────────────────────────────────────────────────────
export function parseDuration(s: string): string {
  const match = s.match(/^(\d+)(d|w|m)$/);
  if (!match) throw new Error(`Invalid duration: ${s}. Use format like 7d, 2w, 1m`);
  const [, num, unit] = match;
  const days = unit === "d" ? parseInt(num, 10) : unit === "w" ? parseInt(num, 10) * 7 : parseInt(num, 10) * 30;
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date.toISOString();
}

export function resolveRepos(repoOverride?: string): string[] {
  if (repoOverride) return [repoOverride];
  const config = loadConfig();
  return getRepos(config).map((r) => {
    const { owner, repo } = parseRepo(r);
    return `${owner}/${repo}`;
  });
}

// ── pipeline functions (used by individual commands and triage) ──

/**
 * `deferEmbedder` is for commands that never embed. Ollama tells its vector size only in answer to an embedding
 * request, and has to load the model for it. With this option the size comes from the database, where the last scan
 * recorded it, and Ollama is contacted only if something embeds after all.
 *
 * Leave it off before a scan, so that a provider that is down stops it before it reads anything from GitHub.
 */
export async function createPipelineContext(
  repoOverride?: string,
  options?: { dbPath?: string; deferEmbedder?: boolean },
): Promise<PipelineContext> {
  const config = loadConfig();
  const env = loadEnvConfig();
  const repoStr = repoOverride || config.repo || getRepos(config)[0];
  const { owner, repo } = parseRepo(repoStr);
  const repoFull = `${owner}/${repo}`;
  const github = new GitHubClient(env.GITHUB_TOKEN, owner, repo);
  const embedder = await createEmbeddingProvider({
    provider: env.EMBEDDING_PROVIDER,
    apiKey: env.EMBEDDING_API_KEY,
    model: env.EMBEDDING_MODEL,
    baseUrl: env.EMBEDDING_BASE_URL,
    dimensions: env.EMBEDDING_DIMENSIONS,
    recordedNativeDimensions: options?.deferEmbedder
      ? () => recordedNativeDimensions(env.EMBEDDING_PROVIDER, env.EMBEDDING_MODEL, options.dbPath)
      : undefined,
  });
  const store = new VectorStore(options?.dbPath, embedder.dimensions, env.EMBEDDING_MODEL, {
    incidentWindows: config.incidents ?? [],
  });
  return { config, env, owner, repo, repoFull, github, store, embedder };
}

/** Lets commands that never embed open this database without asking the provider for its vector size. */
function recordNativeDimensions(store: VectorStore, provider: string, model: string, embedder: EmbeddingProvider) {
  if (embedder.nativeDimensions === undefined) return;
  store.setMeta(nativeDimensionsKey(provider, model), String(embedder.nativeDimensions));
}

export async function reEmbedStoredItems(
  store: VectorStore,
  items: StoreItem[],
  embedder: EmbeddingProvider,
  providerConfig: Pick<ProviderConfig, "provider" | "model" | "baseUrl" | "dimensions">,
  batchSize: number,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  store.dropVecItems();
  store.initVecItems();

  let done = 0;
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const texts = batch.map((item) =>
      prepareEmbeddingText(
        {
          title: item.title,
          body: item.bodySnippet,
          type: item.type,
        },
        providerConfig.model,
      ),
    );
    const embeddings = await embedder.embedBatch(texts);
    for (let j = 0; j < batch.length; j++) {
      store.upsertEmbeddingOnly(batch[j].id, new Float32Array(embeddings[j]));
    }
    done += batch.length;
    onProgress?.(done, items.length);
  }

  store.setMeta("embedding_model", providerConfig.model);
  store.setMeta("embedding_dimensions", String(embedder.dimensions));
  store.setMeta("embedding_provider", providerConfig.provider);
  store.setMeta("embedding_config_hash", effectiveEmbeddingConfigHash(providerConfig, embedder.dimensions));
  recordNativeDimensions(store, providerConfig.provider, providerConfig.model, embedder);
  store.setMeta("schema_version", "1");
  // Every vector was just rewritten through upsertEmbeddingOnly, which
  // normalises, so the store now satisfies the current geometry. Without this
  // the guard would keep refusing a database the re-embed had already fixed,
  // and the guard's own error message tells people to run this command.
  store.setMeta("vector_geometry_version", VECTOR_GEOMETRY_VERSION);
}

export async function runScan(
  ctx: PipelineContext,
  opts: { since?: string; state?: string; useRest?: boolean; json?: boolean; full?: boolean },
) {
  const { config, env, repoFull, github, store } = ctx;
  const since = opts.since ? parseDuration(opts.since) : undefined;
  const stateArg = opts.state || "open";
  const states = (stateArg === "all" ? "open,closed" : stateArg).split(",") as Array<"open" | "closed">;

  // Only a scan of everything that is open can build on the last one and be built on
  const isDefaultScan = !opts.useRest && !since && stateArg === "open";
  const plan = isDefaultScan ? planScan(store, repoFull, config.max_prs, opts.full) : undefined;
  const storedAtStart = store.getUpdateTimes(repoFull);

  const allItems: PRItem[] = [];
  let changes: Changes | undefined;
  let seen: ScanSeen | undefined;

  if (opts.useRest) {
    // REST fallback — no deep scan signals
    const estimatedCalls = Math.ceil(config.max_prs / 100) * states.length * 2;
    const rateLimitWarning = github.formatRateLimitWarning(estimatedCalls);
    if (rateLimitWarning) console.log(chalk.yellow(rateLimitWarning));

    for (const state of states) {
      const spinner = ora(`Fetching ${state} PRs from ${repoFull} (REST)...`).start();
      const prs = await github.fetchPRs({
        since,
        state,
        maxItems: config.max_prs,
        onProgress: (fetched) => {
          spinner.text = `Fetching ${state} PRs... ${fetched} so far`;
        },
      });
      spinner.succeed(`Fetched ${prs.length} ${state} PRs`);

      const issueSpinner = ora(`Fetching ${state} issues...`).start();
      const issues = await github.fetchIssues({ since, state, maxItems: config.max_prs });
      issueSpinner.succeed(`Fetched ${issues.length} ${state} issues`);

      allItems.push(...prs, ...issues);
    }
  } else if (plan?.record) {
    const spinner = ora(`Checking what changed in ${repoFull} since ${plan.record.finishedAt}...`).start();
    changes = await github.fetchChangesGraphQL({
      ...plan.changes,
      onProgress: (done, all) => {
        spinner.text = `Refreshing open PRs... ${done}/${all}`;
      },
    });
    spinner.succeed(
      `Read ${changes.prs.length} PRs and ${changes.issues.length} issues in full, refreshed ${changes.unmovedPRs.length} other open PRs`,
    );
    allItems.push(...changes.prs, ...changes.issues);
    seen = changes.seen;
  } else {
    // GraphQL — gets CI, reviews, test files inline
    if (plan) ora().info(`Full pass: ${plan.fullPassBecause}`);
    for (const state of states) {
      const lists: Record<"PRs" | "issues", ListingEnd> = {
        PRs: { totalCount: 0, complete: true },
        issues: { totalCount: 0, complete: true },
      };
      const spinner = ora(`Fetching ${state} PRs from ${repoFull} (GraphQL)...`).start();
      const prs = await github.fetchPRsGraphQL({
        since,
        state,
        maxItems: config.max_prs,
        onProgress: (fetched, total) => {
          spinner.text = `Fetching ${state} PRs... ${fetched}/${total}`;
        },
        onEnd: (end) => {
          lists.PRs = end;
        },
      });
      spinner.succeed(`Fetched ${prs.length} ${state} PRs (with CI, reviews, tests)`);

      const issueSpinner = ora(`Fetching ${state} issues...`).start();
      const issues = await github.fetchIssuesGraphQL({
        since,
        state,
        maxItems: config.max_prs,
        onProgress: (fetched, total) => {
          issueSpinner.text = `Fetching ${state} issues... ${fetched}/${total}`;
        },
        onEnd: (end) => {
          lists.issues = end;
        },
      });
      issueSpinner.succeed(`Fetched ${issues.length} ${state} issues`);

      allItems.push(...prs, ...issues);
      seen = seenInFull(prs, issues, lists, config.max_prs);
    }
  }

  const rl = github.getRateLimit();
  console.log(chalk.dim(`API budget: ${rl.remaining}/${rl.limit} remaining`));

  // REST spells some authors differently, and a repeat scan would not read those issues again
  if (opts.useRest) dropScanRecord(store, repoFull);

  const refresh = (row: StoreItem, metadata: ItemMetadata) => {
    // Write only on drift so a quiet repo costs zero UPDATEs per scan.
    if (JSON.stringify(metadata) !== JSON.stringify(row.metadata)) store.refreshMetadata(row.id, metadata);
  };

  // Filter unchanged — also detect items with missing embeddings (crash recovery)
  const newItems: PRItem[] = [];
  let recovered = 0;
  for (const item of allItems) {
    const existing = store.getByNumber(repoFull, item.number);
    if (existing && existing.updatedAt === item.updatedAt) {
      // Check if embedding actually exists (crash recovery). Older versions stored all zeros when it failed.
      const hasEmbedding = !isZeroVector(store.getEmbedding(existing.id) ?? []);
      if (hasEmbedding) {
        // Unchanged text, but ciStatus/reviewCount/labels/closesIssues drift
        // without bumping updatedAt — keep them current, skip the embedding.
        refresh(existing, preserveItemMetadata(itemMetadata(item), existing.metadata));
      } else {
        recovered++;
        newItems.push(item);
      }
    } else {
      newItems.push(item);
    }
  }
  for (const pr of changes?.unmovedPRs ?? []) {
    const existing = store.getByNumber(repoFull, pr.number);
    // Another scan of the same database may have stored a newer version in the meantime
    if (existing?.updatedAt === pr.updatedAt) refresh(existing, refreshedMetadata(pr, existing.metadata));
  }
  const total = changes?.total ?? allItems.length;
  const skipped = total - newItems.length;

  if (skipped > 0 || recovered > 0) {
    let msg = `Skipping ${skipped} unchanged items`;
    if (recovered > 0) {
      msg += chalk.yellow(`, resuming ${recovered} items with missing embeddings`);
    }
    msg += `, embedding ${newItems.length} new/updated`;
    console.log(chalk.dim(msg));
  }

  // Embed and store
  const { embedder } = ctx;

  // Store/update embedding metadata on every scan. The hash includes the
  // embed-text format version, so changing prepareEmbeddingText trips the warning.
  const configHash = effectiveEmbeddingConfigHash(
    {
      provider: env.EMBEDDING_PROVIDER,
      model: env.EMBEDDING_MODEL,
      baseUrl: env.EMBEDDING_BASE_URL,
      dimensions: env.EMBEDDING_DIMENSIONS,
    },
    embedder.dimensions,
  );
  // Checked and recorded under one lock, so that no other scan can store its first vectors in between.
  store.exclusively(() => {
    const storedHash = store.getMeta("embedding_config_hash");
    if (storedHash && storedHash !== configHash && store.hasEmbeddings()) {
      throw new Error(
        `embedding configuration changed (was ${storedHash}, now ${configHash}) while the database still contains ` +
          "vectors from the previous configuration. Run `prism re-embed` to rebuild all vectors, or `prism reset` " +
          "to start fresh.",
      );
    }
    store.setMeta("embedding_model", env.EMBEDDING_MODEL);
    store.setMeta("embedding_dimensions", String(embedder.dimensions));
    store.setMeta("embedding_provider", env.EMBEDDING_PROVIDER);
    store.setMeta("embedding_config_hash", configHash);
    recordNativeDimensions(store, env.EMBEDDING_PROVIDER, env.EMBEDDING_MODEL, embedder);
    store.setMeta("schema_version", "1");
    store.resizeEmptyVecItems();
  });

  const embedSpinner = ora(`Embedding ${newItems.length} items...`).start();
  const BATCH_SIZE = config.batch_size || (env.EMBEDDING_PROVIDER === "ollama" ? 50 : 10);
  let embedded = 0;
  const withoutVector: string[] = [];
  let firstRefusal: ProviderError | undefined;
  const embedBatch = createBatchEmbedder(embedder, {
    onWait: (reason) => {
      embedSpinner.text = `${reason} (${embedded}/${newItems.length})`;
    },
  });

  const stop = (error: unknown): never => {
    embedSpinner.fail(
      `Embedding stopped, ${embedded} of ${newItems.length} items are stored. Run \`prism scan\` again for the rest.`,
    );
    throw error;
  };

  for (let i = 0; i < newItems.length; i += BATCH_SIZE) {
    const batch = newItems.slice(i, i + BATCH_SIZE);
    const texts = batch.map((item) => prepareEmbeddingText(item, env.EMBEDDING_MODEL));
    const vectors = await embedBatch(texts).catch(stop);
    const rows: Array<Parameters<VectorStore["upsert"]>[0]> = [];

    for (let j = 0; j < batch.length; j++) {
      const item = batch[j];
      const vector = vectors[j];
      if (vector instanceof ProviderError) {
        withoutVector.push(`#${item.number}`);
        firstRefusal ??= vector;
      }

      const existing = store.getByNumber(repoFull, item.number);
      // Keep a newer version that another scan stored since this one started. A row that was newer from the start is
      // replaced: the time went back on GitHub, and the item would count as changed in every scan.
      const storedAt = existing?.updatedAt;
      if (storedAt && storedAt > item.updatedAt && storedAt !== storedAtStart.get(item.number)) continue;
      const metadata = preserveItemMetadata(itemMetadata(item), existing?.metadata);

      rows.push({
        id: `${repoFull}:${item.type}:${item.number}`,
        type: item.type,
        number: item.number,
        repo: repoFull,
        title: item.title,
        bodySnippet: item.body.slice(0, STORED_BODY_SNIPPET_MAX_CHARS),
        embedding: vector instanceof ProviderError ? null : new Float32Array(vector),
        metadata,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      });
    }

    // Per-batch commit — crash-safe, already-embedded items persist. Until the first batch is stored, a scan with other
    // settings is let in, and a re-embed can change them at any time: they must still be the ones of these vectors.
    try {
      store.exclusively(() => {
        if (store.getMeta("embedding_config_hash") !== configHash) {
          throw new Error(
            `another scan of this database runs with other embedding settings: ${store.getMeta("embedding_model")}, ` +
              `${store.getMeta("embedding_dimensions")} dimensions. this one stored nothing more. settle on one ` +
              "setting and run `prism scan` with it",
          );
        }
        for (const row of rows) store.upsert(row);
      });
    } catch (error) {
      stop(error);
    }

    embedded += batch.length;
    store.setMeta("embed_checkpoint", String(embedded));
    store.setMeta("embed_total", String(newItems.length));
    embedSpinner.text = `Embedding... ${embedded}/${newItems.length}`;
  }

  store.setMeta("last_embed_date", new Date().toISOString());
  const leftOut = plan && seen && saveScanRecord(store, repoFull, config.max_prs, seen, plan.record);

  let embedMsg = `Embedded ${newItems.length - withoutVector.length} new items (${skipped} unchanged, ${total} total)`;
  if (firstRefusal) {
    const reason = providerExcerpt(firstRefusal.detail ?? firstRefusal.reason, [env.EMBEDDING_API_KEY]);
    const named = withoutVector.slice(0, 10).join(", ");
    const more = withoutVector.length > 10 ? ` and ${withoutVector.length - 10} more` : "";
    embedMsg += chalk.yellow(
      ` (no vector for ${named}${more}: left out of clustering, the next scan tries again. ` +
        `Reason for ${withoutVector[0]}: ${reason})`,
    );
  }
  embedSpinner.succeed(embedMsg);
  if (leftOut) ora().warn(leftOut);

  const stats = store.getStats(repoFull);

  if (opts.json) {
    console.log(
      JSON.stringify({
        command: "scan",
        repo: repoFull,
        newItems: newItems.length,
        withoutVector: withoutVector.length,
        skipped,
        total,
        ...stats,
      }),
    );
  } else {
    console.log(chalk.bold(`\nDatabase: ${stats.prs} PRs, ${stats.issues} issues, ${stats.diffs} cached diffs`));
  }
}

export async function runDupes(
  ctx: PipelineContext,
  opts: { threshold?: number; applyLabels?: boolean; dryRun?: boolean; json?: boolean; output?: string },
) {
  const { config, env, owner, repo, repoFull, store } = ctx;
  const threshold = opts.threshold ?? config.thresholds.duplicate_similarity;
  const items = store.getAllItems(repoFull) as unknown as PRItem[];

  if (items.length === 0) {
    console.log(chalk.red("no data found. run `prism scan` first."));
    return [];
  }

  const spinner = ora("Clustering duplicates...").start();

  const clusters = findDuplicateClusters(store, items, {
    threshold,
    repo: repoFull,
    includeBotAuthors: config.cluster.include_bot_authors,
    botAuthors: new Set(config.cluster.bot_authors),
  });
  spinner.succeed(`Found ${clusters.length} duplicate clusters`);

  if (opts.json) {
    for (const c of clusters) {
      const rel = classifyClusterRelation(c.items);
      console.log(
        JSON.stringify({
          id: c.id,
          size: c.items.length,
          avgSimilarity: c.avgSimilarity,
          minSimilarity: c.minSimilarity,
          bestPick: c.bestPick.number,
          theme: sanitizeTitle(c.theme),
          ...(rel.relation !== undefined ? { relation: rel.relation, closingEdges: rel.closingEdges } : {}),
          items: c.items.map((i) => ({
            number: i.number,
            type: i.type,
            title: sanitizeTitle(i.title),
            score: i.score,
          })),
        }),
      );
    }
    return clusters;
  }

  if (opts.output === "markdown") {
    let md = `## duplicate clusters\n\n`;
    md += `| # | Size | Avg Sim | Min Sim | Best Pick | Theme |\n`;
    md += `|---|------|---------|---------|-----------|-------|\n`;
    for (const c of clusters) {
      const theme = escapeTableCell(c.theme, 60);
      md += `| ${c.id} | ${c.items.length} | ${(c.avgSimilarity * 100).toFixed(1)}% | ${(c.minSimilarity * 100).toFixed(1)}% | #${c.bestPick.number} | ${theme} |\n`;
    }
    md += `\nTotal: ${clusters.reduce((s, c) => s + c.items.length, 0)} items across ${clusters.length} clusters\n`;
    console.log(md);
    return clusters;
  }

  const table = new Table({
    head: ["#", "Size", "Avg Sim", "Min Sim", "Best Pick", "Theme"],
    colWidths: [6, 6, 10, 10, 12, 44],
  });

  for (const cluster of clusters) {
    table.push([
      cluster.id,
      cluster.items.length,
      `${(cluster.avgSimilarity * 100).toFixed(1)}%`,
      `${(cluster.minSimilarity * 100).toFixed(1)}%`,
      `#${cluster.bestPick.number}`,
      sanitizeTitle(cluster.theme, 42),
    ]);
  }

  console.log(table.toString());
  console.log(
    chalk.dim(`\nTotal: ${clusters.reduce((s, c) => s + c.items.length, 0)} items across ${clusters.length} clusters`),
  );

  if (opts.applyLabels || opts.dryRun) {
    const github = new GitHubClient(env.GITHUB_TOKEN, owner, repo, labelWriteGate(opts));
    if (opts.applyLabels) await ensureLabelsExist(github, config);

    const actions: LabelAction[] = [];
    for (const cluster of clusters) {
      for (const item of cluster.items) {
        actions.push({
          number: item.number,
          action: "add",
          label: config.labels.duplicate,
          reason: `Cluster #${cluster.id} (${cluster.items.length} items)`,
        });
      }
      actions.push({
        number: cluster.bestPick.number,
        action: "add",
        label: config.labels.top_pick,
        reason: `Best pick in cluster #${cluster.id}`,
      });
    }

    const sent = await applyLabelActions(github, actions, opts.dryRun);
    console.log(chalk.green(`\n${labelSummary(actions.length, sent.length, opts.dryRun)}`));
  }

  return clusters;
}

export async function runDupesMulti(
  ctx: PipelineContext,
  repos: string[],
  opts: { threshold?: number; applyLabels?: boolean; dryRun?: boolean; json?: boolean; output?: string },
) {
  const { config, store } = ctx;
  const threshold = opts.threshold ?? config.thresholds.duplicate_similarity;
  const items = store.getAllItemsMulti(repos) as unknown as PRItem[];

  if (items.length === 0) {
    console.log(chalk.red("no data found. run `prism scan` first."));
    return [];
  }

  const spinner = ora(`Clustering duplicates across ${repos.length} repos...`).start();
  const clusters = findDuplicateClusters(store, items, {
    threshold,
    repo: repos,
    includeBotAuthors: config.cluster.include_bot_authors,
    botAuthors: new Set(config.cluster.bot_authors),
  });
  spinner.succeed(`Found ${clusters.length} duplicate clusters across ${repos.length} repos`);

  // Count cross-repo clusters
  const crossRepoClusters = clusters.filter((c) => {
    const clusterRepos = new Set(c.items.map((i) => i.repo));
    return clusterRepos.size > 1;
  });
  if (crossRepoClusters.length > 0) {
    console.log(chalk.cyan(`  ${crossRepoClusters.length} cross-repo clusters detected`));
  }

  if (opts.json) {
    for (const c of clusters) {
      console.log(
        JSON.stringify({
          id: c.id,
          size: c.items.length,
          avgSimilarity: c.avgSimilarity,
          minSimilarity: c.minSimilarity,
          bestPick: { number: c.bestPick.number, repo: c.bestPick.repo },
          theme: sanitizeTitle(c.theme),
          crossRepo: new Set(c.items.map((i) => i.repo)).size > 1,
          items: c.items.map((i) => ({
            number: i.number,
            repo: i.repo,
            type: i.type,
            title: sanitizeTitle(i.title),
            score: i.score,
          })),
        }),
      );
    }
    return clusters;
  }

  if (opts.output === "markdown") {
    let md = `## duplicate clusters (${repos.length} repos)\n\n`;
    md += `| # | Size | Avg Sim | Min Sim | Best Pick | Theme |\n`;
    md += `|---|------|---------|---------|-----------|-------|\n`;
    for (const c of clusters) {
      const theme = escapeTableCell(c.theme, 60);
      const bestLabel = `[${c.bestPick.repo}] #${c.bestPick.number}`;
      md += `| ${c.id} | ${c.items.length} | ${(c.avgSimilarity * 100).toFixed(1)}% | ${(c.minSimilarity * 100).toFixed(1)}% | ${bestLabel} | ${theme} |\n`;
    }
    md += `\nTotal: ${clusters.reduce((s, c) => s + c.items.length, 0)} items across ${clusters.length} clusters\n`;
    if (crossRepoClusters.length > 0) {
      md += `Cross-repo clusters: ${crossRepoClusters.length}\n`;
    }
    console.log(md);
    return clusters;
  }

  const table = new Table({
    head: ["#", "Size", "Avg Sim", "Min Sim", "Best Pick", "Theme"],
    colWidths: [6, 6, 10, 10, 28, 36],
  });

  for (const cluster of clusters) {
    const bestLabel = `[${cluster.bestPick.repo}] #${cluster.bestPick.number}`;
    table.push([
      cluster.id,
      cluster.items.length,
      `${(cluster.avgSimilarity * 100).toFixed(1)}%`,
      `${(cluster.minSimilarity * 100).toFixed(1)}%`,
      bestLabel,
      sanitizeTitle(cluster.theme, 34),
    ]);
  }

  console.log(table.toString());
  console.log(
    chalk.dim(`\nTotal: ${clusters.reduce((s, c) => s + c.items.length, 0)} items across ${clusters.length} clusters`),
  );

  // Labels need per-repo GitHub clients
  if (opts.applyLabels || opts.dryRun) {
    const env = ctx.env;
    for (const repoStr of repos) {
      const { owner, repo } = parseRepo(repoStr);
      const github = new GitHubClient(env.GITHUB_TOKEN, owner, repo, labelWriteGate(opts));
      if (opts.applyLabels) await ensureLabelsExist(github, config);

      const actions: LabelAction[] = [];
      for (const cluster of clusters) {
        for (const item of cluster.items.filter((i) => i.repo === repoStr)) {
          actions.push({
            number: item.number,
            action: "add",
            label: config.labels.duplicate,
            reason: `Cluster #${cluster.id} (${cluster.items.length} items)`,
          });
        }
        if (cluster.bestPick.repo === repoStr) {
          actions.push({
            number: cluster.bestPick.number,
            action: "add",
            label: config.labels.top_pick,
            reason: `Best pick in cluster #${cluster.id}`,
          });
        }
      }

      if (actions.length > 0) {
        const sent = await applyLabelActions(github, actions, opts.dryRun);
        console.log(chalk.green(`\n${labelSummary(actions.length, sent.length, opts.dryRun, repoStr)}`));
      }
    }
  }

  return clusters;
}

export async function runRank(ctx: PipelineContext, opts: { top?: number; explain?: boolean; json?: boolean }) {
  const { config, repoFull, github, store } = ctx;
  const items = store.getAllItems(repoFull) as unknown as PRItem[];

  if (items.length === 0) {
    console.log(chalk.red("no data found. run `prism scan` first."));
    return [];
  }

  const spinner = ora("Building scorer context...").start();
  const context = await buildScorerContext(items, github, store, repoFull);
  spinner.succeed("Scorer context ready");

  const ranked = rankPRs(items, config, context);
  const top = ranked.slice(0, opts.top || 20);

  if (opts.json) {
    for (const pr of top) {
      console.log(
        JSON.stringify({
          number: pr.number,
          type: pr.type,
          score: pr.score,
          author: pr.author,
          title: sanitizeTitle(pr.title),
          signals: pr.signals,
        }),
      );
    }
    return ranked;
  }

  const table = new Table({
    head: ["Rank", "#", "Score", "Author", "Title"],
    colWidths: [6, 8, 8, 16, 50],
  });

  top.forEach((pr, i) => {
    table.push([
      i + 1,
      pr.number,
      pr.score.toFixed(2),
      (pr.author || "unknown").slice(0, 14),
      sanitizeTitle(pr.title, 48),
    ]);
  });

  console.log(table.toString());

  if (opts.explain) {
    const weights = config.scoring.weights;
    console.log(chalk.bold("\nsignal breakdown:\n"));
    const explainTable = new Table({
      head: ["#", "Tests", "CI", "Diff", "Author", "Desc", "Reviews", "Recency", "Total"],
      colWidths: [8, 8, 8, 8, 8, 8, 8, 8, 8],
    });
    for (const pr of top) {
      const s = pr.signals;
      const hasDiff = s.diffSize >= 0;
      explainTable.push([
        pr.number,
        (s.hasTests * weights.has_tests).toFixed(2),
        (s.ciPassing * weights.ci_passing).toFixed(2),
        hasDiff ? (s.diffSize * weights.diff_size_penalty).toFixed(2) : "n/a",
        (s.authorHistory * weights.author_history).toFixed(2),
        (s.descriptionQuality * weights.description_quality).toFixed(2),
        (s.reviewApprovals * weights.review_approvals).toFixed(2),
        ((s.recency ?? 0) * 0.05).toFixed(2),
        pr.score.toFixed(2),
      ]);
    }
    console.log(explainTable.toString());
  }

  return ranked;
}

export async function runVision(
  ctx: PipelineContext,
  opts: {
    doc?: string;
    applyLabels?: boolean;
    dryRun?: boolean;
    json?: boolean;
    output?: string;
    stats?: boolean;
    detail?: boolean;
  },
) {
  const { config, env, owner, repo, repoFull, github, store } = ctx;
  let docPath = opts.doc || getVisionDoc(config, repoFull);

  if (!docPath || !existsSync(docPath)) {
    const fetchSpinner = ora("Fetching vision document from repo...").start();
    for (const candidate of ["VISION.md", "README.md"]) {
      const content = await github.fetchFileContent(candidate);
      if (content) {
        const localPath = resolve(process.cwd(), "data", candidate);
        mkdirSync(resolve(process.cwd(), "data"), { recursive: true });
        writeFileSync(localPath, content);
        docPath = localPath;
        fetchSpinner.succeed(`Using ${candidate} from repo as vision document`);
        break;
      }
    }
    if (!docPath || !existsSync(docPath)) {
      console.log(chalk.yellow("No vision document found locally or in repo (tried VISION.md, README.md)"));
      return null;
    }
  }

  const spinner = ora("Checking vision alignment...").start();
  const scores = await checkVisionAlignment(store, ctx.embedder, config, docPath, repoFull);
  spinner.succeed("Vision alignment checked");

  if (opts.json) {
    for (const s of scores) {
      console.log(JSON.stringify(s));
    }
    return scores;
  }

  const aligned = scores.filter((s) => s.classification === "aligned");
  const drifting = scores.filter((s) => s.classification === "drifting");
  const offVision = scores.filter((s) => s.classification === "off-vision");

  if (opts.output === "markdown") {
    let md = `## vision alignment\n\n`;
    md += `- **Aligned:** ${aligned.length}\n`;
    md += `- **Drifting:** ${drifting.length}\n`;
    md += `- **Off-vision:** ${offVision.length}\n`;
    if (offVision.length > 0) {
      md += `\n### off-vision items\n\n`;
      md += `| # | Score | Matched Section |\n`;
      md += `|---|-------|-----------------|\n`;
      for (const s of offVision.slice(0, 20)) {
        md += `| #${s.prNumber} | ${s.score.toFixed(2)} | ${escapeTableCell(s.matchedSection, 60)} |\n`;
      }
    }
    console.log(md);
    return scores;
  }

  console.log(chalk.green(`  Aligned: ${aligned.length}`));
  console.log(chalk.yellow(`  Drifting: ${drifting.length}`));
  console.log(chalk.red(`  Off-vision: ${offVision.length}`));

  // Stats: histogram and section breakdown
  if (opts.stats) {
    const total = scores.length;
    const pctAligned = ((aligned.length / total) * 100).toFixed(0);
    const pctDrifting = ((drifting.length / total) * 100).toFixed(0);
    const pctOff = ((offVision.length / total) * 100).toFixed(0);
    const barWidth = 40;
    const barA = chalk.green("█".repeat(Math.round((aligned.length / total) * barWidth)));
    const barD = chalk.yellow("█".repeat(Math.round((drifting.length / total) * barWidth)));
    const barO = chalk.red("█".repeat(Math.round((offVision.length / total) * barWidth)));

    console.log(chalk.bold("\n  distribution:"));
    console.log(`  aligned  ${barA} ${pctAligned}% (${aligned.length})`);
    console.log(`  drifting ${barD} ${pctDrifting}% (${drifting.length})`);
    console.log(`  off      ${barO} ${pctOff}% (${offVision.length})`);

    // Section breakdown
    const sectionCounts = new Map<string, { aligned: number; drifting: number; off: number }>();
    for (const s of scores) {
      const section = s.matchedSection || "(no match)";
      const entry = sectionCounts.get(section) || { aligned: 0, drifting: 0, off: 0 };
      if (s.classification === "aligned") entry.aligned++;
      else if (s.classification === "drifting") entry.drifting++;
      else entry.off++;
      sectionCounts.set(section, entry);
    }

    if (sectionCounts.size > 0) {
      console.log(chalk.bold("\n  section breakdown:"));
      const sectionTable = new Table({
        head: ["Section", "Aligned", "Drifting", "Off"],
        colWidths: [40, 10, 10, 10],
      });
      const sorted = [...sectionCounts.entries()].sort(
        (a, b) => b[1].aligned + b[1].drifting + b[1].off - (a[1].aligned + a[1].drifting + a[1].off),
      );
      for (const [section, counts] of sorted.slice(0, 15)) {
        sectionTable.push([section.slice(0, 38), counts.aligned, counts.drifting, counts.off]);
      }
      console.log(sectionTable.toString());
    }
  }

  // Detail: per-item table
  if (opts.detail) {
    console.log(chalk.bold("\n  per-item detail:"));
    const detailTable = new Table({
      head: ["#", "Score", "Status", "Matched Section"],
      colWidths: [8, 8, 12, 50],
    });
    const statusColor = (c: string) =>
      c === "aligned" ? chalk.green(c) : c === "drifting" ? chalk.yellow(c) : chalk.red(c);
    for (const s of scores.slice(0, 50)) {
      detailTable.push([
        s.prNumber,
        s.score.toFixed(2),
        statusColor(s.classification),
        sanitizeTitle(s.matchedSection, 48),
      ]);
    }
    console.log(detailTable.toString());
    if (scores.length > 50) {
      console.log(chalk.dim(`  ... and ${scores.length - 50} more (${scores.length} total)`));
    }
  }

  if (offVision.length > 0 && !opts.detail) {
    console.log(chalk.bold("\nOff-vision PRs:"));
    const table = new Table({ head: ["#", "Score", "Matched Section"], colWidths: [8, 8, 50] });
    for (const s of offVision.slice(0, 20)) {
      table.push([s.prNumber, s.score.toFixed(2), sanitizeTitle(s.matchedSection, 48)]);
    }
    console.log(table.toString());
  }

  if (opts.applyLabels || opts.dryRun) {
    const labelGithub = new GitHubClient(env.GITHUB_TOKEN, owner, repo, labelWriteGate(opts));
    if (opts.applyLabels) await ensureLabelsExist(labelGithub, config);

    const actions: LabelAction[] = scores.map((s) => ({
      number: s.prNumber,
      action: "add" as const,
      label: config.labels[s.classification === "off-vision" ? "off_vision" : s.classification],
      reason: `Vision score: ${s.score.toFixed(2)} → ${s.classification}`,
    }));

    const sent = await applyLabelActions(labelGithub, actions, opts.dryRun);
    console.log(chalk.green(`\n${labelSummary(actions.length, sent.length, opts.dryRun)}`));
  }

  return scores;
}

export async function runCompare(
  ctx: PipelineContext,
  number1: number,
  number2: number,
  opts: { json?: boolean },
): Promise<{ similarity: number; item1: any; item2: any } | null> {
  const { repoFull, store } = ctx;

  const item1 = store.getByNumber(repoFull, number1);
  const item2 = store.getByNumber(repoFull, number2);

  if (!item1) {
    console.log(chalk.red(`#${number1} not found in database. Run \`prism scan\` first.`));
    return null;
  }
  if (!item2) {
    console.log(chalk.red(`#${number2} not found in database. Run \`prism scan\` first.`));
    return null;
  }

  const emb1 = store.getEmbedding(item1.id);
  const emb2 = store.getEmbedding(item2.id);

  if (!emb1 || !emb2) {
    console.log(chalk.red("One or both items have no embeddings. Run `prism scan` first."));
    return null;
  }

  if (isZeroVector(emb1) || isZeroVector(emb2)) {
    console.log(chalk.yellow("One or both items have zero-vector embeddings (failed embedding). Cannot compare."));
    return null;
  }

  const similarity = cosineSimilarity(emb1, emb2);

  if (opts.json) {
    console.log(
      JSON.stringify({
        command: "compare",
        similarity,
        item1: { number: number1, type: item1.type, title: sanitizeTitle(item1.title) },
        item2: { number: number2, type: item2.type, title: sanitizeTitle(item2.title) },
      }),
    );
  } else {
    console.log(chalk.bold(`\nComparing #${number1} vs #${number2}\n`));
    console.log(`  #${number1}: ${sanitizeTitle(item1.title)}`);
    console.log(`  #${number2}: ${sanitizeTitle(item2.title)}`);
    console.log();

    const simPct = (similarity * 100).toFixed(1);
    const color = similarity >= 0.85 ? chalk.red : similarity >= 0.65 ? chalk.yellow : chalk.green;
    console.log(`  Similarity: ${color(`${simPct}%`)}`);

    if (similarity >= 0.85) {
      console.log(chalk.red("  → Likely duplicates"));
    } else if (similarity >= 0.65) {
      console.log(chalk.yellow("  → Related but distinct"));
    } else {
      console.log(chalk.green("  → Unrelated"));
    }
  }

  return { similarity, item1, item2 };
}
