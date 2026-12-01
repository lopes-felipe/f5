# AGENTS.md

## Task Completion Requirements

- All of `bun fmt`, `bun lint`, and `bun typecheck` must pass before considering tasks completed.
- Run `bun run test:full` at least once before considering a task completed. It includes the fast workspace suite and the exhaustive real-Git matrix.
- NEVER run `bun test`. Always use `bun run test` or `bun run test:full` (runs Vitest).
- `bun run upstream-ports:check` must pass. After the one-time `scripts/migrate-upstream-ledger-v7.ts` migration, upstream tracking is written only by F5's Upstream page through its ledger PRs; never hand-edit `upstream/intervals`, `upstream/legacy` or `upstream/topics`, and never mix them with code changes. Port PRs end every commit and the PR description with the `Upstream-Topic:` lines from the port prompt.
- Record each user-visible change as a new fragment file, `changes/<category>/<slug>.md`, holding `- ` bullets (see `changes/README.md`). Never add entries to `CHANGELOG.md` directly; release preparation folds the fragments in.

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
- Fetching without pruning, pulling with `--ff-only`, and pushing normally to non-protected branches without force options or deletion refspecs.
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

## Endpoint Security Command Policy

Some machines run endpoint-security software (for example Cortex XDR) that terminates F5 and cuts
the network when an agent's commands look like an attack. Unless the task needs it, do not:

- list every process (`ps -ax`, `ps aux`, `pgrep`, `top`, `launchctl`); inspect one you started with `ps -p <pid>`;
- run, `strings` or `rg -a`/`grep -a` another vendor's executable (the bundled Claude binary, anything inside a `.app`); read its documentation, `--help` output or package metadata;
- read `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.claude`, `~/.codex`, `~/.gemini`, `~/.cursor` or keychains, and tests and code must use a temporary home instead of the real one;
- recursively delete outside your own worktree and the temporary directories.

The server setting `endpointSafeCommands` (Settings → Threads → Endpoint-safe commands, off by
default) enforces the same list for Claude, Cursor, Antigravity, Grok and custom ACP threads. A refused command is not a bug: use another approach.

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
