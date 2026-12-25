import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findDuplicateClusters } from "../cluster.js";
import { COSINE_KERNEL } from "../cosine-kernel.js";
import { type CosineEngine, type CosineRows, createCosineRows } from "../cosine-rows.js";
import { cosineSimilarity } from "../similarity.js";
import type { VectorStore } from "../store.js";
import type { PRItem } from "../types.js";

/** Engines used by findDuplicateClusters, in call order. The real createCosineRows runs, this only listens. */
const enginesUsed = vi.hoisted(() => [] as string[]);
vi.mock("../cosine-rows.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../cosine-rows.js")>();
  return {
    ...original,
    createCosineRows: (...options: Parameters<typeof original.createCosineRows>) => {
      const cosineRows = original.createCosineRows(...options);
      return (...args: Parameters<CosineRows>) => {
        const engine = cosineRows(...args);
        enginesUsed.push(engine);
        return engine;
      };
    },
  };
});

function mulberry(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Ordinary vectors mixed with ones a healthy store never holds: every float32 bit pattern can turn up. */
function hostileVectors(count: number, dims: number, seed: number): Float32Array[] {
  const rnd = mulberry(seed);
  const signed = () => rnd() * 2 - 1;
  const bits = new Uint32Array(1);
  const asFloat = new Float32Array(bits.buffer);
  const anyFloat = () => {
    bits[0] = Math.floor(rnd() * 4294967296);
    return asFloat[0];
  };
  const one = (special: number) => {
    const at = Math.floor(rnd() * dims);
    return (k: number) => (k === at ? special : signed());
  };
  const kinds: Array<() => (k: number) => number> = [
    () => signed,
    () => signed,
    () => () => signed() * 10 ** Math.floor(rnd() * 60 - 30),
    () => () => signed() * 1e-41, // denormal
    () => () => signed() * 3e38, // products overflow float32
    () => (k) => (k % 2 ? -1 : 1) * (1 + k * 1e-7), // sums cancel
    () => () => (rnd() < 0.1 ? signed() : 0),
    () => () => {
      const x = anyFloat();
      return Number.isFinite(x) ? x : 1;
    },
    () => anyFloat, // NaN, infinities
    () => one(Number.NaN),
    () => one(Number.NEGATIVE_INFINITY),
    () => () => (rnd() < 0.5 ? 0 : -0),
  ];
  return Array.from({ length: count }, () => {
    const value = kinds[Math.floor(rnd() * kinds.length)]();
    return Float32Array.from({ length: dims }, (_, k) => value(k));
  });
}

/** cosineSimilarity of every pair, row by row. */
function reference(vectors: ArrayLike<number>[]): number[] {
  return vectors.flatMap((a, i) => vectors.slice(i + 1).map((b) => cosineSimilarity(a, b)));
}

/** Runs the engine, compares every pair with cosineSimilarity, and returns which engine it was. */
function expectSameBits(
  cosineRows: CosineRows,
  vectors: ArrayLike<number>[],
  expected = reference(vectors),
): CosineEngine {
  let next = 0;
  let pair = 0;
  let different = 0;
  const engine = cosineRows(vectors, (i, sims, base) => {
    if (i !== next++) throw new Error(`row ${i} is out of order`);
    for (let j = i + 1; j < vectors.length; j++) {
      if (!Object.is(sims[base + j], expected[pair++])) different++;
    }
  });
  expect({ rows: next, different }).toEqual({ rows: vectors.length, different: 0 });
  return engine;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  enginesUsed.length = 0;
});

// Every Node version this project supports runs the kernel, on x64 and arm64. The tests therefore demand "wasm" by
// name: a machine that only ever used the scalar loop must not pass.
describe("createCosineRows", () => {
  it("returns cosineSimilarity's bits for every number of vectors", () => {
    // Up to 23 the kernel isn't worth setting up. From there on the sizes cover all partial tiles and blocks.
    for (let count = 0; count <= 100; count++) {
      const vectors = hostileVectors(count, 5, count);
      const expected = reference(vectors);
      expect(expectSameBits(createCosineRows(), vectors, expected), `${count} vectors`).toBe(
        count < 24 ? "scalar" : "wasm",
      );
      expect(expectSameBits(createCosineRows({ wasm: false }), vectors, expected)).toBe("scalar");
    }
  });

  it.each([
    1, 2, 3, 4, 5, 7, 8, 15, 16, 33, 64, 100, 255, 384, 768, 1024, 1536, 3072, 4096,
  ])("returns cosineSimilarity's bits for %i dimensions", (dims) => {
    const vectors = hostileVectors(dims < 1000 ? 200 : 40, dims, dims); // 301,620 pairs over all dimensions
    const expected = reference(vectors);
    expect(expectSameBits(createCosineRows(), vectors, expected)).toBe("wasm");
    expect(expectSameBits(createCosineRows({ wasm: false }), vectors, expected)).toBe("scalar");
  });

  it("is compared on vectors that would show a changed order of additions", () => {
    const vectors = hostileVectors(200, 768, 768);
    const backwards = vectors.map((vector) => vector.slice().reverse());
    let numbers = 0;
    let different = 0;
    for (let j = 1; j < vectors.length; j++) {
      const sim = cosineSimilarity(vectors[j - 1], vectors[j]);
      if (sim === 0 || Number.isNaN(sim)) continue;
      numbers++;
      if (sim !== cosineSimilarity(backwards[j - 1], backwards[j])) different++;
    }
    expect(numbers).toBeGreaterThan(50);
    expect(different).toBeGreaterThan(numbers / 2);
  });

  it("is not confused by what an earlier, larger set left in memory", () => {
    const cosineRows = createCosineRows();
    for (const count of [90, 30, 60]) {
      expect(expectSameBits(cosineRows, hostileVectors(count, 33, count))).toBe("wasm");
    }
  });

  it("keeps full precision for vectors that are not float32, which the kernel can't hold", () => {
    const rnd = mulberry(9);
    const vectors = Array.from({ length: 40 }, () => Array.from({ length: 16 }, () => rnd() - 0.5));
    expect(expectSameBits(createCosineRows(), vectors)).toBe("scalar");
  });

  it("handles vectors without dimensions", () => {
    const vectors = Array.from({ length: 30 }, () => new Float32Array(0));
    expect(expectSameBits(createCosineRows(), vectors)).toBe("scalar");
  });

  it("reports the same dimension mismatch as cosineSimilarity", () => {
    const vectors = [...hostileVectors(30, 8, 1), new Float32Array(5).fill(1)];
    expect(() => createCosineRows()(vectors, () => {})).toThrow("dimension mismatch: 8 vs 5");
  });

  it("falls back to the scalar loop without WebAssembly", () => {
    vi.stubGlobal("WebAssembly", undefined);
    expect(expectSameBits(createCosineRows(), hostileVectors(50, 20, 3))).toBe("scalar");
  });

  it("falls back to the scalar loop when the module doesn't compile, as without relaxed SIMD", () => {
    vi.spyOn(WebAssembly, "Module").mockImplementation(() => {
      throw new WebAssembly.CompileError("Wasm SIMD unsupported");
    });
    expect(expectSameBits(createCosineRows(), hostileVectors(50, 20, 4))).toBe("scalar");
  });

  it("falls back for one set that is too large for WebAssembly memory and uses the kernel for the next", () => {
    const cosineRows = createCosineRows();
    const grow = vi.spyOn(WebAssembly.Memory.prototype, "grow").mockImplementation(() => {
      throw new RangeError("Maximum memory size exceeded");
    });
    expect(expectSameBits(cosineRows, hostileVectors(50, 768, 5))).toBe("scalar");
    expect(grow).toHaveBeenCalledOnce();
    grow.mockRestore();
    expect(expectSameBits(cosineRows, hostileVectors(50, 768, 6))).toBe("wasm");
  });

  describe("on a CPU that rounds a sum differently", () => {
    /** The real kernel, except that the last bit of one of the 24 results is wrong from the given tile on. */
    function wrongKernel(place: number, fromTile: number) {
      const { Instance } = WebAssembly;
      let tile = 0;
      vi.spyOn(WebAssembly, "Instance").mockImplementation(((module: WebAssembly.Module) => {
        const { memory, dots } = new Instance(module).exports as {
          memory: WebAssembly.Memory;
          dots(...args: number[]): void;
        };
        return {
          exports: {
            memory,
            dots(rows: number, columns: number, dims: number, out: number, stride: number) {
              dots(rows, columns, dims, out, stride);
              if (tile++ < fromTile) return;
              const at = out + (place % 6) * stride + 8 * Math.floor(place / 6);
              const bytes = new Uint8Array(memory.buffer);
              bytes[at] ^= 1;
            },
          },
        };
      }) as never);
    }
    const ordinary = (count: number) => {
      const rnd = mulberry(count);
      return Array.from({ length: count }, () => Float32Array.from({ length: 12 }, () => rnd() - 0.5));
    };

    it.each(Array.from({ length: 24 }, (_, place) => place))("notices it at once in place %i", (place) => {
      wrongKernel(place, 0);
      expect(expectSameBits(createCosineRows(), ordinary(60))).toBe("scalar");
    });

    it("notices it later, and does the remaining rows itself", () => {
      // 1,200 vectors have 50 blocks. The first two are right, and the checked pair comes round every 24 blocks.
      wrongKernel(0, 2 * 4 * 300);
      const vectors = ordinary(1200);
      let row = 0;
      const engine = createCosineRows()(vectors, (i) => {
        expect(i).toBe(row++);
      });
      expect(row).toBe(1200);
      expect(engine).toBe("scalar");
    });
  });

  it("does not hide other errors", () => {
    vi.spyOn(WebAssembly, "Instance").mockImplementation(() => {
      throw new TypeError("a bug");
    });
    expect(() => createCosineRows()(hostileVectors(50, 20, 7), () => {})).toThrow("a bug");
  });
});

describe("the kernel's bytes", () => {
  it("are what src/cosine-kernel.wat assembles to", async () => {
    const script = new URL("../../scripts/build-cosine-kernel.mjs", import.meta.url).href;
    const { generate } = await import(script);
    const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
    // Different? Run node scripts/build-cosine-kernel.mjs.
    expect(read("cosine-kernel.ts")).toBe(generate(read("cosine-kernel.wat")));
  });

  it("import nothing", () => {
    expect(WebAssembly.Module.imports(new WebAssembly.Module(Buffer.from(COSINE_KERNEL, "base64")))).toEqual([]);
  });
});

it.each([true, false])("stops after the rows asked for, with the bits of a full pass (wasm: %s)", (wasm) => {
  const vectors = hostileVectors(70, 9, 3);
  const visit = (rows?: number) => {
    const seen: number[][] = [];
    createCosineRows({ wasm })(
      vectors,
      (i, sims, base) => seen.push([...sims.subarray(base + i + 1, base + vectors.length)]),
      rows,
    );
    return seen;
  };
  const all = visit();
  expect(all).toHaveLength(70);
  for (const rows of [0, 1, 5, 6, 23, 24, 25, 48, 69, 70]) expect(visit(rows)).toEqual(all.slice(0, rows));
});

it("findDuplicateClusters runs on the kernel, for the pairs and for the statistics of a large cluster", () => {
  const item = { repo: "a/b", type: "pr", author: "someone", title: "" };
  const items = Array.from({ length: 60 }, (_, number) => ({ ...item, number }) as PRItem);
  const embeddings = new Map(items.map((item) => [`a/b:pr:${item.number}`, Float32Array.of(1, item.number / 1000)]));
  const store = {
    getAllEmbeddings: () => embeddings,
    getClusterEdges: () => undefined,
    saveClusterEdges: () => {},
  } as unknown as VectorStore;
  expect(findDuplicateClusters(store, items, { threshold: 0.85, repo: "a/b" })).toHaveLength(1);
  expect(enginesUsed).toEqual(["wasm", "wasm"]);
});
