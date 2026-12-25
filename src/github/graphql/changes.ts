import type { PRItem } from "../../types.js";
import { normalizeGraphQLIssue, normalizeGraphQLPR } from "../normalization/items.js";
import type { GitHubContext } from "../types.js";
import { limitInFlight } from "./in-flight.js";
import { fetchIssuesGraphQL } from "./issues.js";
import { AdaptivePageSize, MIN_GRAPHQL_PAGE_SIZE } from "./page-size.js";
import { fetchPRsGraphQL, warnIfClosingRefsTruncated } from "./prs.js";
import { ISSUES_BY_ID_QUERY, PRS_BY_ID_QUERY, PRS_REFRESH_QUERY } from "./queries.js";

/**
 * GitHub caps GraphQL at 100 concurrent requests and 60 s of CPU time per minute. Four at a time has been accepted live
 * for 111 requests of 100 PRs each; more than that is untested.
 */
const MAX_IN_FLIGHT = 4;

/** A stored row, as far as it matters for reading it again. */
export interface StoredItem {
  number: number;
  nodeId: string;
  updatedAt: string;
}

export interface StoredPR extends StoredItem {
  headRefOid: string;
  /** Its row has no vector, so title and body are needed even if it did not move. */
  readInFull: boolean;
}

export interface ChangesOptions {
  maxItems: number;
  /** Read each listing in full down to this updatedAt. Undefined reads all of it. */
  prsSince?: string;
  issuesSince?: string;
  /** Every PR that was open when the last scan finished. */
  openPRs: StoredPR[];
  /** Issues whose row has no vector. */
  issuesToRead: StoredItem[];
  onProgress?: (refreshed: number, total: number) => void;
}

export interface Changes {
  /** Read in full, in the order of a full listing. */
  prs: PRItem[];
  issues: PRItem[];
  /** Open PRs with the updatedAt and head commit they had before. Title, body and diff were not read. */
  unmovedPRs: PRItem[];
  /** How many items a full listing would return, at most maxItems of each kind. */
  total: number;
  /** updatedAt of the first row of each listing, undefined when it had no row to read. */
  newestPR?: string;
  newestIssue?: string;
}

/**
 * What can have changed since the last finished scan: the top of both listings in full, and for every other PR that was
 * open then, the few fields that move without touching updatedAt.
 */
export async function fetchChangesGraphQL(unlimited: GitHubContext, opts: ChangesOptions): Promise<Changes> {
  const context = limitInFlight(unlimited, MAX_IN_FLIGHT);
  const [prs, issues] = await Promise.all([readPRs(context, opts), readIssues(context, opts)]);
  return {
    prs: prs.inFull,
    unmovedPRs: prs.unmoved,
    issues: issues.inFull,
    // At least what was seen open: an item can reopen after the listing was read
    total:
      Math.max(prs.inFull.length + prs.unmoved.length, Math.min(prs.total, opts.maxItems)) +
      Math.max(issues.inFull.length, Math.min(issues.total, opts.maxItems)),
    newestPR: prs.newest,
    newestIssue: issues.newest,
  };
}

async function readPRs(context: GitHubContext, { maxItems, prsSince, openPRs, onProgress }: ChangesOptions) {
  const repoFull = `${context.owner}/${context.repo}`;
  let total = 0;
  const isOlder = (pr: StoredPR) => prsSince !== undefined && Date.parse(pr.updatedAt) < Date.parse(prsSince);
  const older = openPRs.filter(isOlder);

  const readRecent = async () => {
    const listed = await fetchPRsGraphQL(context, {
      since: prsSince,
      maxItems,
      onTotal: (count) => {
        total = count;
      },
    });
    // Most known PRs from this stretch that the listing did not return are closed now. But a PR can also sit far below
    // the updatedAt it reports, so they are read by id.
    const isListed = new Set(listed.map((pr) => pr.number));
    const missing = openPRs.filter((pr) => !isOlder(pr) && !isListed.has(pr.number));
    return { listed, isListed, missing: await readOpen(context, PRS_BY_ID_QUERY, missing) };
  };
  const [recent, refreshed, withoutVector] = await Promise.all([
    readRecent(),
    readOpen(
      context,
      PRS_REFRESH_QUERY,
      older.filter((pr) => !pr.readInFull),
      onProgress,
    ),
    readOpen(
      context,
      PRS_BY_ID_QUERY,
      older.filter((pr) => pr.readInFull),
    ),
  ]);

  const { listed, isListed, missing } = recent;
  const others: Array<[StoredPR, PRItem]> = [];
  const unmoved = new Set<PRItem>();
  const moved: StoredPR[] = [];
  for (const [before, node] of refreshed) {
    if (isListed.has(before.number)) continue;
    if (node.updatedAt !== before.updatedAt || node.headRefOid !== before.headRefOid) {
      moved.push(before);
      continue;
    }
    warnIfClosingRefsTruncated(node);
    const pr = { ...normalizeGraphQLPR(node, repoFull), hasTests: undefined };
    unmoved.add(pr);
    others.push([before, pr]);
  }
  for (const [before, node] of [...missing, ...withoutVector, ...(await readOpen(context, PRS_BY_ID_QUERY, moved))]) {
    if (isListed.has(before.number)) continue;
    warnIfClosingRefsTruncated(node);
    others.push([before, normalizeGraphQLPR(node, repoFull)]);
  }

  const below = placeBelow(listed, others, maxItems);
  return {
    inFull: [...listed, ...below.filter((pr) => !unmoved.has(pr))],
    unmoved: below.filter((pr) => unmoved.has(pr)),
    total,
    newest: listed[0]?.updatedAt,
  };
}

async function readIssues(context: GitHubContext, { maxItems, issuesSince, issuesToRead }: ChangesOptions) {
  let total = 0;
  const [listed, withoutVector] = await Promise.all([
    fetchIssuesGraphQL(context, {
      since: issuesSince,
      maxItems,
      onTotal: (count) => {
        total = count;
      },
    }),
    readOpen(context, ISSUES_BY_ID_QUERY, issuesToRead),
  ]);

  const isListed = new Set(listed.map((issue) => issue.number));
  const others = withoutVector
    .filter(([before]) => !isListed.has(before.number))
    .map(([before, node]): [StoredItem, PRItem] => [
      before,
      normalizeGraphQLIssue(node, `${context.owner}/${context.repo}`),
    ]);
  return {
    inFull: [...listed, ...placeBelow(listed, others, maxItems)],
    total,
    newest: listed[0]?.updatedAt,
  };
}

/**
 * Items the listing did not return, in the order and number a full listing would add them. Their place comes from the
 * stored updatedAt: one that moved without being listed kept its old place. GitHub breaks ties by the higher number.
 */
function placeBelow(listed: PRItem[], others: Array<[StoredItem, PRItem]>, maxItems: number): PRItem[] {
  return others
    .sort(([a], [b]) => (a.updatedAt === b.updatedAt ? b.number - a.number : a.updatedAt < b.updatedAt ? 1 : -1))
    .slice(0, Math.max(0, maxItems - listed.length))
    .map(([, item]) => item);
}

/** Reads stored items by node id, a few requests side by side, and returns those that are still open. */
async function readOpen<T extends StoredItem>(
  context: GitHubContext,
  query: string,
  items: T[],
  onProgress?: (done: number, total: number) => void,
): Promise<Array<[T, any]>> {
  const left = [...items];
  const open: Array<[T, any]> = [];
  const batchSize = new AdaptivePageSize();
  let done = 0;

  const worker = async () => {
    while (left.length > 0) {
      const batch = left.splice(0, batchSize.current);
      const nodes: any[] = await context.withBackoff(async (_attempt, retry) => {
        // As for pages: a request that failed as too heavy is retried with half of it
        if (retry.reason === "transient" && batch.length > MIN_GRAPHQL_PAGE_SIZE) {
          left.unshift(...batch.splice(batchSize.shrinkFrom(batch.length)));
          console.warn(
            `Adaptive GraphQL retry: reduced batch size to ${batch.length} for ${context.owner}/${context.repo}`,
          );
        }
        return queryNodes(
          context,
          query,
          batch.map((item) => item.nodeId),
        );
      });
      batchSize.recordSuccess();
      batch.forEach((item, i) => {
        // The number is checked because an issue can move to another repository
        if (nodes[i]?.state === "OPEN" && nodes[i].number === item.number) open.push([item, nodes[i]]);
      });
      done += batch.length;
      onProgress?.(done, items.length);
    }
  };
  await Promise.all(Array.from({ length: MAX_IN_FLIGHT }, worker));
  return open;
}

async function queryNodes(context: GitHubContext, query: string, ids: string[]): Promise<any> {
  let answer: any;
  try {
    answer = await context.octokit.graphql(query, { ids });
  } catch (err: any) {
    // A deleted item comes back as null plus a NOT_FOUND error, and octokit throws on any error. The rest is good.
    const onlyGone =
      Array.isArray(err.errors) &&
      err.errors.every((e: any) => e.type === "NOT_FOUND" && e.path?.length === 2 && e.path[0] === "nodes");
    if (!onlyGone || !err.data) throw err;
    answer = err.data;
  }
  if (answer && answer.nodes?.length !== ids.length) {
    throw new Error(`GraphQL response missing nodes for ${context.owner}/${context.repo}`);
  }
  return answer?.nodes;
}
