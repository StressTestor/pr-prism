import { existsSync } from "node:fs";
import { JevDecisionStore } from "../../decisions/decision-store.js";
import { resolveRepos } from "../../pipeline.js";
import { DurableReviewQueue } from "../../review-queue.js";

function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Opens the decisions database if the file exists. An existing file that
 * cannot be opened (corrupt, locked, wrong format) throws: continuing without
 * it would silently drop every stored decision from the command's output.
 */
export function openDecisionStore(dbPath: string): JevDecisionStore | undefined {
  if (!existsSync(dbPath)) return undefined;
  try {
    return new JevDecisionStore(dbPath);
  } catch (e) {
    throw new Error(`cannot open decisions database at ${dbPath}: ${describeError(e)}`);
  }
}

/** Same contract as openDecisionStore, for the durable review queue. */
export function openReviewQueue(dbPath: string): DurableReviewQueue | undefined {
  if (!existsSync(dbPath)) return undefined;
  try {
    return new DurableReviewQueue(dbPath);
  } catch (e) {
    throw new Error(`cannot open review queue at ${dbPath}: ${describeError(e)}`);
  }
}

/**
 * Reports a read-only inspection step that could not complete. The command
 * keeps going so the rest of the report is still useful, but the gap is
 * visible on stderr (stdout stays parseable for --json).
 */
export function warnSkipped(what: string, e: unknown): void {
  process.stderr.write(`warning: could not read ${what}: ${describeError(e)}\n`);
}

/** Repository from --repo, else the first configured repository. Never guesses. */
export function requireRepo(repoOverride?: string): string {
  const [repo] = resolveRepos(repoOverride);
  if (!repo) {
    throw new Error("no repository configured. pass --repo owner/name or set `repo` in prism.config.yaml");
  }
  return repo;
}
