import { existsSync } from "node:fs";
import chalk from "chalk";
import type { Command } from "commander";
import ora from "ora";
import { getRepos, loadConfig, loadEnvConfig, parseRepo } from "../../config.js";
import { assertReadOnlyGitHubClient, reviewIssueDeep, reviewPRDeep } from "../../deep-reviewer.js";
import { createEmbeddingProvider } from "../../embeddings.js";
import { GitHubClient } from "../../github.js";
import { DEFAULT_FEATHERLESS_TIERS, type ReviewTier, validateModelAvailability } from "../../review/model-registry.js";
import { operationsCLI } from "../../review-operations/cli.js";
import { DurableReviewQueue } from "../../review-queue.js";
import {
  loadMultiAccountProfilesFromEnv,
  MultiProviderReviewScheduler,
  type ReviewAccountProfile,
  resolveAccountCredential,
  verifyAccountsIndependently,
} from "../../review-scheduler.js";
import { reviewPR } from "../../reviewer.js";
import { recordedNativeDimensions, VectorStore } from "../../store.js";
import type { PRItem, ReviewResult } from "../../types.js";
import { displayReview } from "../formatting/review.js";

export function registerReviewCommand(program: Command): void {
  program
    .command("review [number]")
    .description("Deep LLM review of a PR or issue")
    .option("-m, --model <model>", "Override LLM model")
    .option("-r, --repo <owner/repo>", "Repository")
    .option("-n, --top <number>", "Batch review top N ranked items")
    .option("--show <number>", "Show a previously saved review")
    .option("--type <type>", "Item type: pr or issue", "pr")
    .option("--operations", "Select V5 operations (use with --status for offline inspection)")
    .option("--recover", "V5: recover expired local workers without inference")
    .option(
      "--acknowledge-uncertain <attempt-id>",
      "V5 recovery: authorize retry planning for one uncertain charged request",
    )
    .option("--all-open", "V5: reconcile and review every open item")
    .option("--operations-db <path>", "Dedicated V5 operations database (never a V4 queue)")
    .option("--max-new-calls <number>", "V5: maximum outbound attempts, including failures")
    .option("--run-id <id>", "V5: durable budget identity; required with --resume")
    .option("--output-dir <path>", "V5: immutable local JSON/Markdown manifests")
    .option("--dashboard", "V5: read-only terminal dashboard")
    .option("--refresh <seconds>", "Dashboard refresh interval", "5")
    .option("--deep", "Use Stage E grounded deep review schema (PR diff findings / dedicated Issue schema)")
    .option(
      "--verify-accounts",
      "Verify multi-account provider credentials and exit (one 1-token probe per account; --dry-run lists accounts without probing)",
    )
    .option("--queue-db <path>", "Run or inspect durable multi-provider SQLite review queue")
    .option("--json", "Output results as JSON")
    .option("--dry-run", "Show what would be processed without making any LLM API calls (every review path)")
    .option(
      "--max-jobs <number>",
      "--queue-db: hard cap on review calls dispatched in this run, counting failures and retries (the pre-flight auth probe, one per account, is not counted)",
    )
    .option("--tier <tier>", "--queue-db: force review tier: light | intermediate | complex")
    .option("--status", "Show queue status, active leases, recent failures, and per-account utilization")
    .option("--resume", "Resume processing from last state skipping completed checkpoints (--queue-db always resumes)")
    .option("--prs-only", "Only process PR items from the queue")
    .option("--issues-only", "Only process issue items from the queue")
    .option("--open-only", "Only process queue items whose payload has isOpen: true")
    .option("--account-stats", "Show per-account utilization breakdown and exit")
    .option("--verify-models", "Verify configured models exist on provider metadata endpoint before execution")
    .option("--max-tokens <number>", "--queue-db: override output token budget (e.g. 8192, 12288)")
    .option(
      "--quarantine-smoke-test",
      "Quarantine historical invalid smoke test checkpoints (PR #6357, Issue #1940, Issue #6224)",
    )
    .action(async (numberArg: string | undefined, opts, command: Command) => {
      if (
        opts.operations ||
        opts.recover ||
        opts.acknowledgeUncertain ||
        opts.allOpen ||
        opts.dashboard ||
        opts.operationsDb ||
        opts.maxNewCalls !== undefined ||
        opts.runId ||
        opts.outputDir
      ) {
        if (numberArg) throw new Error("V5 operations cannot be combined with a single item number");
        await operationsCLI(opts);
        return;
      }
      if (opts.status && !opts.queueDb) throw new Error("--status requires --queue-db for V4, or --operations for V5");
      // Validate numeric/tier flags once, before any branch, so dry-run and real runs agree.
      const runOpts = parseV4RunOptions(opts);
      const typeFromCli = command.getOptionValueSource("type") === "cli";

      // 1. Preflight account credentials verification
      if (opts.verifyAccounts) {
        rejectUnsupported(
          "--verify-accounts",
          "it only checks account credentials; a --queue-db run performs its own pre-flight check",
          [...(numberArg ? ["<number>"] : []), ...presentFlags(opts, VERIFY_ACCOUNTS_UNSUPPORTED)],
        );
        const profiles = loadMultiAccountProfilesFromEnv(process.env);
        if (opts.dryRun) {
          printAccountsDryRun(profiles, Boolean(opts.json));
          return;
        }
        const report = await verifyAccountsIndependently(profiles);
        if (opts.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(
            chalk.bold(
              `Pre-flight Account Verification (${report.activeAccountCount}/${report.totalAccountCount} active):`,
            ),
          );
          for (const acct of report.accounts) {
            const badge = acct.ok ? chalk.green("PASS") : chalk.red(`FAIL (${acct.status})`);
            console.log(
              `  - ${acct.accountId} [${acct.provider}/${acct.model}] key_sha256=${acct.keyFingerprint}: ${badge} (${acct.latencyMs}ms)${
                acct.errorMessage ? ` — ${acct.errorMessage}` : ""
              }`,
            );
          }
        }
        if (!report.allAuthenticated) {
          process.exitCode = 1;
        }
        return;
      }

      // 2. Queue-based multi-account scheduling & inspection operations
      if (opts.queueDb) {
        rejectUnsupported("--queue-db", "the queue decides which items are reviewed", [
          ...(numberArg ? ["<number>"] : []),
          ...presentFlags(opts, QUEUE_UNSUPPORTED),
          ...(typeFromCli ? ["--type"] : []),
        ]);
        if (opts.dryRun && opts.quarantineSmokeTest) {
          throw new Error("--dry-run cannot be combined with --quarantine-smoke-test, which rewrites queue rows");
        }
        if (opts.dryRun && !existsSync(opts.queueDb)) {
          throw new Error(`--dry-run: queue database not found at ${opts.queueDb} (dry-run never creates it)`);
        }
        // Dry-run opens the queue read-only: no file creation, migrations or row changes.
        const queue = opts.dryRun
          ? DurableReviewQueue.openReadOnly(opts.queueDb)
          : new DurableReviewQueue(opts.queueDb);
        try {
          // 2a. Quarantine historical failed smoke tests
          if (opts.quarantineSmokeTest) {
            const knownSmokeIds = ["facebook/react:pr:6357", "facebook/react:issue:1940", "facebook/react:issue:6224"];
            // Also search for any matching item numbers in the queue
            const allJobs = queue.listJobs();
            const matchingJobIds = allJobs
              .filter(
                (j) =>
                  (j.item_number === 6357 && j.item_type === "pr") ||
                  (j.item_number === 1940 && j.item_type === "issue") ||
                  (j.item_number === 6224 && j.item_type === "issue") ||
                  knownSmokeIds.includes(j.job_id),
              )
              .map((j) => j.job_id);

            const idsToQuarantine = Array.from(new Set([...knownSmokeIds, ...matchingJobIds]));
            const count = queue.quarantineSmokeTestCheckpoints(idsToQuarantine);
            if (opts.json) {
              console.log(JSON.stringify({ quarantinedJobs: count, jobIds: idsToQuarantine }, null, 2));
            } else {
              console.log(
                chalk.yellow(`Quarantined ${count} historical smoke test checkpoints into 'invalid' status.`),
              );
            }
            return;
          }

          // 2b. Status inspection (without inference)
          if (opts.status) {
            const stats = queue.getQueueStats();
            const usage = queue.getUsageSummaryByAccount();
            const recentFailures = queue.listRecentFailures(5);
            const activeLeases = queue.listActiveLeases();

            if (opts.json) {
              console.log(JSON.stringify({ stats, usage, activeLeases, recentFailures }, null, 2));
            } else {
              console.log(chalk.bold("\nDurable Review Queue Status:"));
              console.log(`  Queued:             ${stats.queued}`);
              console.log(`  Claimed:            ${stats.claimed}`);
              console.log(`  Completed:          ${chalk.green(stats.completed)}`);
              console.log(`  Failed:             ${chalk.red(stats.failed)}`);
              console.log(`  Rejected Permanent: ${chalk.red(stats.rejected_permanent)}`);
              console.log(`  Quarantined Invalid:${chalk.yellow(stats.invalid)}`);
              console.log(`  Total:              ${stats.total}`);

              console.log(chalk.bold("\nActive Leases:"), activeLeases.length);
              for (const l of activeLeases) {
                console.log(
                  `  - ${l.account_id} -> ${l.job_id} (expires in ${Math.round((l.expires_at - Date.now()) / 1000)}s)`,
                );
              }

              console.log(chalk.bold("\nAccount Utilization:"));
              for (const [acctId, sum] of Object.entries(usage)) {
                console.log(
                  `  - ${chalk.cyan(acctId)}: ${sum.totalRequests} reqs (${chalk.green(sum.successCount)} ok, ${chalk.red(sum.failureCount)} err) | ${sum.promptTokens} prompt / ${sum.completionTokens} completion tokens | last seen: ${sum.lastSeen || "never"}`,
                );
              }

              if (recentFailures.length > 0) {
                console.log(chalk.bold("\nRecent Failures:"));
                for (const f of recentFailures) {
                  console.log(`  - [${f.status}] ${f.job_id}: ${f.last_error || "unknown error"}`);
                }
              }
            }
            return;
          }

          // 2c. Account stats only
          if (opts.accountStats) {
            const usage = queue.getUsageSummaryByAccount();
            if (opts.json) {
              console.log(JSON.stringify(usage, null, 2));
            } else {
              console.log(chalk.bold("Account Utilization Summary:"));
              for (const [acctId, sum] of Object.entries(usage)) {
                console.log(
                  `  Account: ${chalk.cyan(acctId)}\n    Requests:    ${sum.totalRequests} (${sum.successCount} success, ${sum.failureCount} failed)\n    Tokens:      ${sum.promptTokens} prompt | ${sum.completionTokens} completion\n    Last active: ${sum.lastSeen || "never"}`,
                );
              }
            }
            return;
          }

          // Queue seeding (pipeline/housekeeping) does not record isOpen, so --open-only
          // can legitimately match nothing. Say so rather than exit quietly having done nothing.
          if (opts.openOnly) {
            const itemType = opts.prsOnly ? "pr" : opts.issuesOnly ? "issue" : undefined;
            const matching = queue.countClaimableJobs({ itemType, openOnly: true });
            const candidates = queue.countClaimableJobs({ itemType });
            if (matching === 0 && candidates > 0) {
              console.error(
                chalk.yellow(
                  `⚠ --open-only matches 0 of ${candidates} queued job(s): none of their payloads record isOpen: true. Nothing will be reviewed.`,
                ),
              );
            }
          }

          // 2d. Dry run inspection
          if (opts.dryRun) {
            const filterType = opts.prsOnly ? "pr" : opts.issuesOnly ? "issue" : undefined;
            const queuedJobs = queue.listJobsByFilter({
              itemType: filterType,
              status: ["queued"],
              isOpen: opts.openOnly ? true : undefined,
            });

            const tierName: ReviewTier = runOpts.tier ?? "complex";
            const tierConfig = DEFAULT_FEATHERLESS_TIERS[tierName];

            const maxTokens = runOpts.maxTokens ?? tierConfig.maxOutputTokens;
            const maxJobsCap = runOpts.maxJobs ?? queuedJobs.length;
            const willProcessCount = Math.min(maxJobsCap, queuedJobs.length);

            if (opts.json) {
              console.log(
                JSON.stringify(
                  {
                    dryRun: true,
                    totalQueued: queuedJobs.length,
                    plannedProcessingCount: willProcessCount,
                    tier: tierName,
                    model: opts.model || tierConfig.modelId,
                    maxOutputTokens: maxTokens,
                    jobs: queuedJobs.slice(0, willProcessCount).map((j) => ({
                      jobId: j.job_id,
                      itemType: j.item_type,
                      itemNumber: j.item_number,
                      title: j.title,
                      priorityBand: j.priority_band,
                      priorityScore: j.priority_score,
                    })),
                  },
                  null,
                  2,
                ),
              );
            } else {
              console.log(chalk.bold("\n--- Review Queue Dry-Run ---"));
              console.log(`  Matching queued jobs:   ${queuedJobs.length}`);
              console.log(`  Planned to process:     ${willProcessCount} (max-jobs cap: ${opts.maxJobs || "none"})`);
              console.log(`  Configured tier:        ${chalk.cyan(tierName)} [${tierConfig.modelId}]`);
              console.log(`  Output token budget:    ${maxTokens} tokens / job`);
              console.log(
                "  Zero LLM calls made. Queue database opened read-only; no jobs, leases or checkpoints changed.\n",
              );
              for (const j of queuedJobs.slice(0, 10)) {
                console.log(`  - [${j.priority_band}] ${j.job_id}: ${j.title.slice(0, 60)}`);
              }
              if (willProcessCount > 10) {
                console.log(`  ... and ${willProcessCount - 10} more jobs`);
              }
            }
            return;
          }

          // 2e. Execute scheduler across configured accounts
          let profiles = loadMultiAccountProfilesFromEnv(process.env);
          if (profiles.length === 0) {
            console.error(chalk.red("No provider account profiles configured in environment."));
            process.exitCode = 1;
            return;
          }

          // Override tier/model/token budget if specified via flags
          if (runOpts.tier) {
            const requestedTier = runOpts.tier;
            const tierConfig = DEFAULT_FEATHERLESS_TIERS[requestedTier];
            profiles = profiles.map((p) => ({
              ...p,
              tier: requestedTier,
              model: opts.model || tierConfig.modelId,
              outputTokens: runOpts.maxTokens ?? tierConfig.maxOutputTokens,
            }));
          } else if (opts.model || runOpts.maxTokens !== undefined) {
            profiles = profiles.map((p) => ({
              ...p,
              model: opts.model || p.model,
              outputTokens: runOpts.maxTokens ?? p.outputTokens,
            }));
          }

          // Verify model availability if requested
          if (opts.verifyModels) {
            for (const profile of profiles) {
              const cred = resolveAccountCredential(profile);
              if (cred?.apiKey) {
                const availability = await validateModelAvailability(profile.model, cred.apiKey, profile.baseUrl);
                if (!availability.available) {
                  console.error(
                    chalk.red(
                      `Launch Gate Blocker: Model '${profile.model}' on account '${profile.accountId}' is not available: ${availability.error}`,
                    ),
                  );
                  process.exitCode = 1;
                  return;
                }
              }
            }
          }

          // Verify preflight authentication
          const preflight = await verifyAccountsIndependently(profiles);
          if (!preflight.allAuthenticated) {
            console.error(
              chalk.yellow(
                `Launch Gate 3 Blocker: Only ${preflight.activeAccountCount}/${preflight.totalAccountCount} configured accounts authenticated. Leaving durable queue resumable without launching unattended batch.`,
              ),
            );
            if (opts.json) {
              console.log(
                JSON.stringify(
                  {
                    launchGateBlocked: true,
                    preflight,
                    stats: queue.getQueueStats(),
                    usage: queue.getUsageSummaryByAccount(),
                  },
                  null,
                  2,
                ),
              );
            }
            process.exitCode = 2;
            return;
          }

          // Bounded smoke test safety banner
          const maxJobs = runOpts.maxJobs;
          if (maxJobs !== undefined) {
            // stderr, so --json stdout stays parseable
            console.error(
              chalk.yellow(
                `⚠ Bounded run: at most ${maxJobs} review call(s), failures and retries included. This is a SMOKE TEST mode.`,
              ),
            );
          } else if (process.stdout.isTTY) {
            console.warn(chalk.yellow("⚠ No --max-jobs limit set. Processing queued items."));
          }

          const filterItemType = opts.prsOnly ? "pr" : opts.issuesOnly ? "issue" : undefined;

          const scheduler = new MultiProviderReviewScheduler(queue, profiles, {
            maxJobs,
            filterItemType,
            filterOpenOnly: opts.openOnly ? true : undefined,
          });

          const runResult = await scheduler.run();
          if (opts.json) {
            console.log(
              JSON.stringify(
                { runResult, stats: queue.getQueueStats(), usage: queue.getUsageSummaryByAccount() },
                null,
                2,
              ),
            );
          } else {
            console.log(chalk.green("Multi-provider review queue run completed:"), runResult);
          }
        } finally {
          queue.close();
        }
        return;
      }

      // 3. Fallback to single item or top-N review using VectorStore
      rejectUnsupported(
        "this review path",
        "they are only implemented for --queue-db runs",
        presentFlags(opts, V4_QUEUE_ONLY),
      );
      if (opts.top && opts.show) throw new Error("--top and --show cannot be combined");
      if (numberArg && (opts.top || opts.show)) {
        throw new Error(`A PR/issue number cannot be combined with ${opts.top ? "--top" : "--show"}`);
      }
      if (opts.deep && (opts.top || opts.show)) {
        throw new Error("--deep only applies to a single PR/issue review, not --top or --show");
      }

      const config = loadConfig();
      const env = loadEnvConfig();
      const repoStr = opts.repo || config.repo || getRepos(config)[0];
      const { owner, repo } = parseRepo(repoStr);
      const repoFull = `${owner}/${repo}`;

      // Dry run stops before the GitHub client, embedder or store exist: nothing
      // below this point is reached, so no provider call can be made.
      if (opts.dryRun) {
        if (!opts.top && !opts.show && !numberArg) {
          console.error(chalk.red("Provide a PR/issue number, --top N for batch, or --show N for history"));
          process.exit(1);
        }
        const itemType = opts.type === "issue" ? "issue" : "pr";
        const plan = opts.show
          ? { dryRun: true, action: "show", repo: repoFull, number: parseInt(opts.show, 10), llmCalls: 0 }
          : {
              dryRun: true,
              action: opts.top ? "review-top" : "review",
              repo: repoFull,
              ...(opts.top ? { top: parseInt(opts.top, 10) || 5 } : { number: parseInt(numberArg as string, 10) }),
              itemType,
              deep: Boolean(opts.deep),
              provider: env.LLM_PROVIDER,
              model: opts.model || env.LLM_MODEL,
              llmCalls: 0,
            };
        if (opts.json) {
          console.log(JSON.stringify(plan, null, 2));
        } else {
          console.log(chalk.bold("\n--- Review Dry-Run ---"));
          if (opts.show) {
            console.log(`  Would show the saved review for #${opts.show} in ${repoFull}.`);
          } else if (opts.top) {
            console.log(
              `  Would review the ${parseInt(opts.top, 10) || 5} most recently updated ${itemType}s in ${repoFull} with ${env.LLM_PROVIDER}/${opts.model || env.LLM_MODEL}.`,
            );
          } else {
            console.log(
              `  Would ${opts.deep ? "deep-" : ""}review ${itemType} #${numberArg} in ${repoFull} with ${env.LLM_PROVIDER}/${opts.model || env.LLM_MODEL}.`,
            );
          }
          console.log("  Zero LLM calls made. GitHub and the local store were not contacted.\n");
        }
        return;
      }

      const github = assertReadOnlyGitHubClient(new GitHubClient(env.GITHUB_TOKEN, owner, repo));
      const embedder = await createEmbeddingProvider({
        provider: env.EMBEDDING_PROVIDER,
        apiKey: env.EMBEDDING_API_KEY,
        model: env.EMBEDDING_MODEL,
        baseUrl: env.EMBEDDING_BASE_URL,
        dimensions: env.EMBEDDING_DIMENSIONS,
        // Reviews never embed. The provider is only here for its vector size.
        recordedNativeDimensions: () => recordedNativeDimensions(env.EMBEDDING_PROVIDER, env.EMBEDDING_MODEL),
      });
      const store = new VectorStore(undefined, embedder.dimensions, env.EMBEDDING_MODEL);

      try {
        // --show: display a saved review
        if (opts.show) {
          const num = parseInt(opts.show, 10);
          const saved = store.getReview(repoFull, num);
          if (!saved) {
            console.log(chalk.red(`No saved review for #${num}. Run \`prism review ${num}\` first.`));
            return;
          }
          if (opts.json) {
            console.log(JSON.stringify(saved));
          } else {
            displayReview(num, `(${saved.type})`, saved, { provider: saved.provider, model: saved.model });
          }
          return;
        }

        // --top N: batch review
        if (opts.top) {
          const topN = parseInt(opts.top, 10) || 5;
          const items = store.getAllItems(repoFull) as unknown as PRItem[];
          const filtered =
            opts.type === "issue" ? items.filter((i) => i.type === "issue") : items.filter((i) => i.type === "pr");
          const sorted = filtered
            .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
            .slice(0, topN);

          console.log(chalk.bold(`Reviewing top ${sorted.length} ${opts.type}s...\n`));
          for (const item of sorted) {
            const reviewSpinner = ora(`Reviewing #${item.number}...`).start();
            try {
              let result: ReviewResult;
              if (item.type === "pr") {
                const diff = await github.fetchDiff(item.number, store);
                result = await reviewPR(item.title, item.body, diff, {
                  provider: env.LLM_PROVIDER,
                  apiKey: env.LLM_API_KEY,
                  model: opts.model || env.LLM_MODEL,
                  baseUrl: env.LLM_BASE_URL,
                });
              } else {
                result = await reviewPR(item.title, item.body, "(no diff - this is an issue, not a PR)", {
                  provider: env.LLM_PROVIDER,
                  apiKey: env.LLM_API_KEY,
                  model: opts.model || env.LLM_MODEL,
                  baseUrl: env.LLM_BASE_URL,
                });
              }
              store.saveReview(repoFull, item.number, item.type, env.LLM_PROVIDER, opts.model || env.LLM_MODEL, result);
              reviewSpinner.succeed(`#${item.number} reviewed`);

              if (opts.json) {
                console.log(JSON.stringify({ number: item.number, type: item.type, ...result }));
              } else {
                displayReview(item.number, item.title, result, {
                  author: item.author,
                  additions: item.additions,
                  deletions: item.deletions,
                });
              }
            } catch (e: any) {
              reviewSpinner.fail(`#${item.number} failed: ${e.message?.slice(0, 80)}`);
            }
          }
          return;
        }

        // Single review
        if (!numberArg) {
          console.error(chalk.red("Provide a PR/issue number, --top N for batch, or --show N for history"));
          process.exit(1);
        }

        const num = parseInt(numberArg, 10);
        const isIssue = opts.type === "issue";

        if (isIssue) {
          // Issue review
          const spinner = ora(`Fetching issue #${num}...`).start();
          const items = store.getAllItems(repoFull) as unknown as PRItem[];
          const issue = items.find((i) => i.number === num && i.type === "issue");
          if (!issue) {
            spinner.fail(`Issue #${num} not found in database. Run \`prism scan\` first.`);
            return;
          }
          spinner.succeed(`Loaded issue #${num}`);

          const reviewSpinner = ora(`Reviewing with ${opts.model || env.LLM_MODEL}...`).start();
          if (opts.deep) {
            const deepResult = await reviewIssueDeep(issue, {
              llmConfig: {
                provider: env.LLM_PROVIDER,
                apiKey: env.LLM_API_KEY,
                model: opts.model || env.LLM_MODEL,
                baseUrl: env.LLM_BASE_URL,
              },
              gitHubClient: github,
            });
            reviewSpinner.succeed("Deep issue review complete");
            if (opts.json) {
              console.log(JSON.stringify(deepResult, null, 2));
            } else {
              console.log(chalk.bold(`\nIssue #${num} Deep Review (${deepResult.issueAction}):`));
              console.log(`  Summary: ${deepResult.summary}`);
              console.log(`  Validity: ${deepResult.validityAssessment}`);
              console.log(`  Root Cause / Design: ${deepResult.rootCauseOrDesignAnalysis}`);
              console.log(`  Confidence: ${deepResult.confidence}`);
            }
            return;
          }
          const result = await reviewPR(issue.title, issue.body, "(no diff - this is an issue, not a PR)", {
            provider: env.LLM_PROVIDER,
            apiKey: env.LLM_API_KEY,
            model: opts.model || env.LLM_MODEL,
            baseUrl: env.LLM_BASE_URL,
          });
          store.saveReview(repoFull, num, "issue", env.LLM_PROVIDER, opts.model || env.LLM_MODEL, result);
          reviewSpinner.succeed("Review complete");

          if (opts.json) {
            console.log(JSON.stringify({ number: num, type: "issue", ...result }));
          } else {
            displayReview(num, issue.title, result, { author: issue.author });
          }
        } else {
          // PR review
          const spinner = ora(`Fetching PR #${num}...`).start();
          let pr: PRItem;
          try {
            pr = await github.getPR(num);
          } catch {
            spinner.fail(`PR #${num} not found`);
            return;
          }

          spinner.text = `Fetching diff for #${num}...`;
          const diff = await github.fetchDiff(num, store);
          spinner.succeed(`Loaded PR #${num}`);

          const reviewSpinner = ora(`Reviewing with ${opts.model || env.LLM_MODEL}...`).start();
          if (opts.deep) {
            const deepResult = await reviewPRDeep(
              { ...pr, diffText: diff },
              {
                llmConfig: {
                  provider: env.LLM_PROVIDER,
                  apiKey: env.LLM_API_KEY,
                  model: opts.model || env.LLM_MODEL,
                  baseUrl: env.LLM_BASE_URL,
                },
                gitHubClient: github,
              },
            );
            reviewSpinner.succeed("Deep PR review complete");
            if (opts.json) {
              console.log(JSON.stringify(deepResult, null, 2));
            } else {
              console.log(chalk.bold(`\nPR #${num} Deep Review (${deepResult.recommendation}):`));
              console.log(`  Summary: ${deepResult.summary}`);
              console.log(`  Findings: ${deepResult.findings.length}`);
              console.log(`  Confidence: ${deepResult.confidence}`);
            }
            return;
          }
          const result = await reviewPR(pr.title, pr.body, diff, {
            provider: env.LLM_PROVIDER,
            apiKey: env.LLM_API_KEY,
            model: opts.model || env.LLM_MODEL,
            baseUrl: env.LLM_BASE_URL,
          });
          store.saveReview(repoFull, num, "pr", env.LLM_PROVIDER, opts.model || env.LLM_MODEL, result);
          reviewSpinner.succeed("Review complete");

          if (opts.json) {
            console.log(JSON.stringify({ number: num, type: "pr", ...result }));
          } else {
            displayReview(num, pr.title, result, {
              author: pr.author,
              additions: pr.additions,
              deletions: pr.deletions,
            });
          }
        }
      } finally {
        store.close();
      }
    });
}

type ReviewOpts = Record<string, unknown>;

/** Flags only the --queue-db path implements. */
const V4_QUEUE_ONLY: Array<[string, string]> = [
  ["maxJobs", "--max-jobs"],
  ["tier", "--tier"],
  ["maxTokens", "--max-tokens"],
  ["prsOnly", "--prs-only"],
  ["issuesOnly", "--issues-only"],
  ["openOnly", "--open-only"],
  ["accountStats", "--account-stats"],
  ["verifyModels", "--verify-models"],
  ["quarantineSmokeTest", "--quarantine-smoke-test"],
  ["resume", "--resume"],
];

/** Flags of the single-item / --top / --show path that the queue path would ignore. */
const QUEUE_UNSUPPORTED: Array<[string, string]> = [
  ["top", "--top"],
  ["show", "--show"],
  ["deep", "--deep"],
  ["repo", "--repo"],
];

const VERIFY_ACCOUNTS_UNSUPPORTED: Array<[string, string]> = [
  ["queueDb", "--queue-db"],
  ["model", "--model"],
  ...QUEUE_UNSUPPORTED,
  ...V4_QUEUE_ONLY,
];

function presentFlags(opts: ReviewOpts, flags: Array<[string, string]>): string[] {
  return flags.filter(([key]) => opts[key] !== undefined && opts[key] !== false).map(([, flag]) => flag);
}

function rejectUnsupported(path: string, why: string, flags: string[]): void {
  if (flags.length === 0) return;
  if (path === "this review path") {
    throw new Error(`${flags.join(", ")} require --queue-db: ${why}. Nothing was run.`);
  }
  throw new Error(`${path} cannot be combined with ${flags.join(", ")}: ${why}. Nothing was run.`);
}

function parsePositiveIntFlag(flag: string, raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  const value = Number(text);
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(value)) {
    throw new Error(`${flag} must be a positive integer (got ${JSON.stringify(String(raw))})`);
  }
  return value;
}

function parseV4RunOptions(opts: ReviewOpts): { maxJobs?: number; maxTokens?: number; tier?: ReviewTier } {
  const maxJobs = parsePositiveIntFlag("--max-jobs", opts.maxJobs);
  const maxTokens = parsePositiveIntFlag("--max-tokens", opts.maxTokens);
  let tier: ReviewTier | undefined;
  if (opts.tier !== undefined) {
    if (!Object.hasOwn(DEFAULT_FEATHERLESS_TIERS, String(opts.tier))) {
      throw new Error(
        `--tier must be one of ${Object.keys(DEFAULT_FEATHERLESS_TIERS).join(", ")} (got ${JSON.stringify(String(opts.tier))})`,
      );
    }
    tier = opts.tier as ReviewTier;
  }
  return { maxJobs, maxTokens, tier };
}

/** --verify-accounts --dry-run: list what would be probed, without sending a probe. */
function printAccountsDryRun(profiles: ReviewAccountProfile[], json: boolean): void {
  const accounts = profiles.map((p) => {
    const cred = resolveAccountCredential(p);
    return {
      accountId: p.accountId,
      provider: p.provider,
      model: p.model,
      enabled: p.enabled !== false,
      credentialPresent: Boolean(cred),
      keyFingerprint: cred?.keyFingerprint ?? "unknown",
    };
  });
  if (json) {
    console.log(JSON.stringify({ dryRun: true, probesSent: 0, accounts }, null, 2));
    return;
  }
  console.log(chalk.bold(`Account verification dry-run (${accounts.length} configured, no probes sent):`));
  for (const a of accounts) {
    const state = !a.enabled ? "disabled" : a.credentialPresent ? "would probe" : "missing credential";
    console.log(`  - ${a.accountId} [${a.provider}/${a.model}] key_sha256=${a.keyFingerprint}: ${state}`);
  }
}
