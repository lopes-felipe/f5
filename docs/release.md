# Releasing F5

Main merges build one immutable candidate alongside CI. Publication joins successful
qualification for the exact source SHA and publishes those files directly. A tag
never starts another build. The automation starts in **shadow** mode; it creates
neither tags nor releases until the maintainer enables publication.

## Routine releases

Betas need no version PR or dispatch. After stable 0.1.1, main candidates are
0.1.2-beta.N, where N is the first-parent distance from the stable base. Rerunning
the same commit keeps its version. Gaps are intentional. The newest commit whose
required CI jobs pass supersedes older unpublished betas, even while its candidate
is still building; a failed newer candidate does not cause an older beta to ship.
In beta/all automation modes, the publisher automatically reruns a selected failed
or timed-out candidate's failed jobs, up to three total attempts (including manual
reruns). Publication waits for the rerun without falling back to an older candidate.
Automatic reruns use `GITHUB_TOKEN`. If their completion does not trigger another
publisher workflow, publication resumes through the ten-minute scheduled
reconciliation. GitHub may delay scheduled runs when capacity is constrained.
After the third attempt, or for a cancelled run, manually rerun failed jobs with
`gh run rerun <run-id> --failed`. Shadow mode never reruns candidates.

A beta's release notes list the changelog entries added since the previous
published release, beta or stable, whose commit is an ancestor of the candidate:
fragments added under `changes/` and any bullets added to `CHANGELOG.md`'s
Unreleased section. An entry whose first line the previous release already had,
in its changelog or its fragments, is not listed again, so renamed fragments and
entries folded back by a withdrawal are not announced twice. Fragments added or
modified since that release are read, so a fragment reworded after a beta
appears again with its new wording. Unpublished and
superseded betas do not count, so their entries appear in the next published
beta. The desktop updater shows every intermediate release's notes in a row, so
each entry appears once there. If git fails while collecting entries, the notes
fall back to the source and run lines rather than blocking publication.

Every failed or recovered publisher run updates one `release-blocked` issue titled
"Release publication blocked" through `release-status.yml`. A failure opens it with
the run link and the last error lines, and comments again only when that error
changes. The next successful publisher run closes it. Cancelled and out-of-order
results are ignored. Dispatch the workflow with a `run_id` to report a specific run.

Waiting builds, runner-starved CI and held betas all leave the publisher green, so
its last step also fails, in beta/all mode, once the oldest main commit that should
reach a release, but that no published release contains, is older than 180
minutes: `Release publication stalled: main commit … has no published release
after 180 minutes`. Acceptance-only commits never count, and in beta mode neither
do stable-request commits, which wait for all mode. Commits merged after a pending
stable request do count, so a deliberate stable hold in beta mode opens the issue
too; its error names the request (`stable request <uuid> (<version>) holds later
betas until all mode`). The error names only the stalled commit and any pending
stable request, so the issue gets a new comment when publication moves on, not on
every merge; the run log adds the newest source, its CI run, the unfinished job
count and the oldest queued job. Git or API failures while checking only log a
warning, since the publisher's own reconciliation fails visibly on those. Set the
`F5_RELEASE_STALL_MINUTES` repository variable to change the threshold.

CI queue cleanup supersedes older queued runs before their replacement passes.
A run qualifies once every test job it has not finished is still waiting for a
runner, even if its Linux and Windows jobs already ran: such a run cannot be green
on this attempt. A run waiting only on `CI result` has finished every test and is
kept. So is a run whose release candidate already built (a successful main push
`release.yml` run for the same commit), because it needs only its remaining CI jobs to
publish, but only while it can still publish: none of its jobs has failed, and no newer
beta source has green CI. At most one such run is kept per sweep, the oldest, whose
queued jobs are first in line for runners. Without that exception, merges that outpace
macOS runners cancel every source's CI in turn and no beta ships. If the candidate
listing cannot be read, the run is superseded as usual. Reruns a person started are never superseded; automatic retries from
`ci-runner-retry.yml` are treated like first attempts. Superseding can discard
macOS jobs an older run already finished; that is accepted, because the run's
remaining macOS jobs would otherwise keep competing with the newest source for the
same runners. A replacement that has not finished but already failed a job does
not supersede anything. Besides each new main CI run, the sweep runs every ten
minutes, since a run only becomes eligible when its last running job finishes. If that
replacement later fails, intermediate sources whose CI was cancelled
cannot qualify until manually rerun; publication may wait for a newer eligible
main source to pass. Cleanup skips replacements already known to have failed.
Once GitHub accepts that cancellation, the same cleanup cancels the superseded
source's unfinished candidate, since a source without a green CI run cannot
publish and its packaging jobs would only hold runners. To bring such a source
back, rerun both runs: `gh run rerun <ci-run-id>` and `gh run rerun
<candidate-run-id> --failed`, which keeps the candidate jobs that had already
finished. A cancelled candidate is never rerun automatically: if only CI is
rerun, the publisher reports the candidate as blocked on every reconciliation and
prints the same command. If cleanup cannot cancel a candidate (it retries once),
it still supersedes the rest of the queue and then fails, naming the sources whose
candidates are still running; cancel those with `gh run cancel <candidate-run-id>`.
Sources that change `release-intent.json` are never superseded, so stable
candidates are not affected.

For a stable release:

```sh
bun run release:prepare --stable 0.1.2
```

The release App opens a version/changelog PR with `release-intent.json` containing
the version and a UUID. It moves the Unreleased entries and every fragment under
`changes/` into a new `## [0.1.2]` section of `CHANGELOG.md`, grouped by category,
and deletes the fragments; `bun run changelog:preview` shows that section beforehand.
Fragments that land on main while the PR is open ship in the merge commit: the
stable release notes include them, and the next preparation adds them to this
version's section. Review and merge that PR. Its exact main merge commit is
the stable candidate, and its merge authorizes publication once all gates pass.
That commit produces no beta. Subsequent main commits target 0.1.3-beta.N.

A pending stable request holds later betas across build failures, reruns, missed
events and restarts. Later merges never cancel or silently change its candidate.
Its main CI is retried like its build: in beta/all mode the publisher reruns failed
or timed-out CI jobs on the stable source up to three total attempts. After that,
or for a cancelled CI run, the publisher fails with `Stable CI is blocked` and the
rerun command instead of waiting silently.
After automatic retries are exhausted, rerun failed jobs when the source is sound.
For a source fix, merge it and request an explicit recovery PR for the same
unpublished version:

```sh
bun run release:prepare --stable 0.1.2 --recover <failed-request-uuid>
```

The recovery PR has a new UUID and `supersedes` the failed request. It folds any
changelog fragments that landed since the failed preparation into the same
version's section. Its merge pins a new commit. Published versions, tags and assets are never replaced. Dependency,
signature, hash, upgrade, missing certification and expired-artifact failures block
publication. Missing artifacts require explicit recovery, not an implicit rebuild.
Once publication has reserved a version (its draft, which records the exact source
commit, or its immutable tag), resume that exact candidate's publication; a recovery PR
cannot move the reservation to another source. Preparation refuses a version that a
draft or tag already reserves.

To abandon a pending request, open an explicit withdrawal PR:

```sh
bun run release:prepare --withdraw <request-uuid> --reason "Abandon this release"
```

Withdrawals retain the original history, remove the request and its recovery lineage
from the publication queue, and restore package versions to the remaining stable
base. An invalid or deleted historical intent can be acknowledged by its exact
commit SHA instead; comma-separated targets are supported. Reverting an intent
never repins a previously seen UUID. A reserved tag remains immutable; after
abandoning it (or an unpublished draft), prepare a higher unused stable version. Required static CI checks
the PR merge result, package versions and pending-request constraints. Require
CODEOWNERS review and up-to-date `CI result` checks for intent edits.

Stable releases become **Latest**. Betas are prereleases and never become Latest.
Global version ordering is enforced across both channels; stable clients retain
stable preferences, beta clients retain beta preferences, and no path downgrades.

### Is anything stuck?

`bun run release:status` prints a read-only health report from the GitHub API (it needs an
authenticated `gh`; drafts are only visible with push access, and the report says when they are
hidden). It covers:

- the latest beta and stable, and the main commits since the newest release;
- a stall, by the publisher's own rule: the oldest main commit that should ship (acceptance-only
  commits never do) has waited longer than `RELEASE_STALL_MINUTES` (180 by default);
- publisher runs in the last 24 hours, judged by the newest finished run;
- the main CI red streak and jobs waiting over an hour in any unfinished main run (runner
  saturation);
- drafts older than 24 hours, odd `v*` releases, and bare `v*` tags that can capture beta update
  checks, including a draft's tag;
- open release PRs from the release App, flagging any with auto-merge on.

`--json` prints the same data. The exit code is 0 when healthy, 1 when something needs attention
(including a fact the report could not read), 2 when stalled, and 3 when the report itself failed.
A stable request held in beta mode can show as a stall here, while the publisher waits for all
mode.

For a periodic check, create a scheduled task (**Scheduled → New task**) on this project with
the schedule `0 */3 * * *` and this report-only prompt:

```text
Run `bun run release:status`. If it exits 0, settle this thread without comment. Otherwise
diagnose each problem it lists using docs/release.md and report what you find and what a
maintainer should do. Do not cancel, rerun or dispatch workflows, change releases or tags, or
merge or enable auto-merge on any PR.
```

## Pipeline and evidence

- `release.yml` plans the version and builds four desktops (macOS arm64/x64, Linux
  x64 and Windows x64) and five native CLI archives. It starts alongside main CI.
  It uses pinned runtimes, Bun/Electron/builder caches and the Windows Rust cache.
  Every main merge starts its candidate, including signing and notarization.
  The independent release coordinator stops unfinished obsolete betas only after
  a newer main source passes every required CI job. Stable requests, version-tagged
  sources and active upgrade proofs remain protected. Sources of abandoned tagless
  drafts are not: a draft exists only after its build completed. A publisher records
  when selection finishes, including an explicit no-candidate marker while a
  newer build is pending. Selected builds are normally already complete; the
  lease additionally protects a rerun of that build while publication continues.
  Unrelated obsolete betas can stop after selection. Missing markers fail closed.
  Cancellation runs only in beta/all mode; shadow or an unset mode disables it.
  Stable builds are never cancelled by a later merge.
- macOS packages are signed/notarized. The final mounted DMG passes codesign,
  stapler, Gatekeeper and the bundled Claude SDK spawn check on its native runner.
- Every native CLI archive passes clean-PATH runtime/server/backup smoke, a real
  isolated HTTPS installation, and a supervised update from the published stable
  CLI baseline. The loopback feed trusts a private test certificate; TLS checking
  stays enabled. No machine-wide service or user installation is touched.
- Windows published-client upgrade checks begin immediately after the Windows
  installer finishes. Stable candidates test stable and beta preferences on fresh
  runners. Synthetic failure/recovery checks reuse the compiled Windows bundles
  in separate fixture staging directories and preserve shipping artifacts.
- Component receipts bind the source SHA, version, run/attempt, native toolchain
  and runner image to each file's size and SHA-256. The candidate manifest binds
  those receipts to immutable Actions artifact IDs and ZIP digests. Failed-job
  reruns can retain successful components from earlier attempts of the same run.
  `f5-release-qualification.json` records the actual publication baselines and
  upgrade proof key/run/attempt separately from the original candidate provenance.
- `release-publish.yml` reconciles on CI/candidate/upgrade completion and every
  ten minutes. A shared concurrency group serializes both channels; selection
  comes from first-parent history and stable intent, not event arrival order.
  Required jobs and matrix variants are derived from that SHA's CI result.
- The publisher validates trusted repository/workflow identities and downloads
  platform artifacts directly. It merges updater/CLI manifests, generates
  checksums and verifies the exact asset set. There is no intermediate release
  bundle upload. `f5-release-candidate.json` is published with the checksums so
  provenance remains available after Actions artifact retention expires.
- Changed published Windows or CLI baselines dispatch `release-upgrade.yml`
  against existing candidate artifacts. Only affected upgrade checks rerun; no
  shipping artifact is rebuilt. The proof binds the candidate run/attempt and
  baseline fingerprint.
- Publication refuses a leftover tag at another commit, creates a tagless draft whose
  `target_commitish` is the exact source SHA, uploads only missing assets, verifies
  uploaded sizes and API SHA-256 digests and preserves the existing provider
  certification policy. Only after every gate passes does it create the exact-SHA tag,
  immediately followed by undrafting. `releases.atom` lists bare tags, so a tag on an
  abandoned draft would capture every beta update check; only admins can delete `v*`
  tags. Desktop beta checks also skip feed entries whose channel files return 404. A matching complete published release is
  success on retry. Mismatched existing assets block rather than overwrite.
  A retry can remove an expected incomplete `starter` upload from its matching
  draft before uploading it again. Complete assets and public releases are never
  removed or replaced.
- Draft creation uses the REST response's release ID, without relying on an
  immediately consistent release listing. An ambiguous creation response gets
  one discovery attempt after five seconds, never a blind repeated POST.
  Downloads and uploads use at most three workers each; failures stop new work
  and drain active transfers. Uploads and promotion use the validated release ID.
- Main CI ends with its required validation result. Status issue reporting runs
  independently after trusted main push CI completion, rejecting stale SHAs and
  attempts inside a separate serialized reporting job. Pending reports queue
  without cancelling one another; their runner queue cannot delay release eligibility.
- A missing macOS signing timestamp gets one retry after five seconds against
  the same compiled app. Certificate, entitlement and verification failures do
  not retry. Signing retries are included in component receipts; all signing,
  notarization and mounted-DMG gates still apply.
- Public checks verify all installer/CLI download URLs, update manifests, candidate
  provenance, the Atom feed, and stable Latest aliases. Transient public/dependency
  failures retry once locally. Persistent failures remain visible for rerun.
  Published retries use public provenance/checksums and API asset digests, so
  expiring Actions artifacts do not break verification or trigger downloads of
  the original multi-gigabyte components.
- `release-summary.json` records source/version, build run/attempt, merge-to-public
  and candidate durations, retries and artifact reuse. Shadow verification is
  memoized by candidate/baseline identities plus a content hash of publisher
  tooling, dependencies and certification inputs. Unrelated main merges do not
  invalidate that verification. Reconciliation qualifies the newest passing
  source only; a stable barrier qualifies only its pinned source. Failed build
  and upgrade-proof runs fail reconciliation visibly.

The desktop profile and asset contract remain in `scripts/lib/release-profile.ts`.
`release-profile.json` currently ships `all`. Once any public Mac/Linux feed
exists, neither preparation nor publication may revert to Windows-only.

Publication checks that every certifying integration record's evidence commit is in
the candidate's history, before the draft is created and again after uploads, before
the tag is created.
Per-build operator acceptance is not required: a certified record ships in every build
that embeds it, and its runtime checks (signatures, identity, inventory digest) still
close the integration when anything drifts. The mounted runtime smoke is not
authenticated provider or physical-input evidence.

The acceptance checklist remains available for a manual check of a candidate DMG:

```sh
bun run integrations:accept --integration codex-chrome --candidate-run <run-id> --artifact <candidate.dmg>
```

Its report under `docs/computer-certification/acceptance-*.json` is informational;
such evidence-only commits do not supersede the current candidate.
See [agent-browser.md](agent-browser.md) for certification procedures.

## One-time maintainer setup

Repository security and credentials are maintained by a human. These settings
must be completed before enabling publication:

1. Install a dedicated GitHub App on **this repository only**, with Contents,
   Pull requests, Actions and Workflows write permissions. Create a `release-publish`
   environment restricted to `main`, without per-run approval. Set environment
   variable `F5_RELEASE_APP_ID` and environment secret `F5_RELEASE_APP_PRIVATE_KEY`
   there. Never keep a repository- or organization-scoped copy of the key.
   Both preparation and publication jobs declare this environment.
   Preparation requests Contents/Pull requests write; publication requests
   Contents/Actions write, plus Workflows write only when the leased candidate is
   stable (`candidate_kind`). Each token lists its permissions explicitly, because a
   token without `permission-*` inputs receives everything the installation holds.
   App-authored preparation PRs start normal CI without the extra approval needed
   by token-authored PRs.

   Why stable runs request Workflows write: a stable source stays pinned to its merge
   commit while main moves on. Creating the `v0.1.15` draft at its merge commit
   returned "Resource not accessible by integration" (403) twice after main had
   changed workflow files; every draft that succeeded was created at main's tip.
   Creating a `v*` tag at an older commit does not need it (`v0.1.15-beta.60` was
   tagged behind workflow changes), so this is a working hypothesis, not a documented
   GitHub rule. A refused draft logs `Draft creation response:` with
   `X-Accepted-GitHub-Permissions`. If that header does not list workflows, remove the
   permission from the workflow and the App and follow the header instead.

   Change App permissions in this order: grant the permission in the App settings,
   accept it on the repository installation, then merge the workflow that requests it.
   `create-github-app-token` fails when a requested permission is not accepted, and
   that stops every publisher run with a candidate, betas included. Removing a
   permission works the other way round: merge first, then revoke it in the App,
   because reverting the workflow leaves the installation's grant in place.

2. Permit that App to **create** `v*` tags. Keep independent rules forbidding tag
   updates/deletion, and retain release immutability. Do not give the App a blanket
   bypass of update/delete restrictions. Publishing never needs main write access.
3. Configure the `release` signing environment to allow trusted `main` automation
   without per-run approval. Do not allow PR or fork refs. Keep signing credentials
   there; the read-only candidate jobs never receive publication credentials.
4. Keep Apple secrets `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (p8
   contents), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`. Missing values fail signed
   Mac packaging. The temporary p8 file is removed after packaging.
5. Windows candidates are signed when all seven release-environment **secrets**
   exist: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`,
   `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`, `AZURE_TRUSTED_SIGNING_ENDPOINT`,
   `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME` and
   `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`. Store all seven as secrets; a value saved
   as a variable is treated as missing. Missing, empty or partial values fail
   packaging unless the bridge below applies. The packaging job then checks the
   installer’s Authenticode signature and publisher.
   `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` is embedded as the updater's
   `publisherName`, and a mismatch makes those installs reject every later update.
   Set it to the certificate's full Subject DN, which also pins the O, L, S and C
   fields; the exact CN alone is accepted, but electron-updater warns on it. Decide
   before the first signed release: installs keep the embedded value.
   Until signing is provisioned, the variable `F5_WINDOWS_ALLOW_UNSIGNED=true`
   builds the installer unsigned with a warning. It applies only while none of the
   seven secrets exists; packaging fails if the variable is still set once any of
   them is added. GitHub resolves the variable from the release environment, then
   the repository, then the organization, so delete it at every scope in the same
   sitting, and check every scope when disabling the bridge early. Signed installs
   reject unsigned updates, so never re-enable it after a signed Windows release.
   Packaging cannot see past releases; only `windows-published-upgrade` from a
   signed baseline catches that mistake, so keep the latest signed release in its
   matrix.
6. Set `F5_RELEASE_AUTOMATION_MODE` to `shadow` (also the default when unset).
   Keep scheduled workflows enabled; GitHub may disable them after inactivity.

App setup follows [GitHub token rules](https://docs.github.com/en/actions/concepts/security/github_token).
Publication does not depend on [concurrency dispatch ordering](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).

## Rollout and recovery qualification

Keep existing public releases untouched throughout rollout.

1. Pass formatting, lint, typecheck, full tests, upstream ledger validation and
   actionlint. Merge the workflow changes with shadow mode retained.
2. Let main CI and the signed, native cross-platform candidate finish. Require a
   successful shadow publisher summary, component receipts, mounted-DMG checks,
   all five installed CLI checks and both Windows qualification paths. Record
   observed queue/build/validation timings; **20–25 minutes is a target, not a
   measured result of local checks**.
3. Enable `beta` mode after that successful hosted rehearsal. Confirm that a
   routine main merge publishes without action, a duplicate publisher dispatch
   changes no assets, and out-of-order candidate completion does not publish a
   superseded beta.
4. Exercise a stable preparation PR in `all` mode. Verify the stable barrier
   while a later main merge completes, then stable Latest and beta preference
   retention. Verify a failed stable request remains held until explicit recovery.
5. Use isolated fixture uploads to exercise interruption/retry, checking that
   existing asset IDs/digests stay unchanged. Exercise stale-baseline requalification
   against existing artifacts and expired/corrupt artifact rejection in fixtures.
   Do not inject deliberate failures into production releases.

To retry publication, rerun/dispatch **Release publisher**. To retry a failed
upgrade-only qualification, rerun its failed jobs; reconciliation reuses its proof.
For a corrupt or mismatching uploaded asset, stop and investigate: automation
never deletes or replaces complete assets or assets in public releases. Only
recognized incomplete `starter` uploads in a matching draft can be removed
automatically for retry. An administrator handles other destructive cleanup.
A failed public availability check can be retried after publication without
replacing or rebuilding the release.

Manual UI acceptance for import, accessibility permissions, SmartScreen/Smart App
Control, macOS Squirrel staging and AppImage behavior remains useful for product
changes, but routine releases do not depend on laptop commands or an agent polling CI.

### Finish the production rollout

After merging release hardening, keep `beta` mode and require the merge's beta
and the next legitimate main merge to publish through completion events without
manual dispatch. Supersession may skip version numbers. Verify provenance,
public feeds/downloads and stable Latest, then safely dispatch a duplicate
publisher and confirm asset IDs/digests remain unchanged.

Deliberate failure injection belongs only in fixture tests. The hosted workspace
suite runs the local-HTTP release rehearsal on Linux/macOS: real archive hashing,
reconciliation, assembly and resumable upload logic, with fixture GitHub responses,
no production token and external network requests rejected. Additional fixtures
cover cancellation protections, ordering, stable recovery, changed baselines,
expired/corrupt artifacts and timestamp retry limits.

Once unattended beta validation passes, run `bun run release:prepare --stable 0.1.2`.
Review changelog/scope and green PR CI, confirm no unrelated pending request,
then enable `all` before the maintainer merges that preparation PR. Its exact
merge SHA is built once as stable; it is not a retag or byte-identical promotion
of the preceding beta. Verify immutable stable assets, Latest, both Windows
preferences, all CLI upgrades and mandatory certification. Subsequent main
merges produce `0.1.3-beta.N`; stale baselines requalify retained artifacts only.

After three routine beta publications, measure from the hardening merge SHA:

```sh
bun run release:performance --since <hardening-main-merge-sha>
```

This reads successful event/schedule-triggered publisher summaries and independently
checks public release identities/timestamps. It records the first three distinct
beta releases in beta or all mode, excluding stable releases and manual dispatches,
and reports median merge-to-public
against 1,500 seconds, including queues. Missing/expired evidence blocks the
report; fewer than three samples remains pending. Missed targets leave the
performance milestone open with a capacity/critical-path follow-up, without
changing runners or weakening qualification.

Summary schema v2 retains existing fields and adds outcome, component artifact
IDs/attempts/signing retries, reused completed uploads, phase durations and
transient retries, including waiting/blocked/failed runs. Parallel phase intervals
are counted once. Per-job queue estimates use first-step start minus dependency
completion; unresolved dependencies are null. The candidate/CI queue fields
report the largest known individual job queue, not a sum; the publication field
is eligibility-to-reconciliation delay. Timing API/parse failures record null
measurements and diagnostics without invalidating verified publication or shadow
memoization. Summary retention is 90 days.

## TestFlight

**Upload iOS build to TestFlight** (`.github/workflows/release-mobile-ios.yml`) reconciles
the iPhone app with published host betas. Each run first plans on Ubuntu. It selects the
newest published `v*-beta.N` prerelease whose tag commit is on `main`. Drafts, stable
releases and tags outside `main` are ignored. The run then does one of three things:

- **none**: the beta is already distributed, or nothing that affects the iPhone binary
  changed since the last distributed beta. The paths are `apps/mobile`, `packages/contracts`,
  `packages/shared`, `patches`, `bun.lock`, the root `package.json`, the app icon, the setup
  action and the TestFlight pipeline itself. Server changes, including the mobile API, do
  not rebuild the app.
- **build**: the `xcode-27` job archives the tagged commit with build number
  `github.run_number` and uploads it. Xcode's automatic build numbering is off, so the
  uploaded number matches. Then the Ubuntu job distributes it.
- **distribute**: an earlier run uploaded this beta but did not finish distributing it. The
  run distributes that build without uploading again.

Distribution waits up to 30 minutes for Apple to process the build. It fails if the build
reports non-exempt encryption. It checks that `ASC_BETA_GROUP_ID` is an internal group of
the F5 app. If the build is not already a member, it adds it once and reads the membership
back. It then waits up to 10 minutes for the build to reach `IN_BETA_TESTING`, which means
internal testers can install it. Every job writes the host tag, commit, iOS version and
result to the run summary.

The What to Test note (host tag and short SHA) is best-effort. If Apple refuses it,
distribution still succeeds, and the run summary shows a warning and "not set". Check the
summary or the note in App Store Connect.

Progress is recorded in 90-day artifacts:

- `testflight-uploaded-<tag>` and `testflight-distributed-<tag>` record progress. The
  uploaded receipt's run number is the build number. When no distributed receipt remains,
  the next eligible beta builds once.
- `testflight-failed-<tag>` marks a run whose upload or distribution failed. Scheduled runs
  skip that tag until a newer beta is published or someone runs the workflow manually, so a
  persistent signing, Apple or configuration problem does not rebuild every 30 minutes.
- `testflight-planned-<tag>` is kept inside each run. A full rerun reuses that tag, because
  the rerun keeps the run number and therefore the build number of the earlier attempt.

Only artifacts from this workflow's runs on `main` count.

A 30-minute cron and manual dispatch start the same planner, and runs are queued one at a
time, so a cron tick never replaces a pending dispatch. There is no release trigger: a
release run executes on the tag's ref, and releases published with `github.token` emit no
event. Every job requires `github.ref == 'refs/heads/main'`, so signing credentials only run
with pipeline scripts from `main`. Cron runs require the repository variable
`F5_TESTFLIGHT_AUTOMATION=on`. Manual dispatch always runs. Set the variable to `off` to
stop automatic builds.

One-time setup:

- In the `testflight` environment, set the variable `ASC_BETA_GROUP_ID` to the ID of the
  internal **F5 M0** group. It is the last path segment of the group's URL in App Store
  Connect. The existing `ASC_*` key needs the App Manager or Admin role.
- Limit the `testflight` environment's deployment branches to `main`, so a modified
  workflow on another branch cannot reach the signing credentials.

Recovery:

- If upload or distribution failed, use **Re-run failed jobs** or **Re-run all jobs**. A
  rerun keeps the run number and the planned tag, so the upload job finds the existing build
  and skips the archive. Distribution treats existing membership as success.
- To build or distribute a specific beta, dispatch the workflow with its tag. A dispatched
  tag builds even when no iPhone files changed, unless it is already uploaded or
  distributed. Manual runs ignore failure receipts.
- If Apple rejects a build (`FAILED` or `INVALID`), its build number cannot be reused.
  Dispatch with the tag and **force_build**, which uploads it again with the new run's
  number.

Rollout: keep the variable `off` and dispatch with the latest published beta. Confirm the
build shows **Testing** in **F5 M0** with its What to Test note, that both receipts exist,
and that rerunning `distribute` succeeds without changes. Note whether F5 M0 has access to
all builds and whether the membership read-back passed for it. Also confirm the uploaded
build number equals the run number. Then set the variable to `on`. Physical iPhone
acceptance stays manual.

## Build and validate CLI archives

The user guide for the standalone CLI is [Standalone F5 CLI](user/standalone-cli.md). Use a matching native runner and Node **26.10.0** for each target:

```sh
bun run dist:cli:archive --target darwin-arm64 --node /path/to/node
bun run test:cli-smoke release-cli/f5-0.0.10-darwin-arm64.tar.gz release-cli/f5-0.0.10-darwin-arm64.json
bun run dist:cli:manifest release-cli/f5-cli-release.json release-cli/f5-0.0.10-{darwin-arm64,linux-x64,linux-arm64,win32-x64,win32-arm64}.json
```

`--output PATH` selects an artifact directory; `--skip-build` uses existing server web assets. The script bundles the standalone server, builds a SEA with snapshots/code cache disabled, pins native dependency roots and transitive overrides to the repository lockfile, resolves with scripts disabled, verifies every resulting package version and integrity against that lock, then installs with `--frozen-lockfile`, and emits an archive plus its manifest fragment. It rejects unsupported and cross-architecture native builds. A universal macOS Node is thinned to arm64 before injection. macOS artifacts are ad hoc signed for local execution; public distribution signing/notarization is a separate release workflow. Desktop's narrow ASAR unpack policy is unchanged.

The merge script requires all five targets and matching versions. Packaging scripts
never publish or change repository settings; the separate trusted publisher owns publication.

The packaged Claude runtime check runs the bundled server's `claude-runtime-smoke.mjs` through Electron with `ELECTRON_RUN_AS_NODE=1`. Windows and Linux run it from `afterPack`; signed macOS builds run it after signing and before notarization. It checks CLI discovery and SDK initialization using a disposable home without a prompt or account credentials. macOS/Linux use F5's process-group wrapper; Windows uses the SDK's native spawn. The check rejects virtual ASAR executable paths, and native Claude platform packages are explicitly unpacked. A failed or timed-out smoke check blocks release packaging.

Linux's `afterPack` hook then removes group and other write access from the packed app before `.deb` or AppImage creation, preserving executable and special mode bits without following symlinks.

Validation in the CLI PR: macOS arm64 archive build and smoke with a disposable home and restricted PATH; native PTY and native file search; update rollback after a failing migration; interrupted trial/restoration and durable-commit recovery; architecture rejection; required workspace and real-Git checks. Packaged Windows/Linux and clean-machine VM smoke runs remain release gates and are not certified by a macOS-only run.

The real archive integration test can also run on each release runner with `F5_CLI_SMOKE_ARCHIVE` and `F5_CLI_SMOKE_MANIFEST` set, using `bun run --cwd apps/server test:file integration/standaloneArchive.integration.test.ts`. It stages the archive, preflights the stable launcher, verifies that a prepared trial has no HTTP listener, rejects an activation message for another update ID, and checks the correlated bootstrap after activation. It also starts the installed stable service launcher, verifies that malformed update metadata is quarantined without stopping the server, and checks graceful shutdown. It uses a disposable state directory and leaves the user profile untouched.

### Standalone update internals

`update` stages and verifies the same-architecture release and queues a unique update ID. It does not replace a running executable or run npm. The stable built-in-only launcher preflights the candidate, stops the old child, and snapshots SQLite main/WAL/SHM. The trial completes migrations and service acquisition before reporting prepared. Background workers and HTTP activation wait for the launcher to durably commit the new version. Failure before the durable commit stops the trial, restores the snapshot, and restarts the old runtime. After the commit, recovery always rolls forward and preserves the new database, including activation and journal-cleanup failures.

`current.json`, `pending.json`, `handoff.json`, and `outcome.json` record the handoff. The journal records the canonical database path and rejects recovery with another `--state-dir`. An incomplete snapshot or a live previous child blocks recovery. The child exits when its launcher's IPC channel disappears. Reconnect bootstrap carries the update ID, terminal outcome, and actual version; the UI reports success or rollback from those fields, never from a connection opening alone.

Installer archives are downloaded with bounded size/time, checked against exact byte length and SHA-256, inspected for traversal and links, then staged into immutable version directories. Native PTY/search, version, architecture, and launcher protocol are checked before use. A launcher owns the default profile of its explicit state directory; it rejects `--profile` overrides and validates the actual database path before migrations.

## Signing hardening and remaining backend limitation

Signed macOS builds use JIT plus Apple Events only for the main application, JIT only for Electron child processes, and an empty entitlement set for the Swift computer helper. On arm64, the bundled Lima `limactl` (Linux VM profiles) is signed with hardened runtime and only `com.apple.security.virtualization`; after signing, the build fails unless `limactl` passes `codesign --verify`, carries the runtime flag and the entitlement, and the Linux guest agent and templates are present. Library validation and unsigned executable memory exemptions are removed. Packaging disables `NODE_OPTIONS` and CLI inspector fuses and enables ASAR integrity validation on macOS/Windows with ASAR-only application loading. The native helper and Lima ship only under `Resources`, never also inside `app.asar`.

The arm64 app also pins the linux-arm64 CLI archive of its own release run for Linux VM profiles, which download it on first use (see [vm-profiles.md](vm-profiles.md)). That archive is built by its own job, `cli-linux-arm64` (the other targets stay in the `cli` matrix; both run `release-cli.yml`), and `mac-desktop` waits only for it. The job uploads its manifest as `vm-backend-manifest-attempt-<n>` before its receipt, and the package job pins the latest attempt's (`scripts/select-vm-backend-manifest.ts`), which is the archive the candidate publishes; a test holds that upload order. A versioned arm64 build without `--vm-backend-manifest` (or `F5_VM_BACKEND_MANIFEST`) fails, as does a manifest for another version or URL. Re-running `cli-linux-arm64` re-runs `mac-desktop` with it, since it depends on it; a pin that still ended up stale only refuses VM profiles, because the app checks the downloaded digest.

`RunAsNode` remains enabled because the backend currently re-executes the bundled Electron binary through the macOS GUI-denial sandbox and uses Node IPC. These fuse changes do **not** eliminate the risk of another local process launching that signed binary with arbitrary Node code. Before treating the first signed release as hardened against that threat, migrate the backend to a separately signed minimal Node helper or a utility process with equivalent kernel GUI isolation, preserve the computer-host IPC authentication, disable `RunAsNode`, and rehearse backend/session restarts and native modules. Do not substitute an unsandboxed utility process merely to disable a fuse. This architectural follow-up is not implemented by this PR.
