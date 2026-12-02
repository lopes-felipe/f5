# Upstream porting policy

This file is read verbatim by F5's upstream triage and port prompts (16 KiB limit).
Edit it in a normal pull request. When you answer an open triage question, record the answer here.

## Port when

- The change is a user-visible capability or UX improvement in a surface f5 has: threads, timeline and composer; panels; PR hub and forges; providers (Codex, Claude, Cursor, OpenCode, Grok, Antigravity, Muse, Pi); terminal; git, worktrees and checkpoints; preview browser; usage; settings; desktop.
- It fixes a bug whose symptom can occur in f5's equivalent subsystem. Judge by behavior, not by path. A fix in code f5 does not have gets `userImpact` low unless the symptom clearly reaches f5.
- It is a measurable performance, reliability or observability improvement.
- Follow the `connections` area. Port SSH, environment identity, and route behavior into `packages/shared/src/ssh` and `apps/server/src/remoteEnvironments`. Review multi-environment fixes by their behavior on F5's per-project environments.

## Skip

Use the reason keys in `rules.json`.

- `maintenance` covers chore, test, ci, docs and style changes, React Compiler adoption, and refactors with no behavior change.
- `upstream-only:<slug>` covers upstream subsystems f5 does not have (listed in `rules.json`).
- f5 has its own scheduler (`apps/server/src/scheduledTasks`). Judge upstream scheduled-task changes by behavior against it. Webhook triggers are `relay-cloud`; interval schedules are `upstream-only:scheduled-task-intervals`. `upstream-only:scheduled-tasks` is retired; do not use it.
- f5 has no product analytics. Upstream analytics and PostHog changes are `upstream-only:analytics-feedback`. Port only privacy opt-outs that reach f5, such as `DO_NOT_TRACK`, provider CLI telemetry switches and fewer outbound requests (see `docs/privacy.md`).

## Declined (`declined-by-policy`)

- Working sidebar section (f5 keeps `SidebarAttentionSection`)
- Secret-request card
- macOS default-browser registration
- `t3/` branch prefix (f5 keeps `t3code/`)
- Tool calls without cards, and tool-row redesigns
- Morph icons
- Compact-before-send, and automatic compaction before resume
- Mobile-app nag
- Anonymous-usage note
- Automatic file-link repair
- Trailing toast icons
- Environment-configured OTLP export (f5 exports only to a collector set in Settings)
- Two-row composer redesign (upstream #25869): f5 keeps model, effort, mode, Access and Plan-panel chips inline in a scrollable footer, attachments in the + menu, collapse while scrolling, and a model picker that closes on select
- UI translations and the language setting (#31313, #37893, #46460 and later string-extraction or General Translation changes). Port UI changes with English strings only.

## Port by theme

Upstream is too large to port PR by PR. Port the themes below; skip low-impact topics outside them; triage medium-impact topics only when they touch a theme. High-impact bug fixes are always triaged.

1. Data safety in git and worktrees (lost commits, dropped files, wrong pushes, cleanup deleting work).
2. Server freezes and SQLite (blocked writes, WAL pinning, lock waits, event-loop stalls).
3. Provider turn liveness and recovery (hung or looping turns, stuck retries, native resume of stopped threads).
4. Message delivery and security (resends, queue ordering, IPC and file access containment, secret redaction).
5. Per-thread MCP servers and skills (#45175, #45306, #45362, #46510), built on f5's project `mcpServers`.
6. Web performance (timeline, Markdown, streaming re-renders, thread switches, cold connects, checkpoints).
7. Selected features: typed turn results (#38874), moving threads between projects (#47234), dictation on a chosen environment (#30625), the Grok Build SDK (#46363), stopping a thread's dev servers (#22542), image annotation (#44657, #45251), customizable sidebar rows (#42576, keeping `SidebarAttentionSection`).

Outside these themes and still left to normal triage: managed policy (#27197), the settings regroup (#25651) and the boring sidebar (#21039).

## Porting defaults

- Final upstream behavior wins; never restore reverted behavior.
- Every port PR that changes shipped code adds a fragment under `changes/`. Describe what an F5 user notices with one bullet per user-visible change. A port with no user-visible effect can use the `no-changelog` label.
- Mobile: port fixes to files listed in `apps/mobile/VENDORED.md` and UX changes for screens F5 mobile implements. Otherwise skip as `mobile`.
- New automatic behavior ships off.
- Keep f5 defaults for `autoResumeUsageLimitedThreads`, `resumeActiveTurnsAfterRestart`, `autoPullDefaultBranch` and `storageCleanup.enabled`.
- Keep f5's Agents panel; port only fixes that improve it.
- Reimplement inside f5's layers. Upstream `orchestration-v2`, `packages/provider-*`, `client-runtime` and `source-control-*` do not exist here.
- f5 keeps its desktop-hosted `html_preview`. Upstream's server headless-Chrome preview and PreviewBrowser topics (#16872, #22895, #27224, #23771) do not apply.
- f5 adopts proactive charts: agents answer trend and comparison data with an inline HTML chart unless the user asks for text only or an exportable image.

## Watch

Valuable changes that depend on an unfinished upstream series. Revisit after 30 days.

- Use `relay-cloud` to watch T3 Connect, relay, outside-agent OAuth, pairing grants and webhooks while F5's relay route is pending.
- Issue tracking (#19259 series: Issues page, forge, Linear and Jira trackers, issue-thread links, agent issue tools; follow-ups such as #38003, #41795, #39179). Deferred by choice; revisit before porting anything that depends on it.
- Durable workflows (#38882 series: scripted checkpointed runs, questions, pools, subjects; follow-ups #42518, #42515, #42517, #42008). Overlaps f5's workflow board and still churning upstream. Typed turn results (#38874) are ported on their own.

## Open questions

When a choice depends on an f5 product preference this policy does not cover, ask rather than guess. Once a question is answered, add the answer to this file.
