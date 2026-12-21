import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getRepos, loadConfig, parseRepo } from "../../config.js";

export const MISSING_REPO_MESSAGE = "No repository specified. Pass --repo owner/name or set repo in prism.config.yaml.";

/**
 * Resolves the single repository a command operates on, for commands that do
 * not build a full pipeline context. Precedence matches createPipelineContext:
 * an explicit --repo, then config.repo, then the first entry of config.repos.
 * Throws MISSING_REPO_MESSAGE when no repository can be determined; an
 * existing but invalid config surfaces loadConfig's own error.
 */
export function resolveRepoOrThrow(repoOverride?: string, configPath?: string): string {
  const source = repoOverride || configuredRepo(configPath);
  const { owner, repo } = parseRepo(source);
  return `${owner}/${repo}`;
}

function configuredRepo(configPath?: string): string {
  const path = configPath || resolve(process.cwd(), "prism.config.yaml");
  if (!existsSync(path)) {
    throw new Error(MISSING_REPO_MESSAGE);
  }
  const config = loadConfig(path);
  const repo = config.repo || getRepos(config)[0];
  if (!repo) {
    throw new Error(MISSING_REPO_MESSAGE);
  }
  return repo;
}
