import { z } from "zod";
import type { ChangesOptions, ScanSeen } from "./github/graphql/index.js";
import type { ListingEnd } from "./github/types.js";
import type { VectorStore } from "./store.js";
import type { PRItem, StoreItem } from "./types.js";

/** Bump when a change to what a scan reads or derives has to reach rows that did not move on GitHub. */
const RECORD_VERSION = 1;
/** Re-read this much before the newest item seen, in case GitHub listed something late. */
const OVERLAP_MS = 10 * 60_000;
/** Less than a week: a weekly job starts before a week has passed since the end of its last full pass. */
const FULL_PASS_DAYS = 6.5;
/** While GitHub counts PRs that it does not return, look for them more often. */
const FULL_PASS_DAYS_WITH_UNLISTED_PRS = 1;

const ScanRecordSchema = z.object({
  version: z.literal(RECORD_VERSION),
  /** max_prs of the scan: with another cap the same record would leave a gap or a surplus. */
  maxItems: z.number(),
  /** updatedAt of the first row of each listing. Everything that changed before then has been seen. */
  newestPR: z.iso.datetime().optional(),
  newestIssue: z.iso.datetime().optional(),
  /** Includes PRs that GitHub did not find last time. */
  openPRs: z.array(z.number()),
  /** Open PRs that GitHub counts and does not return in a full pass either, so there is no use in missing them. */
  unlistedPRs: z.number(),
  /** Issues without a vector that GitHub reported closed when they were asked for by id. */
  delistedIssues: z.array(z.number()),
  finishedAt: z.iso.datetime(),
  fullPassAt: z.iso.datetime(),
});
export type ScanRecord = z.infer<typeof ScanRecordSchema>;

/** Either why every open item has to be read, or what to read since the recorded scan. */
export type ScanPlan =
  | { fullPassBecause: string; record?: undefined }
  | { record: ScanRecord; changes: ChangesOptions };

/** One request. When one issue in ten changed without being listed, over 99% of scans notice. */
const ISSUES_TO_CHECK = 100;
/** GitHub now and then keeps a changed item at its old place in the list. The check stores those few itself. */
const TOLERATED_MISSED_ISSUES = 0.02;

const metaKey = (repo: string) => `scan_record:${repo}`;

/** What the last scan left: a record, or only the difference to accept when the next scan has to be a full pass. */
function readRecord(store: VectorStore, repo: string): { record?: ScanRecord; unlistedPRs: number } {
  let stored: unknown;
  try {
    stored = JSON.parse(store.getMeta(metaKey(repo)) ?? "null");
  } catch {
    // Damaged: a full pass needs no record and writes a good one
  }
  const { data: rest } = ScanRecordSchema.pick({ unlistedPRs: true }).safeParse(stored);
  return { record: ScanRecordSchema.safeParse(stored).data, unlistedPRs: rest?.unlistedPRs ?? 0 };
}

export function planScan(store: VectorStore, repo: string, maxItems: number, full = false): ScanPlan {
  if (full) return { fullPassBecause: "--full" };
  const { record } = readRecord(store, repo);
  if (!record) return { fullPassBecause: "no complete GraphQL scan of this repo on record" };
  if (record.maxItems !== maxItems) {
    return { fullPassBecause: `max_prs is ${maxItems} now, was ${record.maxItems}` };
  }
  const ageDays = (Date.now() - Date.parse(record.fullPassAt)) / (24 * 3_600_000);
  const maxDays = record.unlistedPRs > 0 ? FULL_PASS_DAYS_WITH_UNLISTED_PRS : FULL_PASS_DAYS;
  if (ageDays < 0 || ageDays > maxDays) {
    return { fullPassBecause: `none in the last ${maxDays === 1 ? "day" : `${maxDays} days`}` };
  }

  const withoutVector = new Set(store.getIdsWithoutEmbedding(repo));
  const delisted = new Set(record.delistedIssues);
  const rows = store.getAllItems(repo);
  const issuesToRead = rows
    .filter((row) => row.type === "issue" && row.metadata.state === "open" && row.metadata.nodeId)
    .filter((row) => withoutVector.has(row.id) && !delisted.has(row.number));
  const prRows = new Map(rows.filter((row) => row.type === "pr").map((row) => [row.number, row]));
  const openRows = record.openPRs.map((number) => prRows.get(number));
  const unusable = openRows.filter((row) => !row?.metadata.nodeId || !row.metadata.headRefOid).length;
  if (unusable > 0) {
    return { fullPassBecause: `${unusable} open PRs are stored without a node id or head commit` };
  }

  const toRead = new Set(issuesToRead);
  const since = withOverlap(record.newestIssue);
  const settledIssues = rows.filter(
    (row) =>
      row.type === "issue" &&
      row.metadata.state === "open" &&
      row.metadata.nodeId &&
      !toRead.has(row) &&
      !delisted.has(row.number) &&
      since !== undefined &&
      Date.parse(row.updatedAt) < Date.parse(since),
  );

  return {
    record,
    changes: {
      maxItems,
      prsSince: withOverlap(record.newestPR),
      issuesSince: since,
      openPRs: (openRows as StoreItem[]).map((row) => ({
        number: row.number,
        nodeId: row.metadata.nodeId as string,
        updatedAt: row.updatedAt,
        headRefOid: row.metadata.headRefOid as string,
        readInFull: withoutVector.has(row.id),
      })),
      issuesToRead: issuesToRead
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
        .slice(0, maxItems)
        .map((row) => ({ number: row.number, nodeId: row.metadata.nodeId as string, updatedAt: row.updatedAt })),
      delistedIssues: record.delistedIssues,
      issuesToCheck: sample(settledIssues, ISSUES_TO_CHECK).map((row) => ({
        number: row.number,
        nodeId: row.metadata.nodeId as string,
        updatedAt: row.updatedAt,
      })),
    },
  };
}

/** Up to `count` of these at random, each one with the same chance. */
function sample<T>(from: T[], count: number): T[] {
  const left = [...from];
  const taken = Math.min(count, left.length);
  for (let i = 0; i < taken; i++) {
    const at = i + Math.floor(Math.random() * (left.length - i));
    [left[i], left[at]] = [left[at], left[i]];
  }
  return left.slice(0, taken);
}

/** What a full pass saw, given all it read. */
export function seenInFull(
  prs: PRItem[],
  issues: PRItem[],
  lists: { PRs: ListingEnd; issues: ListingEnd },
  maxItems: number,
): ScanSeen {
  return {
    lists,
    newestPR: prs[0]?.updatedAt,
    newestIssue: issues[0]?.updatedAt,
    openPRs: prs.map((pr) => pr.number),
    delistedIssues: [],
    missingPRs: Math.min(lists.PRs.totalCount, maxItems) - prs.length,
    checkedIssues: { count: 0, missed: 0 },
  };
}

/**
 * Call last, once every item is stored: the next scan trusts that nothing before the record is missing. When this scan
 * cannot vouch for that it leaves no record, so that the next one reads everything. Returns what the user should know
 * about open items that GitHub left out.
 */
export function saveScanRecord(
  store: VectorStore,
  repo: string,
  maxItems: number,
  seen: ScanSeen,
  previous?: ScanRecord,
): string | undefined {
  const endedEarly = Object.entries(seen.lists).filter(([, end]) => !end.complete);
  if (endedEarly.length > 0) {
    dropScanRecord(store, repo);
    return `GitHub's list of open ${endedEarly.map(([name]) => name).join(" and ")} ended early, so the next scan reads everything again`;
  }
  const { count, missed } = seen.checkedIssues;
  if (missed > count * TOLERATED_MISSED_ISSUES) {
    dropScanRecord(store, repo);
    return `${missed} of ${count} issues checked at random had changed without being in GitHub's list, so the next scan reads everything again`;
  }
  const { unlistedPRs } = readRecord(store, repo);
  // A PR that opens or moves up during the minutes of a full pass is not in it, but the next scan finds it and does the
  // stricter check. There, only what happens between two answers of GitHub can make a difference.
  const onePercent = Math.ceil(seen.openPRs.length / 100);
  const tolerance = previous ? Math.min(5, onePercent) : onePercent;
  if (seen.missingPRs > unlistedPRs + tolerance) {
    // If the full pass that follows does not get them either, GitHub never lists them
    dropScanRecord(store, repo, seen.missingPRs);
    return `${seen.missingPRs} open PRs were missing from GitHub's answers, so the next scan reads everything again`;
  }

  const now = new Date().toISOString();
  const record: ScanRecord = {
    version: RECORD_VERSION,
    maxItems,
    newestPR: seen.newestPR ?? previous?.newestPR,
    newestIssue: seen.newestIssue ?? previous?.newestIssue,
    openPRs: seen.openPRs,
    unlistedPRs: Math.max(0, Math.min(unlistedPRs, seen.missingPRs)),
    delistedIssues: seen.delistedIssues,
    finishedAt: now,
    fullPassAt: previous?.fullPassAt ?? now,
  };
  store.setMeta(metaKey(repo), JSON.stringify(record));
  if (seen.missingPRs > tolerance) {
    return `GitHub counts ${seen.missingPRs} more open PRs than it returned. The next full scan is due a day after the last one`;
  }
}

/** Makes the next default scan a full pass. */
export function dropScanRecord(store: VectorStore, repo: string, unlistedPRs = readRecord(store, repo).unlistedPRs) {
  store.setMeta(metaKey(repo), JSON.stringify({ unlistedPRs }));
}

const withOverlap = (newest: string | undefined) => newest && new Date(Date.parse(newest) - OVERLAP_MS).toISOString();
