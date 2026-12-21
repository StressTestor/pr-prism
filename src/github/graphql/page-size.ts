export const DEFAULT_GRAPHQL_PAGE_SIZE = 100;
export const MIN_GRAPHQL_PAGE_SIZE = 5;
/** Consecutive successful pages needed before a reduced page size doubles back toward its ceiling. */
export const PAGE_SIZE_RECOVERY_PAGES = 3;

/**
 * Page size for paginated GraphQL queries. Shrinks when a request needs a retry
 * (GitHub 502/504 on heavy pages) and grows back after a run of successful
 * pages, so one bad page does not slow the rest of a large scan.
 */
export class AdaptivePageSize {
  private readonly ceiling: number;
  private size: number;
  private successes = 0;

  constructor(requested?: number) {
    this.ceiling = Math.min(Math.max(requested ?? DEFAULT_GRAPHQL_PAGE_SIZE, MIN_GRAPHQL_PAGE_SIZE), 100);
    this.size = this.ceiling;
  }

  get current(): number {
    return this.size;
  }

  /** Halve the size a failed request used. Returns the size to retry with. */
  shrinkFrom(used: number): number {
    this.successes = 0;
    if (used <= MIN_GRAPHQL_PAGE_SIZE) return used;
    this.size = Math.max(MIN_GRAPHQL_PAGE_SIZE, Math.floor(used / 2));
    return this.size;
  }

  recordSuccess(): void {
    if (this.size >= this.ceiling) return;
    this.successes++;
    if (this.successes >= PAGE_SIZE_RECOVERY_PAGES) {
      this.size = Math.min(this.ceiling, this.size * 2);
      this.successes = 0;
    }
  }
}
