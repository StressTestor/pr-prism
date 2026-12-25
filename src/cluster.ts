import { isBotAuthor } from "./bots.js";
import { selectCanonical } from "./canonical.js";
import { DEFAULT_SCORING_WEIGHTS } from "./config.js";
import { createCosineRows } from "./cosine-rows.js";
import { normalizeDescriptionQuality, normalizeDiffSize } from "./scorer.js";
import { cosineSimilarity, isZeroVector } from "./similarity.js";
import type { VectorStore } from "./store.js";
import type { Cluster, PRItem, ScoredPR, ScoreSignals } from "./types.js";

export { cosineSimilarity } from "./similarity.js";

export interface ClusterOptions {
  threshold: number;
  repo: string | string[];
  /**
   * Cluster bot-authored items too. Off by default: automation reuses titles
   * for unrelated content, so consecutive dependabot PRs embed as
   * near-identical and surface as duplicates that no one can act on.
   */
  includeBotAuthors?: boolean;
  /** Extra bot logins beyond the built-in list, from `cluster.bot_authors`. */
  botAuthors?: ReadonlySet<string>;
}

/**
 * Score a single item into a ScoredPR using the shared quality weights (no
 * recency, so the pick is reproducible). Extracted so both the fuzzy clusterer
 * and the confirmed-duplicate finder (identity.ts) score members identically.
 */
export function scoreClusterItem(item: PRItem): ScoredPR {
  const hasTests = item.hasTests === true ? 1.0 : item.hasTests === false ? 0.0 : 0.5;
  const ciPassing = item.ciStatus === "success" ? 1 : item.ciStatus === "failure" ? 0 : 0.5;
  const descQuality = normalizeDescriptionQuality(item.body || "", (item.body || "").length);
  const reviewApprovals = Math.min(1.0, (item.reviewCount || 0) / 3);
  const hasDiff = item.additions != null && item.deletions != null;
  const diffSize = hasDiff ? normalizeDiffSize(item.additions || 0, item.deletions || 0) : 0.5;
  const authorHistory = 0.5; // no GitHub context available in clustering
  const signals: ScoreSignals = {
    hasTests,
    ciPassing,
    diffSize: hasDiff ? diffSize : -1,
    authorHistory,
    descriptionQuality: descQuality,
    reviewApprovals,
  };
  const w = DEFAULT_SCORING_WEIGHTS;
  const score =
    hasTests * w.has_tests +
    ciPassing * w.ci_passing +
    diffSize * w.diff_size_penalty +
    descQuality * w.description_quality +
    reviewApprovals * w.review_approvals +
    authorHistory * w.author_history;
  return { ...item, score, signals } as ScoredPR;
}

/**
 * Connected components of two or more nodes, each in breadth-first order. A node is marked when it joins the queue:
 * marking it when it leaves would visit in the same order, but queue it once per edge, and a low threshold has millions.
 */
function connectedComponents(neighbours: readonly (readonly number[])[]): number[][] {
  const queued = new Uint8Array(neighbours.length);
  const components: number[][] = [];
  for (let start = 0; start < neighbours.length; start++) {
    if (queued[start] || neighbours[start].length === 0) continue;
    queued[start] = 1;
    const queue = [start];
    for (let head = 0; head < queue.length; head++) {
      for (const next of neighbours[queue[head]]) {
        if (queued[next]) continue;
        queued[next] = 1;
        queue.push(next);
      }
    }
    components.push(queue);
  }
  return components;
}

export function findDuplicateClusters(store: VectorStore, items: PRItem[], opts: ClusterOptions): Cluster[] {
  const repos = Array.isArray(opts.repo) ? opts.repo : [opts.repo];
  const allEmbeddings = repos.length === 1 ? store.getAllEmbeddings(repos[0]) : store.getAllEmbeddingsMulti(repos);

  const itemMap = new Map<string, PRItem>();
  // Excluded before the graph is built, not after it is scored. An excluded
  // item left in `vectors` still joins the adjacency graph, so under
  // single-linkage it can bridge two unrelated items into one component, and
  // it is still counted by the avg/min similarity pass below even after being
  // dropped from the cluster's item list.
  const excludedIds = new Set<string>();
  for (const item of items) {
    const id = `${item.repo}:${item.type}:${item.number}`;
    if (!opts.includeBotAuthors && isBotAuthor(item, opts.botAuthors)) {
      excludedIds.add(id);
      continue;
    }
    itemMap.set(id, item);
  }

  // Filter out zero vectors (failed embeddings). Excluded items are dropped
  // first so the warning counts only rows a caller can actually do something
  // about. Store rows the caller did not pass in are left alone: whether they
  // belong in the graph is a separate question from bot filtering.
  const ids: string[] = [];
  const vectors: Float32Array[] = [];
  let zeroCount = 0;
  for (const [id, emb] of allEmbeddings) {
    if (excludedIds.has(id)) continue;
    if (isZeroVector(emb)) {
      zeroCount++;
    } else {
      ids.push(id);
      vectors.push(emb);
    }
  }
  if (zeroCount > 0) {
    console.warn(`warning: ${zeroCount} items have zero-vector embeddings and were excluded from clustering`);
  }

  // Every pair, exact cosine. There used to be a candidate-limited path above
  // 5000 items that called store.search() with the clustering threshold, on the
  // assumption it was an approximate index worth trading recall for. It was
  // neither: sqlite-vec's vec0 KNN is itself a full scan with a LIMIT, so the
  // path bought no speed, while the LIMIT truncated candidates and the
  // threshold was compared against a distance on the wrong scale. On the 5285
  // item corpus it found 26 clusters where exact pairwise finds 501, and took
  // twice as long doing it. createCosineRows makes the exact comparison cheap
  // instead, with the same bits as cosineSimilarity.
  //
  // From here on an item is its index in `ids` and `vectors`. Rows arrive in
  // order, so every neighbour list is ascending.
  const cosineRows = createCosineRows();
  const neighbours: number[][] = vectors.map(() => []);
  cosineRows(vectors, (i, sims, base) => {
    for (let j = i + 1; j < vectors.length; j++) {
      if (sims[base + j] >= opts.threshold) {
        neighbours[i].push(j);
        neighbours[j].push(i);
      }
    }
  });

  const clusters: Cluster[] = [];

  // Phase 1: BFS to find connected components
  const rawComponents = connectedComponents(neighbours);

  // Phase 2: Centroid refinement — eject items that aren't similar to the cluster centroid.
  // This breaks apart BFS mega-clusters where transitive chaining grouped unrelated items.
  const refinedComponents: number[][] = [];
  for (const component of rawComponents) {
    if (component.length <= 3) {
      // Small clusters don't need refinement
      refinedComponents.push(component);
      continue;
    }

    // Compute centroid (mean embedding)
    const dims = vectors[component[0]].length;
    const centroid = new Float32Array(dims);
    for (const member of component) {
      const emb = vectors[member];
      for (let d = 0; d < dims; d++) centroid[d] += emb[d];
    }
    for (let d = 0; d < dims; d++) centroid[d] /= component.length;

    // Keep items above threshold similarity to centroid
    const kept: number[] = [];
    const ejected: number[] = [];
    for (const member of component) {
      const sim = cosineSimilarity(vectors[member], centroid);
      if (sim >= opts.threshold) {
        kept.push(member);
      } else {
        ejected.push(member);
      }
    }

    // Re-absorb ejected items that still have a direct >= threshold edge to a
    // kept member. They are genuine duplicates pulling the centroid off-center,
    // not chain outliers, and dropping them is how legitimate members vanished
    // (e.g. issue #5297). Edges are checked against the original kept core so a
    // re-absorbed item can't cascade in more.
    const originalKept = new Set(kept);
    const trulyEjected: number[] = [];
    for (const member of ejected) {
      const linkedToKept = neighbours[member].some((other) => originalKept.has(other));
      if (linkedToKept) {
        kept.push(member);
      } else {
        trulyEjected.push(member);
      }
    }

    if (kept.length >= 2) {
      refinedComponents.push(kept);
    }

    // Re-cluster the remaining chain-outlier items among themselves, in the
    // order they were ejected: an item is its position in `trulyEjected` here.
    // Filling the lists by ascending position keeps each of them ascending.
    if (trulyEjected.length >= 2) {
      const positions = new Map(trulyEjected.map((member, position) => [member, position]));
      const ejectedNeighbours: number[][] = trulyEjected.map(() => []);
      trulyEjected.forEach((member, position) => {
        for (const other of neighbours[member]) {
          const otherPosition = positions.get(other);
          if (otherPosition !== undefined) ejectedNeighbours[otherPosition].push(position);
        }
      });
      for (const subComp of connectedComponents(ejectedNeighbours)) {
        refinedComponents.push(subComp.map((position) => trulyEjected[position]));
      }
    }
  }

  // Phase 3: Score and build cluster objects
  for (const component of refinedComponents) {
    if (component.length < 2) continue;

    const clusterItems: ScoredPR[] = component
      .map((member) => {
        const item = itemMap.get(ids[member]);
        return item ? scoreClusterItem(item) : null;
      })
      .filter((x): x is ScoredPR => x !== null)
      .sort((a, b) => b.score - a.score);

    if (clusterItems.length < 2) continue;

    // Exact avg + min pairwise similarity over ALL pairs. Deterministic by
    // construction: a sampled min is not the true min, and a sampled avg drifts
    // per run, which would flip the high/solid/loose confidence tier when a
    // maintainer re-runs. O(n^2) per cluster is fine — components are bounded by
    // the centroid-refinement pass above.
    let totalSim = 0,
      pairs = 0,
      minSim = 1;
    const memberVectors = component.map((member) => vectors[member]);
    cosineRows(memberVectors, (i, sims, base) => {
      for (let j = i + 1; j < memberVectors.length; j++) {
        const sim = sims[base + j];
        totalSim += sim;
        if (sim < minSim) minSim = sim;
        pairs++;
      }
    });

    clusters.push({
      id: 0, // reassigned below
      items: clusterItems,
      // Canonical via the shared selector (issue-majority -> earliest report,
      // PR-majority -> highest score); clusterItems stays score-sorted for display.
      bestPick: selectCanonical(clusterItems),
      avgSimilarity: pairs > 0 ? totalSim / pairs : 0,
      minSimilarity: pairs > 0 ? minSim : 0,
      theme: clusterItems[0].title,
    });
  }

  // Sort by size descending, then assign sequential IDs
  // Deterministic order: size desc, then by the cluster's lexically-lowest
  // (repo, number) so equal-size clusters always get the same ids regardless of
  // discovery/iteration order.
  const clusterRef = (c: Cluster) => {
    let best = c.items[0];
    for (const it of c.items) {
      if (it.repo < best.repo || (it.repo === best.repo && it.number < best.number)) best = it;
    }
    return best;
  };
  clusters.sort((a, b) => {
    if (b.items.length !== a.items.length) return b.items.length - a.items.length;
    const ka = clusterRef(a);
    const kb = clusterRef(b);
    if (ka.repo !== kb.repo) return ka.repo < kb.repo ? -1 : 1;
    return ka.number - kb.number;
  });
  clusters.forEach((c, i) => {
    c.id = i + 1;
  });

  return clusters;
}
