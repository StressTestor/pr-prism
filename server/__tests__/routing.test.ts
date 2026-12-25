import { describe, expect, it } from "vitest";
import type { CodeownerRule, OwnerSuggestion } from "../routing.js";
import { parseCodeowners, suggestOwners } from "../routing.js";

// --- parseCodeowners ---

describe("parseCodeowners", () => {
  it("parses a valid CODEOWNERS file", () => {
    const content = `src/auth/    @alice @bob
src/api/     @charlie
*.ts         @dave`;

    const rules = parseCodeowners(content);

    expect(rules).toHaveLength(3);
    expect(rules[0]).toEqual({ pattern: "src/auth/", owners: ["alice", "bob"] });
    expect(rules[1]).toEqual({ pattern: "src/api/", owners: ["charlie"] });
    expect(rules[2]).toEqual({ pattern: "*.ts", owners: ["dave"] });
  });

  it("skips comments and empty lines", () => {
    const content = `# this is a comment
src/auth/    @alice

# another comment

src/api/     @bob`;

    const rules = parseCodeowners(content);

    expect(rules).toHaveLength(2);
    expect(rules[0].pattern).toBe("src/auth/");
    expect(rules[1].pattern).toBe("src/api/");
  });

  it("handles multiple owners per pattern", () => {
    const content = `src/core/ @alice @bob @charlie`;

    const rules = parseCodeowners(content);

    expect(rules).toHaveLength(1);
    expect(rules[0].owners).toEqual(["alice", "bob", "charlie"]);
  });

  it("returns empty array for empty content", () => {
    expect(parseCodeowners("")).toHaveLength(0);
    expect(parseCodeowners("   \n\n  ")).toHaveLength(0);
  });

  it("ignores lines without @ owners", () => {
    const content = `src/auth/ alice bob
src/api/ @charlie`;

    const rules = parseCodeowners(content);

    expect(rules).toHaveLength(1);
    expect(rules[0].pattern).toBe("src/api/");
  });
});

// --- suggestOwners ---

describe("suggestOwners", () => {
  const codeowners = `# Code owners
src/auth/    @alice @bob
src/api/     @charlie
*.ts         @dave
docs/        @eve`;

  it("suggests owners when issue mentions a matching file path", () => {
    const title = "Bug in authentication";
    const body = "There's a crash in src/auth/login.ts when the token expires.";

    const suggestions = suggestOwners(title, body, codeowners);

    expect(suggestions.length).toBeGreaterThanOrEqual(1);

    const logins = suggestions.map((s) => s.login);
    expect(logins).toContain("alice");
    expect(logins).toContain("bob");

    // check reason format
    const aliceSuggestion = suggestions.find((s) => s.login === "alice");
    expect(aliceSuggestion?.reason).toContain("CODEOWNERS");
    expect(aliceSuggestion?.reason).toContain("src/auth/");
  });

  it("suggests owners for wildcard extension matches", () => {
    const title = "TypeScript error in `config.ts`";
    const body = "The config.ts file has a type error.";

    const suggestions = suggestOwners(title, body, codeowners);

    const logins = suggestions.map((s) => s.login);
    expect(logins).toContain("dave");
  });

  it("returns empty array when no file paths are mentioned", () => {
    const title = "Please add dark mode";
    const body = "It would be great to have a dark theme option for the app.";

    const suggestions = suggestOwners(title, body, codeowners);

    expect(suggestions).toHaveLength(0);
  });

  it("returns empty array when CODEOWNERS is null", () => {
    const suggestions = suggestOwners(
      "Bug in src/auth/login.ts",
      "Crash on login",
      null,
    );

    expect(suggestions).toHaveLength(0);
  });

  it("returns empty array when CODEOWNERS is empty", () => {
    const suggestions = suggestOwners(
      "Bug in src/auth/login.ts",
      "Crash on login",
      "",
    );

    expect(suggestions).toHaveLength(0);
  });

  it("returns at most 3 suggestions", () => {
    const manyOwners = `src/ @alice
src/ @bob
src/ @charlie
src/ @dave
src/ @eve`;

    const suggestions = suggestOwners(
      "Issue in src/foo/bar.ts",
      "something broke",
      manyOwners,
    );

    expect(suggestions.length).toBeLessThanOrEqual(3);
  });

  it("deduplicates owners across multiple matching rules", () => {
    const overlapping = `src/auth/ @alice
*.ts @alice`;

    const suggestions = suggestOwners(
      "Bug in src/auth/login.ts",
      "crash",
      overlapping,
    );

    const aliceCount = suggestions.filter((s) => s.login === "alice").length;
    expect(aliceCount).toBe(1);
  });

  it("matches paths mentioned in backticks", () => {
    const title = "Error in `src/api/routes.ts`";
    const body = "The endpoint returns 500.";

    const suggestions = suggestOwners(title, body, codeowners);

    const logins = suggestions.map((s) => s.login);
    expect(logins).toContain("charlie");
  });

  it("orders owners by path, then by rule, and gives the first matching rule as the reason", () => {
    const rules = `docs/      @writer
src/       @core @alice
*.md       @alice @writer
src/auth/  @security`;

    // the src path comes first in the text, so docs/ has to wait although its rule is listed first
    expect(suggestOwners("Crash", "see src/auth/login.ts and docs/auth.md", rules)).toEqual([
      { login: "core", reason: "owns src/ in CODEOWNERS" },
      { login: "alice", reason: "owns src/ in CODEOWNERS" },
      { login: "security", reason: "owns src/auth/ in CODEOWNERS" },
    ]);
  });

  it("keeps going through later paths until three owners are known", () => {
    const rules = `docs/ @writer @alice
lib/  @alice @bob
src/  @alice`;

    expect(suggestOwners("Crash", "src/a.ts, then docs/b.md, then lib/c.ts", rules)).toEqual([
      { login: "alice", reason: "owns src/ in CODEOWNERS" },
      { login: "writer", reason: "owns docs/ in CODEOWNERS" },
      { login: "bob", reason: "owns lib/ in CODEOWNERS" },
    ]);
  });
});

// --- same answers as the original implementation ---

// The routing functions as they were before they got cheaper on long input,
// verbatim apart from the names. They are the reference for the tests below, so
// leave them alone when routing.ts changes: a difference between the two is
// what these tests look for.

function originalParseCodeowners(content: string): CodeownerRule[] {
  const rules: CodeownerRule[] = [];

  for (const raw of content.split("\n")) {
    const line = raw.trim();

    // skip empty lines and comments
    if (!line || line.startsWith("#")) continue;

    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;

    const pattern = parts[0];
    const owners = parts.slice(1).filter((p) => p.startsWith("@"));

    if (owners.length > 0) {
      rules.push({
        pattern,
        owners: owners.map((o) => o.replace(/^@/, "")),
      });
    }
  }

  return rules;
}

function originalExtractPaths(text: string): string[] {
  const paths = new Set<string>();

  // match explicit file paths (word chars, slashes, dots, hyphens)
  // must contain a slash or a dot+extension to qualify
  const pathRegex = /(?:^|\s|`|\/|[(["'])([a-zA-Z0-9_\-./]+\/[a-zA-Z0-9_\-./]*)/g;
  let match: RegExpExecArray | null;
  while ((match = pathRegex.exec(text)) !== null) {
    const p = match[1];
    if (p && p.length > 2) {
      // strip trailing punctuation
      paths.add(p.replace(/[.,;:)}\]'"]+$/, ""));
    }
  }

  // match filenames with extensions in backticks: `something.ts`
  const backtickFileRegex = /`([a-zA-Z0-9_\-./]+\.[a-zA-Z]{1,10})`/g;
  while ((match = backtickFileRegex.exec(text)) !== null) {
    const p = match[1];
    if (p && p.length > 2) {
      paths.add(p);
    }
  }

  // match standalone filenames with extensions (not in backticks)
  const standaloneFileRegex = /(?:^|\s)([a-zA-Z0-9_\-]+\.[a-zA-Z]{1,10})(?:\s|$|[,;:)])/g;
  while ((match = standaloneFileRegex.exec(text)) !== null) {
    const p = match[1];
    // filter out common non-file patterns
    if (p && p.length > 2 && !p.match(/^\d+\.\d+$/)) {
      paths.add(p);
    }
  }

  return [...paths];
}

function originalMatchesPattern(filePath: string, pattern: string): boolean {
  // normalize: strip leading slash
  const normPath = filePath.replace(/^\//, "");
  const normPattern = pattern.replace(/^\//, "");

  // wildcard extension: *.ts
  if (normPattern.startsWith("*.")) {
    const ext = normPattern.slice(1); // .ts
    return normPath.endsWith(ext);
  }

  // directory or prefix pattern
  // "src/auth/" matches "src/auth/login.ts"
  // "src/auth" matches "src/auth/login.ts" and "src/auth.ts"
  if (normPath === normPattern) return true;
  if (normPath.startsWith(normPattern)) return true;

  // check if the extracted path is a substring match for the pattern directory
  // e.g., path "auth/login.ts" should match pattern "src/auth/"
  const patternDir = normPattern.replace(/\/$/, "");
  if (normPath.includes(patternDir)) return true;

  return false;
}

function originalSuggestOwners(
  issueTitle: string,
  issueBody: string,
  codeownersContent: string | null,
): OwnerSuggestion[] {
  if (!codeownersContent) return [];

  const rules = originalParseCodeowners(codeownersContent);
  if (rules.length === 0) return [];

  const text = `${issueTitle}\n${issueBody}`;
  const paths = originalExtractPaths(text);
  if (paths.length === 0) return [];

  // track suggestions keyed by login to dedupe
  const suggestions = new Map<string, OwnerSuggestion>();

  for (const filePath of paths) {
    for (const rule of rules) {
      if (originalMatchesPattern(filePath, rule.pattern)) {
        for (const owner of rule.owners) {
          if (!suggestions.has(owner)) {
            suggestions.set(owner, {
              login: owner,
              reason: `owns ${rule.pattern} in CODEOWNERS`,
            });
          }
        }
      }
    }
  }

  // return up to 3
  return [...suggestions.values()].slice(0, 3);
}

/** Seeded random choices (mulberry32), so a failing case comes back on every run. */
function seeded(seed: number) {
  let state = seed;
  const int = (max: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % max;
  };
  const pick = <T>(from: ArrayLike<T>): T => from[int(from.length)];
  const run = (from: string, max: number): string => Array.from({ length: int(max + 1) }, () => pick(from)).join("");
  return { int, pick, run };
}
type Seeded = ReturnType<typeof seeded>;

const PATH_CHARACTERS = "abcXYZ019_-./";
const PUNCTUATION = `.,;:)}]'"`;
const SEPARATORS = [" ", "\n", "\r\n", "\t", "`", "'", '"', "(", "[", "{", "<", "\u00a0", "\u2028", "\ufeff"];
// accented, two-unit and combining characters, half a surrogate pair, a null, and CODEOWNERS syntax
const OTHER_TEXT = ["\u00e9", "\u6f22\u5b57", "\u{1f600}", "e\u0301", "\ud83d", "\u0000", "#", "@", "*", "\\", "|"];
const DIRECTORIES = ["src", "src/auth", "src/api", "lib", "docs", "packages/ui-kit", "a/b.c", ".github"];
const FILES = ["login.ts", "index.test.ts", "README.md", "package.json", "Dockerfile", "v1.2.3", "x"];

/** Random characters, weighted so that paths, quotes and punctuation runs meet often. */
function randomText(random: Seeded): string {
  const pieces = [
    () => random.run(PATH_CHARACTERS, 10),
    () => random.run(PUNCTUATION, 6),
    () => random.pick(SEPARATORS),
    () => `${random.pick(DIRECTORIES)}${random.pick(["/", ".", "-"])}${random.pick(FILES)}`,
    () => random.pick(OTHER_TEXT),
  ];
  return Array.from({ length: 1 + random.int(30) }, () => random.pick(pieces)()).join("");
}

const SENTENCES = [
  "The build fails after the upgrade, see {} and {}.",
  "1. open `{}`\n2. run `npm test -- {}`\n3. it hangs...",
  "    at Object.load ({}:12:34)\n    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
  '- [ ] check {}\n- [x] move ({}), then "{}"',
  "Related: https://github.com/acme/app/blob/main/{}#L10-L20, #42",
  "| file | result |\n|---|---|\n| {} | 'broken' |",
  "```diff\n--- a/{}\n+++ b/{}\n```",
  "Node v22.1.0, macOS 14.5; config.json is unchanged and it worked in 1.9...",
  "Not sure if it's {}, [{}] or '{}'... any idea?",
];

/** Text shaped like a bug report or a PR description. */
function issueText(random: Seeded): string {
  const path = () =>
    `${random.pick(["", "", "/", "./"])}${random.pick(DIRECTORIES)}/${random.pick(FILES)}${random.run(PUNCTUATION, 2)}`;
  return Array.from({ length: 1 + random.int(6) }, () => random.pick(SENTENCES).replaceAll("{}", path)).join("\n\n");
}

/** A CODEOWNERS file with a fair chance of matching the text, plus the odd lines real files contain. */
function randomRules(text: string, random: Seeded): string {
  const patterns = [
    () => `${random.pick(["", "/", "//"])}${random.pick(DIRECTORIES)}${random.pick(["", "/", "//"])}`,
    () => {
      const at = random.int(text.length + 1);
      return text.slice(at, at + 1 + random.int(12)).replace(/\s+/g, "");
    },
    () => random.pick(["*.ts", "*.md", "*.json", "/*.ts", "*.test.ts", "*.c", "*.", "*.ts/"]),
    () => random.pick(["/", "//", "*", "src/**", "[a-z]", "# note", "!docs/"]),
  ];
  const owners = ["@ann", "@bob", "@cy", "@dee", "@Ann", "@org/team", "@", "@@eve", "nobody", "ops@example.com"];
  const line = () =>
    [random.pick(patterns)(), ...Array.from({ length: random.int(4) }, () => random.pick(owners))].join(
      random.pick([" ", "\t", "   "]),
    );
  return Array.from({ length: 1 + random.int(10) }, line).join(random.pick(["\n", "\r\n", "\n\n"]));
}

/** Rules that tell an extracted path from the same path with one character more or less at its end. */
function endOf(path: string): string {
  return `${path}/ @exact\n${path}. @longer`;
}

/**
 * Compares both implementations case by case and keeps the differences. An
 * assertion per case would take most of the run time.
 */
function comparison() {
  const answers = [0, 0, 0, 0];
  const differences: unknown[] = [];
  const compare = (title: string, body: string, rules: string): void => {
    const original = originalSuggestOwners(title, body, rules);
    const current = suggestOwners(title, body, rules);
    answers[original.length]++;
    if (JSON.stringify(current) !== JSON.stringify(original)) {
      differences.push({ title, body, rules, original, current });
    }
  };
  return { answers, differences, compare };
}

describe("suggestOwners against the original implementation", () => {
  it.each([
    { name: "random characters", write: randomText, cases: 3000 },
    { name: "issue text", write: issueText, cases: 1500 },
  ])("gives the same answers on $name", ({ write, cases }) => {
    const random = seeded(20261224);
    const { answers, differences, compare } = comparison();

    for (let i = 0; i < cases; i++) {
      const title = write(random).slice(0, 80);
      const body = write(random);
      const text = `${title}\n${body}`;

      compare(title, body, randomRules(text, random));
      for (const path of originalExtractPaths(text)) compare(title, body, endOf(path));
    }

    expect(differences.slice(0, 3)).toEqual([]);
    // zero, one, two and three owners all have to turn up, or the comparison says little
    expect(Math.min(...answers)).toBeGreaterThan(50);
  });

  it("gives the same answers when the matches are spread over hundreds of paths", () => {
    const random = seeded(20261224);
    const { answers, differences, compare } = comparison();

    for (let i = 0; i < 400; i++) {
      const paths = Array.from({ length: 1 + random.int(600) }, (_, n) => `dir-${n}/file-${random.int(400)}.ts`);
      // half of the rules match one path, the others a file name that can be anywhere or nowhere
      const pattern = () => (random.int(2) ? random.pick(paths) : `file-${random.int(400)}.ts`);
      const owners = () =>
        Array.from({ length: 1 + random.int(2) }, () => random.pick(["@ann", "@bob", "@cy", "@dee"]));
      const rules = Array.from({ length: 1 + random.int(5) }, () => [pattern(), ...owners()].join(" ")).join("\n");
      compare("title", paths.join("\n"), rules);
    }

    expect(differences.slice(0, 3)).toEqual([]);
    expect(Math.min(...answers)).toBeGreaterThan(5);
  });
});

// --- cost on long input ---

/** About `length` characters of text: one long path. */
function punctuationRun(length: number): string {
  return `see a/${".".repeat(length)}x`;
}

/** About `length` characters of text: many short paths. */
function distinctPaths(length: number): string {
  let text = "";
  for (let i = 0; text.length < length; i++) text += `${i.toString(36)}/ `;
  return text;
}

/** CODEOWNERS rules that match none of the texts above. */
function otherRules(count: number): string {
  return Array.from({ length: count }, (_, i) => `/packages/pkg-${i}/ @other`).join("\n");
}

/** Time taken by `b` over time taken by `a`, fastest of a few alternating runs: other load only ever adds time. */
function timeRatio(a: () => unknown, b: () => unknown): number {
  const fastest = [Infinity, Infinity];
  for (let round = 0; round < 5; round++) {
    for (const [i, run] of [a, b].entries()) {
      const start = performance.now();
      run();
      fastest[i] = Math.min(fastest[i], performance.now() - start);
    }
  }
  return fastest[1] / fastest[0];
}

// These compare two runs on the same machine, never one run with a clock, and a
// noisy attempt gets another try. Four times the input takes about 4x as long
// when the work is linear and about 16x when it is quadratic.
describe("suggestOwners cost", { retry: 4 }, () => {
  it("grows linearly with the length of a path", () => {
    const route = (length: number) => {
      const body = punctuationRun(length);
      return () => suggestOwners("title", body, "a/ @ann");
    };

    expect(route(16_000)()).toHaveLength(1);
    expect(timeRatio(route(4_000), route(16_000))).toBeLessThan(8);
  });

  it.each([
    { settled: "three owners are known", first: "src/ @ann @bob @cy" },
    { settled: "every owner in the file is known", first: "src/ @other" },
  ])("does not test all paths against all rules once $settled", ({ first }) => {
    const route = (scale: number) => {
      const body = `see src/app.ts, ${distinctPaths(8_000 * scale)}`;
      const rules = `${first}\n${otherRules(250 * scale)}`;
      return () => suggestOwners("title", body, rules);
    };

    expect(route(4)().map((s) => s.reason)).toContain("owns src/ in CODEOWNERS");
    expect(timeRatio(route(1), route(4))).toBeLessThan(8);
  });

  it("does not test all paths against all rules when none of them match", () => {
    const body = distinctPaths(4_000);
    const rules = otherRules(200);
    const current = () => suggestOwners("title", body, rules);
    const original = () => originalSuggestOwners("title", body, rules);

    expect(current()).toEqual([]);
    expect(timeRatio(current, original)).toBeGreaterThan(5);
  });
});
