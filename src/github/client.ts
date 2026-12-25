import { Octokit } from "@octokit/rest";
import type { VectorStore } from "../store.js";
import type { PRItem, RateLimitInfo } from "../types.js";
import { createWriteGate, type WriteGate } from "../write-gate.js";
import {
  type Changes,
  type ChangesOptions,
  fetchChangesGraphQL,
  fetchIssuesGraphQL,
  fetchPRsGraphQL,
  getAuthorMergeCountGraphQL,
  getAuthorMergeCountsGraphQL,
} from "./graphql/index.js";
import { RateLimiter } from "./rate-limit.js";
import {
  applyLabel,
  ensureLabel,
  fetchChangedFiles,
  fetchCIStatus,
  fetchDiff,
  fetchFileContent,
  fetchIssues,
  fetchItemsWithLabel,
  fetchPRs,
  fetchReviewCount,
  getAuthorMergeCount,
  getPR,
  removeLabel,
} from "./rest/index.js";
import { type RetryInfo, withRetryBackoff } from "./retry.js";
import type { CIStatus, FetchOptions, GitHubContext, GitHubWriteContext } from "./types.js";

export class GitHubClient {
  private octokit: Octokit;
  private owner: string;
  private repo: string;
  private rateLimiter: RateLimiter;
  private gate: WriteGate;
  private hadAnswer = false;

  private sleepFn?: (ms: number) => Promise<void>;

  // gate defaults to dry-run: a GitHubClient never mutates the repo unless a
  // caller explicitly hands it an "apply" gate. This is the read-only ethos.
  constructor(
    token: string,
    owner: string,
    repo: string,
    gate: WriteGate = createWriteGate("dry-run"),
    sleepFn?: (ms: number) => Promise<void>,
  ) {
    this.octokit = new Octokit({ auth: token });
    this.owner = owner;
    this.repo = repo;
    this.gate = gate;
    this.rateLimiter = new RateLimiter();
    this.sleepFn = sleepFn;
  }

  getRateLimit(): RateLimitInfo {
    return this.rateLimiter.get();
  }

  /** Asks GitHub for the hourly budget. The question is free, also when nothing is left. One try of at most 5 s. */
  async checkRateLimit(): Promise<RateLimitInfo> {
    const { data } = await this.octokit.rest.rateLimit.get({ request: { signal: AbortSignal.timeout(5000) } });
    const { remaining, limit, reset } = data.resources.core;
    return { remaining, limit, resetAt: new Date(reset * 1000) };
  }

  private get context(): GitHubContext {
    const self = this;
    return {
      owner: this.owner,
      repo: this.repo,
      get octokit() {
        return self.octokit;
      },
      rateLimiter: this.rateLimiter,
      withBackoff: (fn) => this.withBackoff(fn),
    };
  }

  private get writeContext(): GitHubWriteContext {
    const self = this;
    return {
      owner: this.owner,
      repo: this.repo,
      get octokit() {
        return self.octokit;
      },
      rateLimiter: this.rateLimiter,
      withBackoff: (fn) => this.withBackoff(fn),
      gate: this.gate,
    };
  }

  async withBackoff<T>(fn: (attempt: number, retry: RetryInfo) => Promise<T>): Promise<T> {
    const result = await withRetryBackoff(
      fn,
      () => this.rateLimiter.get(),
      this.sleepFn,
      () => this.hadAnswer,
    );
    this.hadAnswer = true;
    return result;
  }

  // ── GraphQL methods ───────────────────────────────────────────

  async fetchPRsGraphQL(opts: FetchOptions = {}): Promise<PRItem[]> {
    return fetchPRsGraphQL(this.context, opts);
  }

  async fetchIssuesGraphQL(opts: FetchOptions = {}): Promise<PRItem[]> {
    return fetchIssuesGraphQL(this.context, opts);
  }

  /** For a repeat scan: only what can have changed since the last finished one. */
  async fetchChangesGraphQL(opts: ChangesOptions): Promise<Changes> {
    return fetchChangesGraphQL(this.context, opts);
  }

  async getAuthorMergeCountGraphQL(author: string): Promise<number> {
    return getAuthorMergeCountGraphQL(this.context, author);
  }

  /** Merged PR counts for many authors in few requests. An author whose lookup failed is left out. */
  async getAuthorMergeCountsGraphQL(authors: string[]): Promise<Map<string, number>> {
    return getAuthorMergeCountsGraphQL(this.context, authors);
  }

  // ── REST methods (kept as fallback) ───────────────────────────

  async fetchPRs(opts: FetchOptions = {}): Promise<PRItem[]> {
    return fetchPRs(this.context, opts);
  }

  async fetchIssues(opts: FetchOptions = {}): Promise<PRItem[]> {
    return fetchIssues(this.context, opts);
  }

  async getPR(prNumber: number): Promise<PRItem> {
    return getPR(this.context, prNumber);
  }

  async fetchReviewCount(prNumber: number): Promise<number> {
    return fetchReviewCount(this.context, prNumber);
  }

  async fetchChangedFiles(prNumber: number): Promise<string[]> {
    return fetchChangedFiles(this.context, prNumber);
  }

  async fetchDiff(prNumber: number, store?: VectorStore): Promise<string> {
    return fetchDiff(this.context, prNumber, store);
  }

  async fetchCIStatus(prNumber: number): Promise<CIStatus> {
    return fetchCIStatus(this.context, prNumber);
  }

  fetchItemsWithLabel(label: string, wanted: ReadonlySet<number>): AsyncGenerator<number> {
    return fetchItemsWithLabel(this.context, label, wanted);
  }

  async applyLabel(number: number, label: string | string[]): Promise<void> {
    return applyLabel(this.writeContext, number, label);
  }

  async removeLabel(number: number, label: string): Promise<void> {
    return removeLabel(this.writeContext, number, label);
  }

  async ensureLabel(label: string, color: string, description: string): Promise<void> {
    return ensureLabel(this.writeContext, label, color, description);
  }

  async getAuthorMergeCount(author: string): Promise<number> {
    return getAuthorMergeCount(this.context, author);
  }

  async fetchFileContent(path: string): Promise<string | null> {
    return fetchFileContent(this.context, path);
  }

  estimateAPICallsNeeded(totalPRs: number): number {
    return this.rateLimiter.estimateAPICallsNeeded(totalPRs);
  }

  formatRateLimitWarning(estimatedCalls: number): string | null {
    return this.rateLimiter.formatRateLimitWarning(estimatedCalls);
  }
}
