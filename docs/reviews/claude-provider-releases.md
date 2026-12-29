# Claude provider: implementation and release notes

Contributor reference for the Claude adapter: SDK pinning, cost accounting, host instructions,
Release 0–8 behavior and live-verification records. The user guide is [providers/claude.md](../providers/claude.md).

## Bundled runtime and models

F5 pins Claude Agent SDK 0.3.354, which bundles Claude Code v2.1.354. Opus 5.6 and
Sonnet 5.6 require v2.1.354+, with 1M context and `medium` effort. Claude Fable 5.2
requires v2.1.290+ and provides native 1M context; Fable 5.1 remains available with v2.1.257+.
Opus 5.5 requires v2.1.280+, provides native 1M context, and is now the default Claude model
with `medium` effort.
F5 defaults `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` and `CLAUDE_CODE_ENABLE_TASKS=1`, which
exposes the native Task tools (`TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet`). In SDK
mode `CLAUDE_CODE_ENABLE_TODO_TOOLS` is the master switch for task tracking (unset, neither
surface appears) and `CLAUDE_CODE_ENABLE_TASKS` picks the surface. Set
`CLAUDE_CODE_ENABLE_TASKS=0` in the server environment to return to `TodoWrite`. Explicit
operator values for either variable are preserved. See [Native Task tools](#native-task-tools-release-1).

With a custom executable, known versions below v2.1.257 omit Fable 5.1 and show an upgrade
advisory. Known versions below v2.1.280 also omit Opus 5.5 and show the upgrade advisory.
Known versions below v2.1.290 omit Fable 5.2 and show an upgrade advisory.
Bare `opus` and `claude-opus` resolve to Opus 5.5; explicit `opus-5` stays on Opus 5.
Older catalog entries remain visible on unknown versions. The 5.6 models need
a reported runtime version. Bare `fable` and `claude-fable` aliases now
resolve to Fable 5.2; explicit `fable-5.1` stays on Fable 5.1 and `fable-5` stays on Fable 5. Unavailable picker selections
fall back to a supported option. Persisted thread models and sub-agent overrides are forwarded
without silent substitution, so an older executable can reject them. Select a supported model
or upgrade the custom executable to recover.

See [Release 8](claude-2.1.354.md) for the 2.1.352–2.1.354 audit and Chrome certification status.

### Turn cost accounting

F5 converts cumulative SDK costs into per-turn deltas. Fresh sessions start at zero. Resumed
queries can restore historical totals, and older custom CLIs do not all support the usage RPC.
F5 stores the last observed total in the resume cursor and restores it across restarts, including
model and effort changes, without requiring that RPC. Older cursors without a valid total still
leave the first positive resumed result unpriced while establishing a baseline. Zeroed crash
results do not reset the baseline and remain unpriced.

An explicit `conversation_reset` with trigger `clear` resets the cost baseline to zero,
matching the pinned SDK contract. A lower positive total is also treated as a reset for legacy CLIs that restart
cost totals on resume. This is a heuristic: if the first post-reset total equals or exceeds the
previous total, the delta under-counts spend by that previous total. An unexplained decrease is
also treated as a reset and charges the new total. Cumulative results alone cannot distinguish
these cases without an explicit reset signal.

Repair from a native log also leaves costs unreported because the cumulative total alone cannot
identify a turn's spend. Repair from a canonical completion retains the adapter's normalized cost.
These unpriced turns can make workflow budgets and usage totals lower than actual spend; they
are not recorded as zero-cost turns. Historical over-counted totals are not rewritten. Raw SDK
results, including cumulative costs and model usage, remain available in the native event log.

### Reproducing bundled-runtime release checks

Run `bun run --cwd apps/server test:claude:live` using Node 24.13.1+ on `PATH` and an
authenticated Claude account with Opus 5.5, Fable 5.1 and Opus 4.8 access. This opt-in suite consumes account quota;
ordinary test runs skip it. Authentication, quota, entitlement, timeout, and response-shape
failures fail the live run rather than being reported as passes or automatic skips.

The suite uses the bundled executable and the adapter's production query environment. It checks
account usage through `normalizeClaudeAccountUsage`, native 1M context, cancellation and child
process exit, streamed task-tracking calls (native Task tools, or `TodoWrite` when opted out) completing a three-step task, and structured `xhigh`
generation through the production generator and schema validator.

## Account usage internals

The Usage page shows one account card for each configured Claude instance, alongside F5 activity.
Account cards use the instance's server-default authentication context: its configured HOME and
environment, with the server working directory and user/project/local settings. A conversation's
project-specific overrides can select another authentication context and are outside these cards.

Account usage uses the installed Claude Agent SDK's experimental structured `/usage` control API.
Its method and response can change between SDK releases. Unsupported versions receive an explicit
unsupported state; an initialization, authentication, executable, or response failure is reported
separately. Raw provider errors and account payloads are not sent to the browser.

Opening Usage schedules stale account reads without blocking historical activity. Attempts are reused
for five minutes after completion, with at most two account probes running across all instances. Refresh updates
history and requests fresh account data; force refresh bypasses the five-minute cache after a
30-second minimum interval and coalesces with any queued or running job. Each probe has an eight-second
budget after acquiring a permit. Switching the history range or provider does not trigger account
reads. Focus and reconnect refresh stale account snapshots. While jobs run, the page polls in-memory
progress; it does not periodically launch external usage probes. Account snapshots live only in memory.
Disabling, removing, or replacing an instance cancels its account work.

Claude percentages are already percentages, including values above 100%. Missing utilization is shown
as Unknown. If plan limits are not reported, the card says so without inferring the authentication
cause. Extra usage shows enabled state and utilization only; monetary amounts are omitted because the
SDK does not establish their denomination. A failed refresh keeps the last successful data and its own
fetch timestamp visible. Updated labels use absolute local timestamps, so they remain accurate on
an idle page without periodic external reads. History loading or failures do not hide account cards.
Codex token history and quota snapshots share one account card and retain successes independently;
each Codex refresh owns a short-lived control client that closes on completion or cancellation.

F5 historical Claude tokens use reported main-agent usage fields. Whole-tree `modelUsage` fields do
not fill gaps in these token facts. As a result, some older or repaired events can have unreported
tokens. SDK-reported cost estimates can cover a broader scope and are not invoice data; an exact
cost-per-token or cache-ratio relationship should not be inferred. This feature neither rewrites
persisted facts nor changes cost accounting.

The structured usage operation can scan local transcripts; omitting those fields from the UI does
not avoid that work. On 2026-09-05, a prompt-free OAuth Pro read took approximately 1.1 seconds against
183 files (30 MB) under the local Claude projects history. A process inventory after completion showed
no additional Claude process. Larger histories still need representative latency checks if usage
refresh feels slow.

## Host instructions

Release 0 sends F5's full host contract through the type-checked Claude Code preset
`systemPrompt.append`, with `snapshot: false`, on every start and resume. The previous
`appendSystemPrompt` option was ignored by the SDK. The append includes workflow policy,
project memory, preserved transcript and post-compaction prior-work context. Threads
compacted before this fix regain that context on their next restart. Release 0 instruction
profiles identified Claude supplement `v11`; Release 1 uses `v12` (see
[Plan-mode instructions](#plan-mode-instructions-release-1)). Turn counters are omitted from this append so normal
turns do not invalidate its prompt cache; date, model and effort update on relaunch.

Transcript injection is disabled by default pending the authenticated snapshot-replacement
spike: Claude returned **Not logged in** in the implementation environment. Operators
who have confirmed stale recorded prompts can opt into a one-time legacy-session update
with `F5_CLAUDE_LEGACY_HOST_CONTRACT_UPDATE=1`. It adds a delimited block to the first
ordinary message only for a cursor with no `hostContractVersion`; an acknowledged update
records a fixed migration marker, independent of future supplement bumps. The block says
that the current launch's system instructions supersede earlier transcript contracts.
Slash commands defer it. This writes permanently to the native transcript, so enable it
only after confirming the snapshot issue. Run `bun run --cwd apps/server test:claude:live`
to certify two resumes of a pre-existing session and native allow-rule policy enforcement.

Mandatory restrictions are enforced before native permission approval: one-off generation
has no tools; disabled sub-agents exclude Agent and the legacy Task delegation tool;
read-only workflows use a host PreToolUse denial hook. The same evaluator also guards
`canUseTool`. Permitting hook results do not grant approval, and project hooks remain
loaded. Workflow-policy changes go through session restart; incompatible direct sends
fail visibly. Human composer messages, steering and reliably attributed queued messages
carry SDK human origin. Automation and legacy queue entries remain unattributed. Native
reply UUIDs fence unrelated assistant/stream output and background results from human turns.
Unstamped native results use the carried reply ownership, origin and resume reason. Observed
unrelated costs advance the baseline without charging the human turn.

### Plan-mode instructions (Release 1)

Plan-mode guidance is no longer part of the append. Every launch passes it as the SDK's
`planModeInstructions`; Claude Code shows it, wrapped in its own read-only preamble and
ExitPlanMode footer, only while the permission mode is `plan`. The append therefore stays
byte-identical across plan/default switches (better prompt caching) and never claims a
fixed mode. For workflow stages the read-only host contract follows the plan body, so it
outranks plan mode's "ask questions" guidance, and it also stays in the append. Instruction
profiles identify these threads as Claude supplement `v12` (shared with the native Task
tools change). Live check, Claude Code 2.1.292, 2026-10-07: a sentinel in
`planModeInstructions` appeared in plan turns only, across default → plan → default → plan
switches made with `setPermissionMode` in one session.

## Transcript retention

F5 defaults Claude's `cleanupPeriodDays` to **3650**. Set the server environment variable
`F5_CLAUDE_CLEANUP_PERIOD_DAYS` to another positive integer; an explicit value in the
instance's isolated `settings.json` wins. Zero, negative and invalid retention values fail
the affected query launch; this is not a server-start validation. Malformed settings JSON
logs a warning and falls back to the validated server default.
Claude's managed-policy precedence remains native. The value is applied at the next
natural session start and is excluded from launch fingerprints, so changing it does
not restart running sessions.

StorageMaintenance and per-profile Claude config directories now retain transcripts
for the intended lifetime of F5 threads. This consumes local disk; monitor profile
storage. Permanent thread deletion owns native transcript cleanup (Release 2, below). Already swept transcripts cannot be recovered and
continue using F5's prior-work summary fallback. Full alpha `sessionStore` backups are
not enabled.

## Release 0 runtime verification

The pinned SDK's options and message union are checked by `bun run sdk:audit`; real SDK
query transport probes inspect initialization and spawn arguments without model access.
The bundled SDK uses `spawn(command, args)` with no shell, preserving extra-argument
values as argv. `get_task_output` added in 0.3.292 belongs to the SDK control protocol,
not the SDKMessage stream union.

The [official SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md)
confirms agent/task/run identity and persistent-approval suppression additions in
0.3.292, interrupted-stream fixes in 0.3.287/0.3.290, and the in-process MCP removal
fix in 0.3.287. Release 0 preserves these identities without adopting later-release UX.
Conversation resets clear persisted rewind boundaries and context estimates. Explicit
`clear` triggers also reset the cost baseline, as documented by SDK 0.3.292; other reset
triggers preserve it. Authenticated live `/clear` observation remains unverified.

## Thinking configuration

Claude provider options accept a typed `thinking` value mirroring the Agent SDK:
`{ "type": "adaptive" }`, `{ "type": "enabled", "budgetTokens": 8000 }` or
`{ "type": "disabled" }`, with an optional `display` of `summarized` or `omitted`.
The deprecated `maxThinkingTokens` is still read and is never rewritten in saved
settings, but F5 no longer sends it to the SDK.

One resolver (`claudeThinkingConfig` in `apps/server/src/provider/claudeProviderOptions.ts`)
serves sessions, one-off prompts and git text generation. Precedence:

1. The composer's per-turn thinking toggle (only on models that offer it). Off sends
   `disabled`. On keeps the shape chosen by a lower layer, but never sends `disabled`.
2. Typed `thinking`.
3. Legacy `maxThinkingTokens`: `0` → `disabled`; a positive value → `adaptive` on
   adaptive models (the budget is ignored, and the session reports
   `thinkingFallback`), otherwise `{ enabled, budgetTokens }`.
4. Native defaults (no `thinking` option).

`thinking` and `alwaysThinkingEnabled` are never sent with conflicting values. An explicit
`adaptive` config for a model F5 knows lacks adaptive thinking is rejected before
launch; unknown models are passed through for the runtime to validate. The effective
mode and its source appear in the session configuration (`thinking`, `thinkingSource`).

Launch identity: settings that use only `maxThinkingTokens` keep their exact
environment key and launch fingerprint, so upgrading restarts nothing. Typed `thinking`
adds an extra fingerprint component and applies at the next session start.

Live finding (Claude Code 2.1.292, Haiku 4.5, 2026-10-07): a mid-session
`applyFlagSettings({ alwaysThinkingEnabled })` did not change thinking in either
direction, with or without a launch `thinking` option. F5 still sends it on model
changes, but in practice a thinking toggle change takes effect at the next session
start. This predates Release 1. The deprecated `setMaxThinkingTokens` control was
removed from F5's runtime interface; it was never called.

## Native Task tools (Release 1)

The task panel is a projection of the native Task tools. F5 never writes tasks back
to Claude; it applies tool results as they arrive:

- Only successful results change tasks. `TaskCreate` appends the returned id;
  `TaskUpdate` applies its input unless the result reports `success: false`, and
  `status: "deleted"` removes the task; `TaskList` and `TaskGet` reconcile by id while
  keeping fields the read omitted (for example `activeForm` and `description`).
- Each call is applied once per `tool_use_id`, in order per thread. Several tasks may be
  pending or in progress at once. Owner and blocking dependencies appear in the panel.
- When F5 cannot tell what changed — a result without a matching start, a call that
  ended without a result (interrupt, stream failure, stop), an unknown task id, a new
  native session, or output it could not retain — the panel shows
  "Task list may be out of date" until the next `TaskList` resynchronizes it. F5 never
  invents tasks from unmatched results.
- Bounds: 512 tasks and 64 unresolved calls per thread. Beyond them the panel keeps the
  last valid snapshot and shows an overflow notice.
- Revert and checkpoint restore drop tasks created in discarded turns, remember their
  ids so a later `TaskList` cannot resurrect them, invalidate in-flight calls, and bump a
  tracking generation. Writes computed against an older generation are rejected, and
  Task tool events that arrive later from a discarded turn are recorded but never
  applied. Tasks F5 first learns about from a `TaskList` or `TaskGet` are attributed to
  that call's turn, so reverting it drops them too.
- A new native session (for example a fresh session after a failed resume) has its own
  task list with ids starting at 1, so F5 clears the previous session's tasks and
  suppressions and waits for the next `TaskList`. Calls still pending when the provider
  session ends or restarts are released, since no result can arrive for them.
- Task tool calls do not appear as work-log rows. Their typed completion (native call id,
  correlated input, structured result, transport and semantic success) is persisted once
  on `item.completed`; results above 64 KiB are stored as a thread-scoped JSON
  attachment and referenced with omission metadata, and F5 reads that attachment back
  (checksum-verified, up to 8 MiB) so a large `TaskList` still resynchronizes. Other
  tools record ids and transport success only; `success: false` marks only Task tools
  as failed.
- Subagents write to the session's shared task store, so their successful `TaskCreate`
  and `TaskUpdate` calls also drive the panel. Their results are text only, so F5 reads
  the task id and subject from that text; failed or unrecognized results, and calls
  Claude marks as never run (`tool_result_meta` `non_execution_kind`, such as
  `cancelled`), change nothing. Their tasks are attributed to the turn that launched the
  subagent. Calls still open when a foreground subagent's turn ends, or when the session
  stops, are released and the panel waits for the next `TaskList`. Subagent `TaskList`
  and `TaskGet` reads stay with the child.

Tracking state is stored with the thread (`tasks_tracking_json`). `TodoWrite`
snapshots keep their previous behavior and clear on revert; a `TodoWrite` snapshot in a
thread that used the native tools (for example after an operator sets
`CLAUDE_CODE_ENABLE_TASKS=0`) clears the native tracking state.

Wire protocol 16 adds the tracking state, task dependency fields, and the completion
envelope; clients and servers must both run Release 1.

## Release 2: models, catalogs, inventory and cleanup

### Reported models

The capability probe reads the models from SDK initialization. Alias rows such as
`default` resolve through `resolvedModel`, the `[1m]`/`[200k]` suffixes are stripped, and
only `claude-*` ids are kept. Reported effort levels, fast mode, adaptive thinking and
auto mode override F5's built-in table for the same slug. Models only the CLI knows are
appended. Built-ins stay the offline fallback, and a slug a persisted thread uses is
never dropped. The composer and the launch path both go through
`resolveModelCapabilities`, so an effort the picker offers is the effort the query
receives. Context windows and the `ultrathink` keyword still come from F5's metadata.

### Command catalogs

Catalogs are split by owner:

- Project skills are repository files only (`.claude/skills`, `.agents/skills` and the
  other provider folders in the workspace). They are shared by every instance.
- The instance catalog holds commands and skills from the instance's private config dir
  and installed plugins, as reported at initialization.
- The session catalog holds the live session's native commands.

F5 no longer scans the server's `~/.claude` for the shared project list. The composer
shows the session catalog when the thread's session belongs to the selected instance,
and otherwise the selected instance's catalog. Switching instance drops the previous
instance's commands. Native commands win name collisions with project skills, then
instance skills fill the remaining names. F5's own `/model`, `/plan` and `/default`
always stay F5's. Menu items carry a source badge. `system/commands_changed` replaces
the session catalog (removed commands disappear) and is no longer silent.

### Inventory (read-only)

Settings → Providers → an instance → **Hooks, plugins and connectors** lists the
following, each with its source (project, local, instance, managed or plugin):

- hooks, showing the program name only (arguments may carry secrets)
- installed plugins, with their hooks and agents
- MCP servers, without env, headers or args
- sub-agent definitions

Instance-private files (`settings.json`, `.claude.json`, `plugins/`, `agents/`) resolve
through the instance's config dir (`CLAUDE_CONFIG_DIR`, or the instance home). They
never resolve through the F5 server's home, so two profiles on one project only share
the project entries. Managed settings come from the platform path or
`CLAUDE_CODE_MANAGED_SETTINGS_PATH`. F5 never installs, removes or edits any of these.

Each sub-agent shows its `memory` scope and directory:

| Scope     | Directory                                       | Owner          |
| --------- | ----------------------------------------------- | -------------- |
| `user`    | `<instance config dir>/agent-memory/<agent>/`   | the instance   |
| `project` | `<project>/.claude/agent-memory/<agent>/`       | project-shared |
| `local`   | `<project>/.claude/agent-memory-local/<agent>/` | this checkout  |

The browser sends a project id, never a path. The server resolves the project's
workspace root.

### Transcript cleanup on thread deletion

When a thread is deleted, F5 removes `<config dir>/projects/*/<session>.jsonl` and the
`<session>/` sidecar directory. The config dir is the bound instance's isolated one,
never the server-global home. It does not call the SDK's `deleteSession`, because that
resolves the store from the server's own environment and cannot target an isolated
profile. Cleanup applies only when F5 owns the store: either a non-default profile or a
configured `homePath`. A store that resolves to `~/.claude` or to the server's own config
dir is shared with the user's CLI, so it is never touched. If the bound session is still
live, it is stopped first. If it is still running after that, the transcript is kept. If
any other live thread binds the same Claude session id (a fork or import), the cleanup is
skipped. Cleanup is best-effort: failures are logged and never block the deletion.
Snoozed and archived threads keep their transcripts. Symlinks are unlinked, never
followed.

Wire protocol 17 adds session capability snapshots, reported model capabilities,
catalog sources and the inventory RPC. Clients and servers must both run Release 2.

## Release 3: MCP, elicitation, approvals and auto mode

### Approval details

`canUseTool` metadata is shown on the approval: title, description, the reason Claude
asked, the blocked path and the sub-agent that asked. Text is trimmed to 2,000
characters. With `defaultToNo`, focus starts on **Decline** and **Approve** is not the
primary button. With `suppressAlwaysAllowRule`, the persistent choices are hidden, and
the server downgrades any persistent decision it still receives to a one-time accept.

### MCP elicitation

`onElicitation` form and URL requests open a form in the composer. Supported fields
are bounded strings (no `pattern`), numbers, integers, booleans, enums and multiselects
with unique, non-empty values, up to 32 fields and 64 KiB. A multiselect that allows an
empty list offers **None**, so an empty answer stays distinct from leaving the field
out. A schema with anything else is
cancelled with a visible warning. Suggested values are shown in the form and never
sent unless the user submits them. URL requests show the host and the full URL, and
open only on an explicit click. Links must use `https`; plain `http` is accepted only
for loopback hosts (`localhost`, `127.0.0.0/8`, `[::1]`), such as local OAuth callbacks.

Answers are private:

- They go through the `elicitation.submit` RPC, never through the event-sourced
  answer command. The server checks the thread, the request id and the session
  generation, and accepts one submission per request.
- Values stay in memory until they are delivered. Event rows, activities, logs,
  telemetry and drafts only hold value-free receipts: pending, submitted, resolved,
  cancelled or indeterminate.
- F5 never resends an answer. If the session stops after an answer was sent but before
  Claude confirmed it, the request is marked **indeterminate**, and the user can only
  dismiss it.
- When F5 restarts, pending requests are cancelled and submitted ones become
  indeterminate.

The answer is handed to the waiting `onElicitation` callback in-process, so that hand-off
is the completion: a form answer settles as **resolved**, and a decline or cancel as
**cancelled**, as soon as it is delivered, in or outside a turn. An accepted URL request
settles on `system/elicitation_complete`, or when its turn ends. An unanswered request
opened outside a turn stays pending until it is answered or the session stops. Requests
opened while the session is still starting carry the new session's generation and can be
answered before the start finishes. Unattended read-only workflows cancel elicitations
instead of asking.

Live check, Claude Code 2.1.292, 2026-10-09: an MCP tool's form request reached
`onElicitation` with its schema. F5's descriptor builder accepted it unchanged, and the
private answer reached the tool.

### Auto permission mode

The `auto` runtime mode maps to Claude's `auto` permission mode, where Claude's
reviewer decides routine approvals and escalates the rest. It fails closed:

- It is used only when `resolveModelCapabilities` reports `supportsAutoMode` for the
  model. Otherwise the session runs in `default` with the warning "Auto review is
  unavailable here; F5 will ask before actions".
- If the CLI then reports any effective mode other than `auto` (outside plan), F5
  switches to `default` and shows the same warning.
- When the reviewer cannot decide, the call reaches `canUseTool`, which asks the user
  as in approval-required mode. Calls the reviewer denies arrive as
  `permission_denied` and are shown as a thread warning.
- A live model change re-checks support. In plan turns, only the base mode changes,
  and workflow sessions never call `setPermissionMode`, so they stay in plan.
- One-off prompts cannot verify the effective mode, so they never use `auto`.

Live check, Claude Code 2.1.292 on a claude.ai account, 2026-10-09:

- Every model reports `supportsAutoMode` except Haiku 4.5. Asked for `auto`, Haiku
  starts in `default` and reports that in `init`.
- With Opus 5.5 in `auto`, `init` reported `auto`. In five tool calls the reviewer
  decided every one itself, and none reached `canUseTool`. It denied a force push and
  an `rm -rf` under the home directory (as `permission_denied`). It approved and ran
  `rm -rf` in the working directory and `curl … | sh` from an external URL.
  Choose `auto` only where those approvals are acceptable.

### MCP reconciliation

**Apply to live sessions** now reconciles Claude sessions in place with
`setMcpServers`, sending only F5's servers. Settings-file and plugin servers are never
named in the payload, so leaving them out never removes them. A desired server whose
name a settings or plugin server already uses is skipped, with a notice. After the call,
F5 always re-reads `mcpServerStatus()`, even after errors. A server that is still
failing is reconnected on the next attempt, up to three attempts with backoff. Sessions
are reconciled four at a time. The session's config version advances once the change
reached the session and no restart is required: a server that still fails after the
retries appears as a thread warning and in the settings panel, but does not restart
the session, because a restart would not fix it. Such a session is marked unconverged,
so clicking **Apply** again (for example after fixing the server) retries it even though
its version is current. If the runtime cannot change servers
in place, an idle session restarts through the existing restart path with its resume
cursor kept. The idle check and the restart are serialized with turn starts, so a
session whose turn started during reconciliation is never stopped. A busy session
keeps its stale version and restarts at its next turn.

Servers passed when the session launched can be replaced by name but are never
removed by `setMcpServers` (verified live on Claude Code 2.1.292). Removing one F5
server therefore reports **restart required**, and keeps reporting it until the
session restarts. Servers added or replaced by a later reconcile can be removed in
place. A removal counts as done only when the CLI lists it in `removed` or the status
re-read no longer shows it; if the re-read fails, F5 keeps ownership of the server and
reports restart required.

Wire protocol 18 adds elicitation descriptors and receipts, the `elicitation.submit`
RPC, approval presentation fields, non-blocking questions and the structured MCP apply
result. Clients and servers must both run Release 3.

## Release 4: runtime controls and file checkpoints

Release 4 uses wire protocol **19** in this repository. Release 3 already used 18;
19 is the next increment under `docs/protocol-versioning.md`. Older sockets and HTTP
mutations retain the existing 4426/426 handling and draft recovery.

The runtime panel reports requested and observed model, effort, thinking and fast
mode, fallback notices, outcomes, native operations and child output. These fields
never convert cumulative cost into per-turn cost or reinterpret whole-tree usage.
Compaction recommendations use the latest native token snapshot, including cache
reads and writes; character estimates apply only until the first snapshot.

Every native mutation uses the shared durable `native_operations` table. Receipts
progress through requested, dispatched, running and a terminal outcome. A timeout,
transport loss or shutdown after dispatch leaves an indeterminate receipt and keeps
the thread reserved. Startup and subsequent operation-list reads reconcile with the
provider; uncertain file rewinds and forks are never automatically repeated. The
reservation excludes direct and queued turn starts. Approvals and Stop can still
settle existing work; stopping a child is a control request, not a new model turn.
Generation checks prevent old results from changing a replacement session. An
operation that completed at the provider but whose F5 application was not confirmed
remains indeterminate for inspection rather than repeating the application.

### Titles and suggestions

New sessions receive the F5 title through `Options.title`. Resumes do not send a
creation title. Later F5 renames use the SDK's running-query `renameSession` control
helper, so the selected child's isolated config environment owns the write. The
standalone helper's `dir` selects a project directory and cannot select a private
config root; F5 does not use it for this path. The observed title is retained in the
resume cursor, and an offline F5 rename is synchronized on the next natural resume.
Provider-originated metadata changes do not echo back, and rename failures are logged
without failing the thread.

Prompt suggestions default off. Enable them in an instance's Claude settings or in
project settings. The option participates in launch identity and takes effect at a
safe start or resume. Suggestions fill the composer without submitting; editing the
composer or starting a newer turn invalidates the suggestion.

### Child output and cancellation

The runtime panel can stop a native task using `stopTask`; the operation waits for
a correlated native settlement notification, not only the request acknowledgement.
A timeout retains correlation for late completion and reconciliation. Its identity is retained
in the session cursor across restart. Native run IDs produce distinct work rows;
inspection and stop refuse a row whose run has been superseded, and delayed frames
from older runs are ignored. Agent output is read from the parent session's
isolated subagent transcripts, using native cursors and bounded pages (20 entries by
default, at most 50; 64 KiB per line and 256 KiB per page). Symlinks escaping the
instance store are refused. Background shell and Monitor output use the bounded
`get_task_output` helper shipped by SDK 0.3.292 when available: it returns the latest
8 KiB and explicitly marks truncation. It is a tail, not a paginated full transcript;
there is no fabricated next page. SDK Query declarations do not yet advertise this
helper, so the adapter checks its presence and reports unavailability when absent.

### Native compaction and forks

Native compaction is **on by default** for Claude, with an instance opt-out. It uses an
exclusive hidden `/compact` control turn. Completion requires both its correlated
`compact_boundary` and successful result; a timeout cannot start a competing F5
summary operation. Whole-conversation requests, including automatic requests from
F5's compaction recommendations, use it when enabled. Partial ranges
and pivots continue using F5 summaries. Native records have `kind: native` and are
never passed to `buildThreadResumeContext` as `priorWorkSummary`. If the cursor is
lost, F5 generates a summary from its stored conversation before starting fresh.

“Fork from here” uses the configured child query's `resume`, `resumeSessionAt` and
`forkSession` options, with a distinct session UUID. A retained assistant boundary
is required; an empty-history Claude fork is unavailable. F5 creates a new worktree
and thread and retains a source reference. Source tasks, native receipts and file
revert history are not transferred to the fork. Lost responses remain indeterminate.

### File checkpoint preview and non-Git revert

New launches enable file checkpointing by default. Operators can disable
`enableFileCheckpointing` in the instance's Claude settings. This launch option takes
effect at the next safe start; older turns without a recorded checkpoint-enabled
user UUID remain unavailable. Backup files grow in the instance's Claude config
store alongside retained transcripts. Account for this disk cost when choosing the
instance location and retention policy; thread deletion uses the existing isolated
SDK session cleanup path.

“Files changed since here” calls `rewindFiles` with `dryRun: true` and displays file
names and insertion/deletion counts without changing files. In Git projects, F5's
Git checkpoints remain the sole file revert mechanism. In a non-Git Claude project,
file revert uses `rewindFiles` followed by verified conversation rewind under one
native operation reservation. The confirmation states the limit: **only files changed
through Claude's edit tools are covered; Bash and manual changes are not restored**.
Shared workspaces are refused. A refused preview or rewind leaves conversation
history unchanged. Skipped links produce a visible warning; a real rewind is never
retried automatically.

### SDK 0.3.295 bump

Release 4 updates the bundled SDK from 0.3.292 to **0.3.295** and Claude Code from
2.1.292 to **2.1.295**. The SDK message audit still classifies all 38 discriminators.
The declaration diff adds optional background-task `subagent_type`, rate-limit
`overageEnabled`, startup-policy failure reasons and hook `onFailure` settings;
launch Options and Query contracts remain compatible.

SDK-owned named option values now use `--flag=value`. The real-query transport probe
checks this encoding, host initialize instructions, permission mode, effort, thinking
and mandatory tool exclusions; custom `extraArgs` still follow the SDK's own handling.
The bump also fixes MCP catalog reconciliation and streamed citation retention and
bounds oversized MCP output metadata. Existing F5 structured-result limits remain.

### Live verification status

On 2026-10-09, the installed Claude Code 2.1.295 had no authenticated account in this
execution environment. `bun run --cwd apps/server test:claude:live` was attempted and
failed its credential checks. Consequently live `/compact` transcript behavior,
fork creation, rename visibility, checkpoint coverage of Edit versus Bash, and
checkpoint behavior after resume/compaction are **unverified here**. Adapter and
transport tests cover launch options, UUID mapping, preview versus mutation,
refusal behavior and generation fencing. The compaction acceptance test is
`F5_CLAUDE_LIVE_TEST=1 bun run --cwd apps/server test:file integration/claudeCompaction.live.test.ts`;
it runs the real Claude adapter through the native-operation coordinator, checks
a SQL completion receipt and a compact boundary in the isolated transcript, and
checks conversation access through two resumes. Generation fencing is also covered
by the coordinator unit tests. The 2026-10-10 run in a neutral child environment
retaining this instance's configured home also failed with an invalid-provider-login
error (the SDK reports `Not logged in`), so this remains
**unverified**, not a passing certification. This does not certify Linux/Windows lifecycle
behavior; those release environments must run the documented live suites.

### Native-operation recovery

Listing operation receipts is read-only. Reconciliation runs separately with bounded
provider reads and never starts a stopped session just to poll it. An uncertain
outcome stays reserved until it is verified or the user chooses **Stop provider and
acknowledge**. Acknowledgement stops the provider and releases the reservation; it
never repeats file rewind or fork creation. Files or conversation may already have
changed, so inspect the workspace before continuing. A failed conversation rewind
after native file restoration remains `reconciliation-required`, even if conversation
history still looks unchanged.

A compact boundary clears the old assistant resume pin while retaining user UUIDs
for file previews. Subsequent starts resume the compacted transcript tip. A missing
transcript gets an on-demand F5 summary only when the latest compaction was native;
an empty or failed summary is logged without blocking session startup.

Fork operations close temporary child queries on every exit path. Their worktree
paths remain in durable operation records, including failures and stale results.
The workspace starts at the source branch tip; historical conversation boundaries
do not restore historical files. F5 preserves failed fork worktrees and branches
for inspection instead of deleting them automatically.

The child environment strips inherited `F5_PREVIEW_MCP_TOKEN*` values before
launch. F5's preview broker supplies only the token belonging to the current
session, preventing a child from inheriting another session's preview credential.

Acknowledging a native file rewind completes receipt acknowledgement and F5 rewind
cancellation in one server request. A cancelled receipt retains a Finish acknowledgement
action, so a restart or temporary cancellation error between durable writes can be
retried without restoring files again. Stale results that need F5 application remain
indeterminate and can also be acknowledged. Native admission blocks session replacement;
generation is checked again after preparation and before dispatch.

Native compaction waits for settlement or provider exit rather than timing out a healthy
control turn at two minutes. Pre-send native refusals can use the F5 summary path;
an active or uncertain native reservation prevents fallback.

Native whole-conversation compaction is enabled by default. Set the Claude instance's
`nativeCompaction` option to `false` (or disable it in Settings) to use F5 summaries
instead. The setting applies on the next safe session start; it does not interrupt
an active turn. Partial ranges and pivot compactions continue using F5 summaries.

File restore still requires a workspace isolated from other live conversations,
including native restore in non-Git projects: Claude's edit-tool backups can overlap
another conversation's edits. Deleted threads do not claim the workspace. In Git
projects a worktree is required for restore; native change preview remains available
in all projects. Fork controls are hidden for non-Git projects.

### Model discovery and compatibility

Sonnet 5.5 and Haiku 5.5 require Claude Code 2.1.299 or newer. Version-gated
built-ins remain resolvable for existing threads, but are hidden from new
selections on older executables. An unknown CLI version keeps all built-ins
listed, and an executable report can explicitly make a gated model available.

Claude initialization reports a menu, rather than a complete model catalog.
Absence from that menu never hides a built-in model. F5 accepts fully qualified
`claude-*` IDs from `resolvedModel` or `value`; bare family aliases without
a resolved ID are skipped so capabilities cannot attach to the wrong release.
Reported capabilities flow through the registry to pickers, workflow controls,
interactive launch, and auxiliary text generation. Catalog retention never
retains account email, subscription, or token-source identity.

## Release 5: SDK 0.3.317

Release 5 updates the bundled SDK from 0.3.295 to **0.3.317** and Claude Code from 2.1.295 to
**2.1.317**. Sonnet 5.5 and Haiku 5.5 need 2.1.299+, so the bundled runtime no longer shows
their upgrade advisory. Peer dependencies are unchanged (`@anthropic-ai/sdk >=0.93`,
`@modelcontextprotocol/sdk ^1.29`, `zod ^4`). Wire protocol 43.

### Declaration diff and audit

- New message `system/session_writes_lost` (39 discriminators, classified canonical).
- Hook matcher `onFailure`; the SDK refuses a session whose initialize reply lacks
  `hook_on_failure_supported` (or reports `hooks_applied: false`) when any matcher blocks.
- New `startup_failure_reason` values `sandbox_required_unavailable` and `initialize_not_first`.
- Flag settings `permissions.blockReadsExemptPaths` and `blockWritesOutsideWorkingDirectories`.
- AskUserQuestion `annotations[q].unanswered` (`ask_user_question_unanswered_v1`).
- MCP Apps: tool `_meta.ui` in `mcpServerStatus()` (`mcp_tool_ui_meta_v1`),
  `readMcpResource()` (`mcp_read_resource_v1`) and the `mcp_call` control request with
  `result_not_for_model` (`mcp_call_result_not_for_model_v1`), which has no public wrapper.
- `modelUsage` cache-write split, TaskCreate result `task.description`, Grep/Glob `timedOut`,
  Cron `nextFireAt`, initialize `claude_code_version`, `CLAUDE_CODE_SUBAGENT_EFFORT`,
  `idleCompaction`, and usage-analysis `recommendations`.

The 2.1.317 executable changed its bundle banner, so the Claude in Chrome descriptor extractor
accepts both banners. The `claude-chrome-darwin-arm64-2.1.317` record is generated (not yet
certified) and the 2.1.295 record is withdrawn as superseded.

### Adopted

- **Fail-closed mandatory hook.** F5's PreToolUse matcher sets `onFailure: "block"` only for the
  bundled executable or a custom one reporting 2.1.317+. The `claude --version` answer is cached
  per runtime and script identity (resolved through links, so JavaScript entries sharing one Node
  stay apart) for 10 minutes, and a failed probe for 1 minute; stdin is closed so wrappers cannot
  stall it. Older executables keep the in-hook deny-on-error path. Tool names pass through
  `LEGACY_TOOL_NAME_ALIASES` before policy checks, and a unit test keeps F5's policy tool names
  inside `BUILTIN_TOOL_NAMES` (or a legacy alias of one). Verified live on 2026-11-03: the bundled
  2.1.317 answers initialize with `hook_on_failure_supported: true`.
- **`session_writes_lost`.** An actionable thread warning with `error_code` and `lost`. When the
  bound session's transcript is lost, the resume cursor gets `transcriptIncomplete: true`; the
  next start then recovers F5's prior-work summary first. The flag is one-shot: the start that
  delivers the summary drops it from the cursor, so later starts resume without another paid
  summary. A compact boundary also clears it.
- **Startup failure reasons.** `sandbox_required_unavailable` and `initialize_not_first` get F5
  guidance; neither is retried.
- **Read exemptions and write confinement.** Every launch passes F5's attachments and plans
  directories (as configured and resolved) in `blockReadsExemptPaths`. The opt-in
  `confineWritesToWorkspace` instance setting maps to `blockWritesOutsideWorkingDirectories` and
  joins the launch identity only when on; a thread's start options cannot override it.
- **AskUserQuestion.** With the capability, a dismissed card answers every question
  `dismissed` and a submit marks blank ones `skipped`. `replied_in_chat` is never sent.
- **Tasks and tools.** TaskCreate prefers the result's `task.description`. Grep/Glob rows note a
  time-limited search; CronCreate/CronList rows show the next run (local time). Fork
  sub-agents render as "Fork".
- **Sub-agent effort.** `subagentEffort` maps to `CLAUDE_CODE_SUBAGENT_EFFORT`; an operator value
  wins, and the environment key changes only when it is set.
- **Usage and context.** The runtime panel shows the observed runtime version (from
  `system/init`) and the whole-tree 5-minute/1-hour cache writes from `modelUsage`, which never
  feed token facts or cost. A session whose observed version is older than its model needs gets
  a warning. **Analyze usage** (`usage.analyzeClaudeUsage`) runs the experimental usage call
  without `skipBehaviors`: single-flight per instance, one of the two shared probe permits, a
  60-second budget after the permit, cancelled with the instance, result kept in memory only
  (`usageAnalysis` on the account). `fix` messages are not offered.
- **MCP Apps (Codex parity).** Each `mcpServerStatus()` read (startup polling,
  `commands_changed`, reconcile, or a stale catalog older than 30 s) rebuilds a per-session
  catalog from tools' `_meta.ui`. A successful `mcp__<server>__<tool>` call whose tool declares a
  bounded `ui://` resource is read with `readMcpResource`, snapshotted, and attached as `mcpApp`
  plus `mcpAppBootstrap` (arguments and result, ≤ 192 KiB) to its `item.completed`. Captures
  are capped at 8 overall and 4 per thread with a 10 s timeout; any failure leaves a plain row.
  SDK-type servers are never captured. App tool calls use the Query's internal
  `request({ subtype: "mcp_call", tool: "mcp__<server>__<tool>", arguments,
result_not_for_model: true })` only when the session advertises
  `mcp_call_result_not_for_model_v1` and `request` exists. They are never retried, and approval
  rules match Codex. `ClaudeSdkContract.probe.test.ts` pins `Query.request` and the `mcp_call`
  wire shape. App calls are cancelled with the RPC and capped at 55 s.
  - Claude sanitizes server and tool names in `mcp__<server>__<tool>` (`claude.ai Figma` →
    `claude_ai_Figma`), and a server name may contain `__`, so captures are matched against
    each catalogued name (longest first). SDK calls use the configured names; `mcp_call` uses
    the sanitized tool name.
  - Each app reference records the capturing provider (older references were Codex's). After
    a handoff, an app from the other provider can no longer call tools, and its saved model
    context is not delivered. Claude turns now receive app model context after the user's text
    (not for slash commands).
  - Capture checks capability, function and caps before any catalog refresh, so CLIs that
    cannot capture never wait on MCP status; the `commands_changed` refresh is forked in the
    adapter scope.
- **Compaction.** `nativeCompaction: false` also passes `idleCompaction: false`.

### Not adopted

Per-tool `permission_policy` on F5's SDK MCP servers (would double-prompt),
`reloadPlugins({ addPlugins })` (plugin inventory stays read-only), `prewarm()`/`startup()`
(alpha), `AgentDefinition.autoCompactWindow` (F5 passes no agents),
`pending_elicitation_requests` (F5 never joins late), `property_order` (in-process elicitation
keeps key order), and browser/bridge SDK changes. Built-in Opus 4.8 Fast Mode is dropped
(deprecated, removed 2026-11-30); an executable report can still enable it until then.

### Behavior changes absorbed

Read's `file_unchanged` result is gone (F5 never read it). `thinking: disabled` runs adaptive
thinking on models that cannot disable it. Hook `updatedInput` is validated (F5 never returns
it). Fork sub-agents are on by default; `subagentsEnabled: false` already disallows `Agent`.
Transcripts also record each request's system prompt, tools and parameters, so they grow faster
under the 3,650-day retention.

### Live verification status

On 2026-11-03 the bundled 2.1.317 initialized in an isolated home: it reported
`hook_on_failure_supported: true` and the initialize capabilities `ui_surface_v1` and
`mcp_call_result_not_for_model_v1`. `test:claude:live` was not run: this environment has no
authenticated Claude account. Sonnet 5.5/Haiku 5.5 answers, the `dismissed` annotation in a real
tool result, the `system/init` capability set, and a real MCP App render and approved app call
are **unverified here**.

## Release 7 — SDK 0.3.351 and Claude Code 2.1.351

Review range from the [SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md) and [Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md). The table covers the pin and its separate protocol 59 adoption. Task details, unchecked Auto approvals, interrupted replies, tool notes and backup previews require that adoption. Suffixes below refer to SDK 0.3.x and CLI 2.1.x. The CLI changelog has no individual headings for 338 or 342–344.

| Suffix  | Disposition and verification                                                                                                                                 |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 327     | Adopt hook arrays and explicit delivery gates. The real SDK harness checks initialization and accepts the prompt stream.                                     |
| 328     | Inherit hook handling. No new user hook settings.                                                                                                            |
| 329     | Warn once per session when managed hooks do not load.                                                                                                        |
| 330     | Warn once when settings fail validation, even for an informational message.                                                                                  |
| 331     | Explain disabled sideloading. Keep the native checkpoint refusal text.                                                                                       |
| 332     | Reconcile permission replies. A refused Plan switch fails before enqueue. Correlate plugin rewrite annotations by tool ID.                                   |
| 333     | Keep explicit MCP delivery for custom binaries. F5 sends only session-scoped permission suggestions. No file write is requested.                             |
| 334     | Forward task duration. No explicit compaction threshold appeared in the isolated initialization probe.                                                       |
| 335     | No Interrupt or skill shell hooks registered.                                                                                                                |
| 336     | Inherit native permission classification and settings changes.                                                                                               |
| 337     | Close unfinished resumed tasks as stopped and preserve the reason.                                                                                           |
| 338     | SDK parity release.                                                                                                                                          |
| 339     | Enable interactive escalation for unchecked Auto actions only on supported versions.                                                                         |
| 340     | Managed effort UI deferred. MCP v2 remains a future peer change. Keep shell classification in F5.                                                            |
| 341     | No header helper configuration UI.                                                                                                                           |
| 342–344 | SDK parity releases.                                                                                                                                         |
| 345     | Send inline settings in initialize from 2.1.327. Preserve argv for older and unknown custom executables. Recognize skipped calls after an answered question. |
| 346     | Inherit strict input handling. No sandbox settings expansion.                                                                                                |
| 347     | Report failed backups in previews and rewind warnings. Profile isolation probe confirmed the instruction change.                                             |
| 348     | Use precise utilization where present and Unix seconds for retry reset hints. No terminal stop from retry telemetry.                                         |
| 349     | Inherit SDK option copying and MCP lifecycle fixes. MCP event subscriptions deferred.                                                                        |
| 350–351 | Inherit runtime fixes. SDK audit classifies 39 message discriminators.                                                                                       |

Run `bun apps/server/scripts/probe-claude-profile.ts` to repeat the 2.1.351 check with a disposable home, dummy credentials and a loopback endpoint. Requests contained markers from the profile and project instruction files, and omitted the default-home marker. The endpoint intentionally returned an error without running inference. No instructions were linked. Session startup exposed no effective auto-compact window. Native switching on flagged requests, the 64-child cap, background sleep, stricter CA checks and throttled suggestions remain runtime behavior. F5 leaves shell pressure reaping unset.

The bundled 2.1.351 executable contains bytecode without the authored JavaScript marker. The isolated [registration probe](../agent-browser.md) verified seven native host registrations, their origins, the wrapper and the connected MCP server on darwin-arm64. The static checker matched the binary and descriptor digests and retained the 2.1.317 floor. No new browser certification was issued.

The adapter suite exercises copied launch options across MCP reload and compaction and preserves a simulated managed checkpoint refusal in the dry run. With the real CLI and scripted loopback model replies, Plan initially dropped the Git and loop probes when Auto had no verdict. On 2.1.351 F5 uses plain Plan for read-only stages, with the mandatory hook and canUseTool classifier. Both session and local permission variants then passed all eleven shell checks. In a separate Accept edits probe, an attempted `mv` reached `canUseTool` once. The refusal left the original file in place and the destination absent. This exercised the CLI, hooks and real shell, with no authenticated model call. The authenticated Claude suite and a managed installation's actual policy refusal remain unverified.

## Release 6: SDK 0.3.326

Release 6 updates the bundled SDK from 0.3.317 to **0.3.326** and Claude Code from 2.1.317 to
**2.1.326**. Peer dependencies are unchanged (`@anthropic-ai/sdk >=0.93`,
`@modelcontextprotocol/sdk ^1.29`, `zod ^4`). Wire protocol stays 43: no decoded browser shape
changed.

### Why: the account email check in Full access

Claude Code 2.1.317 ships a built-in privacy plugin, `cc-plugin-privacy` (on by default). Its
`tool.check` hook returned `ask` for any Bash, Monitor, PowerShell, Tmux or web tool call whose
input held the signed-in account's email next to a network word (`https`, `curl`, `ssh`, ...).
A hook's ask survives `bypassPermissions`, and F5 forwards every CLI ask in Full access (ask
rules and policy can override it), so a command that legitimately sent the email, such as an
`X-Grafana-User` header, prompted on every call with only a one-time approval.

In 2.1.326 the plugin never asks. It refuses a call (the model is told to retry without the
address, or to have the person set it in an environment variable or run the command with `!`)
only when the email appears beside a client-identity marker: a User-Agent setting, a `From:`
header, `identity=`, `mailto=`, `git config user.email` and similar, or the email in a WebFetch
URL, or a file write or a script the command names that pairs the two. Anything else runs under
the normal permission flow. F5 still forwards CLI asks in Full access and never auto-approves by
matching `decisionReason` text. The plugin can be turned off only from user, `--settings` or
managed settings (`enabledPlugins: {"cc-plugin-privacy@builtin": false}`); F5 does not set it.

### Declaration diff and audit

- `bun run sdk:audit`: 39 message discriminators, all classified; no new deprecated references.
- `mcpServersDelivery: 'argv' | 'initialize'` and initialize `mcp_servers_applied`. A custom
  executable that leaves the option unset gets a `DeprecationWarning`; the default moves to
  `initialize` in a later release.
- `setMcpServers` documents that it also replaces in-process SDK servers: one the payload omits
  is disconnected. 0.3.317 already behaved this way (its implementation disconnects omitted
  `type: "sdk"` servers); only the documentation changed.
- Startup failure reasons `config_file_invalid` (with `invalid_config_file`) and
  `managed_settings_not_delivered`; result `credential_expires_at`.
- `resolveSettings().machinePolicy.didNotLoad`.
- `archiveSession`/`unarchiveSession`/`getSessionInfo`, `matchDeniedModels` (alpha),
  `reloadPlugins({ refuseIfBusy })` (`reload_plugins_refuse_if_busy_v1`), `mcp_call`
  `check_permissions`, `set_has_subscribers`, flag setting `permissions.denyInsteadOfPrompting`,
  `list_permission_rules` `withheld`, `init.plugin_errors[].managed_lock`, plugin `engines`.
- `BUILTIN_TOOL_NAMES` renames `ProposeGoal` to `SetGoal`. `SandboxSettings` is now derived from
  `PublishedSandboxSettingsSchema`. F5 references neither.
- Tool shapes: `propose_skills` accepts `edits`, Read results add `image_attached`/`page`, Artifact
  adds `folder_audience`, observers accept a comma list.
- Assistant `supersedes` is now also sent after a response whose tool call could not be parsed.

The Claude in Chrome descriptor check reports 2.1.326 as covered by the certified
`claude-chrome-darwin-arm64-2.1.317` floor, so no record is added or withdrawn.

### Adopted

- **MCP reload keeps F5's own servers.** `reconcileClaudeMcpServers` takes a `preserved` set and
  re-sends F5's in-process thread, preview and computer servers with every `setMcpServers`
  payload. Before, any MCP reload disconnected them. Preserved names are never owned, never
  reported as lingering, and a user server that reuses one is skipped with a notice.
- **MCP delivery.** The bundled runtime, or a custom executable reporting 2.1.326+
  (`CLAUDE_MCP_INITIALIZE_DELIVERY_MIN_VERSION`), launches with `mcpServersDelivery:
"initialize"`, so server `env` and `headers` stay off argv. Claude removes a launch server by
  omission only once a `setMcpServers` call has named it, so before admitting the first prompt
  F5 names the launch servers once. On 2.1.326 that call does not respawn them, and a later
  reload removes a dropped server in place, as the private path allowed before. A failed claim
  does not block the session; removal then waits for a restart. Every other executable, unknown
  versions included, gets an explicit `"argv"` and keeps the private path (header- and
  env-bearing servers installed over the control channel before a prompt is admitted). Recovery
  launches reuse the same options.
- **Session accept only when it saves something.** 2.1.325 offers a rule suggestion only when
  saving it would allow the call again. An ask without `suggestions` is presented with
  `suppressAlwaysAllowRule`, so the card offers one-time approval only. F5's preview mutate tools
  keep the session accept: it sets F5's own preview grant.
- **`config_file_invalid`.** F5 names the file and the backup from `invalid_config_file`, never
  from the error text. The backup may not parse either, so F5 asks to check it before restoring,
  and uses `backup_searched` to say when no backup was found. Not retried.
  `managed_settings_not_delivered` keeps Claude's message because F5 never sends managed
  settings in initialize.
- **`credential_expires_at`.** The real end can be up to 3 days earlier than the reported date,
  so F5 warns once per session per reported value when that earliest end is 7 days away or less
  ("may end as early as <date> (UTC)"), or has passed ("may end at any time"). The date is
  formatted in UTC so a remote server's locale and time zone do not show.
- **Managed policy load failures.** `resolveClaudeBypassAvailability` fails closed when
  `machinePolicy.didNotLoad` lists a source, naming it in the failure reason. Not cached.

### Not adopted

`archiveSession`/`unarchiveSession`/`getSessionInfo` (F5 owns its thread list),
`matchDeniedModels` (alpha), `reloadPlugins({ refuseIfBusy })` (F5 never reloads plugins),
`mcp_call` `check_permissions` (F5 approves app calls itself; routing them through Claude's
policy too would double-prompt), `set_has_subscribers` (F5 sets no stream hold),
`permissions.denyInsteadOfPrompting` (F5 answers every ask in `canUseTool`), the `propose_skills`
`edits` form, Read `image_attached`/`page`, Artifact `folder_audience`, observer lists and
`CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES`.

**Follow-up:** F5 does not honor assistant `supersedes` at all, after a refusal fallback or now
after an unparseable tool call. Removing already-projected items needs a canonical retraction
event and a wire protocol bump.

### Behavior changes absorbed

The privacy check is deny-only and broader (web fetch URLs, file writes, MCP calls, scripts a
command names). Sandboxed Bash follows the normal permission flow unless
`sandbox.autoAllowBashIfSandboxed` is set. The tool that finishes an MCP server sign-in asks even
under bypass; F5 forwards that ask. Unrecognized `claude-*` model IDs are assumed to have a 1M
context window. An `applyFlagSettings` value that would discard the flag layer now rejects; F5's
per-turn call already runs through the control-request failure path. A permission check that
fails after a hook's `allow` is decided as if no hook had answered (F5's mandatory hook never
returns allow). Saved Fable 5.1 picks migrate to `fable`, but F5 passes explicit model IDs.

### Live verification status

On 2026-11-17 the bundled 2.1.326 initialized in an isolated home with a stdio MCP server
carrying `env` and `mcpServersDelivery: "initialize"`: it reported `claude_code_version`
2.1.326, `hook_on_failure_supported: true`, `mcp_servers_applied: true`, and the capabilities
`ui_surface_v1`, `mcp_call_result_not_for_model_v1`, `mcp_call_check_permissions_v1`,
`voice_call_talk_line_v1`, `ui_pane_widget_v1` and `reload_plugins_refuse_if_busy_v1`.
With two env-bearing stdio servers launched through `createClaudeQueryWithPrivateMcp` in
initialize mode, dropping one removed it in place (`removed: ["b"]`) and neither server was
respawned. A malformed server (no `command`) was silently ignored, and a missing command failed
with `ENOENT ... posix_spawn 'stdio'`. Neither put the secret `env` value in stderr, the error or
the server status, so initialize delivery needs no extra scrubbing over the private path.
`test:claude:live` was not run: this environment has no authenticated Claude account. The
privacy check's allow and deny decisions in a real Full-access turn, and an MCP reload in a live
thread followed by an `f5_thread` call, are **unverified here**.
