export interface OwnerSuggestion {
  login: string;
  reason: string;
}

export interface CodeownerRule {
  pattern: string;
  owners: string[];
}

/**
 * Parse a CODEOWNERS file into an array of pattern -> owners rules.
 * Handles comments, empty lines, and multiple owners per pattern.
 */
export function parseCodeowners(content: string): CodeownerRule[] {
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

const TRAILING_PUNCTUATION = `.,;:)}]'"`;

/**
 * Strip trailing punctuation from a path. Walks back from the end, which keeps
 * the cost linear on long input.
 */
function stripTrailingPunctuation(path: string): string {
  let end = path.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(path[end - 1])) end--;
  return path.slice(0, end);
}

/**
 * Extract file paths and component names from issue text.
 * Looks for:
 *  - paths like src/foo/bar.ts, lib/thing, etc.
 *  - filenames like module.ts, config.json
 *  - backtick-quoted identifiers that look like paths or filenames
 */
function extractPaths(text: string): string[] {
  const paths = new Set<string>();

  // match explicit file paths (word chars, slashes, dots, hyphens)
  // must contain a slash or a dot+extension to qualify
  const pathRegex = /(?:^|\s|`|\/|[(["'])([a-zA-Z0-9_\-./]+\/[a-zA-Z0-9_\-./]*)/g;
  let match: RegExpExecArray | null;
  while ((match = pathRegex.exec(text)) !== null) {
    const p = match[1];
    if (p && p.length > 2) {
      paths.add(stripTrailingPunctuation(p));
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

/**
 * The text that a path followed by a newline contains exactly when a
 * CODEOWNERS pattern matches it.
 * Supports:
 *  - wildcard extension (*.ts matches foo.ts)
 *  - directory or prefix, anywhere in the path (src/auth and src/auth/ both
 *    match src/auth/login.ts, src/auth.ts and app/src/auth/login.ts)
 */
function searchText(pattern: string): string {
  // normalize: strip leading slash
  const normPattern = pattern.replace(/^\//, "");

  // wildcard extension: *.ts
  if (normPattern.startsWith("*.")) return `${normPattern.slice(1)}\n`;

  return normPattern.replace(/\/$/, "");
}

/**
 * Find the rules that match any of the paths, ordered by the first path each
 * one matches, then as listed. A rule adds nothing at later paths, because its
 * owners are already known by then.
 */
function matchingRules(paths: string[], rules: CodeownerRule[]): CodeownerRule[] {
  // Search all paths at once for each rule, which is much cheaper on long input
  // than testing every path against every rule. Paths and patterns cannot
  // contain a newline, so a match never spans two paths.
  const lines = `\n${paths.map((path) => path.replace(/^\//, "")).join("\n")}\n`;
  const matches: { rule: CodeownerRule; line: number }[] = [];

  for (const rule of rules) {
    const at = lines.indexOf(searchText(rule.pattern));
    if (at !== -1) matches.push({ rule, line: lines.lastIndexOf("\n", at) });
  }

  // the sort is stable, so rules that first match the same path stay as listed
  return matches.sort((a, b) => a.line - b.line).map(({ rule }) => rule);
}

/**
 * Suggest owners for an issue based on CODEOWNERS rules and file paths
 * mentioned in the issue title and body.
 *
 * Returns up to 3 owner suggestions.
 */
export function suggestOwners(
  issueTitle: string,
  issueBody: string,
  codeownersContent: string | null,
): OwnerSuggestion[] {
  if (!codeownersContent) return [];

  const rules = parseCodeowners(codeownersContent);
  if (rules.length === 0) return [];

  const text = `${issueTitle}\n${issueBody}`;
  const paths = extractPaths(text);
  if (paths.length === 0) return [];

  // track suggestions keyed by login to dedupe
  const suggestions = new Map<string, OwnerSuggestion>();

  // Entries are only ever appended, never changed or removed, so the answer is
  // final once it holds 3 owners, or every owner the file names if that is fewer.
  const wanted = Math.min(3, new Set(rules.flatMap((rule) => rule.owners)).size);

  // The first batch holds every path of an ordinary issue. Doubling it lets a
  // very long one stop early too, for a few more searches per rule at most.
  for (let start = 0, size = 64; start < paths.length; start += size, size *= 2) {
    for (const rule of matchingRules(paths.slice(start, start + size), rules)) {
      for (const owner of rule.owners) {
        if (!suggestions.has(owner)) {
          suggestions.set(owner, {
            login: owner,
            reason: `owns ${rule.pattern} in CODEOWNERS`,
          });
          if (suggestions.size === wanted) return [...suggestions.values()];
        }
      }
    }
  }

  return [...suggestions.values()];
}
