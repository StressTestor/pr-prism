// Assembles src/cosine-kernel.wat into src/cosine-kernel.ts.
//
//   node scripts/build-cosine-kernel.mjs           write src/cosine-kernel.ts
//   node scripts/build-cosine-kernel.mjs --check   fail if src/cosine-kernel.ts is out of date
//
// It knows one memory, one function and the instructions the kernel uses, and refuses everything else. The bytes are the
// ones wabt's wat2wasm produces; the header of the generated file says how to check that without this script.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(new URL("../src/cosine-kernel.wat", import.meta.url));
const TARGET = fileURLToPath(new URL("../src/cosine-kernel.ts", import.meta.url));

const I32 = 0x7f;
const V128 = 0x7b;
const LOCALS = { "local.get": 0x20, "local.set": 0x21, "local.tee": 0x22 };
const ARITHMETIC = {
  "i32.add": [0x6a],
  "i32.sub": [0x6b],
  "f64x2.promote_low_f32x4": [0xfd, 0x5f],
  "f64x2.relaxed_madd": [0xfd, 0x87, 0x02],
};
// Opcode, then log2 of the natural alignment.
const MEMORY_ACCESS = {
  "v128.load64_splat": [0xfd, 0x0a, 3],
  "v128.store": [0xfd, 0x0b, 4],
  "v128.load64_zero": [0xfd, 0x5d, 3],
};

/** Reads "(a (b c) 1)" as ["a", ["b", "c"], "1"]. */
function parse(text) {
  const open = [[]];
  for (const token of text.replace(/;;.*/g, "").match(/[()]|"[^"]*"|[^\s()"]+/g)) {
    if (token === "(") open.push([]);
    else if (token !== ")") open.at(-1).push(token);
    else if (open.length > 1) open.at(-2).push(open.pop());
    else check(false, "unbalanced )");
  }
  check(open.length === 1 && open[0].length === 1, "expected exactly one (module ...)");
  return open[0][0];
}

/** Unsigned LEB128, WebAssembly's variable-length integer. */
function uleb(n) {
  return n < 0x80 ? [n] : [(n & 0x7f) | 0x80, ...uleb(n >>> 7)];
}
const withLength = (bytes) => [...uleb(bytes.length), ...bytes];
const vector = (items) => [...uleb(items.length), ...items.flat()];
const section = (id, items) => [id, ...withLength(vector(items))];
const string = (quoted) => withLength([...Buffer.from(quoted.slice(1, -1))]);

function check(condition, message) {
  if (!condition) throw new Error(`cosine-kernel.wat: ${message}`);
}

/** The bytes of one instruction, operands first. `locals` lists the local names by index, `label` is the open loop. */
function instruction([op, ...rest], locals, label) {
  const immediates = rest.filter((x) => !Array.isArray(x));
  const operands = rest.filter(Array.isArray);
  const encode = (inner) => operands.flatMap((x) => instruction(x, locals, inner));
  const only = (pattern) => {
    check(immediates.length === 1 && pattern.test(immediates[0]), `${op}: unexpected "${immediates.join(" ")}"`);
    return immediates[0];
  };

  if (op === "loop") return [0x03, 0x40, ...encode(only(/^\$/)), 0x0b];
  if (op === "br_if") {
    check(only(/^\$/) === label, "br_if: only the loop around it can be a target");
    return [...encode(label), 0x0d, 0];
  }
  if (op in LOCALS) {
    const index = locals.indexOf(only(/^\$/));
    check(index >= 0, `${op}: no local ${immediates[0]}`);
    return [...encode(label), LOCALS[op], ...uleb(index)];
  }
  // Up to 63 the signed encoding of i32.const is the number itself.
  if (op === "i32.const") return [0x41, Number(only(/^([0-9]|[1-5][0-9]|6[0-3])$/))];
  if (op in MEMORY_ACCESS) {
    const offset = immediates.length === 0 ? 0 : Number(only(/^offset=\d+$/).slice("offset=".length));
    return [...encode(label), ...MEMORY_ACCESS[op], ...uleb(offset)];
  }
  check(op in ARITHMETIC && immediates.length === 0, `unsupported instruction (${[op, ...immediates].join(" ")} ...)`);
  return [...encode(label), ...ARITHMETIC[op]];
}

/** (module (memory (export "x") PAGES) (func (export "x") (param $x i32)... (local $x v128)... INSTRUCTION...)) */
export function assemble(text) {
  const [module, memory, func, ...others] = parse(text);
  check(module === "module" && others.length === 0, "expected (module (memory ...) (func ...))");
  check(memory?.[0] === "memory" && memory.length === 3, 'expected (memory (export "x") PAGES)');
  check(func?.[0] === "func", "expected (func ...) after the memory");
  const [, [, memoryName], pages] = memory;
  const [, [, funcName], ...rest] = func;

  const params = rest.filter(([kind]) => kind === "param");
  const locals = rest.filter(([kind]) => kind === "local");
  const names = [...params, ...locals].map(([kind, name, type, ...more]) => {
    check(type === (kind === "param" ? "i32" : "v128") && more.length === 0, `unsupported (${kind} ${name} ...)`);
    return name;
  });
  check(new Set(names).size === names.length, "two params or locals share a name");
  const code = [
    ...vector([[...uleb(locals.length), V128]]),
    ...rest.slice(names.length).flatMap((x) => instruction(x, names, null)),
    0x0b,
  ];
  return Uint8Array.from([
    ...[0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0], // "\0asm", version 1
    ...section(1, [[0x60, ...vector(params.map(() => [I32])), ...vector([])]]), // function type: i32s to nothing
    ...section(3, [[0]]), // function 0 has type 0
    ...section(5, [[0, ...uleb(Number(pages))]]), // memory: initial pages, no maximum
    ...section(7, [
      [...string(memoryName), 2, 0],
      [...string(funcName), 0, 0],
    ]), // exports: memory 0, function 0
    ...section(10, [withLength(code)]),
  ]);
}

/** The text of src/cosine-kernel.ts for a .wat source. */
export function generate(text) {
  const bytes = Buffer.from(assemble(text));
  const lines = bytes.toString("base64").match(/.{1,110}/g);
  return `// Generated from cosine-kernel.wat. Edit that file and run: node scripts/build-cosine-kernel.mjs
//
// To check these ${bytes.length} bytes with an independent assembler, compare the hash:
//   npx --package wabt@1.0.39 wat2wasm --enable-relaxed-simd src/cosine-kernel.wat -o kernel.wasm
//   sha256 of kernel.wasm: ${createHash("sha256").update(bytes).digest("hex")}

/** The WebAssembly module of cosine-kernel.wat in base64. */
export const COSINE_KERNEL =
${lines.map((line) => `  "${line}"`).join(" +\n")};
`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const wanted = generate(readFileSync(SOURCE, "utf8"));
  if (!process.argv.includes("--check")) {
    writeFileSync(TARGET, wanted);
    console.log("wrote src/cosine-kernel.ts");
  } else if (readFileSync(TARGET, "utf8") === wanted) {
    console.log("src/cosine-kernel.ts matches src/cosine-kernel.wat");
  } else {
    console.error("src/cosine-kernel.ts is out of date: run node scripts/build-cosine-kernel.mjs");
    process.exit(1);
  }
}
