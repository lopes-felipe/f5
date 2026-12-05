# AGENTS.md

## Delivery Contract

- Implementing an approved plan, or fixing a bug the user asked you to fix, means shipping it:
  commit, push with `git push --no-verify`, open the PR (`pull_request_create`), enable auto-merge
  where allowed (see "Git and GitHub Command Policy") and watch it (see "Pull Request Babysitting"), and keep going until CI is green and every review
  comment is answered. Never ask whether to commit, push or open the PR; the request already
  authorizes it.
- Run every phase of a phased or multi-PR plan in one go, stacking branches when phases depend on
  each other ([stacked PRs](docs/agents/stacked-prs.md)). Do not stop between phases to ask whether
  to continue.
- Ask only for: a destructive Git operation, a secret, a product choice the plan left open, or a
  step that must run outside F5 ([host commands](docs/agents/host-commands.md)). Otherwise make the
  reasonable call, say what you chose, and continue.
- End every turn that created or changed a PR with the PR links.
- Before starting, and again before opening a PR, check open PRs for overlap
  ([parallel work](docs/agents/parallel-work.md)). UI changes ship with screenshots
  ([UI changes](docs/agents/ui-changes.md)).
- Runbooks for pushes, CI failures, stacks, releases and host-only commands live in
  [`docs/agents/`](docs/agents/README.md). Use them instead of asking the user.

## Task Completion Requirements

- A task is done when `bun run check:changed` passes and the change has targeted tests that you ran (`node node_modules/vitest/vitest.mjs run <files>` from the owning package). `check:changed` formats, lints, typechecks and runs related tests for what your branch changed; see `docs/ci.md`.
- CI owns the full suite. Do not run repo-wide checks (`bun fmt` over everything, `bun run test`, `bun run test:full`, browser or platform suites) unless the user asks, you are changing test infrastructure, or a documented procedure requires them (such as the Claude SDK bump in `CONTRIBUTING.md`). Run `bun run test:server:git:extended` when you change `apps/server/src/git/`, `apps/server/src/checkpointing/` or `packages/shared/src/git*`.
- NEVER run `bun test`. Always use `bun run test`, `bun run test:full` or Vitest directly.
- When a PR touches `upstream/`, `bun run upstream-ports:check` must pass. Upstream tracking is written only by F5's Upstream page through its ledger PRs; never hand-edit `upstream/intervals`, `upstream/legacy` or `upstream/topics`, and never mix them with code changes. Port PRs end every commit and the PR description with the `Upstream-Topic:` lines from the port prompt.
- Record each user-visible change as a new fragment file, `changes/<category>/<slug>.md`, holding `- ` bullets (see `changes/README.md`). Never add entries to `CHANGELOG.md` directly; release preparation folds the fragments in.

## One Problem per PR

- Fix one problem per PR. Include every change that fix needs across contracts, server, clients, tests and docs. Cleanup, refactors and a second fix go in their own PRs.
- Land feature work as a stack of PRs of about 400 effective changed lines or fewer (tests excluded). Each PR must be mergeable and green on its own. Keep unfinished user-facing surfaces unreachable until the last PR of the stack wires them in.
- PR body: the problem in a sentence or two, how you fixed it, and how you checked it. "Tests pass" is not evidence. UI changes need before/after screenshots uploaded to the PR, never committed.

## Hit Every Surface

The most common defect is a change that works on the path you tested and is missing everywhere else. Before calling a change done, walk this list and say which entries applied:

- **Entry points**: chat view, Settings, command palette and keybindings.
- **Clients**: web, desktop (Electron shell and IPC) and mobile.
- **Providers**: every adapter needs a decision (Codex, Claude, Cursor, OpenCode, Grok, Antigravity, Muse, Pi, custom ACP), even if it is "not supported here".
- **Contracts**: wire changes go in `packages/contracts` and respect the protocol window (`docs/protocol-compatibility.md`).
- **Reverse states**: every way in needs a way out and a way to see it.
- **Environments**: local and remote (SSH) projects, and multiple profiles.
- **Docs**: check whether the change makes existing guidance inaccurate.

## Ways to Hurt Yourself

1. **Writing to the live install.** The F5 instance you are running in keeps its real database and settings under `~/.f5` (profiles under `~/.f5/userdata-profiles/`). Tests destroyed a working database on 2026-11-02. Never start a server, run tests or open a database against it; tests and scripts use a temporary home (`scripts/lib/test-home.ts`).
2. **Killing by pattern.** Never `pkill -f`, `pgrep | kill` or kill a PID found by matching a name or path: your own agent and other F5 dev servers match too. Kill only a PID you captured when you spawned it.
3. **Tripping endpoint security.** See below.

### Endpoint Security Command Policy

Some machines run endpoint-security software (for example Cortex XDR) that terminates F5 and cuts
the network when an agent's commands look like an attack. Unless the task needs it, do not:

- list every process (`ps -ax`, `ps aux`, `pgrep`, `top`, `launchctl`); inspect one you started with `ps -p <pid>`;
- run, `strings` or `rg -a`/`grep -a` another vendor's executable (the bundled Claude binary, anything inside a `.app`); read its documentation, `--help` output or package metadata;
- read `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.claude`, `~/.codex`, `~/.gemini`, `~/.cursor` or keychains, and tests and code must use a temporary home instead of the real one;
- recursively delete outside your own worktree and the temporary directories.

The server setting `endpointSafeCommands` (Settings → Threads → Endpoint-safe commands, off by
default) enforces the same list for Claude, Cursor, Antigravity, Grok and custom ACP threads. A refused command is not a bug: use another approach.

## Claude Token Usage and Sub-agents

Claude must conserve token usage because sub-agents consume additional usage allowance and concurrent chats can exhaust shared limits quickly.

- Default to serial execution in the main conversation.
- Spawn sub-agents only when strictly necessary to complete the task reliably, or when the user explicitly requests delegation.
- Faster completion or independent subtasks alone do not justify spawning sub-agents. Perform routine exploration, implementation, review, and verification serially.
- When delegation is necessary, briefly explain why, use the minimum number of sub-agents, keep their tasks narrowly scoped, and avoid duplicate work.

## Git and GitHub Command Policy

The user grants standing authorization for non-destructive Git and GitHub mutations. When the user requests an allowed operation, or an allowed operation is required to complete an explicitly requested Git/GitHub workflow, agents must execute it instead of asking for confirmation, merely explaining the command, or asking the user to run it. The request itself is sufficient authorization.

Do not treat a command as destructive merely because it changes the working tree, index, local refs, a remote feature branch, or pull request metadata. Read-only commands and non-destructive mutations are allowed. Examples include:

- Staging explicit files with `git add`, including staging requested file deletions, and safely unstaging without discarding working-tree changes.
- Creating new commits with `git commit`, plus additive history operations such as merge, cherry-pick, and revert when requested.
- Creating, renaming, and switching/checking out branches when doing so will not overwrite local changes.
- Creating and applying stashes without dropping them.
- Fetching without pruning, pulling with `--ff-only`, and pushing normally to non-protected branches without force options or deletion refspecs. Always push with `--no-verify`; if a push fails or hangs, follow [push and sign](docs/agents/push-and-sign.md).
- Adding worktrees or remotes and making explicitly requested repository-local configuration changes.
- Creating or editing pull requests and issues, and posting pull request, review, or issue comments.

These examples are not an exhaustive allowlist. An operation is allowed when it preserves existing work and history, does not delete resources or refs, and does not bypass protections.

Agents must never run destructive Git or GitHub commands. If a destructive operation is needed, stop and ask the user to perform it. Prohibited operations include:

- Discarding local work or untracked files, including `git reset`, `git clean`, `git checkout -- <path>`, `git checkout -f`, and worktree-discarding uses of `git restore`.
- Rewriting history, including `git commit --amend`, `git rebase`, history-filtering commands, and reflog expiration or aggressive pruning.
- Force-pushing by any mechanism, deleting remote refs, using mirror pushes, or pushing directly to `main` or `master`.
- Deleting branches, tags, stashes, worktrees, remotes, repositories, releases, or comments.
- Merging or closing pull requests or issues, changing repository visibility, or modifying repository access, branch protection, secrets, or other security settings.

For commands with safe and destructive variants, use the safe variant rather than refusing the entire command family. For example, normal `git push` is allowed while force-push and ref deletion are prohibited; branch checkout is allowed while path checkout that discards changes is prohibited. Use targeted read-only checks to resolve uncertainty. Ask the user only when there is a concrete, unresolved risk that the operation would have a prohibited effect; generalized caution about mutation is not a reason to stop.

Exception to the merge prohibition: once `main` requires the `Review gate` and `Changelog` checks, enable auto-merge on a PR you opened with `gh pr merge --auto --squash <number>`. Check first with `gh api repos/{owner}/{repo}/rules/branches/main --jq '[.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context]'`; if either is missing, `--auto` would merge as soon as `CI result` passes, so leave merging to the user: babysit the PR until those checks pass and every thread is resolved, then tell the user it is ready to merge. Run it from your own shell so the merge is attributed to the user and main workflows still run. Enable it only on PRs whose base is `main`: a stacked PR based on another branch has no required checks and would merge at once, so enable it after the PR is retargeted to `main`. Never enable auto-merge on a release preparation PR (a `release/prepare-` branch, or any PR that changes `release-intent.json`), never add or remove the `review:human` label, and never merge directly. If your runtime context sets a `pr-review-merge` delivery policy and the `pull_request_ready` tool exists, merge through `pull_request_merge` with `auto: true` instead; it applies F5's merge gate.

## Pull Request Babysitting

After opening a PR (and enabling auto-merge when the rule above allows it), call `watch_pull_request` and end your turn; do not poll or sleep. With auto-merge, the PR merges itself once `CI result`, `Changelog` and `Review gate` pass. When it wakes you:

- Verify each CodeRabbit finding against the source. Fix real ones; for false positives, reply with the reason. Resolve the thread either way: `Review gate` waits for every CodeRabbit thread to be resolved. Resolving raises no workflow event, so if neither CodeRabbit's approval nor a push follows, re-evaluate it with `gh workflow run review-gate.yml -f pr=<number>`. If CodeRabbit requested changes in its review body rather than in threads, address those too.
- If `Review gate` reports that CodeRabbit is rate-limited, comment `@coderabbitai review` once the limit it states has reset. A PR of 500+ effective lines (`size:XL`) or a release PR waits for the maintainer's `review:human` label; tell the user instead of waiting.
- Address every other review comment too, including F5's posted code reviews and the user's own comments. Apply what you agree with, reply saying what changed, and resolve the thread. When you disagree with a person's comment, reply with the reason and leave the thread open; disable auto-merge on that PR (`gh pr merge --disable-auto <number>`) and tell the user, who decides.
- Fix failing checks caused by the change. Rerun a job only when it is a known flake (`docs/ci.md`, "Flaky tests"); see [CI failures](docs/agents/ci.md).
- On a merge conflict, merge `origin/main` (never rebase); after a base PR of a stack merges, follow [stacked PRs](docs/agents/stacked-prs.md).
- Stay quiet when nothing is new. Stop when the PR has merged or every check is green on the head commit.

## Project Snapshot

F5 is a desktop and web GUI for coding agents (Codex, Claude Code, Cursor, OpenCode, Grok, Antigravity, Muse Code, Pi, and custom ACP agents) with multi-model workflows. It is a fork of T3 Code. This repository is a VERY EARLY WIP. Proposing sweeping changes that improve long-term maintainability is encouraged.

## Core Priorities

1. Performance first.
2. Reliability first.
3. Keep behavior predictable under load and during failures (session restarts, reconnects, partial streams).

If a tradeoff is required, choose correctness and robustness over short-term convenience.

## Maintainability

Long term maintainability is a core priority. If you add new functionality, first check if there is shared logic that can be extracted to a separate module. Duplicate logic across multiple files is a code smell and should be avoided. Don't be afraid to change existing code. Don't take shortcuts by just adding local logic to solve a problem.

## Client Settings

- `apps/web/src/appSettings.ts` is the authoritative schema and persistence path for web-local settings.
- `packages/contracts/src/settings.ts` provides shared typing/defaults only; do not add web persistence fields to `ClientSettingsSchema`.
- Settings routing in `apps/web/src/hooks/useSettings.ts` must stay derived from the schema field keys. Never add a hand-maintained client/server key allowlist.

## Package Roles

- `apps/server`: Node.js WebSocket server. Hosts provider adapters (Codex app-server over JSON-RPC, Claude Agent SDK, ACP, OpenCode, MSP), serves the React web app, and manages provider sessions.
- `apps/web`: React/Vite UI. Owns session UX, conversation/event rendering, and client-side state. Connects to the server via WebSocket.
- `packages/contracts`: Shared effect/Schema schemas and TypeScript contracts for provider events, WebSocket protocol, and model/session types. Keep this package schema-only — no runtime logic.
- `packages/shared`: Shared runtime utilities consumed by both server and web. Uses explicit subpath exports (e.g. `@t3tools/shared/git`) — no barrel index.
- `packages/effect-acp`: Agent Client Protocol (ACP) client built on Effect, used by the Cursor, Grok and Antigravity adapters.

## Provider runtimes

Each provider runs behind an adapter that implements the shared `ProviderAdapter` contract and streams structured events to the browser through WebSocket push messages. For Codex, the server starts `codex app-server` (JSON-RPC over stdio) per provider session.

How we use it in this codebase:

- Provider adapters live in `apps/server/src/provider/Layers/*Adapter.ts` and are constructed by drivers in `apps/server/src/provider/Drivers/*Driver.ts`, listed in `apps/server/src/provider/builtInDrivers.ts`. `apps/server/src/provider/Layers/ProviderAdapterRegistry.ts` is a lookup facade over the live instance registry, and `apps/server/src/provider/Layers/ProviderService.ts` routes sessions and turns.
- Codex session startup/resume and turn lifecycle are brokered in `apps/server/src/codexAppServerManager.ts`.
- WebSocket server routes NativeApi methods in `apps/server/src/wsServer.ts`.
- Web app consumes orchestration domain events via WebSocket push on channel `orchestration.domainEvent` (provider runtime activity is projected into orchestration events server-side).

Docs:

- Codex App Server docs: https://developers.openai.com/codex/sdk/#app-server

## Reference Repos

- Open-source Codex repo: https://github.com/openai/codex
- Codex-Monitor (Tauri, feature-complete, strong reference implementation): https://github.com/Dimillian/CodexMonitor

Use these as implementation references when designing protocol handling, UX flows, and operational safeguards.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.

<!-- END:turborepo-agent-rules -->
