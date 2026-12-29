import { createAsidePersistence } from "../../provider/codex/asidePersistence.ts";
import { backgroundWorkSessionIdentity } from "../../provider/backgroundWorkIdentity.ts";
import { readCompletedReply } from "../completedReply.ts";
import { withProviderThreadAccess } from "../../provider/providerThreadAccess.ts";
import { makeOrphanedSessionExitedEvent } from "../../provider/orphanedTurnRecovery.ts";
import { acpFileChanges } from "../../provider/acp/AcpFileChanges.ts";
import {
  ACP_HIDDEN_TOOL_INPUTS_DETAIL,
  acpReadOnlyRefusalDetail,
  acpRequestWithoutToolCallId,
} from "../../provider/acp/AcpReadOnlyWorkflowPolicy.ts";
import { CodexMcpEventBus } from "../../codex/CodexMcpEventBus.ts";
import { CodexAppServerManager } from "../../codexAppServerManager.ts";
import { makeCodexAdapter } from "../../provider/Layers/CodexAdapter.ts";
import { withFixtureWorkspaceWrites } from "../testUtils/workspaceWrites.ts";
import { NextTurnQueueStore } from "../../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { ServerSettingsService } from "../../serverSettings";
import { UsageService, type UsageServiceShape } from "../../usage/Services/UsageService.ts";
import {
  RuntimeRequestId,
  type ProviderSessionCapabilities,
  type ToolCompletionEnvelope,
} from "@t3tools/contracts";
import { createHash } from "node:crypto";
import { createAttachmentId } from "../../attachmentStore.ts";
import { automationEventSanitizer } from "@t3tools/shared/automationActivitySanitizer";
import { makeAutomationRuntimeEventPreparer } from "../../provider/prepareAutomationRuntimeEvent";
import { cleanupStaleWorktrees } from "./WorktreeStartupCleanup.ts";
import { GitCore } from "../../git/Services/GitCore.ts";
import { makeFakeGitCore } from "../../git/testDoubles.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  OrchestrationCommand,
  OrchestrationReadModel,
  ProviderRuntimeEvent,
  ProviderSession,
} from "@t3tools/contracts";
import { OrchestrationCommandInvariantError } from "../Errors.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import {
  ApprovalRequestId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  OrchestrationFileChangeId,
  ProjectId,
  ProviderItemId,
  RuntimeItemId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  PubSub,
  Scope,
  Stream,
} from "effect";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readToolActivityPayload } from "@t3tools/shared/orchestrationActivityPayload";

import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ProviderSessionDirectoryLive } from "../../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderSessionDirectory } from "../../provider/Services/ProviderSessionDirectory.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import {
  makeTurnCompletedSessionSetCommand,
  toOrchestrationUsageLimit,
} from "../providerTerminalLifecycle.ts";
import {
  ProfiledFailureInterruptTimeout,
  ProfiledFailureStopGraceMs,
  ProviderRuntimeIngestionLive,
} from "./ProviderRuntimeIngestion.ts";
import { UsageFactRepositoryLive } from "../../persistence/Layers/UsageFacts.ts";
import { UsageFactRepository } from "../../persistence/Services/UsageFacts.ts";
import { ThreadBackgroundWorkLive } from "./ThreadBackgroundWork.ts";
import { ThreadBackgroundWork } from "../Services/ThreadBackgroundWork.ts";
import { buildClaudeFileChangeStructuredChanges } from "../../provider/Layers/claudeFileChangePatch.ts";
import { ThreadCommandExecutionQueryLive } from "./ThreadCommandExecutionQuery.ts";
import { ThreadFileChangeQueryLive } from "./ThreadFileChangeQuery.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { ThreadCommandExecutionQuery } from "../Services/ThreadCommandExecutionQuery.ts";
import { ThreadFileChangeQuery } from "../Services/ThreadFileChangeQuery.ts";
import { ServerConfig } from "../../config.ts";
import { commandExecutionBackgroundStatus } from "@t3tools/shared/commandSummary";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectionThreadCommandExecutionRepositoryLive } from "../../persistence/Layers/ProjectionThreadCommandExecutions.ts";
import { ProjectionThreadFileChangeRepositoryLive } from "../../persistence/Layers/ProjectionThreadFileChanges.ts";
import { ProviderTerminalEventRepository } from "../../persistence/Services/ProviderTerminalEvents.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const asProjectId = (value: string): ProjectId => ProjectId.makeUnsafe(value);
const asItemId = (value: string): ProviderItemId => ProviderItemId.makeUnsafe(value);
const asEventId = (value: string): EventId => EventId.makeUnsafe(value);
const asMessageId = (value: string): MessageId => MessageId.makeUnsafe(value);
const asThreadId = (value: string): ThreadId => ThreadId.makeUnsafe(value);
const asTurnId = (value: string): TurnId => TurnId.makeUnsafe(value);

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: ProviderRuntimeEvent["provider"];
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

function createProviderServiceHarness(streamEvents?: Stream.Stream<ProviderRuntimeEvent>) {
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
  const runtimeSessions: ProviderSession[] = [];
  const startingIdentities = new Map<
    ThreadId,
    { instanceId: ProviderInstanceId; generation: number }
  >();
  const interruptedTurns: Array<Parameters<ProviderServiceShape["interruptTurn"]>[0]> = [];
  const stoppedSessions: Array<Parameters<ProviderServiceShape["stopSession"]>[0]> = [];
  const requestResponses: Array<Parameters<ProviderServiceShape["respondToRequest"]>[0]> = [];
  const userInputResponses: Array<Parameters<ProviderServiceShape["respondToUserInput"]>[0]> = [];
  const elicitationResponses: Array<Parameters<ProviderServiceShape["respondToElicitation"]>[0]> =
    [];
  const threadSnapshots = new Map<
    ThreadId,
    {
      readonly threadId: ThreadId;
      readonly turns: ReadonlyArray<{
        readonly id: TurnId;
        readonly items: ReadonlyArray<unknown>;
      }>;
    }
  >();

  const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
  let sessionCapabilities: ProviderSessionCapabilities | null = null;
  /** When set, `interruptTurn` never returns, like an agent that ignores `session/cancel`. */
  let interruptHangs = false;
  const service: ProviderServiceShape = {
    getStartingSessionIdentity: (threadId) => startingIdentities.get(threadId),
    startSession: () => unsupported(),
    replaceSession: () => unsupported(),
    sendTurn: () => unsupported(),
    interruptTurn: (input) =>
      Effect.sync(() => void interruptedTurns.push(input)).pipe(
        Effect.andThen(interruptHangs ? Effect.never : Effect.void),
      ),
    respondToRequest: (input) => Effect.sync(() => void requestResponses.push(input)),
    respondToUserInput: (input) => Effect.sync(() => void userInputResponses.push(input)),
    respondToElicitation: (input) =>
      Effect.sync(() => {
        elicitationResponses.push(input);
        return "submitted" as const;
      }),
    stopSessionIf: () => Effect.succeed(false),
    stopSession: (input) => Effect.sync(() => void stoppedSessions.push(input)),
    listStartingWorkspaces: () => Effect.succeed([]),
    listSessions: () => Effect.succeed([...runtimeSessions]),
    getSessionCapabilities: () => Effect.sync(() => sessionCapabilities),
    assertSessionAction: () => Effect.die(new Error("assertSessionAction is unused here")),
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" }),
    readThread: (threadId) =>
      Effect.succeed(
        threadSnapshots.get(threadId) ?? {
          threadId,
          turns: [],
        },
      ),
    rollbackConversation: () => unsupported(),
    runOneOffPrompt: () => unsupported(),
    compactConversation: () => unsupported(),
    reloadMcpConfigForProject: () => unsupported(),
    asidePersistence: createAsidePersistence(),
    streamEvents: streamEvents ?? Stream.fromPubSub(runtimeEventPubSub),
  };

  const setSession = (session: ProviderSession): void => {
    const existingIndex = runtimeSessions.findIndex((entry) => entry.threadId === session.threadId);
    if (existingIndex >= 0) {
      runtimeSessions[existingIndex] = session;
      return;
    }
    runtimeSessions.push(session);
  };

  const clearSessions = (): void => {
    runtimeSessions.splice(0, runtimeSessions.length);
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(
      PubSub.publish(runtimeEventPubSub, {
        sessionGeneration: 0,
        ...event,
      } as unknown as ProviderRuntimeEvent),
    );
  };

  const setThreadSnapshot = (snapshot: {
    readonly threadId: ThreadId;
    readonly turns: ReadonlyArray<{ readonly id: TurnId; readonly items: ReadonlyArray<unknown> }>;
  }): void => {
    threadSnapshots.set(snapshot.threadId, snapshot);
  };

  return {
    service,
    startingIdentities,
    emit,
    setSessionCapabilities: (next: ProviderSessionCapabilities | null) => {
      sessionCapabilities = next;
    },
    setSession,
    clearSessions,
    setThreadSnapshot,
    setInterruptHangs: (next: boolean) => {
      interruptHangs = next;
    },
    interruptedTurns,
    stoppedSessions,
    requestResponses,
    userInputResponses,
    elicitationResponses,
  };
}

async function waitForThread(
  engine: OrchestrationEngineShape,
  predicate: (thread: ProviderRuntimeTestThread) => boolean,
  timeoutMs = 2000,
  threadId: ThreadId = asThreadId("thread-1"),
) {
  const deadline = Date.now() + timeoutMs;
  const poll = async (): Promise<ProviderRuntimeTestThread> => {
    const readModel = await Effect.runPromise(engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    if (thread && predicate(thread)) {
      return thread;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for thread state");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return poll();
  };
  return poll();
}

type ProviderRuntimeTestReadModel = OrchestrationReadModel;
type ProviderRuntimeTestThread = ProviderRuntimeTestReadModel["threads"][number];
type ProviderRuntimeTestMessage = ProviderRuntimeTestThread["messages"][number];
type ProviderRuntimeTestProposedPlan = ProviderRuntimeTestThread["proposedPlans"][number];
type ProviderRuntimeTestActivity = ProviderRuntimeTestThread["activities"][number];
type ProviderRuntimeTestCheckpoint = ProviderRuntimeTestThread["checkpoints"][number];

describe("ProviderRuntimeIngestion", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | ProviderRuntimeIngestionService
    | ProviderSessionDirectory
    | ThreadBackgroundWork
    | ThreadCommandExecutionQuery
    | ThreadFileChangeQuery
    | UsageFactRepository
    | ProviderTerminalEventRepository
    | ServerConfig
    | SqlClient.SqlClient,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function createHarness(options?: {
    readonly streamEvents?: Stream.Stream<ProviderRuntimeEvent>;
    readonly testClock?: boolean;
    readonly startIngestion?: boolean;
    readonly onMcpStatusUpdated?: (
      payload: import("@t3tools/contracts").McpStatusUpdatedPayload,
    ) => void;
    readonly seedSession?: boolean;
    readonly refreshAccount?: UsageServiceShape["refreshAccount"];
    readonly settings?: Partial<import("@t3tools/contracts").ServerSettings>;
    /** Isolated state dir for tests that write attachments. */
    readonly stateDir?: string;
    /** Makes the ingestion's dispatch of a matching command fail once. */
    readonly failDispatchOnce?: (command: OrchestrationCommand) => boolean;
    /** A transient store failure (default) or a permanent decider rejection. */
    readonly dispatchFailure?: "transient" | "rejected";
    readonly dispatchFailureCount?: number;
    /** Overrides how long a profile-failed turn may run before its session is stopped. */
    readonly profiledFailureStopGraceMs?: number;
    /** Overrides how long recording a profile failure waits for the interrupt. */
    readonly profiledFailureInterruptTimeoutMs?: number;
  }) {
    const workspaceRoot = makeTempDir("t3-provider-project-");
    fs.mkdirSync(path.join(workspaceRoot, ".git"));
    const provider = createProviderServiceHarness(options?.streamEvents);
    const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(ProviderSessionRuntimeRepositoryLive),
    );
    const threadBackgroundWorkLayer = ThreadBackgroundWorkLive.pipe(
      Layer.provideMerge(providerSessionDirectoryLayer),
    );
    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(SqlitePersistenceMemory),
    );
    const failDispatchOnce = options?.failDispatchOnce;
    let dispatchFailureUsed = 0;
    const faultyEngineLayer = failDispatchOnce
      ? Layer.effect(
          OrchestrationEngineService,
          Effect.map(
            Effect.service(OrchestrationEngineService),
            (engine): OrchestrationEngineShape => ({
              ...engine,
              dispatch: (command) => {
                if (
                  dispatchFailureUsed < (options?.dispatchFailureCount ?? 1) &&
                  failDispatchOnce(command)
                ) {
                  dispatchFailureUsed++;
                  return Effect.fail(
                    options?.dispatchFailure === "rejected"
                      ? new OrchestrationCommandInvariantError({
                          commandType: command.type,
                          detail: "injected dispatch rejection",
                        })
                      : new PersistenceSqlError({
                          operation: "test",
                          detail: "injected dispatch failure",
                        }),
                  );
                }
                return engine.dispatch(command);
              },
            }),
          ),
        )
      : Layer.empty;
    const layer = ProviderRuntimeIngestionLive.pipe(
      Layer.provide(
        Layer.succeed(CodexMcpEventBus, {
          publishStatusUpdated: (payload) =>
            Effect.sync(() => options?.onMcpStatusUpdated?.(payload)),
          streamStatusUpdates: Stream.empty,
        }),
      ),
      Layer.provide(faultyEngineLayer),
      Layer.provide(
        options?.profiledFailureStopGraceMs !== undefined
          ? Layer.succeed(ProfiledFailureStopGraceMs, options.profiledFailureStopGraceMs)
          : Layer.empty,
      ),
      Layer.provide(
        options?.profiledFailureInterruptTimeoutMs !== undefined
          ? Layer.succeed(
              ProfiledFailureInterruptTimeout,
              Duration.millis(options.profiledFailureInterruptTimeoutMs),
            )
          : Layer.empty,
      ),
      Layer.provide(ServerSettingsService.layerTest(options?.settings)),
      Layer.provide(
        options?.refreshAccount
          ? Layer.succeed(UsageService, {
              refreshAccount: options.refreshAccount,
              consumeResetCredit: () => Effect.die("unused"),
              getAccounts: () => Effect.succeed([]),
              getSummary: () => Effect.die("unused"),
              getQuotaHistory: Effect.die("unused"),
              analyzeClaudeUsage: () => Effect.die("unused"),
              getThreadTurns: () => Effect.die("unused"),
            })
          : Layer.empty,
      ),
      Layer.provideMerge(orchestrationLayer),
      Layer.provideMerge(
        ThreadCommandExecutionQueryLive.pipe(
          Layer.provideMerge(ProjectionThreadCommandExecutionRepositoryLive),
        ),
      ),
      Layer.provideMerge(
        ThreadFileChangeQueryLive.pipe(
          Layer.provideMerge(ProjectionThreadFileChangeRepositoryLive),
        ),
      ),
      Layer.provideMerge(providerSessionDirectoryLayer),
      Layer.provideMerge(threadBackgroundWorkLayer),
      Layer.provideMerge(UsageFactRepositoryLive),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(Layer.succeed(ProviderService, provider.service)),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), options?.stateDir ?? process.cwd())),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(options?.testClock ? TestClock.layer() : Layer.empty),
    );
    runtime = ManagedRuntime.make(layer);
    const engine = withFixtureWorkspaceWrites(
      await runtime.runPromise(Effect.service(OrchestrationEngineService)),
    );
    const ingestion = await runtime.runPromise(Effect.service(ProviderRuntimeIngestionService));
    const providerSessionDirectory = await runtime.runPromise(
      Effect.service(ProviderSessionDirectory),
    );
    const threadCommandExecutionQuery = await runtime.runPromise(
      Effect.service(ThreadCommandExecutionQuery),
    );
    const threadFileChangeQuery = await runtime.runPromise(Effect.service(ThreadFileChangeQuery));
    const usageFactRepository = await runtime.runPromise(Effect.service(UsageFactRepository));
    const providerTerminalEventRepository = await runtime.runPromise(
      Effect.service(ProviderTerminalEventRepository),
    );
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    scope = await Effect.runPromise(Scope.make("sequential"));
    const drain = () => Effect.runPromise(ingestion.drain);

    const createdAt = new Date().toISOString();
    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.makeUnsafe("cmd-provider-project-create"),
        projectId: asProjectId("project-1"),
        title: "Provider Project",
        workspaceRoot,
        defaultModel: "gpt-5-codex",
        createdAt,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("cmd-thread-create"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        model: "gpt-5-codex",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    if (options?.seedSession !== false)
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("cmd-session-seed"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          session: {
            threadId: ThreadId.makeUnsafe("thread-1"),
            status: "ready",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            updatedAt: createdAt,
            lastError: null,
          },
          createdAt,
        }),
      );
    provider.setSession({
      provider: "codex",
      status: "ready",
      runtimeMode: "approval-required",
      threadId: ThreadId.makeUnsafe("thread-1"),
      createdAt,
      updatedAt: createdAt,
    });
    await Effect.runPromise(
      providerSessionDirectory.upsert({
        threadId: ThreadId.makeUnsafe("thread-1"),
        provider: "codex",
        status: "running",
        runtimeMode: "approval-required",
        runtimePayload: { activeTurnId: null },
      }),
    );
    const startIngestion = async () => {
      await Effect.runPromise(ingestion.start.pipe(Scope.provide(scope!)));
      if (!options?.streamEvents) await new Promise((resolve) => setTimeout(resolve, 10));
    };
    if (options?.startIngestion !== false) {
      await startIngestion();
    }

    return {
      engine,
      providerService: provider.service,
      backgroundWork: await runtime.runPromise(Effect.service(ThreadBackgroundWork)),
      startingIdentities: provider.startingIdentities,
      emit: provider.emit,
      providerSessionDirectory,
      setProviderSession: provider.setSession,
      setSessionCapabilities: provider.setSessionCapabilities,
      clearProviderSessions: provider.clearSessions,
      setThreadSnapshot: provider.setThreadSnapshot,
      interruptedTurns: provider.interruptedTurns,
      setInterruptHangs: provider.setInterruptHangs,
      stoppedSessions: provider.stoppedSessions,
      requestResponses: provider.requestResponses,
      userInputResponses: provider.userInputResponses,
      elicitationResponses: provider.elicitationResponses,
      threadCommandExecutionQuery,
      threadFileChangeQuery,
      usageFactRepository,
      providerTerminalEventRepository,
      sql,
      startIngestion,
      drain,
      workspaceRoot,
      attachmentsDir: (await runtime.runPromise(Effect.service(ServerConfig))).attachmentsDir,
      prepareRuntimeEvent: await runtime.runPromise(makeAutomationRuntimeEventPreparer),
    };
  }

  it("persists aside usage with the source model without adding conversation messages or turns", async () => {
    const harness = await createHarness();
    const before = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
    const event: ProviderRuntimeEvent = {
      type: "thread.metadata.updated",
      eventId: asEventId("aside-usage"),
      provider: "codex",
      threadId: before.id,
      createdAt: new Date().toISOString(),
      payload: {
        metadata: {
          nativeAside: {
            question: "Why?",
            text: "Because.",
            model: "source-model",
            inputTokens: 100,
            cachedInputTokens: 80,
            outputTokens: 10,
          },
        },
      },
    };
    const { publish } = harness.providerService.asidePersistence!;
    const stale = {
      ...event,
      eventId: asEventId("deleted-aside"),
      threadId: ThreadId.makeUnsafe("deleted"),
    };
    await expect(publish(stale.eventId, () => harness.emit(stale))).rejects.toThrow("saved");
    await publish(event.eventId, () => harness.emit(event));
    const after = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
    expect(after.activities.filter((activity) => activity.kind === "native.aside")).toHaveLength(1);
    expect(after.messages).toEqual(before.messages);
    expect(after.latestTurn).toEqual(before.latestTurn);
    const rows = await Effect.runPromise(harness.sql<{
      model: string;
      input_tokens: number;
      cache_read_tokens: number;
      output_tokens: number;
      total_tokens: number;
    }>`
      SELECT model, input_tokens, cache_read_tokens, output_tokens, total_tokens
      FROM projection_turn_usage_facts WHERE source_event_id = 'aside-usage'
    `);
    expect(rows).toEqual([
      {
        model: "source-model",
        input_tokens: 100,
        cache_read_tokens: 80,
        output_tokens: 10,
        total_tokens: 110,
      },
    ]);
  });

  it("keeps an expired-login failure through the failed terminal and clears it on the next turn", async () => {
    const instance = ProviderInstanceId.makeUnsafe("claude-test");
    const harness = await createHarness();
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "claudeAgent",
        providerInstanceId: instance,
        runtimePayload: { sessionGeneration: 0, activeTurnId: "auth-turn" },
      }),
    );
    harness.emit({
      type: "runtime.error",
      eventId: asEventId("auth-error"),
      provider: "claudeAgent",
      providerInstanceId: instance,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("auth-turn"),
      createdAt: "2026-11-22T12:59:00Z",
      payload: {
        message: "Failed to authenticate: OAuth session expired and could not be refreshed",
        class: "auth_error",
      },
    });
    const failed = await waitForThread(harness.engine, (thread) => !!thread.session?.authFailure);
    expect(failed.session?.authFailure).toMatchObject({
      providerInstanceId: instance,
      turnId: "auth-turn",
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("auth-terminal"),
      provider: "claudeAgent",
      providerInstanceId: instance,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("auth-turn"),
      createdAt: "2026-11-22T12:59:00Z",
      payload: { state: "failed", errorMessage: "Claude login expired" },
    });
    const terminal = await waitForThread(
      harness.engine,
      (thread) => thread.session?.lastErrorId === "auth-terminal",
    );
    expect(terminal.session?.authFailure?.turnId).toBe("auth-turn");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("next-turn-started"),
      provider: "claudeAgent",
      providerInstanceId: instance,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("next-turn"),
      createdAt: "2026-11-22T13:05:00Z",
      payload: {},
    });
    const resumed = await waitForThread(
      harness.engine,
      (thread) => thread.session?.activeTurnId === "next-turn",
    );
    expect(resumed.session?.authFailure ?? null).toBeNull();
  });

  it("never infers the failed provider instance from the current composer selection", async () => {
    const harness = await createHarness();
    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const original = readModel.threads[0]!;
    const composerInstance = ProviderInstanceId.makeUnsafe("composer-provider");
    const thread = {
      ...original,
      modelSelection: { instanceId: composerInstance, model: "other-model" },
    };
    const usageLimit = {
      windows: [],
      resetsAt: null,
      resetSource: null,
      evidence: "typed" as const,
    };
    const event: Extract<ProviderRuntimeEvent, { type: "turn.completed" }> = {
      type: "turn.completed",
      eventId: asEventId("missing-instance"),
      provider: "codex",
      threadId: thread.id,
      turnId: asTurnId("failed-turn"),
      createdAt: new Date().toISOString(),
      payload: { state: "failed", errorMessage: "usage limit reached", usageLimit },
    };
    expect(toOrchestrationUsageLimit(usageLimit, event, thread)).toBeNull();
    expect(
      makeTurnCompletedSessionSetCommand({ event, thread }).session.providerInstanceId,
    ).toBeNull();
    const actualInstance = ProviderInstanceId.makeUnsafe("actual-provider");
    expect(
      toOrchestrationUsageLimit(
        usageLimit,
        { ...event, providerInstanceId: actualInstance },
        thread,
      )?.providerInstanceId,
    ).toBe(actualInstance);
  });

  it("retains an immediate refresh result when the failed terminal report arrives later", async () => {
    const instance = ProviderInstanceId.makeUnsafe("claude-test");

    let refreshes = 0;
    const harness = await createHarness({
      refreshAccount: () =>
        Effect.sync(() => {
          refreshes++;
          return {
            fresh: true,
            snapshot: {
              key: "claude:test",
              provider: "claudeAgent" as const,
              providerInstanceId: instance,
              displayName: "Claude",
              enabled: true,
              refreshState: "idle" as const,
              sections: [
                {
                  kind: "claude-usage" as const,
                  outcome: "available" as const,
                  lastAttemptAt: "2026-10-01T00:00:01Z",
                  errorCode: null,
                  snapshot: {
                    fetchedAt: "2026-10-01T00:00:01Z",
                    data: {
                      subscriptionLabel: "Max",
                      limitsAvailable: true,
                      extraUsage: null,
                      windows: [
                        {
                          key: "five_hour",
                          label: "5-hour",
                          utilization: 100,
                          resetsAt: "2026-10-01T03:00:00Z",
                        },
                      ],
                    },
                  },
                },
              ],
            },
          };
        }),
    });
    const usageLimit = {
      windows: [{ id: "five_hour", label: "5-hour", resetsAt: null }],
      resetsAt: null,
      resetSource: "provider",
      evidence: "typed",
    };
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "claudeAgent",
        providerInstanceId: instance,
        runtimePayload: { sessionGeneration: 0, activeTurnId: "limited-turn" },
      }),
    );
    harness.emit({
      type: "runtime.error",
      eventId: asEventId("fast-limit-error"),
      provider: "claudeAgent",
      providerInstanceId: instance,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("limited-turn"),
      createdAt: "2026-10-01T00:00:00Z",
      payload: { message: "usage limit reached", usageLimit },
    });
    const failed = await waitForThread(
      harness.engine,
      (thread) => thread.session?.usageLimit?.resetsAt === "2026-10-01T03:00:00Z",
    );
    expect(failed.session?.activeTurnId).toBe("limited-turn");
    expect(failed.session?.lastErrorId).toBe("fast-limit-error");
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("fast-limit-terminal"),
      provider: "claudeAgent",
      providerInstanceId: instance,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("limited-turn"),
      createdAt: "2026-10-01T00:00:00Z",
      payload: { state: "failed", errorMessage: "usage limit reached", usageLimit },
    });
    const terminal = await waitForThread(
      harness.engine,
      (thread) => thread.session?.lastErrorId === "fast-limit-terminal",
    );
    expect(terminal.session?.activeTurnId).toBeNull();
    expect(terminal.session?.usageLimit?.resetsAt).toBe("2026-10-01T03:00:00Z");
    expect(refreshes).toBe(1);
    harness.emit({
      type: "runtime.error",
      eventId: asEventId("post-terminal-limit-error"),
      provider: "claudeAgent",
      providerInstanceId: instance,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("limited-turn"),
      createdAt: "2026-10-01T00:00:00Z",
      payload: {
        message: "usage limit reached",
        usageLimit: { ...usageLimit, resetsAt: "2026-10-01T03:00:00Z" },
      },
    });
    const afterError = await waitForThread(
      harness.engine,
      (thread) => thread.session?.lastErrorId === "post-terminal-limit-error",
    );
    expect(afterError.session?.activeTurnId).toBeNull();
    expect(afterError.session?.usageLimit?.resetsAt).toBe("2026-10-01T03:00:00Z");
  });

  it.each([false, true])(
    "refreshes a failed limit in the background and preserves newer sessions (resolved=%s)",
    async (resolveBeforeNextTurn) => {
      const release = Effect.runSync(
        Deferred.make<Awaited<Effect.Success<ReturnType<UsageServiceShape["refreshAccount"]>>>>(),
      );
      let refreshes = 0;
      const harness = await createHarness({
        settings: { enableAssistantStreaming: true },
        refreshAccount: () =>
          Effect.sync(() => {
            refreshes++;
          }).pipe(Effect.andThen(Deferred.await(release))),
      });
      const at = "2026-10-01T00:00:00Z";
      const instance = ProviderInstanceId.makeUnsafe("claude-test");
      await Effect.runPromise(
        harness.providerSessionDirectory.upsert({
          threadId: asThreadId("thread-1"),
          provider: "claudeAgent",
          providerInstanceId: instance,
          runtimePayload: { sessionGeneration: 0, activeTurnId: "limited-turn" },
        }),
      );
      const limit = {
        windows: [{ id: "five_hour", label: "5-hour", resetsAt: null }],
        resetsAt: null,
        resetSource: "provider",
        evidence: "typed",
      };
      harness.emit({
        type: "runtime.error",
        eventId: asEventId("limit-error"),
        provider: "claudeAgent",
        providerInstanceId: instance,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("limited-turn"),
        createdAt: at,
        payload: { message: "usage limit reached", usageLimit: limit },
      });
      await waitForThread(
        harness.engine,
        (thread) => thread.session?.usageLimit?.turnId === "limited-turn",
      );
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("limit-terminal"),
        provider: "claudeAgent",
        providerInstanceId: instance,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("limited-turn"),
        createdAt: at,
        payload: { state: "failed", errorMessage: "usage limit reached", usageLimit: limit },
      });
      // The serial worker must settle the terminal report while the refresh is held open.
      await waitForThread(
        harness.engine,
        (thread) =>
          thread.session?.lastErrorId === "limit-terminal" && thread.session.activeTurnId === null,
      );
      const createSecondThread = harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("second-thread"),
        threadId: asThreadId("thread-2"),
        projectId: asProjectId("project-1"),
        title: "Second",
        model: "gpt-5-codex",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: at,
      });
      await Effect.runPromise(createSecondThread);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("second-requested"),
          threadId: asThreadId("thread-2"),
          message: {
            messageId: asMessageId("second-request"),
            role: "user",
            text: "Continue streaming",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          assistantDeliveryMode: "streaming",
          createdAt: at,
        }),
      );
      await harness.drain();
      harness.emit({
        type: "turn.started",
        eventId: asEventId("second-started"),
        provider: "codex",
        threadId: asThreadId("thread-2"),
        turnId: asTurnId("second-turn"),
        createdAt: at,
      });
      await waitForThread(
        harness.engine,
        (thread) => thread.session?.activeTurnId === "second-turn",
        2000,
        asThreadId("thread-2"),
      );
      harness.emit({
        type: "content.delta",
        eventId: asEventId("second-streamed"),
        provider: "codex",
        threadId: asThreadId("thread-2"),
        turnId: asTurnId("second-turn"),
        createdAt: at,
        itemId: asItemId("second-message"),
        payload: { streamKind: "assistant_text", delta: "Streaming continues" },
      });
      await waitForThread(
        harness.engine,
        (thread) => thread.messages.some((message) => message.text === "Streaming continues"),
        2000,
        asThreadId("thread-2"),
      );
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("second-completed"),
        provider: "codex",
        threadId: asThreadId("thread-2"),
        turnId: asTurnId("second-turn"),
        createdAt: at,
        payload: { state: "completed" },
      });
      await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "ready",
        2000,
        asThreadId("thread-2"),
      );
      if (!resolveBeforeNextTurn) {
        harness.emit({
          type: "turn.started",
          eventId: asEventId("new-started"),
          provider: "claudeAgent",
          providerInstanceId: instance,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("new-turn"),
          createdAt: at,
        });
        await waitForThread(
          harness.engine,
          (thread) => thread.session?.activeTurnId === "new-turn",
        );
      }
      await Effect.runPromise(
        Deferred.succeed(release, {
          fresh: true,
          snapshot: {
            key: "claude:test",
            provider: "claudeAgent",
            providerInstanceId: instance,
            displayName: "Claude",
            enabled: true,
            refreshState: "idle",
            sections: [
              {
                kind: "claude-usage",
                outcome: "available",
                lastAttemptAt: "2026-10-01T00:00:01Z",
                errorCode: null,
                snapshot: {
                  fetchedAt: "2026-10-01T00:00:01Z",
                  data: {
                    subscriptionLabel: "Max",
                    limitsAvailable: true,
                    extraUsage: null,
                    windows: [
                      {
                        key: "five_hour",
                        label: "5-hour",
                        utilization: 100,
                        resetsAt: "2026-10-01T03:00:00Z",
                      },
                    ],
                  },
                },
              },
            ],
          },
        }),
      );
      if (resolveBeforeNextTurn) {
        const thread = await waitForThread(
          harness.engine,
          (thread) => thread.session?.usageLimit?.resetsAt === "2026-10-01T03:00:00Z",
        );
        expect(thread.session?.lastErrorId).toBe("limit-terminal");
      } else {
        await new Promise((resolve) => setTimeout(resolve, 30));
        await harness.drain();
        const thread = await waitForThread(
          harness.engine,
          (thread) => thread.session?.activeTurnId === "new-turn",
        );
        expect(thread.session?.usageLimit).toBeNull();
        expect(thread.session?.status).toBe("running");
      }
      expect(refreshes).toBe(1);
    },
  );

  it.each(["session.started", "session.state.changed", "thread.started"] as const)(
    "keeps a pending turn starting through %s",
    async (type) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const createdAt = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("pending-turn-request"),
          threadId,
          message: {
            messageId: asMessageId("pending-user"),
            role: "user",
            text: "Work",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("pending-turn-session"),
          threadId,
          session: {
            threadId,
            status: "starting",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
      harness.emit({
        type,
        eventId: asEventId("pending-ready"),
        provider: "codex",
        threadId,
        createdAt: new Date().toISOString(),
        ...(type === "session.state.changed" ? { payload: { state: "ready" as const } } : {}),
      });
      await harness.drain();
      const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
      expect(thread.session?.status).toBe("starting");
      harness.emit({
        type: "turn.started",
        eventId: asEventId("pending-started"),
        provider: "codex",
        threadId,
        turnId: asTurnId("started-turn"),
        createdAt: new Date().toISOString(),
      });
      expect(
        (await waitForThread(harness.engine, (entry) => entry.session?.status === "running"))
          .session?.activeTurnId,
      ).toBe("started-turn");
    },
  );

  it.each([false, true])(
    "only applies named completions with no active turn (targeted: %s)",
    async (targeted) => {
      const harness = await createHarness();
      const createdAt = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("pending-handshake"),
          threadId: asThreadId("thread-1"),
          session: {
            threadId: asThreadId("thread-1"),
            status: "starting",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            updatedAt: createdAt,
            lastError: null,
          },
          createdAt,
        }),
      );
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("handshake-completion"),
        provider: "codex",
        threadId: asThreadId("thread-1"),
        createdAt,
        ...(targeted ? { turnId: asTurnId("lost-start") } : {}),
        payload: { state: "completed" },
      });
      await harness.drain();
      await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === (targeted ? "ready" : "starting"),
      );
    },
  );

  it("maps turn started/completed events into thread session updates", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId: asTurnId("turn-1"),
    });

    await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "running" && thread.session?.activeTurnId === "turn-1",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      turnId: asTurnId("turn-1"),
      payload: {
        state: "failed",
        totalCostUsd: 0.42,
        errorMessage: "turn failed",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "turn failed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("turn failed");
    expect(thread.session?.lastErrorId).toBe("evt-turn-completed");
    expect(thread.session?.lastErrorOccurredAt).toBeTruthy();
    expect(thread.session?.turnCostUsd).toBe(0.42);
    const binding = await Effect.runPromise(
      harness.providerSessionDirectory.getBinding(asThreadId("thread-1")),
    );
    expect(Option.isSome(binding)).toBe(true);
    if (Option.isSome(binding)) {
      expect(binding.value.status).toBe("running");
      expect(binding.value.runtimePayload).toMatchObject({
        activeTurnId: null,
        lastRuntimeEvent: "provider.turn.completed",
      });
    }
  });

  it("rejects retired session-field frames before they mutate current usage or identity", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1"),
      instanceId = ProviderInstanceId.makeUnsafe("codex");
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        providerInstanceId: instanceId,
        runtimePayload: { sessionGeneration: 2, activeTurnId: null },
      }),
    );
    const base = { provider: "codex" as const, threadId, createdAt: new Date().toISOString() };
    const token = {
      type: "thread.token-usage.updated" as const,
      payload: { contextTokens: 900_000, modelContextWindowTokens: 1_000_000 },
    };
    const old = {
      ...base,
      providerInstanceId: ProviderInstanceId.makeUnsafe("retired-account"),
      sessionGeneration: 1,
    };
    harness.emit({ ...old, ...token, eventId: asEventId("old-usage") });
    harness.emit({
      ...old,
      type: "thread.thinking-tokens.updated",
      eventId: asEventId("old-thinking"),
      payload: { estimatedTokens: 50_000, estimatedTokensDelta: 50_000 },
    });
    harness.emit({
      ...base,
      providerInstanceId: instanceId,
      sessionGeneration: 2,
      type: "thread.token-usage.updated",
      eventId: asEventId("current-usage"),
      payload: { contextTokens: 120 },
    });
    await harness.drain();
    const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
      (entry) => entry.id === threadId,
    )!;
    expect(thread.estimatedContextTokens).toBe(120);
    expect(thread.estimatedThinkingTokens ?? 0).toBe(0);
    expect(thread.session?.providerInstanceId).toBe(instanceId);
    expect(thread.session?.modelContextWindowTokens).not.toBe(1_000_000);
  });

  it("surfaces exhausted receipts without running startup orphan recovery on live threads", async () => {
    let repairFailureInjected = false;
    const harness = await createHarness({
      startIngestion: false,
      failDispatchOnce: (command) => {
        if (String(command.commandId).startsWith("server:terminal-receipt-repair:")) {
          repairFailureInjected = true;
          return true;
        }
        return false;
      },
    });
    const threadId = asThreadId("thread-1"),
      instanceId = ProviderInstanceId.makeUnsafe("codex"),
      turnId = asTurnId("exhausted-turn");
    const now = new Date().toISOString();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("exhausted-running"),
        threadId,
        createdAt: now,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: instanceId,
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: now,
        },
      }),
    );
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        providerInstanceId: instanceId,
        runtimePayload: { sessionGeneration: 2, activeTurnId: turnId },
      }),
    );
    const eventId = asEventId("blocked-exit");
    await Effect.runPromise(
      harness.providerTerminalEventRepository.record({
        type: "session.exited",
        eventId,
        provider: "codex",
        threadId,
        providerInstanceId: instanceId,
        sessionGeneration: 2,
        turnId,
        createdAt: now,
        payload: { reason: "process exited" },
      }),
    );
    await Effect.runPromise(
      harness.sql`UPDATE provider_terminal_events SET next_due_at = '9999-01-01' WHERE event_id = ${eventId}`,
    );
    harness.clearProviderSessions();
    await harness.startIngestion();
    await harness.drain();
    expect(
      (await Effect.runPromise(harness.engine.getReadModel())).threads[0]?.session?.status,
    ).toBe("running");
    const marker = {
      eventId: "replacement-incomplete",
      turnId: null,
      historyIdentity: "native-replacement",
    };
    harness.startingIdentities.set(threadId, { instanceId, generation: 3 });
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        providerInstanceId: instanceId,
        runtimePayload: {
          sessionGeneration: 3,
          activeTurnId: null,
          historyReconciliationRequired: marker,
        },
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("exhausted-replacement-starting"),
        threadId,
        createdAt: now,
        session: {
          threadId,
          status: "starting",
          providerName: "codex",
          providerInstanceId: instanceId,
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
      }),
    );
    for (let attempt = 0; attempt < 10; attempt++)
      await Effect.runPromise(
        harness.providerTerminalEventRepository.markFailed({ eventId, error: "permanent" }),
      );
    const settled = await waitForThread(
      harness.engine,
      (thread) =>
        thread.activities.some((activity) => activity.kind === "provider.receipt.repair-required"),
      5000,
    );
    expect(settled.session?.status).toBe("starting");
    expect(settled.session?.activeTurnId).toBeNull();
    expect(
      Option.getOrThrow(
        await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId)),
      ).runtimePayload,
    ).toMatchObject({ sessionGeneration: 3, historyReconciliationRequired: marker });
    expect(repairFailureInjected).toBe(true);
    const retained = await Effect.runPromise(
      harness.sql`SELECT applied_at, attempt FROM provider_terminal_events WHERE event_id = ${eventId}`,
    );
    expect(retained).toEqual([{ applied_at: null, attempt: 10 }]);
  });

  it("defers a locked old exit while a startup form and another thread's output progress", async () => {
    const harness = await createHarness({ settings: { enableAssistantStreaming: true } });
    const threadId = asThreadId("thread-1"),
      otherId = asThreadId("thread-2"),
      instanceId = ProviderInstanceId.makeUnsafe("codex");
    const state = await Effect.runPromise(harness.engine.getReadModel());
    const at = new Date().toISOString();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("other-thread-create"),
        threadId: otherId,
        projectId: state.threads[0]!.projectId,
        title: "Other",
        model: "gpt-5-codex",
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: at,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("other-stream-request"),
        threadId: otherId,
        message: {
          messageId: asMessageId("other-user"),
          role: "user",
          text: "stream",
          attachments: [],
        },
        assistantDeliveryMode: "streaming",
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: at,
      }),
    );
    await harness.drain();
    const marker = { eventId: "retained-incomplete", turnId: null, historyIdentity: "native" };
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        providerInstanceId: instanceId,
        runtimePayload: {
          sessionGeneration: 1,
          activeTurnId: null,
          historyReconciliationRequired: marker,
        },
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("live-starting"),
        threadId,
        createdAt: at,
        session: {
          threadId,
          status: "starting",
          providerName: "codex",
          providerInstanceId: instanceId,
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: at,
        },
      }),
    );
    harness.startingIdentities.set(threadId, { instanceId, generation: 1 });
    harness.clearProviderSessions();
    const entered = Deferred.makeUnsafe<void>(),
      release = Deferred.makeUnsafe<void>();
    const launch = Effect.runPromise(
      withProviderThreadAccess(
        threadId,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ),
    );
    const scans = vi.spyOn(harness.providerService, "listSessions");
    const bindings = vi.spyOn(harness.providerSessionDirectory, "listBindings");
    const retries = vi.spyOn(harness.providerTerminalEventRepository, "listDue");
    try {
      await Effect.runPromise(Deferred.await(entered));
      const exit = {
        type: "session.exited" as const,
        eventId: asEventId("locked-old-exit"),
        provider: "codex" as const,
        providerInstanceId: instanceId,
        sessionGeneration: 0,
        threadId,
        createdAt: at,
        payload: { reason: "old source closed" },
      };
      await Effect.runPromise(harness.providerTerminalEventRepository.record(exit));
      harness.emit(exit);
      harness.emit({
        type: "user-input.requested",
        eventId: asEventId("new-startup-form"),
        provider: "codex",
        providerInstanceId: instanceId,
        sessionGeneration: 1,
        threadId,
        createdAt: at,
        requestId: ApprovalRequestId.makeUnsafe("new-startup-request"),
        payload: {
          questions: [],
          elicitation: {
            mode: "form",
            message: "Token?",
            generation: 1,
            fields: [{ key: "token", title: "Token", required: true, type: "string" }],
          },
        },
      });
      harness.emit({
        type: "content.delta",
        eventId: asEventId("other-thread-delta"),
        provider: "codex",
        threadId: otherId,
        turnId: asTurnId("other-turn"),
        itemId: asItemId("other-message"),
        createdAt: at,
        payload: { streamKind: "assistant_text", delta: "unrelated output" },
      });
      await waitForThread(harness.engine, (thread) =>
        thread.activities.some((activity) => activity.kind === "user-input.requested"),
      );
      await waitForThread(
        harness.engine,
        (thread) => thread.messages.some((message) => message.text === "unrelated output"),
        2000,
        otherId,
      );
      await vi.waitFor(() => expect(retries.mock.calls.length).toBeGreaterThanOrEqual(2), {
        timeout: 4000,
      });
      const current = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (thread) => thread.id === threadId,
      )!;
      expect(current.session?.status).toBe("starting");
      expect(
        Option.getOrThrow(
          await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId)),
        ).runtimePayload,
      ).toMatchObject({ sessionGeneration: 1, historyReconciliationRequired: marker });
      expect(scans).not.toHaveBeenCalled();
      expect(bindings).not.toHaveBeenCalled();
      expect(
        (await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage))[0]
          ?.attempt,
      ).toBe(0);
      const record = vi
        .spyOn(harness.providerTerminalEventRepository, "record")
        .mockImplementationOnce(() =>
          Effect.fail(
            new PersistenceSqlError({
              operation: "defer receipt",
              detail: "injected temporary write failure",
            }),
          ),
        );
      try {
        harness.emit(exit);
        await harness.drain();
        expect(record).toHaveBeenCalled();
      } finally {
        record.mockRestore();
      }
      harness.emit({
        type: "content.delta",
        eventId: asEventId("other-thread-after-deferral-error"),
        provider: "codex",
        threadId: otherId,
        turnId: asTurnId("other-turn"),
        itemId: asItemId("other-message"),
        createdAt: at,
        payload: { streamKind: "assistant_text", delta: " continues" },
      });
      await harness.drain();
      await waitForThread(
        harness.engine,
        (thread) =>
          thread.messages.some((message) => message.text === "unrelated output continues"),
        2000,
        otherId,
      );
    } finally {
      scans.mockRestore();
      bindings.mockRestore();
      retries.mockRestore();
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await launch;
      harness.startingIdentities.delete(threadId);
    }
    await vi.waitFor(
      async () =>
        expect(
          await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage),
        ).toEqual([]),
      { timeout: 4000 },
    );
  });

  it.each(["streaming", "buffered"] as const)(
    "finalizes retired %s output without clearing replacement streams",
    async (mode) => {
      const harness = await createHarness({ settings: { enableAssistantStreaming: true } });
      const threadId = asThreadId("thread-1"),
        oldTurn = asTurnId("retired-turn"),
        newTurn = asTurnId("live-turn"),
        instance = ProviderInstanceId.makeUnsafe("codex");
      const at = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("retired-turn-request"),
          threadId,
          message: {
            messageId: asMessageId("retired-user"),
            role: "user",
            text: "old turn",
            attachments: [],
          },
          assistantDeliveryMode: mode,
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: at,
        }),
      );
      await harness.drain();
      await Effect.runPromise(
        harness.providerSessionDirectory.upsert({
          threadId,
          provider: "codex",
          providerInstanceId: instance,
          runtimePayload: { sessionGeneration: 1, activeTurnId: oldTurn },
        }),
      );
      const base = {
        provider: "codex" as const,
        threadId,
        providerInstanceId: instance,
        createdAt: at,
      };
      harness.emit({
        ...base,
        type: "turn.started",
        eventId: asEventId("retired-start"),
        turnId: oldTurn,
        sessionGeneration: 1,
      });
      harness.emit({
        ...base,
        type: "content.delta",
        eventId: asEventId("retired-output"),
        turnId: oldTurn,
        sessionGeneration: 1,
        itemId: asItemId("retired-message"),
        payload: { streamKind: "assistant_text", delta: "retained old output" },
      });
      await harness.drain();
      await Effect.runPromise(
        harness.providerSessionDirectory.upsert({
          threadId,
          provider: "codex",
          providerInstanceId: instance,
          runtimePayload: { sessionGeneration: 2, activeTurnId: newTurn },
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("replacement-starting"),
          threadId,
          createdAt: at,
          session: {
            threadId,
            status: "starting",
            providerName: "codex",
            providerInstanceId: instance,
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: at,
          },
        }),
      );
      harness.emit({
        ...base,
        type: "turn.started",
        eventId: asEventId("live-start"),
        turnId: newTurn,
        sessionGeneration: 2,
      });
      await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === newTurn);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.makeUnsafe("live-output"),
          threadId,
          messageId: asMessageId("live-message"),
          turnId: newTurn,
          delta: "still streaming",
          createdAt: at,
        }),
      );
      const notified = vi.spyOn(harness.backgroundWork, "terminalApplied");
      // The origin cache also handles source exits without a turn id.
      for (const type of ["session.exited", "turn.completed"] as const) {
        const event = {
          ...base,
          type,
          eventId: asEventId(`retired-${type}`),
          sessionGeneration: 1,
          ...(type === "turn.completed"
            ? { turnId: oldTurn, payload: { state: "completed" as const } }
            : { payload: { reason: "retired source closed" } }),
        } as Extract<ProviderRuntimeEvent, { type: "session.exited" | "turn.completed" }>;
        await Effect.runPromise(harness.providerTerminalEventRepository.record(event));
        harness.emit(event);
        await harness.drain();
      }
      expect(notified.mock.calls).toEqual([[threadId], [threadId]]);
      const current = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (thread) => thread.id === threadId,
      )!;
      expect(
        current.messages.find((message) => message.id === "assistant:retired-message"),
      ).toMatchObject({ text: "retained old output", streaming: false });
      expect(current.messages.find((message) => message.id === "live-message")).toMatchObject({
        text: "still streaming",
        streaming: true,
      });
      expect(current.session).toMatchObject({ status: "running", activeTurnId: newTurn });
      expect(
        Option.getOrThrow(
          await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId)),
        ).runtimePayload,
      ).toMatchObject({ sessionGeneration: 2, activeTurnId: newTurn });
      expect(
        await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage),
      ).toEqual([]);
    },
  );

  it("projects startup requests while the new generation binding write is held", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const instanceId = ProviderInstanceId.makeUnsafe("codex");
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    harness.startingIdentities.set(threadId, { instanceId, generation: 1 });
    const write = Effect.runPromise(
      Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        yield* harness.providerSessionDirectory.upsert({
          threadId,
          provider: "codex",
          providerInstanceId: instanceId,
          runtimePayload: { sessionGeneration: 1, activeTurnId: null },
        });
      }),
    );
    try {
      await Effect.runPromise(Deferred.await(entered));
      for (const generation of [0, 1])
        harness.emit({
          type: "user-input.requested",
          eventId: asEventId(`startup-form-${generation}`),
          provider: "codex",
          providerInstanceId: instanceId,
          sessionGeneration: generation,
          threadId,
          requestId: ApprovalRequestId.makeUnsafe(`startup-form-${generation}`),
          createdAt: new Date().toISOString(),
          payload: {
            questions: [],
            elicitation: {
              mode: "form",
              message: "Token?",
              generation,
              fields: [{ key: "token", title: "Token", required: true, type: "string" }],
            },
          },
        });
      const thread = await waitForThread(harness.engine, (thread) =>
        thread.activities.some((activity) => activity.kind === "user-input.requested"),
      );
      const requests = thread.activities.filter(
        (activity) => activity.kind === "user-input.requested",
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]?.payload).toMatchObject({
        requestId: "startup-form-1",
        elicitation: { generation: 1 },
      });
      expect(
        Option.getOrThrow(
          await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId)),
        ).runtimePayload,
      ).not.toMatchObject({ sessionGeneration: 1 });
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await write;
      harness.startingIdentities.delete(threadId);
    }
  });

  it.each(["streaming", "buffered"] as const)(
    "finalizes %s output when a source exits without item completion",
    async (mode) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1"),
        turnId = asTurnId("source-exit-turn");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("source-turn-request"),
          threadId,
          message: {
            messageId: asMessageId("source-user"),
            role: "user",
            text: "stream",
            attachments: [],
          },
          assistantDeliveryMode: mode,
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: new Date().toISOString(),
        }),
      );
      await harness.drain();
      harness.emit({
        type: "turn.started",
        eventId: asEventId("source-start"),
        provider: "codex",
        threadId,
        turnId,
        createdAt: new Date().toISOString(),
      });
      await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === turnId);
      harness.emit({
        type: "content.delta",
        eventId: asEventId("source-text"),
        provider: "codex",
        threadId,
        turnId,
        itemId: asItemId("source-item"),
        createdAt: new Date().toISOString(),
        payload: { streamKind: "assistant_text", delta: "received output" },
      });
      await harness.drain();
      harness.emit({
        type: "session.exited",
        eventId: asEventId("source-exit"),
        provider: "codex",
        threadId,
        createdAt: new Date().toISOString(),
        payload: { reason: "Process terminated" },
      });
      await harness.drain();
      const thread = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "stopped",
      );
      expect(thread.messages.filter((message) => message.role === "assistant")).toEqual([
        expect.objectContaining({ text: "received output", streaming: false }),
      ]);
      expect(
        await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage),
      ).toEqual([]);
    },
  );

  it("acknowledges receipts for removed threads so they cannot monopolize due pages", async () => {
    const harness = await createHarness();
    const event = {
      type: "session.exited",
      eventId: asEventId("removed-thread-exit"),
      provider: "codex",
      threadId: asThreadId("removed-thread"),
      sessionGeneration: 1,
      createdAt: new Date().toISOString(),
      payload: { reason: "source closed" },
    } as const;
    await Effect.runPromise(harness.providerTerminalEventRepository.record(event));
    harness.emit(event);
    await harness.drain();
    expect(
      await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage),
    ).toEqual([]);
  });

  it("retries a partially applied terminal receipt without restarting ingestion", async () => {
    const harness = await createHarness({
      failDispatchOnce: (command) => command.type === "thread.usage.record",
    });
    const threadId = asThreadId("thread-1"),
      turnId = asTurnId("retry-without-restart");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("retry-start"),
      provider: "codex",
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });
    await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === turnId);
    const event = {
      type: "turn.completed",
      eventId: asEventId("retry-finish"),
      provider: "codex",
      sessionGeneration: 0,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
      payload: { state: "completed", usage: { input_tokens: 10, output_tokens: 5 } },
    } as const;
    await Effect.runPromise(harness.providerTerminalEventRepository.record(event));
    harness.emit(event);
    await harness.drain();
    expect(
      (await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage))[0]
        ?.attempt,
    ).toBe(1);
    await vi.waitFor(
      async () =>
        expect(
          await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage),
        ).toEqual([]),
      { timeout: 4000 },
    );
    const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
      (thread) => thread.id === threadId,
    )!;
    expect(thread.session?.activeTurnId).toBeNull();
    expect(thread.latestTurn?.state).toBe("completed");
  });

  it("fences retried exit and completion receipts from a replacement generation", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1"),
      turnId = asTurnId("replacement-turn");
    const instance = ProviderInstanceId.makeUnsafe("codex");
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        providerInstanceId: instance,
        runtimePayload: { sessionGeneration: 2, activeTurnId: turnId },
      }),
    );
    harness.emit({
      type: "turn.started",
      sessionGeneration: 2,
      eventId: asEventId("replacement-start"),
      provider: "codex",
      providerInstanceId: instance,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });
    await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === turnId);
    for (const type of ["session.exited", "turn.completed"] as const) {
      const event = {
        type,
        eventId: asEventId(`old-${type}`),
        provider: "codex",
        providerInstanceId: instance,
        sessionGeneration: 1,
        threadId,
        turnId: asTurnId("old-turn"),
        createdAt: new Date().toISOString(),
        payload:
          type === "session.exited" ? { reason: "old source closed" } : { state: "completed" },
      } as ProviderRuntimeEvent;
      await Effect.runPromise(
        harness.providerTerminalEventRepository.record(
          event as Extract<ProviderRuntimeEvent, { type: "session.exited" | "turn.completed" }>,
        ),
      );
    }
    await vi.waitFor(
      async () =>
        expect(
          await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage),
        ).toEqual([]),
      { timeout: 4000 },
    );
    const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
      (thread) => thread.id === threadId,
    )!;
    expect(thread.session?.activeTurnId).toBe(turnId);
    expect(thread.session?.status).toBe("running");
    const binding = Option.getOrThrow(
      await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId)),
    );
    expect(binding.status).toBe("running");
    expect(binding.runtimePayload).toMatchObject({ sessionGeneration: 2, activeTurnId: turnId });
  });

  it("settles a completed turn but retains its receipt when usage persistence fails", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-usage-persistence-failure");
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-usage-persistence-started"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId,
      payload: {},
    });
    await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === turnId);

    await Effect.runPromise(harness.sql`DROP TABLE projection_turn_usage_facts`);
    const completedEvent = {
      type: "turn.completed",
      eventId: asEventId("evt-usage-persistence-completed"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      turnId,
      payload: {
        state: "completed",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    } as const;
    await Effect.runPromise(harness.providerTerminalEventRepository.record(completedEvent));
    harness.emit(completedEvent);
    await harness.drain();

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.status === "ready" && entry.session.activeTurnId === null,
    );
    expect(thread.latestTurn?.state).toBe("completed");
    expect(thread.latestTurn?.turnId).toBe(turnId);
    const receipts = await Effect.runPromise(
      harness.sql<{ readonly appliedAt: string | null; readonly attempt: number }>`
        SELECT applied_at AS "appliedAt", attempt
        FROM provider_terminal_events
        WHERE event_id = ${completedEvent.eventId}
      `,
    );
    expect(receipts).toEqual([{ appliedAt: null, attempt: 1 }]);
  });

  it("ignores retired aborts even when the replacement reuses the native turn ID", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("reused");
    const providerInstanceId = ProviderInstanceId.makeUnsafe("current");
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        providerInstanceId,
        runtimePayload: { sessionGeneration: 2, activeTurnId: turnId },
      }),
    );
    const base = {
      provider: "codex" as const,
      threadId,
      turnId,
      providerInstanceId,
      createdAt: new Date().toISOString(),
      sessionGeneration: 2,
    };
    harness.emit({ ...base, type: "turn.started", eventId: asEventId("new"), payload: {} });
    await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === turnId);
    for (const stale of [
      { sessionGeneration: 1 },
      { providerInstanceId: ProviderInstanceId.makeUnsafe("retired") },
    ]) {
      harness.emit({
        ...base,
        ...stale,
        type: "turn.aborted",
        eventId: asEventId("old-" + Object.keys(stale)[0]),
        payload: { reason: "interrupted" },
      });
      await harness.drain();
      const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
      expect(thread.session?.activeTurnId).toBe(turnId);
      expect(thread.latestTurn?.state).toBe("running");
    }
  });

  it.each(["interrupted", "cancelled", "aborted"] as const)(
    "keeps partial output unsuccessful after Stop and %s",
    async (outcome) => {
      const harness = await createHarness({ settings: { enableAssistantStreaming: true } });
      const threadId = asThreadId("thread-1"),
        turnId = asTurnId("partial");
      const base = {
        threadId,
        turnId,
        provider: "codex" as const,
        createdAt: new Date().toISOString(),
      };
      harness.emit({ ...base, type: "turn.started", eventId: asEventId("start"), payload: {} });
      await waitForThread(harness.engine, (t) => t.session?.activeTurnId === turnId);
      harness.emit({
        ...base,
        type: "content.delta",
        eventId: asEventId("partial"),
        itemId: asItemId("item"),
        payload: { streamKind: "assistant_text", delta: "Partial output" },
      });
      await harness.drain();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          threadId,
          commandId: CommandId.make("stop"),
          createdAt: new Date().toISOString(),
        }),
      );
      const terminal = {
        ...base,
        createdAt: new Date().toISOString(),
        eventId: asEventId("stop-done"),
      };
      harness.emit(
        outcome === "aborted"
          ? { ...terminal, type: "turn.aborted", payload: { reason: "Interrupted by user." } }
          : { ...terminal, type: "turn.completed", payload: { state: outcome } },
      );
      await harness.drain();
      const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
      const rows = await Effect.runPromise(
        harness.sql`SELECT state FROM projection_turns WHERE thread_id=${threadId} AND turn_id=${turnId}`,
      );
      expect
        .soft(thread.messages.some((m) => m.text === "Partial output" && !m.streaming))
        .toBe(true);
      expect.soft(thread.latestTurn?.state).toBe("interrupted");
      expect.soft(rows).toEqual([{ state: "interrupted" }]);
      expect(thread.session?.status).toBe("ready");
    },
  );

  it("never selects commentary when final answer persistence fails after settlement", async () => {
    const harness = await createHarness({ settings: { enableAssistantStreaming: true } });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("finalizing");
    const base = {
      threadId,
      turnId,
      provider: "codex" as const,
      createdAt: new Date().toISOString(),
    };
    harness.emit({ ...base, type: "turn.started", eventId: asEventId("start"), payload: {} });
    await waitForThread(harness.engine, (t) => t.session?.activeTurnId === turnId);
    for (const delta of ["Commentary", "Final answer"]) {
      const item = { ...base, itemId: asItemId(delta) };
      harness.emit({
        ...item,
        type: "content.delta",
        eventId: asEventId(delta),
        payload: { streamKind: "assistant_text", delta },
      });
      if (delta === "Commentary")
        harness.emit({
          ...item,
          type: "item.completed",
          eventId: asEventId("settled"),
          payload: { itemType: "assistant_message", status: "completed" },
        });
    }
    await harness.drain();
    const sql = harness.sql;
    const [early] = await Effect.runPromise(
      sql<{
        id: string;
      }>`SELECT message_id AS id FROM projection_thread_messages WHERE text='Commentary' AND is_streaming=0`,
    );
    expect(early).toBeDefined();
    await Effect.runPromise(sql`CREATE TRIGGER reject_final BEFORE INSERT ON projection_thread_messages
      WHEN NEW.text='Final answer' AND NEW.is_streaming=0 BEGIN SELECT RAISE(ABORT,'finalization failed'); END`);
    const event = {
      ...base,
      type: "turn.completed",
      eventId: asEventId("done"),
      payload: { state: "completed" },
    } as const;
    await Effect.runPromise(harness.providerTerminalEventRepository.record(event));
    harness.emit(event);
    await harness.drain();
    expect(
      (await Effect.runPromise(harness.engine.getReadModel())).threads[0]?.latestTurn?.state,
    ).toBe("completed");
    const read = (anchor?: MessageId) =>
      Effect.runPromise(readCompletedReply(sql, threadId, asProjectId("project-1"), anchor));
    expect((await read()).status).toBe("empty");
    expect((await read(asMessageId(early!.id))).status).toBe("incomplete");
    // Even if no streaming row is visible, the unacknowledged receipt fences the turn.
    await Effect.runPromise(sql`DELETE FROM projection_thread_messages WHERE is_streaming=1`);
    expect((await read()).status).toBe("empty");
  });

  it("retains a terminal receipt when late assistant finalization fails", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-late-finalization-failure");
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-late-finalization-started"),
      provider: "codex",
      threadId,
      createdAt: now,
      turnId,
      payload: {},
    });
    await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === turnId);

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-late-finalization-delta"),
      provider: "codex",
      threadId,
      createdAt: now,
      turnId,
      itemId: asItemId("item-late-finalization"),
      payload: {
        streamKind: "assistant_text",
        delta: "Buffered response",
      },
    });
    await harness.drain();

    // Lifecycle settlement writes projection_threads first; the buffered
    // assistant is materialized later. Failing that later projection must not
    // make the durable terminal receipt look fully applied.
    await Effect.runPromise(harness.sql`DROP TABLE projection_thread_messages`);
    const completedEvent = {
      type: "turn.completed",
      eventId: asEventId("evt-late-finalization-completed"),
      provider: "codex",
      threadId,
      createdAt: new Date().toISOString(),
      turnId,
      payload: { state: "completed" },
    } as const;
    await Effect.runPromise(harness.providerTerminalEventRepository.record(completedEvent));
    harness.emit(completedEvent);
    await harness.drain();

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.status === "ready" && entry.session.activeTurnId === null,
    );
    expect(thread.latestTurn?.state).toBe("completed");
    const receipts = await Effect.runPromise(
      harness.sql<{ readonly appliedAt: string | null; readonly attempt: number }>`
        SELECT applied_at AS "appliedAt", attempt
        FROM provider_terminal_events
        WHERE event_id = ${completedEvent.eventId}
      `,
    );
    expect(receipts).toEqual([{ appliedAt: null, attempt: 1 }]);
  });

  it.each([0, 1, 7])(
    "replays a legacy terminal receipt at session generation %i on startup",
    async (generation) => {
      const harness = await createHarness({ startIngestion: false });
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("turn-pending-terminal-replay");
      await Effect.runPromise(
        harness.providerSessionDirectory.upsert({
          threadId,
          provider: "codex",
          runtimePayload: { sessionGeneration: generation, activeTurnId: turnId },
        }),
      );
      const now = new Date().toISOString();
      const event = {
        type: "turn.completed",
        eventId: asEventId("evt-pending-terminal-replay"),
        provider: "codex",
        threadId,
        createdAt: now,
        turnId,
        payload: {
          state: "completed",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      } as const;

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("cmd-pending-terminal-running"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );
      const messageId = asMessageId("message-pending-terminal-replay");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.makeUnsafe("cmd-pending-terminal-message-delta"),
          threadId,
          messageId,
          delta: "Final response",
          turnId,
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: CommandId.makeUnsafe("cmd-pending-terminal-message-complete"),
          threadId,
          messageId,
          turnId,
          createdAt: now,
        }),
      );
      await Effect.runPromise(harness.providerTerminalEventRepository.record(event));

      await harness.startIngestion();
      await harness.drain();
      const settled = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "ready" && thread.session.activeTurnId === null,
      );
      expect(settled.latestTurn?.state).toBe("completed");
      expect(
        await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage),
      ).toEqual([]);
      const beforeRetry = {
        messages: settled.messages.length,
        activities: settled.activities.length,
        checkpoints: settled.checkpoints.length,
      };

      harness.emit(event);
      await harness.drain();
      const retried = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "ready" && thread.session.activeTurnId === null,
      );
      expect({
        messages: retried.messages.length,
        activities: retried.activities.length,
        checkpoints: retried.checkpoints.length,
      }).toEqual(beforeRetry);
      const commandCounts = await Effect.runPromise(
        harness.sql<{ readonly commandId: string; readonly count: number }>`
        SELECT command_id AS "commandId", count(*) AS count
        FROM orchestration_events
        WHERE command_id IN (
          'provider:evt-pending-terminal-replay:thread-session-set',
          'provider:evt-pending-terminal-replay:thread-usage-record'
        )
        GROUP BY command_id
        ORDER BY command_id
      `,
      );
      expect(commandCounts).toEqual([
        {
          commandId: "provider:evt-pending-terminal-replay:thread-session-set",
          count: 1,
        },
        {
          commandId: "provider:evt-pending-terminal-replay:thread-usage-record",
          count: 1,
        },
      ]);
    },
  );

  it.each([{ pause: null }, { pause: "worktree_missing" }, { pause: "manual_pause" }] as const)(
    "retains a missing worktree, and neither pauses its queue nor releases it: %o",
    async ({ pause }) => {
      const harness = await createHarness({ startIngestion: false });
      const threadId = asThreadId("thread-1");
      const missingPath = path.join(os.tmpdir(), `missing-worktree-${crypto.randomUUID()}`);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe("missing-worktree"),
          threadId,
          branch: "feature",
          worktreePath: missingPath,
        }),
      );
      const git = makeFakeGitCore({});
      const releaseHold = vi.fn(() => Effect.succeed(false));
      await Effect.runPromise(
        cleanupStaleWorktrees(harness.engine).pipe(
          Effect.provideService(NextTurnQueueStore, {
            releaseHold,
            listByThread: () =>
              Effect.succeed({
                state: { paused: pause !== null, revision: 7, pauseReasonCode: pause },
              }),
          } as never),
          Effect.provide(Layer.mergeAll(Layer.succeed(GitCore, git.service), NodeServices.layer)),
        ),
      );
      const model = await Effect.runPromise(harness.engine.getReadModel());
      expect(model.threads.find((thread) => thread.id === threadId)?.worktreePath).toBe(
        missingPath,
      );
      // Startup never asks Git whether the worktree can come back: the next
      // message restores it, so no queue is paused for it. A message that is
      // already waiting behind a pause stays there: releasing it would recreate
      // the folder and send it without anyone asking.
      expect(git.calls.branchExists).toHaveLength(0);
      expect(releaseHold).not.toHaveBeenCalled();
    },
  );

  it.each([
    { reason: "worktree_missing", released: true },
    { reason: "manual_pause", released: false },
  ] as const)(
    "releases the pause an older version left on a worktree that is on another branch: %o",
    async ({ reason, released }) => {
      const harness = await createHarness({ startIngestion: false });
      const threadId = asThreadId("thread-1");
      // Canonical as Git lists it: the native realpath also expands a Windows short name.
      const worktree = fs.realpathSync.native(
        fs.mkdtempSync(path.join(os.tmpdir(), "drifted-worktree-")),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe("drifted-worktree"),
          threadId,
          branch: "feature",
          worktreePath: worktree,
        }),
      );
      // The folder is this repository's worktree, on a branch the thread does not record.
      const git = makeFakeGitCore({
        listWorktrees: () =>
          Effect.succeed([
            { path: worktree, canonicalPath: worktree, branch: "agent-branch", isMain: false },
          ] as never),
        inspectCheckoutIdentity: () =>
          Effect.succeed({
            canonicalRoot: worktree,
            commonDir: worktree,
            branch: "agent-branch",
          } as never),
        resolveCommonDir: () => Effect.succeed(worktree),
      });
      let held = true;
      const releaseHold = vi.fn(({ onlyIfReason }: { onlyIfReason: string }) =>
        Effect.sync(() => {
          if (onlyIfReason !== reason) return false;
          held = false;
          return true;
        }),
      );
      await Effect.runPromise(
        cleanupStaleWorktrees(harness.engine).pipe(
          Effect.provideService(NextTurnQueueStore, {
            releaseHold,
          } as never),
          Effect.provide(Layer.mergeAll(Layer.succeed(GitCore, git.service), NodeServices.layer)),
        ),
      );
      expect(releaseHold).toHaveBeenCalledWith({
        threadId,
        kind: "workspace",
        onlyIfReason: "worktree_missing",
        actor: "worktree-startup",
      });
      expect(held).toBe(!released);
    },
  );

  it.each(["no-branch", "no-project", "deleted-project"] as const)(
    "clears missing worktree references only for deleted projects: %s",
    async (scenario) => {
      const harness = await createHarness({ startIngestion: false });
      const threadId = asThreadId("thread-1");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe("missing-unrecoverable"),
          threadId,
          branch: scenario === "no-branch" ? null : "feature",
          worktreePath: path.join(os.tmpdir(), crypto.randomUUID()),
        }),
      );
      const model = await Effect.runPromise(harness.engine.getReadModel());
      const git = makeFakeGitCore({});
      await Effect.runPromise(
        cleanupStaleWorktrees({
          ...harness.engine,
          getReadModel: () =>
            Effect.succeed({
              ...model,
              projects:
                scenario === "no-project"
                  ? []
                  : model.projects.map((project) => ({
                      ...project,
                      deletedAt: scenario === "deleted-project" ? new Date().toISOString() : null,
                    })),
            }),
        }).pipe(
          Effect.provide(Layer.mergeAll(Layer.succeed(GitCore, git.service), NodeServices.layer)),
        ),
      );
      const updated = await Effect.runPromise(harness.engine.getReadModel());
      expect(updated.threads.find((thread) => thread.id === threadId)?.worktreePath).toBe(
        scenario === "deleted-project"
          ? null
          : model.threads.find((thread) => thread.id === threadId)?.worktreePath,
      );
      expect(git.calls.branchExists).toHaveLength(0);
    },
  );

  it.each(["starting", "running"] as const)(
    "settles an orphaned %s session without a turn id",
    async (status) => {
      const harness = await createHarness({ startIngestion: false });
      const threadId = asThreadId("thread-1");
      const createdAt = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe(`orphan-${status}`),
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
      harness.clearProviderSessions();
      await harness.startIngestion();
      await harness.drain();
      const settled = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      expect(settled.session?.lastError).toContain("server restart");
      expect(settled.session?.activeTurnId).toBeNull();
    },
  );

  it.each([
    { enabled: true, live: false },
    { enabled: false, live: false },
    { enabled: true, live: true },
  ])("reconciles background work after an unplanned restart (%j)", async ({ enabled, live }) => {
    const harness = await createHarness({
      startIngestion: false,
      settings: { resumeActiveTurnsAfterRestart: enabled },
    });
    const threadId = asThreadId("thread-1");
    const at = new Date().toISOString();
    for (const busy of [true, false])
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe(`background-parent:${busy}`),
          threadId,
          createdAt: at,
          session: {
            threadId,
            providerName: "codex",
            status: busy ? "running" : "ready",
            runtimeMode: "approval-required",
            activeTurnId: busy ? asTurnId("background-parent") : null,
            lastError: null,
            updatedAt: at,
          },
        }),
      );
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        status: "running",
        runtimeMode: "approval-required",
        runtimePayload: { activeTurnId: null, sessionGeneration: 3 },
      }),
    );
    const binding = Option.getOrThrow(
      await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId)),
    );
    await Effect.runPromise(
      harness.sql`INSERT INTO projection_thread_background_work (thread_id, provider_work_item_id, provider_name, provider_instance_id, provider_session_identity, turn_id, classification, ownership, status, active, kind, started_at, updated_at, last_seen_at) VALUES (${threadId}, 'native-task', 'codex', ${binding.providerInstanceId ?? null}, ${backgroundWorkSessionIdentity(binding)}, 'background-parent', 'working', 'direct-subagent', 'running', 1, 'agent', ${at}, ${at}, ${at})`,
    );
    if (!live) harness.clearProviderSessions();
    await harness.startIngestion();
    await harness.drain();
    const markers = await Effect.runPromise(
      harness.sql`SELECT interrupted_background_work FROM restart_turn_markers WHERE thread_id = ${threadId}`,
    );
    expect(markers).toEqual(enabled && !live ? [{ interrupted_background_work: 1 }] : []);
    const work = await Effect.runPromise(
      harness.sql`SELECT active, status FROM projection_thread_background_work WHERE thread_id = ${threadId}`,
    );
    expect(work).toEqual([{ active: live ? 1 : 0, status: live ? "running" : "interrupted" }]);
  });

  it("settles an orphaned active turn from a stopped provider generation on startup", async () => {
    const harness = await createHarness({ startIngestion: false });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-orphaned-at-shutdown");
    const startedAt = new Date(Date.now() - 1_000).toISOString();
    const shutdownAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-orphaned-turn-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: startedAt,
        },
        createdAt: startedAt,
      }),
    );
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        status: "stopped",
        runtimeMode: "approval-required",
        runtimePayload: {
          // This mirrors the stale payload written by bundles predating the
          // shutdown-preservation fix.
          activeTurnId: null,
          lastRuntimeEvent: "provider.stopAll",
          lastRuntimeEventAt: shutdownAt,
        },
      }),
    );
    harness.clearProviderSessions();

    await harness.startIngestion();
    await harness.drain();

    const settled = await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "stopped" && thread.session.activeTurnId === null,
    );
    expect(settled.latestTurn).toMatchObject({
      turnId,
      state: "interrupted",
    });
    expect(
      await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage),
    ).toEqual([]);
    const receipts = await Effect.runPromise(
      harness.sql<{
        readonly eventId: string;
        readonly eventType: string;
        readonly turnId: string;
      }>`
        SELECT
          event_id AS "eventId",
          event_type AS "eventType",
          turn_id AS "turnId"
        FROM provider_terminal_events
        WHERE thread_id = ${threadId}
      `,
    );
    expect(receipts).toEqual([
      {
        eventId: `provider:orphaned-session-exit:${threadId}:${turnId}`,
        eventType: "session.exited",
        turnId,
      },
    ]);
    const binding = await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId));
    expect(Option.isSome(binding)).toBe(true);
    if (Option.isSome(binding)) {
      expect(binding.value.runtimePayload).toMatchObject({
        activeTurnId: null,
        lastRuntimeEvent: "provider.session.exited",
      });
    }
  });

  const projectFailedSessionWithActiveTurn = async (
    harness: Awaited<ReturnType<typeof createHarness>>,
    input: { readonly threadId: ThreadId; readonly turnId: TurnId; readonly lastError: string },
  ) => {
    const startedAt = new Date(Date.now() - 2_000).toISOString();
    const failedAt = new Date(Date.now() - 1_000).toISOString();
    const session = {
      threadId: input.threadId,
      providerName: "codex",
      runtimeMode: "approval-required",
      activeTurnId: input.turnId,
    } as const;
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe(`cmd-${input.turnId}-running`),
        threadId: input.threadId,
        session: { ...session, status: "running", lastError: null, updatedAt: startedAt },
        createdAt: startedAt,
      }),
    );
    // Mirrors a runtime.error that keeps the active turn while it waits for a
    // turn.completed that never arrives.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe(`cmd-${input.turnId}-error`),
        threadId: input.threadId,
        session: { ...session, status: "error", lastError: input.lastError, updatedAt: failedAt },
        createdAt: failedAt,
      }),
    );
  };

  it("settles a failed session's stale active turn on startup and keeps its error", async () => {
    const harness = await createHarness({ startIngestion: false });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-failed-without-terminal");
    const lastError = "Provider output is incomplete because notification admission was exhausted.";
    await projectFailedSessionWithActiveTurn(harness, { threadId, turnId, lastError });
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        status: "stopped",
        runtimeMode: "approval-required",
        runtimePayload: {
          activeTurnId: turnId,
          lastRuntimeEvent: "provider.stopSession",
          lastRuntimeEventAt: new Date().toISOString(),
        },
      }),
    );
    harness.clearProviderSessions();

    await harness.startIngestion();
    await harness.drain();

    const settled = await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "stopped" && thread.session.activeTurnId === null,
    );
    expect(settled.session?.lastError).toBe(lastError);
    expect(settled.latestTurn?.turnId).toBe(turnId);
    expect(settled.latestTurn?.state).not.toBe("running");
    const binding = await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId));
    expect(Option.isSome(binding) && binding.value.runtimePayload).toMatchObject({
      activeTurnId: null,
    });
  });

  it("leaves a failed session's active turn when persisted evidence names another turn", async () => {
    const harness = await createHarness({ startIngestion: false });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-failed-projected");
    await projectFailedSessionWithActiveTurn(harness, { threadId, turnId, lastError: "boom" });
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        status: "stopped",
        runtimeMode: "approval-required",
        runtimePayload: { activeTurnId: "turn-other-generation" },
      }),
    );
    harness.clearProviderSessions();

    await harness.startIngestion();
    await harness.drain();

    const thread = await waitForThread(
      harness.engine,
      (candidate) => candidate.session?.activeTurnId === turnId,
    );
    expect(thread.session?.status).toBe("error");
    const receipts = await Effect.runPromise(
      harness.sql<{ readonly count: number }>`
        SELECT count(*) AS count FROM provider_terminal_events WHERE thread_id = ${threadId}
      `,
    );
    expect(receipts).toEqual([{ count: 0 }]);
  });

  // The settlement ProviderService queues when stop/interrupt find no live
  // provider: generation-less, so it is gated on the projected turn.
  const emitStopSettlement = (
    harness: Awaited<ReturnType<typeof createHarness>>,
    threadId: ThreadId,
    turnId: TurnId,
  ) =>
    harness.emit({
      ...makeOrphanedSessionExitedEvent({
        threadId,
        turnId,
        provider: "codex",
        createdAt: new Date().toISOString(),
      }),
      // The harness defaults a generation; the real settlement has none.
      sessionGeneration: undefined,
    });

  it("clears a failed session's phantom turn from a stop settlement after a replacement start", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-wedged-by-admission");
    const lastError = "Provider output is incomplete.";
    await projectFailedSessionWithActiveTurn(harness, { threadId, turnId, lastError });
    // A replacement start already bumped the binding generation.
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        status: "running",
        runtimeMode: "approval-required",
        runtimePayload: { activeTurnId: null, sessionGeneration: 2 },
      }),
    );

    emitStopSettlement(harness, threadId, turnId);
    await harness.drain();

    const settled = await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "stopped" && thread.session.activeTurnId === null,
    );
    expect(settled.session?.lastError).toBe(lastError);
  });

  // Ingestion handles a thread's events in order, so once a marker emitted
  // after the settlement is projected, the settlement itself was processed.
  const waitForSettlementProcessed = async (
    harness: Awaited<ReturnType<typeof createHarness>>,
    threadId: ThreadId,
    markerId: string,
  ) => {
    harness.emit({
      type: "runtime.warning",
      eventId: asEventId(markerId),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId,
      payload: { message: "ordering marker", category: "protocol", actionable: false },
    });
    return waitForThread(harness.engine, (thread) =>
      thread.activities.some((activity: ProviderRuntimeTestActivity) => activity.id === markerId),
    );
  };

  it("does not let a stop settlement for another turn clear the projected turn", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-projected-active");
    await projectFailedSessionWithActiveTurn(harness, { threadId, turnId, lastError: "boom" });

    emitStopSettlement(harness, threadId, asTurnId("turn-named-by-interrupt"));
    const thread = await waitForSettlementProcessed(harness, threadId, "marker-other-turn");

    expect(thread.session?.activeTurnId).toBe(turnId);
    expect(thread.session?.status).toBe("error");
  });

  it("does not let a stop settlement stop a later session whose settled turn it names", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-already-settled");
    await projectFailedSessionWithActiveTurn(harness, { threadId, turnId, lastError: "boom" });
    const readyAt = new Date().toISOString();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-replacement-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: readyAt,
        },
        createdAt: readyAt,
      }),
    );

    emitStopSettlement(harness, threadId, turnId);
    const thread = await waitForSettlementProcessed(harness, threadId, "marker-settled-turn");

    expect(thread.latestTurn?.turnId).toBe(turnId);
    expect(thread.session?.status).toBe("ready");
  });

  it("clears a phantom turn from a stop settlement after a replacement on another instance", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-before-instance-switch");
    await projectFailedSessionWithActiveTurn(harness, { threadId, turnId, lastError: "boom" });
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        providerInstanceId: ProviderInstanceId.makeUnsafe("codex-replacement"),
        status: "running",
        runtimeMode: "approval-required",
        runtimePayload: { activeTurnId: null, sessionGeneration: 1 },
      }),
    );

    harness.emit({
      ...makeOrphanedSessionExitedEvent({
        threadId,
        turnId,
        provider: "codex",
        providerInstanceId: ProviderInstanceId.makeUnsafe("codex"),
        createdAt: new Date().toISOString(),
      }),
      sessionGeneration: undefined,
    });

    await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === null);
    const binding = await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId));
    // The replacement's binding is never touched.
    expect(Option.isSome(binding) && binding.value.status).toBe("running");
  });

  it("does not settle a projected turn when persisted orphan evidence points to another turn", async () => {
    const harness = await createHarness({ startIngestion: false });
    const threadId = asThreadId("thread-1");
    const projectedTurnId = asTurnId("turn-projected-running");
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-mismatched-orphan-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: projectedTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        status: "running",
        runtimeMode: "approval-required",
        runtimePayload: {
          activeTurnId: "turn-different-provider-generation",
          lastRuntimeEvent: "provider.sendTurn",
          lastRuntimeEventAt: now,
        },
      }),
    );
    harness.clearProviderSessions();

    await harness.startIngestion();
    await harness.drain();

    const thread = await waitForThread(
      harness.engine,
      (candidate) => candidate.session?.activeTurnId === projectedTurnId,
    );
    expect(thread.session?.status).toBe("running");
    expect(thread.latestTurn?.state).toBe("running");
    expect(
      await Effect.runPromise(harness.providerTerminalEventRepository.listPendingPage),
    ).toEqual([]);
    const receipts = await Effect.runPromise(
      harness.sql<{ readonly count: number }>`
        SELECT count(*) AS count
        FROM provider_terminal_events
        WHERE thread_id = ${threadId}
      `,
    );
    expect(receipts).toEqual([{ count: 0 }]);
  });

  it("keeps Pi's authoritative context occupancy separate from billable multi-message turn totals", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("pi-usage");
    const now = new Date().toISOString();
    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("pi-context"),
      provider: "pi",
      threadId,
      turnId,
      createdAt: now,
      payload: { usage: {}, contextTokens: 42, modelContextWindowTokens: 128_000 },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("pi-billing"),
      provider: "pi",
      threadId,
      turnId,
      createdAt: now,
      payload: {
        state: "completed",
        usage: { input_tokens: 100_000, output_tokens: 2000, total_tokens: 102_000 },
        totalCostUsd: 0.25,
      },
    });
    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.status === "ready" && entry.session.updatedAt === now,
    );
    expect(thread.estimatedContextTokens).toBe(42);
    expect(thread.session?.estimatedContextTokens).toBe(42);
  });

  it("extracts provider-reported context tokens from non-Claude turn.completed usage", async () => {
    const harness = await createHarness();
    const completedAt = new Date().toISOString();

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-usage"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: completedAt,
      turnId: asTurnId("turn-usage"),
      payload: {
        state: "completed",
        usage: {
          input_tokens: 500,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 20,
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.updatedAt === completedAt &&
        entry.session?.status === "ready" &&
        entry.estimatedContextTokens === 550,
    );

    expect(thread.session?.estimatedContextTokens).toBe(550);
    expect(thread.session?.tokenUsageSource).toBe("provider");
    expect(thread.estimatedContextTokens).toBe(550);
  });

  it("persists two Claude turn deltas in session state and usage reporting", async () => {
    const harness = await createHarness();
    const coverageStartedAt = await Effect.runPromise(
      harness.usageFactRepository.readCoverageStartedAt,
    );
    const start = new Date(new Date(coverageStartedAt).getTime() + 1);
    for (const [index, delta] of [0.1, 0.2].entries()) {
      const turnId = asTurnId(`claude-cost-${index}`);
      const createdAt = new Date(start.getTime() + index).toISOString();
      harness.emit({
        type: "turn.started",
        eventId: asEventId(`cost-start-${index}`),
        provider: "claudeAgent",
        threadId: asThreadId("thread-1"),
        turnId,
        createdAt,
      });
      await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === turnId);
      harness.emit({
        type: "turn.completed",
        eventId: asEventId(`cost-complete-${index}`),
        provider: "claudeAgent",
        threadId: asThreadId("thread-1"),
        turnId,
        createdAt,
        payload: { state: "completed", totalCostUsd: delta },
      });
      await harness.drain();
      await waitForThread(
        harness.engine,
        (entry) => entry.session?.status === "ready" && entry.session?.turnCostUsd === delta,
      );
    }
    const rangeStart = new Date(start);
    rangeStart.setUTCMinutes(0, 0, 0);
    const rows = await Effect.runPromise(
      harness.usageFactRepository.summarizeBuckets({
        buckets: [
          {
            key: "range",
            startAt: rangeStart.toISOString(),
            endAt: new Date(rangeStart.getTime() + 3_600_000).toISOString(),
          },
        ],
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.providerReportedCostUsd).toBeCloseTo(0.3, 6);
    expect(rows[0]?.pricedTurnCount).toBe(2);
  });

  it("persists canonical completion usage before lifecycle metrics are collapsed", async () => {
    const harness = await createHarness();
    const coverageStartedAt = await Effect.runPromise(
      harness.usageFactRepository.readCoverageStartedAt,
    );
    const completedAtDate = new Date(new Date(coverageStartedAt).getTime() + 1);
    const completedAt = completedAtDate.toISOString();
    const rangeStart = new Date(completedAtDate);
    rangeStart.setUTCMinutes(0, 0, 0);
    const rangeEnd = new Date(rangeStart.getTime() + 60 * 60 * 1000);

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-usage-fact"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: completedAt,
      turnId: asTurnId("turn-usage-fact"),
      payload: {
        state: "completed",
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_creation_input_tokens: 10,
          cache_read_input_tokens: 30,
        },
        totalCostUsd: 0.5,
      },
    });

    await harness.drain();
    const rows = await Effect.runPromise(
      harness.usageFactRepository.summarizeBuckets({
        buckets: [
          { key: "range", startAt: rangeStart.toISOString(), endAt: rangeEnd.toISOString() },
        ],
      }),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: "claudeAgent",
      model: "gpt-5-codex",
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 10,
      totalTokens: 160,
      providerReportedCostUsd: 0.5,
      pricedTurnCount: 1,
    });
  });

  it("persists delayed completion usage without applying stale lifecycle state", async () => {
    const harness = await createHarness();
    const coverageStartedAt = await Effect.runPromise(
      harness.usageFactRepository.readCoverageStartedAt,
    );
    const completedAtDate = new Date(new Date(coverageStartedAt).getTime() + 1);
    const rangeStart = new Date(completedAtDate);
    rangeStart.setUTCMinutes(0, 0, 0);
    const rangeEnd = new Date(rangeStart.getTime() + 60 * 60 * 1000);

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-newer-than-usage"),
      provider: "codex",
      createdAt: completedAtDate.toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-newer-than-usage"),
    });
    await waitForThread(
      harness.engine,
      (thread) => thread.session?.activeTurnId === "turn-newer-than-usage",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-delayed-usage"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: completedAtDate.toISOString(),
      turnId: asTurnId("turn-delayed-usage"),
      payload: {
        state: "completed",
        usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
      },
    });

    await harness.drain();
    const rows = await Effect.runPromise(
      harness.usageFactRepository.summarizeBuckets({
        buckets: [
          { key: "range", startAt: rangeStart.toISOString(), endAt: rangeEnd.toISOString() },
        ],
      }),
    );
    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "codex", totalTokens: 50, turnCount: 1 });
    expect(thread?.session?.activeTurnId).toBe("turn-newer-than-usage");
    expect(thread?.session?.status).toBe("running");
  });

  it("does not treat Claude turn.completed usage totals as context occupancy", async () => {
    const harness = await createHarness();
    const usageAt = new Date().toISOString();

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-claude"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: usageAt,
      turnId: asTurnId("turn-usage"),
      payload: {
        usage: {
          input_tokens: 500,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 20,
        },
      },
    });

    await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.updatedAt === usageAt &&
        entry.session?.estimatedContextTokens === 550 &&
        entry.session?.tokenUsageSource === "provider",
    );

    const completedAt = new Date().toISOString();
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-usage-claude"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: completedAt,
      turnId: asTurnId("turn-usage"),
      payload: {
        state: "completed",
        usage: {
          input_tokens: 1_988,
          cache_creation_input_tokens: 125_731,
          cache_read_input_tokens: 1_100_202,
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.updatedAt === completedAt && entry.session?.status === "ready",
    );

    expect(thread.session?.estimatedContextTokens).toBe(550);
    expect(thread.session?.tokenUsageSource).toBe("provider");
    expect(thread.estimatedContextTokens).toBe(550);
  });

  it("persists derived Codex turn usage for history without replacing context occupancy", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("codex-cache-turn");
    const createdAt = new Date().toISOString();
    harness.emit({
      type: "turn.started",
      eventId: asEventId("codex-cache-start"),
      provider: "codex",
      threadId,
      turnId,
      createdAt,
    });
    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("codex-cache-context"),
      provider: "codex",
      threadId,
      turnId,
      createdAt,
      payload: { usage: {}, contextTokens: 50, modelContextWindowTokens: 475_000 },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("codex-cache-complete"),
      provider: "codex",
      threadId,
      turnId,
      createdAt,
      payload: {
        state: "completed",
        usage: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 10 },
      },
    });
    await harness.drain();
    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.status === "ready",
    );
    expect(thread.estimatedContextTokens).toBe(50);
    const loaded = await Effect.runPromise(
      harness.usageFactRepository.listByThread({ threadId, limit: 100 }),
    );
    expect(loaded.turns).toHaveLength(1);
    expect(loaded.turns[0]).toMatchObject({
      turnId,
      provider: "codex",
      inputTokens: 100,
      cacheReadTokens: 80,
      cacheWriteTokens: null,
      outputTokens: 10,
    });
  });

  it("does not overwrite thread token usage when turn.completed omits usage", async () => {
    const harness = await createHarness();
    const completedAt = new Date().toISOString();

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-no-usage"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: completedAt,
      turnId: asTurnId("turn-no-usage"),
      payload: {
        state: "completed",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.updatedAt === completedAt && entry.session?.status === "ready",
    );

    expect(thread.session?.estimatedContextTokens).toBeUndefined();
    expect(thread.session?.tokenUsageSource).toBeUndefined();
    expect(thread.estimatedContextTokens).toBeNull();
  });

  it("maps thread.token-usage.updated into a session token snapshot", async () => {
    const harness = await createHarness();
    const updatedAt = new Date().toISOString();

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: updatedAt,
      payload: {
        usage: {
          total_tokens: 900,
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.updatedAt === updatedAt &&
        entry.session?.status === "ready" &&
        entry.estimatedContextTokens === 900,
    );

    expect(thread.session?.estimatedContextTokens).toBe(900);
    expect(thread.session?.tokenUsageSource).toBe("provider");
    expect(thread.estimatedContextTokens).toBe(900);
  });

  it("persists small context-token reports of a running turn with its next lifecycle event", async () => {
    const harness = await createHarness();
    const usage = (eventId: string, totalTokens: number) =>
      harness.emit({
        type: "thread.token-usage.updated",
        eventId: asEventId(eventId),
        provider: "codex",
        threadId: asThreadId("thread-1"),
        createdAt: new Date().toISOString(),
        payload: { usage: { total_tokens: totalTokens } },
      });
    const sessionSetCount = async () =>
      (
        await Effect.runPromise(
          Stream.runCollect(harness.engine.readEvents(0)).pipe(
            Effect.map((events) => Array.from(events)),
          ),
        )
      ).filter((event) => event.type === "thread.session-set").length;

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-usage-turn-started"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-usage-coalesce"),
      createdAt: new Date().toISOString(),
    });
    await waitForThread(
      harness.engine,
      (entry) => entry.session?.activeTurnId === "turn-usage-coalesce",
    );

    // The first report has nothing stored to compare with, so it is persisted.
    usage("evt-usage-first", 50_000);
    await waitForThread(harness.engine, (entry) => entry.estimatedContextTokens === 50_000);
    const afterFirst = await sessionSetCount();

    // Below the threshold (2,000 tokens here): held, not persisted.
    usage("evt-usage-small-1", 50_700);
    usage("evt-usage-small-2", 51_400);
    await harness.drain();
    expect((await waitForThread(harness.engine, () => true)).estimatedContextTokens).toBe(50_000);
    expect(await sessionSetCount()).toBe(afterFirst);

    // Past the threshold: persisted at once.
    usage("evt-usage-large", 53_000);
    await waitForThread(harness.engine, (entry) => entry.estimatedContextTokens === 53_000);
    expect(await sessionSetCount()).toBe(afterFirst + 1);

    // Held again, then carried by the event that settles the turn.
    usage("evt-usage-small-3", 53_600);
    await harness.drain();
    const completedAt = new Date().toISOString();
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-usage-turn-completed"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: completedAt,
      turnId: asTurnId("turn-usage-coalesce"),
      payload: { state: "completed" },
    });
    const settled = await waitForThread(
      harness.engine,
      (entry) => entry.session?.updatedAt === completedAt && entry.session?.status === "ready",
    );
    expect(settled.estimatedContextTokens).toBe(53_600);
    expect(settled.session?.tokenUsageSource).toBe("provider");
    expect(await sessionSetCount()).toBe(afterFirst + 2);
  });

  it("drops a held context-token report once something else moves the stored estimate", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-usage-superseded");
    const usage = (eventId: string, totalTokens: number) =>
      harness.emit({
        type: "thread.token-usage.updated",
        eventId: asEventId(eventId),
        provider: "codex",
        threadId,
        createdAt: new Date().toISOString(),
        payload: { usage: { total_tokens: totalTokens } },
      });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-superseded-turn-started"),
      provider: "codex",
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });
    await waitForThread(harness.engine, (entry) => entry.session?.activeTurnId === turnId);
    usage("evt-superseded-first", 180_000);
    await waitForThread(harness.engine, (entry) => entry.estimatedContextTokens === 180_000);
    usage("evt-superseded-held", 180_900);
    await harness.drain();

    // A compaction, for example: the stored estimate changes without a runtime report.
    const compactedAt = new Date().toISOString();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("superseding-estimate"),
        threadId,
        createdAt: compactedAt,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          estimatedContextTokens: 30_000,
          tokenUsageSource: "estimated",
          updatedAt: compactedAt,
        },
      }),
    );

    const completedAt = new Date().toISOString();
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-superseded-turn-completed"),
      provider: "codex",
      threadId,
      createdAt: completedAt,
      turnId,
      payload: { state: "completed" },
    });
    const settled = await waitForThread(
      harness.engine,
      (entry) => entry.session?.updatedAt === completedAt && entry.session?.status === "ready",
    );
    expect(settled.estimatedContextTokens).toBe(30_000);
  });

  it("throttles high-frequency thinking-token frames into coalesced session updates", async () => {
    const harness = await createHarness();

    const emitThinking = (eventId: string, estimatedTokens: number, createdAt: string) =>
      harness.emit({
        type: "thread.thinking-tokens.updated",
        eventId: asEventId(eventId),
        provider: "claudeAgent",
        threadId: asThreadId("thread-1"),
        createdAt,
        turnId: asTurnId("turn-thinking"),
        payload: { estimatedTokens, estimatedTokensDelta: 1 },
      });

    // Sub-threshold frames from a 0 baseline must not produce any dispatch.
    emitThinking("evt-think-100", 100, "2026-05-29T00:00:00.000Z");
    emitThinking("evt-think-400", 400, "2026-05-29T00:00:01.000Z");
    // First frame crossing the 500-token threshold dispatches and jumps the
    // value straight to 500 (the 100/400 frames were coalesced away).
    emitThinking("evt-think-500", 500, "2026-05-29T00:00:02.000Z");

    await waitForThread(harness.engine, (entry) => entry.estimatedThinkingTokens === 500);

    // A further sub-threshold frame (700 is < 500 + 500) must be coalesced.
    emitThinking("evt-think-700", 700, "2026-05-29T00:00:03.000Z");

    // Use an unrelated, ordered token-usage dispatch as a barrier: once it is
    // observed, the 700 frame has already been processed. The thinking estimate
    // remaining at 500 proves the 700 frame did not dispatch.
    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-think-barrier-usage"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: "2026-05-29T00:00:04.000Z",
      payload: { contextTokens: 4_242 },
    });

    const barrierThread = await waitForThread(
      harness.engine,
      (entry) => entry.estimatedContextTokens === 4_242,
    );
    expect(barrierThread.estimatedThinkingTokens).toBe(500);

    // The next frame crossing the threshold (1000 >= 500 + 500) dispatches.
    emitThinking("evt-think-1000", 1_000, "2026-05-29T00:00:05.000Z");
    const grownThread = await waitForThread(
      harness.engine,
      (entry) => entry.estimatedThinkingTokens === 1_000,
    );
    expect(grownThread.session?.estimatedThinkingTokens).toBe(1_000);
  });

  it("resets the live thinking-token estimate on turn boundaries", async () => {
    const harness = await createHarness();

    harness.emit({
      type: "thread.thinking-tokens.updated",
      eventId: asEventId("evt-think-reset-900"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: "2026-05-29T01:00:00.000Z",
      turnId: asTurnId("turn-reset"),
      payload: { estimatedTokens: 900, estimatedTokensDelta: 900 },
    });
    await waitForThread(harness.engine, (entry) => entry.estimatedThinkingTokens === 900);

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-think-reset-turn-started"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: "2026-05-29T01:00:01.000Z",
      turnId: asTurnId("turn-reset"),
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.activeTurnId === "turn-reset" && entry.estimatedThinkingTokens === 0,
    );
    expect(thread.estimatedThinkingTokens).toBe(0);
  });

  it("captures model context window tokens from session.configured metadata", async () => {
    const harness = await createHarness();
    const configuredAt = "2026-04-15T00:00:03.000Z";

    harness.emit({
      type: "session.configured",
      eventId: asEventId("evt-session-configured-window"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: configuredAt,
      payload: {
        config: {
          model: "gpt-5.4",
          limits: {
            contextWindowTokens: 999_000,
          },
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.updatedAt === configuredAt &&
        entry.session?.modelContextWindowTokens === 999_000 &&
        entry.modelContextWindowTokens === 999_000,
    );

    expect(thread.session?.modelContextWindowTokens).toBe(999_000);
    expect(thread.modelContextWindowTokens).toBe(999_000);
  });

  it("keeps the local hidden-context estimate when codex token updates undercount it", async () => {
    const harness = await createHarness();
    const estimatedAt = "2026-04-15T00:00:01.000Z";
    const updatedAt = "2026-04-15T00:00:02.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-estimated-floor"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          estimatedContextTokens: 1_500,
          tokenUsageSource: "estimated",
          updatedAt: estimatedAt,
        },
        createdAt: estimatedAt,
      }),
    );

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-floor"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: updatedAt,
      payload: {
        usage: {
          total_tokens: 8,
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.updatedAt === updatedAt &&
        entry.session?.estimatedContextTokens === 1_500 &&
        entry.estimatedContextTokens === 1_500,
    );

    expect(thread.session?.estimatedContextTokens).toBe(1_500);
    expect(thread.session?.tokenUsageSource).toBe("estimated");
    expect(thread.estimatedContextTokens).toBe(1_500);
  });

  it("uses normalized Codex token usage snapshots as authoritative context occupancy", async () => {
    const harness = await createHarness();
    const estimatedAt = "2026-04-15T00:00:05.000Z";
    const updatedAt = "2026-04-15T00:00:06.000Z";
    const completedAt = "2026-04-15T00:00:07.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-codex-estimated-usage"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          estimatedContextTokens: 94_430,
          modelContextWindowTokens: 1_050_000,
          tokenUsageSource: "estimated",
          updatedAt: estimatedAt,
        },
        createdAt: estimatedAt,
      }),
    );

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-codex-normalized"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: updatedAt,
      turnId: asTurnId("turn-codex-usage"),
      payload: {
        usage: {
          tokenUsage: {
            total: {
              totalTokens: 56_249_600,
              inputTokens: 56_103_983,
              cachedInputTokens: 53_735_936,
              outputTokens: 145_617,
              reasoningOutputTokens: 64_521,
            },
            last: {
              totalTokens: 157_823,
              inputTokens: 157_043,
              cachedInputTokens: 153_984,
              outputTokens: 780,
              reasoningOutputTokens: 516,
            },
            modelContextWindow: 258_400,
          },
        },
        contextTokens: 157_823,
        modelContextWindowTokens: 258_400,
      },
    });

    let thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.updatedAt === updatedAt &&
        entry.session?.estimatedContextTokens === 157_823 &&
        entry.session?.modelContextWindowTokens === 258_400 &&
        entry.estimatedContextTokens === 157_823 &&
        entry.modelContextWindowTokens === 258_400,
    );

    expect(thread.session?.tokenUsageSource).toBe("provider");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-preserve-codex-usage"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: completedAt,
      turnId: asTurnId("turn-codex-usage"),
      payload: {
        state: "completed",
      },
    });

    thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.updatedAt === completedAt && entry.session?.status === "ready",
    );

    expect(thread.session?.estimatedContextTokens).toBe(157_823);
    expect(thread.session?.modelContextWindowTokens).toBe(258_400);
    expect(thread.session?.tokenUsageSource).toBe("provider");
    expect(thread.estimatedContextTokens).toBe(157_823);
    expect(thread.modelContextWindowTokens).toBe(258_400);
  });

  it("allows Claude token usage snapshots to correct stale higher estimates", async () => {
    const harness = await createHarness();
    const estimatedAt = "2026-04-15T00:00:03.000Z";
    const updatedAt = "2026-04-15T00:00:04.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-claude-stale-usage"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          estimatedContextTokens: 1_227_921,
          tokenUsageSource: "provider",
          updatedAt: estimatedAt,
        },
        createdAt: estimatedAt,
      }),
    );

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-claude-correction"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: updatedAt,
      payload: {
        usage: {
          input_tokens: 500,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 20,
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.updatedAt === updatedAt &&
        entry.session?.estimatedContextTokens === 550 &&
        entry.estimatedContextTokens === 550,
    );

    expect(thread.session?.estimatedContextTokens).toBe(550);
    expect(thread.session?.tokenUsageSource).toBe("provider");
    expect(thread.estimatedContextTokens).toBe(550);
  });

  it.each(["session.started", "session.state.changed", "runtime.error"])(
    "preserves the requested approval mode when %s arrives before session binding",
    async (type) => {
      const harness = await createHarness({ seedSession: false });
      const initial = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
      expect(initial.session).toBeNull();
      expect(initial.runtimeMode).toBe("approval-required");
      harness.emit({
        type,
        eventId: asEventId(`cold-${type}`),
        provider: "codex",
        threadId: initial.id,
        createdAt: new Date().toISOString(),
        payload:
          type === "runtime.error" ? { message: "Synthetic startup failure" } : { state: "ready" },
      });
      const thread = await waitForThread(harness.engine, (entry) => entry.session !== null);
      expect(thread.session?.runtimeMode).toBe("approval-required");
    },
  );

  it("preserves requested approval mode for a terminal event without a bound session", async () => {
    const harness = await createHarness({ seedSession: false });
    const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
    const event: Extract<ProviderRuntimeEvent, { type: "turn.completed" }> = {
      type: "turn.completed",
      eventId: asEventId("cold-completed"),
      provider: "codex",
      threadId: thread.id,
      turnId: asTurnId("cold-turn"),
      createdAt: new Date().toISOString(),
      payload: { state: "completed" },
    };
    expect(makeTurnCompletedSessionSetCommand({ event, thread }).session.runtimeMode).toBe(
      "approval-required",
    );
    expect(
      makeTurnCompletedSessionSetCommand({
        event,
        thread: {
          ...thread,
          session: {
            threadId: thread.id,
            providerName: "codex",
            status: "ready",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: event.createdAt,
          },
        },
      }).session.runtimeMode,
    ).toBe("full-access");
  });

  it("applies provider session.state.changed transitions directly", async () => {
    const harness = await createHarness();
    const waitingAt = new Date().toISOString();

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-waiting"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: waitingAt,
      payload: {
        state: "waiting",
        reason: "awaiting approval",
      },
    });

    let thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.status === "running" && entry.session?.activeTurnId === null,
    );
    expect(thread.session?.status).toBe("running");
    expect(thread.session?.lastError).toBeNull();

    const failedAt = new Date().toISOString();
    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-error"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: failedAt,
      payload: {
        state: "error",
        reason: "provider crashed",
      },
    });

    thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "provider crashed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("provider crashed");
    expect(thread.session?.lastErrorId).toBe("evt-session-state-error");
    expect(thread.session?.lastErrorOccurredAt).toBe(failedAt);

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-stopped"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: {
        state: "stopped",
      },
    });

    thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "stopped" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "provider crashed",
    );
    expect(thread.session?.status).toBe("stopped");
    expect(thread.session?.lastError).toBe("provider crashed");
    expect(thread.session?.lastErrorId).toBe("evt-session-state-error");
    expect(thread.session?.lastErrorOccurredAt).toBe(failedAt);

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-ready"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: {
        state: "ready",
      },
    });

    thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === null,
    );
    expect(thread.session?.status).toBe("ready");
    expect(thread.session?.lastError).toBeNull();
    expect(thread.session?.lastErrorId).toBeNull();
    expect(thread.session?.lastErrorOccurredAt).toBeNull();
  });

  it("keeps the incomplete-history error visible while its marker fences sends", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1"),
      turnId = asTurnId("overflowed-turn");
    const marker = {
      eventId: "incomplete:lost-delta",
      turnId,
      historyIdentity: "native-thread",
    };
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        runtimePayload: { historyReconciliationRequired: marker },
      }),
    );
    const base = { provider: "codex" as const, threadId, createdAt: new Date().toISOString() };
    harness.emit({ ...base, type: "turn.started", eventId: asEventId("overflow-start"), turnId });
    const message =
      "Provider output is incomplete because notification admission was exhausted. Native history must be reconciled before continuing.";
    harness.emit({
      ...base,
      type: "runtime.error",
      eventId: asEventId(marker.eventId),
      turnId,
      payload: { class: "transport_error", historyReconciliationRequired: true, message },
    });
    harness.emit({
      ...base,
      type: "turn.completed",
      eventId: asEventId("overflow-completed"),
      turnId,
      payload: { state: "interrupted" },
    });
    let thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.status === "ready" && entry.session.activeTurnId === null,
    );
    expect(thread.session).toMatchObject({ lastError: message, lastErrorId: marker.eventId });

    harness.emit({
      ...base,
      type: "session.state.changed",
      eventId: asEventId("overflow-ready"),
      createdAt: new Date().toISOString(),
      payload: { state: "ready" },
    });
    await harness.drain();
    thread = await waitForThread(harness.engine, (entry) => entry.session?.status === "ready");
    expect(thread.session).toMatchObject({ lastError: message, lastErrorId: marker.eventId });

    // Without a marker (recovered or accepted), ready clears the error as before.
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        runtimePayload: { historyReconciliationRequired: null },
      }),
    );
    harness.emit({
      ...base,
      type: "session.state.changed",
      eventId: asEventId("recovered-ready"),
      createdAt: new Date().toISOString(),
      payload: { state: "ready" },
    });
    thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.status === "ready" && entry.session.lastError === null,
    );
    expect(thread.session?.lastErrorId).toBeNull();
  });

  it("does not settle an active turn when a provider reports generic ready", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-ready-after-resume");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-ready-after-resume-turn-started"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      turnId,
      payload: {},
    });
    await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-ready-after-resume-session-ready"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: { state: "ready" },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session.activeTurnId === turnId &&
        entry.latestTurn?.state === "running",
    );
    expect(thread.latestTurn?.turnId).toBe(turnId);
  });

  it("keeps transient thread errors non-terminal while closing explicit terminal states", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-thread-status");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-thread-status-turn-started"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      turnId,
      createdAt: new Date().toISOString(),
      payload: {},
    });
    await waitForThread(
      harness.engine,
      (entry) => entry.session?.status === "running" && entry.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-status-system-error"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: { state: "error", detail: { status: { type: "systemError" } } },
    });
    await harness.drain();

    let readModel = await Effect.runPromise(harness.engine.getReadModel());
    let thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));
    expect(thread?.session?.status).toBe("running");
    expect(thread?.session?.activeTurnId).toBe(turnId);
    expect(
      thread?.activities.find((activity) => activity.id === "evt-thread-status-system-error"),
    ).toMatchObject({
      kind: "runtime.warning",
      tone: "error",
      payload: {
        message: "Codex thread reported a system error",
        category: "provider",
        actionable: true,
      },
    });

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-status-closed"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: { state: "closed" },
    });
    await harness.drain();

    readModel = await Effect.runPromise(harness.engine.getReadModel());
    thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));
    expect(thread?.session?.status).toBe("stopped");
    expect(thread?.session?.activeTurnId).toBeNull();
  });

  it("forgets delivered app state after Codex's and Claude's own compactions", async () => {
    const harness = await createHarness();
    const delivered = () =>
      Effect.runPromise(
        harness.sql`INSERT INTO app_context_deliveries(thread_id,source_id,session_key,content_hash,label_json,delivered_at)
          VALUES('thread-1','app-1','codex:native','hash','{"page":"Plan"}','2026-11-30T10:00:00Z')`,
      );
    const count = async () =>
      (
        await Effect.runPromise(
          harness.sql<{ count: number }>`SELECT count(*) AS count FROM app_context_deliveries`,
        )
      )[0]?.count;
    await delivered();
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-codex-compaction"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      itemId: asItemId("compaction-item"),
      payload: { itemType: "context_compaction", status: "completed" },
    });
    await harness.drain();
    expect(await count()).toBe(0);
    await delivered();
    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-claude-compaction"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: { state: "compacted" },
    });
    await harness.drain();
    expect(await count()).toBe(0);
  });

  it("replaces an old window with the Sol estimate when configuration has no limit", async () => {
    const harness = await createHarness();
    harness.emit({
      type: "session.configured",
      eventId: asEventId("evt-old-window"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: { config: { model: "gpt-5.3-codex", modelContextWindowTokens: 400_000 } },
    });
    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.modelContextWindowTokens === 400_000 &&
        thread.modelContextWindowTokens === 400_000,
    );
    harness.emit({
      type: "session.configured",
      eventId: asEventId("evt-sol-window"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: { config: { model: "gpt-6.1-sol" } },
    });
    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.model === "gpt-6.1-sol" &&
        entry.modelContextWindowTokens === 1_050_000 &&
        entry.session?.modelContextWindowTokens === 1_050_000,
    );
    expect(thread.modelContextWindowTokens).toBe(1_050_000);
    expect(thread.session?.modelContextWindowTokens).toBe(1_050_000);
  });

  it("updates the thread model from provider session.configured payloads", async () => {
    const harness = await createHarness();

    harness.emit({
      type: "session.configured",
      eventId: asEventId("evt-session-configured-model"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: {
        config: {
          model: "claude-haiku-4-5",
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.model === "claude-haiku-4-5",
    );
    expect(thread.model).toBe("claude-haiku-4-5");
  });

  it("does not clear active turn when session/thread started arrives mid-turn", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-midturn-lifecycle"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-midturn-lifecycle"),
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-midturn-lifecycle",
    );

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started-midturn-lifecycle"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started-midturn-lifecycle"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
    });

    await harness.drain();
    const midReadModel = await Effect.runPromise(harness.engine.getReadModel());
    const midThread = midReadModel.threads.find(
      (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
    );
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-midturn-lifecycle");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-midturn-lifecycle"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-midturn-lifecycle"),
      status: "completed",
    });

    await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("ignores auxiliary turn completions from a different provider thread", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-primary"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-primary"),
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-primary",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-aux"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-aux"),
      status: "completed",
    });

    await harness.drain();
    const midReadModel = await Effect.runPromise(harness.engine.getReadModel());
    const midThread = midReadModel.threads.find(
      (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
    );
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-primary");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-primary"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-primary"),
      status: "completed",
    });

    await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("ignores non-active turn completion when runtime omits thread id", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-guarded"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-guarded-main"),
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-guarded-main",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-guarded-other"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-guarded-other"),
      status: "completed",
    });

    await harness.drain();
    const midReadModel = await Effect.runPromise(harness.engine.getReadModel());
    const midThread = midReadModel.threads.find(
      (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
    );
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-guarded-main");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-guarded-main"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-guarded-main"),
      status: "completed",
    });

    await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("preserves exact provider output while ordinary command admission is saturated", async () => {
    vi.stubEnv("F5_COALESCE_STREAMING_DELTAS", "false");
    const harness = await createHarness({ settings: { enableAssistantStreaming: true } });
    vi.unstubAllEnvs();
    const threadId = asThreadId("thread-1"),
      turnId = asTurnId("saturated-turn");
    const at = new Date().toISOString();
    harness.emit({
      provider: "codex",
      threadId,
      turnId,
      createdAt: at,
      type: "turn.started",
      eventId: asEventId("saturated-started"),
    });
    await harness.drain();
    const maintenance = await Effect.runPromise(harness.engine.acquireMaintenanceLock());
    let released = false;
    const bulk: Array<Promise<unknown>> = [];
    try {
      for (let index = 0; index < 1024; index++)
        bulk.push(
          Effect.runPromise(
            harness.engine
              .dispatch({
                type: "thread.meta.update",
                commandId: CommandId.makeUnsafe("saturated-ingestion-bulk"),
                threadId,
                title: "Metadata",
              })
              .pipe(Effect.exit),
          ),
        );
      await expect.poll(() => harness.engine.inspectQueue!().entries).toBe(1024);
      for (const delta of ["A", "B", "C"])
        harness.emit({
          provider: "codex",
          threadId,
          turnId,
          createdAt: at,
          type: "content.delta",
          eventId: asEventId(`saturated-${delta}`),
          itemId: asItemId("saturated-message"),
          payload: { streamKind: "assistant_text", delta },
        });
      harness.emit({
        provider: "codex",
        threadId,
        turnId,
        createdAt: at,
        type: "item.completed",
        eventId: asEventId("saturated-complete"),
        itemId: asItemId("saturated-message"),
        payload: { itemType: "assistant_message", status: "completed" },
      });
      // Wait until ingestion is blocked on admission, then free the writer.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(harness.engine.inspectQueue!().entries).toBe(1024);
      await Effect.runPromise(Scope.close(maintenance, Exit.void));
      released = true;
      await Promise.all(bulk);
      await harness.drain();
      const thread = await waitForThread(harness.engine, (thread) =>
        thread.messages.some(
          (message) => message.id === "assistant:saturated-message" && !message.streaming,
        ),
      );
      expect(
        thread.messages.find((message) => message.id === "assistant:saturated-message")?.text,
      ).toBe("ABC");
    } finally {
      if (!released) await Effect.runPromise(Scope.close(maintenance, Exit.void));
      await Promise.allSettled(bulk);
    }
  }, 20_000);

  it.each(["codex", "claudeAgent", "codex-unbatched"] as const)(
    "preserves delta/tool/delta order in streaming mode for %s",
    async (driver) => {
      const provider = driver === "codex-unbatched" ? "codex" : driver;
      if (driver === "codex-unbatched") vi.stubEnv("F5_COALESCE_STREAMING_DELTAS", "false");
      const harness = await createHarness({ settings: { enableAssistantStreaming: true } });
      vi.unstubAllEnvs();
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("ordered-turn");
      const at = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("ordered-start"),
          threadId,
          message: {
            messageId: asMessageId("ordered-user"),
            role: "user",
            text: "Start",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          assistantDeliveryMode: "streaming",
          createdAt: at,
        }),
      );
      await harness.drain();
      const base = { provider, threadId, turnId, createdAt: at };
      harness.emit({ ...base, type: "turn.started", eventId: asEventId("ordered-started") });
      for (const [id, delta] of [
        ["one", "a"],
        ["two", "b"],
      ])
        harness.emit({
          ...base,
          type: "content.delta",
          eventId: asEventId(`ordered-${id}`),
          itemId: asItemId("ordered-message"),
          payload: { streamKind: "assistant_text", delta },
        });
      harness.emit({
        ...base,
        type: "item.started",
        eventId: asEventId("ordered-tool"),
        itemId: asItemId("ordered-tool"),
        payload: { itemType: "mcp_tool_call", status: "in_progress", title: "Read" },
      });
      harness.emit({
        ...base,
        type: "content.delta",
        eventId: asEventId("ordered-three"),
        itemId: asItemId("ordered-message"),
        payload: { streamKind: "assistant_text", delta: "c" },
      });
      harness.emit({
        ...base,
        type: "item.completed",
        eventId: asEventId("ordered-complete"),
        itemId: asItemId("ordered-message"),
        payload: { itemType: "assistant_message", status: "completed", detail: "abc" },
      });
      await waitForThread(harness.engine, (thread) =>
        thread.messages.some(
          (message) => message.id === "assistant:ordered-message" && !message.streaming,
        ),
      );
      const rows = await Effect.runPromise(harness.sql<{
        type: string;
        payload: string;
        commandId: string | null;
      }>`
      SELECT event_type AS type, payload_json AS payload, command_id AS commandId
      FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
    `);
      const order = rows.flatMap((row) => {
        const payload = JSON.parse(row.payload);
        if (
          row.type === "thread.message-sent" &&
          payload.messageId === "assistant:ordered-message" &&
          payload.streaming
        )
          return [payload.text];
        if (row.type === "thread.activity-appended" && payload.activity.kind === "tool.started")
          return ["tool"];
        return [];
      });
      expect(order).toEqual(driver === "codex" ? ["ab", "tool", "c"] : ["a", "b", "tool", "c"]);
      expect(rows.filter((row) => row.commandId?.includes("assistant-delta-batch"))).toHaveLength(
        driver === "codex" ? 2 : 0,
      );
    },
  );

  it.each(["transient", "rejected"] as const)(
    "finalizes after an exhausted %s batch without persisting a broken suffix",
    async (dispatchFailure) => {
      const harness = await createHarness({
        settings: { enableAssistantStreaming: true },
        dispatchFailure,
        dispatchFailureCount: 3,
        failDispatchOnce: (command) => String(command.commandId).includes("assistant-delta-batch"),
      });
      const threadId = asThreadId("thread-1"),
        turnId = asTurnId("failed-batch-turn");
      const base = {
        provider: "codex" as const,
        threadId,
        turnId,
        createdAt: new Date().toISOString(),
      };
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("failed-start"),
          threadId,
          message: {
            messageId: asMessageId("failed-user"),
            role: "user",
            text: "Start",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          assistantDeliveryMode: "streaming",
          createdAt: base.createdAt,
        }),
      );
      await harness.drain();
      harness.emit({ ...base, type: "turn.started", eventId: asEventId("failed-started") });
      // A non-delta forces the first flush, exhausting retries before more text.
      for (const [eventId, delta] of [
        ["bad-first", "hello"],
        ["bad-second", " world"],
      ]) {
        harness.emit({
          ...base,
          type: "content.delta",
          eventId: asEventId(eventId!),
          itemId: asItemId("failed-batch-message"),
          payload: { streamKind: "assistant_text", delta: delta! },
        });
        harness.emit({
          ...base,
          type: "item.started",
          eventId: asEventId(`${eventId}-tool`),
          itemId: asItemId(`${eventId}-tool`),
          payload: { itemType: "mcp_tool_call", status: "in_progress", title: "Tool" },
        });
      }
      harness.emit({
        ...base,
        type: "item.completed",
        eventId: asEventId("failed-batch-complete"),
        itemId: asItemId("failed-batch-message"),
        payload: { itemType: "assistant_message", detail: "hello world", status: "completed" },
      });
      harness.emit({
        ...base,
        type: "turn.completed",
        eventId: asEventId("failed-batch-turn-complete"),
        payload: { state: "completed" },
      });
      await harness.drain();
      const thread = await waitForThread(harness.engine, (thread) =>
        thread.messages.some(
          (message) => message.id === "assistant:failed-batch-message" && !message.streaming,
        ),
      );
      expect(
        thread.messages.find((message) => message.id === "assistant:failed-batch-message")?.text,
      ).toBe("hello world");
      expect(thread.activities.filter((activity) => activity.kind === "tool.started")).toHaveLength(
        2,
      );
      expect(thread.session?.status).not.toBe("running");
    },
  );

  it("streams Claude paragraphs before completion and corrects the same message in place", async () => {
    const harness = await createHarness({ settings: { enableAssistantStreaming: true } });
    const base = {
      provider: "claudeAgent",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("claude-stream-turn"),
      itemId: asItemId("claude-stream-block"),
    } as const;
    const messageId = "assistant:claude-stream-block";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("claude-stream-start"),
        threadId: base.threadId,
        message: {
          messageId: asMessageId("claude-stream-user"),
          role: "user",
          text: "Start",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        assistantDeliveryMode: "streaming",
        createdAt: base.createdAt,
      }),
    );
    await harness.drain();
    harness.emit({ ...base, type: "turn.started", eventId: asEventId("claude-stream-started") });
    harness.emit({
      ...base,
      eventId: asEventId("claude-paragraph-1"),
      type: "content.delta",
      payload: { streamKind: "assistant_text", delta: "First paragraph." },
    });
    await waitForThread(harness.engine, (thread) =>
      thread.messages.some(
        (message) =>
          message.id === messageId && message.streaming && message.text === "First paragraph.",
      ),
    );
    harness.emit({
      ...base,
      eventId: asEventId("claude-paragraph-2"),
      type: "content.delta",
      payload: { streamKind: "assistant_text", delta: "\n\nDraft paragraph." },
    });
    harness.emit({
      ...base,
      eventId: asEventId("claude-block-stop"),
      type: "item.completed",
      payload: {
        itemType: "assistant_message",
        data: { text: "First paragraph.\n\nDraft paragraph." },
      },
    });
    harness.emit({
      ...base,
      eventId: asEventId("claude-block-snapshot"),
      type: "item.completed",
      payload: {
        itemType: "assistant_message",
        data: { text: "First paragraph.\n\nSecond paragraph.", authoritativeSnapshot: true },
      },
    });
    const thread = await waitForThread(harness.engine, (thread) =>
      thread.messages.some(
        (message) =>
          message.id === messageId &&
          !message.streaming &&
          message.text === "First paragraph.\n\nSecond paragraph.",
      ),
    );
    expect(thread.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  it.each(["codex", "claudeAgent"] as const)(
    "recovers an unpersisted %s suffix from exact completion text, including whitespace",
    async (provider) => {
      const harness = await createHarness({ settings: { enableAssistantStreaming: true } });
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("recovered-turn");
      const now = new Date().toISOString();
      // Simulate the durable prefix left by the previous ingestion generation.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.makeUnsafe("persisted-prefix"),
          threadId,
          turnId,
          messageId: asMessageId("assistant:recovered-message"),
          delta: "hello",
          createdAt: now,
        }),
      );
      harness.emit({
        type: "item.completed",
        eventId: asEventId("full-finalize"),
        provider,
        createdAt: now,
        threadId,
        turnId,
        itemId: asItemId("recovered-message"),
        payload: {
          itemType: "assistant_message",
          status: "completed",
          detail: "hello",
          data:
            provider === "codex"
              ? { item: { type: "agentMessage", text: "hello \n" } }
              : { text: "hello \n" },
        },
      });
      const thread = await waitForThread(harness.engine, (thread) =>
        thread.messages.some(
          (message) => message.id === "assistant:recovered-message" && !message.streaming,
        ),
      );
      expect(
        thread.messages.find((message) => message.id === "assistant:recovered-message")?.text,
      ).toBe("hello \n");
    },
  );

  it.each([
    ["hide", false, false],
    ["block", false, false],
    ["hide", true, false],
    ["block", true, true],
    ["show", false, false],
  ])(
    "replaces Codex text and persisted reasoning (%s, late %s, missing turn %s)",
    async (mode, late, missingTurn) => {
      const harness = await createHarness({ settings: { enableAssistantStreaming: true } });
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("moderated-turn");
      const now = new Date().toISOString();
      harness.emit({
        type: "turn.started",
        eventId: asEventId("moderated-start"),
        provider: "codex",
        createdAt: now,
        threadId,
        turnId,
        payload: {},
      });
      await harness.drain();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.makeUnsafe("moderated-prefix"),
          threadId,
          turnId,
          messageId: asMessageId("assistant:moderated-message"),
          delta: "provisional answer",
          reasoningDelta: "persisted reasoning",
          createdAt: now,
        }),
      );
      if (late) {
        harness.emit({
          type: "turn.completed",
          eventId: asEventId("moderated-settled"),
          provider: "codex",
          createdAt: now,
          threadId,
          turnId,
          payload: { state: "completed" },
        });
        await harness.drain();
        harness.emit({
          type: "turn.started",
          eventId: asEventId("later-start"),
          provider: "codex",
          createdAt: now,
          threadId,
          turnId: asTurnId("later-turn"),
          payload: {},
        });
        await harness.drain();
        const later = await waitForThread(
          harness.engine,
          (thread) => thread.latestTurn?.turnId === "later-turn",
        );
        expect(later.latestTurn?.turnId).toBe("later-turn");
      }
      harness.emit({
        type: "item.completed",
        eventId: asEventId("moderated-finalize"),
        provider: "codex",
        createdAt: now,
        threadId,
        ...(missingTurn ? {} : { turnId }),
        itemId: asItemId("moderated-message"),
        payload: {
          itemType: "assistant_message",
          status: "completed",
          data: {
            item: {
              type: "agentMessage",
              text: "final moderated answer",
              moderation: { moderated: true, display: { mode, version: 1 } },
            },
          },
        },
      });
      await harness.drain();
      const thread = await waitForThread(harness.engine, (thread) =>
        thread.messages.some(
          (message) => message.id === "assistant:moderated-message" && !message.streaming,
        ),
      );
      const message = thread.messages.find(
        (message) => message.id === "assistant:moderated-message",
      );
      expect(message?.text).not.toContain("provisional answer");
      expect(message?.reasoningText ?? "").toBe(mode === "show" ? "persisted reasoning" : "");
    },
  );

  it("maps canonical content delta/item completed into finalized assistant messages", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-1"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        streamKind: "assistant_text",
        delta: "hello",
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-2"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        streamKind: "assistant_text",
        delta: " world",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-1" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-1",
    );
    expect(message?.text).toBe("hello world");
    expect(message?.streaming).toBe(false);
  });

  it.each(["default", "plan"])(
    "retains prepared computer attachments across disposal in %s mode",
    async (mode) => {
      const stateDir = path.join(makeTempDir("f5-prepared-computer-images-"), "userdata");
      const harness = await createHarness({ stateDir });
      const threadId = asThreadId("thread-1");
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      await Effect.runPromise(
        harness.sql`UPDATE projection_threads SET interaction_mode = ${mode} WHERE thread_id = ${threadId}`,
      );
      automationEventSanitizer.register(threadId, {
        serverName: "__f5_computer",
        verified: true,
        kind: "f5-computer",
      });
      try {
        const queued = await Effect.runPromise(
          harness.prepareRuntimeEvent({
            type: "item.completed",
            eventId: asEventId("prepared-computer-shot"),
            provider: "codex",
            createdAt: new Date().toISOString(),
            threadId,
            itemId: RuntimeItemId.makeUnsafe("prepared-computer-shot"),
            payload: {
              itemType: "mcp_tool_call",
              status: "completed",
              data: {
                toolName: "mcp____f5_computer__computer_screenshot",
                input: { text: "PRIVATE_CAPTURE_SENTINEL" },
                result: { content: [{ type: "image", mimeType: "image/png", data: png }] },
              },
            },
          }),
        );
        automationEventSanitizer.clear(threadId);
        expect(JSON.stringify(queued)).not.toContain(png);
        expect(JSON.stringify(queued)).not.toContain("PRIVATE_CAPTURE_SENTINEL");
        harness.emit(queued);
        const thread = await waitForThread(harness.engine, (entry) =>
          entry.activities.some(
            (activity: ProviderRuntimeTestActivity) => activity.id === "prepared-computer-shot",
          ),
        );
        await harness.drain();
        const activity = thread.activities.find(
          (entry: ProviderRuntimeTestActivity) => entry.id === "prepared-computer-shot",
        )!;
        const payload = activity.payload as {
          mcpImages?: Array<{ attachmentId: string }>;
          mcpImagesOmitted?: number;
        };
        const rows = await Effect.runPromise(
          harness.sql<{
            attachmentId: string;
            finalPath: string;
            lifecycle: string;
          }>`SELECT attachment_id AS "attachmentId", final_path AS "finalPath", lifecycle FROM attachments`,
        );
        if (mode === "plan") {
          expect(rows).toHaveLength(0);
          expect(payload.mcpImages).toBeUndefined();
          expect(payload.mcpImagesOmitted).toBe(1);
        } else {
          expect(rows).toHaveLength(1);
          expect(rows[0]?.lifecycle).toBe("ready");
          expect(payload.mcpImages?.[0]?.attachmentId).toBe(rows[0]?.attachmentId);
          expect(fs.readFileSync(rows[0]!.finalPath).toString("base64")).toBe(png);
        }
      } finally {
        automationEventSanitizer.clear(threadId);
      }
    },
  );

  it("stores tool-result screenshots before compaction for Claude and Codex shapes", async () => {
    const stateDir = path.join(makeTempDir("t3-provider-images-"), "userdata");
    const harness = await createHarness({ stateDir });
    const now = new Date().toISOString();
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const claudeData = {
      toolName: "mcp__f5_preview__preview_screenshot",
      input: {},
      result: {
        type: "tool_result",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
        ],
      },
    };
    const codexData = {
      item: { result: { content: [{ type: "image", mimeType: "image/png", data: png }] } },
    };
    const codexDynamicData = {
      item: {
        type: "dynamicToolCall",
        contentItems: [{ type: "inputImage", imageUrl: "data:image/png;base64," + png }],
      },
    };
    const emitTool = (
      id: string,
      data: unknown,
      itemType: "mcp_tool_call" | "dynamic_tool_call" = "mcp_tool_call",
    ) =>
      harness.emit({
        type: "item.completed",
        eventId: asEventId(`evt-${id}`),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-images"),
        itemId: asItemId(id),
        payload: { itemType, status: "completed", title: "Screenshot", data },
      });
    emitTool("claude-shot", claudeData);
    emitTool("codex-shot", codexData);
    emitTool("codex-dynamic-shot", codexDynamicData, "dynamic_tool_call");
    // A replayed lifecycle event must not create a second attachment.
    emitTool("codex-shot", codexData);

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.activities.filter(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.completed",
        ).length >= 3,
    );
    await harness.drain();
    const tools = thread.activities.filter(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.completed",
    );
    for (const activity of tools) {
      const payload = activity.payload as { mcpImages?: unknown[]; mcpResult?: string };
      expect(payload.mcpImages).toHaveLength(1);
      expect(JSON.stringify(activity.payload)).not.toContain(png);
    }
    const rows = await Effect.runPromise(
      harness.sql<{ attachmentId: string; lifecycle: string; finalPath: string }>`
        SELECT attachment_id AS "attachmentId", lifecycle, final_path AS "finalPath"
        FROM attachments ORDER BY attachment_id
      `,
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.lifecycle).toBe("ready");
      expect(fs.existsSync(row.finalPath)).toBe(true);
    }
    const staging = path.join(stateDir, "attachments", ".staging");
    const stagedFiles = fs.existsSync(staging)
      ? fs
          .readdirSync(staging, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
      : [];
    expect(stagedFiles).toEqual([]);
  });

  it("uses assistant item completion detail when no assistant deltas were streamed", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-assistant-item-completed-no-delta"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-no-delta"),
      itemId: asItemId("item-no-delta"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "assistant-only final text",
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-no-delta" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-no-delta",
    );
    expect(message?.text).toBe("assistant-only final text");
    expect(message?.streaming).toBe(false);
  });

  it("projects completed plan items into first-class proposed plans", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-item-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-final"),
      payload: {
        planMarkdown: "## Ship plan\n\n- wire projection\n- render follow-up",
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.proposedPlans.some(
        (proposedPlan: ProviderRuntimeTestProposedPlan) =>
          proposedPlan.id === "plan:thread-1:turn:turn-plan-final",
      ),
    );
    const proposedPlan = thread.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) => entry.id === "plan:thread-1:turn:turn-plan-final",
    );
    expect(proposedPlan?.planMarkdown).toBe(
      "## Ship plan\n\n- wire projection\n- render follow-up",
    );
  });

  it("marks the source proposed plan implemented only after the target turn starts", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-implement");
    const sourceTurnId = asTurnId("turn-plan-source");
    const targetTurnId = asTurnId("turn-plan-implement");
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("cmd-thread-create-plan-source"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        model: "gpt-5-codex",
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-plan-source"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("cmd-thread-create-plan-target"),
        threadId: targetThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Target",
        model: "gpt-5-codex",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-plan-target"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    harness.setProviderSession({
      provider: "codex",
      status: "ready",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId: targetTurnId,
    });

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed"),
      provider: "codex",
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.engine,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-plan-target"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: new Date().toISOString(),
      }),
    );

    const sourceThreadBeforeStart = await waitForThread(
      harness.engine,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === sourcePlan.id && proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    expect(
      sourceThreadBeforeStart.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-plan-target-started"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: targetThreadId,
      turnId: targetTurnId,
    });

    const sourceThreadAfterStart = await waitForThread(
      harness.engine,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === sourcePlan.id &&
            proposedPlan.implementedAt !== null &&
            proposedPlan.implementationThreadId === targetThreadId,
        ),
      2_000,
      sourceThreadId,
    );
    expect(
      sourceThreadAfterStart.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementationThreadId: "thread-implement",
    });
  });

  it("does not mark the source proposed plan implemented for a rejected turn.started event", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-1");
    const sourceTurnId = asTurnId("turn-plan-source");
    const activeTurnId = asTurnId("turn-already-running");
    const staleTurnId = asTurnId("turn-stale-start");
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("cmd-thread-create-plan-source-guarded"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        model: "gpt-5-codex",
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-plan-source-guarded"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    harness.setProviderSession({
      provider: "codex",
      status: "running",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-already-running"),
      provider: "codex",
      createdAt,
      threadId: targetThreadId,
      turnId: activeTurnId,
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === activeTurnId,
      2_000,
      targetThreadId,
    );

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed-guarded"),
      provider: "codex",
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.engine,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-plan-target-guarded"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target-guarded"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: new Date().toISOString(),
      }),
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-stale-plan-implementation"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: targetThreadId,
      turnId: staleTurnId,
    });

    await harness.drain();

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const sourceThreadAfterRejectedStart = readModel.threads.find(
      (entry) => entry.id === sourceThreadId,
    );
    expect(
      sourceThreadAfterRejectedStart?.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });

    const targetThreadAfterRejectedStart = readModel.threads.find(
      (entry) => entry.id === targetThreadId,
    );
    expect(targetThreadAfterRejectedStart?.session?.status).toBe("running");
    expect(targetThreadAfterRejectedStart?.session?.activeTurnId).toBe(activeTurnId);
  });

  it("does not mark the source proposed plan implemented for an unrelated turn.started when no thread active turn is tracked", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-implement");
    const sourceTurnId = asTurnId("turn-plan-source");
    const expectedTurnId = asTurnId("turn-plan-implement");
    const replayedTurnId = asTurnId("turn-replayed");
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("cmd-thread-create-plan-source-unrelated"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        model: "gpt-5-codex",
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-plan-source-unrelated"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("cmd-thread-create-plan-target-unrelated"),
        threadId: targetThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Target",
        model: "gpt-5-codex",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-plan-target-unrelated"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed-unrelated"),
      provider: "codex",
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.engine,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-plan-target-unrelated"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target-unrelated"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: new Date().toISOString(),
      }),
    );

    harness.setProviderSession({
      provider: "codex",
      status: "running",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId: expectedTurnId,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-unrelated-plan-implementation"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: targetThreadId,
      turnId: replayedTurnId,
    });

    await harness.drain();

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const sourceThreadAfterUnrelatedStart = readModel.threads.find(
      (entry) => entry.id === sourceThreadId,
    );
    expect(
      sourceThreadAfterUnrelatedStart?.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });
  });

  it.each(["completed", "interrupted", "failed"] as const)(
    "only publishes buffered plans on successful completion (%s)",
    async (state) => {
      const harness = await createHarness();
      const now = new Date().toISOString();

      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-turn-started-plan-buffer"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-plan-buffer"),
      });

      await waitForThread(
        harness.engine,
        (thread) =>
          thread.session?.status === "running" &&
          thread.session?.activeTurnId === "turn-plan-buffer",
      );

      const deltas = Array.from({ length: 100 }, (_, index) =>
        index === 0 ? "## Buffered plan\n\n- step 0" : `\n- step ${index}`,
      );
      for (const [index, delta] of deltas.entries()) {
        harness.emit({
          type: "turn.proposed.delta",
          eventId: asEventId(`evt-plan-delta-${index}`),
          provider: "codex",
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-plan-buffer"),
          payload: { delta },
        });
      }
      // A projected marker proves the ordered ingestion worker consumed all deltas.
      harness.emit({
        type: "turn.plan.updated",
        eventId: asEventId("evt-plan-buffer-drained"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-plan-buffer"),
        payload: { plan: [{ step: "All proposal deltas consumed", status: "in_progress" }] },
      });
      await waitForThread(harness.engine, (thread) =>
        thread.activities.some((activity) => activity.id === "evt-plan-buffer-drained"),
      );
      await harness.drain();
      const planWrites = () =>
        Effect.runPromise(harness.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events
        WHERE stream_id = 'thread-1' AND event_type = 'thread.proposed-plan-upserted'
      `);
      expect(await planWrites()).toEqual([{ count: 0 }]);
      const beforeCompletion = await Effect.runPromise(harness.engine.getReadModel());
      expect(
        beforeCompletion.threads.find((thread) => thread.id === "thread-1")?.proposedPlans,
      ).toEqual([]);
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("evt-turn-completed-plan-buffer"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-plan-buffer"),
        payload: {
          state,
        },
      });

      await harness.drain();
      expect(await planWrites()).toEqual([{ count: state === "completed" ? 1 : 0 }]);
      if (state !== "completed") {
        const snapshot = await Effect.runPromise(harness.engine.getReadModel());
        expect(snapshot.threads.find((thread) => thread.id === "thread-1")?.proposedPlans).toEqual(
          [],
        );
        return;
      }
      const thread = await waitForThread(harness.engine, (entry) =>
        entry.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-1:turn:turn-plan-buffer",
        ),
      );
      const proposedPlan = thread.proposedPlans.find(
        (entry: ProviderRuntimeTestProposedPlan) =>
          entry.id === "plan:thread-1:turn:turn-plan-buffer",
      );
      expect(proposedPlan?.planMarkdown).toBe(deltas.join(""));
    },
  );

  it("buffers assistant deltas by default until completion", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
    });
    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-buffered",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
      itemId: asItemId("item-buffered"),
      payload: {
        streamKind: "assistant_text",
        delta: "buffer me",
      },
    });

    await harness.drain();
    const midReadModel = await Effect.runPromise(harness.engine.getReadModel());
    const midThread = midReadModel.threads.find(
      (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
    );
    expect(
      midThread?.messages.some(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-buffered",
      ),
    ).toBe(false);

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffered"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
      itemId: asItemId("item-buffered"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffered",
    );
    expect(message?.text).toBe("buffer me");
    expect(message?.streaming).toBe(false);
  });

  it.each([false, true])(
    "streams per-thread deltas and respects project overrides (override=%s)",
    async (projectOverride) => {
      const harness = await createHarness(
        projectOverride
          ? {
              settings: {
                projectSettingsOverrides: {
                  [asProjectId("project-1")]: { enableAssistantStreaming: true },
                },
              },
            }
          : undefined,
      );
      const now = new Date().toISOString();

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("cmd-turn-start-streaming-mode"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          message: {
            messageId: asMessageId("message-streaming-mode"),
            role: "user",
            text: "stream please",
            attachments: [],
          },
          assistantDeliveryMode: projectOverride ? "buffered" : "streaming",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
      await harness.drain();
      // Another project's buffered turn must not change thread-1's delivery mode.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "project.create",
          commandId: CommandId.makeUnsafe("other-project"),
          projectId: asProjectId("project-2"),
          title: "Other",
          workspaceRoot: "/other-project",
          defaultModel: "gpt-5",
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.makeUnsafe("other-thread"),
          projectId: asProjectId("project-2"),
          threadId: asThreadId("thread-2"),
          title: "Other",
          model: "gpt-5",
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("other-start"),
          threadId: asThreadId("thread-2"),
          message: {
            messageId: asMessageId("other-message"),
            role: "user",
            text: "Buffer this",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          assistantDeliveryMode: "buffered",
          createdAt: now,
        }),
      );
      await harness.drain();

      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-turn-started-streaming-mode"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-streaming-mode"),
      });
      await waitForThread(
        harness.engine,
        (thread) =>
          thread.session?.status === "running" &&
          thread.session?.activeTurnId === "turn-streaming-mode",
      );

      harness.emit({
        type: "content.delta",
        eventId: asEventId("evt-message-delta-streaming-mode"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-streaming-mode"),
        itemId: asItemId("item-streaming-mode"),
        payload: {
          streamKind: "assistant_text",
          delta: "hello live",
        },
      });

      const liveThread = await waitForThread(harness.engine, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-streaming-mode" &&
            message.streaming &&
            message.text === "hello live",
        ),
      );
      const liveMessage = liveThread.messages.find(
        (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-streaming-mode",
      );
      expect(liveMessage?.streaming).toBe(true);

      harness.emit({
        type: "item.completed",
        eventId: asEventId("evt-message-completed-streaming-mode"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-streaming-mode"),
        itemId: asItemId("item-streaming-mode"),
        payload: {
          itemType: "assistant_message",
          status: "completed",
          detail: "hello live",
        },
      });

      const finalThread = await waitForThread(harness.engine, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-streaming-mode" && !message.streaming,
        ),
      );
      const finalMessage = finalThread.messages.find(
        (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-streaming-mode",
      );
      expect(finalMessage?.text).toBe("hello live");
      expect(finalMessage?.streaming).toBe(false);
    },
  );

  it("spills oversized buffered deltas and still finalizes full assistant text", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const oversizedText = "x".repeat(40_000);

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffer-spill"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
    });
    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffer-spill",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffer-spill"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
      itemId: asItemId("item-buffer-spill"),
      payload: {
        streamKind: "assistant_text",
        delta: oversizedText,
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffer-spill"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
      itemId: asItemId("item-buffer-spill"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffer-spill" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffer-spill",
    );
    expect(message?.text.length).toBe(oversizedText.length);
    expect(message?.text).toBe(oversizedText);
    expect(message?.streaming).toBe(false);
  });

  it("does not duplicate assistant completion when item.completed is followed by turn.completed", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-for-complete-dedup"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-complete-dedup",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-for-complete-dedup"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      itemId: asItemId("item-complete-dedup"),
      payload: {
        streamKind: "assistant_text",
        delta: "done",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-for-complete-dedup"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      itemId: asItemId("item-complete-dedup"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-for-complete-dedup"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      payload: {
        state: "completed",
      },
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.session?.activeTurnId === null &&
        thread.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-complete-dedup" && !message.streaming,
        ),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const completionEvents = events.filter((event) => {
      if (event.type !== "thread.message-sent") {
        return false;
      }
      return (
        event.payload.messageId === "assistant:item-complete-dedup" &&
        event.payload.streaming === false
      );
    });
    expect(completionEvents).toHaveLength(1);
  });

  it("backfills a missing Codex assistant message from the provider thread snapshot on turn completion", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "codex",
        runtimeMode: "approval-required",
        resumeCursor: {
          threadId: "provider-thread-snapshot-backfill",
        },
      }),
    );

    harness.setThreadSnapshot({
      threadId: asThreadId("thread-1"),
      turns: [
        {
          id: asTurnId("turn-snapshot-backfill"),
          items: [
            {
              type: "agentMessage",
              id: "item-snapshot-backfill",
              content: [{ type: "text", text: "snapshot pong" }],
            },
          ],
        },
      ],
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-snapshot-backfill"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-snapshot-backfill"),
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-snapshot-backfill",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-snapshot-backfill"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-snapshot-backfill"),
      payload: {
        state: "completed",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.session?.activeTurnId === null &&
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-snapshot-backfill" &&
            !message.streaming &&
            message.text === "snapshot pong",
        ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-snapshot-backfill",
    );
    expect(message?.text).toBe("snapshot pong");
    expect(message?.streaming).toBe(false);
  });

  it("reconciles a missing Codex assistant message from the provider thread snapshot on thread restart", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "codex",
        runtimeMode: "approval-required",
        status: "stopped",
        resumeCursor: {
          threadId: "provider-thread-restart",
        },
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-restart-reconcile"),
        threadId: asThreadId("thread-1"),
        message: {
          messageId: asMessageId("msg-restart-reconcile"),
          role: "user",
          text: "resume the thread",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.drain();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-restart-reconcile"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-restart-reconcile"),
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-restart-reconcile",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-restart-reconcile"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-restart-reconcile"),
      payload: {
        state: "completed",
      },
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.session?.activeTurnId === null &&
        thread.latestTurn?.turnId === "turn-restart-reconcile" &&
        !thread.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-restart-reconcile",
        ),
    );

    harness.setThreadSnapshot({
      threadId: asThreadId("thread-1"),
      turns: [
        ...Array.from({ length: 50 }, (_, index) => ({
          id: asTurnId(`older-turn-${index}`),
          items: [],
        })),
        {
          id: asTurnId("turn-restart-reconcile"),
          items: [
            {
              type: "agentMessage",
              id: "item-restart-reconcile",
              content: [{ type: "text", text: "restart snapshot pong" }],
            },
          ],
        },
      ],
    });

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started-restart-reconcile"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        providerThreadId: "provider-thread-restart",
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-restart-reconcile" &&
          !message.streaming &&
          message.text === "restart snapshot pong",
      ),
    );

    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-restart-reconcile",
    );
    expect(message?.text).toBe("restart snapshot pong");
    expect(message?.streaming).toBe(false);

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-after-restart-reconcile"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-restart-reconcile"),
      itemId: asItemId("item-restart-reconcile"),
      payload: {
        streamKind: "assistant_text",
        delta: " ignored suffix",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-after-restart-reconcile"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-restart-reconcile"),
      itemId: asItemId("item-restart-reconcile"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "restart snapshot pong ignored suffix",
      },
    });

    await harness.drain();

    const postLateEventThread = await Effect.runPromise(harness.engine.getReadModel()).then(
      (readModel) => readModel.threads.find((entry) => entry.id === asThreadId("thread-1")),
    );
    const assistantMessages =
      postLateEventThread?.messages.filter(
        (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-restart-reconcile",
      ) ?? [];
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]?.text).toBe("restart snapshot pong");
    expect(assistantMessages[0]?.streaming).toBe(false);
  });

  it("ignores stale late assistant deltas after an assistant message is completed", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-snapshot-suffix"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("message-snapshot-suffix"),
          role: "user",
          text: "finish the answer",
          attachments: [],
        },
        assistantDeliveryMode: "streaming",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.drain();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-late-delta"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-late-delta"),
    });

    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-late-delta",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-late-delta"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-late-delta"),
      itemId: asItemId("item-late-delta"),
      payload: {
        streamKind: "assistant_text",
        delta: "hello",
      },
    });

    await waitForThread(harness.engine, (thread) =>
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-late-delta" &&
          message.streaming &&
          message.text === "hello",
      ),
    );

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-late-delta"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-late-delta"),
      itemId: asItemId("item-late-delta"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "hello",
      },
    });

    await waitForThread(harness.engine, (thread) =>
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-late-delta" &&
          !message.streaming &&
          message.text === "hello",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-late-delta-stale"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-late-delta"),
      itemId: asItemId("item-late-delta"),
      payload: {
        streamKind: "assistant_text",
        delta: " stale",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));
    const message = thread?.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-late-delta",
    );
    expect(message?.text).toBe("hello");
    expect(message?.streaming).toBe(false);
  });

  it.each([true, false])(
    "scopes background storage failure fences to active implementations (owned=%s)",
    async (owned) => {
      const harness = await createHarness();
      const engine = await runtime!.runPromise(Effect.service(OrchestrationEngineService));
      const getReadModel = engine.getReadModel;
      if (owned)
        vi.spyOn(engine, "getReadModel").mockImplementation(() =>
          getReadModel().pipe(
            Effect.map((model) => ({
              ...model,
              planningWorkflows: [
                {
                  implementation: { threadId: asThreadId("thread-1"), status: "implementing" },
                } as OrchestrationReadModel["planningWorkflows"][number],
              ],
            })),
          ),
        );
      const fenced: string[] = [];
      Object.assign(harness.providerService, {
        requireHistoryReconciliation: (event: ProviderRuntimeEvent) =>
          Effect.sync(() => {
            fenced.push(event.eventId);
          }),
      });
      const record = vi
        .spyOn(harness.backgroundWork, "recordProviderEvent")
        .mockReturnValueOnce(Effect.die("unavailable"));
      const turnId = asTurnId("background-history");
      const base = {
        provider: "codex" as const,
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId,
      };
      harness.emit({
        ...base,
        type: "turn.started",
        eventId: asEventId("start-ordinary"),
        payload: {},
      });
      harness.emit({
        ...base,
        type: "task.started",
        eventId: asEventId("start-task"),
        payload: { taskId: "shell", taskType: "shell" },
      });
      await waitForThread(
        harness.engine,
        (thread) =>
          thread.session?.activeTurnId === turnId &&
          thread.activities.some((a) => a.id === "start-task"),
      );
      expect(record.mock.calls[0]?.[0].type).toBe(owned ? "turn.started" : "task.started");
      expect(fenced).toEqual(owned ? ["start-ordinary"] : []);
    },
  );

  it("finalizing an already completed message never fences history", async () => {
    const harness = await createHarness();
    const reconciliations: Array<ProviderRuntimeEvent> = [];
    Object.assign(harness.providerService, {
      requireHistoryReconciliation: (event: ProviderRuntimeEvent) =>
        Effect.sync(() => {
          reconciliations.push(event);
        }),
    });
    const now = new Date().toISOString();
    const itemId = asItemId("assistant:session-1:segment:0");
    const messageId = "assistant:assistant:session-1:segment:0";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-reused-item-turn-1"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reused-item-1"),
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-reused-item-delta-1"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reused-item-1"),
      itemId,
      payload: { streamKind: "assistant_text", delta: "first answer" },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-reused-item-completed-1"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reused-item-1"),
      itemId,
      payload: { itemType: "assistant_message", status: "completed" },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-reused-item-turn-1-completed"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reused-item-1"),
      payload: { state: "completed" },
    });
    await waitForThread(harness.engine, (thread) =>
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === messageId && !message.streaming && message.text === "first answer",
      ),
    );
    const before = (await Effect.runPromise(harness.engine.getReadModel())).threads
      .find((entry) => entry.id === asThreadId("thread-1"))
      ?.messages.find((entry: ProviderRuntimeTestMessage) => entry.id === messageId);
    expect(before?.turnId).toBe("turn-reused-item-1");
    const later = new Date(Date.parse(now) + 60_000).toISOString();

    // A resumed runtime that reuses the item id: its reasoning and text arrive for a message
    // that is already closed, and so does its completion.
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-reused-item-turn-2"),
      provider: "antigravity",
      createdAt: later,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reused-item-2"),
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-reused-item-reasoning-2"),
      provider: "antigravity",
      createdAt: later,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reused-item-2"),
      itemId,
      payload: { streamKind: "reasoning_text", delta: "thinking" },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-reused-item-delta-2"),
      provider: "antigravity",
      createdAt: later,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reused-item-2"),
      itemId,
      payload: { streamKind: "assistant_text", delta: "second answer" },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-reused-item-completed-2"),
      provider: "antigravity",
      createdAt: later,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reused-item-2"),
      itemId,
      payload: { itemType: "assistant_message", status: "completed" },
    });
    await harness.drain();

    expect(reconciliations).toEqual([]);
    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const message = readModel.threads
      .find((entry) => entry.id === asThreadId("thread-1"))
      ?.messages.find((entry: ProviderRuntimeTestMessage) => entry.id === messageId);
    expect(message?.text).toBe("first answer");
    expect(message?.streaming).toBe(false);
    // Not moved into the later turn, nor restamped.
    expect(message?.turnId).toBe("turn-reused-item-1");
    expect(message?.updatedAt).toBe(before?.updatedAt);
  });

  it("keeps computer approvals answerable through sanitized runtime ingestion", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const itemId = asItemId("computer-approval-call");
    automationEventSanitizer.register(threadId, {
      serverName: "__f5_computer",
      verified: true,
      kind: "f5-computer",
    });
    automationEventSanitizer.sanitize(threadId, {
      itemId,
      payload: { toolName: "mcp____f5_computer__computer_type" },
    });
    try {
      harness.emit({
        type: "request.opened",
        eventId: asEventId("computer-approval-open"),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId,
        itemId,
        requestId: ApprovalRequestId.makeUnsafe("computer-approval"),
        payload: {
          requestType: "mcp_elicitation_approval",
          detail: "PRIVATE_APPROVAL_SENTINEL",
          approvalOptions: [
            { decision: "accept", label: "PRIVATE_APPROVAL_SENTINEL" },
            { decision: "decline", label: "PRIVATE_APPROVAL_SENTINEL" },
          ],
        },
      });
      const opened = await waitForThread(harness.engine, (thread) =>
        thread.activities.some((activity) => activity.id === "computer-approval-open"),
      );
      const approval = opened.activities.find(
        (activity) => activity.id === "computer-approval-open",
      );
      expect(approval?.payload).toMatchObject({
        requestId: "computer-approval",
        requestKind: "mcp-elicitation",
        requestType: "mcp_elicitation_approval",
        approvalOptions: [
          { decision: "accept", label: "Approve once" },
          { decision: "decline", label: "Decline" },
        ],
      });
      expect(JSON.stringify(approval)).not.toContain("PRIVATE_APPROVAL_SENTINEL");
      harness.emit({
        type: "request.resolved",
        eventId: asEventId("computer-approval-resolved"),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId,
        itemId,
        requestId: ApprovalRequestId.makeUnsafe("computer-approval"),
        payload: { requestType: "mcp_elicitation_approval", decision: "accept" },
      });
      const resolved = await waitForThread(harness.engine, (thread) =>
        thread.activities.some((activity) => activity.id === "computer-approval-resolved"),
      );
      expect(
        resolved.activities.find((activity) => activity.id === "computer-approval-resolved")
          ?.payload,
      ).toMatchObject({ requestId: "computer-approval", requestKind: "mcp-elicitation" });
    } finally {
      automationEventSanitizer.clear(threadId);
    }
  });

  it("maps canonical request events into approval activities with requestKind", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.makeUnsafe("req-open"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    harness.emit({
      type: "request.resolved",
      eventId: asEventId("evt-request-resolved"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.makeUnsafe("req-open"),
      payload: {
        requestType: "command_execution_approval",
        decision: "accept",
      },
    });

    await waitForThread(
      harness.engine,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "approval.requested",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "approval.resolved",
        ),
    );

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread).toBeDefined();

    const requested = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-opened",
    );
    const requestedPayload =
      requested?.payload && typeof requested.payload === "object"
        ? (requested.payload as Record<string, unknown>)
        : undefined;
    expect(requestedPayload?.requestKind).toBe("command");
    expect(requestedPayload?.requestType).toBe("command_execution_approval");

    const resolved = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-resolved",
    );
    const resolvedPayload =
      resolved?.payload && typeof resolved.payload === "object"
        ? (resolved.payload as Record<string, unknown>)
        : undefined;
    expect(resolvedPayload?.requestKind).toBe("command");
    expect(resolvedPayload?.requestType).toBe("command_execution_approval");
  });

  it("declines and terminates approval requests from profiled workflow turns", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const turnId = asTurnId("turn-profiled-approval");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-profiled-approval-session"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "codex",
        status: "running",
        runtimeMode: "full-access",
        runtimePayload: {
          activeTurnId: turnId,
          instructionContext: { workflowExecutionProfile: "unattended-readonly" },
        },
      }),
    );
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-profiled-approval-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });
    await waitForThread(harness.engine, (thread) => thread.session?.status === "running");

    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-profiled-approval-opened"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      requestId: ApprovalRequestId.makeUnsafe("req-profiled-approval"),
      payload: {
        requestType: "command_execution_approval",
        detail: "touch forbidden.txt",
      },
    });

    const failed = await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "error",
    );
    expect(failed.session?.lastError).toContain("read-only profile violation");
    expect(failed.session?.lastError).toContain("touch forbidden.txt");
    expect(failed.session?.lastErrorRetryability).toBe("non-retryable");
    expect(harness.requestResponses).toEqual([
      expect.objectContaining({ requestId: "req-profiled-approval", decision: "decline" }),
    ]);
    expect(harness.interruptedTurns).toEqual([
      expect.objectContaining({ threadId: "thread-1", turnId }),
    ]);
  });

  describe("read-only workflow requests the adapter already refused", () => {
    type Harness = Awaited<ReturnType<typeof createHarness>>;

    const startProfiledTurn = async (harness: Harness, turnId: TurnId) => {
      const now = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe(`cmd-profiled-session-${turnId}`),
          threadId: asThreadId("thread-1"),
          session: {
            threadId: asThreadId("thread-1"),
            status: "ready",
            providerName: "cursor",
            runtimeMode: "full-access",
            workflowExecutionProfile: "unattended-readonly",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        harness.providerSessionDirectory.upsert({
          threadId: asThreadId("thread-1"),
          provider: "cursor",
          status: "running",
          runtimeMode: "full-access",
          runtimePayload: {
            activeTurnId: turnId,
            instructionContext: { workflowExecutionProfile: "unattended-readonly" },
          },
        }),
      );
      harness.emit({
        type: "turn.started",
        eventId: asEventId(`evt-${turnId}-started`),
        provider: "cursor",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId,
      });
      await waitForThread(harness.engine, (thread) => thread.session?.status === "running");
    };

    const emitRequest = (
      harness: Harness,
      turnId: TurnId,
      id: string,
      detail: string,
      autoDeclined: boolean,
    ) =>
      harness.emit({
        type: "request.opened",
        eventId: asEventId(`evt-${id}`),
        provider: "cursor",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId,
        requestId: ApprovalRequestId.makeUnsafe(id),
        payload: {
          requestType: "exec_command_approval",
          detail,
          ...(autoDeclined ? { autoDeclined: true } : {}),
        },
      });

    const readThread = async (harness: Harness) => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      return readModel.threads.find((thread) => thread.id === asThreadId("thread-1"));
    };

    it("keeps the turn running for refusals under the allowance and fails it at the cap", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-soft-deny");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-soft-1", "gh pr diff 1 > pr.diff", true);
      emitRequest(harness, turnId, "req-soft-2", "rm -rf build", true);
      await harness.drain();
      const running = await readThread(harness);
      expect(running?.session?.status).toBe("running");
      expect(running?.session?.lastError ?? null).toBeNull();
      expect(harness.requestResponses).toEqual([]);
      expect(harness.interruptedTurns).toEqual([]);
      // Refusals are recorded, but never as a pending approval.
      const refusals = running?.activities.filter((activity) => activity.turnId === turnId) ?? [];
      expect(refusals.map((activity) => activity.kind)).toEqual([
        "approval.auto-declined",
        "approval.auto-declined",
      ]);
      expect(refusals[0]?.summary).toBe("Command refused in a read-only stage");

      // A model that tries something else after each refusal keeps going: 14 different refused
      // operations leave the turn running, and the 15th fails it.
      for (let index = 3; index <= 14; index += 1)
        emitRequest(harness, turnId, `req-soft-${index}`, `touch file-${index}`, true);
      await harness.drain();
      expect((await readThread(harness))?.session?.status).toBe("running");
      expect(harness.interruptedTurns).toEqual([]);

      emitRequest(harness, turnId, "req-soft-15", "git push origin main", true);
      const failed = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      expect(failed.session?.lastError).toContain("attempted 15 operations");
      expect(failed.session?.lastError).toContain("git push origin main");
      expect(failed.session?.lastErrorRetryability).toBe("non-retryable");
      expect(harness.requestResponses).toEqual([]);
      expect(harness.interruptedTurns).toEqual([
        expect.objectContaining({ threadId: "thread-1", turnId }),
      ]);
    });

    it("fails a turn that asks for the same refused operation three times", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-stuck");
      await startProfiledTurn(harness, turnId);
      const refused = "touch marker (`touch` is not on the read-only allowlist)";

      emitRequest(harness, turnId, "req-stuck-1", refused, true);
      emitRequest(harness, turnId, "req-other", "rm -rf build", true);
      emitRequest(harness, turnId, "req-stuck-2", refused, true);
      await harness.drain();
      expect((await readThread(harness))?.session?.status).toBe("running");

      emitRequest(harness, turnId, "req-stuck-3", refused, true);
      const failed = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      expect(failed.session?.lastError).toContain("asked 3 times for the same operation");
      expect(failed.session?.lastError).toContain(refused);
      expect(failed.session?.lastErrorRetryability).toBe("non-retryable");
      expect(harness.interruptedTurns).toEqual([
        expect.objectContaining({ threadId: "thread-1", turnId }),
      ]);
    });

    it("does not take refusals with hidden inputs for the same operation", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-hidden-inputs");
      await startProfiledTurn(harness, turnId);

      // Every refused computer-control request carries this one text, whatever it asked for.
      for (const id of ["a", "b", "c", "d"])
        emitRequest(harness, turnId, `req-hidden-${id}`, ACP_HIDDEN_TOOL_INPUTS_DETAIL, true);
      await harness.drain();
      const running = await readThread(harness);
      expect(running?.session?.status).toBe("running");
      expect(running?.session?.lastError ?? null).toBeNull();
      expect(harness.interruptedTurns).toEqual([]);

      // They still count toward the turn's limit.
      for (let index = 5; index <= 14; index += 1)
        emitRequest(harness, turnId, `req-hidden-${index}`, ACP_HIDDEN_TOOL_INPUTS_DETAIL, true);
      await harness.drain();
      expect((await readThread(harness))?.session?.status).toBe("running");
      emitRequest(harness, turnId, "req-hidden-15", ACP_HIDDEN_TOOL_INPUTS_DETAIL, true);
      const failed = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      expect(failed.session?.lastError).toContain("attempted 15 operations");
    });

    it("recognises a repeated request that names no command by its parameters", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-params-detail");
      await startProfiledTurn(harness, turnId);
      // What the ACP adapters record for such a request: its parameters without the tool
      // call's id, which is new on every request.
      const detailOf = (toolCallId: string) =>
        acpReadOnlyRefusalDetail(
          JSON.stringify(
            acpRequestWithoutToolCallId({
              sessionId: "session-1",
              toolCall: { toolCallId, kind: "other", title: "Do something" },
            }),
          ),
          "other operations are not allowed in a read-only stage",
        );
      expect(detailOf("call-1")).toBe(detailOf("call-2"));
      expect(detailOf("call-1")).not.toContain("call-1");

      emitRequest(harness, turnId, "req-params-1", detailOf("call-1"), true);
      emitRequest(harness, turnId, "req-params-2", detailOf("call-2"), true);
      await harness.drain();
      expect((await readThread(harness))?.session?.status).toBe("running");

      emitRequest(harness, turnId, "req-params-3", detailOf("call-3"), true);
      const failed = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      expect(failed.session?.lastError).toContain("asked 3 times for the same operation");
    });

    it("keeps the reason when the refused command is long", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-long-command");
      await startProfiledTurn(harness, turnId);
      const refused = `cat ${"very/long/path/".repeat(40)}x > out (output may only be redirected to /dev/null)`;

      for (const id of ["a", "b", "c"])
        emitRequest(harness, turnId, `req-long-${id}`, refused, true);
      const failed = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      expect(failed.session?.lastError).toContain("cat very/long/path/");
      expect(failed.session?.lastError).toContain("(output may only be redirected to /dev/null)");
    });

    it("keeps the first violation instead of overwriting it with later ones", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-first-wins");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-first", "gh pr view 1", false);
      const failed = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      emitRequest(harness, turnId, "req-later", "Fetch https://example.com", false);
      await harness.drain();

      const after = await readThread(harness);
      expect(after?.session?.lastError).toBe(failed.session?.lastError);
      expect(after?.session?.lastError).toContain("gh pr view 1");
      expect(after?.session?.lastErrorOccurredAt).toBe(failed.session?.lastErrorOccurredAt);
      expect(harness.interruptedTurns).toHaveLength(1);
    });

    it("does not let a late completion revive a profile-failed turn", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-no-resurrection");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-violation", "touch x", false);
      await waitForThread(harness.engine, (thread) => thread.session?.status === "error");
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("evt-late-completion"),
        provider: "cursor",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId,
        payload: { state: "completed", stopReason: "end_turn" },
      });
      await harness.drain();

      const after = await readThread(harness);
      expect(after?.session?.status).toBe("error");
      expect(after?.session?.lastError).toContain("read-only profile violation");
      expect(after?.latestTurn?.state).not.toBe("completed");
    });

    it("keeps the failure when the provider reports ready before completing the failed turn", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-ready-then-complete");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-ready-violation", "touch x", false);
      const failed = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      harness.emit({
        type: "session.state.changed",
        eventId: asEventId("evt-ready-after-failure"),
        provider: "cursor",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        payload: { state: "ready" },
      });
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("evt-complete-after-ready"),
        provider: "cursor",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId,
        payload: { state: "completed", stopReason: "end_turn" },
      });
      await harness.drain();

      const after = await readThread(harness);
      expect(after?.session?.status).toBe("error");
      expect(after?.session?.lastError).toBe(failed.session?.lastError);
      expect(after?.latestTurn?.state).not.toBe("completed");

      // A new turn still starts normally.
      const nextTurnId = asTurnId("turn-after-failure");
      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-next-turn-started"),
        provider: "cursor",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId: nextTurnId,
      });
      const running = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "running",
      );
      expect(running.session?.activeTurnId).toBe(nextTurnId);
    });

    it("records the failure even when the interrupt is never acknowledged", async () => {
      const harness = await createHarness({
        profiledFailureInterruptTimeoutMs: 20,
        profiledFailureStopGraceMs: 20,
      });
      const turnId = asTurnId("turn-hung-interrupt");
      await startProfiledTurn(harness, turnId);
      harness.setInterruptHangs(true);

      emitRequest(harness, turnId, "req-hung", "touch x", false);
      const failed = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      expect(failed.session?.lastError).toContain("read-only profile violation");
      await vi.waitFor(() =>
        expect(harness.stoppedSessions).toEqual([{ threadId: asThreadId("thread-1") }]),
      );
    });

    it("stops the session when the provider ignores the interrupt", async () => {
      const harness = await createHarness({ profiledFailureStopGraceMs: 20 });
      const turnId = asTurnId("turn-ignored-interrupt");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-ignored", "touch x", false);
      await waitForThread(harness.engine, (thread) => thread.session?.status === "error");
      await vi.waitFor(() =>
        expect(harness.stoppedSessions).toEqual([{ threadId: asThreadId("thread-1") }]),
      );
    });

    it("leaves the session alone when the provider settles the failed turn in time", async () => {
      const harness = await createHarness({ profiledFailureStopGraceMs: 100 });
      const turnId = asTurnId("turn-settled-interrupt");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-settled", "touch x", false);
      await waitForThread(harness.engine, (thread) => thread.session?.status === "error");
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("evt-settled-completion"),
        provider: "cursor",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId,
        payload: { state: "interrupted", stopReason: "cancelled" },
      });
      await harness.drain();
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(harness.stoppedSessions).toEqual([]);
    });

    it("does not stop a retry that started on the same thread within the grace period", async () => {
      const harness = await createHarness({ profiledFailureStopGraceMs: 100 });
      const turnId = asTurnId("turn-before-retry");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-before-retry", "touch x", false);
      await waitForThread(harness.engine, (thread) => thread.session?.status === "error");
      const retryTurnId = asTurnId("turn-retry");
      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-retry-started"),
        provider: "cursor",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId: retryTurnId,
      });
      await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === retryTurnId);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(harness.stoppedSessions).toEqual([]);
    });

    it("does not stop a session that is already running another turn", async () => {
      const harness = await createHarness({ profiledFailureStopGraceMs: 20 });
      const turnId = asTurnId("turn-replaced");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-replaced", "touch x", false);
      await waitForThread(harness.engine, (thread) => thread.session?.status === "error");
      // The provider already runs the retry, but its turn.started has not been ingested yet.
      const now = new Date().toISOString();
      harness.setProviderSession({
        provider: "cursor",
        status: "running",
        runtimeMode: "full-access",
        threadId: asThreadId("thread-1"),
        activeTurnId: asTurnId("turn-replacement"),
        createdAt: now,
        updatedAt: now,
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(harness.stoppedSessions).toEqual([]);
    });

    it.each([
      {
        name: "a provider error",
        event: (turnId: TurnId) => ({
          type: "runtime.error" as const,
          eventId: asEventId("evt-error-after-failure"),
          provider: "cursor" as const,
          createdAt: new Date().toISOString(),
          threadId: asThreadId("thread-1"),
          turnId,
          payload: { message: "agent crashed", class: "provider_error" as const },
        }),
      },
      {
        name: "a thread start notification",
        event: () => ({
          type: "thread.started" as const,
          eventId: asEventId("evt-thread-started-after-failure"),
          provider: "cursor" as const,
          createdAt: new Date().toISOString(),
          threadId: asThreadId("thread-1"),
          payload: { providerThreadId: "provider-thread-1" },
        }),
      },
      {
        name: "a session start notification",
        event: () => ({
          type: "session.started" as const,
          eventId: asEventId("evt-session-started-after-failure"),
          provider: "cursor" as const,
          createdAt: new Date().toISOString(),
          threadId: asThreadId("thread-1"),
          payload: {},
        }),
      },
    ])("keeps the turn failed when $name precedes a late completion", async ({ event }) => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-overwritten-session");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-overwritten", "touch x", false);
      await waitForThread(harness.engine, (thread) => thread.session?.status === "error");
      harness.emit(event(turnId) as unknown as Parameters<Harness["emit"]>[0]);
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("evt-late-after-overwrite"),
        provider: "cursor",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId,
        payload: { state: "completed", stopReason: "end_turn" },
      });
      await harness.drain();

      const after = await readThread(harness);
      expect(after?.session?.status).not.toBe("ready");
      expect(after?.latestTurn?.state).not.toBe("completed");
    });

    it("forwards a profile-failed turn's cost without settling the turn", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-costed-failure");
      await startProfiledTurn(harness, turnId);

      emitRequest(harness, turnId, "req-costed", "touch x", false);
      await waitForThread(harness.engine, (thread) => thread.session?.status === "error");
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("evt-costed-completion"),
        provider: "cursor",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId,
        payload: { state: "completed", stopReason: "end_turn", totalCostUsd: 0.42 },
      });
      await harness.drain();

      const events = await Effect.runPromise(
        Stream.runCollect(harness.engine.readEvents(0)).pipe(
          Effect.map((chunk) => Array.from(chunk)),
        ),
      );
      const costed = events.filter(
        (entry) =>
          entry.type === "thread.session-set" && entry.payload.session.turnCostUsd === 0.42,
      );
      expect(costed).toHaveLength(1);
      expect(costed[0]?.type === "thread.session-set" && costed[0].payload.session.status).toBe(
        "error",
      );
      const after = await readThread(harness);
      expect(after?.session?.status).toBe("error");
      expect(after?.session?.lastError).toContain("read-only profile violation");
      expect(after?.latestTurn?.state).not.toBe("completed");
    });

    it("keeps raw credentials out of the recorded violation", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-redacted");
      await startProfiledTurn(harness, turnId);

      emitRequest(
        harness,
        turnId,
        "req-redacted",
        "curl -H 'Authorization: Bearer abc123secret' https://example.com",
        false,
      );
      const failed = await waitForThread(
        harness.engine,
        (thread) => thread.session?.status === "error",
      );
      expect(failed.session?.lastError).toContain("[REDACTED]");
      expect(failed.session?.lastError).not.toContain("abc123secret");
    });
  });

  it("settles unattended workflow user-input requests without failing the turn", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const turnId = asTurnId("turn-profiled-user-input");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-profiled-user-input-session"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "codex",
        status: "running",
        runtimeMode: "full-access",
        runtimePayload: {
          activeTurnId: turnId,
          instructionContext: { workflowExecutionProfile: "unattended-readonly" },
        },
      }),
    );
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-profiled-user-input-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });
    await waitForThread(harness.engine, (thread) => thread.session?.status === "running");

    harness.emit({
      type: "user-input.requested",
      eventId: asEventId("evt-profiled-user-input-requested"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      requestId: ApprovalRequestId.makeUnsafe("req-profiled-user-input"),
      payload: { questions: [] },
    });

    // Wait on the activity being asserted below, not on the settle side effect:
    // the activity is appended later than the `respondToUserInput` call, so
    // waiting on the latter can return a snapshot that predates the append.
    const settled = await waitForThread(harness.engine, (thread) =>
      thread.activities.some((activity) => activity.kind === "user-input.requested"),
    );

    // The request is settled with empty answers so the provider unblocks...
    expect(harness.userInputResponses).toEqual([
      expect.objectContaining({ requestId: "req-profiled-user-input", answers: {} }),
    ]);

    // ...but asking is recoverable, so the turn keeps running and keeps its work.
    // (The question itself being recorded is guaranteed by the wait predicate.)
    expect(settled.session?.status).toBe("running");
    expect(settled.session?.lastError).toBeNull();
    expect(harness.interruptedTurns).toHaveLength(0);
  });

  it("cancels unattended workflow form requests instead of answering them", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const turnId = asTurnId("turn-profiled-elicitation");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-profiled-elicitation-session"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "codex",
        status: "running",
        runtimeMode: "full-access",
        runtimePayload: {
          activeTurnId: turnId,
          instructionContext: { workflowExecutionProfile: "unattended-readonly" },
        },
      }),
    );
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-profiled-elicitation-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });
    await waitForThread(harness.engine, (thread) => thread.session?.status === "running");

    harness.emit({
      type: "user-input.requested",
      eventId: asEventId("evt-profiled-elicitation-requested"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      requestId: ApprovalRequestId.makeUnsafe("req-profiled-elicitation"),
      payload: {
        questions: [],
        elicitation: {
          mode: "form",
          message: "Token?",
          serverName: "probe",
          generation: 3,
          fields: [{ key: "token", title: "Token", required: true, type: "string" }],
        },
      },
    });

    const settled = await waitForThread(harness.engine, (thread) =>
      thread.activities.some((activity) => activity.kind === "user-input.requested"),
    );

    expect(harness.elicitationResponses).toEqual([
      {
        threadId: "thread-1",
        requestId: "req-profiled-elicitation",
        generation: 3,
        action: "cancel",
      },
    ]);
    expect(harness.userInputResponses).toEqual([]);
    expect(settled.session?.status).toBe("running");
  });

  it("fails the turn once an unattended stage exhausts its question allowance", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const turnId = asTurnId("turn-profiled-user-input-loop");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-profiled-user-input-loop-session"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "codex",
        status: "running",
        runtimeMode: "full-access",
        runtimePayload: {
          activeTurnId: turnId,
          instructionContext: { workflowExecutionProfile: "unattended-readonly" },
        },
      }),
    );
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-profiled-user-input-loop-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });
    await waitForThread(harness.engine, (thread) => thread.session?.status === "running");

    // A model that ignores the empty answer and keeps re-asking must not be
    // able to loop until the 30-minute watchdog fires.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      harness.emit({
        type: "user-input.requested",
        eventId: asEventId(`evt-profiled-user-input-loop-${attempt}`),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId,
        requestId: ApprovalRequestId.makeUnsafe(`req-profiled-user-input-loop-${attempt}`),
        payload: { questions: [] },
      });
    }

    const failed = await waitForThread(
      harness.engine,
      (thread) => thread.session?.status === "error",
    );
    expect(failed.session?.lastError).toContain("unattended read-only profile violation");
    expect(failed.session?.lastErrorRetryability).toBe("non-retryable");
    expect(harness.interruptedTurns).toHaveLength(1);
    // Every attempt is still settled so the provider never blocks.
    expect(harness.userInputResponses).toHaveLength(3);
  });

  it("does not apply a previous workflow profile to a later ordinary turn", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const turnId = asTurnId("turn-after-profiled-workflow");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-previous-profile-session"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "codex",
        status: "running",
        runtimeMode: "full-access",
        runtimePayload: {
          activeTurnId: turnId,
          instructionContext: {},
        },
      }),
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-after-profiled-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });
    await waitForThread(harness.engine, (thread) => thread.session?.activeTurnId === turnId);

    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-turn-after-profiled-request"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      requestId: ApprovalRequestId.makeUnsafe("req-turn-after-profiled"),
      payload: {
        requestType: "command_execution_approval",
        detail: "run tests",
      },
    });

    const requested = await waitForThread(harness.engine, (thread) =>
      thread.activities.some((activity) => activity.id === "evt-turn-after-profiled-request"),
    );
    expect(requested.session?.status).toBe("running");
    expect(requested.latestTurn?.workflowExecutionProfile).toBeUndefined();
    expect(harness.requestResponses).toEqual([]);
    expect(harness.interruptedTurns).toEqual([]);
  });

  it("surfaces unknown approvals with their raw type and byte-bounded detail", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const detail = `${"head🙂".repeat(7_000)}${"tail界".repeat(7_000)}`;

    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-unknown"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.makeUnsafe("req-open-unknown"),
      payload: {
        requestType: "workspace_policy_approval",
        detail,
      },
    });

    await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-opened-unknown",
      ),
    );

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    const requested = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-opened-unknown",
    );
    const payload = requested?.payload as Record<string, unknown> | undefined;
    const persistedDetail = String(payload?.detail ?? "");

    expect(requested?.summary).toBe("Unknown approval requested (workspace_policy_approval)");
    expect(payload?.requestKind).toBe("unknown");
    expect(payload?.requestType).toBe("workspace_policy_approval");
    expect(Buffer.byteLength(persistedDetail, "utf8")).toBeLessThanOrEqual(32 * 1024);
    expect(persistedDetail).toContain("approval detail truncated; middle omitted");
    expect(persistedDetail).toContain("head🙂");
    expect(persistedDetail).toContain("tail界");
  });

  it.each([
    ["permissions_approval", "permission", "Permission approval requested"],
    ["file_read_approval", "file-read", "File-read approval requested"],
    ["file_change_approval", "file-change", "File-change approval requested"],
  ])(
    "preserves requested permission profiles on %s activities",
    async (requestType, kind, summary) => {
      const harness = await createHarness();
      const now = new Date().toISOString();
      const requestedPermissions =
        kind === "permission"
          ? { network: true }
          : {
              fileSystem: {
                entries: [
                  {
                    access: kind === "file-read" ? "read" : "write",
                    path: { type: "glob_pattern", pattern: "/w/**" },
                  },
                ],
              },
            };

      harness.emit({
        type: "request.opened",
        eventId: asEventId("evt-permissions-request-opened"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        requestId: ApprovalRequestId.makeUnsafe("req-permissions"),
        payload: {
          requestType,
          detail: "Access requested",
          requestedPermissions,
        },
      });

      await waitForThread(harness.engine, (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-permissions-request-opened",
        ),
      );

      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      const requested = thread?.activities.find(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-permissions-request-opened",
      );
      const requestedPayload =
        requested?.payload && typeof requested.payload === "object"
          ? (requested.payload as Record<string, unknown>)
          : undefined;

      expect(requested?.summary).toBe(summary);
      expect(requestedPayload?.requestKind).toBe(kind);
      expect(requestedPayload?.requestedPermissions).toEqual(requestedPermissions);
    },
  );

  it("maps runtime.error into errored session state", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-error"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-3"),
      payload: {
        message: "runtime exploded",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === "turn-3" &&
        entry.session?.lastError === "runtime exploded",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("runtime exploded");
  });

  it("projects ACP notice titles as the warning summary", async () => {
    const harness = await createHarness();
    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("startup-notice"),
      provider: "antigravity",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      payload: {
        message: "Skipped skill\n\nStartup details",
        category: "provider",
        detail: { noticeTitle: "Skipped skill", severity: "warning" },
      },
    });
    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some((activity) => activity.id === "startup-notice"),
    );
    expect(thread.activities.find((activity) => activity.id === "startup-notice")).toMatchObject({
      summary: "Skipped skill",
      payload: { message: "Skipped skill\n\nStartup details" },
    });
  });

  it("keeps the session running when a runtime.warning arrives during an active turn", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-warning-turn-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-warning"),
      payload: {},
    });

    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-warning-runtime"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-warning"),
      payload: {
        message: "Reconnecting... 2/5",
        category: "protocol",
        actionable: true,
        protocolMethod: "serverRequest/resolved",
        protocolValue: "request-42",
        detail: {
          willRetry: true,
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session?.activeTurnId === "turn-warning" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-warning-runtime" && activity.kind === "runtime.warning",
        ),
    );
    expect(thread.session?.status).toBe("running");
    expect(thread.session?.activeTurnId).toBe("turn-warning");
    expect(thread.session?.lastError).toBeNull();
    expect(
      thread.activities.find((activity) => activity.id === "evt-warning-runtime")?.payload,
    ).toMatchObject({
      protocolMethod: "serverRequest/resolved",
      protocolValue: "request-42",
    });
  });

  it("adds a display usage limit to usage-limit warning and error activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const resetsAt = "2026-10-08T18:10:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-limit-turn-started"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-limit"),
      payload: {},
    });
    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-limit-warning"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-limit"),
      payload: {
        message: `Claude 5-hour usage limit reached. Resets at ${resetsAt}.`,
        detail: { rateLimitType: "five_hour", windowLabel: "5-hour", resetsAt },
      },
    });
    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-limit-error"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-limit"),
      payload: {
        message: `Claude 5-hour usage limit reached. Resets at ${resetsAt}.`,
        usageLimit: {
          windows: [
            { id: "seven_day", label: "7-day", resetsAt: "2026-10-07T18:10:00.000Z" },
            { id: "five_hour", label: "5-hour", resetsAt },
          ],
          resetsAt,
          resetSource: "provider",
          evidence: "typed",
        },
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-limit-error",
      ),
    );
    const expected = { provider: "claudeAgent", windowLabel: "5-hour", resetsAt };
    expect(
      thread.activities.find((activity) => activity.id === "evt-limit-warning")?.payload,
    ).toMatchObject({ usageLimit: expected });
    expect(
      thread.activities.find((activity) => activity.id === "evt-limit-error")?.payload,
    ).toMatchObject({ usageLimit: expected });
  });

  it("preserves MCP app identity and the advertised approval choices in the projection", async () => {
    const harness = await createHarness();
    harness.emit({
      type: "request.opened",
      eventId: asEventId("mcp-app-opened"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      requestId: RuntimeRequestId.make("mcp-app-request"),
      payload: {
        requestType: "mcp_elicitation_approval",
        appName: "Calendar",
        detail: "Use Calendar?",
        approvalOptions: [
          { decision: "decline", label: "Decline" },
          { decision: "acceptAlways", label: "Always allow" },
        ],
      },
    });
    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some((activity) => activity.id === "mcp-app-opened"),
    );
    expect(
      thread.activities.find((activity) => activity.id === "mcp-app-opened")?.payload,
    ).toMatchObject({
      requestKind: "mcp-elicitation",
      appName: "Calendar",
      approvalOptions: [
        { decision: "decline", label: "Decline" },
        { decision: "acceptAlways", label: "Always allow" },
      ],
    });
  });

  it("maps session.configured into a runtime.configured activity", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "session.configured",
      eventId: asEventId("evt-session-configured-runtime"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        config: {
          model: "claude-haiku-4-5",
          claude_code_version: "2.1.80",
          session_id: "session-123",
          fast_mode_state: "off",
          fast_mode_disabled_reason: "extra_usage_disabled",
          effort: "max",
          reasoning: "high",
          context_window: "200k",
          thinking_state: "on",
          output_style: "default",
          slashCommands: [
            {
              name: "review",
              description: "Review the current diff",
              argumentHint: "<target>",
            },
          ],
          instructionProfile: {
            contractVersion: "v2",
            providerSupplementVersion: "v1",
            strategy: "claude.append_system_prompt",
          },
        },
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.id === "evt-session-configured-runtime" &&
          activity.kind === "runtime.configured",
      ),
    );
    const activity = thread.activities.find(
      (entry) => entry.id === "evt-session-configured-runtime",
    );
    expect(activity?.payload).toMatchObject({
      model: "claude-haiku-4-5",
      claudeCodeVersion: "2.1.80",
      sessionId: "session-123",
      fastModeState: "off",
      fastModeDisabledReason: "extra_usage_disabled",
      effort: "max",
      reasoning: "high",
      contextWindow: "200k",
      thinkingState: "on",
      outputStyle: "default",
      slashCommands: [
        {
          name: "review",
          description: "Review the current diff",
          argumentHint: "<target>",
        },
      ],
      instructionContractVersion: "v2",
      instructionSupplementVersion: "v1",
      instructionStrategy: "claude.append_system_prompt",
    });
    expect(activity?.payload).not.toHaveProperty("config");
    expect(activity?.summary).toBe("Runtime configured");
  });

  it("summarizes a read-only stage's enforcement on its runtime.configured activity", async () => {
    const harness = await createHarness();
    harness.emit({
      type: "session.configured",
      eventId: asEventId("evt-session-configured-read-only"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      payload: {
        config: {
          f5ReadOnlyEnforcement: "sandbox",
          f5ReadOnlyEnforcementSummary: "Read-only stage: sandboxed (Codex native sandbox)",
        },
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.id === "evt-session-configured-read-only",
      ),
    );
    const activity = thread.activities.find(
      (entry) => entry.id === "evt-session-configured-read-only",
    );
    expect(activity?.kind).toBe("runtime.configured");
    expect(activity?.summary).toBe("Read-only stage: sandboxed (Codex native sandbox)");
  });

  it("refreshes session capabilities without clearing the projected usage limit", async () => {
    const harness = await createHarness();
    const at = "2026-10-01T00:00:00Z";
    const instance = ProviderInstanceId.makeUnsafe("claude-test");
    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId: asThreadId("thread-1"),
        provider: "claudeAgent",
        providerInstanceId: instance,
        runtimePayload: { sessionGeneration: 0, activeTurnId: "limited-turn" },
      }),
    );
    harness.emit({
      type: "runtime.error",
      eventId: asEventId("capabilities-limit-error"),
      provider: "claudeAgent",
      providerInstanceId: instance,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("limited-turn"),
      createdAt: at,
      payload: {
        message: "usage limit reached",
        usageLimit: {
          windows: [{ id: "five_hour", label: "5-hour", resetsAt: null }],
          resetsAt: null,
          resetSource: "provider",
          evidence: "typed",
        },
      },
    });
    await waitForThread(
      harness.engine,
      (thread) => thread.session?.usageLimit?.turnId === "limited-turn",
    );
    harness.setSessionCapabilities({
      generation: 2,
      providerInstanceId: instance,
      discovery: "discovered",
      checkedAt: "2026-10-01T00:00:05.000Z",
      actions: [{ action: "nativeCommands", supported: true }],
    });
    harness.emit({
      type: "session.configured",
      eventId: asEventId("capabilities-commands"),
      provider: "claudeAgent",
      providerInstanceId: instance,
      createdAt: "2026-10-01T00:00:05.000Z",
      threadId: asThreadId("thread-1"),
      payload: { config: { slashCommands: [{ name: "review", description: "Review" }] } },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.session?.capabilities?.discovery === "discovered",
    );
    expect(thread.session?.capabilities?.generation).toBe(2);
    expect(thread.session?.usageLimit?.turnId).toBe("limited-turn");
  });

  it("preserves Codex slashCommands in runtime.configured activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "session.configured",
      eventId: asEventId("evt-session-configured-runtime-codex"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        config: {
          model: "gpt-5.4",
          slashCommands: [
            {
              name: "review",
              description: "Review the current diff",
            },
          ],
          instructionProfile: {
            contractVersion: "v2",
            providerSupplementVersion: "v1",
            strategy: "codex.append_developer_prompt",
          },
        },
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.id === "evt-session-configured-runtime-codex" &&
          activity.kind === "runtime.configured",
      ),
    );
    const activity = thread.activities.find(
      (entry) => entry.id === "evt-session-configured-runtime-codex",
    );
    expect(activity?.payload).toMatchObject({
      model: "gpt-5.4",
      slashCommands: [
        {
          name: "review",
          description: "Review the current diff",
        },
      ],
      instructionContractVersion: "v2",
      instructionSupplementVersion: "v1",
      instructionStrategy: "codex.append_developer_prompt",
    });
  });

  it("projects hook lifecycle diagnostics into thread activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "hook.started",
      eventId: asEventId("evt-hook-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hook"),
      payload: {
        hookId: "hook-1",
        hookName: "pre_tool_use",
        hookEvent: "pre_tool_use",
        handlerType: "command",
        executionMode: "sync",
        scope: "turn",
        source: "plugin",
        sourcePath: "C:\\Users\\dev\\hooks\\pre-tool-use.ps1",
        displayOrder: 2,
        statusMessage: "Preparing tool",
        startedAt: 1_000,
      },
      raw: {
        source: "codex.app-server.notification",
        method: "hook/started",
        payload: {
          run: {
            eventName: "pre_tool_use",
            statusMessage: "Preparing tool",
            sourcePath: "/tmp/hooks/pre-tool-use.sh",
          },
        },
      },
    });
    harness.emit({
      type: "hook.completed",
      eventId: asEventId("evt-hook-completed"),
      provider: "codex",
      providerInstanceId: ProviderInstanceId.makeUnsafe("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hook"),
      payload: {
        hookId: "hook-1",
        outcome: "error",
        hookName: "pre_tool_use",
        hookEvent: "pre_tool_use",
        handlerType: "command",
        executionMode: "sync",
        scope: "turn",
        source: "plugin",
        sourcePath: "C:\\Users\\dev\\hooks\\pre-tool-use.ps1",
        displayOrder: 2,
        rawStatus: "failed",
        statusMessage: "Hook failed",
        startedAt: 1_000,
        completedAt: 1_025,
        durationMs: 25,
        entries: [{ kind: "error", text: "Hook failed" }],
        output: `Hook failed\n\n${"x".repeat(220)}`,
      },
      raw: {
        source: "codex.app-server.notification",
        method: "hook/completed",
        payload: {
          run: {
            eventName: "pre_tool_use",
            status: "failed",
            statusMessage: "Hook failed",
            sourcePath: "/tmp/hooks/pre-tool-use.sh",
          },
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-hook-started",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-hook-completed",
        ),
    );

    const started = thread.activities.find((activity) => activity.id === "evt-hook-started");
    expect(started).toMatchObject({
      kind: "hook.started",
      tone: "info",
      summary: "Running pre_tool_use hook: Preparing tool",
    });
    expect(started?.payload).toMatchObject({
      handlerType: "command",
      executionMode: "sync",
      scope: "turn",
      source: "plugin",
      sourcePath: "C:\\Users\\dev\\hooks\\pre-tool-use.ps1",
      displayOrder: 2,
      startedAt: 1_000,
      detail: "Source: C:\\Users\\dev\\hooks\\pre-tool-use.ps1",
    });

    const completed = thread.activities.find((activity) => activity.id === "evt-hook-completed");
    const completedPayload =
      completed?.payload && typeof completed.payload === "object"
        ? (completed.payload as Record<string, unknown>)
        : undefined;
    expect(completed).toMatchObject({
      kind: "hook.completed",
      tone: "error",
      summary: "pre_tool_use hook (failed)",
    });
    const completedDetail =
      completedPayload && typeof completedPayload.detail === "string"
        ? completedPayload.detail
        : null;
    expect(completedDetail).not.toBeNull();
    expect(completedDetail?.endsWith("...")).toBe(true);
    expect(completedPayload).toMatchObject({
      hookName: "pre_tool_use",
      hookEvent: "pre_tool_use",
      providerInstanceId: "codex",
      rawStatus: "failed",
      handlerType: "command",
      executionMode: "sync",
      scope: "turn",
      source: "plugin",
      sourcePath: "C:\\Users\\dev\\hooks\\pre-tool-use.ps1",
      displayOrder: 2,
      statusMessage: "Hook failed",
      startedAt: 1_000,
      completedAt: 1_025,
      durationMs: 25,
      entries: [{ kind: "error", text: "Hook failed" }],
      output: `Hook failed\n\n${"x".repeat(220)}`,
    });
  });

  it("bounds persisted hook diagnostic entries and textual output", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const entries = Array.from({ length: 80 }, (_, index) => ({
      index,
      text: `${index}:${"x".repeat(20_000)}`,
    }));

    harness.emit({
      type: "hook.completed",
      eventId: asEventId("evt-hook-bounded"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        hookId: "hook-bounded",
        outcome: "success",
        hookEvent: "post_tool_use",
        entries,
        output: "o".repeat(100_000),
        stdout: "s".repeat(100_000),
        stderr: "e".repeat(100_000),
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-hook-bounded"),
    );
    const activity = thread.activities.find((entry) => entry.id === "evt-hook-bounded");
    const payload = activity?.payload as Record<string, unknown> | undefined;
    const persistedEntries = payload?.entries as ReadonlyArray<unknown> | undefined;

    expect(persistedEntries?.length).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(JSON.stringify(persistedEntries), "utf8")).toBeLessThanOrEqual(
      64 * 1024,
    );
    expect(persistedEntries?.at(-1)).toMatchObject({ truncated: true });
    for (const key of ["output", "stdout", "stderr"] as const) {
      const value = payload?.[key];
      expect(typeof value).toBe("string");
      expect(Buffer.byteLength(String(value), "utf8")).toBeLessThanOrEqual(64 * 1024);
      expect(String(value)).toContain("hook diagnostic output truncated");
    }
  });

  it("labels successful stopped hooks as applied output replacements", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "hook.completed",
      eventId: asEventId("evt-hook-output-replaced"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hook"),
      payload: {
        hookId: "hook-output-replaced",
        outcome: "success",
        hookName: "postToolUse",
        hookEvent: "postToolUse",
        source: "plugin",
        sourcePath: "/Users/example/.codex/plugins/example/hooks-codex.json",
        displayOrder: 7,
        rawStatus: "stopped",
        durationMs: 118,
        entries: [{ kind: "stop", text: "PostToolUse hook stopped execution" }],
        output: "PostToolUse hook stopped execution",
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-hook-output-replaced"),
    );
    const activity = thread.activities.find((entry) => entry.id === "evt-hook-output-replaced");

    expect(activity).toMatchObject({
      kind: "hook.completed",
      tone: "info",
      summary: "postToolUse hook applied output replacement",
      payload: {
        hookId: "hook-output-replaced",
        hookEvent: "postToolUse",
        outcome: "success",
        rawStatus: "stopped",
        source: "plugin",
        sourcePath: "/Users/example/.codex/plugins/example/hooks-codex.json",
        displayOrder: 7,
        durationMs: 118,
        entries: [{ kind: "stop", text: "PostToolUse hook stopped execution" }],
        output: "PostToolUse hook stopped execution",
      },
    });
  });

  it("pushes one runtime invalidation after committed MCP activities, debounced per project", async () => {
    const pushes = vi.fn();
    const admitted = Deferred.makeUnsafe<void>();
    const events = Array.from(
      { length: 3 },
      (_, index): ProviderRuntimeEvent => ({
        type: "mcp.status.updated",
        sessionGeneration: 0,
        eventId: asEventId(`mcp-push-${index}`),
        provider: "codex",
        threadId: asThreadId("thread-1"),
        createdAt: new Date().toISOString(),
        payload: {
          status: {
            name: "docs",
            status: "ready",
            providerInstanceId: ProviderInstanceId.make("codex"),
            sessionGeneration: 1,
            toolCount: index,
          },
        },
      }),
    );
    const harness = await createHarness({
      onMcpStatusUpdated: pushes,
      testClock: true,
      streamEvents: Stream.fromIterable(events).pipe(
        Stream.onEnd(Deferred.succeed(admitted, undefined)),
      ),
    });
    // Drain only after the stream has handed all three events to the worker.
    await Effect.runPromise(Deferred.await(admitted));
    await harness.drain();
    const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
    for (const event of events) {
      expect(thread.activities.some((activity) => activity.id === event.eventId)).toBe(true);
    }
    const advance = (millis: number) =>
      runtime!.runPromise(TestClock.adjust(millis).pipe(Scope.provide(scope!)));
    await advance(999);
    expect(pushes).not.toHaveBeenCalled();
    await advance(1);
    expect(pushes).toHaveBeenCalledTimes(1);
    expect(pushes).toHaveBeenCalledWith({
      scope: "project",
      projectId: "project-1",
      instanceId: "codex",
      reason: "runtime",
    });
  });

  it("projects MCP, config, and deprecation diagnostics into thread activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "mcp.status.updated",
      eventId: asEventId("evt-mcp-status"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        status: {
          name: "filesystem",
          status: "failed",
          error: "connection refused",
          toolCount: 7,
          providerInstanceId: ProviderInstanceId.make("codex-work"),
          sessionGeneration: 3,
        },
      },
    });
    harness.emit({
      type: "mcp.oauth.completed",
      eventId: asEventId("evt-mcp-oauth"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        success: false,
        name: "filesystem",
        error: "oauth failed",
      },
    });
    harness.emit({
      type: "config.warning",
      eventId: asEventId("evt-config-warning"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        summary: "Configuration warning",
        details: "Unsupported key",
        path: "/tmp/config.toml",
      },
    });
    harness.emit({
      type: "deprecation.notice",
      eventId: asEventId("evt-deprecation"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        summary: "Deprecated setting",
        details: "Use the new config key instead.",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-mcp-status",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-config-warning",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-deprecation",
        ),
    );

    expect(thread.activities.find((activity) => activity.id === "evt-mcp-status")).toMatchObject({
      kind: "mcp.status.updated",
      tone: "error",
      summary: "MCP server filesystem: failed",
      payload: {
        error: "connection refused",
        detail: "connection refused",
        toolCount: 7,
        providerInstanceId: "codex-work",
        sessionGeneration: 3,
      },
    });
    expect(thread.activities.find((activity) => activity.id === "evt-mcp-oauth")).toMatchObject({
      kind: "mcp.oauth.completed",
      tone: "error",
      payload: {
        error: "oauth failed",
        detail: "oauth failed",
      },
    });
    expect(
      thread.activities.find((activity) => activity.id === "evt-config-warning"),
    ).toMatchObject({
      kind: "config.warning",
      tone: "info",
      summary: "Configuration warning",
      payload: {
        detail: "Unsupported key\n\nPath: /tmp/config.toml",
      },
    });
    expect(thread.activities.find((activity) => activity.id === "evt-deprecation")).toMatchObject({
      kind: "deprecation.notice",
      tone: "info",
      summary: "Deprecated setting",
      payload: {
        detail: "Use the new config key instead.",
      },
    });
  });

  it("ignores account diagnostics when projecting thread activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "account.updated",
      eventId: asEventId("evt-account-updated"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        account: {
          plan: "pro",
        },
      },
    });
    harness.emit({
      type: "account.rate-limits.updated",
      eventId: asEventId("evt-rate-limits-updated"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        rateLimits: {
          remaining: 42,
        },
      },
    });

    await harness.drain();

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));

    expect(thread?.activities.some((activity) => activity.id === "evt-account-updated")).toBe(
      false,
    );
    expect(thread?.activities.some((activity) => activity.id === "evt-rate-limits-updated")).toBe(
      false,
    );
  });

  it("updates the thread model and emits activity when the provider reroutes the model", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "model.rerouted",
      eventId: asEventId("evt-model-rerouted"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        fromModel: "gpt-5.3-codex",
        toModel: "gpt-5.4",
        reason: "capacity",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.model === "gpt-5.4" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-model-rerouted" && activity.kind === "runtime.model-rerouted",
        ),
    );
    expect(thread.model).toBe("gpt-5.4");
    const activity = thread.activities.find((entry) => entry.id === "evt-model-rerouted");
    expect(activity?.payload).toMatchObject({
      fromModel: "gpt-5.3-codex",
      toModel: "gpt-5.4",
      reason: "capacity",
    });
  });

  it("maps session/thread lifecycle and item.started into session/activity projections", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      message: "session started",
    });
    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-tool-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-9"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Read file",
        detail: "/tmp/file.ts",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.session?.activeTurnId === null &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
        ),
    );

    expect(thread.session?.status).toBe("ready");
    expect(
      thread.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
      ),
    ).toBe(true);
  });

  it("forwards requestKind from item.started events onto tool.started activity payloads", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started-rk"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      message: "session started",
    });
    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started-rk"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-tool-started-rk"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-rk"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "in_progress",
        title: "File read",
        detail: "apps/server/package.json",
        requestKind: "file-read",
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
      ),
    );

    const toolStarted = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
    );
    expect(toolStarted).toBeDefined();
    expect((toolStarted?.payload as { requestKind?: string } | undefined)?.requestKind).toBe(
      "file-read",
    );
  });

  it("compacts Claude read lifecycle payloads into read-path hints", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-claude-read-compact"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-read-compact"),
      itemId: asItemId("item-claude-read-compact"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "completed",
        title: "Tool call",
        detail: "apps/server/package.json",
        requestKind: "file-read",
        data: {
          toolName: "Read",
          input: {
            file_path: "apps/server/package.json",
            offset: 12,
            limit: 1,
          },
        },
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-claude-read-compact",
      ),
    );

    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-claude-read-compact",
    );
    expect(activity?.payload).toMatchObject({
      itemType: "dynamic_tool_call",
      providerItemId: "item-claude-read-compact",
      title: "Read file",
      detail: "apps/server/package.json",
      requestKind: "file-read",
      readPaths: ["apps/server/package.json"],
      lineSummary: "line 12",
    });
  });

  it("compacts Claude search and LS lifecycle payloads into normalized display hints", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-claude-grep-compact"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-grep-compact"),
      itemId: asItemId("item-claude-grep-compact"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "completed",
        title: "Tool call",
        data: {
          toolName: "Grep",
          input: {
            pattern: "CommandTranscriptCard",
            path: "apps/web/src/components/chat",
          },
        },
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-claude-ls-compact"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-ls-compact"),
      itemId: asItemId("item-claude-ls-compact"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "completed",
        title: "Tool call",
        data: {
          toolName: "LS",
          input: {
            path: "apps/web/src/components",
          },
        },
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-claude-ls-compact",
      ),
    );

    const grepActivity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-claude-grep-compact",
    );
    expect(grepActivity?.payload).toMatchObject({
      itemType: "dynamic_tool_call",
      title: "Searching apps/web/src/components/chat for CommandTranscriptCard",
      searchSummary: "Searching apps/web/src/components/chat for CommandTranscriptCard",
    });

    const lsActivity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-claude-ls-compact",
    );
    expect(lsActivity?.payload).toMatchObject({
      itemType: "dynamic_tool_call",
      title: "List directory",
    });
  });

  it("refreshes persisted Claude resume cursors from thread.started events", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const staleResumeCursor = {
      threadId,
      resume: "11111111-1111-4111-8111-111111111111",
      resumeSessionAt: "assistant-1",
      turnCount: 1,
      approximateConversationChars: 128,
      compactionRecommendationEmitted: false,
    };

    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: staleResumeCursor,
      }),
    );

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-claude-thread-started"),
      provider: "claudeAgent",
      createdAt: new Date().toISOString(),
      threadId,
      payload: {
        providerThreadId: "550e8400-e29b-41d4-a716-446655440000",
      },
    });

    await harness.drain();

    const binding = await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId));
    expect(binding._tag).toBe("Some");
    if (binding._tag === "Some") {
      expect(binding.value.provider).toBe("claudeAgent");
      expect(binding.value.resumeCursor).toEqual({
        ...staleResumeCursor,
        threadId,
        resume: "550e8400-e29b-41d4-a716-446655440000",
      });
    }
  });

  it("preserves the existing Claude resume cursor when thread.started reports a synthetic placeholder id", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const existingResumeCursor = {
      threadId,
      resume: "11111111-1111-4111-8111-111111111111",
      resumeSessionAt: "assistant-1",
      turnCount: 1,
      approximateConversationChars: 128,
      compactionRecommendationEmitted: false,
    };

    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: existingResumeCursor,
      }),
    );

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-claude-thread-started-placeholder"),
      provider: "claudeAgent",
      createdAt: new Date().toISOString(),
      threadId,
      payload: {
        providerThreadId: "claude-thread-placeholder",
      },
    });

    await harness.drain();

    const binding = await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId));
    expect(binding._tag).toBe("Some");
    if (binding._tag === "Some") {
      expect(binding.value.provider).toBe("claudeAgent");
      expect(binding.value.resumeCursor).toEqual({
        ...existingResumeCursor,
        threadId,
      });
    }
  });

  it("preserves the existing Claude resume cursor when thread.started reports a non-UUID session id", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const existingResumeCursor = {
      threadId,
      resume: "11111111-1111-4111-8111-111111111111",
      resumeSessionAt: "assistant-1",
      turnCount: 1,
      approximateConversationChars: 128,
      compactionRecommendationEmitted: false,
    };

    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: existingResumeCursor,
      }),
    );

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-claude-thread-started-invalid"),
      provider: "claudeAgent",
      createdAt: new Date().toISOString(),
      threadId,
      payload: {
        providerThreadId: "actual-claude-session-id",
      },
    });

    await harness.drain();

    const binding = await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId));
    expect(binding._tag).toBe("Some");
    if (binding._tag === "Some") {
      expect(binding.value.provider).toBe("claudeAgent");
      expect(binding.value.resumeCursor).toEqual({
        ...existingResumeCursor,
        threadId,
      });
    }
  });

  it("preserves existing non-Claude resume cursor fields when thread.started refreshes threadId", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const staleResumeCursor = {
      threadId: "provider-thread-old",
      checkpointRef: "checkpoint-123",
      extraState: {
        stable: true,
      },
    };

    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        runtimeMode: "approval-required",
        resumeCursor: staleResumeCursor,
      }),
    );

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-codex-thread-started"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId,
      payload: {
        providerThreadId: "provider-thread-new",
      },
    });

    await harness.drain();

    const binding = await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId));
    expect(binding._tag).toBe("Some");
    if (binding._tag === "Some") {
      expect(binding.value.resumeCursor).toEqual({
        ...staleResumeCursor,
        threadId: "provider-thread-new",
      });
    }
  });

  it("ignores thread.started resume cursor refreshes when providerThreadId is empty", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const existingResumeCursor = {
      threadId: "provider-thread-existing",
      opaque: "cursor-1",
    };

    await Effect.runPromise(
      harness.providerSessionDirectory.upsert({
        threadId,
        provider: "codex",
        runtimeMode: "approval-required",
        resumeCursor: existingResumeCursor,
      }),
    );

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started-empty-provider-id"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId,
      payload: {
        providerThreadId: "   ",
      },
    });

    await harness.drain();

    const binding = await Effect.runPromise(harness.providerSessionDirectory.getBinding(threadId));
    expect(binding._tag).toBe("Some");
    if (binding._tag === "Some") {
      expect(binding.value.resumeCursor).toEqual(existingResumeCursor);
    }
  });

  it("stores compact changed-file previews for file-change tool activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-file-change-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        data: {
          item: {
            changes: [{ path: "README.md" }],
          },
        },
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-file-change-completed",
      ),
    );

    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-file-change-completed",
    );
    expect(activity?.payload).toMatchObject({
      itemType: "file_change",
      status: "completed",
      title: "File change",
      changedFiles: ["README.md"],
    });
    expect(activity?.payload).not.toHaveProperty("data");
  });

  it("stores compact command previews for command tool activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-completed-preview"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-preview"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Ran command",
        data: {
          item: {
            command: ["bun", "run", "lint"],
          },
        },
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-command-completed-preview",
      ),
    );

    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-command-completed-preview",
    );
    expect(activity?.payload).toMatchObject({
      itemType: "command_execution",
      status: "completed",
      title: "Ran command",
      command: "bun run lint",
    });
    expect(activity?.payload).not.toHaveProperty("data");
  });

  it("canonicalizes grep-style search command titles for activities and command executions", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const command =
      "rg -n 'chat\\.newLocal|chat\\.scrollToBottom|workflow\\.new|KeybindingCommand|shortcutCommand' apps packages | head -n 300";
    const summary =
      "Searching apps, packages for chat.newLocal, chat.scrollToBottom, workflow.new, …";

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-command-search-updated"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-search"),
      itemId: asItemId("item-command-search"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Ran command",
        detail: command,
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-search-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-search"),
      itemId: asItemId("item-command-search"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Ran command",
        detail: command,
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-command-search-completed",
      ),
    );

    const updatedActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-command-search-updated",
    );
    const completedActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-command-search-completed",
    );

    expect(updatedActivity?.summary).toBe(summary);
    expect(updatedActivity?.payload).toMatchObject({
      itemType: "command_execution",
      title: summary,
      detail: command,
    });
    expect(completedActivity?.summary).toBe(summary);
    expect(completedActivity?.payload).toMatchObject({
      itemType: "command_execution",
      title: summary,
      detail: command,
    });

    const result = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecutions({
        threadId: asThreadId("thread-1"),
      }),
    );

    expect(result.executions).toHaveLength(1);
    expect(result.executions[0]?.title).toBe(summary);
    expect(result.executions[0]?.command).toBe(command);
  });

  it("preserves explicit provider titles for grep-style search commands", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const command = 'git grep -n "CommandTranscriptCard"';

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-search-provider-title"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-search-provider-title"),
      itemId: asItemId("item-command-search-provider-title"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Search workspace",
        detail: command,
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.id === "evt-command-search-provider-title",
      ),
    );

    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-command-search-provider-title",
    );
    expect(activity?.summary).toBe("Search workspace");
    expect(activity?.payload).toMatchObject({
      itemType: "command_execution",
      title: "Search workspace",
      detail: command,
    });

    const result = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecutions({
        threadId: asThreadId("thread-1"),
      }),
    );

    expect(result.executions).toHaveLength(1);
    expect(result.executions[0]?.title).toBe("Search workspace");
  });

  it("interrupts a command still running when its native Codex thread closes", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("settled-turn");
    const now = new Date().toISOString();
    const base = { provider: "codex", createdAt: now, threadId, turnId } as const;
    harness.emit({
      ...base,
      type: "turn.started",
      eventId: asEventId("evt-close-turn-started"),
      payload: {},
    });
    harness.emit({
      ...base,
      type: "turn.completed",
      eventId: asEventId("evt-close-turn-completed"),
      payload: { state: "completed" },
    });
    await runtime!.runPromise(
      Effect.gen(function* () {
        const manager = new CodexAppServerManager();
        const adapter = yield* makeCodexAdapter({ manager });
        for (const itemId of ["closing", "unrelated", "unscoped"]) {
          manager.emit("event", {
            ...base,
            kind: "notification",
            method: "item/started",
            id: asEventId("evt-command-" + itemId),
            itemId: asItemId(itemId),
            payload: {
              ...(itemId !== "unscoped" ? { threadId: itemId } : {}),
              turnId,
              item: { id: itemId, type: "commandExecution", command: "sleep 60" },
            },
          });
        }
        manager.emit("event", {
          ...base,
          kind: "notification",
          method: "thread/closed",
          id: asEventId("evt-native-thread-closed"),
          payload: { threadId: "closing" },
        });
        yield* adapter.streamEvents.pipe(
          Stream.take(4),
          Stream.runForEach((event) => Effect.sync(() => harness.emit(event))),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
    await harness.drain();
    const result = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecutions({ threadId }),
    );
    expect(result.executions).toHaveLength(3);
    expect(result.executions.find((item) => item.providerItemId === "closing")?.status).toBe(
      "interrupted",
    );
    expect(result.executions.find((item) => item.providerItemId === "unrelated")?.status).toBe(
      "running",
    );
    expect(result.executions.find((item) => item.providerItemId === "unscoped")?.status).toBe(
      "running",
    );
    const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
      (item) => item.id === threadId,
    );
    expect(thread?.latestTurn?.state).toBe("completed");
  });

  for (const afterTurn of [false, true]) {
    it(`captures late command output after ${afterTurn ? "turn" : "item"} completion`, async () => {
      const harness = await createHarness();
      const reads = vi.spyOn(harness.threadCommandExecutionQuery, "getThreadCommandExecution");
      const now = new Date().toISOString();

      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-command-turn-started"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-command-output"),
        payload: {},
      });
      harness.emit({
        type: "item.started",
        eventId: asEventId("evt-command-started"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-command-output"),
        itemId: asItemId("item-command-output"),
        payload: {
          itemType: "command_execution",
          status: "in_progress",
          title: "Ran command",
          detail: "/bin/zsh -lc 'uname -a'",
        },
      });
      harness.emit({
        type: "item.completed",
        eventId: asEventId("evt-command-completed"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-command-output"),
        itemId: asItemId("item-command-output"),
        payload: {
          itemType: "command_execution",
          status: "completed",
          title: "Ran command",
          detail: "/bin/zsh -lc 'uname -a'",
        },
      });
      const completeTurn = () =>
        harness.emit({
          type: "turn.completed",
          eventId: asEventId("evt-command-turn-completed"),
          provider: "codex",
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-command-output"),
          payload: { state: "completed" },
        });
      if (afterTurn) {
        completeTurn();
        await harness.drain();
        harness.emit({
          type: "content.delta",
          eventId: asEventId("evt-command-wrong-turn"),
          provider: "codex",
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("wrong-turn"),
          itemId: asItemId("item-command-output"),
          payload: { streamKind: "command_output", delta: "wrong output\n" },
        });
      }
      harness.emit({
        type: "content.delta",
        eventId: asEventId("evt-command-output"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-command-output"),
        itemId: asItemId("item-command-output"),
        payload: {
          streamKind: "command_output",
          delta: "Darwin kernel-version\n",
        },
      });
      if (!afterTurn) completeTurn();

      await harness.drain();

      const result = await Effect.runPromise(
        harness.threadCommandExecutionQuery.getThreadCommandExecutions({
          threadId: asThreadId("thread-1"),
        }),
      );

      expect(result.executions).toHaveLength(1);
      expect(result.executions[0]?.command).toBe("/bin/zsh -lc 'uname -a'");
      expect(result.executions[0]?.cwd).toBe(harness.workspaceRoot);
      expect(reads).not.toHaveBeenCalled();
      const detail = await Effect.runPromise(
        harness.threadCommandExecutionQuery.getThreadCommandExecution({
          threadId: asThreadId("thread-1"),
          commandExecutionId: result.executions[0]!.id,
        }),
      );
      expect(detail.commandExecution?.output).toBe("Darwin kernel-version\n");
    });
  }

  describe("PRs a command creates", () => {
    const prUrl = "https://github.com/lopes-felipe/f5/pull/493";
    const linksOf = async (harness: Awaited<ReturnType<typeof createHarness>>) =>
      (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (thread) => thread.id === asThreadId("thread-1"),
      )?.pullRequests ?? [];
    const runCommand = async (input: {
      readonly key: string;
      readonly provider: "codex" | "claudeAgent" | "antigravity";
      readonly detail: string;
      readonly status: "completed" | "failed";
      readonly output: string;
      readonly outputAfterCompletion?: boolean;
      readonly gitLabLinking?: boolean;
      readonly fullCommand?: string;
    }) => {
      const harness = await createHarness({
        settings: { autoLinkShellCreatedMergeRequests: input.gitLabLinking ?? false },
      });
      const now = new Date().toISOString();
      const base = {
        provider: input.provider,
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId(`turn-${input.key}`),
      } as const;
      const item = { ...base, itemId: asItemId(`item-${input.key}`) } as const;
      const output = () =>
        harness.emit({
          ...item,
          type: "content.delta",
          eventId: asEventId(`evt-${input.key}-output`),
          payload: { streamKind: "command_output", delta: input.output },
        });
      harness.emit({
        ...base,
        type: "turn.started",
        eventId: asEventId(`evt-${input.key}-turn`),
        payload: {},
      });
      harness.emit({
        ...item,
        type: "item.started",
        eventId: asEventId(`evt-${input.key}-started`),
        payload: {
          itemType: "command_execution",
          status: "inProgress",
          title: "Command run",
          detail: input.detail,
          ...(input.fullCommand
            ? { data: { toolName: "Bash", input: { command: input.fullCommand } } }
            : {}),
        },
      });
      if (!input.outputAfterCompletion) output();
      harness.emit({
        ...item,
        type: "item.completed",
        eventId: asEventId(`evt-${input.key}-completed`),
        payload: {
          itemType: "command_execution",
          status: input.status,
          title: "Command run",
          detail: input.detail,
        },
      });
      if (input.outputAfterCompletion) output();
      harness.emit({
        ...base,
        type: "turn.completed",
        eventId: asEventId(`evt-${input.key}-turn-completed`),
        payload: { state: "completed" },
      });
      await harness.drain();
      return harness;
    };

    it("links the PR a completed Claude gh pr create printed", async () => {
      const harness = await runCommand({
        key: "claude-pr",
        provider: "claudeAgent",
        detail: 'Bash: cd /tmp/wt && gh pr create --base main --title "Fix preview"',
        status: "completed",
        output: `Creating pull request\n${prUrl}\n`,
      });
      expect(await linksOf(harness)).toEqual([
        {
          provider: "github",
          host: "github.com",
          repository: "lopes-felipe/f5",
          number: 493,
          title: "Fix preview",
          url: prUrl,
        },
      ]);
    });
    it("links the PR an ACP agent's gh pr create printed, as for other agents", async () => {
      const harness = await runCommand({
        key: "antigravity-pr",
        provider: "antigravity",
        detail: "gh pr create --fill",
        status: "completed",
        output: `Creating pull request\n${prUrl}\n`,
      });
      expect((await linksOf(harness)).map((link) => link.number)).toEqual([493]);
    });
    it.each([false, true])("honors the GitLab linking preference: %s", async (enabled) => {
      const harness = await runCommand({
        key: "gitlab-" + enabled,
        provider: "claudeAgent",
        detail: "Bash: glab mr create --fill",
        status: "completed",
        output: "https://gitlab.com/team/repo/-/merge_requests/7\n",
        outputAfterCompletion: true,
        gitLabLinking: enabled,
      });
      const links = await linksOf(harness);
      expect(links.map((link) => link.number)).toEqual(enabled ? [7] : []);
    });
    it("uses the complete Claude command instead of its truncated display summary", async () => {
      const fullCommand =
        'gh pr create --body "' + "body mentions gh api and gh pr list. ".repeat(30) + '"';
      const harness = await runCommand({
        key: "long-claude-body",
        provider: "claudeAgent",
        detail: "Bash: " + fullCommand.slice(0, 400) + "…",
        fullCommand,
        status: "completed",
        output: prUrl,
      });
      expect((await linksOf(harness)).map((link) => link.number)).toEqual([493]);
      const ambiguous = await runCommand({
        key: "long-claude-trailing-lookup",
        provider: "claudeAgent",
        detail: "Bash: " + fullCommand.slice(0, 400) + "…",
        fullCommand: fullCommand + "; gh pr view feature --json url",
        status: "completed",
        output: prUrl,
      });
      expect(await linksOf(ambiguous)).toEqual([]);
    });

    it("links a PR whose URL arrives after the command completed", async () => {
      const harness = await runCommand({
        key: "codex-late-pr",
        provider: "codex",
        detail: "/bin/zsh -lc 'gh pr create --fill'",
        status: "completed",
        output: `${prUrl}\n`,
        outputAfterCompletion: true,
      });
      expect((await linksOf(harness)).map((link) => link.number)).toEqual([493]);
    });

    it("links nothing for a failed run or another command", async () => {
      const failed = await runCommand({
        key: "failed-pr",
        provider: "codex",
        detail: "/bin/zsh -lc 'gh pr create --fill'",
        status: "failed",
        output: prUrl,
      });
      expect(await linksOf(failed)).toEqual([]);
      const viewed = await runCommand({
        key: "viewed-pr",
        provider: "codex",
        detail: "/bin/zsh -lc 'gh pr view 493 --json url'",
        status: "completed",
        output: prUrl,
      });
      expect(await linksOf(viewed)).toEqual([]);
    });
  });

  it("stores the Claude Bash description and keeps it across later updates", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const toolInput = {
      command: "df -h /System/Volumes/Data",
      description: "Check free disk space",
      run_in_background: true,
    };

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-command-description-turn-started"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-description"),
      payload: {},
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-command-description-started"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-description"),
      itemId: asItemId("item-command-description"),
      payload: {
        itemType: "command_execution",
        status: "inProgress",
        title: "Command run",
        detail: `Bash: ${toolInput.command}`,
        data: { toolName: "Bash", input: toolInput },
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-description-completed"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-description"),
      itemId: asItemId("item-command-description"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Command run — completed",
        detail: `Bash: ${toolInput.command}`,
      },
    });

    await harness.drain();

    const result = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecutions({
        threadId: asThreadId("thread-1"),
      }),
    );

    expect(result.executions).toHaveLength(1);
    expect(result.executions[0]?.description).toBe("Check free disk space");
    expect(result.executions[0]?.status).toBe("completed");
    expect(result.executions[0]?.title).toBe("Command run — completed");

    // After a restart the ingestion has no in-memory state, so a later record
    // arrives without the description; the projection must keep the stored one.
    const recorded = result.executions[0]!;
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.command-execution.record",
        commandId: CommandId.makeUnsafe("cmd-command-description-after-restart"),
        threadId: asThreadId("thread-1"),
        commandExecution: {
          id: recorded.id,
          turnId: recorded.turnId,
          providerItemId: recorded.providerItemId,
          command: recorded.command,
          title: recorded.title,
          status: "completed",
          detail: recorded.detail,
          exitCode: 0,
          startedAt: recorded.startedAt,
          completedAt: recorded.completedAt,
          updatedAt: new Date(Date.parse(recorded.updatedAt) + 1_000).toISOString(),
        },
        createdAt: new Date().toISOString(),
      }),
    );
    await harness.drain();

    const afterRestart = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecutions({
        threadId: asThreadId("thread-1"),
      }),
    );
    expect(afterRestart.executions[0]?.description).toBe("Check free disk space");
    expect(afterRestart.executions[0]?.exitCode).toBe(0);
  });

  it("keeps the background marker when a backgrounded search gets a derived title", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const command = "rg -n needle apps packages";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-command-bg-search-turn-started"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-bg-search"),
      payload: {},
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-bg-search-completed"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-bg-search"),
      itemId: asItemId("item-command-bg-search"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Command run — completed",
        detail: `Bash: ${command}`,
        data: { toolName: "Bash", input: { command, run_in_background: true } },
      },
    });

    await harness.drain();

    const result = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecutions({
        threadId: asThreadId("thread-1"),
      }),
    );

    expect(result.executions).toHaveLength(1);
    expect(result.executions[0]?.title).toBe("Searching apps, packages for needle — completed");
    expect(commandExecutionBackgroundStatus(result.executions[0]!)).toBe("completed");
  });

  it("captures command output deltas that arrive before the lifecycle record", async () => {
    const harness = await createHarness();
    const reads = vi.spyOn(harness.threadCommandExecutionQuery, "getThreadCommandExecution");
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-command-early-output-turn-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-early-output"),
      payload: {},
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-command-early-output"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-early-output"),
      itemId: asItemId("item-command-early-output"),
      payload: {
        streamKind: "command_output",
        delta: "/Users/felipelopes/dev/project\n",
      },
    });
    for (let index = 0; index < 10; index++)
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-command-early-output-${index}`),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-command-early-output"),
        itemId: asItemId("item-command-early-output"),
        payload: { streamKind: "command_output", delta: `line ${index}\n` },
      });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-command-early-output-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-early-output"),
      itemId: asItemId("item-command-early-output"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Ran command",
        detail: "/bin/zsh -lc 'pwd'",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-early-output-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-early-output"),
      itemId: asItemId("item-command-early-output"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Ran command",
        detail: "/bin/zsh -lc 'pwd'",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-command-early-output-turn-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-early-output"),
      payload: {
        state: "completed",
      },
    });

    await harness.drain();

    const result = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecutions({
        threadId: asThreadId("thread-1"),
      }),
    );

    expect(result.executions).toHaveLength(1);
    expect(result.executions[0]?.command).toBe("/bin/zsh -lc 'pwd'");
    expect(reads).toHaveBeenCalledTimes(1);
    const detail = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecution({
        threadId: asThreadId("thread-1"),
        commandExecutionId: result.executions[0]!.id,
      }),
    );
    expect(detail.commandExecution?.output).toContain("/Users/felipelopes/dev/project");
    expect(detail.commandExecution?.output).toContain("line 9\n");
  });

  it("records ACP command output, rawOutput exit codes and tool summaries", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const turnId = asTurnId("turn-acp-command");
    const itemId = asItemId("call-acp-command");
    const data = {
      command: "false",
      input: { description: "Check the failing script" },
      rawInput: { CommandLine: "false", toolSummary: "Check the failing script" },
    };

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-acp-command-turn-started"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      payload: {},
    });
    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-acp-command-updated"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: { itemType: "command_execution", status: "inProgress", title: "false", data },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-acp-command-output"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: { streamKind: "command_output", delta: "boom\n" },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-acp-command-completed"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "false",
        data: { ...data, rawOutput: { output: "boom\n", exit_code: 2 } },
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-acp-command-turn-completed"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      payload: { state: "completed" },
    });

    await harness.drain();

    const result = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecutions({
        threadId: asThreadId("thread-1"),
      }),
    );
    expect(result.executions).toHaveLength(1);
    expect(result.executions[0]).toMatchObject({
      command: "false",
      status: "failed",
      exitCode: 2,
      description: "Check the failing script",
    });
    const detail = await Effect.runPromise(
      harness.threadCommandExecutionQuery.getThreadCommandExecution({
        threadId: asThreadId("thread-1"),
        commandExecutionId: result.executions[0]!.id,
      }),
    );
    expect(detail.commandExecution?.output).toBe("boom\n");
  });

  it("records exact file-change transcripts with compact activity fileChangeIds", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const fileChangeId = "filechange:thread-1:item-file-change";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-file-change-turn-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change"),
      payload: {},
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-file-change-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change"),
      itemId: asItemId("item-file-change"),
      payload: {
        itemType: "file_change",
        status: "in_progress",
        title: "File change",
        detail: "Apply patch",
        data: {
          item: {
            changes: [
              {
                path: "README.md",
                kind: { type: "update", move_path: null },
                diff: "@@ -1 +1,2 @@\n hello\n+world\n",
              },
            ],
          },
        },
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-file-change-output"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change"),
      itemId: asItemId("item-file-change"),
      payload: {
        streamKind: "file_change_output",
        delta: "Success. Updated the following files:\nM README.md\n",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-file-change-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change"),
      itemId: asItemId("item-file-change"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        detail: "Apply patch",
        data: {
          item: {
            changes: [
              {
                path: "README.md",
                kind: { type: "update", move_path: null },
                diff: "@@ -1 +1,2 @@\n hello\n+world\n",
              },
            ],
          },
        },
      },
    });

    await harness.drain();

    const summaries = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChanges({
        threadId: asThreadId("thread-1"),
      }),
    );
    expect(summaries.fileChanges).toHaveLength(1);
    expect(summaries.fileChanges[0]).toMatchObject({
      id: fileChangeId,
      status: "completed",
      changedFiles: ["README.md"],
      hasPatch: true,
    });

    const exact = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChange({
        threadId: asThreadId("thread-1"),
        fileChangeId: OrchestrationFileChangeId.makeUnsafe(fileChangeId),
      }),
    );
    expect(exact.fileChange?.patch).toBe(
      [
        "diff --git a/README.md b/README.md",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -1 +1,2 @@",
        " hello",
        "+world",
        "",
      ].join("\n"),
    );

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const completedActivity = readModel.threads
      .find((thread) => thread.id === asThreadId("thread-1"))
      ?.activities.find((activity) => activity.id === asEventId("evt-file-change-completed"));
    const toolPayload = completedActivity
      ? readToolActivityPayload(completedActivity.payload)
      : null;
    expect(toolPayload?.fileChangeId).toBe(fileChangeId);
  });

  it("synthesizes a file-change patch from Claude structured changes when the provider emits no patch", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const fileChangeId = "filechange:thread-1:item-claude-write";
    // Produced by ClaudeAdapter.buildToolLifecycleData for a Write tool call.
    const changes = buildClaudeFileChangeStructuredChanges("Write", {
      file_path: "scratch-test.txt",
      content: "This is a harmless scratch file.\n",
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-claude-write-turn-started"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-write"),
      payload: {},
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-claude-write-completed"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-write"),
      itemId: asItemId("item-claude-write"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        detail: "scratch-test.txt",
        // Claude attaches `changes` at the top level of `data` (no Codex-style
        // `item` wrapper); the shared ingestion path must still synthesize a patch.
        data: {
          toolName: "Write",
          input: { file_path: "scratch-test.txt", content: "This is a harmless scratch file.\n" },
          changes,
        },
      },
    });

    await harness.drain();

    const summaries = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChanges({
        threadId: asThreadId("thread-1"),
      }),
    );
    expect(summaries.fileChanges).toHaveLength(1);
    expect(summaries.fileChanges[0]).toMatchObject({
      id: fileChangeId,
      status: "completed",
      changedFiles: ["scratch-test.txt"],
      hasPatch: true,
    });

    const exact = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChange({
        threadId: asThreadId("thread-1"),
        fileChangeId: OrchestrationFileChangeId.makeUnsafe(fileChangeId),
      }),
    );
    expect(exact.fileChange?.patch).toContain("new file mode 100644");
    expect(exact.fileChange?.patch).toContain("+This is a harmless scratch file.");
  });

  it("records the edited path of an ACP file change whose patch was omitted", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const content = [{ type: "diff", path: "src/omitted.ts", patch: { format: "omitted" } }];

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-acp-omitted-turn-started"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-acp-omitted"),
      payload: {},
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-acp-omitted-completed"),
      provider: "antigravity",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-acp-omitted"),
      itemId: asItemId("item-acp-omitted"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File src/omitted.ts",
        // As makeAcpToolCallEvent attaches it.
        data: { content, changes: acpFileChanges(content) },
      },
    });

    await harness.drain();

    const summaries = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChanges({
        threadId: asThreadId("thread-1"),
      }),
    );
    expect(summaries.fileChanges).toHaveLength(1);
    expect(summaries.fileChanges[0]).toMatchObject({
      status: "completed",
      changedFiles: ["src/omitted.ts"],
      hasPatch: false,
    });
  });

  it("preserves existing unified diff file headers without duplicating them", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const fileChangeId = "filechange:thread-1:item-file-change-headers";
    const fullHeaderDiff = [
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1,2 @@",
      " hello",
      "+world",
      "",
    ].join("\n");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-file-change-headers-turn-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-headers"),
      payload: {},
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-file-change-headers-output"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-headers"),
      itemId: asItemId("item-file-change-headers"),
      payload: {
        streamKind: "file_change_output",
        delta: "Success. Updated the following files:\nM README.md\n",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-file-change-headers-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-headers"),
      itemId: asItemId("item-file-change-headers"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        detail: "Apply patch",
        data: {
          item: {
            changes: [
              {
                path: "README.md",
                kind: { type: "update", move_path: null },
                diff: fullHeaderDiff,
              },
            ],
          },
        },
      },
    });

    await harness.drain();

    const exact = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChange({
        threadId: asThreadId("thread-1"),
        fileChangeId: OrchestrationFileChangeId.makeUnsafe(fileChangeId),
      }),
    );

    expect(exact.fileChange?.patch).toBe(
      [
        "diff --git a/README.md b/README.md",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -1 +1,2 @@",
        " hello",
        "+world",
        "",
      ].join("\n"),
    );
  });

  it("records rename-only file-change transcripts when move_path is present without hunks", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const fileChangeId = "filechange:thread-1:item-file-change-rename";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-file-change-rename-turn-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-rename"),
      payload: {},
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-file-change-rename-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-rename"),
      itemId: asItemId("item-file-change-rename"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        detail: "Rename file",
        data: {
          item: {
            changes: [
              {
                path: "src/old-name.ts",
                kind: { type: "update", move_path: "src/new-name.ts" },
              },
            ],
          },
        },
      },
    });

    await harness.drain();

    const exact = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChange({
        threadId: asThreadId("thread-1"),
        fileChangeId: OrchestrationFileChangeId.makeUnsafe(fileChangeId),
      }),
    );

    expect(exact.fileChange?.patch).toBe(
      [
        "diff --git a/src/old-name.ts b/src/new-name.ts",
        "rename from src/old-name.ts",
        "rename to src/new-name.ts",
        "",
      ].join("\n"),
    );
  });

  it("preserves no-newline markers for synthesized add/delete patches and keeps multi-file order", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const fileChangeId = "filechange:thread-1:item-file-change-no-newline";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-file-change-no-newline-turn-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-no-newline"),
      payload: {},
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-file-change-no-newline-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-no-newline"),
      itemId: asItemId("item-file-change-no-newline"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        detail: "Apply patch",
        data: {
          item: {
            changes: [
              {
                path: "src/add-no-newline.ts",
                kind: { type: "add" },
                diff: "export const added = true;",
              },
              {
                path: "src/delete-no-newline.ts",
                kind: { type: "delete" },
                diff: "export const deleted = true;",
              },
            ],
          },
        },
      },
    });

    await harness.drain();

    const exact = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChange({
        threadId: asThreadId("thread-1"),
        fileChangeId: OrchestrationFileChangeId.makeUnsafe(fileChangeId),
      }),
    );

    expect(exact.fileChange?.patch).toBe(
      [
        "diff --git a/src/add-no-newline.ts b/src/add-no-newline.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/add-no-newline.ts",
        "@@ -0,0 +1 @@",
        "+export const added = true;",
        "\\ No newline at end of file",
        "diff --git a/src/delete-no-newline.ts b/src/delete-no-newline.ts",
        "deleted file mode 100644",
        "--- a/src/delete-no-newline.ts",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-export const deleted = true;",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
  });

  it("synthesizes a completed file-change transcript when output arrives before lifecycle", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const fileChangeId = "filechange:thread-1:item-file-change-early";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-file-change-early-turn-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-early"),
      payload: {},
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-file-change-early-output"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-early"),
      itemId: asItemId("item-file-change-early"),
      payload: {
        streamKind: "file_change_output",
        delta: "Success. Updated the following files:\nA src/example.ts\n",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-file-change-early-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-early"),
      itemId: asItemId("item-file-change-early"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        detail: "Apply patch",
        data: {
          item: {
            changes: [
              {
                path: "src/example.ts",
                kind: { type: "add" },
                diff: "export const example = true;\n",
              },
            ],
          },
        },
      },
    });

    await harness.drain();

    const exact = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChange({
        threadId: asThreadId("thread-1"),
        fileChangeId: OrchestrationFileChangeId.makeUnsafe(fileChangeId),
      }),
    );
    expect(exact.fileChange).toMatchObject({
      id: fileChangeId,
      status: "completed",
      changedFiles: ["src/example.ts"],
    });
    expect(exact.fileChange?.patch).toBe(
      [
        "diff --git a/src/example.ts b/src/example.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/example.ts",
        "@@ -0,0 +1 @@",
        "+export const example = true;",
        "",
      ].join("\n"),
    );
  });

  it("finalizes partial file-change transcripts as interrupted on aborted turns", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const fileChangeId = "filechange:thread-1:item-file-change-interrupted";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-file-change-interrupted-turn-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-interrupted"),
      payload: {},
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-file-change-interrupted-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-interrupted"),
      itemId: asItemId("item-file-change-interrupted"),
      payload: {
        itemType: "file_change",
        status: "in_progress",
        title: "File change",
        detail: "Apply patch",
        data: {
          item: {
            changes: [
              {
                path: "src/interrupted.ts",
                kind: { type: "delete" },
                diff: "export const interrupted = true;\n",
              },
            ],
          },
        },
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-file-change-interrupted-output"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-interrupted"),
      itemId: asItemId("item-file-change-interrupted"),
      payload: {
        streamKind: "file_change_output",
        delta: "Success. Updated the following files:\nD src/interrupted.ts\n",
      },
    });
    harness.emit({
      type: "turn.aborted",
      eventId: asEventId("evt-file-change-interrupted-aborted"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-file-change-interrupted"),
      payload: {
        reason: "user_cancelled",
      },
    } as ProviderRuntimeEvent);

    await harness.drain();

    const exact = await Effect.runPromise(
      harness.threadFileChangeQuery.getThreadFileChange({
        threadId: asThreadId("thread-1"),
        fileChangeId: OrchestrationFileChangeId.makeUnsafe(fileChangeId),
      }),
    );
    expect(exact.fileChange).toMatchObject({
      id: fileChangeId,
      status: "interrupted",
      changedFiles: ["src/interrupted.ts"],
    });
    expect(exact.fileChange?.patch).toBe(
      [
        "diff --git a/src/interrupted.ts b/src/interrupted.ts",
        "deleted file mode 100644",
        "--- a/src/interrupted.ts",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-export const interrupted = true;",
        "",
      ].join("\n"),
    );
  });

  it("never lets a provider name overwrite a title the user set", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-user-rename"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        title: "My own title",
      }),
    );
    harness.emit({
      type: "thread.metadata.updated",
      eventId: asEventId("evt-provider-rename-after-user"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: { name: "Provider name" },
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-after-provider-rename"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-after-rename"),
      createdAt: now,
      payload: {},
    });
    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.latestTurn?.turnId === "turn-after-rename",
    );
    expect(thread.title).toBe("My own title");
  });

  it("consumes P1 runtime events into thread metadata, diff checkpoints, and activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("p1-start"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      createdAt: now,
      payload: {},
    });

    harness.emit({
      type: "thread.metadata.updated",
      eventId: asEventId("evt-thread-metadata-updated"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        name: "Renamed by provider",
        metadata: { source: "provider" },
      },
    });

    harness.emit({
      type: "turn.plan.updated",
      eventId: asEventId("evt-turn-plan-updated"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      payload: {
        explanation: "Working through the plan",
        plan: [
          { step: "Inspect files", status: "completed" },
          { step: "Apply patch", status: "in_progress" },
        ],
      },
    });

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-item-updated"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      itemId: asItemId("item-p1-tool"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Run tests",
        detail: "bun test",
        data: { pid: 123 },
      },
    });

    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-runtime-warning"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      payload: {
        message: "Provider got slow",
        detail: { latencyMs: 1500 },
      },
    });

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-turn-diff-updated"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      itemId: asItemId("item-p1-assistant"),
      payload: {
        unifiedDiff: "diff --git a/file.txt b/file.txt\n+hello\n",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.title === "Renamed by provider" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "turn.plan.updated",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.updated",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "runtime.warning",
        ) &&
        entry.checkpoints.some(
          (checkpoint: ProviderRuntimeTestCheckpoint) => checkpoint.turnId === "turn-p1",
        ),
    );

    expect(thread.title).toBe("Renamed by provider");

    const planActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-turn-plan-updated",
    );
    const planPayload =
      planActivity?.payload && typeof planActivity.payload === "object"
        ? (planActivity.payload as Record<string, unknown>)
        : undefined;
    expect(planActivity?.kind).toBe("turn.plan.updated");
    expect(Array.isArray(planPayload?.plan)).toBe(true);

    const toolUpdate = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-item-updated",
    );
    const toolUpdatePayload =
      toolUpdate?.payload && typeof toolUpdate.payload === "object"
        ? (toolUpdate.payload as Record<string, unknown>)
        : undefined;
    expect(toolUpdate?.kind).toBe("tool.updated");
    expect(toolUpdatePayload?.itemType).toBe("command_execution");
    expect(toolUpdatePayload?.status).toBe("inProgress");
    expect(toolUpdatePayload).not.toHaveProperty("data");

    const warning = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-runtime-warning",
    );
    const warningPayload =
      warning?.payload && typeof warning.payload === "object"
        ? (warning.payload as Record<string, unknown>)
        : undefined;
    expect(warning?.kind).toBe("runtime.warning");
    expect(warningPayload?.message).toBe("Provider got slow");

    const checkpoint = thread.checkpoints.find(
      (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-p1",
    );
    expect(checkpoint?.status).toBe("missing");
    expect(checkpoint?.assistantMessageId).toBe("assistant:item-p1-assistant");
    expect(checkpoint?.checkpointRef).toBe("provider-diff:evt-turn-diff-updated");
  });

  const emitRepeatToolEvents = async (
    harness: Awaited<ReturnType<typeof createHarness>>,
    options: { readonly drainEach: boolean },
  ) => {
    const now = new Date().toISOString();
    const settle = () => (options.drainEach ? harness.drain() : Promise.resolve());
    const update = (eventId: string, detail: string, itemId = "item-repeat-tool") => {
      harness.emit({
        type: "item.updated",
        eventId: asEventId(eventId),
        provider: "opencode",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-repeat"),
        itemId: asItemId(itemId),
        payload: { itemType: "command_execution", status: "in_progress", title: "Run", detail },
      });
      return settle();
    };

    harness.emit({
      type: "turn.started",
      eventId: asEventId("repeat-start"),
      provider: "opencode",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-repeat"),
      createdAt: now,
      payload: {},
    });
    await settle();
    await update("repeat-1", "bun test");
    await update("repeat-2", "bun test");
    await update("repeat-3", "bun test --watch");
    await update("repeat-4", "bun test");
    await update("repeat-other", "bun test", "item-other-tool");
    harness.emit({
      type: "item.completed",
      eventId: asEventId("repeat-done"),
      provider: "opencode",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-repeat"),
      itemId: asItemId("item-repeat-tool"),
      payload: { itemType: "command_execution", status: "completed", title: "Run" },
    });
    await settle();
    await update("repeat-5", "bun test");

    return waitForThread(harness.engine, (entry) =>
      entry.activities.some((activity: ProviderRuntimeTestActivity) => activity.id === "repeat-5"),
    );
  };

  it("skips a tool update only when it matches the last update for that item", async () => {
    const harness = await createHarness();
    const thread = await emitRepeatToolEvents(harness, { drainEach: true });
    expect(
      thread.activities
        .filter((activity: ProviderRuntimeTestActivity) => activity.kind === "tool.updated")
        .map((activity: ProviderRuntimeTestActivity) => activity.id)
        .toSorted(),
    ).toEqual(["repeat-1", "repeat-3", "repeat-4", "repeat-5", "repeat-other"]);
  });

  it("appends only the newest tool update per item within the coalescing window", async () => {
    const harness = await createHarness();
    const thread = await emitRepeatToolEvents(harness, { drainEach: false });
    // The completion flushes the pending updates, and the update after it starts a new window.
    expect(
      thread.activities
        .filter((activity: ProviderRuntimeTestActivity) => activity.kind === "tool.updated")
        .map((activity: ProviderRuntimeTestActivity) => activity.id)
        .toSorted(),
    ).toEqual(["repeat-4", "repeat-5", "repeat-other"]);
  });

  it("keeps appending a tool's progress while its updates arrive faster than the window", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const appended = async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      return (
        readModel.threads
          .find((entry) => entry.id === "thread-1")
          ?.activities.filter(
            (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.updated",
          ).length ?? 0
      );
    };

    // A replacement must keep the open window's deadline instead of restarting it.
    let count = 0;
    for (let index = 0; index < 100 && count === 0; index += 1) {
      harness.emit({
        type: "item.updated",
        eventId: asEventId(`chatty-${index}`),
        provider: "opencode",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-chatty"),
        itemId: asItemId("item-chatty-tool"),
        payload: {
          itemType: "command_execution",
          status: "in_progress",
          title: "Run",
          detail: `step ${index}`,
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      count = await appended();
    }
    expect(count).toBeGreaterThan(0);
  });

  it("reuses the same checkpoint turn count for repeated turn.diff.updated events in one turn", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-diff-repeat");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("repeat-start"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      turnId,
      createdAt: "2026-04-23T09:59:59.000Z",
      payload: {},
    });

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-turn-diff-updated-1"),
      provider: "claudeAgent",
      createdAt: "2026-04-23T10:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-turn-diff-1"),
      payload: {
        unifiedDiff: "",
      },
    });

    await waitForThread(harness.engine, (entry) =>
      entry.checkpoints.some(
        (checkpoint: ProviderRuntimeTestCheckpoint) => checkpoint.turnId === turnId,
      ),
    );

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-turn-diff-updated-2"),
      provider: "claudeAgent",
      createdAt: "2026-04-23T10:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-turn-diff-2"),
      payload: {
        unifiedDiff: "",
      },
    });

    await harness.drain();
    const thread = await waitForThread(harness.engine, (entry) =>
      entry.checkpoints.some(
        (checkpoint: ProviderRuntimeTestCheckpoint) =>
          checkpoint.turnId === turnId &&
          checkpoint.checkpointRef === "provider-diff:evt-turn-diff-updated-1",
      ),
    );

    const checkpoint = thread.checkpoints.find(
      (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === turnId,
    );
    expect(checkpoint?.checkpointTurnCount).toBe(1);
    expect(checkpoint?.checkpointRef).toBe("provider-diff:evt-turn-diff-updated-1");
  });

  it("suppresses redundant Claude subagent tool updates once a result is present", async () => {
    const harness = await createHarness();
    const updatedAt = "2026-04-08T16:00:00.000Z";
    const completedAt = "2026-04-08T16:00:01.000Z";
    const subagentPayload = {
      toolName: "Task",
      input: {
        description: "Review the migration",
        prompt: "Check locking risks and report back.",
        subagent_type: "code-reviewer",
      },
      result: {
        type: "tool_result",
        tool_use_id: "tool-subagent-1",
        content: "Found one lock-escalation risk in the backfill.",
      },
      subagentType: "code-reviewer",
      subagentDescription: "Review the migration",
      subagentPrompt: "Check locking risks and report back.",
      subagentResult: "Found one lock-escalation risk in the backfill.",
    };

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-subagent-updated"),
      provider: "claudeAgent",
      createdAt: updatedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-subagent-1"),
      itemId: asItemId("item-subagent-1"),
      payload: {
        itemType: "collab_agent_tool_call",
        status: "inProgress",
        title: "Code Reviewer agent",
        detail: "Task: Review the migration",
        data: subagentPayload,
      },
    });

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-subagent-completed"),
      provider: "claudeAgent",
      createdAt: completedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-subagent-1"),
      itemId: asItemId("item-subagent-1"),
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        title: "Code Reviewer agent",
        detail: "Task: Review the migration",
        data: subagentPayload,
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-subagent-completed",
      ),
    );

    const updatedActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-subagent-updated",
    );
    expect(updatedActivity).toBeUndefined();

    const completedActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-subagent-completed",
    );
    const completedPayload =
      completedActivity?.payload && typeof completedActivity.payload === "object"
        ? (completedActivity.payload as Record<string, unknown>)
        : undefined;

    expect(completedActivity?.kind).toBe("tool.completed");
    expect(completedPayload?.itemType).toBe("collab_agent_tool_call");
    expect(completedPayload?.subagentType).toBe("code-reviewer");
    expect(completedPayload?.subagentResult).toBe(
      "Found one lock-escalation risk in the backfill.",
    );
  });

  it("persists the typed tool completion envelope once, on completion", async () => {
    const harness = await createHarness();
    const completion = {
      version: 1 as const,
      nativeCallId: "toolu-envelope-1",
      nativeSessionId: "sdk-session-1",
      toolName: "CustomTool",
      input: { query: "x" },
      structuredOutput: { success: true, rows: [1, 2] },
      transportError: false,
      semanticSuccess: true,
    };
    const lifecycle = (type: "item.updated" | "item.completed", id: string) =>
      harness.emit({
        type,
        eventId: asEventId(id),
        provider: "claudeAgent",
        createdAt: new Date().toISOString(),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-envelope-1"),
        itemId: asItemId("toolu-envelope-1"),
        payload: {
          itemType: "dynamic_tool_call",
          status: type === "item.completed" ? "completed" : "inProgress",
          title: "CustomTool",
          data: { toolName: "CustomTool", input: { query: "x" } },
          // An adapter bug must not leak envelopes onto updates.
          completion,
        },
      });
    lifecycle("item.updated", "evt-envelope-updated");
    lifecycle("item.completed", "evt-envelope-completed");

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-envelope-completed",
      ),
    );
    const payloadOf = (id: string) =>
      thread.activities.find((activity: ProviderRuntimeTestActivity) => activity.id === id)
        ?.payload as Record<string, unknown> | undefined;
    expect(payloadOf("evt-envelope-completed")?.completion).toEqual(completion);
    expect(payloadOf("evt-envelope-updated")).toBeDefined();
    expect(payloadOf("evt-envelope-updated")?.completion).toBeUndefined();
  });

  it("projects Codex subagent completion pairs with their identity and completed label", async () => {
    const harness = await createHarness();
    for (let index = 0; index < 2; index += 1) {
      harness.emit({
        type: "subagent.activity",
        provider: "codex",
        eventId: asEventId(`evt-agent-completion-${index}`),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("subagent-completed-agent-1"),
        createdAt: `2026-09-23T18:21:12.49${index}Z`,
        payload: { kind: "completed", agentThreadId: "agent-1", agentPath: "/root/reviewer" },
      });
    }
    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-agent-completion-1",
      ),
    );
    const completions = thread.activities.filter(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "subagent.activity",
    );
    expect(completions).toHaveLength(2);
    for (const activity of completions) {
      expect(activity.summary).toBe("Subagent completed");
      expect(activity.payload).toMatchObject({
        title: "Subagent completed",
        providerItemId: "subagent-completed-agent-1",
        subagentType: "completed",
        subagentThreadId: "agent-1",
        subagentPath: "/root/reviewer",
      });
    }
  });

  it("persists only Codex collaboration lifecycle endpoints and retains failures", async () => {
    const harness = await createHarness();
    const base = {
      provider: "codex" as const,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-collab"),
      itemId: asItemId("item-collab"),
      payload: {
        itemType: "collab_agent_tool_call" as const,
        data: {
          item: {
            tool: "wait",
            senderThreadId: "thread-1",
            receiverThreadIds: ["agent-a"],
            agentsStates: { "agent-a": { status: "completed", message: "Done" } },
          },
        },
      },
    };
    harness.emit({
      ...base,
      type: "item.started",
      eventId: asEventId("evt-collab-started"),
      createdAt: "2026-04-08T16:01:00.000Z",
      payload: { ...base.payload, status: "inProgress" },
    });
    for (let index = 0; index < 2; index += 1) {
      harness.emit({
        ...base,
        type: "item.updated",
        eventId: asEventId(`evt-collab-updated-${index}`),
        createdAt: `2026-04-08T16:01:0${index + 1}.000Z`,
        payload: { ...base.payload, status: "inProgress" },
      });
    }
    harness.emit({
      ...base,
      type: "item.completed",
      eventId: asEventId("evt-collab-completed"),
      createdAt: "2026-04-08T16:01:03.000Z",
      payload: { ...base.payload, status: "completed" },
    });
    harness.emit({
      ...base,
      type: "item.completed",
      itemId: asItemId("item-collab-failed"),
      eventId: asEventId("evt-collab-failed"),
      createdAt: "2026-04-08T16:01:04.000Z",
      payload: { ...base.payload, status: "failed" },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-collab-failed",
      ),
    );
    expect(
      thread.activities.filter((activity: ProviderRuntimeTestActivity) =>
        activity.id.startsWith("evt-collab-updated"),
      ),
    ).toHaveLength(0);
    expect(
      thread.activities.find((activity) => activity.id === "evt-collab-started")?.payload,
    ).toMatchObject({
      codexCollaborationTool: "wait",
      subagentReceiverThreadIds: ["agent-a"],
    });
    const completed = thread.activities.find((activity) => activity.id === "evt-collab-completed");
    expect(completed?.payload).toMatchObject({
      codexCollaborationTool: "wait",
      subagentStates: [{ threadId: "agent-a", status: "completed", message: "Done" }],
    });
    expect(thread.activities.find((activity) => activity.id === "evt-collab-failed")?.tone).toBe(
      "error",
    );
  });

  it("projects Codex task lifecycle chunks into thread activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-task-started"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        taskType: "plan",
      },
    });

    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-task-progress"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        description: "Comparing the desktop rollout chunks to the app-server stream.",
      },
    });

    harness.emit({
      type: "task.completed",
      eventId: asEventId("evt-task-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        status: "completed",
        summary: "<proposed_plan>\n# Plan title\n</proposed_plan>",
      },
    });
    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-task-proposed-plan-completed"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        planMarkdown: "# Plan title",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "task.completed",
        ) &&
        entry.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-1:turn:turn-task-1",
        ),
    );

    const started = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-started",
    );
    const progress = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-progress",
    );
    const completed = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-completed",
    );

    const progressPayload =
      progress?.payload && typeof progress.payload === "object"
        ? (progress.payload as Record<string, unknown>)
        : undefined;
    const completedPayload =
      completed?.payload && typeof completed.payload === "object"
        ? (completed.payload as Record<string, unknown>)
        : undefined;

    expect(started?.kind).toBe("task.started");
    expect(started?.summary).toBe("Plan task started");
    expect(progress?.kind).toBe("task.progress");
    expect(progressPayload?.detail).toBe(
      "Comparing the desktop rollout chunks to the app-server stream.",
    );
    expect(completed?.kind).toBe("task.completed");
    expect(completedPayload?.detail).toBe("<proposed_plan>\n# Plan title\n</proposed_plan>");
    expect(
      thread.proposedPlans.find(
        (entry: ProviderRuntimeTestProposedPlan) => entry.id === "plan:thread-1:turn:turn-task-1",
      )?.planMarkdown,
    ).toBe("# Plan title");
  });

  it("derives read and search display hints for reasoning updates", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-task-read-progress"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-hints"),
      payload: {
        taskId: "turn-task-hints",
        description: "Reading lines 120-180 of apps/web/src/components/ui/alert.tsx",
      },
    });

    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-task-search-progress"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-hints"),
      payload: {
        taskId: "turn-task-hints",
        description: 'Running grep -r "serverConfigQuery|useServerConfig" apps/web/src',
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-search-progress",
      ),
    );

    const readProgress = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-read-progress",
    );
    const readPayload =
      readProgress?.payload && typeof readProgress.payload === "object"
        ? (readProgress.payload as Record<string, unknown>)
        : undefined;

    expect(readProgress?.kind).toBe("task.progress");
    expect(readPayload?.readPaths).toEqual(["apps/web/src/components/ui/alert.tsx"]);
    expect(readPayload?.lineSummary).toBe("lines 120-180");

    const searchProgress = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-search-progress",
    );
    const searchPayload =
      searchProgress?.payload && typeof searchProgress.payload === "object"
        ? (searchProgress.payload as Record<string, unknown>)
        : undefined;

    expect(searchProgress?.kind).toBe("task.progress");
    expect(searchPayload?.searchSummary).toBe(
      "Searching apps/web/src for serverConfigQuery, useServerConfig",
    );
  });

  it("projects Claude TodoWrite lifecycle updates onto durable thread tasks", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-todo-update"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-todo-1"),
      itemId: asItemId("item-todo-1"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "inProgress",
        title: "Tool call",
        data: {
          toolName: "TodoWrite",
          input: {
            todos: [
              {
                content: "Inspect the current implementation",
                activeForm: "Inspecting the current implementation",
                status: "completed",
              },
              {
                content: "Implement the task panel",
                activeForm: "Implementing the task panel",
                status: "in_progress",
              },
              {
                content: "Run bun typecheck",
                activeForm: "Running bun typecheck",
                status: "pending",
              },
            ],
          },
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.tasks.length === 3 && entry.tasks[1]?.status === "in_progress",
    );

    expect(thread.tasks).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^todo:inspect-the-current-implementation:[0-9a-f]{12}:1$/),
        content: "Inspect the current implementation",
        activeForm: "Inspecting the current implementation",
        status: "completed",
      }),
      expect.objectContaining({
        id: expect.stringMatching(/^todo:implement-the-task-panel:[0-9a-f]{12}:1$/),
        content: "Implement the task panel",
        activeForm: "Implementing the task panel",
        status: "in_progress",
      }),
      expect.objectContaining({
        id: expect.stringMatching(/^todo:run-bun-typecheck:[0-9a-f]{12}:1$/),
        content: "Run bun typecheck",
        activeForm: "Running bun typecheck",
        status: "pending",
      }),
    ]);
    expect(
      thread.activities.find(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-todo-update",
      ),
    ).toBeUndefined();
  });

  it("derives distinct TodoWrite task ids for same-slug and same-content tasks", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-todo-collisions"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-todo-collisions"),
      itemId: asItemId("item-todo-collisions"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "inProgress",
        title: "Tool call",
        data: {
          toolName: "TodoWrite",
          input: {
            todos: [
              {
                content: "Run tests!",
                activeForm: "Running unit tests",
                status: "completed",
              },
              {
                content: "Run tests?",
                activeForm: "Running integration tests",
                status: "completed",
              },
              {
                content: "Write docs",
                activeForm: "Writing docs draft",
                status: "pending",
              },
              {
                content: "Write docs",
                activeForm: "Writing docs polish",
                status: "in_progress",
              },
            ],
          },
        },
      },
    });

    const thread = await waitForThread(harness.engine, (entry) => entry.tasks.length === 4);
    const ids = thread.tasks.map((task) => task.id);

    expect(new Set(ids).size).toBe(4);
    expect(ids[0]).toMatch(/^todo:run-tests:[0-9a-f]{12}:1$/);
    expect(ids[1]).toMatch(/^todo:run-tests:[0-9a-f]{12}:1$/);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[2]).toMatch(/^todo:write-docs:[0-9a-f]{12}:1$/);
    expect(ids[3]).toMatch(/^todo:write-docs:[0-9a-f]{12}:1$/);
    expect(ids[2]).not.toBe(ids[3]);
  });

  it("does not dispatch a duplicate task snapshot for repeated TodoWrite events", async () => {
    const harness = await createHarness();
    const firstEventAt = "2026-04-03T17:05:00.000Z";
    const secondEventAt = "2026-04-03T17:05:01.000Z";

    const todoPayload = {
      itemType: "dynamic_tool_call" as const,
      status: "inProgress" as const,
      title: "Tool call",
      data: {
        toolName: "TodoWrite",
        input: {
          todos: [
            {
              content: "Inspect implementation",
              activeForm: "Inspecting implementation",
              status: "completed",
            },
            {
              content: "Apply patch",
              activeForm: "Applying patch",
              status: "in_progress",
            },
          ],
        },
      },
    };

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-todo-dedup-1"),
      provider: "claudeAgent",
      createdAt: firstEventAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-todo-dedup"),
      itemId: asItemId("item-todo-dedup"),
      payload: todoPayload,
    });

    const firstThread = await waitForThread(
      harness.engine,
      (entry) => entry.tasks.length === 2 && entry.updatedAt === firstEventAt,
    );
    expect(firstThread.updatedAt).toBe(firstEventAt);

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-todo-dedup-2"),
      provider: "claudeAgent",
      createdAt: secondEventAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-todo-dedup"),
      itemId: asItemId("item-todo-dedup"),
      payload: todoPayload,
    });
    await harness.drain();

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === "thread-1");
    expect(thread?.tasks).toHaveLength(2);
    expect(thread?.updatedAt).toBe(firstEventAt);
  });

  it("skips invalid TodoWrite task snapshots without mutating thread tasks", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-todo-invalid"),
      provider: "claudeAgent",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-todo-invalid"),
      itemId: asItemId("item-todo-invalid"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "inProgress",
        title: "Tool call",
        data: {
          toolName: "TodoWrite",
          input: {
            // One more than MAX_THREAD_TASKS; several in_progress tasks are valid.
            todos: Array.from({ length: 513 }, (_, index) => ({
              content: `Step ${index}`,
              activeForm: `Doing step ${index}`,
              status: "in_progress",
            })),
          },
        },
      },
    });
    await harness.drain();

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === "thread-1");
    expect(thread?.tasks).toEqual([]);
  });

  it("projects native Task tool results onto thread tasks and hides their tool rows", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-task-1");
    const emitCall = (
      callId: string,
      toolName: string,
      input: Record<string, unknown>,
      output: unknown,
      semanticSuccess = true,
    ) => {
      harness.emit({
        type: "item.started",
        eventId: asEventId(`evt-${callId}-start`),
        provider: "claudeAgent",
        createdAt: now,
        threadId,
        turnId,
        itemId: asItemId(callId),
        payload: {
          itemType: "dynamic_tool_call",
          status: "inProgress",
          title: toolName,
          data: { toolName, input },
        },
      });
      harness.emit({
        type: "item.completed",
        eventId: asEventId(`evt-${callId}-complete`),
        provider: "claudeAgent",
        createdAt: now,
        threadId,
        turnId,
        itemId: asItemId(callId),
        payload: {
          itemType: "dynamic_tool_call",
          status: semanticSuccess ? "completed" : "failed",
          title: toolName,
          data: { toolName, input },
          completion: {
            version: 1,
            nativeCallId: callId,
            nativeSessionId: "native-session-1",
            toolName,
            input,
            structuredOutput: output,
            transportError: false,
            semanticSuccess,
          },
        },
      });
    };

    emitCall(
      "task-create-1",
      "TaskCreate",
      { subject: "Write tests", activeForm: "Writing tests" },
      { task: { id: "1", subject: "Write tests" } },
    );
    emitCall(
      "task-create-2",
      "TaskCreate",
      { subject: "Ship it" },
      { task: { id: "2", subject: "Ship it" } },
    );
    emitCall(
      "task-update-1",
      "TaskUpdate",
      { taskId: "1", status: "in_progress", owner: "main" },
      { success: true, taskId: "1", updatedFields: ["status", "owner"] },
    );
    emitCall(
      "task-update-2",
      "TaskUpdate",
      { taskId: "2", status: "completed" },
      { success: false, taskId: "2", updatedFields: [], error: "Task is blocked" },
      false,
    );

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.tasks.length === 2 &&
        entry.tasksTracking?.handledCallIds.includes("task-update-2") === true,
    );
    expect(thread.tasks).toEqual([
      expect.objectContaining({
        id: "1",
        content: "Write tests",
        activeForm: "Writing tests",
        status: "in_progress",
        owner: "main",
      }),
      expect.objectContaining({ id: "2", content: "Ship it", status: "pending" }),
    ]);
    expect(thread.tasksTracking).toMatchObject({
      source: "claude-task-tools",
      nativeSessionId: "native-session-1",
      generation: 0,
      syncState: "synced",
      pendingCalls: [],
    });
    expect(
      thread.activities.filter((activity: ProviderRuntimeTestActivity) =>
        String(activity.id).startsWith("evt-task-"),
      ),
    ).toEqual([]);
  });

  it("releases a Task tool call that completes without a result", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const base = {
      provider: "claudeAgent" as const,
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-cut"),
      itemId: asItemId("task-cut"),
    };
    const payload = {
      itemType: "dynamic_tool_call" as const,
      title: "TaskUpdate",
      data: { toolName: "TaskUpdate", input: { taskId: "1", status: "completed" } },
    };
    harness.emit({
      ...base,
      type: "item.started",
      eventId: asEventId("evt-task-cut-start"),
      payload: { ...payload, status: "inProgress" },
    });
    // Interrupt/stop: the adapter completes in-flight tools without an envelope.
    harness.emit({
      ...base,
      type: "item.completed",
      eventId: asEventId("evt-task-cut-complete"),
      payload: { ...payload, status: "failed" },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.tasksTracking?.handledCallIds.includes("task-cut") === true,
    );
    expect(thread.tasks).toEqual([]);
    expect(thread.tasksTracking).toMatchObject({ pendingCalls: [], syncState: "sync-required" });
  });

  type IngestionHarness = Awaited<ReturnType<typeof createHarness>>;
  function emitTaskToolCall(
    harness: IngestionHarness,
    input: {
      readonly callId: string;
      readonly turnId: string;
      readonly toolName: string;
      readonly toolInput: Record<string, unknown>;
      readonly completion?: Partial<ToolCompletionEnvelope> | null;
    },
  ) {
    const base = {
      provider: "claudeAgent" as const,
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId(input.turnId),
      itemId: asItemId(input.callId),
    };
    const payload = {
      itemType: "dynamic_tool_call" as const,
      title: input.toolName,
      data: { toolName: input.toolName, input: input.toolInput },
    };
    harness.emit({
      ...base,
      type: "item.started",
      eventId: asEventId(`evt-${input.callId}-start`),
      payload: { ...payload, status: "inProgress" },
    });
    if (input.completion === null) return;
    harness.emit({
      ...base,
      type: "item.completed",
      eventId: asEventId(`evt-${input.callId}-complete`),
      payload: {
        ...payload,
        status: "completed",
        completion: {
          version: 1,
          nativeCallId: input.callId,
          nativeSessionId: "native-session-1",
          toolName: input.toolName,
          input: input.toolInput,
          transportError: false,
          semanticSuccess: true,
          ...input.completion,
        },
      },
    });
  }

  it("ignores Task tool events from a turn a revert discarded", async () => {
    const harness = await createHarness();
    // Tracking that has already seen one revert.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.tasks.update",
        commandId: CommandId.makeUnsafe("cmd-seed-tracking"),
        threadId: asThreadId("thread-1"),
        tasks: [],
        tracking: {
          version: 1,
          source: "claude-task-tools",
          nativeSessionId: "native-session-1",
          generation: 1,
          syncState: "synced",
          pendingCalls: [],
          invalidatedCallIds: [],
          handledCallIds: [],
          provenance: [],
          suppressedTaskIds: [],
        },
        createdAt: new Date().toISOString(),
      }),
    );
    emitTaskToolCall(harness, {
      callId: "late-create",
      turnId: "turn-discarded",
      toolName: "TaskCreate",
      toolInput: { subject: "Discarded work" },
      completion: { structuredOutput: { task: { id: "1", subject: "Discarded work" } } },
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-live-turn"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-live"),
      createdAt: new Date().toISOString(),
    });
    emitTaskToolCall(harness, {
      callId: "live-create",
      turnId: "turn-live",
      toolName: "TaskCreate",
      toolInput: { subject: "Live work" },
      completion: { structuredOutput: { task: { id: "2", subject: "Live work" } } },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.tasksTracking?.handledCallIds.includes("live-create") === true,
    );
    expect(thread.tasks.map((task) => task.id)).toEqual(["2"]);
    expect(thread.tasksTracking?.handledCallIds).toContain("late-create");
    expect(thread.tasksTracking?.invalidatedCallIds).toEqual([]);
  });

  it("abandons pending Task tool calls when the provider session exits", async () => {
    const harness = await createHarness();
    emitTaskToolCall(harness, {
      callId: "crashed-update",
      turnId: "turn-crash",
      toolName: "TaskUpdate",
      toolInput: { taskId: "1", status: "completed" },
      completion: null,
    });
    await waitForThread(harness.engine, (entry) => entry.tasksTracking?.pendingCalls.length === 1);
    harness.emit({
      type: "session.exited",
      eventId: asEventId("evt-session-exited"),
      provider: "claudeAgent",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      payload: { reason: "Provider process crashed." },
    });
    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.tasksTracking?.pendingCalls.length === 0,
    );
    expect(thread.tasksTracking).toMatchObject({ syncState: "sync-required" });
    expect(thread.tasksTracking?.handledCallIds).toContain("crashed-update");
  });

  it("resynchronizes from an oversize TaskList result stored as an attachment", async () => {
    const harness = await createHarness({ stateDir: makeTempDir("t3-task-artifact-") });
    const listed = {
      tasks: [
        { id: "1", subject: "First", status: "completed", blockedBy: [] },
        { id: "2", subject: "Second", status: "pending", blockedBy: ["1"] },
      ],
    };
    const json = JSON.stringify(listed);
    const attachmentId = createAttachmentId("thread-1")!;
    fs.mkdirSync(harness.attachmentsDir, { recursive: true });
    fs.writeFileSync(path.join(harness.attachmentsDir, `${attachmentId}.json`), json);
    emitTaskToolCall(harness, {
      callId: "big-list",
      turnId: "turn-list",
      toolName: "TaskList",
      toolInput: {},
      completion: {
        outputOmission: {
          reason: "too-large",
          bytes: Buffer.byteLength(json),
          sha256: createHash("sha256").update(json).digest("hex"),
          artifact: { kind: "attachment", attachmentId, mimeType: "application/json" },
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.tasksTracking?.handledCallIds.includes("big-list") === true,
    );
    expect(thread.tasks.map((task) => [task.id, task.status])).toEqual([
      ["1", "completed"],
      ["2", "pending"],
    ]);
    expect(thread.tasksTracking?.syncState).toBe("synced");
  });

  it("clears native task tracking when a TodoWrite snapshot takes over", async () => {
    const harness = await createHarness();
    emitTaskToolCall(harness, {
      callId: "native-create",
      turnId: "turn-native",
      toolName: "TaskCreate",
      toolInput: { subject: "Native" },
      completion: { structuredOutput: { task: { id: "1", subject: "Native" } } },
    });
    await waitForThread(harness.engine, (entry) => entry.tasksTracking != null);
    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-todo-takeover"),
      provider: "claudeAgent",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-todo"),
      itemId: asItemId("item-todo-takeover"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "inProgress",
        title: "Tool call",
        data: {
          toolName: "TodoWrite",
          input: { todos: [{ content: "Todo", activeForm: "Doing todo", status: "pending" }] },
        },
      },
    });
    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.tasksTracking === null && entry.tasks.length === 1,
    );
    expect(thread.tasks[0]?.content).toBe("Todo");
  });

  it.each(["turn.completed", "turn.aborted"] as const)(
    "dismisses blocking questions after %s",
    async (type) => {
      const harness = await createHarness();
      const turnId = asTurnId("question-turn");
      const threadId = asThreadId("thread-1");
      for (const requestId of ["question-one", "question-two"]) {
        harness.emit({
          type: "user-input.requested",
          eventId: asEventId(requestId),
          provider: "codex",
          createdAt: new Date().toISOString(),
          threadId,
          turnId,
          requestId: ApprovalRequestId.makeUnsafe(requestId),
          payload: {
            questions: [
              {
                id: "choice",
                header: "Choice",
                question: "Continue?",
                options: [{ label: "Yes", description: "Continue" }],
              },
            ],
          },
        });
      }
      await waitForThread(
        harness.engine,
        (entry) => entry.activities.filter((a) => a.kind === "user-input.requested").length === 2,
      );
      harness.emit({
        type,
        eventId: asEventId("question-ended"),
        provider: "codex",
        threadId,
        turnId,
        createdAt: new Date().toISOString(),
        payload: type === "turn.completed" ? { state: "completed" } : { reason: "Stopped" },
      });
      const thread = await waitForThread(
        harness.engine,
        (entry) => entry.activities.filter((a) => a.kind === "user-input.resolved").length === 2,
      );
      expect(
        thread.activities
          .filter((a) => a.kind === "user-input.resolved")
          .map((a) => (a.payload as { requestId: string }).requestId)
          .sort(),
      ).toEqual(["question-one", "question-two"]);
    },
  );

  it("projects structured user input request and resolution as thread activities", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "user-input.requested",
      eventId: asEventId("evt-user-input-requested"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-user-input"),
      requestId: ApprovalRequestId.makeUnsafe("req-user-input-1"),
      payload: {
        questions: [
          {
            id: "sandbox_mode",
            header: "Sandbox",
            question: "Which mode should be used?",
            options: [
              {
                label: "workspace-write",
                description: "Allow workspace writes only",
              },
            ],
          },
        ],
      },
    });

    harness.emit({
      type: "user-input.resolved",
      eventId: asEventId("evt-user-input-resolved"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-user-input"),
      requestId: ApprovalRequestId.makeUnsafe("req-user-input-1"),
      payload: {
        answers: {
          sandbox_mode: "workspace-write",
        },
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "user-input.requested",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "user-input.resolved",
        ),
    );

    const requested = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-user-input-requested",
    );
    expect(requested?.kind).toBe("user-input.requested");

    const resolved = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-user-input-resolved",
    );
    const resolvedPayload =
      resolved?.payload && typeof resolved.payload === "object"
        ? (resolved.payload as Record<string, unknown>)
        : undefined;
    expect(resolved?.kind).toBe("user-input.resolved");
    expect(resolvedPayload?.answers).toEqual({
      sandbox_mode: "workspace-write",
    });
  });

  it("continues processing runtime events after a single event handler failure", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-invalid-delta"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-invalid"),
      itemId: asItemId("item-invalid"),
      payload: {
        streamKind: "assistant_text",
        delta: undefined,
      },
    } as unknown as ProviderRuntimeEvent);

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-error-after-failure"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-after-failure"),
      payload: {
        message: "runtime still processed",
      },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === "turn-after-failure" &&
        entry.session?.lastError === "runtime still processed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("runtime still processed");
  });

  it.each([false, true])(
    "flushes buffered reasoning onto the finalized assistant message (moderated show: %s)",
    async (moderated) => {
      const harness = await createHarness();
      const now = new Date().toISOString();

      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-turn-started-reasoning"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-reasoning"),
      });
      await waitForThread(
        harness.engine,
        (thread) =>
          thread.session?.status === "running" && thread.session?.activeTurnId === "turn-reasoning",
      );

      harness.emit({
        type: "content.delta",
        eventId: asEventId("evt-reasoning-delta"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-reasoning"),
        itemId: asItemId("reasoning-item"),
        payload: {
          streamKind: "reasoning_text",
          delta: "thinking...",
        },
      });

      harness.emit({
        type: "content.delta",
        eventId: asEventId("evt-answer-delta"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-reasoning"),
        itemId: asItemId("assistant-item"),
        payload: {
          streamKind: "assistant_text",
          delta: "answer",
        },
      });

      harness.emit({
        type: "item.completed",
        eventId: asEventId("evt-answer-completed"),
        provider: "codex",
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-reasoning"),
        itemId: asItemId("assistant-item"),
        payload: {
          itemType: "assistant_message",
          status: "completed",
          ...(moderated
            ? {
                data: {
                  item: {
                    type: "agentMessage",
                    text: "answer",
                    moderation: { moderated: true, display: { mode: "show", version: 1 } },
                  },
                },
              }
            : {}),
        },
      });

      const thread = await waitForThread(harness.engine, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:assistant-item" && !message.streaming,
        ),
      );
      const message = thread.messages.find(
        (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:assistant-item",
      );
      expect(message?.text).toBe("answer");
      expect(message?.reasoningText).toBe("thinking...");
    },
  );

  it("preserves reasoning buffered before the first assistant token in streaming mode", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-reasoning-streaming"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("message-reasoning-streaming"),
          role: "user",
          text: "stream reasoning please",
          attachments: [],
        },
        assistantDeliveryMode: "streaming",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.drain();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-reasoning-streaming"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reasoning-streaming"),
    });
    await waitForThread(
      harness.engine,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-reasoning-streaming",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-reasoning-prefix"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reasoning-streaming"),
      itemId: asItemId("reasoning-prefix"),
      payload: {
        streamKind: "reasoning_text",
        delta: "a",
      },
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-assistant-streaming"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reasoning-streaming"),
      itemId: asItemId("assistant-streaming"),
      payload: {
        streamKind: "assistant_text",
        delta: "x",
      },
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-reasoning-suffix"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reasoning-streaming"),
      itemId: asItemId("reasoning-suffix"),
      payload: {
        streamKind: "reasoning_text",
        delta: "b",
      },
    });

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-assistant-streaming-complete"),
      provider: "codex",
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reasoning-streaming"),
      itemId: asItemId("assistant-streaming"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:assistant-streaming" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:assistant-streaming",
    );
    expect(message?.text).toBe("x");
    // Two reasoning items are separate sections.
    expect(message?.reasoningText).toBe("a\n\nb");
  });

  describe("reasoning status", () => {
    const STATUS_ID = "reasoning-status:thread-1:turn-think";
    let eventCounter = 0;
    const base = (turnId = "turn-think") => ({
      eventId: asEventId(`evt-think-${++eventCounter}`),
      provider: "codex" as const,
      createdAt: new Date(Date.UTC(2026, 9, 14, 12, 0, eventCounter)).toISOString(),
      threadId: asThreadId("thread-1"),
      turnId: asTurnId(turnId),
    });
    const reasoningStarted = (itemId: string): ProviderRuntimeEvent => ({
      ...base(),
      type: "item.started",
      itemId: RuntimeItemId.makeUnsafe(itemId),
      payload: { itemType: "reasoning" },
    });
    const reasoningCompleted = (itemId: string): ProviderRuntimeEvent => ({
      ...base(),
      type: "item.completed",
      itemId: RuntimeItemId.makeUnsafe(itemId),
      payload: { itemType: "reasoning", status: "completed" },
    });
    const summaryDelta = (
      itemId: string,
      delta: string,
      summaryIndex = 0,
    ): ProviderRuntimeEvent => ({
      ...base(),
      type: "content.delta",
      itemId: RuntimeItemId.makeUnsafe(itemId),
      payload: { streamKind: "reasoning_summary_text", delta, summaryIndex },
    });
    const assistantDelta = (itemId: string, delta: string): ProviderRuntimeEvent => ({
      ...base(),
      type: "content.delta",
      itemId: RuntimeItemId.makeUnsafe(itemId),
      payload: { streamKind: "assistant_text", delta },
    });
    const assistantCompleted = (itemId: string): ProviderRuntimeEvent => ({
      ...base(),
      type: "item.completed",
      itemId: RuntimeItemId.makeUnsafe(itemId),
      payload: { itemType: "assistant_message", status: "completed" },
    });

    async function startThinkingTurn(options?: Parameters<typeof createHarness>[0]) {
      const harness = await createHarness(options);
      harness.emit({ ...base(), type: "turn.started" });
      await waitForThread(
        harness.engine,
        (thread) => thread.session?.activeTurnId === "turn-think",
      );
      await harness.drain();
      return harness;
    }

    // `updatedAt` tracks each write's event time; it has its own test, so the
    // remaining assertions compare the stable fields.
    function withoutUpdatedAt<T extends { readonly payload: unknown }>(activity: T): T {
      const { updatedAt: _updatedAt, ...payload } = activity.payload as Record<string, unknown>;
      return { ...activity, payload };
    }

    async function rawStatusUpserts(harness: Awaited<ReturnType<typeof createHarness>>) {
      await harness.drain();
      const events = await Effect.runPromise(
        Stream.runCollect(harness.engine.readEvents(0)).pipe(
          Effect.map((chunk) => Array.from(chunk)),
        ),
      );
      return events.flatMap((event) =>
        event.type === "thread.activity-appended" && event.payload.activity.id === STATUS_ID
          ? [event.payload.activity]
          : [],
      );
    }

    async function statusUpserts(harness: Awaited<ReturnType<typeof createHarness>>) {
      return (await rawStatusUpserts(harness)).map(withoutUpdatedAt);
    }

    async function statusActivity(harness: Awaited<ReturnType<typeof createHarness>>) {
      await harness.drain();
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const activity = readModel.threads[0]?.activities.find((entry) => entry.id === STATUS_ID);
      return activity ? withoutUpdatedAt(activity) : undefined;
    }

    it("creates an active status for an empty reasoning item", async () => {
      const harness = await startThinkingTurn();
      const started = reasoningStarted("r1");
      harness.emit(started);
      const status = await statusActivity(harness);
      expect(status).toMatchObject({
        id: STATUS_ID,
        kind: "reasoning.status",
        tone: "info",
        summary: "Thinking",
        turnId: "turn-think",
        createdAt: started.createdAt,
        payload: { state: "active", providerItemId: "r1" },
      });
    });

    it("upserts one heading from split summary deltas at the original position", async () => {
      const harness = await startThinkingTurn();
      const started = reasoningStarted("r1");
      harness.emit(started);
      harness.emit(summaryDelta("r1", "**Inspect"));
      harness.emit(summaryDelta("r1", "ing adapter**\n\nx"));
      harness.emit(summaryDelta("r1", " more text"));
      const upserts = await statusUpserts(harness);
      expect(upserts.map((activity) => activity.payload)).toEqual([
        { state: "active", providerItemId: "r1" },
        { state: "active", detail: "Inspecting adapter", providerItemId: "r1" },
      ]);
      expect(upserts.every((activity) => activity.createdAt === started.createdAt)).toBe(true);
      expect(upserts.every((activity) => activity.sequence === upserts[0]!.sequence)).toBe(true);
    });

    it("stamps every write with its event time while keeping the original createdAt", async () => {
      const harness = await startThinkingTurn();
      const started = reasoningStarted("r1");
      const completed = reasoningCompleted("r1");
      harness.emit(started);
      harness.emit(completed);
      const upserts = await rawStatusUpserts(harness);
      expect(upserts.map((activity) => activity.payload)).toEqual([
        { state: "active", providerItemId: "r1", updatedAt: started.createdAt },
        { state: "idle", providerItemId: "r1", updatedAt: completed.createdAt },
      ]);
      expect(upserts.every((activity) => activity.createdAt === started.createdAt)).toBe(true);
    });

    it("writes nothing for a summary part without a heading", async () => {
      const harness = await startThinkingTurn();
      harness.emit(reasoningStarted("r1"));
      harness.emit(summaryDelta("r1", "plain text ".repeat(30)));
      harness.emit(summaryDelta("r1", "**Too late**"));
      expect(await statusUpserts(harness)).toHaveLength(1);
    });

    it("goes idle on completion, the first assistant text, or a tool start", async () => {
      const completion = await startThinkingTurn();
      completion.emit(reasoningStarted("r1"));
      completion.emit(reasoningCompleted("r1"));
      expect((await statusActivity(completion))?.payload).toEqual({
        state: "idle",
        providerItemId: "r1",
      });

      const assistant = await startThinkingTurn();
      assistant.emit(reasoningStarted("r1"));
      assistant.emit(assistantDelta("a1", "Answer"));
      expect((await statusActivity(assistant))?.payload).toEqual({
        state: "idle",
        providerItemId: "r1",
      });

      const tool = await startThinkingTurn();
      tool.emit(reasoningStarted("r1"));
      tool.emit({
        ...base(),
        type: "item.started",
        itemId: asItemId("cmd-1"),
        payload: { itemType: "command_execution", title: "Ran command" },
      });
      expect((await statusActivity(tool))?.payload).toEqual({
        state: "idle",
        providerItemId: "r1",
      });
    });

    it("does not dispatch duplicate lifecycle states", async () => {
      const harness = await startThinkingTurn();
      harness.emit(reasoningStarted("r1"));
      harness.emit(reasoningStarted("r1"));
      harness.emit(reasoningCompleted("r1"));
      harness.emit(reasoningCompleted("r1"));
      harness.emit(assistantDelta("a1", "Answer"));
      expect((await statusUpserts(harness)).map((activity) => activity.payload)).toEqual([
        { state: "active", providerItemId: "r1" },
        { state: "idle", providerItemId: "r1" },
      ]);
    });

    it("ignores a late heading from an earlier reasoning item", async () => {
      const harness = await startThinkingTurn();
      harness.emit(reasoningStarted("r1"));
      const second = reasoningStarted("r2");
      harness.emit(second);
      harness.emit(summaryDelta("r1", "**Stale heading**"));
      const status = await statusActivity(harness);
      expect(status?.payload).toEqual({ state: "active", providerItemId: "r2" });
      expect(status?.createdAt).toBe(second.createdAt);
    });

    it("leaves thread recency unchanged", async () => {
      const harness = await startThinkingTurn();
      const before = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
      const sqlBefore = await Effect.runPromise(
        harness.sql<{ readonly lastInteractionAt: string; readonly updatedAt: string }>`
          SELECT last_interaction_at AS "lastInteractionAt", updated_at AS "updatedAt"
          FROM projection_threads WHERE thread_id = 'thread-1'
        `,
      );
      harness.emit(reasoningStarted("r1"));
      harness.emit(summaryDelta("r1", "**Heading**"));
      harness.emit(reasoningCompleted("r1"));
      expect(await statusUpserts(harness)).toHaveLength(3);
      const after = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
      expect(after.updatedAt).toBe(before.updatedAt);
      expect(after.lastInteractionAt).toBe(before.lastInteractionAt);
      const sqlAfter = await Effect.runPromise(
        harness.sql<{ readonly lastInteractionAt: string; readonly updatedAt: string }>`
          SELECT last_interaction_at AS "lastInteractionAt", updated_at AS "updatedAt"
          FROM projection_threads WHERE thread_id = 'thread-1'
        `,
      );
      expect(sqlAfter).toEqual(sqlBefore);
    });

    it("keeps an active status past 100 earlier activities and in the persisted projection", async () => {
      const harness = await startThinkingTurn();
      for (let index = 0; index < 105; index += 1) {
        harness.emit({
          ...base(),
          type: "item.completed",
          itemId: asItemId(`tool-${index}`),
          payload: { itemType: "dynamic_tool_call", status: "completed", title: `Tool ${index}` },
        });
      }
      const started = reasoningStarted("r1");
      harness.emit(started);
      expect((await statusActivity(harness))?.payload).toEqual({
        state: "active",
        providerItemId: "r1",
      });
      const rows = await Effect.runPromise(
        harness.sql<{ readonly payload: string }>`
          SELECT payload_json AS payload FROM projection_thread_activities
          WHERE activity_id = ${STATUS_ID}
        `,
      );
      expect(rows.map((row) => JSON.parse(row.payload))).toEqual([
        { state: "active", providerItemId: "r1", updatedAt: started.createdAt },
      ]);
    });

    it("separates summary parts with a blank line", async () => {
      const harness = await startThinkingTurn();
      harness.emit(reasoningStarted("r1"));
      harness.emit(summaryDelta("r1", "**One**", 0));
      harness.emit(summaryDelta("r1", " first", 0));
      harness.emit(summaryDelta("r1", "**Two**", 1));
      harness.emit(assistantDelta("a1", "Answer"));
      harness.emit(assistantCompleted("a1"));
      const thread = await waitForThread(harness.engine, (entry) =>
        entry.messages.some((message) => message.id === "assistant:a1" && !message.streaming),
      );
      expect(thread.messages.find((message) => message.id === "assistant:a1")?.reasoningText).toBe(
        "**One** first\n\n**Two**",
      );
    });

    it("keeps buffered reasoning when finalizing fails and delivers it once on retry", async () => {
      const harness = await startThinkingTurn({
        failDispatchOnce: (command) =>
          command.type === "thread.message.assistant.delta" &&
          String(command.commandId).includes("assistant-delta-finalize:"),
      });
      harness.emit({
        ...base(),
        type: "content.delta",
        itemId: asItemId("r1"),
        payload: { streamKind: "reasoning_text", delta: "thinking..." },
      });
      harness.emit(assistantDelta("a1", "answer"));
      harness.emit(assistantCompleted("a1"));
      await harness.drain();
      harness.emit({ ...base(), type: "turn.completed", payload: { state: "completed" } });
      const thread = await waitForThread(harness.engine, (entry) =>
        entry.messages.some((message) => message.id === "assistant:a1" && !message.streaming),
      );
      const message = thread.messages.find((entry) => entry.id === "assistant:a1");
      expect(message?.text).toBe("answer");
      expect(message?.reasoningText).toBe("thinking...");
    });

    it("restores streamed reasoning when its dispatch fails", async () => {
      const harness = await createHarness({
        failDispatchOnce: (command) =>
          command.type === "thread.message.assistant.delta" &&
          String(command.commandId).endsWith(":assistant-reasoning-delta"),
      });
      const now = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("cmd-turn-start-reasoning-restore"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          message: {
            messageId: asMessageId("message-reasoning-restore"),
            role: "user",
            text: "stream reasoning please",
            attachments: [],
          },
          assistantDeliveryMode: "streaming",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
      await harness.drain();
      harness.emit({ ...base(), type: "turn.started" });
      await waitForThread(
        harness.engine,
        (thread) => thread.session?.activeTurnId === "turn-think",
      );
      harness.emit(assistantDelta("a1", "x"));
      const reasoning = (delta: string): ProviderRuntimeEvent => ({
        ...base(),
        type: "content.delta",
        itemId: RuntimeItemId.makeUnsafe("r1"),
        payload: { streamKind: "reasoning_text", delta },
      });
      // The first take fails and is put back; the next take carries both.
      harness.emit(reasoning("first "));
      harness.emit(reasoning("second"));
      harness.emit(assistantCompleted("a1"));
      const thread = await waitForThread(harness.engine, (entry) =>
        entry.messages.some((message) => message.id === "assistant:a1" && !message.streaming),
      );
      expect(thread.messages.find((message) => message.id === "assistant:a1")?.reasoningText).toBe(
        "first second",
      );
    });

    it("goes idle when the turn ends without completing the reasoning item", async () => {
      for (const ending of ["turn.completed", "turn.aborted"] as const) {
        const harness = await startThinkingTurn();
        harness.emit(reasoningStarted("r1"));
        harness.emit(
          ending === "turn.completed"
            ? { ...base(), type: "turn.completed", payload: { state: "interrupted" } }
            : { ...base(), type: "turn.aborted", payload: { reason: "interrupted" } },
        );
        expect((await statusActivity(harness))?.payload).toEqual({
          state: "idle",
          providerItemId: "r1",
        });
      }
    });

    it("recovers the persisted status after a restart emptied the cache", async () => {
      const harness = await startThinkingTurn();
      // As written by the previous server process.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe("cmd-previous-process-status"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          activity: {
            id: EventId.makeUnsafe(STATUS_ID),
            createdAt: new Date().toISOString(),
            tone: "info",
            kind: "reasoning.status",
            summary: "Thinking",
            payload: { state: "active", providerItemId: "r1" },
            turnId: asTurnId("turn-think"),
          },
          createdAt: new Date().toISOString(),
        }),
      );
      harness.emit(reasoningCompleted("r1"));
      expect((await statusActivity(harness))?.payload).toEqual({
        state: "idle",
        providerItemId: "r1",
      });
    });

    it("does not move text from a rejected finalize onto the next message", async () => {
      const harness = await startThinkingTurn({
        dispatchFailure: "rejected",
        failDispatchOnce: (command) =>
          command.type === "thread.message.assistant.delta" &&
          String(command.commandId).includes("assistant-delta-finalize:assistant:a1"),
      });
      harness.emit({
        ...base(),
        type: "content.delta",
        itemId: RuntimeItemId.makeUnsafe("r1"),
        payload: { streamKind: "reasoning_text", delta: "belongs to a1" },
      });
      harness.emit(assistantDelta("a1", "first"));
      harness.emit(assistantCompleted("a1"));
      await harness.drain();
      harness.emit(assistantDelta("a2", "second"));
      harness.emit(assistantCompleted("a2"));
      const thread = await waitForThread(harness.engine, (entry) =>
        entry.messages.some((message) => message.id === "assistant:a2" && !message.streaming),
      );
      const second = thread.messages.find((message) => message.id === "assistant:a2");
      expect(second?.text).toBe("second");
      expect(second?.reasoningText ?? "").toBe("");
    });

    describe("reasoning tokens", () => {
      const reasoningDelta = (itemId: string, delta: string): ProviderRuntimeEvent => ({
        ...base(),
        type: "content.delta",
        itemId: RuntimeItemId.makeUnsafe(itemId),
        payload: { streamKind: "reasoning_text", delta },
      });
      const reported = (tokens: number, estimated = false): ProviderRuntimeEvent => ({
        ...base(),
        type: "turn.reasoning-tokens.reported",
        payload: { tokens, estimated },
      });
      const tokensOf = (
        thread: { readonly messages: ReadonlyArray<ProviderRuntimeTestMessage> },
        id: string,
      ) => {
        const message = thread.messages.find((entry) => entry.id === id);
        return [message?.reasoningTokens, message?.reasoningTokensEstimated];
      };

      it("credits a count reported after the reasoning flush to that completed message", async () => {
        const harness = await startThinkingTurn();
        harness.emit(reasoningDelta("r1", "plan"));
        harness.emit(assistantDelta("a1", "answer"));
        harness.emit(assistantCompleted("a1"));
        await waitForThread(harness.engine, (entry) =>
          entry.messages.some((message) => message.id === "assistant:a1" && !message.streaming),
        );
        harness.emit(reported(500));
        const thread = await waitForThread(harness.engine, (entry) =>
          entry.messages.some((message) => message.reasoningTokens !== undefined),
        );
        expect(tokensOf(thread, "assistant:a1")).toEqual([500, false]);
      });

      it("holds a count reported while reasoning is buffered for the message that receives it", async () => {
        const harness = await startThinkingTurn();
        harness.emit(reasoningDelta("r1", "plan"));
        harness.emit(reported(300, true));
        harness.emit(assistantDelta("a1", "answer"));
        harness.emit(assistantCompleted("a1"));
        const thread = await waitForThread(harness.engine, (entry) =>
          entry.messages.some((message) => message.reasoningTokens !== undefined),
        );
        expect(tokensOf(thread, "assistant:a1")).toEqual([300, true]);
      });

      it("moves a later count without new reasoning to the next message at turn end", async () => {
        const harness = await startThinkingTurn();
        harness.emit(reasoningDelta("r1", "plan"));
        harness.emit(assistantDelta("a1", "first"));
        harness.emit(assistantCompleted("a1"));
        harness.emit(reported(500));
        // No visible reasoning for this request, so a1 must not absorb it.
        harness.emit(reported(200));
        harness.emit(assistantDelta("a2", "second"));
        harness.emit(assistantCompleted("a2"));
        harness.emit({ ...base(), type: "turn.completed", payload: { state: "completed" } });
        const thread = await waitForThread(harness.engine, (entry) =>
          entry.messages.some(
            (message) => message.id === "assistant:a2" && message.reasoningTokens !== undefined,
          ),
        );
        expect(tokensOf(thread, "assistant:a1")).toEqual([500, false]);
        expect(tokensOf(thread, "assistant:a2")).toEqual([200, false]);
      });

      it("waits for a streaming message to complete before recording its count", async () => {
        const harness = await createHarness();
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe("cmd-turn-start-reasoning-tokens-streaming"),
            threadId: ThreadId.makeUnsafe("thread-1"),
            message: {
              messageId: asMessageId("message-reasoning-tokens-streaming"),
              role: "user",
              text: "stream",
              attachments: [],
            },
            assistantDeliveryMode: "streaming",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt: new Date().toISOString(),
          }),
        );
        await harness.drain();
        harness.emit({ ...base(), type: "turn.started" });
        await waitForThread(
          harness.engine,
          (thread) => thread.session?.activeTurnId === "turn-think",
        );
        harness.emit(assistantDelta("a1", "answer"));
        harness.emit(reasoningDelta("r1", "plan"));
        harness.emit(reported(250));
        await harness.drain();
        const streaming = (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!;
        expect(tokensOf(streaming, "assistant:a1")).toEqual([undefined, undefined]);

        harness.emit(assistantCompleted("a1"));
        const thread = await waitForThread(harness.engine, (entry) =>
          entry.messages.some((message) => message.reasoningTokens !== undefined),
        );
        expect(tokensOf(thread, "assistant:a1")).toEqual([250, false]);

        // Compaction folds a message into its last event, so the count must follow it.
        const events = await Effect.runPromise(
          Stream.runCollect(harness.engine.readEvents(0)).pipe(
            Effect.map((chunk) => Array.from(chunk)),
          ),
        );
        const lastMessageSequence = Math.max(
          ...events.flatMap((event) =>
            event.type === "thread.message-sent" && event.payload.messageId === "assistant:a1"
              ? [event.sequence]
              : [],
          ),
        );
        const tokenSequence = events.find(
          (event) => event.type === "thread.message-reasoning-tokens-added",
        )?.sequence;
        expect(tokenSequence).toBeGreaterThan(lastMessageSequence);
      });

      const reasoningTokenEvents = async (harness: Awaited<ReturnType<typeof createHarness>>) => {
        await harness.drain();
        const events = await Effect.runPromise(
          Stream.runCollect(harness.engine.readEvents(0)).pipe(
            Effect.map((chunk) => Array.from(chunk)),
          ),
        );
        return events.filter((event) => event.type === "thread.message-reasoning-tokens-added");
      };
      const runCountTurn = async (harness: Awaited<ReturnType<typeof createHarness>>) => {
        harness.emit(reasoningDelta("r1", "plan"));
        harness.emit(reported(300));
        harness.emit(assistantDelta("a1", "answer"));
        harness.emit(assistantCompleted("a1"));
        harness.emit({ ...base(), type: "turn.completed", payload: { state: "completed" } });
        return waitForThread(
          harness.engine,
          (entry) =>
            entry.session?.activeTurnId !== "turn-think" &&
            entry.messages.some((message) => message.id === "assistant:a1" && !message.streaming),
        );
      };

      it("retries a transient dispatch failure and records the count once", async () => {
        const harness = await startThinkingTurn({
          failDispatchOnce: (command) => command.type === "thread.message.reasoning-tokens.add",
        });
        const thread = await runCountTurn(harness);
        expect(tokensOf(thread, "assistant:a1")).toEqual([300, false]);
        expect(await reasoningTokenEvents(harness)).toHaveLength(1);
      });

      it("drops a count whose dispatch keeps failing without blocking completion", async () => {
        const harness = await startThinkingTurn({
          failDispatchOnce: (command) => command.type === "thread.message.reasoning-tokens.add",
          dispatchFailureCount: 10,
        });
        const thread = await runCountTurn(harness);
        expect(
          thread.messages.find((message) => message.id === "assistant:a1")?.reasoningText,
        ).toBe("plan");
        expect(tokensOf(thread, "assistant:a1")).toEqual([undefined, undefined]);
      });

      it("keeps each response's count on the message that shows its reasoning", async () => {
        const harness = await startThinkingTurn();
        // A: reasoning then a tool call, no message.
        harness.emit(reasoningDelta("rA", "a"));
        harness.emit(reported(100));
        // B: reasoning, message M_B, tool call.
        harness.emit(reasoningDelta("rB", "b"));
        harness.emit(assistantDelta("mB", "B"));
        harness.emit(assistantCompleted("mB"));
        harness.emit(reported(20));
        // C: reasoning, message M_C.
        harness.emit(reasoningDelta("rC", "c"));
        harness.emit(assistantDelta("mC", "C"));
        harness.emit(assistantCompleted("mC"));
        harness.emit(reported(3));
        harness.emit({ ...base(), type: "turn.completed", payload: { state: "completed" } });
        const thread = await waitForThread(harness.engine, (entry) =>
          entry.messages.some(
            (message) => message.id === "assistant:mC" && message.reasoningTokens !== undefined,
          ),
        );
        // M_B shows A's and B's reasoning, so it carries both counts.
        expect(tokensOf(thread, "assistant:mB")).toEqual([120, false]);
        expect(tokensOf(thread, "assistant:mC")).toEqual([3, false]);
      });

      it("credits a leftover count when the turn is aborted", async () => {
        const harness = await startThinkingTurn();
        harness.emit(reported(90, true));
        harness.emit(assistantDelta("a1", "partial"));
        harness.emit({ ...base(), type: "turn.aborted", payload: { reason: "interrupted" } });
        const thread = await waitForThread(harness.engine, (entry) =>
          entry.messages.some((message) => message.reasoningTokens !== undefined),
        );
        expect(tokensOf(thread, "assistant:a1")).toEqual([90, true]);
      });

      it("ignores counts from a retired session generation", async () => {
        const harness = await startThinkingTurn();
        harness.emit(reasoningDelta("r1", "plan"));
        harness.emit(assistantDelta("a1", "answer"));
        harness.emit(assistantCompleted("a1"));
        await waitForThread(harness.engine, (entry) =>
          entry.messages.some((message) => message.id === "assistant:a1" && !message.streaming),
        );
        await Effect.runPromise(
          harness.providerSessionDirectory.upsert({
            threadId: asThreadId("thread-1"),
            provider: "codex",
            runtimePayload: { sessionGeneration: 2, activeTurnId: "turn-think" },
          }),
        );
        harness.emit({ ...reported(5_000), sessionGeneration: 1 });
        harness.emit({ ...reported(40), sessionGeneration: 2 });
        const thread = await waitForThread(harness.engine, (entry) =>
          entry.messages.some((message) => message.reasoningTokens !== undefined),
        );
        expect(tokensOf(thread, "assistant:a1")).toEqual([40, false]);
      });

      it("drops a count when the turn produced no assistant message", async () => {
        const harness = await startThinkingTurn();
        harness.emit(reported(200));
        harness.emit({ ...base(), type: "turn.completed", payload: { state: "completed" } });
        const thread = await waitForThread(
          harness.engine,
          (entry) => entry.session?.activeTurnId !== "turn-think",
        );
        expect(thread.messages.some((message) => message.reasoningTokens !== undefined)).toBe(
          false,
        );
      });
    });

    it("carries reasoning that follows a completed message onto the next message", async () => {
      const harness = await startThinkingTurn();
      harness.emit(assistantDelta("a1", "first"));
      harness.emit(assistantCompleted("a1"));
      harness.emit({
        ...base(),
        type: "content.delta",
        itemId: asItemId("r2"),
        payload: { streamKind: "reasoning_text", delta: "between" },
      });
      harness.emit(assistantDelta("a2", "second"));
      harness.emit(assistantCompleted("a2"));
      const thread = await waitForThread(harness.engine, (entry) =>
        entry.messages.some((message) => message.id === "assistant:a2" && !message.streaming),
      );
      expect(
        thread.messages.find((message) => message.id === "assistant:a1")?.reasoningText ?? "",
      ).toBe("");
      expect(thread.messages.find((message) => message.id === "assistant:a2")?.reasoningText).toBe(
        "between",
      );
    });
  });
});
