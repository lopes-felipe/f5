# Continuous integration

> Contributors: what CI runs and which checks to run locally.

`.github/workflows/ci.yml` runs on pull requests, every main push, nightly at
03:17 UTC, and manual dispatch. `CI result` is the single intended required check.
It waits for all validation jobs and rejects failed, cancelled, or missing verdicts;
intentionally skipped jobs pass. A policy test ensures new jobs join this gate,
matrices finish every shard, and all jobs have timeouts.

| Job                 | Scope             | Work                                                                                                 | Timeout |
| ------------------- | ----------------- | ---------------------------------------------------------------------------------------------------- | ------- |
| Job                 | Pull request gate | Work                                                                                                 | Timeout |
| ------------------- | ----------------- | ---------------------------------------------------------------------------------------------------- | ------- |
| lint                | Every run         | Formatting, lint, workflow lint, release intent (PRs to main), CI quarantine                         | 10 min  |
| typecheck           | `typecheck`       | `turbo run typecheck` with the Turbo cache main saves, pruned to the run's own entries               | 15 min  |
| audits              | `audits`          | Server boot under Bun, SDK/Codex/Muse protocol audits, release smoke, tier and brand drift           | 15 min  |
| ledger              | `ledger`          | Upstream fetch and `upstream-ports:check`                                                            | 10 min  |
| test                | Every run         | Affected workspace suites; server Git smoke, integration, extended Git matrix (`server_suites`)      | 20 min  |
| server-unit         | `server`          | Four duration-balanced Linux unit shards, four workers each                                          | 15 min  |
| browser             | `web`             | Two shards of the discovered browser tests in Chromium, four workers (15-minute test watchdog)       | 25 min  |
| desktop             | `desktop`         | Sandboxed Electron smoke, profile lifecycle, marketing build                                         | 20 min  |
| windows-build       | `windows`         | Strict Rust checks, workspace/Git/integration suites, desktop build and smoke, profiles              | 30 min  |
| windows-server-unit | `windows_server`  | Three Windows unit shards, two workers each                                                          | 25 min  |
| macos-profiles      | `macos`           | Claude descriptor drift, Keep Awake watchdog, Swift, strict universal helper, selected profile tests | 20 min  |
| macos-workspaces    | Never             | Seven workspace suites (main, nightly, dispatch)                                                     | 30 min  |
| macos-server-unit   | Never             | Two duration-balanced server-unit shards (main, nightly, dispatch)                                   | 30 min  |
| macos-integration   | Never             | Git smoke, server integration and the extended real-Git suites (main, nightly, dispatch)             | 30 min  |
| macos-desktop       | Never             | Desktop build, smoke and profile lifecycle (main, nightly, dispatch)                                 | 30 min  |
| burn-in             | Changed tests     | Changed unit and integration test files repeated with retries off (3-minute budget)                  | 15 min  |
| burn-in-browser     | Changed tests     | Changed browser test files repeated with retries off (5-minute budget)                               | 18 min  |
| CI result           | Every run         | Aggregate verdict; on PRs, fails flaky tests in changed files                                        | 5 min   |
| main-status         | Current main only | Reconcile the `ci-main-red` issue                                                                    | 5 min   |
| runner retry        | Current main only | Rerun unassigned jobs, or failed test jobs once (`ci-runner-retry.yml`)                              | 5 min   |
| Windows unit opt-in | Dispatch only     | The three Windows unit shards alone, on any branch (`windows-server-unit.yml`)                       | 25 min  |

Main pushes, nightly runs and dispatches run every job. On a pull request, each gated job
runs `.github/actions/changes`, which runs `scripts/ci-changes.ts` with only Node, before
the dependency install it may skip. The script reads the PR's files and current labels from
the API and maps each file to the workspace packages that own it or include it from a
`tsconfig.json` (`scripts/lib/workspace-graph.ts`), plus every package that depends on
those, transitively. The server's dependency on `@t3tools/web` only bundles its build and
is ignored. The gates:

| Gate             | Runs when                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `typecheck`      | Any workspace package is touched                                                                                             |
| `server`         | The server (`t3`) is affected                                                                                                |
| `server_suites`  | The server or the web app is affected (integration drives the server with a web test client)                                 |
| `web`            | The web app is affected, or a file in `SERVER_READ_BY_WEB` changed                                                           |
| `desktop`        | The desktop, server, web or marketing app is affected                                                                        |
| `audits`         | The server or desktop app is affected, or a web or marketing manifest release smoke copies                                   |
| `windows`        | A server, desktop, shared, contracts or effect-acp file changed (`.github/ci-platform-paths.json`), or `ci:platforms` is set |
| `windows_server` | `server` and the `windows` paths or label                                                                                    |
| `macos`          | A changed file matches the `macos` paths, or `ci:platforms` is set                                                           |
| `ledger`         | `upstream/`, an upstream script, or the shared upstream-ports modules changed                                                |

Everything runs, as on main, when a PR changes `.github/`, `scripts/`, `patches/` or any
file outside the workspace packages (root manifests, `bun.lock`, `assets/`), when it
changes 3,000 or more files (the files API stops there), or when the file list cannot be
read, or when the PR's head or base moved since the run's event (a rerun of an older run
would otherwise be gated by the newer diff). Markdown and `docs/` select only the scripts
package's tests, where the documentation drift tests live; any change under `apps/` or
`packages/` selects them too, since some read other workspaces' files directly (the
change-scope and dock tile checks). `upstream/` selects only `ledger`. The `test` job never
skips: it runs the affected packages' workspace suites, and `ci-test-summary.ts` expects
exactly those reports. To force the Windows and macOS jobs onto a pull request, add the
`ci:platforms` label and rerun the jobs (the script reads labels live, so a rerun sees it).

`scripts/ci-change-scopes.test.ts` fails when code run by a skipped job starts
referring to an app it skips for: server suites must not reach the desktop, mobile or
marketing apps; the browser suite must not reach them or any server file outside
`SERVER_READ_BY_WEB`; the desktop job must not reach the mobile app. It reads import and
`require` specifiers, Vitest mock helpers and every relative path literal, which covers
`new URL("../x", import.meta.url)` and `import.meta.glob`, and it follows references
through `scripts/`. References that are known to be harmless are listed in that test with
a reason. A path built at run time from separate segments is not seen and would surface on
main instead.

A skipped job still waits for a runner before it classifies the change, so these
skips save runner-minutes and free the runner sooner; they do not shorten the wait
for `CI result` while runners are scarce.

The three Windows server-unit shards are the largest share of a PR run's runner time
(39% over 200 runs on 25–26 November 2026). They ran only after merge until
2026-12-01, when two Windows-only regressions (#1111's tests and #1134's private
state directory check) merged green, turned main red and blocked every beta for
hours. PRs now run them whenever they change server, desktop, shared, contracts or
effect-acp code; only web, mobile, marketing, documentation and ledger changes skip
Windows. A hand-picked list of Windows-sensitive directories missed most of the files that
branch on `win32`, so `scripts/ci-changes.test.ts` fails when such a file falls outside
the `windows` globs, and when a glob alternative stops matching any tracked file. Main
still runs them on every push. To rerun only those shards on a branch:

```sh
gh workflow run windows-server-unit.yml --ref <branch>
```

That run has no `CI result` job, so it cannot satisfy the required check. Its job
is a copy of `ci.yml`'s, held identical by the policy test. To run every job,
including the macOS suites, dispatch `ci.yml` the same way.

`iOS companion` (`.github/workflows/mobile-ios.yml`) builds the phone app for an
iPhone simulator and runs the Maestro pairing and approval smoke. It runs on pull
requests and main pushes that change the mobile app or its icon, the server's mobile
access or WebSocket code, shared packages, the lockfile, dependency patches, the
rebundle script or the workflow itself, plus weekly and on dispatch. It is not part
of `CI result`. A new push cancels a pull request's running job. A running main job
is never cancelled, since it may be about to save the cache; while one runs, GitHub
keeps only the newest pending main run, so commits in between can get a cancelled
iOS check rather than parallel cold builds on the scarce runners.

The native app is cached under a key made of Expo's fingerprint of the native inputs
(app config, config plugins, iOS autolinking and React Native), the app version from
`apps/mobile/package.json` (the fingerprint's default preset skips it, but
`Info.plist` embeds it), the Xcode build, the ISO week, and a hash of the workflow,
the rebundle script and `patches/`. The generated project pins no pod versions, so
the key rolls weekly at Monday 00:00 UTC, and a scheduled run at 00:23 rebuilds
main's app. When the key matches, the job skips `pod install` and
`xcodebuild`, and `scripts/ci-ios-rebundle.ts` reruns React Native's bundle phase into
the restored app with the environment Xcode gives it, using the same bundler and
`hermesc` from `node_modules`. The app is unsigned, so replacing its bundle is safe.
A full build takes the same path: `--verify` rebundles a copy of the fresh app with
the generated `ios/` project hidden and fails unless the Metro bundle, the assets and
the Hermes header (magic number and bytecode version) match Xcode's. Hermes bytecode
is otherwise not byte-for-byte reproducible, so a difference past the header is only
logged. The smoke launches that rebundled copy, and only a copy that passed is cached.
Main runs save the cache that pull requests restore; a pull request that changes
native inputs saves a copy only its own later runs can read. To replace a branch's
cached app without a commit (for example after a mid-week Xcode image update or a
suspected bad binary), dispatch the workflow with `rebuild`: a separate job with
`actions: write` deletes that branch's entries first. To discard every cached app,
bump the key's `v1` prefix.

Maestro downloads in the background while dependencies install and the app builds.
The simulator boots after the build: a first boot alongside setup made the whole job
about five times slower. The pairing fixture starts after the app is installed: it
gives the phone 15 minutes after publishing its pairing code.

`changelog.yml` reports a separate `Changelog` check on every PR. It requires a new
changelog fragment, `changes/<category>/<slug>.md`, unless the PR has the
`no-changelog` label, changes only the changelog, docs, tests or
`.github/`/`upstream/` files, or comes from this repository's dependabot,
release-prepare or upstream-ledger automation. A new bullet under `## [Unreleased]`
in `CHANGELOG.md` still passes with a warning. Malformed fragments fail the check
even with the label. See CONTRIBUTING.md and `changes/README.md`.

The complete macOS coverage runs in parallel jobs after merges, nightly and on
dispatch. Native Swift/helper, descriptor and Keep Awake checks run in
`macos-profiles`. GitHub limits concurrent macOS jobs per account and its macOS
arm64 pool is often short, so macOS suites are grouped into six jobs per main push
(one on pull requests) rather than one job per suite: the extended real-Git suites
took about a minute each and spent most of their time on setup. Every job feeds
`CI result` and exact-SHA release qualification. Hosted timing targets for
this optimization are at most six minutes per Windows unit shard with at most 20%
imbalance, and at most ten minutes per required job excluding queueing. These replace
the former 10-minute Linux/12-minute Windows targets and require hosted measurement.
TypeScript is checked once
on Linux, whose case-sensitive filesystem catches import-casing errors. TypeScript
output is host-independent; Windows and macOS still run their native build and
runtime checks.

Heavy jobs classify their own changes after checkout and before setup through
`.github/actions/changes`. There is no queued prerequisite filter job.
Docs-only heavy jobs succeed with their install/check steps skipped; a filter
failure fails the job. A job names the app it cannot read through the action's
`unaffected_by` input (`web` or `server`); an empty or unknown value runs the job
for every code change. GitHub compares these strings without regard to case, so
`Web` is the same as `web`. The full macOS suite has a non-PR job condition instead
and does not classify changes.
This trades the serial dependency for runner allocation on docs-only PRs: every
heavy matrix job still checks out and filters on its normal hosted OS before
skipping setup and checks. `CI result` waits for these lightweight executions,
which can queue for macOS/Windows capacity and delay other PRs. Docs-only end-to-end
latency has not been measured; compare queue and execution time against the prior
topology before claiming a scheduling gain. The docs exclusions are unchanged.

GitHub cancels a job it cannot assign to a hosted runner before any step runs,
most often on scarce macOS arm64 capacity. `ci-runner-retry.yml` reruns the failed
jobs of the current main HEAD's CI run when every failure is such an unassigned
cancellation, up to three total attempts. It also reruns a first attempt's failed
jobs once when each failed job failed only in test steps (`TEST_STEPS` in
`scripts/rerun-unassigned-ci.ts`, such as `Server unit shard`, `Browser tests` or
`Desktop smoke`): a flake turns green, and the flake ledger still files it from
attempt 1, while a real regression fails again and stays red. A failed format, lint,
type, build or setup step is never retried, nor is a step that is not listed, a
second attempt's failure or an older commit, since a newer run replaces it. A
policy test keeps every listed name in `ci.yml`.
Commits that may carry release intent are left to the release publisher, which
retries a pending stable source's CI itself. Reruns made with `GITHUB_TOKEN` may not
raise another completion event, so the workflow also sweeps every 15 minutes, and
`ci-main-status.yml` re-reads main HEAD's newest CI result on the same cadence so
the `ci-main-red` issue closes once a rerun passes.

Superseded PR runs are cancelled through concurrency groups. Main runs retain
per-SHA groups. The `ci-supersede.yml` queue-cleanup workflow checks changed files
through GitHub's API and cancels older queued main push runs after a newer
beta-eligible descendant's CI run exists. It skips acceptance-report-only commits
when choosing that replacement, matching beta source selection. A replacement run
does not need to have passed: if it later fails, unpublished betas may wait until a
newer eligible source passes rather than falling back to an intermediate commit.
Cleanup leaves older runs alone when the newest eligible run has already completed
without success.
Once GitHub accepts the cancellation of a queued CI run, cleanup also cancels that
commit's unfinished release candidates (`release.yml`), which could no longer
publish. A candidate that cannot be cancelled does not stop the sweep; the workflow
fails afterwards and names it. See [release.md](release.md).
It preserves commits touching `release-intent.json`
(including additions, removals and renames), so stable requests retain their exact-SHA
qualification. True merge commits and truncated file lists are preserved because
they cannot prove first-parent intent safety through the commits API.
It checks queued job status and runner assignment, then rechecks run status immediately before
cancellation; running main runs are left to finish. Only the newest eligible SHA
must qualify for betas. Schedule and dispatch runs are unaffected.
GitHub has no atomic queued-only cancellation API, so a run can still start in the
short interval between the final status check and the cancellation request.
The API check is necessary because Actions push payloads omit changed-file lists.
Windows release checks also cancel superseded runs by PR number; release callers
and manual rehearsals have independent concurrency groups, which never cancel
them. A beta candidate can still be cancelled by the queue cleanup above or by the
Release coordinator.
Release publication joins the exact SHA's successful main push run and candidate
validation. Required jobs and matrix variants are checked individually; a generic
green badge does not qualify a release. See [release.md](release.md).

`main-status` ignores stale SHAs and deduplicates comments by run attempt. It has
no shared concurrency group: [GitHub's concurrency rules](https://docs.github.com/en/actions/concepts/workflows-and-actions/concurrency)
allow a new pending notification to cancel a previous pending job, cancelling
that SHA's otherwise successful push run. Overlapping
notifications may rarely create duplicate issues; preserving each push verdict takes
priority over serializing issue updates.

A failed current main run creates or comments on `CI failing on main`, labelled
`ci-main-red`, once per run attempt. The notifier only selects an issue with that
exact title; other issues carrying the label are left alone. A successful current-main run closes it with
the green SHA and run URL. API errors do not change the CI verdict. Nightly
failures use the same issue. GitHub can disable schedules after 60 days without
repository activity; the maintainer checks schedule activity monthly.

## Reproducing failures

Day-to-day verification is `bun run check:changed` (`scripts/check-changed.ts`). It diffs
the branch against its merge-base with `origin/main` (committed, staged, unstaged and
untracked files) and runs:

- `oxfmt --check` and `oxlint` on the changed files;
- `bun scripts/check-protocol-compat.ts` when `packages/contracts` changes;
- `turbo run typecheck` for the packages that own or include a changed file (via a
  `tsconfig.json` `include` or `files` entry outside the package) and every package that
  depends on them. It covers every package when a root manifest, `bun.lock`,
  `tsconfig*.json`, `turbo.json` or `patches/` changes;
- `vitest related --run` in each of those packages, so a `packages/shared` change also runs
  the server and web tests that import it. In `apps/server` it stays in `src`: the
  integration and extended Git suites need the flags their own scripts set.

It prints a note for changed browser tests, Vitest configuration and Git code, which it
does not run. Use
`--base <ref>`, `--dry-run` and `--skip-tests` to adjust it. The commands below
reproduce whole CI jobs; run them when a job fails or when asked.

Use Node from `.node-version` and Bun from `packageManager` in `package.json`.
Windows ARM64 uses the native Bun pin in
`.github/actions/setup/windows-arm64/.bun-version`; the repository's Bun 1.3.9
has no native Windows ARM64 build and crashes under emulation. Candidate provenance
records both pins and each component's actual runtime.
Install with `bun install --frozen-lockfile`. The shared setup action caches Bun's
download cache and Electron downloads separately, never `node_modules`, native or Turbo outputs.
Only the `typecheck` job caches Turbo's `.turbo/cache` (the `*.tsbuildinfo` outputs), keyed by
`bun.lock` and the commit: main pushes save it, pull requests restore the newest entry
read-only so they never evict main's. Vitest has no transform cache configured, so test jobs
cache nothing.
Electron keys include its version, runner OS and architecture; changing an unrelated
dependency does not invalidate the Electron cache. Windows retains the separate Bun
package cache until the paired hosted setup benchmark establishes a faster default.
Only main and other non-PR runs save the Bun cache; pull requests restore it
read-only, so a PR that changes `bun.lock` restores the closest main cache instead of
spending minutes uploading one only its own later runs could read.
Rust caches are scoped to the Windows helper and fixture. The full macOS desktop
build steps request a 4 GiB Node heap for contract declaration generation, which
exceeds the ARM64 runtime's default 2 GiB limit. Turbo forwards `NODE_OPTIONS` to
build tasks. MSW worker regeneration
is explicit: its postinstall hook overwrites the worker with vendor bytes even when
the version already matches. A formatting difference alone can dirty the tracked
worker during installation. `scripts/msw-worker-install.test.ts` reproduces that behavior,
checks that the current install policy preserves the worker, and rejects a worker
version that differs from the installed MSW package. See `CONTRIBUTING.md` for the
regeneration command. Every test job checks for tracked changes and untracked
files at the end.

```sh
bun fmt
bun lint
bun typecheck
env -i PATH="$PATH" HOME="$HOME" bun run test:ci:workspaces
env -i PATH="$PATH" HOME="$HOME" bun run test:server:shard --shard=1/2
env -i PATH="$PATH" HOME="$HOME" bun run test:server:shard --shard=2/2
env -i PATH="$PATH" HOME="$HOME" bun run test:full
```

Always use `bun run test`, never `bun test`. `env -i` prevents F5 profile and provider
variables inherited from a running session from altering test fixtures. CI runs
server smoke and integration suites as independent steps. A failing suite does not
hide later suites; workspace Turbo execution also continues after failures.

Local `test:full` and the server's multi-stage scripts use
`scripts/run-test-stages.ts`: every stage runs, each exit code is summarized, and
any failed stage makes the overall command fail. The runner has a deliberate
first-stage failure regression check. The default workspace test command also uses
Turbo `--continue=always`.

Server Vitest configuration removes inherited `F5_PROFILE_`, `CLAUDE_CODE_`,
`GIT_CONFIG_KEY_` and `GIT_CONFIG_VALUE_` variables, plus `CLAUDE_CONFIG_DIR`,
`CODEX_HOME` and `GIT_CONFIG_COUNT`, before environment capture. Tests default to
`GIT_CONFIG_COUNT=0`; fixtures can explicitly opt into configuration they exercise.
Storage inspection now includes the bytes changed by persisting its own report
before publishing the result. A hermetic logical-byte test covers Windows
semantics without enabling suite-wide console output. Windows-hosted execution
and three consecutive hosted green runs remain acceptance requirements.

Local macOS verification on 2026-10-19 completed fifty consecutive iterations each
for the live-write backup snapshot, checkout refresh failure, stopped-session
projection timeout and all four hidden Bots redirect variants. The renderer
cold-import checks (`ChatMarkdown`, `FileViewPanel` and `MessagesTimeline.markdown`)
also passed fifty iterations with all eighteen assertions per iteration. Imports
now happen during file setup, outside the first rendering assertion's deadline;
no global retry or timeout increase was added. Git/workspace tests synchronize
with explicit completion barriers, and Bots tests subscribe to startup recovery.
A subsequent full run exposed `ENOTEMPTY` while removing a Git fixture whose
service-scoped upstream refresh was still writing. Fixture finalization now awaits
refreshes admitted for that checkout. The behind-count checkout case passed another
50/50 iterations without retries on 2026-10-19.
After syncing main on 2026-10-20, the OAuth callback-settings unit test also passed
50/50 iterations. It stubs and asserts the port probe instead of probing fixed port
3118; the separate real-socket ownership and callback-preflight tests remain enabled.
These local results do not establish hosted Windows behavior.

Workflow lint uses the pinned actionlint Docker image with shellcheck enabled.
The image digest is maintained manually; Dependabot does not update it. The only
suppression is `SC2016` in release workflows for intentional single-quoted Node
template literals. The composite setup action is validated by executing it on the
hosted runners, since actionlint does not lint composite action definitions.

## Reports and diagnostics

The WebSocket server and workspace-transition suites each have four behavior groups
and shared fixture factories, preserving test names, assertions, real-Git cases and
independent fixture cleanup. Linux keeps two shards with four workers; Windows keeps
three shards with two workers.

Duration scheduling is implemented but disabled in `apps/server/test-timings.json`.
The initial single-run estimates did not improve hosted Windows balance: run
40689999503 took 401/345/270 seconds for unit testing, versus 337/305/304 on main
run 40703866039. Those runs use different commits and are not controlled experiments.
Linux and Windows retain Vitest's default sharding and ordering until representative
measurements are available. macOS opts into the same duration allocator through
`F5_CI_DURATION_SHARDING=true` for its new three-shard matrix. It uses Linux weights
as bootstrap estimates until native timing reports are available; its balance
requires hosted measurement. An inventory check rejects
orphaned paths after renames/deletions; new files use the platform median when enabled.

Sharded CI reports include JSON in `durations.timings` with import, collection, setup and
execution costs. After at least three successful main push runs at distinct commits
containing these splits and matching the current test inventory, refresh explicitly:

```sh
bun scripts/refresh-ci-test-timings.ts <main-run-id> <main-run-id> <main-run-id>
```

The refresh uses each file's median across sources and enables longest-file-first
allocation to the lightest shard with stable path tie breaking. Each job's latest
execution supplies its reports, so partial reruns retain passed earlier jobs without
borrowing superseded results. Attempts are recorded per job. Skipped jobs, unknown
platform artifacts, missing metrics and incomplete/duplicate inventories fail before
writing. macOS is sharded but is not a timing-source dependency of that refresh. Commit the
generated update separately and verify hosted balance before claiming the targets.
CI never modifies tracked scheduling data or caches test results.

Inspect hosted runs by queue time, total setup (including cache save), and job
execution, keeping rerun attempts separate:

```sh
node scripts/ci-run-timings.ts <run-id> [attempt]
```

The manual `CI setup benchmark` workflow runs three Windows samples of each
layout: historical combined cache, the shipped split Bun/Electron caches, and
Electron-only. At most two jobs run concurrently. Use a unique `cache-suffix`
for cold samples and repeat it on the same ref for warm samples. All nine jobs use
frozen installs and Electron verification. Each mode has independent keys so the
split layouts cannot warm one another within a dispatch. Runs sharing a suffix
are serialized. A third pending dispatch can replace an older pending run under
GitHub concurrency rules; do not queue multiple repetitions at once.

The summary includes cache compression/upload post steps, queue and total job
execution, even if a sample fails. Failed, missing, duplicate or unfinished samples
reject the comparison. Drop the Windows Bun cache only when Electron-only has a
lower median total setup time than both other layouts across three complete
samples; record cold and warm results before changing the default.

The new `bun-packages-` and `electron-` prefixes start cold on every OS.
Benchmark entries share the repository cache quota and can evict production caches.
After collecting cold and warm results, manually remove only entries whose keys
contain that benchmark's `benchmark-<cache-suffix>-` marker using GitHub's cache
UI. Confirm the ref and full keys first. This workflow has read-only permissions
and performs no automatic cache deletion.

Test jobs set `F5_CI_REPORT_DIR` to a job-specific runner-temp directory. Vitest
emits console output plus JSON and JUnit under encoded package/lifecycle names.
Direct server, shard, profile and browser invocations set `F5_CI_SUITE_ID` explicitly.
`ci-test-summary.ts` compares JSON reports against an expected inventory and fails
on missing, malformed, truncated, duplicate, unexpected, or unexecuted ordinary
suites, and on unfinished assertions or suites. Skipped live-provider tests remain visible in counts and skipped file details.
Reports upload even after failure for seven days with unique platform/job/attempt names.

At restructure review, both the former list and the glob covered 85 real browser
files. The larger count in the planning inventory included screenshot directories.
The glob automatically discovers future files; this change adds no existing test
coverage.

Browser tests discover `src/**/*.browser.{ts,tsx}` and keep failure
screenshots in `F5_CI_ARTIFACT_DIR`; local artifacts stay in the ignored
`apps/web/.playwright/` directory. Routine Playwright tracing is disabled because
recording every test slowed the suite beyond the job timeout. Browser execution
has an eight-minute process limit inside the fifteen-minute job, leaving time to
summarize and upload diagnostics. Uploads read a staging copy after execution ends,
so writers cannot remove files from underneath the uploader. Screenshot directories
under source are not globally ignored, allowing future golden baselines to be tracked.
Desktop/profile harnesses read the artifact
variable themselves and do not pass it into the app. They export bounded sanitized
process logs, fixture screenshots and lifecycle failure details before cleanup.
Local desktop smoke runs retain their temporary state and print its path for
debugging. CI exports diagnostics before attempting cleanup; locked temporary files
produce a cleanup warning without changing the smoke verdict.
Only these explicit files are uploaded. Profile directories, databases, provider
homes, auth files and cookies must never be uploaded.

## Review gate

Once the maintainer makes them required (see the end of this section), pull requests merge
by auto-merge after three checks pass: `CI result`, `Changelog` and `Review gate`. Agents
enable auto-merge from the user's identity only after that, so the merge push still
triggers main workflows (a merge made with `GITHUB_TOKEN` would not).

`.github/workflows/review-gate.yml` runs `scripts/review-gate.ts` from the default branch
and publishes the `Review gate` commit status on the PR's head commit. It reruns when the
PR is opened, pushed, labeled, retargeted or marked ready, when a review is submitted or
dismissed, when CodeRabbit's check run completes, and on demand
(`gh workflow run review-gate.yml -f pr=<number>`). The check-run event runs on the default
branch, which is why the verdict is a status the script publishes rather than the job's own
result. It is a commit status, not a check run: check runs created with `GITHUB_TOKEN` can
attach to an older check suite and leave a required check "Expected". Each run publishes
`pending` first and `error` if it fails, so a crash never leaves an earlier success
standing. Resolving a thread raises no workflow event; CodeRabbit approves once its threads
are resolved, which reruns the gate, or run it on demand. The job is named
`Evaluate review gate` so each commit carries a single `Review gate` result. The gate
passes, in this order of rules, when:

1. the PR is not a draft, and
2. the `review:human` label was last added by a maintainer (the repository owner, or a
   login in the `REVIEW_GATE_MAINTAINERS` repository variable) after the head commit was
   pushed. This passes any PR. Otherwise:
3. it is not a release preparation PR (`release/prepare-` branch, release automation
   author, or a change to `release-intent.json`), not from a fork, and under 500 effective
   changed lines (`size:XL` and up). Effective lines exclude lockfiles, generated files,
   `changes/`, `upstream/`, `CHANGELOG.md` and, in PRs that also change code, tests
   (`scripts/lib/pr-size.ts`). A PR that changes only such files passes without a review,
   since CodeRabbit filters them out, unless it changes a lockfile;
4. CodeRabbit reviewed the head commit (a review on it, or a successful `CodeRabbit` check
   run), and its latest approving or blocking review does not request changes; and
5. no unresolved review thread started by CodeRabbit remains.

A label added before the head commit was pushed no longer counts, like a dismissed approval,
and the gate removes it. The push time is the first workflow run GitHub created for the head
commit, or a later force push to it, so reruns and dropped runs agree. The failure message
says what is missing. When CodeRabbit is rate-limited, the gate says so; comment
`@coderabbitai review` after the reset time CodeRabbit reports, or have the maintainer add
the label. CodeRabbit reviews only PRs to `main`, so a stacked PR waits until it is
retargeted. Two PRs with the same head commit share one status. `.github/workflows/pr-size.yml`
labels every PR `size:XS` (under 10 lines), `size:S` (10), `size:M` (30), `size:L` (100),
`size:XL` (500) or `size:XXL` (1,000+) with the same counting, under `pull_request_target`
without checking out PR code.

The gate guards against agent mistakes; it is not a security boundary. A same-repository
PR can edit the workflow that publishes the status, and agents run `gh` as the repository
owner, so only the agent instructions keep them from adding `review:human` themselves.
CodeRabbit is told to flag changes to the gate's files. Fork PR events get a read-only token
that cannot publish a status, so the maintainer reviews and merges fork PRs by hand.

Making the gate required is a ruleset change only the maintainer can make: add
`Review gate` and `Changelog` to the `main: require CI result` ruleset once the gate has
run on a few PRs. Pick "any source" for `Review gate`, since it is a commit status. Agents
enable auto-merge only after both are required.

`bun scripts/pr-throughput.ts` (read-only) reports how PRs flow into the default branch
(PRs merged into stack branches are left out, since their lines land again with the
parent): merges per day, effective lines, changed files, hours from opening to merge and the
share merged with `review:human`. `--ci` adds CI wall time (the `CI` workflow's pull request
runs on the head commit, from the first attempt's start to the last completion, reruns
included; other workflows rerun on review and label events) and, from the `Review gate`
status, the pass rate and the share a maintainer's label passed. It takes `--since`,
`--until` (UTC days, default the last 28), `--repo`, `--base` and `--workflow`, and prints
JSON with `--json`. Quote its output in a PR that changes CI or review flow rather than
committing it.

## Flaky tests

CI retries a failed Vitest test once (`retry: 1`, set by `ciTestReports()` whenever
`F5_CI_REPORT_DIR` is set; local runs never retry). A test that passes only on the
retry is a recorded flake, not a pass: `CiFlakyReporter` appends it to `flaky.jsonl`
beside its suite report, the job summary lists it under "Passed on retry (flaky)",
and the PR shows a warning annotation. Desktop smoke is the only non-Vitest step
that retries: `scripts/ci-retry-once.ts` reruns it once, keeps each attempt's
diagnostics in `attempt-1`/`attempt-2`, and records a recovered attempt the same
way. `F5_CI_TEST_RETRY=0` restores single attempts. An unhandled error fails the
whole suite and is never retried; it is always a bug. The reporter writes it, and a
smoke step that failed both attempts, to `failures.jsonl` so a later manual rerun
can still be attributed.

A retry spends time inside the job's `timeout-minutes` and the suite's own time
caps. Those were not raised: a suite slow enough to need them for retries is
itself the problem, and a job killed at its limit uploads no report for the
unfinished suite, which the ledger files as "did not finish" once a rerun passes.
`ci-repeat.ts` gives each repro iteration its own `iteration-N` artifact directory.

After every CI run from this repository (never a fork),
`.github/workflows/ci-flakes.yml` downloads that run's `reports-*` artifacts and
`scripts/ci-flake-ledger.ts` files one `ci-flaky` issue per test (keyed by
repository path and full name, across OSes and shards). Each occurrence comments
once with OS, job, branch, commit, run and the first failure; job, OS and attempt
come from the artifact name, and only the ledger's own comments count for
deduplication. It edits only the issue's `Occurrences:` line, so triage notes in
the body survive. An issue closed as completed reopens when the flake recurs on a
default-branch run; a PR or stale branch only comments, and an issue closed as not
planned never reopens. The ledger also files failures from an earlier attempt
that a manual "Re-run failed jobs" turned green, suites that failed on an unhandled
error, and suites that never reported. It runs the default branch's scripts only,
reads artifacts as data, and never fails the CI verdict.

For a failure read from an earlier attempt, the text comes from Vitest's JSON
report, which stores a timeout as a placeholder stack (`Error: STACK_TRACE_ERROR`
and runner frames). The ledger writes those as "Test or hook timed out" with the
test's duration. Comments filed before that change still show the placeholder:
read it as a timeout.

### Catching flakes in pull requests

Two checks keep new flakes out of main. Both are `CI result` requirements on pull
requests only.

- **Burn-in.** The `burn-in` job repeats every test file the PR adds or modifies
  (`git diff --diff-filter=AM` against the PR base) 10 times with retries off.
  Integration and Git fixture files (`apps/server/integration/**`) repeat 3 times,
  and live provider tests are skipped. `burn-in-browser` does the same for
  `apps/web/src/**/*.browser.{ts,tsx}` inside the browser job's Playwright
  container. Quarantined tests keep their three attempts (`F5_CI_QUARANTINE=1`), so
  a known flake in a touched file does not block the PR. Each job takes at most 15
  files, most recently committed first, and lists the rest in a notice; a time
  budget stops starting iterations before the job's timeout. Any failed iteration
  fails the job; `scripts/ci-burn-in.ts` holds the rules.
- **Touched-file gate.** `CI result` lists the run's `reports-*` artifacts and
  fails when an unquarantined test passed only on retry in a file the PR adds or
  modifies (`scripts/ci-touched-flake-gate.ts`). Each job counts at its latest
  attempt. There is no override label: rerun the job that flaked; once it passes
  without a retry, rerun `CI result`. The ledger still files the earlier flake.
  Reports expire after 7 days; a gate that finds a job's latest reports expired
  fails and asks for that job to be rerun.

### Quarantine

`.github/ci-quarantine.json` gives known flakes more attempts while their fix lands.
A quarantined test still runs and still fails CI if all three attempts fail
(`retry: 2` instead of 1); it is never skipped. Each entry is
`{ "file", "test", "issue", "expires" }`:

- `file`: repository-relative path; `test`: the Vitest full name as the issue title
  shows it after the file (`describe > test`), or `null` for every test in the file.
- `issue`: the open `ci-flaky` issue that tracks the fix.
- `expires`: a `YYYY-MM-DD` UTC date at most 14 days ahead.

The lint job's `node scripts/ci-quarantine.ts --check` always rejects schema
errors and an expiry more than 14 days ahead. For unexpired entries it also checks
that the test file exists and the issue is open and labelled `ci-flaky`; those live
checks fail only on a pull request that changes the quarantine file and warn
everywhere else, so closing an issue or a GitHub API error never turns main red.
An expired entry only warns, and CI stops giving it extra attempts. The fix PR
removes the test's entry. Repro runs set `F5_CI_TEST_RETRY=0`, which turns the
quarantine off; burn-in keeps it on.

Rules:

- Do not merge on a manual rerun. If you rerun anyway, the ledger still files the
  failure.
- Fix flakes in dedicated PRs, never inside a feature PR. One PR may fix several
  `ci-flaky` issues across several files when they share a cause or an area; it
  links each with `Fixes #N`.
- Prove each fix with `.github/workflows/ci-flake-repro.yml` (manual dispatch: OS,
  suite, test file, repeats) on the PR branch. It repeats the target with retries
  off. The bar is a green run for every (file, OS) pair where a linked issue
  flaked: 30/30, or 10/10 for integration and Git fixture suites. Link the runs
  from the PR.
- The PR removes the fixed tests' `.github/ci-quarantine.json` entries (the
  retry-only quarantine, described above).
- Never skip or delete a test, add retries, or widen an assertion until it cannot
  fail. A timeout increase needs the repro run's duration table showing healthy runs
  near the limit; raising timeouts did not fix the Windows quit or VACUUM flakes.
- When the cause is a product race rather than the test, fix the product, keep the
  assertion, and add a `changes/` fragment instead of the `no-changelog` label.
- A weekly sweep (`ci-flakes.yml`, `--sweep-stale`) closes ledger-filed issues with
  no activity in 30 days (no occurrence, comment, reopen or cross-reference) as
  completed; a default-branch recurrence reopens them. It leaves alone issues without
  the ledger's marker, issues an unexpired quarantine entry links, and issues with a
  linked fix PR, and it re-reads each issue right before closing it.
- A green rerun's earlier failures are filed when the ledger sees the green attempt.
  Reruns made with `GITHUB_TOKEN` may not raise that event, so `ci-flakes.yml` also
  replays green main reruns from the last 6 hours every 2 hours (`--reconcile`);
  occurrence markers keep the replay idempotent.

[Flake burn-down](flake-burndown.md) applies these rules as a runbook an agent or an
F5 scheduled task can follow, one pull request per file or cause.

## Maintainer rollout

PR #163 combines the Agent Bridge fix, workflow restructure, reports/diagnostics
and dependency maintenance. The original staged rollout was not followed. Review
corrections use focused additive commits, and all included CI jobs must pass on
hosted runners before merge. Muse auditing, the marketing build, Dependabot and
main-status reconciliation are part of the approved CI scope. Local checks do not
establish hosted macOS/Windows behavior, cache hits or wall-clock targets.

The full macOS rehearsal passed on PR #163 in
[run 39155081320](https://github.com/lopes-felipe/f5/actions/runs/39155081320):
6m38s for strict native checks, all workspace/server suites, desktop build/smoke
and profile lifecycle. The normal non-PR condition was restored in a follow-up
commit without rewriting history. That run also passed all 85 browser files and
854 tests; an earlier failed browser assertion successfully uploaded its screenshot.
These observations establish the rehearsal, not a guarantee of future timings.

Exercise the throwaway PR cases from
the implementation plan: docs-only, docs plus code, failing server assertion,
failing browser assertion, and native lock-file drift. Record cold/warm cache
behavior and Linux/Windows job timings. The permanent full macOS gate remains
limited to main, nightly and dispatch; an unverified gate is not ready to merge.

Feature merges pause while a `ci-main-red` issue is open.

After the workflow merges and main has three consecutive green push runs at distinct
SHAs, activate the Main ruleset manually: require PRs with no approval count, require
`CI result` from GitHub Actions with up-to-date disabled, block force pushes/deletion,
and allow Repository admin bypass for pull requests only. Agents do not edit these
settings. Enable Dependabot alerts/security updates, secret scanning with push
protection and CodeQL default setup for JavaScript/TypeScript and Actions separately;
these do not become required checks during stabilization.

Hosted verification must cover cold/warm cache installs, the macOS suite, docs-only
and code PR filters, independent execution after intentional failures, diagnostic
uploads and two successive non-cancelled main push runs. Temporary validation PRs
and branches are closed and deleted by the maintainer. Flake issues remain drafts
until explicitly approved; no blanket Vitest retries are configured.

## Certification limits

CI does not certify authenticated model turns, physical computer input, account
permissions, or signed installed-upgrade behavior beyond protected release rehearsals.
Performance collection includes the report-only nightly workflow and manual qualification described in `docs/performance.md`.

Release preflight requires a successful latest main push run for the tagged SHA.
Required job names and matrix variants come from `CI result` in the checked-out
workflow, with platform-specific skips derived from the release profile. Missing,
skipped or failed required jobs reject qualification; a failed latest attempt
cannot borrow an older successful run. Nightly performance is separate from that
release/merge gate.
