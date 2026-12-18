# Contributing

F5 is maintained by one person and the coding agents they run. We are not actively
accepting outside contributions: review time is the bottleneck, not ideas or code. Bug
reports in issues are welcome. A PR from outside may be closed without review.

Most changes here are written by agents inside F5. The rules below apply to them and to
anyone else who opens a PR.

## Fix one problem

A PR fixes one bug or adds one small, focused piece of behavior. Include every change that
fix needs across contracts, server, clients, tests and docs. Cleanup, refactors and a second
fix go in their own PRs.

Feature work lands as a stack of PRs of about 400 effective changed lines or fewer (tests
excluded). Each PR is mergeable and green on its own, and unfinished user-facing surfaces
stay unreachable until the last PR wires them in. The `size:*` label on every PR shows
where it stands; a `size:XL` or `size:XXL` PR needs a human review before it can merge.

## Show that it works

Say how you found the bug (or what the change does), how you checked it, and what you saw.
"Tests pass" is not evidence.

UI changes need before and after screenshots. Add a short video when the change is about
motion, timing or interaction. Upload them to the PR; do not commit them.

## Verify what you changed; CI runs the rest

```sh
bun run check:changed
```

It formats, lints and typechecks the files and packages your branch changed (plus the
packages that depend on them), runs the Vitest unit tests related to those files in those
packages, and runs the protocol-compatibility check when `packages/contracts` changes. Add
targeted tests for the change and run them with `node node_modules/vitest/vitest.mjs run
<files>` from the owning package.

CI owns the full suite (`test:full`, browser, Windows and macOS). Run
`bun run test:server:git:extended` locally only when you change Git code
(`apps/server/src/git/`, `apps/server/src/checkpointing/` or `packages/shared/src/git*`).

## Review and merge

CodeRabbit reviews every ready PR to `main` (`.coderabbit.yaml`). The `Review gate` status
passes once CodeRabbit has reviewed the head commit without requesting changes and every
thread it opened is resolved. Answer each finding: fix it, or reply with the reason it does
not apply, then resolve the thread. Release PRs, PRs from forks, dependency-only PRs and PRs
of 500 or more effective changed lines pass only with the `review:human` label, added by the
maintainer after reading the diff; a push after that makes the label stale. Once `main`
requires `Review gate` and `Changelog`, PRs merge by auto-merge when those and `CI result`
pass. See [docs/ci.md](docs/ci.md#review-gate).

## Changelog entries

The required `Changelog` check fails a PR that changes shipped code without adding a
changelog fragment: a new file `changes/<category>/<slug>.md` holding one or more `- `
bullets, where the category is `added`, `changed`, `performance`, `deprecated`,
`removed`, `fixed` or `security` (see [`changes/README.md`](changes/README.md)).
Describe the change the way a user would notice it. Releases publish these notes, so a
missing entry means a separate notes PR at release time. Editing an existing fragment
does not count as a new entry.

Each PR adds its own file, so entries never conflict between parallel PRs. Do not add
bullets to `CHANGELOG.md`; release preparation moves the fragments into it. A new
bullet under `## [Unreleased]` still passes for PRs opened before fragments, with a
warning. The check fails, even with the `no-changelog` label, when a file under
`changes/` has the wrong path or content, since it would break release preparation.

The check passes without an entry when:

- the PR has the `no-changelog` label (use it for refactors, CI, and tooling users never see);
- every changed file is `CHANGELOG.md`, a Markdown file, under `docs/`, `.github/`,
  `upstream/`, `apps/*/integration/` or a `testUtils/` folder, a
  `*.test.{ts,tsx,js,mjs,cjs}`, `*.testkit.ts` or `*.browser.tsx` file, or a CI or
  check script (`scripts/ci-*`, `check-*`, `audit-*`, `refresh-ci-*`, `fixtures/`,
  `computer-certification/`, `lib/ci-*`, `lib/performance/`). Other scripts can feed what
  users install, so they still need an entry; or
- it comes from this repository's automation: a `dependabot/` branch opened by
  Dependabot, a `release/prepare-` branch opened by the release app, or an
  `f5/upstream-ledger-` branch.

Adding or removing the label reruns the check without a new push.

## Running the full test suite

CI runs it on every pull request; run it yourself only when asked or when you change test
infrastructure.

Install the locked dependency tree before testing; a stale `node_modules` can hold an
older Claude SDK than the one pinned, and the SDK contract probes fail fast when it does:

```sh
bun install --frozen-lockfile
env -i PATH="$PATH" HOME="$HOME" bun run test:full
```

`env -i` matters when you run tests from inside an F5 session: profile variables such as
`F5_PROFILE_ISOLATED` and `CLAUDE_*` leak into direct vitest runs and change server
behavior under test. `test:full` includes the extended Git matrix.

## Harness version bumps

Pin runtime versions; do not certify floating latest. Before merging a Claude SDK or
Codex app-server bump:

- Run `bun run sdk:audit`, `bun run protocol:audit:baseline`, and
  `bun run protocol:audit:requests:baseline`; classify every new message/discriminator
  and review deprecated SDK references.
- Run `bun run --cwd apps/server test:claude:live` with authenticated Claude credentials.
  Report missing credentials as unverified, never as a passing live check.
- Run the Codex rewind matrix: 0.144.3 smoke, 0.147 rollback, 0.156 legacy-history fork,
  and the current audited baseline new-history revert, each followed by a model turn.
  Preserve executable overrides and use isolated provider homes. `apps/server/scripts/certify-codex-rewind.ts` runs
  the model-backed manager check; `F5_CODEX_RESUME_BINARY` selects the legacy-history
  upgrade leg. Run the native startup smoke too.
- Run `bun fmt`, `bun lint`, `bun typecheck`, and `bun run test:full`.
- Update `docs/providers/claude.md` and `docs/providers/codex.md` with versions, source
  revisions, spike outcomes and any unverified checks. Apply the wire-version policy
  when decoded browser shapes change.

The source inventory covers Claude SDK 0.2.113–0.3.351 and Codex 0.89.0–0.178.0.
The [release index](docs/reviews/harness-release-index.md) identifies grouped entries
that still need individual review. Earlier
versions are checked only for a specifically retained behavior, and recorded explicitly.
Release 0 keeps the browser queue contract and wire protocol unchanged; submission
provenance is stamped and stored solely on the server.

## CI and dependency maintenance

See [docs/ci.md](docs/ci.md) for the parallel jobs and the single `CI result` gate.
Dependabot opens reviewed updates, without automatic merges. Runtime and provider
harness upgrades stay manual and follow the audit procedure above, including Muse
protocol auditing (`bun run protocol:audit:muse`) when its SDK changes. Codex protocol
manifest pins are source constants and also stay manual.

MSW worker regeneration is explicit so frozen installs leave tracked files unchanged.
When upgrading MSW, run `node apps/web/node_modules/msw/cli/index.js init apps/web/public --no-save`, then
`bun fmt`, and commit the generated worker with the dependency update. The worker
install test rejects a version mismatch so an MSW upgrade cannot silently keep an
outdated worker.
