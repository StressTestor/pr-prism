export interface PRItem {
  number: number;
  /** GitHub GraphQL/REST node id; present when the scan fetched it. */
  nodeId?: string;
  type: "pr" | "issue";
  repo: string;
  title: string;
  body: string;
  state: string;
  author: string;
  /** Whether GitHub reports the author as an app/bot account. undefined =
   * scanned before this field existed (unknown); see src/bots.ts. */
  authorIsBot?: boolean;
  createdAt: string;
  updatedAt: string;
  /** ISO-8601 close timestamp; absent while open. Retained so incident
   * windows can distinguish a bulk auto-close from a deliberate one. */
  closedAt?: string;
  /** Derived at read time from the configured incident windows, never stored:
   * correcting a window is then a config edit rather than a rescan. */
  incidentClosed?: boolean;
  labels: string[];
  // PR-specific
  diffUrl?: string;
  ciStatus?: "success" | "failure" | "pending" | "unknown";
  reviewCount?: number;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  hasTests?: boolean;
  /** PR head commit OID; two PRs on the same OID are a confirmed (non-fuzzy) duplicate. */
  headRefOid?: string;
  /** Same-repo issue numbers this PR closes (GitHub closing keywords / linked issues).
   * undefined = scanned before this field existed (unknown); [] = known to close nothing. */
  closesIssues?: number[];
}

export interface ScoredPR extends PRItem {
  score: number;
  signals: ScoreSignals;
}

export interface ScoreSignals {
  hasTests: number;
  ciPassing: number;
  diffSize: number;
  authorHistory: number;
  descriptionQuality: number;
  reviewApprovals: number;
  /** Only set by the ranked scorer; the clustering scorer omits it. */
  recency?: number;
}

export interface Cluster {
  id: number;
  items: ScoredPR[];
  bestPick: ScoredPR;
  avgSimilarity: number;
  /**
   * Lowest pairwise similarity between any two members. Clustering is
   * single-linkage, so a cluster can chain in members whose pairwise
   * similarity is below the threshold; avgSimilarity hides this, minSimilarity
   * exposes it. A large avg-min gap means the cluster is not internally tight.
   */
  minSimilarity: number;
  theme: string;
  /** "identity" = a deterministic confirmed duplicate (same head-oid / patch-id),
   * not a fuzzy embedding match. Absent/"fuzzy" for ordinary similarity clusters. */
  kind?: "identity" | "fuzzy";
  /** For an identity cluster: what made it confirmed and the shared key. */
  identity?: { basis: "head-oid" | "patch-id"; key: string };
}

export interface ReviewResult {
  summary: string;
  concerns: string[];
  recommendation: "merge" | "revise" | "close";
  confidence: number;
}

export interface VisionScore {
  prNumber: number;
  score: number;
  classification: "aligned" | "drifting" | "off-vision";
  matchedSection: string;
}

export interface RateLimitInfo {
  remaining: number;
  limit: number;
  resetAt: Date;
}

export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
  dimensions: number;
  /** Vector size before any local truncation. Only set by a provider that has to be asked for it. */
  nativeDimensions?: number;
}

export interface LLMProvider {
  complete(prompt: string, systemPrompt?: string): Promise<string>;
  completeJSON<T>(prompt: string, systemPrompt?: string): Promise<T>;
}

export interface StoreItem {
  id: string;
  type: "pr" | "issue";
  number: number;
  repo: string;
  title: string;
  bodySnippet: string;
  embedding: Float32Array;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PipelineContext {
  config: import("./config.js").PrismConfig;
  env: {
    GITHUB_TOKEN: string;
    EMBEDDING_PROVIDER: string;
    EMBEDDING_API_KEY?: string;
    EMBEDDING_MODEL: string;
    EMBEDDING_BASE_URL?: string;
    EMBEDDING_DIMENSIONS?: number;
    LLM_PROVIDER: string;
    LLM_API_KEY?: string;
    LLM_MODEL: string;
    LLM_BASE_URL?: string;
    DECISION_ENABLED?: boolean;
  };
  owner: string;
  repo: string;
  repoFull: string;
  github: import("./github.js").GitHubClient;
  store: import("./store.js").VectorStore;
  embedder: EmbeddingProvider;
}
