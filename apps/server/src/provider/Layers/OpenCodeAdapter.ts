import * as NodeOS from "node:os";

import { ServerShutdown } from "../../shutdown.ts";
import type { ProviderAdapterSessionStartInput } from "../Services/ProviderAdapter.ts";
import {
  AGENT_AUTOMATION_SUPPORT,
  OPENCODE_EXTERNAL_AUTOMATION_REASON,
} from "@t3tools/shared/agentAutomationSupport";
import { providerRuntimeCapabilities } from "@t3tools/shared/providerRuntimeCapabilities";
import { loadOpenCodeCommands } from "../opencodeRuntime.ts";
import { leadingSlashCommandName } from "../nativeCommandInput.ts";
import { openCodeClaudeUsageLimit } from "../usageLimitMessages.ts";
import { providerRetryDelayMs } from "../providerRetryDelay.ts";
import {
  EventId,
  type OpenCodeSettings,
  ProviderInstanceId,
  type ProviderKind,
  type ProviderRuntimeEvent,
  type ProviderSession,
  RuntimeItemId,
  RuntimeRequestId,
  ThreadId,
  type ToolLifecycleItemType,
  TurnId,
  type UserInputQuestion,
  type WorkflowTurnExecutionProfile,
} from "@t3tools/contracts";
import {
  Cause,
  Deferred,
  Fiber,
  FileSystem,
  Effect,
  Exit,
  Queue,
  Random,
  Ref,
  Option,
  Path,
  Scope,
  Stream,
  Schedule,
} from "effect";
import type {
  OpencodeClient,
  Part,
  PermissionRequest,
  PermissionRuleset,
  QuestionRequest,
} from "@opencode-ai/sdk/v2";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { timeOrderedUuid } from "@t3tools/shared/ids";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import {
  writeProviderEventLog,
  type EventNdjsonLogger,
  makeEventNdjsonLogger,
} from "./EventNdjsonLogger.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import { type OpenCodeAdapterShape } from "../Services/OpenCodeAdapter.ts";
import {
  loadOpenCodeSkills,
  buildOpenCodeChildPermissionRules,
  buildOpenCodePermissionRules,
  buildOpenCodeWorkflowPermissionRules,
  permissionRulesetEquals,
  OpenCodeRuntime,
  OpenCodeRuntimeError,
  openCodeQuestionId,
  openCodeRuntimeErrorDetail,
  parseOpenCodeModelSlug,
  runOpenCodeSdk,
  toOpenCodeFileParts,
  toOpenCodePermissionReply,
  toOpenCodeQuestionAnswers,
  type OpenCodeServerConnection,
} from "../opencodeRuntime.ts";
import {
  describeMcpHubOmissions,
  type McpHubOmission,
  type McpHubShape,
} from "../../mcp/hub/McpHub.ts";
import { hubEndpointsToOpenCodeServers } from "../../mcp/hub/openCodeHubServers.ts";
import { normalizeSupportedSlashCommands } from "../supportedSlashCommands.ts";
import { openCodeTodoPlan } from "../openCodeTodos.ts";
import { makeOperationGate } from "../operationGate.ts";
import {
  isOpenCodeNotFound,
  getOpenCodeResumeSession,
  isSameOpenCodeDirectory,
  OPENCODE_RESUME_VERSION,
  parseOpenCodeResume,
} from "../openCodeResume.ts";
import { buildProviderAttachmentRuntimeContext } from "../attachmentRuntimeContext.ts";
import {
  isOpenCodePasswordUnavailable,
  OPENCODE_PASSWORD_UNAVAILABLE,
} from "../../serverSettingsSecrets.ts";
import {
  assertReadOnlyProjectConfig,
  findOpenCodeProjectPluginConflict,
} from "../readOnlyProjectConfig.ts";

const PROVIDER: ProviderKind = "opencode";

/**
 * The environment of a read-only stage's own OpenCode server: OpenCode then skips the
 * repository's `opencode.json`, `.opencode` folders (plugins, agents, commands) and `AGENTS.md`,
 * since project plugins run code when the server starts.
 */
export function readOnlyOpenCodeEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  return { ...(environment ?? process.env), OPENCODE_DISABLE_PROJECT_CONFIG: "1" };
}

interface OpenCodeTurnSnapshot {
  readonly id: TurnId;
  readonly items: Array<unknown>;
}

type OpenCodeSubscribedEvent =
  Awaited<ReturnType<OpencodeClient["event"]["subscribe"]>> extends {
    readonly stream: AsyncIterable<infer TEvent>;
  }
    ? TEvent
    : never;

type OpenCodeTextPart = Extract<Part, { type: "text" | "reasoning" }>;
type OpenCodeTextPartState = Pick<OpenCodeTextPart, "id" | "messageID" | "type" | "time"> & {
  text: string | undefined;
  emittedText: string | undefined;
  completed: boolean;
};

interface OpenCodeSessionContext {
  readonly eventIdentity: ProviderAdapterSessionStartInput["mcpEventIdentity"];
  session: ProviderSession;
  readonly client: OpencodeClient;
  readonly nativeCommands: Set<string>;
  readonly commandReceipts: Map<string, Deferred.Deferred<void>>;
  readonly server: OpenCodeServerConnection;
  readonly directory: string;
  readonly openCodeSessionId: string;
  readonly relatedSessionIds: Set<string>;
  readonly resolvedRequestIds: Set<string>;
  readonly autoRepliedRequestIds: Set<string>;
  workflowExecutionProfile: WorkflowTurnExecutionProfile | undefined;
  /** F5 started this session's server with `OPENCODE_DISABLE_PROJECT_CONFIG`. */
  readonly projectConfigDisabled: boolean;
  readonly pendingPermissions: Map<string, PermissionRequest>;
  readonly pendingQuestions: Map<string, QuestionRequest>;
  readonly messageRoleById: Map<string, "user" | "assistant">;
  // Completed text remains editable; other native payloads need not be retained.
  readonly textPartsByMessageId: Map<string, Map<string, OpenCodeTextPartState>>;
  activeTurnId: TurnId | undefined;
  todoRevision: number;
  todoSignature: string | undefined;
  reconcilingTodoTurnId?: TurnId;
  interruptingTurnId?: TurnId;
  currentTurnStartedAt?: number;
  activeAgent: string | undefined;
  activeVariant: string | undefined;
  /**
   * One-shot guard flipped by `stopOpenCodeContext` / `emitUnexpectedExit`.
   * The session lifecycle is owned by `sessionScope`; this Ref exists only
   * so concurrent callers can race the transition safely via `getAndSet`.
   */
  readonly stopped: Ref.Ref<boolean>;
  /**
   * Sole lifecycle handle for the session. Closing this scope:
   *   - aborts the `AbortController` registered as a finalizer
   *     (cancels the in-flight `event.subscribe` fetch),
   *   - interrupts the event-pump and server-exit fibers forked
   *     via `Effect.forkIn(sessionScope)`,
   *   - tears down the OpenCode server process for scope-owned servers.
   */
  readonly sessionScope: Scope.Closeable;
  readonly eventsAbortController: AbortController;
}

export interface OpenCodeAdapterLiveOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly environment?: NodeJS.ProcessEnv;
  readonly mcpHub?: McpHubShape;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Map a tagged OpenCodeRuntimeError produced by {@link runOpenCodeSdk} into
 * the adapter-boundary `ProviderAdapterRequestError`. SDK-method-level call
 * sites pipe through this in `Effect.mapError` so they never build the error
 * shape by hand.
 */
const toRequestError = (cause: OpenCodeRuntimeError): ProviderAdapterRequestError =>
  new ProviderAdapterRequestError({
    provider: PROVIDER,
    method: cause.operation,
    detail: cause.detail,
    cause: cause.cause,
  });

/**
 * Map a `Cause.squash`-ed failure into a `ProviderAdapterProcessError`. The
 * typed cause is usually an `OpenCodeRuntimeError` (from {@link runOpenCodeSdk}),
 * in which case we preserve its `detail`; otherwise we fall back to
 * {@link openCodeRuntimeErrorDetail} for unknown causes (defects, etc.).
 */
const toProcessError = (threadId: ThreadId, cause: unknown): ProviderAdapterProcessError =>
  new ProviderAdapterProcessError({
    provider: PROVIDER,
    threadId,
    detail: OpenCodeRuntimeError.is(cause) ? cause.detail : openCodeRuntimeErrorDetail(cause),
    cause,
  });

const buildEventBase = (input: {
  readonly providerInstanceId?: import("@t3tools/contracts").ProviderInstanceId;
  readonly sessionGeneration?: number;
  readonly threadId: ThreadId;
  readonly turnId?: TurnId | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly raw?: unknown;
}): Effect.Effect<
  Pick<
    ProviderRuntimeEvent,
    | "eventId"
    | "provider"
    | "threadId"
    | "createdAt"
    | "turnId"
    | "itemId"
    | "requestId"
    | "raw"
    | "providerInstanceId"
    | "sessionGeneration"
  >
> =>
  Random.nextUUIDv4.pipe(
    Effect.map((uuid) => ({
      eventId: EventId.make(timeOrderedUuid(uuid)),
      provider: PROVIDER,
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
      ...(input.sessionGeneration !== undefined
        ? { sessionGeneration: input.sessionGeneration }
        : {}),
      threadId: input.threadId,
      createdAt: input.createdAt ?? nowIso(),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.itemId ? { itemId: RuntimeItemId.make(input.itemId) } : {}),
      ...(input.requestId ? { requestId: RuntimeRequestId.make(input.requestId) } : {}),
      ...(input.raw !== undefined
        ? {
            raw: {
              source: "opencode.sdk.event",
              payload: input.raw,
            },
          }
        : {}),
    })),
  );

function toToolLifecycleItemType(toolName: string): ToolLifecycleItemType {
  const normalized = toolName.toLowerCase();
  if (normalized === "todowrite" || normalized === "todoread") return "dynamic_tool_call";
  if (normalized === "shell" || normalized.includes("bash") || normalized.includes("command")) {
    return "command_execution";
  }
  if (
    normalized.includes("edit") ||
    normalized.includes("write") ||
    normalized.includes("patch") ||
    normalized.includes("multiedit")
  ) {
    return "file_change";
  }
  if (normalized.includes("web")) {
    return "web_search";
  }
  if (normalized.includes("mcp")) {
    return "mcp_tool_call";
  }
  if (normalized.includes("image")) {
    return "image_view";
  }
  if (
    normalized.includes("task") ||
    normalized.includes("agent") ||
    normalized.includes("subtask")
  ) {
    return "collab_agent_tool_call";
  }
  return "dynamic_tool_call";
}

function mapPermissionToRequestType(
  permission: string,
): "command_execution_approval" | "file_read_approval" | "file_change_approval" | "unknown" {
  switch (permission) {
    case "bash":
      return "command_execution_approval";
    case "read":
      return "file_read_approval";
    case "edit":
      return "file_change_approval";
    default:
      return "unknown";
  }
}

function mapPermissionDecision(reply: "once" | "always" | "reject"): string {
  switch (reply) {
    case "once":
      return "accept";
    case "always":
      return "acceptForSession";
    case "reject":
    default:
      return "decline";
  }
}

function ensureSessionContext(
  sessions: ReadonlyMap<ThreadId, OpenCodeSessionContext>,
  threadId: ThreadId,
): OpenCodeSessionContext {
  const session = sessions.get(threadId);
  if (!session) {
    throw new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
    });
  }
  // `ensureSessionContext` is a sync gate used from both sync helpers and
  // Effect bodies. `Ref.getUnsafe` is an atomic read of the backing cell —
  // no fiber suspension required, which keeps this callable everywhere.
  if (Ref.getUnsafe(session.stopped)) {
    throw new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
    });
  }
  return session;
}

function normalizeQuestionRequest(request: QuestionRequest): ReadonlyArray<UserInputQuestion> {
  return request.questions.map((question, index) => ({
    id: openCodeQuestionId(index, question),
    header: question.header,
    question: question.question,
    options: question.options.map((option) => ({
      label: option.label,
      description: option.description,
    })),
    ...(question.multiple === undefined ? {} : { multiSelect: question.multiple }),
    ...(question.custom === undefined ? {} : { allowCustomAnswer: question.custom }),
  }));
}

function resolveTextStreamKind(part: Pick<Part, "type">): "assistant_text" | "reasoning_text" {
  return part.type === "reasoning" ? "reasoning_text" : "assistant_text";
}

function retainOpenCodeTextPart(
  context: OpenCodeSessionContext,
  part: OpenCodeTextPart,
): OpenCodeTextPartState {
  const parts =
    context.textPartsByMessageId.get(part.messageID) ?? new Map<string, OpenCodeTextPartState>();
  const previous = parts.get(part.id);
  const state: OpenCodeTextPartState = {
    id: part.id,
    messageID: part.messageID,
    type: part.type,
    ...(part.time !== undefined ? { time: part.time } : {}),
    text: part.text,
    emittedText: previous?.emittedText,
    completed: previous?.completed ?? false,
  };
  parts.set(part.id, state);
  context.textPartsByMessageId.set(part.messageID, parts);
  return state;
}

function commonPrefixLength(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

function suffixPrefixOverlap(text: string, delta: string): number {
  const maxLength = Math.min(text.length, delta.length);
  for (let length = maxLength; length > 0; length -= 1) {
    if (text.endsWith(delta.slice(0, length))) {
      return length;
    }
  }
  return 0;
}

function resolveLatestAssistantText(previousText: string | undefined, nextText: string): string {
  if (previousText && previousText.length > nextText.length && previousText.startsWith(nextText)) {
    return previousText;
  }
  return nextText;
}

export function mergeOpenCodeAssistantText(
  previousText: string | undefined,
  nextText: string,
): {
  readonly latestText: string;
  readonly deltaToEmit: string;
} {
  const latestText = resolveLatestAssistantText(previousText, nextText);
  const previous = previousText ?? "";
  const prefixLength = latestText.startsWith(previous)
    ? previous.length
    : commonPrefixLength(previous, latestText);
  return {
    latestText,
    deltaToEmit: latestText.slice(prefixLength),
  };
}

export function appendOpenCodeAssistantTextDelta(
  previousText: string,
  delta: string,
): {
  readonly nextText: string;
  readonly deltaToEmit: string;
} {
  const deltaToEmit = delta.slice(suffixPrefixOverlap(previousText, delta));
  return {
    nextText: previousText + deltaToEmit,
    deltaToEmit,
  };
}

function isoFromEpochMs(value: number | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return new Date(value).toISOString();
}

function messageRoleForPart(
  context: OpenCodeSessionContext,
  part: Pick<Part, "messageID" | "type">,
): "assistant" | "user" | undefined {
  const known = context.messageRoleById.get(part.messageID);
  if (known) {
    return known;
  }
  return part.type === "tool" ? "assistant" : undefined;
}

function detailFromToolPart(part: Extract<Part, { type: "tool" }>): string | undefined {
  switch (part.state.status) {
    case "completed":
      return part.state.output;
    case "error":
      return part.state.error;
    case "running":
      return part.state.title;
    default:
      return undefined;
  }
}

function toolStateCreatedAt(part: Extract<Part, { type: "tool" }>): string | undefined {
  switch (part.state.status) {
    case "running":
      return isoFromEpochMs(part.state.time.start);
    case "completed":
    case "error":
      return isoFromEpochMs(part.state.time.end);
    default:
      return undefined;
  }
}

function sessionErrorMessage(error: unknown): string {
  if (!error || typeof error !== "object") {
    return "OpenCode session failed.";
  }
  const data = "data" in error && error.data && typeof error.data === "object" ? error.data : null;
  const message = data && "message" in data ? data.message : null;
  return typeof message === "string" && message.trim().length > 0
    ? message
    : "OpenCode session failed.";
}

function updateProviderSession(
  context: OpenCodeSessionContext,
  patch: Partial<ProviderSession>,
  options?: {
    readonly clearActiveTurnId?: boolean;
    readonly clearLastError?: boolean;
  },
): ProviderSession {
  const nextSession = {
    ...context.session,
    ...patch,
    updatedAt: nowIso(),
  } as ProviderSession & Record<string, unknown>;
  const mutableSession = nextSession as Record<string, unknown>;
  if (options?.clearActiveTurnId) {
    delete mutableSession.activeTurnId;
  }
  if (options?.clearLastError) {
    delete mutableSession.lastError;
  }
  context.session = nextSession;
  return nextSession;
}

const MAX_SUBAGENT_PERMISSION_SESSIONS = 256;

/**
 * Resume and fork apply the current rules to the root only. OpenCode copied the
 * parent's rules into each subagent session when it was created, so a subagent
 * resumed by task id would keep an earlier mode's rules. Rewrite the whole tree.
 */
export const updateOpenCodeSubagentPermissions = Effect.fn("updateOpenCodeSubagentPermissions")(
  function* (client: OpencodeClient, rootSessionId: string, parentRules: PermissionRuleset) {
    const seen = new Set([rootSessionId]);
    const pending = [rootSessionId];
    for (let parentId = pending.pop(); parentId !== undefined; parentId = pending.pop()) {
      const children = yield* runOpenCodeSdk("session.children", (signal) =>
        client.session.children({ sessionID: parentId! }, { signal }),
      ).pipe(
        Effect.map((response) => response.data ?? []),
        Effect.catchIf(isOpenCodeNotFound, () => Effect.succeed([])),
      );
      for (const child of children) {
        if (seen.has(child.id)) continue;
        if (seen.size >= MAX_SUBAGENT_PERMISSION_SESSIONS) {
          return yield* new OpenCodeRuntimeError({
            operation: "session.update",
            detail: `OpenCode session '${rootSessionId}' has more than ${MAX_SUBAGENT_PERMISSION_SESSIONS} subagent sessions to update.`,
          });
        }
        seen.add(child.id);
        pending.push(child.id);
        const current = child.permission ?? [];
        const permission = buildOpenCodeChildPermissionRules(parentRules, current);
        if (permissionRulesetEquals(permission, current)) continue;
        yield* runOpenCodeSdk("session.update", (signal) =>
          client.session.update({ sessionID: child.id, permission }, { signal }),
        ).pipe(Effect.catchIf(isOpenCodeNotFound, () => Effect.void));
      }
    }
  },
);

const abortOpenCodeTree = Effect.fn("abortOpenCodeTree")(function* (
  context: OpenCodeSessionContext,
) {
  const shutdown = Option.getOrUndefined(yield* Effect.serviceOption(ServerShutdown));
  const work = Effect.gen(function* () {
    const ids = new Set([context.openCodeSessionId, ...context.relatedSessionIds]);
    let failure: OpenCodeRuntimeError | undefined;
    let parentFailure: OpenCodeRuntimeError | undefined;
    const abort = (sessionID: string) =>
      runOpenCodeSdk("session.abort", (signal) =>
        context.client.session.abort({ sessionID }, { signal }),
      ).pipe(
        Effect.timeout("5 seconds"),
        Effect.catch((cause) =>
          Effect.sync(() => {
            failure ??= new OpenCodeRuntimeError({
              operation: "session.abort",
              detail: openCodeRuntimeErrorDetail(cause),
              cause,
            });
          }),
        ),
      );
    // Stop the parent before enumerating children so it cannot keep spawning work.
    // A discovery failure must not prevent aborting sessions we already know about.
    yield* abort(context.openCodeSessionId);
    parentFailure = failure;
    failure = undefined;
    yield* Effect.gen(function* () {
      for (const sessionID of ids) {
        const children = yield* runOpenCodeSdk("session.children", (signal) =>
          context.client.session.children({ sessionID }, { signal }),
        ).pipe(
          Effect.timeout("5 seconds"),
          Effect.catch((cause) =>
            Effect.sync(() => {
              failure ??= new OpenCodeRuntimeError({
                operation: "session.children",
                detail: openCodeRuntimeErrorDetail(cause),
                cause,
              });
              return { data: [] };
            }),
          ),
        );
        for (const child of children.data ?? []) {
          if (
            context.currentTurnStartedAt &&
            child.time?.updated < context.currentTurnStartedAt &&
            !ids.has(child.id)
          )
            continue;
          if (ids.size >= 128 && !ids.has(child.id)) {
            failure ??= new OpenCodeRuntimeError({
              operation: "session.children",
              detail: "Too many OpenCode child sessions to stop safely.",
            });
            break;
          }
          ids.add(child.id);
        }
      }
    }).pipe(
      Effect.timeout("10 seconds"),
      Effect.catch((cause) =>
        Effect.sync(() => {
          failure ??= new OpenCodeRuntimeError({
            operation: "session.children",
            detail: "Timed out discovering OpenCode child sessions.",
            cause,
          });
        }),
      ),
    );
    yield* Effect.forEach(
      [...ids].filter((id) => id !== context.openCodeSessionId),
      abort,
      { concurrency: 4, discard: true },
    );
    const cleanupFailure = yield* Effect.sync(() => failure);
    if (cleanupFailure)
      yield* Effect.logWarning("OpenCode child cleanup incomplete", {
        detail: cleanupFailure.detail,
      });
    if (parentFailure) return yield* parentFailure;
  });
  return yield* shutdown?.deadline === undefined
    ? work
    : work.pipe(Effect.timeout(Math.max(1, shutdown.deadline - Date.now() - 50)));
});

const stopOpenCodeContext = Effect.fn("stopOpenCodeContext")(function* (
  context: OpenCodeSessionContext,
) {
  // Race-safe one-shot: first caller flips the flag, everyone else no-ops.
  if (yield* Ref.getAndSet(context.stopped, true)) {
    return false;
  }

  // Best-effort remote abort. The scope close below tears down the local
  // handles (event-pump fiber, server-exit fiber, event-subscribe fetch),
  // but we still want to tell OpenCode that this session is done.
  yield* abortOpenCodeTree(context).pipe(Effect.ignore({ log: true }));

  // Closing the session scope interrupts every fiber forked into it and
  // runs each finalizer we registered — the `AbortController.abort()` call,
  // the child-process termination, etc.
  context.eventsAbortController.abort();
  yield* Scope.close(context.sessionScope, Exit.void);
  return true;
});

export function makeOpenCodeAdapter(
  openCodeSettings: OpenCodeSettings,
  options?: OpenCodeAdapterLiveOptions,
) {
  return Effect.gen(function* () {
    const adapterScope = yield* Scope.Scope;
    const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("opencode");
    const serverConfig = yield* ServerConfig;
    const openCodeRuntime = yield* OpenCodeRuntime;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const nativeEventLogger =
      options?.nativeEventLogger ??
      (options?.nativeEventLogPath !== undefined
        ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
            stream: "native",
          })
        : undefined);
    // Only close loggers we created. If the caller passed one in via
    // `options.nativeEventLogger`, they own its lifecycle.
    const managedNativeEventLogger =
      options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;
    const runtimeEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, OpenCodeSessionContext>();
    const withStartLock = makeOperationGate<ThreadId>();

    // Layer-level finalizer: when the adapter layer shuts down, stop every
    // session. Each session's `Scope.close` tears down its spawned OpenCode
    // server (via the `ChildProcessSpawner` finalizer installed in
    // `startOpenCodeServerProcess`) and interrupts the forked event/exit
    // fibers. Consumers that can't reason about Effect scopes therefore
    // cannot leak OpenCode child processes by forgetting to call `stopAll`.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const contexts = [...sessions.values()];
        sessions.clear();
        // `ignoreCause` swallows both typed failures (none here) and defects
        // from throwing scope finalizers so a sibling's death can't interrupt
        // the remaining cleanups.
        yield* Effect.forEach(
          contexts,
          (context) => Effect.ignoreCause(stopOpenCodeContext(context)),
          { concurrency: "unbounded", discard: true },
        );
        // Close the logger AFTER session teardown so any final lifecycle
        // events emitted during shutdown still get written. `close` flushes
        // the `Logger.batched` window and closes each per-thread
        // `RotatingFileSink` handle owned by the logger's internal scope.
        if (managedNativeEventLogger !== undefined) {
          yield* managedNativeEventLogger.close();
        }
      }).pipe(Effect.ensuring(Queue.shutdown(runtimeEvents))),
    );

    const emit = (event: ProviderRuntimeEvent) =>
      Queue.offer(runtimeEvents, event).pipe(Effect.asVoid);
    const writeNativeEvent = (
      threadId: ThreadId,
      event: {
        readonly observedAt: string;
        readonly event: Record<string, unknown>;
      },
    ) =>
      nativeEventLogger ? writeProviderEventLog(nativeEventLogger, event, threadId) : Effect.void;
    const writeNativeEventBestEffort = (
      threadId: ThreadId,
      event: {
        readonly observedAt: string;
        readonly event: Record<string, unknown>;
      },
    ) => writeNativeEvent(threadId, event).pipe(Effect.catchCause(() => Effect.void));

    const emitUnexpectedExit = Effect.fn("emitUnexpectedExit")(function* (
      context: OpenCodeSessionContext,
      message: string,
    ) {
      // Atomic one-shot: two fibers can race here (the event-pump on stream
      // failure and the server-exit watcher). `getAndSet` flips the flag in
      // a single step so the loser observes `true` and returns; a plain
      // `Ref.get` would let both racers slip past and emit duplicates.
      if (yield* Ref.getAndSet(context.stopped, true)) {
        return;
      }
      const turnId = context.activeTurnId;
      sessions.delete(context.session.threadId);
      yield* settlePending(context);
      // Emit lifecycle events BEFORE tearing down the scope. Both call sites
      // run this inside a fiber forked via `Effect.forkIn(context.sessionScope)`;
      // closing that scope triggers the fiber-interrupt finalizer, so any
      // subsequent yield point would unwind and silently drop these emits.
      yield* emit({
        ...(yield* buildEventBase({
          ...context.eventIdentity,
          threadId: context.session.threadId,
          turnId,
        })),
        type: "runtime.error",
        payload: {
          message,
          class: "transport_error",
        },
      }).pipe(Effect.ignore);
      yield* emit({
        ...(yield* buildEventBase({
          ...context.eventIdentity,
          threadId: context.session.threadId,
          turnId,
        })),
        type: "session.exited",
        payload: {
          reason: message,
          recoverable: false,
          exitKind: "error",
        },
      }).pipe(Effect.ignore);
      // Inline the teardown that `stopOpenCodeContext` would do; we can't
      // delegate to it because our `getAndSet` above already flipped the
      // one-shot guard, so the call would no-op.
      yield* abortOpenCodeTree(context).pipe(Effect.ignore({ log: true }));
      context.eventsAbortController.abort();
      // This handler runs inside sessionScope. Closing that scope in this
      // fiber would wait for the same fiber to exit. Let the adapter own the
      // close, then return so every session finalizer can finish.
      yield* Scope.close(context.sessionScope, Exit.void).pipe(Effect.forkIn(adapterScope));
    });

    /** Emit content.delta and item.completed events for an assistant text part. */
    const emitAssistantTextDelta = Effect.fn("emitAssistantTextDelta")(function* (
      context: OpenCodeSessionContext,
      part: OpenCodeTextPartState,
      turnId: TurnId | undefined,
      raw: unknown,
    ) {
      if (part.text === undefined) {
        return;
      }
      const { latestText, deltaToEmit } = mergeOpenCodeAssistantText(part.emittedText, part.text);
      part.emittedText = latestText;
      part.text = latestText;
      if (deltaToEmit.length > 0) {
        yield* emit({
          ...(yield* buildEventBase({
            ...context.eventIdentity,
            threadId: context.session.threadId,
            turnId,
            itemId: part.id,
            createdAt:
              part.type === "text" || part.type === "reasoning"
                ? isoFromEpochMs(part.time?.start)
                : undefined,
            raw,
          })),
          type: "content.delta",
          payload: {
            streamKind: resolveTextStreamKind(part),
            delta: deltaToEmit,
          },
        });
      }

      if (part.type === "text" && part.time?.end !== undefined && !part.completed) {
        part.completed = true;
        yield* emit({
          ...(yield* buildEventBase({
            ...context.eventIdentity,
            threadId: context.session.threadId,
            turnId,
            itemId: part.id,
            createdAt: isoFromEpochMs(part.time.end),
            raw,
          })),
          type: "item.completed",
          payload: {
            itemType: "assistant_message",
            status: "completed",
            title: "Assistant message",
            ...(latestText.length > 0 ? { detail: latestText } : {}),
          },
        });
      }
    });

    const isRelatedSession = Effect.fn("isRelatedSession")(function* (
      context: OpenCodeSessionContext,
      sessionId: string,
    ) {
      if (context.relatedSessionIds.has(sessionId)) return true;
      const path: string[] = [];
      let current: string | undefined = sessionId;
      while (current && path.length < 32 && !path.includes(current)) {
        if (context.relatedSessionIds.has(current)) {
          for (const id of path) context.relatedSessionIds.add(id);
          return true;
        }
        path.push(current);
        const session = yield* runOpenCodeSdk("session.get", (signal) =>
          context.client.session.get({ sessionID: current! }, { signal }),
        ).pipe(Effect.timeout("3 seconds"));
        current = session.data?.parentID;
      }
      return false;
    });

    const finishPermission = Effect.fn("finishPermission")(function* (
      context: OpenCodeSessionContext,
      requestID: string,
      decision: string,
    ) {
      if (context.resolvedRequestIds.has(requestID)) return;
      context.resolvedRequestIds.add(requestID);
      context.pendingPermissions.delete(requestID);
      if (context.autoRepliedRequestIds.delete(requestID)) return;
      yield* emit({
        ...(yield* buildEventBase({
          ...context.eventIdentity,
          threadId: context.session.threadId,
          turnId: context.activeTurnId,
          requestId: requestID,
        })),
        type: "request.resolved",
        payload: { requestType: "unknown", decision },
      });
    });
    const finishQuestion = Effect.fn("finishQuestion")(function* (
      context: OpenCodeSessionContext,
      requestID: string,
      answers: Record<string, string>,
    ) {
      if (context.resolvedRequestIds.has(requestID)) return;
      context.resolvedRequestIds.add(requestID);
      context.pendingQuestions.delete(requestID);
      yield* emit({
        ...(yield* buildEventBase({
          ...context.eventIdentity,
          threadId: context.session.threadId,
          turnId: context.activeTurnId,
          requestId: requestID,
        })),
        type: "user-input.resolved",
        payload: { answers },
      });
    });
    const publishPermission = Effect.fn("publishPermission")(function* (
      context: OpenCodeSessionContext,
      request: PermissionRequest,
      raw: unknown,
    ) {
      const base = yield* buildEventBase({
        ...context.eventIdentity,
        threadId: context.session.threadId,
        turnId: context.activeTurnId,
        requestId: request.id,
        raw,
      });
      const stopped = yield* Ref.get(context.stopped);
      if (
        stopped ||
        context.resolvedRequestIds.has(request.id) ||
        context.pendingPermissions.has(request.id)
      )
        return;
      context.pendingPermissions.set(request.id, request);
      Queue.offerUnsafe(runtimeEvents, {
        ...base,
        type: "request.opened",
        payload: {
          requestType: mapPermissionToRequestType(request.permission),
          detail: request.patterns.join("\n") || request.permission,
          args: request.metadata,
        },
      });
    });

    const settlePending = Effect.fn("settlePending")(function* (context: OpenCodeSessionContext) {
      for (const id of context.autoRepliedRequestIds) context.resolvedRequestIds.add(id);
      context.autoRepliedRequestIds.clear();
      for (const id of context.pendingPermissions.keys())
        yield* finishPermission(context, id, "cancel");
      for (const id of context.pendingQuestions.keys()) yield* finishQuestion(context, id, {});
    });

    const emitTodos = Effect.fn("emitOpenCodeTodos")(function* (
      context: OpenCodeSessionContext,
      value: unknown,
      turnId = context.activeTurnId,
    ) {
      if (
        !turnId ||
        (context.activeTurnId !== turnId &&
          !(context.activeTurnId === undefined && context.reconcilingTodoTurnId === turnId))
      )
        return false;
      const plan = openCodeTodoPlan(value);
      if (plan === undefined) return false;
      context.todoRevision += 1;
      const signature = JSON.stringify(plan);
      if (context.todoSignature === signature) return true;
      context.todoSignature = signature;
      yield* emit({
        ...(yield* buildEventBase({
          ...context.eventIdentity,
          threadId: context.session.threadId,
          turnId,
        })),
        type: "turn.plan.updated",
        payload: { plan },
      });
      return true;
    });

    const handleSubscribedEvent = Effect.fn("handleSubscribedEvent")(function* (
      context: OpenCodeSessionContext,
      event: OpenCodeSubscribedEvent,
    ) {
      if (yield* Ref.get(context.stopped)) return;
      const properties = event.properties as {
        sessionID?: unknown;
        info?: { sessionID?: string };
        part?: { sessionID?: string };
      };
      const payloadSessionId =
        properties.sessionID ?? properties.info?.sessionID ?? properties.part?.sessionID;
      if (typeof payloadSessionId !== "string") return;
      const requestEvent =
        event.type.startsWith("permission.") || event.type.startsWith("question.");
      if (
        payloadSessionId !== context.openCodeSessionId &&
        (!requestEvent ||
          !(yield* isRelatedSession(context, payloadSessionId).pipe(
            Effect.orElseSucceed(() => false),
          )))
      )
        return;

      const turnId = context.activeTurnId;
      yield* writeNativeEventBestEffort(context.session.threadId, {
        observedAt: nowIso(),
        event: {
          provider: PROVIDER,
          threadId: context.session.threadId,
          providerThreadId: context.openCodeSessionId,
          type: event.type,
          ...(turnId ? { turnId } : {}),
          payload: event,
        },
      });

      switch (event.type) {
        case "message.updated": {
          if (event.properties.info.role === "user") {
            const receipt = context.commandReceipts.get(event.properties.info.id);
            if (receipt) yield* Deferred.succeed(receipt, undefined);
          }
          context.messageRoleById.set(event.properties.info.id, event.properties.info.role);
          if (event.properties.info.role === "user") {
            context.textPartsByMessageId.delete(event.properties.info.id);
          }
          if (event.properties.info.role === "assistant") {
            for (const part of context.textPartsByMessageId
              .get(event.properties.info.id)
              ?.values() ?? []) {
              yield* emitAssistantTextDelta(context, part, turnId, event);
            }
          }
          break;
        }

        case "message.removed": {
          context.messageRoleById.delete(event.properties.messageID);
          context.textPartsByMessageId.delete(event.properties.messageID);
          break;
        }

        case "message.part.removed": {
          const parts = context.textPartsByMessageId.get(event.properties.messageID);
          parts?.delete(event.properties.partID);
          if (parts?.size === 0) context.textPartsByMessageId.delete(event.properties.messageID);
          break;
        }

        case "message.part.delta": {
          const existingPart = context.textPartsByMessageId
            .get(event.properties.messageID)
            ?.get(event.properties.partID);
          if (existingPart?.text === undefined || event.properties.field !== "text") {
            break;
          }
          const role = messageRoleForPart(context, existingPart);
          if (role !== "assistant") {
            break;
          }
          const streamKind = resolveTextStreamKind(existingPart);
          const delta = event.properties.delta;
          if (delta.length === 0) {
            break;
          }
          const previousText = existingPart.emittedText ?? existingPart.text;
          const { nextText, deltaToEmit } = appendOpenCodeAssistantTextDelta(previousText, delta);
          if (deltaToEmit.length === 0) {
            break;
          }
          existingPart.emittedText = nextText;
          existingPart.text = nextText;
          yield* emit({
            ...(yield* buildEventBase({
              ...context.eventIdentity,
              threadId: context.session.threadId,
              turnId,
              itemId: event.properties.partID,
              raw: event,
            })),
            type: "content.delta",
            payload: {
              streamKind,
              delta: deltaToEmit,
            },
          });
          break;
        }

        case "todo.updated":
          yield* emitTodos(context, event.properties.todos, turnId);
          break;

        case "message.part.updated": {
          const part = event.properties.part;
          const messageRole = messageRoleForPart(context, part);

          if ((part.type === "text" || part.type === "reasoning") && messageRole !== "user") {
            const state = retainOpenCodeTextPart(context, part);
            if (messageRole === "assistant")
              yield* emitAssistantTextDelta(context, state, turnId, event);
          } else {
            const previous = context.textPartsByMessageId.get(part.messageID)?.get(part.id);
            if (previous) previous.text = undefined;
          }

          if (part.type === "tool") {
            if (part.tool.toLowerCase() === "todowrite") {
              if (part.state.status === "pending" || part.state.status === "running") break;
              if (
                part.state.status === "completed" &&
                (yield* emitTodos(context, part.state.metadata.todos, turnId))
              )
                break;
            }
            const itemType = toToolLifecycleItemType(part.tool);
            const title =
              part.state.status === "running" ? (part.state.title ?? part.tool) : part.tool;
            const detail = detailFromToolPart(part);
            const payload = {
              itemType,
              ...(part.state.status === "error" ||
              (part.state.status === "completed" &&
                itemType === "command_execution" &&
                [part.state.metadata.exit, part.state.metadata.exitCode].some(
                  (code) => typeof code === "number" && code !== 0,
                ))
                ? { status: "failed" as const }
                : part.state.status === "completed"
                  ? { status: "completed" as const }
                  : { status: "inProgress" as const }),
              ...(title ? { title } : {}),
              ...(detail ? { detail } : {}),
              data: {
                tool: part.tool,
                state: part.state,
              },
            };
            const runtimeEvent: ProviderRuntimeEvent = {
              ...(yield* buildEventBase({
                ...context.eventIdentity,
                threadId: context.session.threadId,
                turnId,
                itemId: part.callID,
                createdAt: toolStateCreatedAt(part),
                raw: event,
              })),
              type:
                part.state.status === "pending"
                  ? "item.started"
                  : part.state.status === "completed" || part.state.status === "error"
                    ? "item.completed"
                    : "item.updated",
              payload,
            };
            yield* emit(runtimeEvent);
          }
          break;
        }

        case "permission.asked": {
          if (yield* Ref.get(context.stopped)) break;
          if (
            context.resolvedRequestIds.has(event.properties.id) ||
            context.pendingPermissions.has(event.properties.id) ||
            context.autoRepliedRequestIds.has(event.properties.id)
          )
            break;
          if (context.session.runtimeMode === "full-access" && !context.workflowExecutionProfile) {
            context.autoRepliedRequestIds.add(event.properties.id);
            // Do not block the event pump while the HTTP response waits for event consumption.
            yield* Effect.suspend(() =>
              Ref.get(context.stopped).pipe(
                Effect.flatMap((stopped) =>
                  stopped
                    ? Effect.void
                    : runOpenCodeSdk("permission.reply", (signal) =>
                        context.client.permission.reply(
                          { requestID: event.properties.id, reply: "once" },
                          { signal },
                        ),
                      ),
                ),
              ),
            ).pipe(
              Effect.timeout("10 seconds"),
              Effect.matchEffect({
                onSuccess: () => finishPermission(context, event.properties.id, "accept"),
                onFailure: () =>
                  Effect.gen(function* () {
                    context.autoRepliedRequestIds.delete(event.properties.id);
                    yield* publishPermission(context, event.properties, event);
                  }),
              }),
              Effect.forkIn(context.sessionScope),
            );
            break;
          }
          yield* publishPermission(context, event.properties, event);
          break;
        }

        case "permission.replied": {
          yield* finishPermission(
            context,
            event.properties.requestID,
            mapPermissionDecision(event.properties.reply),
          );
          break;
        }

        case "question.asked": {
          const base = yield* buildEventBase({
            ...context.eventIdentity,
            threadId: context.session.threadId,
            turnId,
            requestId: event.properties.id,
            raw: event,
          });
          const stopped = yield* Ref.get(context.stopped);
          if (
            stopped ||
            context.resolvedRequestIds.has(event.properties.id) ||
            context.pendingQuestions.has(event.properties.id)
          )
            break;
          context.pendingQuestions.set(event.properties.id, event.properties);
          Queue.offerUnsafe(runtimeEvents, {
            ...base,
            type: "user-input.requested",
            payload: {
              questions: normalizeQuestionRequest(event.properties),
            },
          });
          break;
        }

        case "question.replied": {
          const request = context.pendingQuestions.get(event.properties.requestID);
          context.pendingQuestions.delete(event.properties.requestID);
          const answers = Object.fromEntries(
            (request?.questions ?? []).map((question, index) => [
              openCodeQuestionId(index, question),
              event.properties.answers[index]?.join(", ") ?? "",
            ]),
          );
          yield* finishQuestion(context, event.properties.requestID, answers);
          break;
        }
        case "question.rejected": {
          yield* finishQuestion(context, event.properties.requestID, {});
          break;
        }

        case "session.status": {
          if (event.properties.status.type === "busy" && turnId) {
            updateProviderSession(context, {
              status: "running",
              activeTurnId: turnId,
            });
          }

          if (event.properties.status.type === "retry") {
            const retry = event.properties.status;
            yield* emit({
              ...(yield* buildEventBase({
                ...context.eventIdentity,
                threadId: context.session.threadId,
                turnId,
                raw: event,
              })),
              type: "runtime.warning",
              providerRetry: {
                status: "running",
                message: retry.message,
                delayMs: providerRetryDelayMs(retry.next - Date.now()),
              },
              payload: {
                message: retry.message,
                detail: retry,
              },
            });
            break;
          }

          if (event.properties.status.type === "idle" && turnId) {
            yield* settlePending(context);
            context.activeTurnId = undefined;
            context.reconcilingTodoTurnId = turnId;
            const revision = context.todoRevision;
            yield* runOpenCodeSdk("session.todo", (signal) =>
              context.client.session.todo({ sessionID: context.openCodeSessionId }, { signal }),
            ).pipe(
              Effect.flatMap((todos) =>
                context.activeTurnId === undefined &&
                context.reconcilingTodoTurnId === turnId &&
                context.todoRevision === revision
                  ? emitTodos(context, todos.data, turnId)
                  : Effect.void,
              ),
              Effect.timeout("4 seconds"),
              Effect.ignore,
              Effect.forkIn(context.sessionScope),
            );
            updateProviderSession(context, { status: "ready" }, { clearActiveTurnId: true });
            yield* emit({
              ...(yield* buildEventBase({
                ...context.eventIdentity,
                threadId: context.session.threadId,
                turnId,
                raw: event,
              })),
              ...(context.interruptingTurnId === turnId
                ? { type: "turn.aborted" as const, payload: { reason: "Interrupted by user." } }
                : { type: "turn.completed" as const, payload: { state: "completed" as const } }),
            });
          }
          break;
        }

        case "session.error": {
          const message = sessionErrorMessage(event.properties.error);
          const error = event.properties.error;
          // OpenCode 1.x carries HTTP payment failures in APIError.data.statusCode.
          const statusCode = error?.name === "APIError" ? error.data?.statusCode : undefined;
          const usageLimit = statusCode === 402 ? undefined : openCodeClaudeUsageLimit(message);
          const activeTurnId = context.activeTurnId;
          context.activeTurnId = undefined;
          updateProviderSession(
            context,
            {
              status: "error",
              lastError: message,
            },
            { clearActiveTurnId: true },
          );
          if (activeTurnId) {
            yield* emit({
              ...(yield* buildEventBase({
                ...context.eventIdentity,
                threadId: context.session.threadId,
                turnId: activeTurnId,
                raw: event,
              })),
              ...(context.interruptingTurnId === activeTurnId
                ? { type: "turn.aborted" as const, payload: { reason: "Interrupted by user." } }
                : {
                    type: "turn.completed" as const,
                    payload: {
                      state: "failed" as const,
                      errorMessage: message,
                      ...(usageLimit ? { usageLimit } : {}),
                    },
                  }),
            });
          }
          if (context.interruptingTurnId === activeTurnId && activeTurnId) break;
          yield* emit({
            ...(yield* buildEventBase({
              ...context.eventIdentity,
              threadId: context.session.threadId,
              turnId: activeTurnId,
              raw: event,
            })),
            type: "runtime.error",
            payload: {
              message,
              class: "provider_error",
              detail: event.properties.error,
              ...(usageLimit ? { usageLimit } : {}),
            },
          });
          break;
        }

        default:
          break;
      }
    });

    const startEventPump = Effect.fn("startEventPump")(function* (context: OpenCodeSessionContext) {
      // One AbortController per session scope. The finalizer fires when
      // the scope closes (explicit stop, unexpected exit, or layer
      // shutdown) and cancels the in-flight `event.subscribe` fetch so
      // the async iterable unwinds cleanly.
      const eventsAbortController = context.eventsAbortController;
      yield* Scope.addFinalizer(
        context.sessionScope,
        Effect.sync(() => eventsAbortController.abort()),
      );

      // Fibers forked into `context.sessionScope` are interrupted
      // automatically when the scope closes — no bookkeeping required.
      // Start consuming before exposing the session to sends. The SDK connects
      // lazily on the first iterator read, so this is not a connection barrier.
      // If an early acceptance receipt is missed, session.command completion
      // remains the authoritative fallback.
      const subscription = yield* runOpenCodeSdk("event.subscribe", () =>
        context.client.event.subscribe(undefined, { signal: eventsAbortController.signal }),
      ).pipe(
        Effect.mapError(toRequestError),
        Effect.tapError(() =>
          stopOpenCodeContext(context).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (sessions.get(context.session.threadId) === context)
                  sessions.delete(context.session.threadId);
              }),
            ),
          ),
        ),
      );
      yield* Stream.fromAsyncIterable(
        subscription.stream,
        (cause) =>
          new OpenCodeRuntimeError({
            operation: "event.subscribe",
            detail: openCodeRuntimeErrorDetail(cause),
            cause,
          }),
      ).pipe(
        Stream.runForEach((event) => handleSubscribedEvent(context, event)),
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.gen(function* () {
            // Expected paths: caller aborted the fetch or the session
            // has already been marked stopped. Treat as a clean exit.
            if (eventsAbortController.signal.aborted || (yield* Ref.get(context.stopped))) {
              return;
            }
            yield* emitUnexpectedExit(
              context,
              Exit.isFailure(exit)
                ? openCodeRuntimeErrorDetail(Cause.squash(exit.cause))
                : "OpenCode event stream closed unexpectedly. Start a new turn to reconnect.",
            );
          }),
        ),
        Effect.forkIn(context.sessionScope),
      );

      // Recover approval/question asks lost across an SSE reconnect. Completed IDs
      // remain terminal, so polling cannot reopen an answered request.
      yield* Effect.gen(function* () {
        const permissions = yield* runOpenCodeSdk("permission.list", (signal) =>
          context.client.permission.list(undefined, { signal }),
        );
        for (const request of permissions.data ?? [])
          yield* handleSubscribedEvent(context, { type: "permission.asked", properties: request });
        const questions = yield* runOpenCodeSdk("question.list", (signal) =>
          context.client.question.list(undefined, { signal }),
        );
        for (const request of questions.data ?? [])
          yield* handleSubscribedEvent(context, { type: "question.asked", properties: request });
        if (context.activeTurnId !== undefined) {
          const turnId = context.activeTurnId;
          const revision = context.todoRevision;
          const todos = yield* runOpenCodeSdk("session.todo", (signal) =>
            context.client.session.todo({ sessionID: context.openCodeSessionId }, { signal }),
          );
          // An event or a new turn that arrived during the inventory read wins.
          if (
            context.activeTurnId === turnId &&
            context.todoRevision === revision &&
            !(yield* Ref.get(context.stopped))
          )
            yield* emitTodos(context, todos.data);
        }
      }).pipe(
        Effect.timeout("4 seconds"),
        Effect.ignore({ log: true }),
        Effect.repeat(Schedule.spaced("5 seconds")),
        Effect.delay("5 seconds"),
        Effect.forkIn(context.sessionScope),
      );

      if (!context.server.external && context.server.exitCode !== null) {
        yield* context.server.exitCode.pipe(
          Effect.flatMap((code) =>
            Effect.gen(function* () {
              if (yield* Ref.get(context.stopped)) {
                return;
              }
              yield* emitUnexpectedExit(context, `OpenCode server exited unexpectedly (${code}).`);
            }),
          ),
          Effect.forkIn(context.sessionScope),
        );
      }
    });

    /**
     * Registers the project's MCP servers as hub endpoints on an OpenCode server F5
     * spawned for this session. An external server is shared with other clients, so
     * it never receives them.
     */
    const assertOpenCodeReadOnlyWorkspace = (
      directory: string,
      operation: "startSession" | "sendTurn",
    ) => {
      const environment = options?.environment ?? process.env;
      const homeDir = environment.HOME?.trim() || NodeOS.homedir();
      return assertReadOnlyProjectConfig({
        provider: PROVIDER,
        providerName: "OpenCode",
        operation,
        find: () => findOpenCodeProjectPluginConflict(directory, { homeDir }),
      });
    };

    const attachHubServers = (
      input: ProviderAdapterSessionStartInput,
      server: OpenCodeServerConnection,
      client: OpencodeClient,
      sessionScope: Scope.Closeable,
    ) =>
      // Resolves to the servers OpenCode did not get, so the session can say so.
      Effect.gen(function* () {
        const hub = options?.mcpHub;
        const servers = input.workflowExecutionProfile
          ? undefined
          : input.providerOptions?.mcpServers;
        if (!servers || Object.keys(servers).length === 0) return [];
        const skipAll = (reason: string): McpHubOmission[] =>
          Object.keys(servers).map((serverName) => ({ serverName, reason }));
        if (!hub) return skipAll("was skipped because F5's MCP hub is unavailable in this runtime");
        if (server.external) {
          yield* Effect.logInfo(
            "Skipping F5 MCP servers: an external OpenCode server does not take session-scoped servers.",
          );
          return skipAll(
            "was skipped because an external OpenCode server does not take session-scoped servers",
          );
        }
        const existing = yield* runOpenCodeSdk("mcp.status", (signal) =>
          client.mcp.status(undefined, { signal }),
        ).pipe(
          Effect.map((result) => Object.keys(result.data ?? {})),
          Effect.orElseSucceed((): string[] => []),
        );
        const attachment = hub.attach({
          threadId: input.threadId,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          provider: PROVIDER,
          accountKey: boundInstanceId,
          servers,
          environment: options?.environment ?? process.env,
          cwd: input.cwd ?? serverConfig.cwd,
          reservedNames: new Set(existing),
        });
        yield* Scope.addFinalizer(
          sessionScope,
          Effect.promise(() => attachment.dispose()),
        );
        const omitted: McpHubOmission[] = [...attachment.omitted];
        for (const entry of hubEndpointsToOpenCodeServers(attachment.endpoints)) {
          yield* runOpenCodeSdk("mcp.add", (signal) => client.mcp.add(entry, { signal })).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `OpenCode could not add MCP server '${entry.name}'.`,
                error.detail,
              ).pipe(
                Effect.tap(() =>
                  Effect.sync(() =>
                    omitted.push({
                      serverName: entry.name,
                      reason: "could not be added to OpenCode",
                    }),
                  ),
                ),
              ),
            ),
          );
        }
        return omitted;
      });

    const startSessionUnlocked: OpenCodeAdapterShape["startSession"] = Effect.fn("startSession")(
      function* (input) {
        const binaryPath = openCodeSettings.binaryPath;
        const serverUrl = openCodeSettings.serverUrl;
        const serverPassword = openCodeSettings.serverPassword;
        if (isOpenCodePasswordUnavailable(openCodeSettings)) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: OPENCODE_PASSWORD_UNAVAILABLE,
          });
        }
        const directory = input.cwd ?? serverConfig.cwd;
        // A read-only stage's own server ignores the repository's OpenCode config. An external
        // server loaded it already, so the workspace is checked for plugins instead.
        const readOnlyServer = input.workflowExecutionProfile !== undefined && !serverUrl?.trim();
        if (input.workflowExecutionProfile && !readOnlyServer)
          yield* assertOpenCodeReadOnlyWorkspace(directory, "startSession");
        const resumeSessionId = parseOpenCodeResume(input.resumeCursor)?.sessionId;
        const existing = sessions.get(input.threadId);
        if (existing) {
          yield* stopOpenCodeContext(existing);
          sessions.delete(input.threadId);
        }

        // Project MCP servers OpenCode did not get, reported once the session starts.
        let hubOmissions: ReadonlyArray<McpHubOmission> = [];
        const started = yield* Effect.gen(function* () {
          const sessionScope = yield* Scope.make();
          const startedExit = yield* Effect.exit(
            Effect.gen(function* () {
              // The runtime binds the server's lifetime to the Scope.Scope
              // we provide below — closing `sessionScope` kills the child
              // process automatically. No manual `server.close()` needed.
              const server = yield* openCodeRuntime.connectToOpenCodeServer({
                agentThreadId: input.threadId,
                binaryPath,
                serverUrl,
                ...(serverPassword ? { serverPassword } : {}),
                ...(readOnlyServer
                  ? { environment: readOnlyOpenCodeEnvironment(options?.environment) }
                  : options?.environment
                    ? { environment: options.environment }
                    : {}),
              });
              const requests = new AbortController();
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => requests.abort(new Error("OpenCode session closed"))),
              );
              if (!server.external && server.exitCode !== null) {
                // Install before session.create: startup requests need the same
                // prompt rejection guarantee as requests from established sessions.
                yield* server.exitCode.pipe(
                  Effect.tap((code) =>
                    Effect.sync(() =>
                      requests.abort(new Error(`OpenCode server exited (${code})`)),
                    ),
                  ),
                  Effect.forkScoped({ startImmediately: true }),
                );
              }
              const client = openCodeRuntime.createOpenCodeSdkClient({
                signal: requests.signal,
                baseUrl: server.url,
                directory,
                ...(server.serverPassword ? { serverPassword: server.serverPassword } : {}),
                ...(server.serverUsername ? { serverUsername: server.serverUsername } : {}),
              });
              hubOmissions = yield* attachHubServers(input, server, client, sessionScope);
              const permission = input.workflowExecutionProfile
                ? buildOpenCodeWorkflowPermissionRules(input.workflowExecutionProfile)
                : buildOpenCodePermissionRules(input.runtimeMode);
              const adopted = resumeSessionId
                ? yield* getOpenCodeResumeSession(client, resumeSessionId).pipe(
                    Effect.catchIf(isOpenCodeNotFound, () => Effect.void),
                  )
                : undefined;
              if (adopted) {
                if (server.external) {
                  const status = yield* runOpenCodeSdk("session.status", (signal) =>
                    client.session.status(undefined, { signal }),
                  );
                  const state = status.data?.[adopted.id];
                  if (state && state.type !== "idle") {
                    return yield* new OpenCodeRuntimeError({
                      operation: "session.resume",
                      detail:
                        "The session is still running on the external OpenCode server. " +
                        "Wait for it to finish or stop it in OpenCode before retrying.",
                    });
                  }
                }
                const reuse =
                  !adopted.directory ||
                  (yield* isSameOpenCodeDirectory(fileSystem, path, adopted.directory, directory));
                const resolved = reuse
                  ? adopted
                  : (yield* runOpenCodeSdk("session.fork", (signal) =>
                      client.session.fork({ sessionID: adopted.id, directory }, { signal }),
                    )).data;
                if (!resolved) {
                  return yield* new OpenCodeRuntimeError({
                    operation: "session.fork",
                    detail: "OpenCode session.fork returned no session payload.",
                  });
                }
                // Resume and fork skip creation, so apply the current runtime/workflow rules.
                yield* runOpenCodeSdk("session.update", (signal) =>
                  client.session.update({ sessionID: resolved.id, permission }, { signal }),
                );
                yield* updateOpenCodeSubagentPermissions(client, resolved.id, permission);
                return {
                  sessionScope,
                  server,
                  client,
                  openCodeSession: resolved,
                  forkedFromSessionId: reuse ? undefined : adopted.id,
                };
              }
              if (resumeSessionId) {
                yield* Effect.logWarning(
                  "OpenCode session '" +
                    resumeSessionId +
                    "' could not be found from '" +
                    directory +
                    "'; starting a fresh session.",
                );
              }
              const openCodeSession = yield* runOpenCodeSdk("session.create", (signal) =>
                // No title: OpenCode only generates one from the first prompt
                // when session.create leaves it unset.
                client.session.create(
                  {
                    permission,
                  },
                  { signal },
                ),
              );
              if (!openCodeSession.data) {
                return yield* new OpenCodeRuntimeError({
                  operation: "session.create",
                  detail: "OpenCode session.create returned no session payload.",
                });
              }
              return {
                sessionScope,
                server,
                client,
                openCodeSession: openCodeSession.data,
                forkedFromSessionId: undefined,
              };
            }).pipe(Effect.provideService(Scope.Scope, sessionScope)),
          );
          if (Exit.isFailure(startedExit)) {
            yield* Scope.close(sessionScope, Exit.void).pipe(Effect.ignore);
            const cause = Cause.squash(startedExit.cause);
            const operation = OpenCodeRuntimeError.is(cause) ? cause.operation : undefined;
            const recoveryHint =
              operation === "session.get" || operation === "session.update"
                ? " Check the OpenCode server connection and permissions, then retry, " +
                  "or start a new conversation to use a fresh session."
                : operation === "session.resume"
                  ? ""
                  : " Retry, or start a new conversation to use a fresh session.";
            return yield* toProcessError(
              input.threadId,
              resumeSessionId && operation !== "session.create"
                ? new OpenCodeRuntimeError({
                    operation: "session.resume",
                    detail:
                      "Could not resume OpenCode session '" +
                      resumeSessionId +
                      "' from '" +
                      directory +
                      "': " +
                      openCodeRuntimeErrorDetail(cause).replace(/[.\s]+$/, "") +
                      "." +
                      recoveryHint,
                    cause,
                  })
                : cause,
            );
          }
          return startedExit.value;
        });

        const createdAt = nowIso();
        const session: ProviderSession = {
          provider: PROVIDER,
          providerInstanceId: boundInstanceId,
          status: "ready",
          runtimeMode: input.runtimeMode,
          cwd: directory,
          ...(input.modelSelection
            ? { model: input.modelSelection.model }
            : input.model
              ? { model: input.model }
              : {}),
          threadId: input.threadId,
          resumeCursor: {
            schemaVersion: OPENCODE_RESUME_VERSION,
            sessionId: started.openCodeSession.id,
            ...(started.forkedFromSessionId
              ? { forkedFromSessionId: started.forkedFromSessionId }
              : {}),
          },
          createdAt,
          updatedAt: createdAt,
        };

        const context: OpenCodeSessionContext = {
          eventIdentity: input.mcpEventIdentity,
          session,
          client: started.client,
          nativeCommands: new Set(),
          commandReceipts: new Map(),
          server: started.server,
          directory,
          openCodeSessionId: started.openCodeSession.id,
          relatedSessionIds: new Set([started.openCodeSession.id]),
          resolvedRequestIds: new Set(),
          autoRepliedRequestIds: new Set(),
          workflowExecutionProfile: input.workflowExecutionProfile,
          projectConfigDisabled: readOnlyServer,
          pendingPermissions: new Map(),
          pendingQuestions: new Map(),
          textPartsByMessageId: new Map(),
          messageRoleById: new Map(),
          activeTurnId: undefined,
          todoRevision: 0,
          todoSignature: undefined,
          activeAgent: undefined,
          activeVariant: undefined,
          stopped: yield* Ref.make(false),
          sessionScope: started.sessionScope,
          eventsAbortController: new AbortController(),
        };
        sessions.set(input.threadId, context);
        yield* startEventPump(context);

        yield* emit({
          ...(yield* buildEventBase({ ...context.eventIdentity, threadId: input.threadId })),
          type: "session.started",
          payload: {
            message: "OpenCode session started",
          },
        });
        yield* emit({
          ...(yield* buildEventBase({ ...context.eventIdentity, threadId: input.threadId })),
          type: "thread.started",
          payload: {
            providerThreadId: started.openCodeSession.id,
          },
        });
        const mcpOmissions = describeMcpHubOmissions("OpenCode", hubOmissions);
        if (mcpOmissions)
          yield* emit({
            ...(yield* buildEventBase({ ...context.eventIdentity, threadId: input.threadId })),
            type: "config.warning",
            payload: mcpOmissions,
          });

        const commands = yield* loadOpenCodeCommands(started.client).pipe(
          Effect.orElseSucceed(() => []),
        );
        for (const command of commands) context.nativeCommands.add(command.name);
        const skills = yield* loadOpenCodeSkills(started.client).pipe(
          Effect.orElseSucceed(() => []),
        );
        if (yield* Ref.get(context.stopped)) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "OpenCode exited during session startup.",
          });
        }
        yield* emit({
          ...(yield* buildEventBase({ ...context.eventIdentity, threadId: input.threadId })),
          type: "session.configured",
          payload: {
            config: {
              agentBrowser: {
                computerUse: {
                  state: "unavailable",
                  detail: context.server.external
                    ? OPENCODE_EXTERNAL_AUTOMATION_REASON
                    : AGENT_AUTOMATION_SUPPORT.opencode.computer.reason,
                },
              },
              slashCommands: normalizeSupportedSlashCommands([
                ...commands,
                ...skills.map((skill) => ({
                  name: skill.name,
                  description: skill.description ?? `Use ${skill.name}`,
                })),
              ]),
            },
          },
        });

        return session;
      },
    );

    const sendTurn: OpenCodeAdapterShape["sendTurn"] = Effect.fn("sendTurn")(function* (input) {
      const context = ensureSessionContext(sessions, input.threadId);
      const messageId = `msg_${(yield* Random.nextUUIDv4).replaceAll("-", "")}`;
      const turnId = TurnId.make(messageId);
      const modelSelection =
        input.modelSelection ??
        (input.model ? { instanceId: boundInstanceId, model: input.model } : undefined) ??
        (context.session.model
          ? { instanceId: boundInstanceId, model: context.session.model }
          : undefined);
      if (modelSelection !== undefined && modelSelection.instanceId !== boundInstanceId) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: `OpenCode model selection is bound to instance '${modelSelection?.instanceId}', expected '${boundInstanceId}'.`,
        });
      }
      const parsedModel = parseOpenCodeModelSlug(modelSelection?.model);
      if (!parsedModel) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: "OpenCode model selection must use the 'provider/model' format.",
        });
      }

      const text = input.input?.trim();
      const attachmentContext = buildProviderAttachmentRuntimeContext(
        input.resolvedAttachments ?? [],
      );
      const fileParts = toOpenCodeFileParts({
        attachments: input.attachments,
        resolveAttachmentPath: (attachment) =>
          resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment,
          }),
      });
      if ((!text || text.length === 0) && fileParts.length === 0) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: "OpenCode turns require text input or at least one attachment.",
        });
      }

      const agent = getModelSelectionStringOptionValue(modelSelection, "agent");
      const variant = getModelSelectionStringOptionValue(modelSelection, "variant");

      // A server that loaded the repository's config (external, or started for a normal turn)
      // is checked again before every read-only turn.
      if (input.workflowExecutionProfile && !context.projectConfigDisabled)
        yield* assertOpenCodeReadOnlyWorkspace(context.directory, "sendTurn");
      context.workflowExecutionProfile = input.workflowExecutionProfile;
      context.activeTurnId = turnId;
      delete context.reconcilingTodoTurnId;
      context.todoSignature = undefined;
      context.todoRevision += 1;
      delete context.interruptingTurnId;
      context.relatedSessionIds.clear();
      context.currentTurnStartedAt = Date.now();
      context.activeAgent = input.workflowExecutionProfile
        ? "plan"
        : (agent ?? (input.interactionMode === "plan" ? "plan" : undefined));
      context.activeVariant = variant;
      updateProviderSession(
        context,
        {
          status: "running",
          activeTurnId: turnId,
          model: modelSelection?.model ?? context.session.model,
        },
        { clearLastError: true },
      );

      yield* emit({
        ...(yield* buildEventBase({ ...context.eventIdentity, threadId: input.threadId, turnId })),
        type: "turn.started",
        payload: {
          model: modelSelection?.model ?? context.session.model,
          ...(variant ? { effort: variant } : {}),
        },
      });

      const commandMatch = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text ?? "");
      const nativeCommand =
        commandMatch?.[1] && context.nativeCommands.has(commandMatch[1])
          ? commandMatch[1]
          : undefined;
      const receipt = yield* Deferred.make<void>();
      if (nativeCommand) context.commandReceipts.set(messageId, receipt);
      const submission = (
        nativeCommand
          ? runOpenCodeSdk("session.command", (signal) =>
              context.client.session.command(
                {
                  sessionID: context.openCodeSessionId,
                  messageID: messageId,
                  command: nativeCommand,
                  arguments: commandMatch?.[2] ?? "",
                  model: `${parsedModel.providerID}/${parsedModel.modelID}`,
                  ...(context.activeAgent ? { agent: context.activeAgent } : {}),
                  ...(context.activeVariant ? { variant: context.activeVariant } : {}),
                  parts: fileParts,
                },
                { signal },
              ),
            ).pipe(Effect.asVoid)
          : runOpenCodeSdk("session.promptAsync", () =>
              context.client.session.promptAsync({
                sessionID: context.openCodeSessionId,
                messageID: messageId,
                model: parsedModel,
                ...(context.activeAgent ? { agent: context.activeAgent } : {}),
                ...(context.activeVariant ? { variant: context.activeVariant } : {}),
                parts: [
                  ...(text ? [{ type: "text" as const, text }] : []),
                  ...(attachmentContext
                    ? [{ type: "text" as const, text: attachmentContext }]
                    : []),
                  ...fileParts,
                ],
              }),
            ).pipe(Effect.asVoid)
      ).pipe(
        Effect.mapError(toRequestError),
        // On failure: clear active-turn state, flip the session back to ready
        // with lastError set, report a failed turn, then let the typed error
        // propagate. We don't need to rebuild the error here — `toRequestError`
        // already produced the right shape.
        Effect.tapError((requestError) =>
          Effect.gen(function* () {
            if (context.activeTurnId !== turnId) return;
            context.activeTurnId = undefined;
            context.activeAgent = undefined;
            context.activeVariant = undefined;
            updateProviderSession(
              context,
              {
                status: "ready",
                model: modelSelection?.model ?? context.session.model,
                lastError: requestError.detail,
              },
              { clearActiveTurnId: true },
            );
            yield* emit({
              ...(yield* buildEventBase({
                ...context.eventIdentity,
                threadId: input.threadId,
                turnId,
              })),
              type: "turn.completed",
              payload: {
                state: "failed",
                errorMessage: requestError.detail,
              },
            });
          }),
        ),
      );

      if (nativeCommand) {
        // command() responds after generation. The matching user message is
        // the acceptance receipt; keep the request scoped to the session.
        const fiber = yield* submission.pipe(
          Effect.ensuring(Effect.sync(() => context.commandReceipts.delete(messageId))),
          Effect.forkIn(context.sessionScope),
        );
        yield* Effect.raceFirst(Fiber.join(fiber), Deferred.await(receipt));
      } else yield* submission;

      return {
        threadId: input.threadId,
        turnId,
        ...(context.session.resumeCursor !== undefined
          ? { resumeCursor: context.session.resumeCursor }
          : {}),
      };
    });

    const interruptTurn: OpenCodeAdapterShape["interruptTurn"] = Effect.fn("interruptTurn")(
      function* (threadId, turnId) {
        const context = ensureSessionContext(sessions, threadId);
        if (turnId && context.activeTurnId !== turnId) return;
        const interruptedTurnId = context.activeTurnId;
        if (!interruptedTurnId) return;
        context.interruptingTurnId = interruptedTurnId;
        yield* abortOpenCodeTree(context).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "session.abort",
                detail: openCodeRuntimeErrorDetail(cause),
                cause,
              }),
          ),
        );
        if (context.activeTurnId !== interruptedTurnId || (yield* Ref.get(context.stopped))) return;
        yield* settlePending(context);
        context.activeTurnId = undefined;
        updateProviderSession(context, { status: "ready" }, { clearActiveTurnId: true });
        if (interruptedTurnId) {
          yield* emit({
            ...(yield* buildEventBase({
              ...context.eventIdentity,
              threadId,
              turnId: interruptedTurnId,
            })),
            type: "turn.aborted",
            payload: {
              reason: "Interrupted by user.",
            },
          });
        }
      },
    );

    const respondToRequest: OpenCodeAdapterShape["respondToRequest"] = Effect.fn(
      "respondToRequest",
    )(function* (threadId, requestId, decision) {
      const context = ensureSessionContext(sessions, threadId);
      if (!context.pendingPermissions.has(requestId)) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "permission.reply",
          detail: `Unknown pending permission request: ${requestId}`,
        });
      }

      yield* runOpenCodeSdk("permission.reply", () =>
        context.client.permission.reply({
          requestID: requestId,
          reply: toOpenCodePermissionReply(decision),
        }),
      ).pipe(Effect.mapError(toRequestError));
      yield* finishPermission(context, requestId, decision);
    });

    const respondToUserInput: OpenCodeAdapterShape["respondToUserInput"] = Effect.fn(
      "respondToUserInput",
    )(function* (threadId, requestId, answers) {
      const context = ensureSessionContext(sessions, threadId);
      const request = context.pendingQuestions.get(requestId);
      if (!request) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "question.reply",
          detail: `Unknown pending user-input request: ${requestId}`,
        });
      }

      yield* runOpenCodeSdk("question.reply", () =>
        context.client.question.reply({
          requestID: requestId,
          answers: toOpenCodeQuestionAnswers(request, answers),
        }),
      ).pipe(Effect.mapError(toRequestError));
      yield* finishQuestion(
        context,
        requestId,
        Object.fromEntries(
          Object.entries(answers).map(([key, value]) => [
            key,
            typeof value === "string" ? value : Array.isArray(value) ? value.join(", ") : "",
          ]),
        ),
      );
    });

    const stopSession: OpenCodeAdapterShape["stopSession"] = Effect.fn("stopSession")(
      function* (threadId) {
        const context = sessions.get(threadId);
        if (!context) {
          throw new ProviderAdapterSessionNotFoundError({
            provider: PROVIDER,
            threadId,
          });
        }
        yield* settlePending(context);
        const stopped = yield* stopOpenCodeContext(context);
        sessions.delete(threadId);
        if (!stopped) {
          return;
        }
        yield* emit({
          ...(yield* buildEventBase({ ...context.eventIdentity, threadId })),
          type: "session.exited",
          payload: {
            reason: "Session stopped.",
            recoverable: false,
            exitKind: "graceful",
          },
        });
      },
    );

    const listSessions: OpenCodeAdapterShape["listSessions"] = () =>
      Effect.sync(() => [...sessions.values()].map((context) => context.session));

    const hasSession: OpenCodeAdapterShape["hasSession"] = (threadId) =>
      Effect.sync(() => sessions.has(threadId));

    const readThread: OpenCodeAdapterShape["readThread"] = Effect.fn("readThread")(
      function* (threadId) {
        const context = ensureSessionContext(sessions, threadId);
        const session = yield* runOpenCodeSdk("session.get", () =>
          context.client.session.get({ sessionID: context.openCodeSessionId }),
        ).pipe(Effect.mapError(toRequestError));
        const messages = yield* runOpenCodeSdk("session.messages", () =>
          context.client.session.messages({ sessionID: context.openCodeSessionId }),
        ).pipe(Effect.mapError(toRequestError));
        const turns: Array<OpenCodeTurnSnapshot> = [];
        const byUser = new Map<string, OpenCodeTurnSnapshot>();
        let latestUser: OpenCodeTurnSnapshot | undefined;
        for (const entry of messages.data ?? []) {
          if (entry.info.id === session.data?.revert?.messageID) break;
          if (entry.info.role === "user") {
            latestUser = { id: TurnId.make(entry.info.id), items: [entry.info, ...entry.parts] };
            turns.push(latestUser);
            byUser.set(entry.info.id, latestUser);
          } else {
            const turn = byUser.get(entry.info.parentID) ?? latestUser;
            if (turn) turn.items.push(entry.info, ...entry.parts);
            else
              turns.push({ id: TurnId.make(entry.info.id), items: [entry.info, ...entry.parts] });
          }
        }
        return { threadId, turns };
      },
    );

    const rollbackThread: OpenCodeAdapterShape["rollbackThread"] = Effect.fn("rollbackThread")(
      function* (threadId, numTurns) {
        const context = ensureSessionContext(sessions, threadId);
        const snapshot = yield* readThread(threadId);
        const target = snapshot.turns[Math.max(0, snapshot.turns.length - numTurns)];
        if (!target) return snapshot;
        yield* runOpenCodeSdk("session.revert", () =>
          context.client.session.revert({
            sessionID: context.openCodeSessionId,
            messageID: target.id,
          }),
        ).pipe(Effect.mapError(toRequestError));
        return yield* readThread(threadId);
      },
    );

    const stopAll: OpenCodeAdapterShape["stopAll"] = () =>
      Effect.gen(function* () {
        const contexts = [...sessions.values()];
        sessions.clear();
        // `stopOpenCodeContext` is typed as never-failing — SDK aborts are
        // already `Effect.ignore`'d inside it. `ignoreCause` here also
        // swallows defects from throwing finalizers so one bad close can't
        // interrupt the sibling fibers. Same pattern as the layer finalizer.
        yield* Effect.forEach(
          contexts,
          (context) => Effect.ignoreCause(stopOpenCodeContext(context)),
          { concurrency: "unbounded", discard: true },
        );
      });

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "in-session",
        runtimeCapabilities: providerRuntimeCapabilities(PROVIDER),
        enforcesReadOnlyWorkflow: true,
      },
      // Mirrors sendTurn: a registered command runs natively. Before the session
      // has listed its commands, any leading `/name` command may be one.
      classifyTurnInput: (threadId, text) => {
        const context = sessions.get(threadId);
        if (context) {
          const name = /^\/([^\s]+)/.exec(text.trimStart())?.[1];
          return name && context.nativeCommands.has(name) ? "native-command" : "prompt";
        }
        return leadingSlashCommandName(text) !== undefined ? "native-command" : "prompt";
      },
      startSession: (input) => withStartLock(input.threadId, startSessionUnlocked(input)),
      sendTurn,
      interruptTurn,
      respondToRequest,
      respondToUserInput,
      stopSession: (threadId) => withStartLock(threadId, stopSession(threadId)),
      listSessions,
      hasSession,
      readThread,
      rollbackThread,
      stopAll,
      get streamEvents() {
        return Stream.fromQueue(runtimeEvents);
      },
    } satisfies OpenCodeAdapterShape;
  });
}
