import { z } from "zod";
import type { ChangesOptions } from "./github/graphql/index.js";
import type { VectorStore } from "./store.js";
import type { StoreItem } from "./types.js";

/** Bump when a change to what a scan reads or derives has to reach rows that did not move on GitHub. */
const RECORD_VERSION = 1;
/** Re-read this much before the newest item seen, in case GitHub listed something late. */
const OVERLAP_MS = 10 * 60_000;
const FULL_PASS_DAYS = 7;

const ScanRecordSchema = z.object({
  version: z.literal(RECORD_VERSION),
  /** max_prs of the scan: with another cap the same record would leave a gap or a surplus. */
  maxItems: z.number(),
  /** updatedAt of the first row of each listing. Everything that changed before then has been seen. */
  newestPR: z.iso.datetime().optional(),
  newestIssue: z.iso.datetime().optional(),
  openPRs: z.array(z.number()),
  /** Issues stored as open and without a vector that GitHub did not return: closed, deleted or beyond max_prs. */
  delistedIssues: z.array(z.number()),
  finishedAt: z.iso.datetime(),
  fullPassAt: z.iso.datetime(),
});
export type ScanRecord = z.infer<typeof ScanRecordSchema>;

/** Either why every open item has to be read, or what to read since the recorded scan. */
export type ScanPlan =
  | { fullPassBecause: string; record?: undefined }
  | { record: ScanRecord; changes: ChangesOptions };

const metaKey = (repo: string) => `scan_record:${repo}`;

function readRecord(store: VectorStore, repo: string): ScanRecord | undefined {
  try {
    return ScanRecordSchema.parse(JSON.parse(store.getMeta(metaKey(repo)) ?? "null"));
  } catch {
    // Missing, damaged or from another version: a full pass needs no record and writes a good one
    return undefined;
  }
}

export function planScan(store: VectorStore, repo: string, maxItems: number, full = false): ScanPlan {
  if (full) return { fullPassBecause: "--full" };
  const record = readRecord(store, repo);
  if (!record) return { fullPassBecause: "no finished GraphQL scan of this repo on record" };
  if (record.maxItems !== maxItems) {
    return { fullPassBecause: `max_prs is ${maxItems} now, was ${record.maxItems}` };
  }
  const ageDays = (Date.now() - Date.parse(record.fullPassAt)) / (24 * 3_600_000);
  if (ageDays < 0 || ageDays > FULL_PASS_DAYS) {
    return { fullPassBecause: `none in the last ${FULL_PASS_DAYS} days` };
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

  return {
    record,
    changes: {
      maxItems,
      prsSince: withOverlap(record.newestPR),
      issuesSince: withOverlap(record.newestIssue),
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
    },
  };
}

/** Call last, once every item is stored: the next scan trusts that nothing before this record is missing. */
export function saveScanRecord(
  store: VectorStore,
  repo: string,
  scan: { maxItems: number; openPRs: number[]; issuesRead: number[]; newestPR?: string; newestIssue?: string },
  previous?: ScanRecord,
): void {
  const now = new Date().toISOString();
  const read = new Set(scan.issuesRead);
  const record: ScanRecord = {
    version: RECORD_VERSION,
    maxItems: scan.maxItems,
    newestPR: scan.newestPR ?? previous?.newestPR,
    newestIssue: scan.newestIssue ?? previous?.newestIssue,
    openPRs: scan.openPRs,
    delistedIssues: store
      .getIdsWithoutEmbedding(repo)
      .map((id) => store.getItem(id)!)
      .filter((row) => row.type === "issue" && row.metadata.state === "open" && !read.has(row.number))
      .map((row) => row.number),
    finishedAt: now,
    fullPassAt: previous?.fullPassAt ?? now,
  };
  store.setMeta(metaKey(repo), JSON.stringify(record));
}

/** For a scan that stores rows a repeat scan would trust but a full pass would change. */
export function dropScanRecord(store: VectorStore, repo: string): void {
  store.setMeta(metaKey(repo), "null");
}

const withOverlap = (newest: string | undefined) => newest && new Date(Date.parse(newest) - OVERLAP_MS).toISOString();
