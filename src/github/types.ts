import type { Octokit } from "@octokit/rest";
import type { WriteGate } from "../write-gate.js";
import type { RateLimiter } from "./rate-limit.js";
import type { RetryInfo } from "./retry.js";

export interface FetchOptions {
  since?: string;
  state?: "open" | "closed" | "merged" | "all";
  maxItems?: number;
  batchSize?: number;
  onProgress?: (fetched: number, total: number) => void;
  /** GraphQL only: called once, when the listing has been read. */
  onEnd?: (end: ListingEnd) => void;
}

/** How a GraphQL listing ended. */
export interface ListingEnd {
  /** Size of the whole listing by GitHub's count, also when `since` or `maxItems` cut the result short. */
  totalCount: number;
  /** False when a page came back empty, or could not be asked for, although GitHub counts more rows than it returned. */
  complete: boolean;
}

export type CIStatus = "success" | "failure" | "pending" | "unknown";

export interface GitHubContext {
  readonly owner: string;
  readonly repo: string;
  readonly octokit: Octokit;
  readonly rateLimiter: RateLimiter;
  withBackoff<T>(fn: (attempt: number, retry: RetryInfo) => Promise<T>): Promise<T>;
}

export interface GitHubWriteContext extends GitHubContext {
  readonly gate: WriteGate;
}
