# architecture

## overview

pr-prism is a triage tool for repos drowning in PRs. CLI scans GitHub, embeds items locally, clusters duplicates, ranks by quality signals, checks vision alignment, and runs LLM reviews. optional webhook server for automated triage on new PRs.

## stack

| layer | technology | version |
|-------|-----------|---------|
| language | TypeScript | 5.x |
| runtime | Node.js | 22+ |
| CLI framework | Commander.js | 13.x |
| database | better-sqlite3 + sqlite-vec | 12.x / 0.1.x |
| embeddings | ollama, jina, openai, voyage, kimi | multi-provider |
| LLM | openai, anthropic, kimi, opencode, ollama | multi-provider |
| HTTP server | Hono | 4.x |
| GitHub auth | @octokit/rest + @octokit/auth-app | - |
| scheduler | node-cron | 4.x |
| test | vitest | 3.x |
| lint | biome | 1.x |
| config | zod + yaml | - |

## directory structure

```
src/                    # CLI tool (published to npm as prism-triage)
  cli.ts                # bin entry: builds the program via cli/program.ts, runs only when executed directly (isDirectRun, realpath-compared)
  cli/
    program.ts          # createProgram(): top-level Commander instance
    register-commands.ts # wires every command module below onto the program
    commands/           # one module per command: scan, dupes, rank, vision, triage, report, review, doctor, init,
                        # stats, reset, re-embed, benchmark, compare, housekeeping, decide (jev), pipeline, maintainer
    formatting/         # terminal + markdown renderers for reviews, reports, maintainer worklists
    shared/             # data-dir/db path resolution (PRISM_DATA_DIR, PRISM_DB_PATH, ...), prompts, flag validation
  init.ts               # `prism init` logic: git-remote repo detect/inject + post-init verify (testable, extracted from cli)
  doctor.ts             # GitHub and embedding probes for `doctor` and `init`, outside the scan's retry loop: GitHub gets one quick retry and 10 s, hosted embedding APIs 20 s, ollama and custom endpoints 180 s (first request may load the model)
  pipeline.ts           # orchestrates scan -> embed -> cluster -> score -> vision -> review
  github.ts             # compatibility facade re-exporting the github/ modules (keeps the pre-v5 import path)
  github/
    client.ts           # GitHubClient: holds the write gate (dry-run default), delegates to graphql/ and rest/
    retry.ts            # backoff + retry, empty responses included; waits out rate-limit refusals (429, 403 for the secondary limit or an empty budget, GraphQL RATE_LIMITED or RATE_LIMIT); 401 fails immediately, never retried
    rate-limit.ts       # rate-limit tracking
    graphql/            # paginated PR/issue queries (adaptive page size on GraphQL errors); changes.ts reads what can have changed since the last scan,
                        # in-flight.ts keeps that at 4 requests in flight, 1 after a rate-limit refusal.
                        # author.ts counts merged PRs for 25 authors per request, 2 requests at once
    rest/               # REST fallbacks: PRs, issues, diffs, file content, labels
    normalization/      # one shape for REST and GraphQL: PR state, closedAt, CI rollup, bot authors, closing refs, test files
  maintainer/           # maintainer workbench: worklists, findings, deterministic draft comments, reports
    actions.ts          # action plans + the 9-checkpoint confirmation; any unverified checkpoint keeps the action dry-run
    pipeline.ts         # executes prepared actions through a transport; dry-run never touches a live transport
    github-transport.ts # live transport (comment, PR review, close, label), wraps the write gate
    mock-transport.ts   # in-memory transport for tests and previews
    audit.ts            # append-only audit records for every attempted action
    adapters/           # read-only adapters from store, clusters, reviews and jev decisions into worklist items
  housekeeping/         # relationship discovery, closure verification, priority calibration, triage plan
  decisions/            # optional jev typed-decision layer (see key patterns); off by default, advisory only
  prioritization.ts     # deterministic ranking + escalation policy on top of scorer.ts signals
  deep-reviewer.ts      # diff-grounded PR review and issue review schemas, untrusted input isolated in prompts
  review/               # review model tiers, output validation + error taxonomy, account-policy.ts (one account per provider endpoint, v4 and v5)
  review-queue.ts       # durable SQLite review queue: per-account single lease, checkpoints, usage ledger; enqueueJobs() seeds a whole plan in one transaction, so a failure part way seeds nothing
  review-scheduler.ts   # provider account profiles (REVIEW_ACCOUNT_N_* / FEATHERLESS_API_KEY_N, max 5, one per endpoint), key fingerprints only
  review-operations/    # v5 `review --all-open`: separate db, GET-only github reads, metadata-first reconcile,
                        # selective evidence hydration, bounded --max-new-calls, crash recovery
  embeddings.ts         # 5 embedding providers, batch processing, dimension detection; generic openai provider honors EMBEDDING_BASE_URL (any OpenAI-compatible endpoint) + explicit EMBEDDING_DIMENSIONS for unknown models; provider-selected reduction carries a versioned vector-space identity in the config hash and a mismatched db fails closed (re-embed/reset to proceed)
  embed-retry.ts        # what a scan does when an embedding request fails: stop, wait and retry, or find the one text at fault
  store.ts              # SQLite + sqlite-vec, schema migrations, dimension validation
  cluster.ts            # cosine similarity, BFS clustering, duplicate detection; scoreClusterItem() shared scorer
  canonical.ts          # selectCanonical()/decideCanonical() source-of-truth pick (merged preferred) + contested; selectTracker() original-bug + fix/duplicate candidates
  identity.ts           # findConfirmedDuplicates(): deterministic non-embedding dupe tier (same head-oid / patch-id)
  relations.ts          # classifyClusterRelation(): deterministic member-relationship label per cluster (pr-issue-linked/-unlinked via github closing edges, prs-only, issues-only) + resolved in-cluster closingEdges; relation omitted when any member PR predates the closesIssues scan field (absent = unknown, never "closes nothing")
  similarity.ts         # exact cosine + zero-vector guard
  cosine-rows.ts        # every pairwise cosine of a set, 24 pairs at a time, with similarity.ts's exact bits: WebAssembly kernel, scalar loop where that can't run
  cosine-kernel.wat     # source of the kernel; cosine-kernel.ts holds its bytes, generated by scripts/build-cosine-kernel.mjs (a test fails when they disagree)
  sanitize.ts           # title/theme emit sanitizer: strip control/ANSI, escape markdown table cells (row-injection defense)
  scorer.ts             # 7 quality signals: tests, CI, diff size, author history, etc. hasTests credit is gated on CI (a red build earns no test credit - failing tests are not coverage). Merge counts of the 50 most frequent authors are cached for 24 h; a failed lookup scores as 0 in that run and is not cached
  starmap.ts            # stable star-map JSON contract: clusters + minSim/confidence/partition/contested+runnerUp + tracker(original bug + fix/duplicate candidates) + item state (open/closed/merged) + relation/closingEdges/closes (deterministic, from relations.ts) + embeddingModel/provider/dims/configHash + node ids + (repo,number) join key
  housekeeping.ts       # editable markdown manifest: tracker + paste-ready close checklist + loose-as-buckets (no auto-writes)
  vision.ts             # chunked vision doc embedding, alignment scoring
  reviewer.ts           # multi-provider LLM review
  labels.ts             # label runs: asks GitHub which items already carry each label (Link cursors, any state) and sends only what is missing, one request per item, serial with a 200 ms pause. an item is skipped only if GitHub just returned it with that label; what a failed listing did not return is sent
  write-gate.ts         # one dry-run-by-default gate every GitHub mutation funnels through (read-only ethos)
  benchmark.ts          # embedding provider benchmark tool (--out per-run results + cluster membership)
  bots.ts               # bot-author detection; excluded from clustering by default
  # store.ts: vectors are normalised on write and similarity is derived as
  # 1 - d^2/2, because vec0 is declared without a distance metric and so
  # returns L2. VECTOR_GEOMETRY_VERSION refuses a store written before that.
  # clustering compares every pair exactly; there is no approximate path.
  incident.ts           # incident windows: compile once, match closedAt at read time
  metadata.ts           # the stored-metadata shape, shared by the CLI and App paths
  scan-record.ts        # what the last finished scan saw, one record per repo in prism_meta; decides between a repeat scan and a full pass
  config.ts             # Zod-validated YAML + env config
  errors.ts             # typed error classes
  types.ts              # shared interfaces
  decisions/            # typed decision layer (Phase 1): model-agnostic System One abstraction (Jev)
    types.ts            # decision primitives (choice, score, noul), provenance, and triage report schemas
    sanitize.ts         # untrusted input sanitization (ANSI/control stripping, secret redaction, SHA-256 fingerprinting)
    jev-provider.ts     # Jev provider via @typesafe-ai/sdk (default jev-1.14.0)
    mock-provider.ts    # deterministic mock decision provider for testing and offline execution
    evaluator.ts        # triage evaluator: separates PR quality, relevance, evidence, and severity
    factory.ts          # createDecisionProvider() factory
    index.ts            # barrel export for decisions module
  index.ts              # public API barrel export
  __tests__/            # test files

server/                 # webhook server (GitHub App)
  index.ts              # Hono server entry point
  routing.ts            # webhook event routing
  webhook.ts            # PR/issue event handlers
  triage.ts             # automated triage pipeline
  scheduler.ts          # cron-based periodic re-scan
  auth.ts               # GitHub App JWT + installation token auth
  config.ts             # server-specific config
  db.ts                 # server database helpers
  format.ts             # output formatting
  __tests__/            # 8 test files
```

## key patterns

- **pipeline**: scan -> embed -> cluster -> score -> vision -> review. each step is independently testable
- **multi-provider**: embedding and LLM providers are factory-created via config. zero-cost default (ollama + opencode)
- **incremental processing**: only re-embeds new/changed items. crash-recoverable via sqlite
- **embedding probe**: ollama tells its vector size only in answer to an embedding request, which first loads the model. scan and re-embed record that size in `prism_meta`. commands that never embed (dupes, rank, compare, review, maintainer, housekeeping, decide, pipeline) read it there, through `deferEmbedder` on `createPipelineContext()`, so they work with ollama stopped; the size and model checks then compare against the recorded values. a database without the row is probed as before. scan, re-embed, vision and report always probe first, so that a provider that is down stops them before they read GitHub or store anything
- **embedding failures**: `embed-retry.ts` decides by HTTP status, never by error text. 401/402/404 stop the scan at once, and so does a 429 whose code means used-up credit on OpenAI's or Kimi's own hosts, which `embeddings.ts` reports as 402. any other 429 waits as told (60 s when it does not say, at most 10 min without an accepted request). a 503 with a `retry-after` waits as told for a minute, and then counts as any other 5xx. a batch still refused with 429 after a full minute is over the limit by itself: it is halved, and later batches of that scan start at the size that went through. no answer, 408 and any other 5xx are retried for about 30 s. before a text is blamed (400, 403, 413, 422, an unusable answer, a 5xx that does not pass), a control text has to go through: if it does, the batch is halved until the bad text is alone. that item is stored without a vector, the scan's last line names the provider's reason, and the next scan tries it again. a scan that stops exits 1 and keeps what it stored. an all-zero vector, written by older versions for a failed text, counts as missing. `re-embed` stops at the first error, the server's backlog scan has a retry loop of its own
- **model and size checks**: the store refuses another vector size only while `vec_items` holds a vector, and another embedding model only while there are items, so a scan that stopped because of a wrong setting works once the setting is right. opening the store never changes the table: `runScan` gives an empty one the configured size when it records its settings. it stores each batch as one transaction, and only while the recorded `embedding_config_hash` is still its own, so two scans with different settings cannot mix vectors in a new database
- **repeat scans**: a default scan (GraphQL, state open, no `--since`) that finishes writes a record: the `updatedAt` at the top of each listing, the open PR numbers, `max_prs`, and when the last full pass finished. the next one pages PRs and issues in full only down to that point (minus 10 minutes), and re-reads every other open PR by node id for the fields that change without moving `updatedAt` (CI, reviews, labels, closing refs, author). a PR that turns out to have moved, and any row without a vector, is read in full by id. closed PRs drop out of the record and their rows stay as they were; one that GitHub does not find is asked for again next time. up to 100 of the open issues below that point, picked at random, are read by id too: one that changed without being listed is stored, and when more than 2% of them did, the record is dropped and the next scan is a full pass. everything is fetched before a row changes, and the record is written last. a row that another scan stored in the meantime with a newer `updatedAt` is left alone. a full pass runs with `--full`, without a usable record (a `--rest` scan drops it: REST spells bot logins differently, and issues that did not move are not read again), when `max_prs` changed, when an open PR's row lacks `nodeId` or `headRefOid`, and when the last one is over 6.5 days old (a weekly job starts a little less than 7 days after its last pass ended), or over a day old while the record holds `unlistedPRs`. until then it does not see: labels or authors renamed on issues that did not move, diff size and test files of a PR whose head commit did not move, older items that come into range when a repo is over `max_prs` (`total` and `skipped` take GitHub's count for issues, so they include those), and items that GitHub hid and shows again with their old `updatedAt`. `prism triage` and the action call the same `runScan`, without `--full`. bump `RECORD_VERSION` when a change to the queries or the normalization has to reach rows that did not move
- **incomplete answers**: a default scan that GitHub answered with a hole stores what it got, drops the record, says so on stderr, and the next scan is a full pass. it's a hole when a listing breaks off (an empty page or no usable cursor, with fewer rows than GitHub counts), or when the scan holds fewer open PRs than `totalCount`: over 1% fewer in a full pass, which misses what opens or moves up while it runs, and over 1% or over 5 fewer in a repeat scan. PRs that closed after the listing was read don't count as missing. over `max_prs` the count says nothing about the PRs in range, so the known ones that were not found count instead. if the full pass that follows shows the difference too, GitHub never lists those PRs: the record keeps it as `unlistedPRs`. later scans accept it, say how many are missing, and a full pass runs after a day to look for them
- **read-only default**: every GitHub mutation (labels, comments, closes, issue creation) funnels through one `write-gate.ts` gate that defaults to dry-run. CLI writes only under `--apply-labels`; the webhook server writes only when `PRISM_APPLY=1`. `--dry-run` always wins. (Fixes the prior leak where `ensureLabelsExist` created labels even under `--dry-run`, and the server writing unconditionally.) the maintainer action layer (`src/maintainer/`) adds a second check in front of that gate: an action applies only when all 9 confirmation checkpoints are verified and apply was requested, a lost or unserialisable mode resolves to dry-run, a dry-run action never reaches a live transport, and a live write is refused unless its audit log is appendable, and apply must be requested explicitly (`mode: "apply"`; the ambient `PRISM_APPLY`/`PRISM_WRITE` opt-in does not arm maintainer actions). the live `OctokitMaintainerTransport` is not exported from the package entry, and no CLI command constructs one; `prism maintainer prepare` only renders drafts.
- **cross-repo**: config accepts multiple repos, dupe detection works across repo boundaries
- **canonical selection**: one `selectCanonical()` (src/canonical.ts) picks each cluster's source of truth for the report, the starmap payload, and the live triage bot alike. issue-majority clusters resolve to the earliest report (the original bug); PR-majority ranks by lifecycle state (merged > open > closed), then a CI veto (a known-red build never outranks a same-state green sibling, before score), then quality score. the veto stops a high-scored PR with failing checks from becoming bestPick over the green fix that actually landed; only `ciStatus === "failure"` demotes, so a not-yet-reported PR is never penalized. fully deterministic - every tie bottoms out at item number - so re-runs name the same canonical. confirmed (identity) clusters override to the earliest-created rule: byte-identical dupes resolve by which-was-first, never score (a copy can outscore its original)
- **incident awareness**: a repository-wide event (visibility flip, bulk close, migration) can close hundreds of PRs for reasons unrelated to their quality. because `selectCanonical()` ranks lifecycle state before score, those items would otherwise rank as rejections and sink below genuinely-closed siblings. `prism.config.yaml` accepts an `incidents:` list of `{start, end, reason}` windows; `store.ts` stamps `incidentClosed` onto each item at hydration via `isIncidentClosed()` (src/incident.ts), and `statePriority()` ranks an incident-closed PR as open. the raw `closedAt` is what gets persisted, never the derived flag, so correcting a mis-set window is a config edit rather than a rescan, for rows scanned since the feature landed. rows stored earlier carry no `closedAt`, and a default scan fetches open items only, so after a bulk close the affected PRs are no longer returned at all and their stored rows keep `state: open`. `prism scan --state all` is needed after each incident, not once. window bounds require an explicit UTC offset and are rejected at load if unparseable or inverted: an offset-less timestamp resolves in the host timezone, so the same config would select different items on a laptop than in CI. the server / GitHub-App path applies windows too: they are declared per repo in `{dataDir}/{owner}-{repo}/config.json` under `incidents`, validated on load (a readable config with a malformed window throws rather than silently becoming "no incident"), and passed through `openRepoDB()` into the same read-time flag. a scan fetches closed items only when that repo declares a window, since a window matches on `closedAt` and closed items otherwise cost API calls for nothing. the `cluster` block is declared in the same per-repo file (camelCase there: `botAuthors`, `includeBotAuthors`, matching that file's convention rather than the CLI yaml's snake_case) and reaches both server clustering sites plus the webhook triage matcher. the weekly digest loads that repo's config rather than a global one: it previously clustered every repo at `DEFAULT_REPO_CONFIG.similarityThreshold`, so it reported different clusters than the backlog scan for the same repo. the starmap payload carries `incidentClosed: true` (omitted when false, keeping the contract additive) so a consumer can bucket them for re-triage rather than treating them as rejected

- **cluster confidence**: clustering is single-linkage (BFS over pairs >= threshold) with a centroid-refinement pass to break chained mega-clusters. because single-linkage can still chain in loosely-related members, each cluster reports both `avgSimilarity` and `minSimilarity` (lowest pairwise). the report/dupes output surfaces min as a confidence tier (high >= 90%, solid >= 80%, loose < 80%) so a low-min "loose" cluster gets eyeballed before anything is closed. avg and min are computed exactly over all pairs (no sampling), so the tier a maintainer sees is reproducible run to run
- **exact pairwise cosines**: clustering compares every pair, and `createCosineRows()` (src/cosine-rows.ts) makes that cheap without approximating: its values are `Object.is`-equal to `cosineSimilarity`, so thresholds, member order, avg and min come out the same. it keeps one running float64 sum per pair and adds in dimension order; any other order rounds differently. phase 2 of `cluster.ts` reads the edges phase 1 found instead of comparing again. while it runs, clustering holds one extra copy of the vectors (items x dimensions x 4 bytes); a process that clusters several times in a row can hold older copies until the garbage collector frees them
- **typed decision layer (jev)**: optional, in `src/decisions/`. Jev (`jev-1.14.0`, via `@typesafe-ai/sdk`) answers decomposed typed questions (`Choice`, `Score`, `Noul`) per item. off by default: `TYPESAFE_API_KEY` alone does nothing; `decisions.enabled: true` or `DECISION_ENABLED=true` is required and `decide evaluate` refuses otherwise. advisory only: default worklist order, report order, closure verification (deterministic evidence only) and review-queue seeding never read it; `--sort urgency` and `--jev-routing` are the explicit opt-ins. jev sees the 500-char stored body snippet (capped at 14,000) and every cut sets `isInputTruncated`. `--mock` rows are stored as `mock-<model>` because the model is part of the decision store key. outside the starmap payload and the determinism contract
- **closure candidates**: relationship discovery emits closing references as (pr, issue). `orientClosurePair` turns that into (item to close, canonical) before `buildClosureCandidateRecord`, at every call site
- **review budgets**: v4 queue (`--queue-db`) caps dispatched provider calls with `--max-jobs` (retries included, positive integers only), classifies provider errors by HTTP status (400/409/413/422 reject the job, 401/402/403/404 disable the account, 429 cools down, 408/5xx retry), filters at claim time, and rejects completions from a stale lease. v5 (`--all-open`) reserves budget in an IMMEDIATE transaction before each call, marks interrupted attempts uncertain until `--acknowledge-uncertain`, and keeps transient failures retryable. It retries other failures after six hours unless the model's answer or the retry limit was the reason, and claims items too large for one GitHub rate-limit window after all others. `--dry-run` makes no provider call on any review path, and flags a path doesn't implement fail loudly

## database

single SQLite database per project, managed by `store.ts`.

| table | purpose |
|-------|---------|
| items | PRs and issues with metadata (incl. `closedAt` in `metadata_json`; no migration needed) |
| embeddings | vector embeddings (sqlite-vec) |
| prism_meta | config versioning, model mismatch detection, native vector size per model (`embedding_native_dimensions:<provider>:<model>`, ollama only), last finished scan per repo (`scan_record:<owner/repo>`) |

the scan db path resolves an explicit path > `PRISM_DB_PATH` > `$PRISM_DATA_DIR/prism.db` > `./data/prism.db`.
the review workflows keep their own databases in the same data dir so they never migrate or
reinterpret the scan store:

| file | owner | tables |
|------|-------|--------|
| `decisions.db` (`PRISM_DECISIONS_DB_PATH`) | `decisions/decision-store.ts` | `jev_decisions` |
| `review-queue.sqlite` (`PRISM_QUEUE_DB_PATH`) | `review-queue.ts` | `review_jobs`, `account_leases`, `review_checkpoints`, `account_usage_ledger` |
| `review-operations-v5.sqlite` (`--operations-db`) | `review-operations/store.ts` | `v5_jobs`, `v5_current`, `v5_runs`, `v5_attempts`, `v5_leases`, `v5_sync`, `v5_events`, `v5_attempt_accounts`, `v5_control`, `v5_run_scope` |

the v5 lookups by job and state use `v5_attempts_incomplete`, a partial index over attempts that did not complete. a writable open adds it to older files (no schema version bump), and read-only opens work without it. keep it partial: an index over every attempt changes the row order that status and draft exports show.

## commands

```bash
npm run dev          # run CLI via tsx
npm run build        # clean dist/ + tsc via tsconfig.build.json (excludes __tests__)
npm run typecheck    # tsc --noEmit on src (incl. tests) + server
npm test             # vitest run
npm run lint         # biome check
npm run ci           # build + lint + typecheck + test + CLI smoke
npm run server       # start webhook server
node scripts/build-cosine-kernel.mjs  # regenerate src/cosine-kernel.ts after editing src/cosine-kernel.wat
```

## gotchas

- **macOS temp paths in tests**: `os.tmpdir()` is `/var/folders/...` but the CLI resolves it to `/private/var/...`. tests that compare printed paths wrap the temp dir in `realpathSync`.
- **subprocess CLI tests time out under load**: several suites spawn `dist/cli.js` with vitest's 5s default. on a loaded machine they time out and pass alone. rebuild (`npm run build`) first, since they run the built CLI.
- **GitHub's UPDATED_AT order lags for some PRs**: 13 of 3,632 PRs in a recorded listing sat among rows up to two months older than the `updatedAt` they report. paging down to a date can miss them, so a repeat scan reads every known PR the listing did not return by id, and takes its marker from the first listed row instead of the newest `updatedAt` seen.
- **`--open-only` on an old queue**: it filters on `payload.isOpen`, which seeders write since this change. jobs seeded earlier have no `isOpen` and never match; the CLI warns when nothing matches.
- **jev decisions written before the mock rename**: a `--mock` row from an older build is stored under the real model id and reads as a paid decision. `prism decide status` can't tell them apart; delete `decisions.db` if you ran `--mock` on an older build.

## release

- tag push `v*` triggers `.github/workflows/release.yml`: verify tag == package version → `npm ci` → `npm run ci` → `npm publish --provenance` → GitHub Release with generated notes
- npm auth: `NPM_TOKEN` repo secret (granular token scoped to prism-triage). **expires ~2026-10-07. rotate before then or publishes fail on auth**
- workflow is tag-push only (not fork-reachable); all actions pinned to commit SHAs
- the npm package excludes compiled tests (`tsconfig.build.json`); `npm run build` cleans `dist/` first so stale artifacts can't leak into a publish (the 2.0.1 orphan-file gotcha)
- brew tap bump is manual: update `Formula/prism-triage.rb` (tarball url + sha256) in StressTestor/homebrew-tap after the GitHub Release exists

last updated: 2026-12-21
