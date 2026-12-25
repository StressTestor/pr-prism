import { endianness } from "node:os";
import { COSINE_KERNEL } from "./cosine-kernel.js";

/** sims[base + j] is the cosine of vectors i and j, for every j > i. The buffer is reused: read it before returning. */
export type CosineRowVisitor = (i: number, sims: Float64Array, base: number) => void;

/** What computed the dot products of a set: the WebAssembly kernel or the JavaScript loop. */
export type CosineEngine = "wasm" | "scalar";

/** `rows` stops after that many rows, with each of them complete. The default is all of them. */
export type CosineRows = (
  vectors: readonly ArrayLike<number>[],
  visit: CosineRowVisitor,
  rows?: number,
) => CosineEngine;

interface Kernel {
  memory: WebAssembly.Memory;
  dots(rows: number, columns: number, dims: number, out: number, stride: number): void;
}

// The kernel's shape, see cosine-kernel.wat.
const TILE_ROWS = 6;
const TILE_COLS = 4;
/**
 * Rows per pass over the columns, a multiple of both tile sides. Large enough that the columns are read from main
 * memory rarely, small enough that a block of 1024-dimensional rows stays in a 256 KB cache.
 */
const BLOCK = 24;
const WASM_PAGE = 65536;

/**
 * Null where the kernel can't run: no WebAssembly (--jitless), no relaxed SIMD (x64 without SSE4.1), no address space
 * left for its memory (ulimit -v), or a big-endian host, whose typed arrays don't match WebAssembly's memory.
 */
function loadKernel(): Kernel | null {
  if (typeof WebAssembly === "undefined" || endianness() !== "LE") return null;
  try {
    const module = new WebAssembly.Module(Buffer.from(COSINE_KERNEL, "base64"));
    return new WebAssembly.Instance(module).exports as unknown as Kernel;
  } catch (error) {
    if (error instanceof WebAssembly.CompileError || error instanceof RangeError) return null;
    throw error;
  }
}

/**
 * False when the memory can't grow to `bytes`: past WebAssembly's 4 GB, or no address space left. It says nothing about
 * free physical memory.
 */
function reserve(memory: WebAssembly.Memory, bytes: number): boolean {
  const missing = Math.ceil(bytes / WASM_PAGE) - memory.buffer.byteLength / WASM_PAGE;
  try {
    if (missing > 0) memory.grow(missing);
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** Copies `width` vectors from `first` on: their values at k = 0, then at k = 1, ... Zeros stand in past the last one. */
function interleave(
  vectors: readonly Float32Array[],
  first: number,
  width: number,
  target: Float32Array | Float64Array,
  start: number,
): void {
  const dims = vectors[0].length;
  for (let lane = 0; lane < width; lane++) {
    const vector = vectors[first + lane];
    for (let k = 0; k < dims; k++) target[start + k * width + lane] = vector ? vector[k] : 0;
  }
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0;
  for (let k = 0; k < a.length; k++) sum += a[k] * b[k];
  return sum;
}

/**
 * Dot products from the kernel, row by row. Returns the first row it did not visit, `rows` when it did all of them: 0 if
 * its memory can't hold the set, or the start of the first block with a result that differs from the JavaScript loop.
 *
 * The kernel uses relaxed SIMD, where the CPU has a say in how a sum rounds. These sums must come out the same either
 * way (see cosine-kernel.wat), and one pair per block is computed again to see that they do. The pair moves through the
 * 24 places of a tile, and the first tile is checked in all of them.
 */
function kernelDots(kernel: Kernel, vectors: readonly Float32Array[], visit: CosineRowVisitor, rows: number): number {
  const n = vectors.length;
  const dims = vectors[0].length;
  const cols = Math.ceil(n / TILE_COLS) * TILE_COLS;

  // Memory holds a block of rows (float64), the block's dot products (float64) and all vectors as columns (float32).
  const dotsAt = BLOCK * dims;
  const columnsAt = 2 * (dotsAt + BLOCK * cols);
  if (!reserve(kernel.memory, 4 * (columnsAt + cols * dims))) return 0;
  const f64 = new Float64Array(kernel.memory.buffer);
  const f32 = new Float32Array(kernel.memory.buffer);
  for (let j = 0; j < n; j += TILE_COLS) interleave(vectors, j, TILE_COLS, f32, columnsAt + j * dims);

  for (let first = 0; first < rows; first += BLOCK) {
    const end = Math.min(first + BLOCK, rows);
    for (let i = first; i < end; i += TILE_ROWS) interleave(vectors, i, TILE_ROWS, f64, (i - first) * dims);
    for (let j = first; j < n; j += TILE_COLS) {
      for (let i = first; i < end; i += TILE_ROWS) {
        const out = dotsAt + (i - first) * cols + j;
        kernel.dots(8 * (i - first) * dims, 4 * (columnsAt + j * dims), dims, 8 * out, 8 * cols);
      }
    }
    const agrees = (row: number, column: number) => {
      const i = Math.min(first + row, end - 1);
      const j = Math.min(i + 1 + column, n - 1);
      return Object.is(f64[dotsAt + (i - first) * cols + j], dot(vectors[i], vectors[j]));
    };
    const places = first === 0 ? TILE_ROWS * TILE_COLS : 1;
    for (let at = 0; at < places; at++) {
      const place = first / BLOCK + at;
      if (!agrees(place % TILE_ROWS, Math.floor(place / TILE_ROWS) % TILE_COLS)) return first;
    }
    for (let i = first; i < end; i++) visit(i, f64, dotsAt + (i - first) * cols);
  }
  return rows;
}

/** Every dot product in plain JavaScript, four columns at a time, straight from the vectors. */
function scalarDots(
  vectors: readonly ArrayLike<number>[],
  visit: CosineRowVisitor,
  rows: number,
  firstRow: number,
): void {
  const n = vectors.length;
  const dots = new Float64Array(n + 3);
  for (let i = firstRow; i < rows; i++) {
    const row = vectors[i];
    for (let j = i + 1; j < n; j += 4) {
      // Past the end the last column repeats. Those results are not read.
      const c0 = vectors[j];
      const c1 = vectors[Math.min(j + 1, n - 1)];
      const c2 = vectors[Math.min(j + 2, n - 1)];
      const c3 = vectors[Math.min(j + 3, n - 1)];
      let s0 = 0;
      let s1 = 0;
      let s2 = 0;
      let s3 = 0;
      for (let k = 0; k < row.length; k++) {
        const x = row[k];
        s0 += x * c0[k];
        s1 += x * c1[k];
        s2 += x * c2[k];
        s3 += x * c3[k];
      }
      dots[j] = s0;
      dots[j + 1] = s1;
      dots[j + 2] = s2;
      dots[j + 3] = s3;
    }
    visit(i, dots, 0);
  }
}

/**
 * Returns a function that visits every pairwise cosine of a set of vectors, row by row with i ascending, and says
 * which engine computed them. It keeps the kernel's memory for the next set, so create one per unit of work.
 *
 * Each cosine has the same bits as cosineSimilarity(vectors[i], vectors[j]), which is what lets a threshold decide the
 * same way. Both engines repeat cosineSimilarity's float64 operations in its order: one running sum per pair over
 * k = 0, 1, 2, ... They only work on several pairs side by side, and compute each vector's norm once.
 */
export function createCosineRows({ wasm = true }: { wasm?: boolean } = {}): CosineRows {
  let kernel: Kernel | null | undefined = wasm ? undefined : null;

  return (vectors, visit, rows = vectors.length) => {
    const n = vectors.length;
    const dims = vectors[0]?.length ?? 0;
    const norms = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const vector = vectors[i];
      if (vector.length !== dims) throw new Error(`dimension mismatch: ${dims} vs ${vector.length}`);
      let sum = 0;
      for (let k = 0; k < dims; k++) sum += vector[k] * vector[k];
      norms[i] = Math.sqrt(sum);
    }

    const visitDots: CosineRowVisitor = (i, dots, base) => {
      for (let j = i + 1; j < n; j++) {
        const denom = norms[i] * norms[j];
        dots[base + j] = denom === 0 ? 0 : dots[base + j] / denom;
      }
      visit(i, dots, base);
    };

    let firstRow = 0;
    // The kernel's columns are float32, so it only takes vectors that already are. Below one block the scalar loop is
    // done before the kernel is set up.
    if (n >= BLOCK && dims > 0 && vectors.every((vector) => vector instanceof Float32Array)) {
      if (kernel === undefined) kernel = loadKernel();
      if (kernel) {
        firstRow = kernelDots(kernel, vectors, visitDots, rows);
        if (firstRow === rows) return "wasm";
      }
    }
    scalarDots(vectors, visitDots, rows, firstRow);
    return "scalar";
  };
}
