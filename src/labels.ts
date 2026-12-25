import type { PrismConfig } from "./config.js";
import { ProviderError } from "./errors.js";
import type { GitHubClient } from "./github.js";

const LABEL_COLORS: Record<string, { color: string; description: string }> = {
  duplicate: { color: "d93f0b", description: "Duplicate or near-duplicate of another PR" },
  aligned: { color: "0e8a16", description: "Aligned with project vision" },
  drifting: { color: "fbca04", description: "Partially aligned — may need refocusing" },
  off_vision: { color: "e11d48", description: "Does not align with project vision" },
  top_pick: { color: "5319e7", description: "Best PR in its duplicate cluster" },
};

export async function ensureLabelsExist(github: GitHubClient, config: PrismConfig): Promise<void> {
  for (const [key, labelName] of Object.entries(config.labels)) {
    const meta = LABEL_COLORS[key];
    if (!meta) continue;
    await github.ensureLabel(labelName, meta.color, meta.description);
  }
}

export interface LabelAction {
  number: number;
  action: "add" | "remove";
  label: string;
  reason: string;
}

/** A dry run asks GitHub nothing, so it can only report how many labels are intended. */
export function labelSummary(intended: number, sent: number, dryRun?: boolean, repo?: string): string {
  const where = repo ? ` on ${repo}` : "";
  if (dryRun) return `Would apply ${intended} labels${where}`;
  return `Applied ${sent} labels${where}, ${intended - sent} already there`;
}

/** One key per item and label. GitHub ignores case in label names. */
function pairKey(number: number, label: string): string {
  return `${number} ${label.toLowerCase()}`;
}

/** The pairs among `adds` that GitHub is known to have. Anything a failed listing did not return is left out. */
async function fetchPresentPairs(github: GitHubClient, adds: LabelAction[]): Promise<Set<string>> {
  const wanted = new Map<string, Set<number>>();
  for (const { label, number } of adds) wanted.set(label, (wanted.get(label) ?? new Set<number>()).add(number));

  const present = new Set<string>();
  for (const [label, numbers] of wanted) {
    try {
      for await (const number of github.fetchItemsWithLabel(label, numbers)) present.add(pairKey(number, label));
    } catch (err) {
      console.warn(`Could not list the items with "${label}" (${(err as Error).message}). Sending what was not seen.`);
      // A refused token fails the same way for every label.
      if (err instanceof ProviderError) break;
    }
  }
  return present;
}

/**
 * Sends the label changes GitHub does not have yet and returns the actions that were sent.
 * All labels added to one item go in one request.
 */
export async function applyLabelActions(
  github: GitHubClient,
  actions: LabelAction[],
  dryRun = false,
): Promise<LabelAction[]> {
  if (dryRun) return actions;

  const adds = actions.filter((a) => a.action === "add");
  const present = await fetchPresentPairs(github, adds);

  // `present` follows the plan as it is built: a repeated add is sent once, an add after a removal is sent again.
  const requests: LabelAction[][] = [];
  const openAdds = new Map<number, LabelAction[]>();
  for (const action of actions) {
    const key = pairKey(action.number, action.label);
    if (action.action === "remove") {
      present.delete(key);
      openAdds.delete(action.number);
      requests.push([action]);
      continue;
    }
    if (present.has(key)) continue;
    present.add(key);
    const open = openAdds.get(action.number);
    if (open) {
      open.push(action);
    } else {
      const request = [action];
      openAdds.set(action.number, request);
      requests.push(request);
    }
  }

  for (const request of requests) {
    const { action, number, label } = request[0];
    if (action === "add") {
      const labels = request.map((a) => a.label);
      await github.applyLabel(number, labels);
    } else {
      await github.removeLabel(number, label);
    }
    // Rate limit: 200ms between label writes
    await new Promise((r) => setTimeout(r, 200));
  }

  return requests.flat();
}
