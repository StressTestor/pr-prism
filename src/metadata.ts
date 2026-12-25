import type { PRItem } from "./types.js";

/**
 * Single source for an item's stored metadata: used for new-item upserts, the
 * unchanged-item refresh, and the App path's backlog scan, so drifting fields
 * cannot diverge between them.
 *
 * Its own module rather than living beside the CLI pipeline, because the
 * server imports it and should not pull a spinner, a GitHub client and an
 * embedder factory along with it.
 */
/**
 * The stored-metadata shape. Named so a partial writer (the webhook path, which
 * can only observe some fields) is checked against it by the compiler instead
 * of asserting the key names at runtime.
 */
export type MetadataProvenance = "graphql" | "rest" | "mixed";

export type ItemMetadata = {
  author: string;
  authorIsBot: boolean | undefined;
  state: string;
  closedAt: string | undefined;
  labels: string[];
  additions: number | undefined;
  deletions: number | undefined;
  changedFiles: number | undefined;
  ciStatus: PRItem["ciStatus"];
  reviewCount: number | undefined;
  hasTests: boolean | undefined;
  bodyLength: number;
  nodeId: string | undefined;
  headRefOid: string | undefined;
  closesIssues: number[] | undefined;
  provenance?: MetadataProvenance;
};

export function itemMetadata(item: PRItem, source?: "graphql" | "rest"): ItemMetadata {
  const isGraphQL =
    source === "graphql" ||
    (source === undefined &&
      (item.ciStatus !== undefined ||
        item.reviewCount !== undefined ||
        item.hasTests !== undefined ||
        item.closesIssues !== undefined));

  return {
    author: item.author,
    authorIsBot: item.authorIsBot,
    state: item.state,
    closedAt: item.closedAt,
    labels: item.labels,
    additions: item.additions,
    deletions: item.deletions,
    changedFiles: item.changedFiles,
    ciStatus: item.ciStatus,
    reviewCount: item.reviewCount,
    hasTests: item.hasTests,
    bodyLength: item.body ? item.body.length : 0,
    nodeId: item.nodeId,
    headRefOid: item.headRefOid,
    closesIssues: item.closesIssues,
    provenance: isGraphQL ? "graphql" : "rest",
  };
}

/**
 * Merges fresh item metadata with the stored copy for a lower-fidelity scan
 * (REST), which cannot observe every field.
 *
 * Fields that drift independently of the head commit (ciStatus, reviewCount,
 * closesIssues) always take the fresh value: when the scan did not fetch them
 * they become unknown rather than keeping a value that may be wrong. Fields
 * derived from the head commit's diff (hasTests, additions, deletions,
 * changedFiles) are kept only while the head commit is provably unchanged.
 * nodeId and headRefOid are identifiers and fall back to the stored value.
 */
export function preserveItemMetadata(
  fresh: ItemMetadata,
  existing?: Record<string, unknown> | ItemMetadata,
): ItemMetadata {
  if (!existing) {
    return fresh;
  }

  const headRefOid = fresh.headRefOid !== undefined ? fresh.headRefOid : (existing.headRefOid as string | undefined);
  const nodeId = fresh.nodeId !== undefined ? fresh.nodeId : (existing.nodeId as string | undefined);

  const headUnchanged =
    fresh.headRefOid !== undefined && existing.headRefOid !== undefined && fresh.headRefOid === existing.headRefOid;
  const keep = <T>(freshValue: T | undefined, key: string): T | undefined =>
    freshValue !== undefined
      ? freshValue
      : headUnchanged
        ? ((existing as Record<string, unknown>)[key] as T | undefined)
        : undefined;

  const hasTests = keep(fresh.hasTests, "hasTests");
  const additions = keep(fresh.additions, "additions");
  const deletions = keep(fresh.deletions, "deletions");
  const changedFiles = keep(fresh.changedFiles, "changedFiles");

  const hasGraphQLFields =
    fresh.ciStatus !== undefined ||
    fresh.reviewCount !== undefined ||
    fresh.closesIssues !== undefined ||
    hasTests !== undefined;
  const provenance: MetadataProvenance = fresh.provenance === "graphql" || hasGraphQLFields ? "graphql" : "rest";

  return {
    ...fresh,
    hasTests,
    additions,
    deletions,
    changedFiles,
    headRefOid,
    nodeId,
    provenance,
  };
}

/**
 * Metadata of a PR that a repeat scan only refreshed. Its head commit is the stored one, so what was read from the diff
 * still holds, and so does the length of the body, because editing it would have moved updatedAt.
 */
export function refreshedMetadata(pr: PRItem, stored: Record<string, unknown>): ItemMetadata {
  return { ...preserveItemMetadata(itemMetadata(pr), stored), bodyLength: stored.bodyLength as number };
}
