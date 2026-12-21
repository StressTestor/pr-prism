/**
 * Single source of truth for whether the paid Jev decision layer may run.
 *
 * Jev is disabled by default. It is enabled only by `decisions.enabled: true`
 * in prism.config.yaml or `DECISION_ENABLED=true` in the environment. Commands
 * that would call Jev while it is disabled must fail with JEV_DISABLED_MESSAGE
 * instead of silently doing nothing.
 */

export const JEV_DISABLED_MESSAGE =
  "Jev decisions are disabled. Set decisions.enabled: true in prism.config.yaml or DECISION_ENABLED=true in your environment to run paid Jev evaluation (use --dry-run to preview cost, or --mock for an offline run).";

export interface JevActivationSources {
  config?: { decisions?: { enabled?: boolean } };
  env?: { DECISION_ENABLED?: boolean };
}

export function isJevEnabled(sources: JevActivationSources): boolean {
  return sources.config?.decisions?.enabled === true || sources.env?.DECISION_ENABLED === true;
}

export function assertJevEnabled(sources: JevActivationSources): void {
  if (!isJevEnabled(sources)) {
    throw new Error(JEV_DISABLED_MESSAGE);
  }
}
