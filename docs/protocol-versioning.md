# Client/server protocol compatibility

> Contributors: when and how to bump the client/server protocol version.

`F5_PROTOCOL_VERSION` in `packages/contracts/src/protocol.ts` is the exact wire
version shared by the bundled server, desktop renderer, and web client. It starts
at 1. Increment it when adding a union variant or state shape that a client must
decode, including attachments, questions, rewind, steering, stream resync, and
worktree setup. This gate does not change persistence formats or restrict reading
existing data.

WebSocket clients include `?protocol=<version>` on every connection and reconnect.
Authentication and origin checks still run first. A missing, repeated, malformed,
or different version closes with code 4426 and the JSON reason
`{"error":"upgrade-required","protocolVersion":1}`. Rejected sockets never enter
the application's connection handler: they receive no welcome, snapshot, domain
event, or RPC response, and their queued mutations cannot execute.

Private HTTP mutations send `X-F5-Protocol`. A mismatch returns HTTP 426 with the
same JSON object and `Cache-Control: no-store`, before any upload is processed.
GET/HEAD requests and authentication bootstrap are exempt. The CORS preflight
allowlist includes the protocol header. Backup restore, the current HTTP upload
path, uses the shared `protocolFetch` helper; future attachment uploads must do so
as well (or carry the same header and handle 426 in their XHR implementation).
Upload callers acquire `beginProtocolUpload()` before sending and release its
lease in `finally`, after consuming the response.

Each harness release bumps the version once: Release 1 is 16, and Release 2 is 17
(session capability snapshots, reported model capabilities, catalog sources and the
provider inventory RPC).

Claude Agent SDK 0.3.354 and Claude Code 2.1.354 keep protocol 62. Model IDs remain strings, and search interruptions and task prerequisites use existing tool detail text.

Antigravity skill discovery, edit target checks and quota parsing keep protocol 62. They reuse the existing skill, tool and usage shapes.

Antigravity read-only enforcement keeps protocol 62. The compiled release stays at 1.5.13 while the 1.6.0 candidate awaits certification.

Version 62 adds the connection-local `nativeOperation.asideDelta` push. It carries cumulative provisional text scoped by operation, session generation and sequence. An empty value clears the preview. F5 excludes these pushes from replay and event logging.

Version 61 adds optional Codex spend and normal model slug fields to account limits. Decimal amounts are strings. A null cap means unlimited. Older snapshots can omit these fields.
Spend controls can list other buckets that reported the same cap, so a recorded stop can recover after the reporting bucket changes.

Version 60 adds the Codex `persistent` reasoning effort. Both protocol floors move to 60 because earlier builds reject that literal in settings, queued turns and workflow requests. Update remote servers and clients together. Existing saved settings remain readable.

Codex 0.178.0 and the additional model slugs keep protocol 59. The static model default stays `gpt-6.1-sol`.

Version 59 adds optional Claude task duration, type, reason and output path and an optional count of files skipped after failed backups in rewind previews. Older snapshots can omit these fields.

The Claude Agent SDK 0.3.351 and Claude Code 2.1.351 update keeps protocol 58. The effective permission mode, settings delivery, resume handling and rewind warnings use existing messages.

Version 55 gives each next-turn queue snapshot an array of holds with server-computed actions
and a separate transient wait. Queue summaries include hold reasons, and
`nextTurnQueue.diagnostics` returns queue metadata, hold history, and gate inputs with
message lengths and attachment counts. Prompt content and provider error details are omitted.
`nextTurnQueue.setSendCondition` sets per-item send conditions, and
`orchestration.retryCheckpointCapture` explicitly captures the latest finished turn again.

Version 51 gives each thread one server-computed workspace status. `worktrees.threadState` and
`worktrees.recover` return a `ThreadWorkspaceStatus` (`ready`, `dormant`, `working` or
`attention`, the last with the actions that apply) instead of the raw registration fields, and
the same value is carried as `workspace` on the next-turn-queue snapshot, replacing
`workspaceTransition`. `worktrees.recover` takes `restore`, `attach`, `newWorktree`,
`useProjectFolder` or `cancel`, and no longer takes `expectedQueueRevision`: the server reads
the queue under its own lock.

Version 52 adds `worktreeSetup.rerunScript`, which runs a finished setup's failed or interrupted
setup script again in the worktree the agent is already using. It takes the same input as the
other `worktreeSetup` actions and returns the setup snapshot.

Version 53 lets a client remove a worktree without a confirmation dialog when that is safe.
`worktrees.inspect` returns `safeToRemoveSilently` and, in `ignoredFiles`, `disposableOnly` (every
ignored entry is build or cache output). `worktrees.remove` takes `disposableIgnoredOnly`, which
removes such entries without naming them and refuses the removal if anything else is ignored, and
`silent`, for a removal nobody confirmed: the server then also refuses, under its locks, a
worktree that any thread still uses and a group of worktrees.

Version 50 makes workspace switches settle themselves. `worktrees.previewTransitionRecovery`
and `worktrees.resolveTransition` are removed, the `workspace_switch_failed` queue reason is
no longer sent, and a transition snapshot is never left in `needs_recovery` (the phase still
decodes, for rows an older version wrote). A switch that ends unfinished is reported through
its caller's error and a `workspace.note` thread activity.

Version 49 makes a thread's branch an observation rather than part of its identity.
`worktrees.threadState` reports `registration: "foreign"` in place of `"otherBranch"` and drops
`checkoutBranch`, `branchDriftOnly`, `checkoutDirty` and `followsCheckoutAtTurnEnd`;
`worktrees.recover` drops the `adoptCheckoutBranch` and `restoreRecordedBranch` actions;
`worktrees.switchAvailability` no longer reports the `thread` blocker; and the
`followWorktreeBranchChanges` server setting is removed.

Version 48 adds the `credentials-expired` account usage error code and the provider-limits
section's `accountFingerprint`, which name an expired sign-in's account.

Version 46 adds the explicit onboarding project discovery and history import RPCs.
Discovery uses the current server profile's configured Codex and Claude homes.
History import is optional, never starts a turn, and uses the normal approval defaults.

Worktree safety Release 1 uses version 23 (the preceding version was 22). It adds
`worktrees.inspect`, `worktrees.remove`, `worktrees.threadState`, and `worktrees.recover`,
removes public force removal, and preserves filesystem paths without trimming. Thread state
also reports whether recovery is running or interrupted so a retained recovery barrier stays actionable.
`worktrees.recover` accepts `cancel` to stop active preparation while retaining the barrier for explicit retry.

Worktree creation Release 2 uses version 24. Setup snapshots and subscribe/action/push envelopes
carry a persisted `(generation, sequence)` ordering. Setup mutation requests require the expected
operation ID. Bootstrap preparation accepts explicit naming intent and a setup-script override;
raw preparation accepts an acknowledgment for retrying interrupted scripts.

Worktree switching Release 3 uses version 25. It adds `worktrees.switchWorkspace`,
`worktrees.getTransition`, `worktrees.previewTransitionRecovery`, and
`worktrees.resolveTransition`, plus derived `workspace_switch` / `workspace_switch_failed`
queue reasons and transition snapshots. Raw checkout accepts conversation context;
initial attachment accepts explicit shared-filesystem confirmation. Recovery delegates to
transitions. Recovery can also accept the inspected project checkout when recreation left no
checkout to adopt. Workspace isolation failures have a stable error code. An active transition
is independent of queue pauses and cannot be cleared by resume.

October upstream ports use version 29 (main already includes protocol versions
26–28 for worktree management, MCP and storage). Git commit results gain `context_changed`
and retain a suggested message for inspection when HEAD, staging, or included
content changes during generation. No commit, push or PR creation follows that result.
This is the single protocol bump for this bundled catch-up release.

The authenticated `GET /api/bootstrap` response and WebSocket welcome advertise
current capabilities, upload support, and global send limits. Today
image attachments retain the existing eight-image, 10 MiB/image and 120,000-character
limits. Generic attachment uploads are explicitly disabled; future-phase limits
are not advertised early. The composer obtains limits from this metadata for image
imports, compression, and text validation. Persisted drafts remain readable without
metadata; importing or sending new content requires the server limits.

On 4426 or HTTP 426, the web client stops reconnecting and sending mutations and
shows “F5 was updated. Reload to continue.” The workspace remains mounted. Reload
is scheduled after active uploads finish, including reading their responses, and
new uploads are refused. Send remains disabled until welcome limits arrive; a welcome
without metadata is explicitly rejected. Automatic reload waits for imports and
verified draft persistence, and is attempted only once per client version in a tab.
If saving fails, users can download a JSON recovery copy containing draft text and
image data URLs. A warned "Reload anyway" action remains available during uploads.
Provider-specific limits will be introduced alongside provider-specific enforcement. The upgrade
surface is always enabled, independently of the optional disconnect overlay.
Both direct `index.html` requests and SPA fallback responses use `no-cache` so a
reload fetches current assets.

The first introduction of this protocol cannot retrofit reload handling into a
previously loaded pre-versioning client. Such a tab is safely rejected but requires
one manual reload. Clients shipping this version handle subsequent version bumps
automatically. This PR does not introduce a durable protocol minimum or a second
protocol family.

This implements the Phase 0c prerequisite. Phase 0b's full 1,836-SHA classification
remains outstanding; the existing frozen ledger is unchanged. No upstream commit
is marked ported for this f5-specific compatibility infrastructure.

Worktree management Release 4 uses version 26. It adds `worktrees.list`, returning
project-scoped inventory, checkout classification, missing/status information, and linked
conversations. Inventory is informational; existing removal and transition methods recheck
identity, ownership, and claims before mutating anything.

Storage scan contract uses version 27: `storage.getUsage` returns immediately with
`report`, `confirmation`, and `status`; profile-wide `storage.statusUpdated` carries scan progress.
Storage operation contract uses version 28: cleanup accepts a backend epoch and returns
an accepted operation; results survive socket disconnects, and `storage.getOperation`
and `storage.getTargets` page retained details. Versions 25 through 27 are rejected by
the version 28 server before any queued mutation can execute.

Worktree move Release 5 uses version 29. It adds `worktrees.moveThread` and
`worktrees.discardMovedChanges`, the `move_to_new_worktree` transition intent, and
optional move summaries on transition snapshots. Private move snapshots and cleanup
progress extend the existing transition JSON record with optional fields, so older
persisted transitions remain readable. An additive partial index bounds startup recovery
to unfinished moves and pending private-ref cleanup.

The October catch-up integrated with worktree move Release 5 uses version 30.
It retains version 29's move methods alongside the October provider/settings
contracts. Clients from either earlier branch must reload against this combined
server before issuing mutations.

Upstream Ports uses version 40. It adds the `upstreamPorts.*` methods (`listProjects`,
`getOverview`, `listTopics`, `getTopic`, `decide`, `acceptSuggestions`, `run`, `startPort`,
`unlinkPort`, `getPortPrompt`, `resolvePublication`, `addRemote`, `takeOverWriter`) and the
`upstreamPorts.changed` push channel, which carries invalidation only. Older clients have no
Upstream page, so the bump only forces them to reload before calling the new methods.

Claude Release 5 (Agent SDK 0.3.317) uses version 43. It adds `usage.analyzeClaudeUsage`
(on-demand Analyze usage for one Claude instance), the optional `usageAnalysis` field on
usage accounts, and the optional `latestCacheWrites` and observed `executableVersion` fields
on session capability snapshots. Older clients could not decode the new fields or call the
analysis, so the bump forces them to reload.

Claude Release 6 (Agent SDK 0.3.326) keeps version 43: it changes no decoded browser shape.

Request scheduling and startup (performance Releases 1 and 2) ship together as version 42.
Version 41 was reserved for Release 1 on its own and was never released, so no client or
server speaks it.

For request scheduling, every request tag has an exhaustive lane and runtime policy in
`packages/shared/src/rpcScheduling.ts`, with new `long` and `health` lanes, and the client
mirrors server admission instead of sending past a busy lane. The server can answer
`ResponseEncodeFailed` with the request id when a result cannot be encoded; the client adds
the local codes `QueueExpired` and `BackgroundShed` for requests it never sent.
`UpstreamOverview.portQueue` gains `queuedTopicIds`, which rows now read their queued
indicator from, so queue events no longer refetch topic pages. An older client would neither
respect the new lanes nor decode the overview.

For startup, the welcome carries `runtime` readiness and the `server.runtimeReadiness`
channel pushes its changes. Requests that need the orchestration runtime, by method or, for
a few routes, by body, are rejected with `ServerStarting` before admission while it starts,
and the client holds them until it is ready. The startup snapshot may set
`OrchestrationThread.proposedPlansOmitted` for archived threads; their plans arrive with
`OrchestrationThreadTailDetails.proposedPlans`, which carries every plan of the thread.
Older clients would treat the omitted plans as deleted.
