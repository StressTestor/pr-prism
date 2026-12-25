import { createHash } from "node:crypto";
import type { CosineRows } from "./cosine-rows.js";
import type { VectorStore } from "./store.js";

/** Part of every saved entry's name. Bump it when cosineSimilarity can answer differently for the same two vectors. */
const EDGES_VERSION = 1;
const DIGEST_BYTES = 32;
/** Above this many edges (8 MB) nothing is saved: a threshold that low says little about duplicates. */
const MAX_SAVED_EDGES = 1_000_000;

interface SavedEdges {
  digests: string[];
  /** Two row numbers per edge, the smaller one first. */
  edges: Uint32Array;
}

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest();

/** Checksum, row count, one digest per row, edges. */
function encode({ digests, edges }: SavedEdges): Buffer {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(digests.length);
  const pairs = Buffer.alloc(edges.length * 4);
  edges.forEach((row, at) => {
    pairs.writeUInt32LE(row, at * 4);
  });
  const content = Buffer.concat([count, Buffer.from(digests.join(""), "hex"), pairs]);
  return Buffer.concat([sha256(content), content]);
}

/** Undefined for anything that is not exactly what encode returned. */
function decode(saved: Buffer): SavedEdges | undefined {
  const content = saved.subarray(DIGEST_BYTES);
  if (content.length < 4 || !sha256(content).equals(saved.subarray(0, DIGEST_BYTES))) return undefined;
  const rows = content.readUInt32LE(0);
  const pairs = content.subarray(4 + rows * DIGEST_BYTES);
  const digests = Array.from({ length: rows }, (_, row) =>
    content.toString("hex", 4 + row * DIGEST_BYTES, 4 + (row + 1) * DIGEST_BYTES),
  );
  return { digests, edges: Uint32Array.from({ length: pairs.length / 4 }, (_, at) => pairs.readUInt32LE(at * 4)) };
}

/**
 * For each vector the ascending indexes of all others whose cosine is at least the threshold.
 *
 * Whether two vectors are neighbours depends on their bytes and the threshold alone, so the answer is saved in the
 * database, under the digest of each vector. The next call compares only the vectors it has no digest for. A vector that
 * changed in any way, by whatever wrote it, has another digest.
 */
export function thresholdNeighbours(
  store: VectorStore,
  repos: readonly string[],
  vectors: readonly Float32Array[],
  threshold: number,
  cosineRows: CosineRows,
): number[][] {
  const name = JSON.stringify([EDGES_VERSION, threshold, ...repos]);
  const blob = store.getClusterEdges(name);
  const saved = blob && decode(blob);

  const digests = vectors.map((v) => sha256(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)).toString("hex"));
  // Equal vectors have one digest, so each saved row is given to one vector only. Another one counts as new.
  const savedRows = new Map(saved?.digests.map((digest, row) => [digest, row]));
  const indexOfRow = new Map<number, number>();
  const added: number[] = [];
  digests.forEach((digest, index) => {
    const row = savedRows.get(digest);
    if (row === undefined || indexOfRow.has(row)) added.push(index);
    else indexOfRow.set(row, index);
  });

  const neighbours: number[][] = vectors.map(() => []);
  const connect = (a: number, b: number) => {
    neighbours[a].push(b);
    neighbours[b].push(a);
  };
  const edges = saved?.edges ?? [];
  for (let at = 0; at < edges.length; at += 2) {
    const a = indexOfRow.get(edges[at]);
    const b = indexOfRow.get(edges[at + 1]);
    if (a !== undefined && b !== undefined) connect(a, b);
  }

  if (added.length > 0) {
    // The new vectors first: their rows then hold every pair that has a new vector in it.
    const order = [...added, ...indexOfRow.values()];
    cosineRows(
      order.map((index) => vectors[index]),
      (i, sims, base) => {
        for (let j = i + 1; j < order.length; j++) {
          if (sims[base + j] >= threshold) connect(order[i], order[j]);
        }
      },
      added.length,
    );
  }
  if (indexOfRow.size > 0) for (const list of neighbours) list.sort((a, b) => a - b);

  if (added.length > 0 || digests.length !== saved?.digests.length) save(store, name, digests, neighbours);
  return neighbours;
}

function save(store: VectorStore, name: string, digests: string[], neighbours: number[][]): void {
  const count = neighbours.reduce((sum, list) => sum + list.length, 0) / 2;
  if (count > MAX_SAVED_EDGES) return;
  const edges = new Uint32Array(count * 2);
  let at = 0;
  neighbours.forEach((list, a) => {
    for (const b of list) {
      if (b < a) continue;
      edges[at++] = a;
      edges[at++] = b;
    }
  });
  store.saveClusterEdges(name, encode({ digests, edges }));
}
