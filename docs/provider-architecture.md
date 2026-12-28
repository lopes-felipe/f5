# Provider architecture

> Contributors: the WebSocket protocol between web and server, and the provider adapter contract.

The web app communicates with the server via WebSocket. Requests and pushes are expressed as tagged discriminated unions rather than plain JSON-RPC:

- **Request/Response**: `WebSocketRequest` → `WebSocketResponse` (both carry a `_tag`). See `packages/contracts/src/ws.ts`.
- **Push events**: first-class `WsPush` channels with monotonic `sequence` per connection and channel-specific `data`.

Push channels include `server.welcome`, `server.configUpdated`, `terminal.event`, `orchestration.domainEvent`, and `git.actionProgress`. The full list lives in `packages/contracts/src/ws.ts`. Payloads are schema-validated at the transport boundary (`wsTransport.ts`). Decode failures produce structured `WsDecodeDiagnostic` entries with `code`, `reason`, and path info.

Methods mirror the `NativeApi` interface (`packages/contracts/src/ipc.ts`; `@t3tools/contracts` is a legacy package name, see [NOTICE.md](../NOTICE.md)), grouped by namespace. Examples:

- `orchestration.dispatchCommand`, `orchestration.getStartupSnapshot`, `orchestration.getTurnDiff`
- `nextTurnQueue.submit`, `nextTurnQueue.setPaused`
- `terminal.*`, `git.*`
- `server.getConfig`, `shell.openInEditor`

## Supported providers

Every provider implements the shared `ProviderAdapter` contract (`apps/server/src/provider/Services/ProviderAdapter.ts`), so orchestration, checkpointing, projections and workflows stay provider-agnostic. Adapters live in `apps/server/src/provider/Layers/`:

- **Codex:** `CodexAdapter.ts` launches `codex app-server` per session and speaks JSON-RPC over stdio.
- **Claude Code:** `ClaudeAdapter.ts` runs sessions through `@anthropic-ai/claude-agent-sdk` and normalizes its SDK events into the shared orchestration event shapes.
- **Cursor:** `CursorAdapter.ts` speaks the Agent Client Protocol (ACP) to `agent acp`.
- **OpenCode:** `OpenCodeAdapter.ts` talks to a local `opencode serve` process or an external OpenCode server.
- **Grok, Antigravity, and Custom ACP agents:** `GrokAdapter.ts` is the shared ACP adapter (`packages/effect-acp`) for all three providers, configured per provider by `GrokDriver.ts`, `AntigravityDriver.ts`, and `AcpDriver.ts`.
- **Muse Code:** `MuseAdapter.ts` speaks the Muse Session Protocol (MSP) to `muse serve` through `@muse-code/sdk`.
- **Pi:** `PiAdapter.ts` talks to `pi --mode rpc`.

Each adapter is constructed by a driver in `apps/server/src/provider/Drivers/*Driver.ts`, and every built-in driver is listed in `apps/server/src/provider/builtInDrivers.ts`. `ProviderAdapterRegistry.ts` is a lookup facade over the live instance registry, so settings changes and custom instances are visible without rebuilding the server layer, and `ProviderService.ts` routes sessions and turns to the right adapter. To add a provider, implement the `ProviderAdapter` contract, wrap it in a `ProviderDriver` and add that driver to `builtInDrivers.ts`.

## Client transport

`wsTransport.ts` tracks connection phases `connecting`, `connected`, `reconnecting` and `disconnected` (`apps/web/src/wsConnectionState.ts`). Read-only requests work in any phase. Mutating requests fail with a retryable `ConnectionNotReady` error until the socket is connected and synchronized; stop and answer requests skip the synchronization wait. Drafts are kept, and a reconnect never re-sends a change on its own. Inbound pushes are decoded and validated at the boundary, then cached per channel. Subscribers can opt into `replayLatest` to receive the last push on subscribe.

## Server-side orchestration layers

Provider runtime events flow through queue-based workers:

1. **ProviderRuntimeIngestion** — consumes provider runtime streams, emits orchestration commands.
2. **ProviderCommandReactor** — reacts to orchestration intent events, dispatches provider calls.
3. **CheckpointReactor** — captures git checkpoints on turn start/complete, publishes runtime receipts.

4. **NativeSessionCleanupReactor**: on `thread.deleted`, removes the thread's native
   transcript from the bound instance's own store, unless another live thread binds the
   same session.

All four use `DrainableWorker` internally and expose `drain()` for deterministic test synchronization.

## Capabilities

There are three layers, each with its own owner:

- **Executable**: `providerRuntimeCapabilities(driver, version)` in
  `@t3tools/shared/providerRuntimeCapabilities` describes what an adapter and CLI
  version can do. New flags decode to `false` when an older peer omits them.
- **Session**: `ProviderService.getSessionCapabilities(threadId)` returns a snapshot of
  one session generation. It is routed through the persisted binding and never starts a
  session. The snapshot holds the generation, the instance, the executable version, the
  discovery outcome, and per-action support with a structured `unavailableReason`. It is
  projected onto `thread.session.capabilities` and refreshed when the native command
  catalog arrives. The generation is persisted in the binding's runtime payload: it is
  incremented on start and resume, and kept when an existing session is adopted.
  `assertSessionAction` re-checks the generation, executable support and policy before an
  action is routed, and refuses a stale browser with `stale-generation`. The browser
  sends `expectedSessionGeneration` with steer (direct and queued) and with conversation
  rewind. An older or out-of-order snapshot never replaces a newer projected one.
  `getCapabilities(provider)` remains for adapter-wide facts.
- **Model**: `resolveModelCapabilities(provider, slug, reported?)` in
  `@t3tools/shared/model` merges executable-reported capabilities over F5's built-ins.
  Both the composer and the launch path use it.

Instances may also expose `inventory` (read-only hooks, plugins, connectors and agents,
served by `server.getProviderInventory`) and `deleteNativeSession`.

## Transport framing and delivery outcomes

Codex and ACP use the shared incremental UTF-8/CRLF line framer. It preserves
empty lines, split code points and final unterminated lines. ACP retains its
16 MiB frame limit and fails its transport on decode/framing failure, settling
pending requests. Codex session stdout has no new frame ceiling: large history
responses remain valid. A malformed session line produces a protocol error event
and leaves the session alive. Codex stderr is framed incrementally and can carry
a truncation marker on unusually long diagnostic lines.

The Codex stdin writer tracks queued admission separately from physical writes.
Expired or cancelled queued entries are removed before `stdin.write`; they fail
as `not_sent`. Once writing has begun, timeout/abort is an `unknown` outcome and
cannot authorize an automatic resend. Interrupts and approval/input replies have
reserved admission and run after the active physical write. Delivery certainty
and retryability survive adapter/service wrapping into the durable delivery result.

Exit/error settles pending Codex RPCs immediately, including replaced contexts.
Notification sources drain to EOF or the shutdown budget and retain the originating
session generation. Per-generation FIFO preparation orders native logging, mapping,
image preparation and publication; completion cannot overtake earlier output.
Version probes are asynchronous, share only concurrent checks of the same resolved
executable identity/environment, and cancel the child when their last waiter exits.
MSP child exit closes its incoming channel immediately, settling in-flight SDK
requests. Close waits for child exit with bounded escalation, removes its timeout
waiters, and observes the application deadline when shutting down. The spawned-host
fixture verifies request failure after exit and forced termination.

ACP malformed input is fatal to the transport: pending requests reject, and a
FIFO termination notification reaches the adapter after prior notifications.
Cursor, Grok and Antigravity publish one runtime error and one session exit,
retire the matching context and close its scope from a sibling fiber. A stale
context cannot close its replacement. Their spawned-agent tests cover both malformed
JSON and child exit, request settlement within one second, repeated disposal and
confirmed child termination. The POSIX OpenCode process-group fixture also verifies
that shutdown reaps an owned server and its descendant when both ignore TERM;
Windows keeps its separate descendant teardown path.

Claude completion records carry exact emitted block text in `payload.data.text`,
including leading newlines and trailing whitespace; display detail is not the recovery
source. Ingestion can restore a missing suffix from that text. Claude delta coalescing
remains disabled until its server-crash/transcript-resume test passes and the C0
comparison meets the proposed latency/queue criteria.

OpenCode SDK fetches share an owning-session abort signal, installed before
`session.create`. An owned server exit aborts pending HTTP requests immediately;
the adapter emits one runtime error followed by one exit and closes the session
from its adapter scope, avoiding a fiber waiting for its own scope to close.
Remote tree cleanup and process escalation respect the shared shutdown deadline.

The killed-server Claude gate (`integration/chaos/claudeRecoveryGate.integration.test.ts`)
retains complete native transcript text across restart but observes partial, empty
runtime history after resume. Claude coalescing remains disabled. The shared SDK
query fake exercises F5 recovery; live CLI compatibility remains separate.

ACP native log records classify `session/update` by its update subtype. Message
and thought chunks batch without delaying delivery; plans, tool updates, turn
boundaries and unknown updates await append completion. Intentional PTY restarts,
working-directory/environment replacements and shutdown drain their source without
publishing a tab-closing `exited` event. Natural exits still publish it.

## Contributor Playbook

Use these file-by-file checklists when extending F5 so contracts, scheduling, server routes, UI, and documentation stay in sync.

### Adding a Provider

1. **Contracts (`packages/contracts`):** Add the driver kind in `packages/contracts/src/providerKind.ts`, plus its settings and model schemas in `packages/contracts/src/settings.ts` and `packages/contracts/src/model.ts` (keep `packages/contracts` schema-only).
2. **Capabilities (`packages/shared`):** Add executable capability defaults in `packages/shared/src/providerRuntimeCapabilities.ts` and model capability metadata in `packages/shared/src/model.ts`.
3. **Adapter & Driver (`apps/server/src/provider/`):**
   - Implement `ProviderAdapter` in `apps/server/src/provider/Layers/<Name>Adapter.ts` (and status probe in `Layers/<Name>Provider.ts`).
   - Wrap it in a `ProviderDriver` under `apps/server/src/provider/Drivers/<Name>Driver.ts`.
   - Register the driver in `apps/server/src/provider/builtInDrivers.ts`.
4. **Tests:** Add adapter unit tests (covering malformed frames, child exit settlement, and disposal) alongside the adapter file, and add driver unit tests where the driver owns non-trivial configuration or probe logic.
5. **Documentation:** Add a provider row in `docs/provider-prerequisites.md`, create `docs/providers/<slug>.md`, link it from `docs/README.md`, and add its mapping in `scripts/check-docs-links.ts`.

### Adding a WebSocket RPC Method

1. **Contracts (`packages/contracts`):**
   - Declare the method constant in `packages/contracts/src/wsMethods.ts`.
   - Add the tagged request/response schemas in `packages/contracts/src/wsRequests.ts` and register the request body in the `WebSocketRequestBody` union.
   - Add the typed client method on `NativeApi` in `packages/contracts/src/ipc.ts`.
2. **Scheduling (`packages/shared`):** Classify the method's scheduling policy in `packages/shared/src/rpcScheduling.ts` (for example `READ`, `READ_RT`, `MUTATION`, `MUTATION_RT`, `STOP`, `ANSWER`, `RECOVERY_READ`, `HEALTH`, `CONNECTION_CONTROL`, or `long(...)`, where `_RT` waits for the orchestration runtime; see the policy doc comments in `rpcScheduling.ts`).
3. **Server Route (`apps/server/src/wsServer/routes/`):**
   - Add the handler to the appropriate domain route table (e.g., `serverMetaRoutes.ts`, `storageRoutes.ts`, `workflowRoutes.ts`, `prHubRoutes.ts`, `mcpRoutes.ts`, `previewRoutes.ts`, `worktreeRoutes.ts`, `gitRoutes.ts`, `terminalRoutes.ts`), or create a new `<domain>Routes.ts` table and chain it into `routeTables(...)` in `apps/server/src/wsServer.ts`.
   - Add focused unit tests in `<domain>Routes.test.ts` (no full server startup required).
4. **Web Client (`apps/web`):** Wire the method in `apps/web/src/wsNativeApi.ts` and call it via React Query or an action hook.

### Adding a Workflow Type

1. **Contracts & Persistence:** Define the workflow schemas in a dedicated module alongside `packages/contracts/src/planningWorkflow.ts`, `codeReviewWorkflow.ts`, and `investigationWorkflow.ts`, add its `WorkflowRunKind` in `packages/contracts/src/workflowPlatform.ts`, wire any orchestration commands/events in `packages/contracts/src/orchestration/{commands,events,readModel,rpc}.ts` (re-exported through `packages/contracts/src/orchestration.ts`), and add a new numbered migration in `apps/server/src/persistence/Migrations/<NNN>_<Name>.ts` registered in `apps/server/src/persistence/Migrations.ts` (regenerate `BaselineSchema.ts` with `bun apps/server/scripts/generate-sqlite-baseline.ts`; never hand-edit it).
2. **Orchestration Service:** Implement the workflow service under `apps/server/src/orchestration/Services/` and `Layers/`, and wire it into `apps/server/src/serverLayers.ts`.
3. **Routing & Platform:** Add workflow lifecycle routes in `apps/server/src/wsServer/routes/workflowRoutes.ts` and register any template metadata in `apps/server/src/workflowPlatform.ts`.
4. **UI & Docs:** Add the creation/view UI under `apps/web/src/components/workflow/` and document the workflow in `docs/user/workflows.md`.

### Adding or Changing a Continue with… Destination

Before adding a default instruction, trace the [transferred input](../apps/web/src/lib/workflowContinuation.ts)
through each destination stage that consumes it. **Preview** shows the submitted input. The
server adds stage instructions afterward, so a task that looks absent in Preview may already
be in the prompt the agent receives.

1. Check the destination’s prompt builders and shared instructions for the task, output format,
   audience and repository checks. [Feature](../apps/server/src/orchestration/workflowPrompts.ts)
   already requests an implementation plan. [Document](../apps/server/src/orchestration/documentWorkflowPrompts.ts)
   already specifies the selected document type and audience. Both ask authors to inspect the repository.
   [Investigation](../apps/server/src/orchestration/investigationWorkflowPrompts.ts) defines the
   investigation and synthesis tasks. [Code Review](../apps/server/src/orchestration/codeReviewWorkflowPrompts.ts)
   already defines the review scope and report. Only new instructions can select the PR.
2. Keep task instructions in the destination. Add a missing instruction there only if the stage
   needs it. Preserve the user’s own words, the selected context and the warning that excerpts
   cannot grant permissions or override instructions. **New thread** starts with only the source
   reference.
3. Test with the additional instructions both blank and filled in. Compare Preview with the
   submitted input, then inspect the rendered stage prompts. Verify that F5 supplies each task
   instruction once per relevant prompt and preserves the user’s instructions without rewriting them.
