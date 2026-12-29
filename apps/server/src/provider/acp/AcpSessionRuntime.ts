import { rememberAcpSetupFailure } from "./AcpAdapterSupport";
import { redactAcpLogPayload, redactAcpDiagnosticText } from "./AcpNativeLogging";
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Queue,
  Ref,
  Scope,
  Schema,
  Semaphore,
  ServiceMap,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { resolveInvocationEffect } from "../../spawn/resolveCommand.ts";
import {
  agentInvocation,
  type AgentLaunchPolicy,
  trackAgentProcess,
} from "../AgentProcessPolicy.ts";
import type { ProcessOwner } from "../../resources/processOwners.ts";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";
import type * as EffectAcpProtocol from "effect-acp/protocol";

import {
  acpEventBarrierTotal,
  acpResumeTotal,
  providerMetricAttributes,
  withMetrics,
} from "../../observability/Metrics.ts";

import {
  collectSessionConfigOptionValues,
  decideToolCallUpdateEmission,
  extractModelConfigId,
  findModelConfigOption,
  findSessionConfigOption,
  mergeToolCallState,
  withTrackedPermissionToolCall,
  parseSessionModeState,
  parseSessionUpdateEvent,
  type AcpParsedSessionEvent,
  type AcpSessionModeState,
  type AcpToolCallState,
} from "./AcpRuntimeModel.ts";

export interface AcpSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly extendEnv?: boolean;
}

/** Shared direct-exec boundary for session startup and initialize-only health probes. */
export const spawnAcpAgent = (
  spawn: AcpSpawnInput,
  owner?: ProcessOwner,
  processPriority?: () => AgentLaunchPolicy,
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawnEnvironment = spawn.env
      ? spawn.extendEnv === false
        ? spawn.env
        : { ...process.env, ...spawn.env }
      : process.env;
    const resolved = yield* resolveInvocationEffect(spawn.command, spawn.args, spawnEnvironment, {
      cwd: spawn.cwd,
    }).pipe(
      Effect.mapError(
        (cause) => new EffectAcpErrors.AcpSpawnError({ command: spawn.command, cause }),
      ),
    );
    const policy = processPriority?.() ?? { priority: "normal" as const, nicePath: null };
    const invocation = owner ? agentInvocation(resolved, policy) : resolved;
    const spawnedAt = Date.now();
    return yield* spawner
      .spawn(
        ChildProcess.make(invocation.file, [...invocation.args], {
          ...(spawn.cwd ? { cwd: spawn.cwd } : {}),
          env: spawnEnvironment,
          extendEnv: spawn.extendEnv !== false,
        }),
      )
      .pipe(
        Effect.tap((handle) =>
          owner ? trackAgentProcess(handle, owner, policy, spawnedAt) : Effect.void,
        ),
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpSpawnError({
              command: spawn.command,
              cause,
            }),
        ),
      );
  });

export interface AcpSessionRuntimeOptions {
  readonly spawn: AcpSpawnInput;
  readonly owner?: ProcessOwner;
  readonly processPriority?: () => AgentLaunchPolicy;
  readonly cwd: string;
  readonly resumeSessionId?: string;
  readonly clientCapabilities?: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly sessionMeta?: (
    init: EffectAcpSchema.InitializeResponse,
    runtimeVersion?: string | undefined,
  ) => EffectAcpSchema.NewSessionRequest["_meta"];
  /** Provider-owned attribution runs on the wire reader, before state or text coalescing. */
  readonly normalizeSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification | undefined;
  readonly clientInfo: {
    readonly name: string;
    readonly version: string;
  };
  readonly authMethodId?: string;
  readonly onAuthenticated?: () => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly mapAuthenticationError?: (error: EffectAcpErrors.AcpError) => EffectAcpErrors.AcpError;
  readonly transformStdoutLine?: (line: string) => string;
  readonly onStderr?: (chunk: string) => void;
  readonly hasSensitiveConfiguration?: () => boolean;
  readonly sanitizeStderr?: (text: string) => string;
  readonly resumeMethod?: "resume" | "load";
  readonly mcpServers?: (
    init: EffectAcpSchema.InitializeResponse,
  ) => ReadonlyArray<EffectAcpSchema.McpServer>;
  /** Native logger factory owns the single redaction boundary when true. */
  readonly logWritersRedact?: boolean;
  readonly requestLogger?: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
  readonly protocolLogging?: {
    readonly logIncoming?: boolean;
    readonly logOutgoing?: boolean;
    readonly logger?: (event: EffectAcpProtocol.AcpProtocolLogEvent) => Effect.Effect<void, never>;
  };
  readonly hardening?: {
    readonly enabled: boolean;
    readonly provider: string;
    readonly resumeLoadDeadlineMs?: number;
    readonly replayIdleMs?: number;
    readonly retryDelayMs?: number;
    readonly eventBarrierTimeoutMs?: number;
  };
  /**
   * Model ids the user configured for this instance. The model config option
   * accepts them even when the agent does not advertise them, and the agent
   * validates them instead.
   */
  readonly customModels?: ReadonlyArray<string>;
}

export interface AcpSessionRequestLogEvent {
  readonly method: string;
  readonly payload: unknown;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: unknown;
  readonly cause?: Cause.Cause<EffectAcpErrors.AcpError>;
  readonly failure?: { code?: number; message: string };
}

export interface AcpSessionRuntimeStartResult {
  readonly sessionId: string;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly sessionSetupResult:
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse;
  readonly modelConfigId: string | undefined;
}

export interface AcpSessionRuntimeShape {
  readonly getPromptActivity?: Effect.Effect<{
    readonly lastProgressAt: number;
    readonly paused: boolean;
  }>;
  readonly handleRequestPermission: EffectAcpClient.AcpClientShape["handleRequestPermission"];
  readonly handleElicitation: EffectAcpClient.AcpClientShape["handleElicitation"];
  readonly handleReadTextFile: EffectAcpClient.AcpClientShape["handleReadTextFile"];
  readonly handleWriteTextFile: EffectAcpClient.AcpClientShape["handleWriteTextFile"];
  readonly handleCreateTerminal: EffectAcpClient.AcpClientShape["handleCreateTerminal"];
  readonly handleTerminalOutput: EffectAcpClient.AcpClientShape["handleTerminalOutput"];
  readonly handleTerminalWaitForExit: EffectAcpClient.AcpClientShape["handleTerminalWaitForExit"];
  readonly handleTerminalKill: EffectAcpClient.AcpClientShape["handleTerminalKill"];
  readonly handleTerminalRelease: EffectAcpClient.AcpClientShape["handleTerminalRelease"];
  readonly handleSessionUpdate: EffectAcpClient.AcpClientShape["handleSessionUpdate"];
  readonly handleElicitationComplete: EffectAcpClient.AcpClientShape["handleElicitationComplete"];
  readonly handleUnknownExtRequest: EffectAcpClient.AcpClientShape["handleUnknownExtRequest"];
  readonly handleUnknownExtNotification: EffectAcpClient.AcpClientShape["handleUnknownExtNotification"];
  readonly handleExtRequest: EffectAcpClient.AcpClientShape["handleExtRequest"];
  readonly handleExtNotification: EffectAcpClient.AcpClientShape["handleExtNotification"];
  readonly start: () => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly getEvents: () => Stream.Stream<AcpParsedSessionEvent, never>;
  /**
   * Completes when the agent process exits, with its exit code when known.
   * The event stream never ends on its own, so adapters watch this to settle
   * a turn whose agent died before reporting a terminal result.
   */
  readonly awaitExit: Effect.Effect<number | undefined>;
  readonly awaitEventBarrier: Effect.Effect<void>;
  readonly getModeState: Effect.Effect<AcpSessionModeState | undefined>;
  readonly getConfigOptions: Effect.Effect<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
  readonly prompt: (
    payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly cancel: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly setMode: (
    modeId: string,
  ) => Effect.Effect<EffectAcpSchema.SetSessionModeResponse, EffectAcpErrors.AcpError>;
  readonly setNativeMode: (modeId: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly setConfigOption: (
    configId: string,
    value: string | boolean,
  ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
  readonly setModel: (model: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly setSessionModel: (
    modelId: string,
  ) => Effect.Effect<EffectAcpSchema.SetSessionModelResponse, EffectAcpErrors.AcpError>;
  readonly request: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
  readonly notify: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
}

interface AcpStartedState extends AcpSessionRuntimeStartResult {}

type AcpStartState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    }
  | { readonly _tag: "Started"; readonly result: AcpStartedState };

interface AcpAssistantSegmentState {
  readonly nextSegmentIndex: number;
  readonly activeItemId?: string;
  /**
   * Set when this runtime resumes a session without replay (`session/resume`). The session id
   * is unchanged and the counter restarts at 0, so ids without it would name earlier, finished
   * messages. New and loaded sessions keep the plain ids their replay depends on.
   */
  readonly epoch?: string;
}

interface EnsureActiveAssistantSegmentResult {
  readonly itemId: string;
  readonly startedEvent?: Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>;
}

interface AcpEventBarrierEntry {
  readonly _tag: "EventBarrier";
  readonly acknowledgement: Deferred.Deferred<void>;
}

type AcpRuntimeQueueEntry = AcpParsedSessionEvent | AcpEventBarrierEntry;

interface AcpResumeReplayState {
  readonly generation: number;
  readonly active: boolean;
  readonly eventCount: number;
  readonly lastActivityAt: number;
}

type AcpHardenedLoadDecision =
  | {
      readonly _tag: "Loaded";
      readonly response: EffectAcpSchema.LoadSessionResponse;
    }
  | { readonly _tag: "AdoptedAfterReplay" }
  | { readonly _tag: "NewImmediate" }
  | { readonly _tag: "NewAfterTimeout" };

const DEFAULT_RESUME_LOAD_DEADLINE_MS = 5_000;
const DEFAULT_REPLAY_IDLE_MS = 250;
const DEFAULT_RESUME_RETRY_DELAY_MS = 100;
const DEFAULT_EVENT_BARRIER_TIMEOUT_MS = 5_000;
const MAX_TRANSIENT_RESUME_ATTEMPTS = 3;

function isDefiniteResumeLoadFailure(cause: Cause.Cause<EffectAcpErrors.AcpError>): boolean {
  const error = Cause.squash(cause);
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as {
    readonly _tag?: unknown;
    readonly code?: unknown;
    message?: unknown;
  };
  if (
    candidate._tag === "AcpRequestError" &&
    (candidate.code === -32_002 || candidate.code === -32_601)
  ) {
    return true;
  }
  return typeof candidate.message === "string"
    ? /(?:session|resource).*(?:not found|does not exist|unknown)/i.test(candidate.message)
    : false;
}

export class AcpSessionRuntime extends ServiceMap.Service<
  AcpSessionRuntime,
  AcpSessionRuntimeShape
>()("t3/provider/acp/AcpSessionRuntime") {
  static layer(
    options: AcpSessionRuntimeOptions,
  ): Layer.Layer<
    AcpSessionRuntime,
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    return Layer.effect(AcpSessionRuntime, makeAcpSessionRuntime(options));
  }
}

const makeAcpSessionRuntime = (
  options: AcpSessionRuntimeOptions,
): Effect.Effect<
  AcpSessionRuntimeShape,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtimeScope = yield* Scope.Scope;
    const hardeningEnabled = options.hardening?.enabled === true;
    const hardeningProvider = options.hardening?.provider ?? "unknown";
    const eventQueue = yield* Queue.unbounded<AcpRuntimeQueueEntry>();
    const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(undefined);
    const toolCallsRef = yield* Ref.make(new Map<string, AcpToolCallState>());
    let lastProgressAt = yield* Clock.currentTimeMillis;
    let openRequests = 0;
    const trackHandler =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        handler: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args) =>
        Effect.gen(function* () {
          openRequests++;
          return yield* handler(...args).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                openRequests--;
                lastProgressAt = yield* Clock.currentTimeMillis;
              }),
            ),
          );
        });
    const toolEmissions = new Map<string, { length: number | undefined; skipped: number }>();
    // Recently shown tool calls. A late update to a finished call is not a new
    // boundary in the answer, although its progress state is gone.
    const shownToolCallIds = new Set<string>();
    const assistantSegmentRef = yield* Ref.make<AcpAssistantSegmentState>({
      nextSegmentIndex: 0,
      ...(options.resumeSessionId && options.resumeMethod === "resume"
        ? { epoch: crypto.randomUUID().slice(0, 8) }
        : {}),
    });
    const textPermit = yield* Semaphore.make(1);
    const textDeltas = makeAcpTextDeltas(eventQueue, runtimeScope, textPermit);
    const closeText = closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
    const closeSegment = textPermit.withPermit(
      Effect.suspend(() => textDeltas.close()).pipe(Effect.andThen(closeText)),
    );
    const configOptionsRef = yield* Ref.make(sessionConfigOptionsFromSetup(undefined));
    const startStateRef = yield* Ref.make<AcpStartState>({ _tag: "NotStarted" });
    const acceptedSessionIdRef = yield* Ref.make<string | null>(
      hardeningEnabled ? (options.resumeSessionId ?? null) : null,
    );
    const resumeReplayRef = yield* Ref.make<AcpResumeReplayState>({
      generation: 0,
      active: false,
      eventCount: 0,
      lastActivityAt: 0,
    });
    let memoizedMcpServers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined;
    const redactLog = (value: unknown) =>
      options.logWritersRedact ? value : redactAcpLogPayload(value);
    const sanitizeDiagnostic = (text: string) =>
      redactAcpDiagnosticText(options.sanitizeStderr?.(text) ?? text);
    const logRequest = (event: AcpSessionRequestLogEvent) =>
      options.requestLogger
        ? options.requestLogger({
            method: event.method,
            status: event.status,
            payload: redactLog(event.payload),
            ...(event.result !== undefined ? { result: redactLog(event.result) } : {}),
            ...(event.cause !== undefined
              ? {
                  failure: (() => {
                    const error = Cause.squash(event.cause);
                    const setup =
                      (options.hasSensitiveConfiguration?.() ?? !!memoizedMcpServers?.length) &&
                      ["session/new", "session/load", "session/resume"].includes(event.method);
                    return {
                      ...(Schema.is(EffectAcpErrors.AcpRequestError)(error)
                        ? { code: error.code }
                        : {}),
                      message: setup
                        ? "ACP_REQUEST_FAILED"
                        : sanitizeDiagnostic(
                            error instanceof Error ? error.message : "ACP_REQUEST_FAILED",
                          ).slice(0, 2000),
                    };
                  })(),
                }
              : {}),
          })
        : Effect.void;

    const runLoggedRequest = <A>(
      method: string,
      payload: unknown,
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
      logRequest({ method, payload, status: "started" }).pipe(
        Effect.flatMap(() =>
          effect.pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (["session/new", "session/load", "session/resume"].includes(method))
                  rememberAcpSetupFailure(error);
              }),
            ),
            Effect.tap((result) =>
              logRequest({
                method,
                payload,
                status: "succeeded",
                result,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({
                method,
                payload,
                status: "failed",
                cause,
              }),
            ),
          ),
        ),
      );

    const child = yield* spawnAcpAgent(options.spawn, options.owner, options.processPriority).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Scope.Scope, runtimeScope),
    );

    const acpContext = yield* Layer.build(
      EffectAcpClient.layerChildProcess(child, {
        nativeRequestErrors: options.hardening?.provider === "antigravity",
        onTermination: () =>
          closeSegment.pipe(
            Effect.andThen(
              Queue.offer(eventQueue, {
                _tag: "TransportTerminated",
                message:
                  "ACP transport closed unexpectedly. Reconnect the provider session to continue.",
              }),
            ),
            Effect.asVoid,
          ),
        ...(options.transformStdoutLine
          ? { transformStdoutLine: options.transformStdoutLine }
          : {}),
        ...(options.onStderr ? { onStderr: options.onStderr } : {}),
        sanitizeStderr: sanitizeDiagnostic,
        ...(options.protocolLogging?.logIncoming !== undefined
          ? { logIncoming: options.protocolLogging.logIncoming }
          : {}),
        ...(options.protocolLogging?.logOutgoing !== undefined
          ? { logOutgoing: options.protocolLogging.logOutgoing }
          : {}),
        ...(options.protocolLogging?.logger
          ? {
              logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
                options.protocolLogging!.logger!({
                  ...event,
                  payload: redactLog(event.payload),
                }),
            }
          : {}),
      }),
    ).pipe(Effect.provideService(Scope.Scope, runtimeScope));

    const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(Effect.provide(acpContext));

    // Typed handlers deliver the notifications. This private diagnostic copy is
    // never exposed by the runtime, so drain it instead of retaining every frame.
    yield* Stream.runDrain(acp.raw.notifications).pipe(Effect.forkScoped);

    const recordReplayActivity = Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Ref.update(resumeReplayRef, (current) =>
          current.active
            ? { ...current, eventCount: current.eventCount + 1, lastActivityAt: now }
            : current,
        ),
      ),
    );
    const startupCommands = new Map<string, EffectAcpSchema.SessionNotification>();
    const startupNotices: EffectAcpSchema.SessionNotification[] = [];
    // The latest context sample per native session that arrived before the session was
    // adopted (a resume can report usage before it returns).
    const startupUsage = new Map<string, EffectAcpSchema.SessionNotification>();
    yield* acp.handleSessionUpdate((notification) =>
      Effect.gen(function* () {
        if (hardeningEnabled) {
          const acceptedSessionId = yield* Ref.get(acceptedSessionIdRef);
          if (acceptedSessionId === null || String(notification.sessionId) !== acceptedSessionId) {
            if (
              acceptedSessionId === null &&
              notification.update.sessionUpdate === "available_commands_update" &&
              startupCommands.size < 4 &&
              JSON.stringify(notification).length <= 65_536
            )
              startupCommands.set(String(notification.sessionId), notification);
            if (
              acceptedSessionId === null &&
              notification.update.sessionUpdate === "notice" &&
              startupNotices.length < 16 &&
              JSON.stringify(notification).length <= 16_384
            )
              startupNotices.push(notification);
            if (
              acceptedSessionId === null &&
              notification.update.sessionUpdate === "usage_update" &&
              (startupUsage.size < 4 || startupUsage.has(String(notification.sessionId))) &&
              JSON.stringify(notification).length <= 4_096
            )
              startupUsage.set(String(notification.sessionId), notification);
            return;
          }
        }
        const normalized = options.normalizeSessionUpdate
          ? options.normalizeSessionUpdate(notification)
          : notification;
        if (!normalized) {
          if (hardeningEnabled) yield* recordReplayActivity;
          return;
        }
        // The agent changed its own options (a model switch resets the thinking level, say).
        if (normalized.update.sessionUpdate === "config_option_update")
          yield* updateConfigOptions({ configOptions: normalized.update.configOptions });
        if (
          /^(agent_message|agent_thought|tool_call|terminal_|plan|compaction_)/.test(
            normalized.update.sessionUpdate,
          )
        ) {
          lastProgressAt = yield* Clock.currentTimeMillis;
        }
        yield* textPermit.withPermit(
          handleSessionUpdate({
            queue: eventQueue,
            modeStateRef,
            toolCallsRef,
            toolEmissions,
            shownToolCallIds,
            assistantSegmentRef,
            textDeltas,
            params: normalized,
            ...(hardeningEnabled
              ? {
                  onActivity: recordReplayActivity,
                }
              : {}),
          }),
        );
      }),
    );

    const initializeClientCapabilities = {
      session: { notices: {} },
      fs: {
        readTextFile: false,
        writeTextFile: false,
        ...options.clientCapabilities?.fs,
      },
      terminal: options.clientCapabilities?.terminal ?? false,
      ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
      ...(options.clientCapabilities?.elicitation
        ? { elicitation: options.clientCapabilities.elicitation }
        : {}),
      ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
    } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

    const getStartedState = Effect.gen(function* () {
      const state = yield* Ref.get(startStateRef);
      if (state._tag === "Started") {
        return state.result;
      }
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP session runtime has not been started",
        cause: new Error("ACP session runtime has not been started"),
      });
    });

    const validateConfigOptionValue = (
      configId: string,
      value: string | boolean,
    ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        const configOptions = yield* Ref.get(configOptionsRef);
        const configOption = findSessionConfigOption(configOptions, configId);
        if (!configOption) {
          return;
        }
        if (configOption.type === "boolean") {
          if (typeof value === "boolean") {
            return;
          }
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${JSON.stringify(value)} for session config option "${configOption.id}": expected boolean`,
            data: {
              configId: configOption.id,
              expectedType: "boolean",
              receivedValue: value,
            },
          });
        }
        if (typeof value !== "string") {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${JSON.stringify(value)} for session config option "${configOption.id}": expected string`,
            data: {
              configId: configOption.id,
              expectedType: "string",
              receivedValue: value,
            },
          });
        }
        const allowedValues = collectSessionConfigOptionValues(configOption);
        if (allowedValues.includes(value)) {
          return;
        }
        if (
          configOption === findModelConfigOption(configOptions) &&
          options.customModels?.includes(value)
        ) {
          return;
        }
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${JSON.stringify(value)} for session config option "${configOption.id}": expected one of ${allowedValues.join(", ")}`,
          data: {
            configId: configOption.id,
            allowedValues,
            receivedValue: value,
          },
        });
      });

    const updateConfigOptions = (
      response:
        | EffectAcpSchema.SetSessionConfigOptionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
    ): Effect.Effect<void> => Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(response));

    const updateCurrentModeId = (modeId: string): Effect.Effect<void> =>
      Ref.update(modeStateRef, (current) =>
        current ? { ...current, currentModeId: modeId } : current,
      );

    const setConfigOption = (
      configId: string,
      value: string | boolean,
    ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
      validateConfigOptionValue(configId, value).pipe(
        Effect.flatMap(() => getStartedState),
        Effect.flatMap((started) =>
          Ref.get(configOptionsRef).pipe(
            Effect.flatMap((configOptions) => {
              const existing = findSessionConfigOption(configOptions, configId);
              if (existing && configOptionCurrentValueMatches(existing, value)) {
                return Effect.succeed({
                  configOptions,
                } satisfies EffectAcpSchema.SetSessionConfigOptionResponse);
              }
              const requestPayload =
                typeof value === "boolean"
                  ? ({
                      sessionId: started.sessionId,
                      configId,
                      type: "boolean",
                      value,
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                  : ({
                      sessionId: started.sessionId,
                      configId,
                      value: String(value),
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
              return runLoggedRequest(
                "session/set_config_option",
                requestPayload,
                acp.agent.setSessionConfigOption(requestPayload),
              ).pipe(Effect.tap((response) => updateConfigOptions(response)));
            }),
          ),
        ),
      );

    const recordResumeOutcome = (reason: "loaded" | "new-immediate" | "new-after-timeout") =>
      Effect.void.pipe(
        withMetrics({
          counter: acpResumeTotal,
          attributes: providerMetricAttributes(hardeningProvider, { reason }),
        }),
      );

    const runHardenedSessionLoad = (
      loadPayload: EffectAcpSchema.LoadSessionRequest,
    ): Effect.Effect<AcpHardenedLoadDecision> =>
      Effect.gen(function* () {
        const deadlineMs = Math.max(
          1,
          options.hardening?.resumeLoadDeadlineMs ?? DEFAULT_RESUME_LOAD_DEADLINE_MS,
        );
        const replayIdleMs = Math.max(0, options.hardening?.replayIdleMs ?? DEFAULT_REPLAY_IDLE_MS);
        const retryDelayMs = Math.max(
          1,
          options.hardening?.retryDelayMs ?? DEFAULT_RESUME_RETRY_DELAY_MS,
        );
        const startedAt = yield* Clock.currentTimeMillis;
        const generation = yield* Ref.modify(resumeReplayRef, (current) => {
          const nextGeneration = current.generation + 1;
          return [
            nextGeneration,
            {
              generation: nextGeneration,
              active: true,
              eventCount: 0,
              lastActivityAt: startedAt,
            } satisfies AcpResumeReplayState,
          ] as const;
        });

        const waitForReplayIdleOrDeadline = (): Effect.Effect<"ReplayIdle" | "Deadline"> =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const replay = yield* Ref.get(resumeReplayRef);
            if (
              replay.generation === generation &&
              replay.eventCount > 0 &&
              now - replay.lastActivityAt >= replayIdleMs
            ) {
              return "ReplayIdle" as const;
            }
            if (now - startedAt >= deadlineMs) {
              return "Deadline" as const;
            }
            const untilReplayIdle =
              replay.generation === generation && replay.eventCount > 0
                ? replayIdleMs - (now - replay.lastActivityAt)
                : Number.POSITIVE_INFINITY;
            const untilDeadline = deadlineMs - (now - startedAt);
            yield* Effect.sleep(
              `${Math.max(1, Math.min(25, untilReplayIdle, untilDeadline))} millis`,
            );
            return yield* waitForReplayIdleOrDeadline();
          });

        const runAttempt = (attempt: number): Effect.Effect<AcpHardenedLoadDecision> =>
          Effect.gen(function* () {
            const loadFiber = yield* runLoggedRequest(
              "session/load",
              loadPayload,
              acp.agent.loadSession(loadPayload),
            ).pipe(Effect.forkChild);
            let outcome = yield* Effect.raceFirst(
              Fiber.await(loadFiber).pipe(
                Effect.map((exit) => ({ _tag: "LoadExit" as const, exit })),
              ),
              waitForReplayIdleOrDeadline().pipe(
                Effect.map((reason) => ({ _tag: "Watchdog" as const, reason })),
              ),
            );

            if (outcome._tag === "Watchdog" && outcome.reason === "ReplayIdle") {
              // Replay proves the agent adopted the session, but a successful load response
              // still carries modes and model configuration. Give it the rest of the bounded
              // deadline instead of replacing that response with an empty object.
              const now = yield* Clock.currentTimeMillis;
              const remainingMs = Math.max(1, deadlineMs - (now - startedAt));
              outcome = yield* Effect.raceFirst(
                Fiber.await(loadFiber).pipe(
                  Effect.map((exit) => ({ _tag: "LoadExit" as const, exit })),
                ),
                Effect.sleep(`${remainingMs} millis`).pipe(
                  Effect.as({ _tag: "Watchdog" as const, reason: "Deadline" as const }),
                ),
              );
            }

            if (outcome._tag === "Watchdog") {
              // Await interruption before creating a replacement, so the abandoned request
              // cannot keep enqueueing replay events into the new session's runtime.
              yield* Fiber.interrupt(loadFiber);
              const replay = yield* Ref.get(resumeReplayRef);
              if (replay.generation === generation && replay.eventCount > 0) {
                return { _tag: "AdoptedAfterReplay" };
              }
              return { _tag: "NewAfterTimeout" };
            }

            if (Exit.isSuccess(outcome.exit)) {
              return { _tag: "Loaded", response: outcome.exit.value };
            }

            const replay = yield* Ref.get(resumeReplayRef);
            if (replay.generation === generation && replay.eventCount > 0) {
              // Replay proves that the requested session was adopted. Never create a second
              // session merely because the load RPC reported a late failure.
              return { _tag: "AdoptedAfterReplay" };
            }
            if (isDefiniteResumeLoadFailure(outcome.exit.cause)) {
              return { _tag: "NewImmediate" };
            }

            const now = yield* Clock.currentTimeMillis;
            if (now - startedAt >= deadlineMs) {
              return { _tag: "NewAfterTimeout" };
            }
            if (attempt + 1 >= MAX_TRANSIENT_RESUME_ATTEMPTS) {
              const remainingMs = Math.max(1, deadlineMs - (now - startedAt));
              yield* Effect.sleep(`${remainingMs} millis`);
              return { _tag: "NewAfterTimeout" };
            }

            yield* Effect.sleep(
              `${Math.max(1, Math.min(retryDelayMs, deadlineMs - (now - startedAt)))} millis`,
            );
            return yield* runAttempt(attempt + 1);
          });

        return yield* runAttempt(0).pipe(
          Effect.ensuring(
            Ref.update(resumeReplayRef, (current) =>
              current.generation === generation ? { ...current, active: false } : current,
            ),
          ),
        );
      });

    const startOnce = Effect.gen(function* () {
      const initializePayload = {
        protocolVersion: 1,
        clientCapabilities: initializeClientCapabilities,
        clientInfo: options.clientInfo,
      } satisfies EffectAcpSchema.InitializeRequest;

      const initializeResult = yield* runLoggedRequest(
        "initialize",
        initializePayload,
        acp.agent.initialize(initializePayload),
      );

      const mcpServers = yield* Effect.try({
        try: () => (memoizedMcpServers ??= options.mcpServers?.(initializeResult) ?? []),
        catch: () => EffectAcpErrors.AcpRequestError.internalError("ACP_MCP_CONFIGURATION_FAILED"),
      });

      if (options.authMethodId) {
        const authenticatePayload = {
          methodId: options.authMethodId,
        } satisfies EffectAcpSchema.AuthenticateRequest;

        yield* runLoggedRequest(
          "authenticate",
          authenticatePayload,
          acp.agent.authenticate(authenticatePayload),
        ).pipe(Effect.mapError((error) => options.mapAuthenticationError?.(error) ?? error));
        if (options.onAuthenticated) yield* options.onAuthenticated();
      }

      let sessionId: string;
      const sessionMeta = options.sessionMeta?.(initializeResult);
      let sessionSetupResult:
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse;
      if (options.resumeSessionId) {
        const loadPayload = {
          sessionId: options.resumeSessionId,
          cwd: options.cwd,
          mcpServers: [...mcpServers],
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        } satisfies EffectAcpSchema.LoadSessionRequest;
        if (options.resumeMethod === "resume") {
          const resumed = yield* runLoggedRequest(
            "session/resume",
            loadPayload,
            acp.agent.resumeSession(loadPayload),
          ).pipe(Effect.exit);
          if (Exit.isSuccess(resumed)) {
            sessionSetupResult = resumed.value;
            sessionId = options.resumeSessionId;
            yield* recordResumeOutcome("loaded");
          } else if (isDefiniteResumeLoadFailure(resumed.cause)) {
            yield* Ref.set(acceptedSessionIdRef, null);
            const createPayload = {
              cwd: options.cwd,
              mcpServers: [...mcpServers],
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            } satisfies EffectAcpSchema.NewSessionRequest;
            const created = yield* runLoggedRequest(
              "session/new",
              createPayload,
              acp.agent.createSession(createPayload),
            );
            sessionId = created.sessionId;
            sessionSetupResult = created;
            yield* recordResumeOutcome("new-immediate");
          } else {
            return yield* Effect.failCause(resumed.cause);
          }
          yield* Ref.set(acceptedSessionIdRef, sessionId);
        } else if (hardeningEnabled) {
          const decision = yield* runHardenedSessionLoad(loadPayload);
          if (decision._tag === "Loaded" || decision._tag === "AdoptedAfterReplay") {
            sessionId = options.resumeSessionId;
            if (decision._tag === "Loaded") {
              sessionSetupResult = decision.response;
            } else {
              const [modes, configOptions] = yield* Effect.all([
                Ref.get(modeStateRef),
                Ref.get(configOptionsRef),
              ]);
              sessionSetupResult = {
                ...(modes ? { modes } : {}),
                ...(configOptions.length > 0 ? { configOptions } : {}),
              };
            }
            yield* recordResumeOutcome("loaded");
          } else {
            yield* Ref.set(acceptedSessionIdRef, null);
            const createPayload = {
              cwd: options.cwd,
              mcpServers: [...mcpServers],
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            } satisfies EffectAcpSchema.NewSessionRequest;
            const created = yield* runLoggedRequest(
              "session/new",
              createPayload,
              acp.agent.createSession(createPayload),
            );
            sessionId = created.sessionId;
            yield* Ref.set(acceptedSessionIdRef, created.sessionId);
            sessionSetupResult = created;
            yield* recordResumeOutcome(
              decision._tag === "NewImmediate" ? "new-immediate" : "new-after-timeout",
            );
          }
        } else {
          const resumed = yield* runLoggedRequest(
            "session/load",
            loadPayload,
            acp.agent.loadSession(loadPayload),
          ).pipe(Effect.exit);
          if (Exit.isSuccess(resumed)) {
            sessionId = options.resumeSessionId;
            sessionSetupResult = resumed.value;
          } else {
            const createPayload = {
              cwd: options.cwd,
              mcpServers: [...mcpServers],
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            } satisfies EffectAcpSchema.NewSessionRequest;
            const created = yield* runLoggedRequest(
              "session/new",
              createPayload,
              acp.agent.createSession(createPayload),
            );
            sessionId = created.sessionId;
            sessionSetupResult = created;
          }
        }
      } else {
        const createPayload = {
          cwd: options.cwd,
          mcpServers: [...mcpServers],
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        } satisfies EffectAcpSchema.NewSessionRequest;
        const created = yield* runLoggedRequest(
          "session/new",
          createPayload,
          acp.agent.createSession(createPayload),
        );
        sessionId = created.sessionId;
        if (hardeningEnabled) yield* Ref.set(acceptedSessionIdRef, created.sessionId);
        sessionSetupResult = created;
      }

      const commands = startupCommands.get(sessionId);
      startupCommands.clear();
      const usage = startupUsage.get(sessionId);
      startupUsage.clear();
      const startupUpdates = [
        ...(commands ? [commands] : []),
        ...startupNotices.filter((notice) => String(notice.sessionId) === sessionId),
        ...(usage ? [usage] : []),
      ];
      startupNotices.length = 0;
      for (const update of startupUpdates) {
        const normalized = options.normalizeSessionUpdate
          ? options.normalizeSessionUpdate(update)
          : update;
        if (!normalized) continue;
        yield* textPermit.withPermit(
          handleSessionUpdate({
            queue: eventQueue,
            modeStateRef,
            toolCallsRef,
            toolEmissions,
            shownToolCallIds,
            assistantSegmentRef,
            textDeltas,
            params: normalized,
          }),
        );
      }
      yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
      yield* Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));

      const nextState = {
        sessionId,
        initializeResult,
        sessionSetupResult,
        modelConfigId: extractModelConfigId(sessionSetupResult),
      } satisfies AcpStartedState;
      return nextState;
    });

    const start = Effect.gen(function* () {
      const deferred = yield* Deferred.make<
        AcpSessionRuntimeStartResult,
        EffectAcpErrors.AcpError
      >();
      const effect = yield* Ref.modify(startStateRef, (state) => {
        switch (state._tag) {
          case "Started":
            return [Effect.succeed(state.result), state] as const;
          case "Starting":
            return [Deferred.await(state.deferred), state] as const;
          case "NotStarted":
            return [
              startOnce.pipe(
                Effect.tap((result) =>
                  Ref.set(startStateRef, { _tag: "Started", result }).pipe(
                    Effect.andThen(Deferred.succeed(deferred, result)),
                  ),
                ),
                Effect.onError((cause) =>
                  Deferred.failCause(deferred, cause).pipe(
                    Effect.andThen(Ref.set(startStateRef, { _tag: "NotStarted" })),
                  ),
                ),
              ),
              { _tag: "Starting", deferred } satisfies AcpStartState,
            ] as const;
        }
      });
      return yield* effect;
    });

    const getEvents = () =>
      Stream.fromQueue(eventQueue).pipe(
        Stream.mapEffect((entry) => {
          if (entry._tag !== "EventBarrier") {
            return Effect.succeed<AcpParsedSessionEvent | undefined>(entry);
          }
          return Deferred.succeed(entry.acknowledgement, undefined).pipe(
            Effect.as<AcpParsedSessionEvent | undefined>(undefined),
          );
        }),
        Stream.filter((entry): entry is AcpParsedSessionEvent => entry !== undefined),
      );

    const awaitEventBarrier = Effect.gen(function* () {
      const acknowledgement = yield* Deferred.make<void>();
      yield* textPermit.withPermit(
        Effect.suspend(() => textDeltas.flush()).pipe(
          Effect.andThen(Queue.offer(eventQueue, { _tag: "EventBarrier", acknowledgement })),
        ),
      );
      const timeoutMs = Math.max(
        1,
        options.hardening?.eventBarrierTimeoutMs ?? DEFAULT_EVENT_BARRIER_TIMEOUT_MS,
      );
      const acknowledged = yield* Effect.raceFirst(
        Deferred.await(acknowledgement).pipe(Effect.as(true)),
        Effect.sleep(`${timeoutMs} millis`).pipe(Effect.as(false)),
      );
      if (!acknowledged) {
        yield* Effect.logWarning("ACP event barrier timed out; notification drain is stalled", {
          provider: hardeningProvider,
          timeoutMs,
        });
      }
    }).pipe(
      withMetrics({
        counter: acpEventBarrierTotal,
        attributes: providerMetricAttributes(hardeningProvider),
      }),
    );

    return {
      getPromptActivity: Effect.gen(function* () {
        const tools = yield* Ref.get(toolCallsRef);
        return {
          lastProgressAt,
          paused:
            openRequests > 0 ||
            [...tools.values()].some(
              (tool) => tool.status === "pending" || tool.status === "inProgress",
            ),
        };
      }),
      handleRequestPermission: (handler) =>
        acp.handleRequestPermission(
          trackHandler((params) =>
            Effect.gen(function* () {
              const started = yield* Ref.get(startStateRef);
              const tracked =
                started._tag === "Started" && params.sessionId === started.result.sessionId
                  ? (yield* Ref.get(toolCallsRef)).get(
                      trackedToolCallKey(params.sessionId, params.toolCall.toolCallId),
                    )
                  : undefined;
              return yield* handler(withTrackedPermissionToolCall(params, tracked));
            }),
          ),
        ),
      handleElicitation: (handler) => acp.handleElicitation(trackHandler(handler)),
      handleReadTextFile: (handler) => acp.handleReadTextFile(trackHandler(handler)),
      handleWriteTextFile: (handler) => acp.handleWriteTextFile(trackHandler(handler)),
      handleCreateTerminal: (handler) => acp.handleCreateTerminal(trackHandler(handler)),
      handleTerminalOutput: (handler) => acp.handleTerminalOutput(trackHandler(handler)),
      handleTerminalWaitForExit: (handler) => acp.handleTerminalWaitForExit(trackHandler(handler)),
      handleTerminalKill: (handler) => acp.handleTerminalKill(trackHandler(handler)),
      handleTerminalRelease: (handler) => acp.handleTerminalRelease(trackHandler(handler)),
      handleSessionUpdate: acp.handleSessionUpdate,
      handleElicitationComplete: acp.handleElicitationComplete,
      handleUnknownExtRequest: (handler) => acp.handleUnknownExtRequest(trackHandler(handler)),
      handleUnknownExtNotification: acp.handleUnknownExtNotification,
      handleExtRequest: (method, payload, handler) =>
        acp.handleExtRequest(method, payload, trackHandler(handler)),
      handleExtNotification: acp.handleExtNotification,
      start: () => start,
      getEvents,
      awaitExit: child.exitCode.pipe(
        Effect.map((code): number | undefined => code),
        Effect.orElseSucceed(() => undefined),
      ),
      awaitEventBarrier,
      getModeState: Ref.get(modeStateRef),
      getConfigOptions: Ref.get(configOptionsRef),
      prompt: (payload) =>
        getStartedState.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId: started.sessionId,
              ...payload,
            } satisfies EffectAcpSchema.PromptRequest;
            return closeSegment.pipe(
              Effect.andThen(
                runLoggedRequest(
                  "session/prompt",
                  requestPayload,
                  acp.agent.prompt(requestPayload),
                ),
              ),
              Effect.onExit(() => closeSegment),
            );
          }),
        ),
      cancel: getStartedState.pipe(
        Effect.flatMap((started) => acp.agent.cancel({ sessionId: started.sessionId })),
      ),
      setMode: (modeId) =>
        Ref.get(modeStateRef).pipe(
          Effect.flatMap((modeState) => {
            if (modeState?.currentModeId === modeId) {
              return Effect.succeed({} satisfies EffectAcpSchema.SetSessionModeResponse);
            }
            return setConfigOption("mode", modeId).pipe(
              Effect.tap(() => updateCurrentModeId(modeId)),
              Effect.as({} satisfies EffectAcpSchema.SetSessionModeResponse),
            );
          }),
        ),
      setNativeMode: (modeId) =>
        getStartedState.pipe(
          Effect.flatMap((started) => {
            const payload = { sessionId: started.sessionId, modeId };
            return runLoggedRequest(
              "session/set_mode",
              payload,
              acp.raw.request("session/set_mode", payload),
            );
          }),
          Effect.tap(() => updateCurrentModeId(modeId)),
          Effect.asVoid,
        ),
      setConfigOption,
      setModel: (model) =>
        getStartedState.pipe(
          Effect.flatMap((started) => setConfigOption(started.modelConfigId ?? "model", model)),
          Effect.asVoid,
        ),
      setSessionModel: (modelId) =>
        getStartedState.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId: started.sessionId,
              modelId,
            } satisfies EffectAcpSchema.SetSessionModelRequest;
            return runLoggedRequest(
              "session/set_model",
              requestPayload,
              acp.agent.setSessionModel(requestPayload),
            );
          }),
        ),
      request: (method, payload) =>
        runLoggedRequest(method, payload, acp.raw.request(method, payload)),
      notify: acp.raw.notify,
    } satisfies AcpSessionRuntimeShape;
  });

function sessionConfigOptionsFromSetup(
  response:
    | {
        readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      }
    | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return response?.configOptions ?? [];
}

function configOptionCurrentValueMatches(
  configOption: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = configOption.currentValue;
  if (configOption.type === "boolean") {
    return currentValue === value;
  }
  if (typeof currentValue !== "string") {
    return false;
  }
  return currentValue.trim() === String(value).trim();
}

const MAX_SHOWN_TOOL_CALL_IDS = 256;

/** ACP tool call IDs are unique only within a session, including during failed resume replay. */
function trackedToolCallKey(sessionId: string, toolCallId: string): string {
  return JSON.stringify([sessionId, toolCallId]);
}

const handleSessionUpdate = ({
  queue,
  modeStateRef,
  toolCallsRef,
  toolEmissions,
  shownToolCallIds,
  assistantSegmentRef,
  textDeltas,
  params,
  onActivity,
}: {
  readonly queue: Queue.Queue<AcpRuntimeQueueEntry>;
  readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
  readonly toolCallsRef: Ref.Ref<Map<string, AcpToolCallState>>;
  readonly toolEmissions: Map<string, { length: number | undefined; skipped: number }>;
  readonly shownToolCallIds: Set<string>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly textDeltas: ReturnType<typeof makeAcpTextDeltas>;
  readonly params: EffectAcpSchema.SessionNotification;
  readonly onActivity?: Effect.Effect<void>;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (onActivity) yield* onActivity;
    const parsed = parseSessionUpdateEvent(params);
    if (parsed.modeId) {
      yield* Ref.update(modeStateRef, (current) =>
        current === undefined ? current : updateModeState(current, parsed.modeId!),
      );
    }
    for (const event of parsed.events) {
      if (event._tag === "ToolCallUpdated") {
        // A new tool call is a boundary in the prose. Progress on a call that
        // is already shown, such as a background command finishing, is not.
        const toolCallId = trackedToolCallKey(params.sessionId, event.toolCall.toolCallId);
        if (!shownToolCallIds.has(toolCallId)) {
          shownToolCallIds.add(toolCallId);
          // Only recent calls get late updates; keep a long session bounded.
          if (shownToolCallIds.size > MAX_SHOWN_TOOL_CALL_IDS) {
            shownToolCallIds.delete(shownToolCallIds.values().next().value!);
          }
          // A call still running is already on screen, even if it aged out.
          const running = (yield* Ref.get(toolCallsRef)).has(toolCallId);
          if (!running) {
            yield* textDeltas.close();
            yield* closeActiveAssistantSegment({ queue, assistantSegmentRef });
          }
        }
        const { previous, merged } = yield* Ref.modify(toolCallsRef, (current) => {
          const previous = current.get(toolCallId);
          const nextToolCall = mergeToolCallState(previous, event.toolCall);
          const next = new Map(current);
          if (nextToolCall.status === "completed" || nextToolCall.status === "failed") {
            next.delete(toolCallId);
          } else {
            next.set(toolCallId, nextToolCall);
          }
          return [{ previous, merged: nextToolCall }, next] as const;
        });
        const last = toolEmissions.get(toolCallId);
        const decision = decideToolCallUpdateEmission({
          previous,
          next: merged,
          lastEmittedDetailLength: last?.length,
          skippedSinceEmit: last?.skipped ?? 0,
        });
        if (merged.status === "completed" || merged.status === "failed")
          toolEmissions.delete(toolCallId);
        else
          toolEmissions.set(toolCallId, {
            length: decision.emit ? merged.detail?.length : last?.length,
            skipped: decision.skippedSinceEmit,
          });
        if (!decision.emit) continue;
        yield* textDeltas.flush();
        yield* Queue.offer(queue, {
          _tag: "ToolCallUpdated",
          toolCall: merged,
          rawPayload: event.rawPayload,
        });
        continue;
      }
      if (event._tag === "ContentDelta") {
        if (event.text.trim().length === 0) {
          const assistantSegmentState = yield* Ref.get(assistantSegmentRef);
          if (!assistantSegmentState.activeItemId) {
            continue;
          }
        }
        const itemId = yield* ensureActiveAssistantSegment({
          queue,
          assistantSegmentRef,
          sessionId: params.sessionId,
        });
        yield* textDeltas.append({
          ...event,
          itemId,
        });
        continue;
      }
      yield* textDeltas.flush();
      yield* Queue.offer(queue, event);
    }
  });

type AcpTextDelta = Extract<AcpParsedSessionEvent, { _tag: "ContentDelta" }>;

function makeAcpTextDeltas(
  queue: Queue.Queue<AcpRuntimeQueueEntry>,
  scope: Scope.Scope,
  permit: Semaphore.Semaphore,
) {
  const seen = new Set<AcpTextDelta["streamKind"]>();
  let pending:
    | {
        kind: AcpTextDelta["streamKind"];
        event: AcpTextDelta;
        chunks: string[];
        payloads: unknown[];
      }
    | undefined;
  const flush = () =>
    Effect.suspend(() => {
      const batch = pending;
      pending = undefined;
      return batch
        ? Queue.offer(queue, {
            ...batch.event,
            text: batch.chunks.join(""),
            rawPayload: batch.payloads.length === 1 ? batch.event.rawPayload : batch.payloads,
          }).pipe(Effect.asVoid)
        : Effect.void;
    });
  const append = Effect.fnUntraced(function* (event: AcpTextDelta) {
    const kind = event.streamKind;
    if (pending && pending.kind !== kind) yield* flush();
    if (!seen.has(kind)) {
      seen.add(kind);
      yield* Queue.offer(queue, event);
    } else if (pending) {
      pending.chunks.push(event.text);
      pending.payloads.push(event.rawPayload);
    } else {
      const batch = { kind, event, chunks: [event.text], payloads: [event.rawPayload] };
      pending = batch;
      yield* permit
        .withPermit(Effect.suspend(() => (pending === batch ? flush() : Effect.void)))
        .pipe(Effect.delay("50 millis"), Effect.forkIn(scope));
    }
  });
  const close = () => flush().pipe(Effect.andThen(Effect.sync(() => seen.clear())));
  return { append, flush, close };
}

function updateModeState(modeState: AcpSessionModeState, nextModeId: string): AcpSessionModeState {
  const normalized = nextModeId.trim();
  if (!normalized) {
    return modeState;
  }
  return modeState.availableModes.some((mode) => mode.id === normalized)
    ? {
        ...modeState,
        currentModeId: normalized,
      }
    : modeState;
}

const assistantItemId = (sessionId: string, segmentIndex: number, epoch: string | undefined) =>
  epoch === undefined
    ? `assistant:${sessionId}:segment:${segmentIndex}`
    : `assistant:${sessionId}:r${epoch}:segment:${segmentIndex}`;

const withEpoch = (current: AcpAssistantSegmentState) =>
  current.epoch === undefined ? {} : { epoch: current.epoch };

const ensureActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
  sessionId,
}: {
  readonly queue: Queue.Queue<AcpRuntimeQueueEntry>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly sessionId: string;
}) =>
  Ref.modify<AcpAssistantSegmentState, EnsureActiveAssistantSegmentResult>(
    assistantSegmentRef,
    (current) => {
      if (current.activeItemId) {
        return [{ itemId: current.activeItemId }, current] as const;
      }
      const itemId = assistantItemId(sessionId, current.nextSegmentIndex, current.epoch);
      return [
        {
          itemId,
          startedEvent: {
            _tag: "AssistantItemStarted",
            itemId,
          } satisfies Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>,
        },
        {
          nextSegmentIndex: current.nextSegmentIndex + 1,
          activeItemId: itemId,
          ...withEpoch(current),
        } satisfies AcpAssistantSegmentState,
      ] as const;
    },
  ).pipe(
    Effect.flatMap((result) =>
      result.startedEvent
        ? Queue.offer(queue, result.startedEvent).pipe(Effect.as(result.itemId))
        : Effect.succeed(result.itemId),
    ),
  );

const closeActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
}: {
  readonly queue: Queue.Queue<AcpRuntimeQueueEntry>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
}) =>
  Ref.modify(assistantSegmentRef, (current) => {
    if (!current.activeItemId) {
      return [undefined, current] as const;
    }
    return [
      {
        _tag: "AssistantItemCompleted",
        itemId: current.activeItemId,
      } satisfies AcpParsedSessionEvent,
      {
        nextSegmentIndex: current.nextSegmentIndex,
        ...withEpoch(current),
      } satisfies AcpAssistantSegmentState,
    ] as const;
  }).pipe(Effect.flatMap((event) => (event ? Queue.offer(queue, event) : Effect.void)));
