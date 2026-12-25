import { describe, expect, it } from "vitest";
import { findDuplicateClusters } from "../cluster.js";
import { cosineSimilarity } from "../similarity.js";
import type { VectorStore } from "../store.js";
import type { PRItem } from "../types.js";

interface Found {
  members: number[];
  avg: number;
  min: number;
}

/**
 * The clustering rules spelled out: every pair goes through cosineSimilarity, nothing is cached or reused.
 * findDuplicateClusters has to return the same members, in the same order, with the same floats.
 */
function referenceClusters(vectors: Float32Array[], threshold: number): Found[] {
  const similar = (a: Float32Array, b: Float32Array) => cosineSimilarity(a, b) >= threshold;

  // Connected components of two or more, breadth first, trying nodes in the order given.
  const components = (nodes: number[]): number[][] => {
    const seen = new Set<number>();
    const found: number[][] = [];
    for (const start of nodes) {
      if (seen.has(start)) continue;
      seen.add(start);
      const component = [start];
      for (let head = 0; head < component.length; head++) {
        for (const other of nodes) {
          if (seen.has(other) || !similar(vectors[component[head]], vectors[other])) continue;
          seen.add(other);
          component.push(other);
        }
      }
      if (component.length >= 2) found.push(component);
    }
    return found;
  };

  const refined: number[][] = [];
  for (const component of components(vectors.map((_, i) => i))) {
    if (component.length <= 3) {
      refined.push(component);
      continue;
    }
    const centroid = new Float32Array(vectors[0].length);
    for (const member of component) {
      for (let d = 0; d < centroid.length; d++) centroid[d] += vectors[member][d];
    }
    for (let d = 0; d < centroid.length; d++) centroid[d] /= component.length;

    const core = component.filter((member) => similar(vectors[member], centroid));
    const others = component.filter((member) => !core.includes(member));
    const linked = others.filter((member) => core.some((kept) => similar(vectors[member], vectors[kept])));
    if (core.length + linked.length >= 2) refined.push([...core, ...linked]);
    refined.push(...components(others.filter((member) => !linked.includes(member))));
  }

  const clusters = refined.map((members) => {
    let total = 0;
    let min = 1;
    let pairs = 0;
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const sim = cosineSimilarity(vectors[members[i]], vectors[members[j]]);
        total += sim;
        if (sim < min) min = sim;
        pairs++;
      }
    }
    return { members, avg: total / pairs, min };
  });
  return clusters.sort(
    (a, b) => b.members.length - a.members.length || Math.min(...a.members) - Math.min(...b.members),
  );
}

/** Items that all score the same, so a cluster lists its members in the order clustering found them. */
function cluster(vectors: Float32Array[], threshold: number): Found[] {
  const item = { repo: "a/b", type: "issue", author: "someone", title: "" };
  const items = vectors.map((_, number) => ({ ...item, number }) as PRItem);
  const embeddings = new Map(vectors.map((v, i) => [`a/b:issue:${i}`, v]));
  const store = {
    getAllEmbeddings: () => embeddings,
    getClusterEdges: () => undefined,
    saveClusterEdges: () => {},
  } as unknown as VectorStore;
  return findDuplicateClusters(store, items, { threshold, repo: "a/b" }).map((c) => ({
    members: c.items.map((item) => item.number),
    avg: c.avgSimilarity,
    min: c.minSimilarity,
  }));
}

function mulberry(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random walks in few dimensions: long chains whose ends fall away from the centroid, repeats, and mixed lengths. */
function walks(rnd: () => number): Float32Array[] {
  const dims = 2 + Math.floor(rnd() * 7);
  const count = 5 + Math.floor(rnd() * 120);
  const vectors: Float32Array[] = [];
  while (vectors.length < count) {
    let at: Float32Array = Float32Array.from({ length: dims }, () => rnd() - 0.5);
    const step = 0.02 + rnd() * 0.2;
    const length = rnd() < 0.3 ? 1000 : 1;
    for (let left = 1 + Math.floor(rnd() * 40); left > 0 && vectors.length < count; left--) {
      if (rnd() < 0.1 && vectors.length > 0) at = vectors[Math.floor(rnd() * vectors.length)];
      const norm = Math.sqrt(at.reduce((sum, x) => sum + x * x, 0)) || 1;
      at = at.map((x) => (x / norm + (rnd() - 0.5) * step) * length);
      vectors.push(at);
    }
  }
  return vectors;
}

describe("findDuplicateClusters against the reference", () => {
  it("returns the same clusters, order and floats, also when the threshold is exactly some pair's similarity", () => {
    let clusters = 0;
    let largest = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const rnd = mulberry(seed);
      const vectors = walks(rnd);
      const some = () => vectors[Math.floor(rnd() * vectors.length)];
      for (const threshold of [cosineSimilarity(some(), some()), cosineSimilarity(some(), some()), 0.9 + rnd() * 0.1]) {
        const expected = referenceClusters(vectors, threshold);
        expect(cluster(vectors, threshold), `seed ${seed}, threshold ${threshold}`).toEqual(expected);
        clusters += expected.length;
        largest = Math.max(largest, expected[0]?.members.length ?? 0);
      }
    }
    // The stores above must actually cluster, or the comparison says nothing.
    expect(clusters).toBeGreaterThan(1000);
    expect(largest).toBeGreaterThan(50);
  });

  it("keeps a member whose similarity to the centroid is exactly the threshold", () => {
    // The centroid is (1, 0): 0 and 1 are as close to it as to 2 and 3. Ejected and re-absorbed, they would come last.
    const vectors = [Float32Array.of(1, 0.5), Float32Array.of(1, -0.5), Float32Array.of(1, 0), Float32Array.of(1, 0)];
    const threshold = cosineSimilarity(vectors[0], vectors[2]);
    expect(cluster(vectors, threshold)).toEqual(referenceClusters(vectors, threshold));
    expect(cluster(vectors, threshold)[0].members).toEqual([0, 2, 3, 1]);
  });

  it("walks a dense component once per edge", () => {
    // 245,000 edges. A queue that is shifted from the front moves all of them on every step and takes seconds.
    const vectors = Array.from({ length: 700 }, () => Float32Array.of(3, 4));
    expect(cluster(vectors, 0.99)).toEqual([{ members: vectors.map((_, i) => i), avg: 1, min: 1 }]);
  }, 5_000);
});
