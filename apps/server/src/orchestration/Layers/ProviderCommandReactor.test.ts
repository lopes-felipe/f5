import { withFixtureWorkspaceWrites } from "../testUtils/workspaceWrites.ts";
import { buildPlanningWorkflowRecord } from "../workflowRecordBuilders.ts";
import { makeFakeGitCore } from "../../git/testDoubles.ts";
import { canonicalWorktreePath } from "../../git/worktreePaths.ts";
import { makeProviderServiceLive } from "../../provider/Layers/ProviderService";
import { makeCursorAdapter } from "../../provider/Layers/CursorAdapter";
import { ProviderAdapterRegistry } from "../../provider/Services/ProviderAdapterRegistry";
import { makeAdapterRegistryMock } from "../../provider/testUtils/providerAdapterRegistryMock";
import { CursorSettings } from "@t3tools/contracts";
import { Schema } from "effect";
import { waitForAgentExit, writeAcpWrapper } from "../../testUtils/cli";
import { type ServerSettings, type ServerSettingsPatch } from "@t3tools/contracts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  McpProjectServersConfig,
  McpReloadResult,
  ProviderRuntimeEvent,
  ProviderSession,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  ApprovalRequestId,
  type ChatAttachment,
  CommandId,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_NEW_THREAD_TITLE,
  DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ProviderInstanceId,
  ProviderDriverKind,
  ProjectId,
  PlanningWorkflowId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import {
  Cause,
  Effect,
  Exit,
  Layer,
  Logger,
  ManagedRuntime,
  Metric,
  Option,
  PubSub,
  Scope,
  Stream,
  Tracer,
} from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { roughTokenEstimateFromCharacters } from "@t3tools/shared/model";

import { ServerConfig } from "../../config.ts";
import { TextGenerationError } from "../../git/Errors.ts";
import { ThreadTitleRetryDelay } from "../../threadTitle.ts";
import { ProviderAdapterProcessError, ProviderAdapterRequestError } from "../../provider/Errors.ts";
import {
  ProjectMcpConfigService,
  ProjectMcpConfigServiceError,
} from "../../mcp/ProjectMcpConfigService.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ProviderHandoffStateRepositoryLive } from "../../persistence/Layers/ProviderHandoffState.ts";
import { ProviderHandoffStateRepository } from "../../persistence/Services/ProviderHandoffState.ts";
import { ProviderTurnDeliveryRepositoryLive } from "./ProviderTurnDeliveryRepository.ts";
import { ProviderTurnDeliveryRepository } from "../Services/ProviderTurnDeliveryRepository.ts";
import { DeliveryAttemptContext } from "../../provider/deliveryAttemptContext.ts";
import { ProviderInstanceRegistry } from "../../provider/Services/ProviderInstanceRegistry.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { stampSubmissionSource } from "../../provider/submissionProvenance.ts";
import { getProviderTurnInputLengthIssue } from "@t3tools/shared/providerInput";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
  type ProviderSessionDirectoryShape,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import { GitCore, type GitCoreShape } from "../../git/Services/GitCore.ts";
import { TextGeneration, type TextGenerationShape } from "../../git/Services/TextGeneration.ts";
import { ControlDeliveryClock, OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import {
  ProviderCommandReactorLive,
  toProviderTurnDeliveryError,
} from "./ProviderCommandReactor.ts";
import { WorktreeInspectionError, WorktreeNotReadyError } from "../../project/worktreeReadiness.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { makeTraceSink } from "../../observability/TraceSink.ts";
import { makeLocalFileTracer } from "../../observability/LocalFileTracer.ts";
import { dispatchBootstrapTurnStart } from "../../wsServer/bootstrapTurnStart.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { WorktreePreparationReceipt } from "../../persistence/Services/WorktreePreparations.ts";

it.each([
  [new WorktreeInspectionError("Git inspection timed out"), true],
  [new WorktreeNotReadyError("The recorded branch is missing"), false],
] as const)(
  "records pre-provider workspace failures as definitely unsent: %s",
  (error, retryable) => {
    expect(toProviderTurnDeliveryError(error)).toMatchObject({
      certainty: "not_sent",
      retryable,
      detail: error.message,
    });
  },
);

const asProjectId = (value: string): ProjectId => ProjectId.makeUnsafe(value);
const asApprovalRequestId = (value: string): ApprovalRequestId =>
  ApprovalRequestId.makeUnsafe(value);
const asMessageId = (value: string): MessageId => MessageId.makeUnsafe(value);
const asTurnId = (value: string): TurnId => TurnId.makeUnsafe(value);

async function appendAssistantContext(
  engine: OrchestrationEngineShape,
  input: { readonly threadId: ThreadId; readonly turnId: TurnId; readonly createdAt: string },
) {
  const messageId = asMessageId(`assistant-${input.turnId}`);
  await Effect.runPromise(
    engine.dispatch({
      type: "thread.message.assistant.delta",
      commandId: CommandId.makeUnsafe(`cmd-assistant-delta-${input.turnId}`),
      threadId: input.threadId,
      messageId,
      delta: "remembered response",
      turnId: input.turnId,
      createdAt: input.createdAt,
    }),
  );
  await Effect.runPromise(
    engine.dispatch({
      type: "thread.message.assistant.complete",
      commandId: CommandId.makeUnsafe(`cmd-assistant-complete-${input.turnId}`),
      threadId: input.threadId,
      messageId,
      turnId: input.turnId,
      createdAt: input.createdAt,
    }),
  );
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const poll = async (): Promise<void> => {
    if (await predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for expectation.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return poll();
  };

  return poll();
}

function counterValue(
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
): number {
  const snapshot = snapshots.find(
    (entry) =>
      entry.id === id &&
      entry.type === "Counter" &&
      Object.entries(attributes).every(([key, value]) => entry.attributes?.[key] === value),
  );
  return snapshot?.type === "Counter" ? Number(snapshot.state.count) : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeRuntimePayload(
  existing: unknown | null | undefined,
  next: unknown | null | undefined,
): unknown | null {
  if (next === undefined) {
    return existing ?? null;
  }
  if (isRecord(existing) && isRecord(next)) {
    return { ...existing, ...next };
  }
  return next;
}

describe("ProviderCommandReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    OrchestrationEngineService | ProviderCommandReactor,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const createdStateDirs = new Set<string>();

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    // Clear first so a directory that cannot be removed fails only this test.
    const stateDirs = [...createdStateDirs];
    createdStateDirs.clear();
    for (const stateDir of stateDirs) {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  async function createHarness(input?: {
    readonly controlClock?: () => number;
    readonly mcpServers?: McpProjectServersConfig;
    readonly realCursorBinary?: string;
    readonly settings?: Partial<ServerSettings>;
    readonly stateDir?: string;
    readonly threadTitle?: string;
    readonly pullRequest?: ThreadPullRequestLink;
    readonly threadModel?: string;
    readonly createThread?: boolean;
    readonly tracePath?: string;
    readonly orphanedTitleRegenerationBeforeStart?: boolean;
    readonly nativeFallback?: boolean;
    readonly openCodeFork?: boolean;
    readonly bridgeTurnDelivery?: boolean;
    readonly recoverySummary?: string;
    /** Provides the context-handoff store and an instance registry. */
    readonly handoff?: boolean;
    /** Provider-shaped cursors so native session identities can be proven. */
    readonly nativeCursors?: boolean;
    /** Expose the fixture's database so tests can stamp submission provenance. */
    readonly withSql?: boolean;
    readonly onLog?: (message: unknown) => void;
  }) {
    const simulateNativeFallback = input?.nativeFallback;
    const simulateOpenCodeFork = input?.openCodeFork;
    const recoverySummary = input?.recoverySummary;
    const useNativeCursors = input?.nativeCursors === true;
    const now = new Date().toISOString();
    const stateDir = input?.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "t3code-reactor-"));
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-project-"));
    createdStateDirs.add(stateDir);
    createdStateDirs.add(workspaceRoot);
    if (input?.tracePath) {
      fs.mkdirSync(path.dirname(input.tracePath), { recursive: true });
    }
    const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
    let nextSessionIndex = 1;
    const runtimeSessions: Array<ProviderSession> = [];
    const persistedBindings = new Map<ThreadId, ProviderRuntimeBinding>();
    const upsertPersistedBinding = (binding: ProviderRuntimeBinding) => {
      const existing = persistedBindings.get(binding.threadId);
      let nextBinding: ProviderRuntimeBinding = {
        threadId: binding.threadId,
        projectId:
          binding.projectId !== undefined ? binding.projectId : (existing?.projectId ?? null),
        provider: binding.provider,
        providerInstanceId:
          binding.providerInstanceId !== undefined
            ? binding.providerInstanceId
            : (existing?.providerInstanceId ?? null),
        mcpEffectiveConfigVersion:
          binding.mcpEffectiveConfigVersion !== undefined
            ? binding.mcpEffectiveConfigVersion
            : (existing?.mcpEffectiveConfigVersion ?? null),
        resumeCursor:
          binding.resumeCursor !== undefined
            ? binding.resumeCursor
            : (existing?.resumeCursor ?? null),
        runtimePayload: mergeRuntimePayload(existing?.runtimePayload, binding.runtimePayload),
      };
      const adapterKey = binding.adapterKey ?? existing?.adapterKey;
      if (adapterKey !== undefined) {
        nextBinding = { ...nextBinding, adapterKey };
      }
      const status = binding.status ?? existing?.status;
      if (status !== undefined) {
        nextBinding = { ...nextBinding, status };
      }
      const runtimeMode = binding.runtimeMode ?? existing?.runtimeMode;
      if (runtimeMode !== undefined) {
        nextBinding = { ...nextBinding, runtimeMode };
      }
      persistedBindings.set(binding.threadId, nextBinding);
    };
    const startSession = vi.fn((_: unknown, input: unknown) => {
      const sessionIndex = nextSessionIndex++;
      const provider =
        typeof input === "object" &&
        input !== null &&
        "provider" in input &&
        (input.provider === "codex" ||
          input.provider === "claudeAgent" ||
          input.provider === "opencode")
          ? input.provider
          : "codex";
      const resumeCursor =
        typeof input === "object" && input !== null && "resumeCursor" in input
          ? input.resumeCursor
          : undefined;
      const model =
        typeof input === "object" &&
        input !== null &&
        "model" in input &&
        typeof input.model === "string"
          ? input.model
          : undefined;
      const providerInstanceId =
        typeof input === "object" &&
        input !== null &&
        "providerInstanceId" in input &&
        typeof input.providerInstanceId === "string"
          ? ProviderInstanceId.makeUnsafe(input.providerInstanceId)
          : undefined;
      const threadId =
        typeof input === "object" &&
        input !== null &&
        "threadId" in input &&
        typeof input.threadId === "string"
          ? ThreadId.makeUnsafe(input.threadId)
          : ThreadId.makeUnsafe(`thread-${sessionIndex}`);
      const session: ProviderSession = {
        provider,
        ...(providerInstanceId ? { providerInstanceId } : {}),
        status: "ready" as const,
        runtimeMode:
          typeof input === "object" &&
          input !== null &&
          "runtimeMode" in input &&
          (input.runtimeMode === "approval-required" || input.runtimeMode === "full-access")
            ? input.runtimeMode
            : "full-access",
        ...(typeof input === "object" &&
        input !== null &&
        "cwd" in input &&
        typeof input.cwd === "string"
          ? { cwd: input.cwd }
          : {}),
        ...(model !== undefined ? { model } : {}),
        threadId,
        resumeCursor:
          provider === "opencode" &&
          input !== null &&
          typeof input === "object" &&
          "cwd" in input &&
          input.cwd !== workspaceRoot &&
          isRecord(resumeCursor) &&
          resumeCursor.sessionId === "ses_original"
            ? { schemaVersion: 1, sessionId: "ses_fork", forkedFromSessionId: "ses_original" }
            : provider === "opencode" && simulateOpenCodeFork
              ? { schemaVersion: 1, sessionId: "ses_original" }
              : simulateNativeFallback && sessionIndex === 1
                ? { threadId: "replacement-native" }
                : (resumeCursor ??
                  (useNativeCursors
                    ? provider === "claudeAgent"
                      ? {
                          resume: `00000000-0000-4000-8000-${String(sessionIndex).padStart(12, "0")}`,
                        }
                      : { threadId: `${provider}-native-${sessionIndex}` }
                    : { opaque: `cursor-${sessionIndex}` })),
        createdAt: now,
        updatedAt: now,
      };
      const existingSessionIndex = runtimeSessions.findIndex(
        (entry) => entry.threadId === session.threadId,
      );
      if (existingSessionIndex >= 0) {
        runtimeSessions.splice(existingSessionIndex, 1, session);
      } else {
        runtimeSessions.push(session);
      }
      const projectId =
        typeof input === "object" &&
        input !== null &&
        "projectId" in input &&
        typeof input.projectId === "string"
          ? ProjectId.makeUnsafe(input.projectId)
          : null;
      const previousRuntimePayload = persistedBindings.get(threadId)?.runtimePayload;
      const previousStartConfig =
        isRecord(previousRuntimePayload) && isRecord(previousRuntimePayload.startConfig)
          ? previousRuntimePayload.startConfig
          : {};
      const inputProviderOptions =
        typeof input === "object" && input !== null && "providerOptions" in input
          ? input.providerOptions
          : undefined;
      const persistedProviderOptions = isRecord(inputProviderOptions)
        ? Object.fromEntries(
            Object.entries(inputProviderOptions).filter(([key]) => key !== "mcpServers"),
          )
        : undefined;
      const startConfig =
        typeof input === "object" && input !== null
          ? {
              ...previousStartConfig,
              ...("providerOptions" in input
                ? {
                    providerOptions:
                      persistedProviderOptions && Object.keys(persistedProviderOptions).length > 0
                        ? persistedProviderOptions
                        : null,
                  }
                : {}),
              ...("modelOptions" in input ? { modelOptions: input.modelOptions ?? null } : {}),
              ...("model" in input ? { model: input.model ?? null } : {}),
            }
          : previousStartConfig;
      const runtimePayload =
        typeof input === "object" && input !== null
          ? {
              ...("cwd" in input ? { cwd: input.cwd ?? null } : {}),
              ...(model !== undefined ? { model } : {}),
              startConfig,
              instructionContext: {
                ...("projectTitle" in input ? { projectTitle: input.projectTitle } : {}),
                ...("threadTitle" in input ? { threadTitle: input.threadTitle } : {}),
                ...("turnCount" in input ? { turnCount: input.turnCount } : {}),
                ...("priorWorkSummary" in input
                  ? { priorWorkSummary: input.priorWorkSummary }
                  : {}),
                ...("preservedTranscriptBefore" in input
                  ? { preservedTranscriptBefore: input.preservedTranscriptBefore }
                  : {}),
                ...("preservedTranscriptAfter" in input
                  ? { preservedTranscriptAfter: input.preservedTranscriptAfter }
                  : {}),
                ...("restoredRecentFileRefs" in input
                  ? { restoredRecentFileRefs: input.restoredRecentFileRefs }
                  : {}),
                ...("restoredActivePlan" in input
                  ? { restoredActivePlan: input.restoredActivePlan }
                  : {}),
                ...("restoredTasks" in input ? { restoredTasks: input.restoredTasks } : {}),
                ...("sessionNotes" in input ? { sessionNotes: input.sessionNotes } : {}),
                ...("projectMemories" in input ? { projectMemories: input.projectMemories } : {}),
                ...("cwd" in input ? { cwd: input.cwd } : {}),
                ...("runtimeMode" in input ? { runtimeMode: input.runtimeMode } : {}),
                ...("workflowExecutionProfile" in input
                  ? { workflowExecutionProfile: input.workflowExecutionProfile }
                  : {}),
              },
            }
          : null;
      upsertPersistedBinding({
        threadId,
        projectId,
        provider,
        ...(providerInstanceId ? { providerInstanceId } : {}),
        runtimeMode: session.runtimeMode,
        status: "running",
        mcpEffectiveConfigVersion: projectId ? "mcp-version-test" : null,
        ...(session.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
        runtimePayload,
      });
      return Effect.succeed(session);
    });
    const sendTurn = vi.fn((_: unknown) =>
      Effect.succeed({
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnId: asTurnId("turn-1"),
      }),
    );
    const interruptTurn = vi.fn<ProviderServiceShape["interruptTurn"]>(() => Effect.void);
    const respondToRequest = vi.fn<ProviderServiceShape["respondToRequest"]>(() => Effect.void);
    const respondToUserInput = vi.fn<ProviderServiceShape["respondToUserInput"]>(() => Effect.void);
    const stopSession = vi.fn<ProviderServiceShape["stopSession"]>((input) =>
      Effect.sync(() => {
        const threadId =
          typeof input === "object" && input !== null && "threadId" in input
            ? (input as { threadId?: ThreadId }).threadId
            : undefined;
        if (!threadId) {
          return;
        }
        const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
        if (index >= 0) {
          runtimeSessions.splice(index, 1);
        }
      }),
    );
    const ensureWorktree = vi.fn<GitCoreShape["ensureWorktree"]>((input) =>
      Effect.sync(() => {
        fs.mkdirSync(input.path, { recursive: true });
        return { recreated: true };
      }),
    );
    const renamedBranches = new Map<string, string>();
    const renameBranch = vi.fn((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "newBranch" in input &&
          typeof input.newBranch === "string"
            ? input.newBranch
            : "renamed-branch",
      }).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (
              typeof input === "object" &&
              input !== null &&
              "cwd" in input &&
              typeof input.cwd === "string"
            )
              renamedBranches.set(input.cwd, result.branch);
          }),
        ),
      ),
    );
    const generateBranchName = vi.fn<TextGenerationShape["generateBranchName"]>(() =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateBranchName",
          detail: "disabled in test harness",
        }),
      ),
    );
    const generateThreadTitle = vi.fn<TextGenerationShape["generateThreadTitle"]>(() =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "disabled in test harness",
        }),
      ),
    );

    const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
    // Defaults to a runtime that cannot reconcile in place, so MCP apply restarts.
    const mcpReload: { result: McpReloadResult } = {
      result: {
        converged: false,
        restartRequired: true,
        servers: [],
        errors: [{ message: "Cannot change MCP servers in place." }],
      },
    };
    const reloadMcpConfigForProject = vi.fn<ProviderServiceShape["reloadMcpConfigForProject"]>(
      (input) =>
        Effect.succeed({
          sessions: runtimeSessions
            .filter(
              (session) =>
                session.provider === input.provider &&
                (!input.threadIds || input.threadIds.includes(session.threadId)),
            )
            .map((session) => ({
              threadId: session.threadId,
              result: mcpReload.result,
              instanceId: session.providerInstanceId ?? ProviderInstanceId.make(session.provider),
              generation: 0,
              requestedVersion: "mcp-version-test",
              attemptedVersion: "mcp-version-test",
              disposition: mcpReload.result.restartRequired
                ? ("restart-required" as const)
                : ("applied" as const),
            })),
        }),
    );
    const runOneOffPrompt = vi.fn(() =>
      recoverySummary === undefined ? unsupported() : Effect.succeed({ text: recoverySummary }),
    );
    const service: ProviderServiceShape = {
      replaceSession: (threadId, input) =>
        stopSession({ threadId }).pipe(
          Effect.andThen(Effect.suspend(() => startSession(threadId, input))),
        ),
      startSession: startSession as ProviderServiceShape["startSession"],
      sendTurn: sendTurn as ProviderServiceShape["sendTurn"],
      interruptTurn: interruptTurn as ProviderServiceShape["interruptTurn"],
      respondToRequest: respondToRequest as ProviderServiceShape["respondToRequest"],
      respondToUserInput: respondToUserInput as ProviderServiceShape["respondToUserInput"],
      respondToElicitation: () => Effect.die("unused"),
      stopSessionIf: () => Effect.succeed(false),
      stopSession: stopSession as ProviderServiceShape["stopSession"],
      listStartingWorkspaces: () => Effect.succeed([]),
      listSessions: () => Effect.succeed(runtimeSessions),
      getSessionCapabilities: () => Effect.succeed(null),
      assertSessionAction: () => Effect.die(new Error("assertSessionAction is unused here")),
      getCapabilities: (provider) =>
        Effect.succeed({
          sessionModelSwitch: provider === "codex" ? "in-session" : "in-session",
        }),
      classifyTurnInput: ({ text }) =>
        Effect.succeed(text.trimStart().startsWith("/") ? "native-command" : "prompt"),
      readThread: () => unsupported(),
      rollbackConversation: () => unsupported(),
      runOneOffPrompt,
      compactConversation: () => unsupported(),
      reloadMcpConfigForProject,
      streamEvents: Stream.fromPubSub(runtimeEventPubSub),
    };
    const providerSessionDirectory = {
      removePendingImport: () => Effect.succeed(false),
      upsert: (binding: ProviderRuntimeBinding) =>
        Effect.sync(() => {
          upsertPersistedBinding(binding);
        }),
      getProvider: (threadId: ThreadId) =>
        Effect.sync(() => persistedBindings.get(threadId)?.provider ?? "codex"),
      getBinding: vi.fn((threadId: ThreadId) =>
        Effect.sync(() =>
          persistedBindings.has(threadId)
            ? Option.some({
                ...persistedBindings.get(threadId)!,
                lastSeenAt: "2026-01-01T00:00:00.000Z",
              })
            : Option.none(),
        ),
      ),
      listThreadIds: () => Effect.sync(() => [...persistedBindings.keys()]),
      listBindings: () =>
        Effect.sync(() =>
          [...persistedBindings.values()].map((binding) => ({
            ...binding,
            lastSeenAt: "2026-01-01T00:00:00.000Z",
          })),
        ),
      updateMcpStateIfCurrent: () => Effect.succeed(true),
      updateHistoryReconciliationIfCurrent: () => Effect.succeed(true),
      updateTerminalLifecycleIfCurrent: () => Effect.succeed(true),
      listBindingsByProject: (projectId) =>
        Effect.sync(() =>
          [...persistedBindings.values()]
            .filter((binding) => binding.projectId === projectId)
            .map((binding) => ({
              ...binding,
              lastSeenAt: "2026-01-01T00:00:00.000Z",
            })),
        ),
    } satisfies ProviderSessionDirectoryShape;

    let flushTrace: Effect.Effect<void> = Effect.void;
    const tracePath = input?.tracePath;
    const tracerLayer = tracePath
      ? Layer.effect(
          Tracer.Tracer,
          Effect.gen(function* () {
            const options = {
              filePath: tracePath,
              maxBytes: 1024 * 1024,
              maxFiles: 2,
              batchWindowMs: 1,
            };
            const sink = yield* makeTraceSink(options);
            flushTrace = sink.flush;
            return yield* makeLocalFileTracer({ ...options, sink });
          }),
        )
      : Layer.empty;

    let readWorkspaceModel: OrchestrationEngineShape["getReadModel"] = () =>
      Effect.die("workspace model not ready");
    // The worktree preparation receipt that proves F5 created the thread's branch.
    const placeholderReceipt: { namingIntent: "temporary" | "explicit" | null } = {
      namingIntent: "temporary",
    };
    const workspaceGit = makeFakeGitCore({
      renameBranch,
      ensureWorktree,
      readWorktreePreparation: (worktreePath) =>
        Effect.gen(function* () {
          if (placeholderReceipt.namingIntent === null) return null;
          const model = yield* readWorkspaceModel();
          const thread = model.threads.find((entry) => entry.worktreePath === worktreePath);
          if (!thread?.branch) return null;
          return {
            namingIntent: placeholderReceipt.namingIntent,
            branch: thread.branch,
          } as unknown as WorktreePreparationReceipt;
        }),
      resolveCommonDir: () => Effect.promise(() => canonicalWorktreePath(workspaceRoot)),
      listWorktrees: () =>
        Effect.gen(function* () {
          const model = yield* readWorkspaceModel();
          return yield* Effect.forEach(
            model.threads.filter((thread) => thread.worktreePath),
            (thread) =>
              Effect.promise(async () => ({
                path: thread.worktreePath!,
                canonicalPath: await canonicalWorktreePath(thread.worktreePath!),
                headSha: "abc",
                branch: thread.branch,
                bare: false,
                detached: false,
                locked: null,
                prunable: null,
                isMain: false,
              })),
          );
        }),
      inspectCheckout: (cwd) =>
        Effect.gen(function* () {
          const model = yield* readWorkspaceModel();
          const thread = model.threads.find((thread) => thread.worktreePath === cwd);
          return {
            canonicalRoot: yield* Effect.promise(() => canonicalWorktreePath(cwd)),
            commonDir: yield* Effect.promise(() => canonicalWorktreePath(workspaceRoot)),
            registration: null,
            headSha: "abc",
            branch: renamedBranches.get(cwd) ?? thread?.branch ?? null,
            operation: null,
            hasInitializedSubmodules: false,
            hasTrackedChanges: false,
            hasUntrackedChanges: false,
            ignoredEntries: [],
            ignoredTruncated: false,
            upstreamRef: null,
            upstreamSha: null,
            aheadCount: null,
            behindCount: null,
          };
        }),
    }).service;
    const workspaceGitLayer = Layer.succeed(GitCore, workspaceGit);
    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(
        input?.controlClock ? Layer.succeed(ControlDeliveryClock, input.controlClock) : Layer.empty,
      ),
      Layer.provide(Layer.succeed(ProviderSessionDirectory, providerSessionDirectory)),
      Layer.provide(workspaceGitLayer),
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(SqlitePersistenceMemory),
    );
    const settingsLayer = ServerSettingsService.layerTest(input?.settings);
    const readEffectiveStoredConfig = vi.fn((projectId: ProjectId) =>
      Effect.succeed({
        projectId,
        commonVersion: "mcp-version-test",
        projectVersion: "mcp-version-test",
        effectiveVersion: "mcp-version-test",
        servers: input?.mcpServers ?? {},
      }),
    );
    const projectMcpLayer = Layer.succeed(ProjectMcpConfigService, {
      readCommonStoredConfig: () =>
        Effect.succeed({
          scope: "common" as const,
          version: "mcp-version-test",
          servers: {},
        }),
      readProjectStoredConfig: (projectId: ProjectId) =>
        Effect.succeed({
          scope: "project" as const,
          projectId,
          version: "mcp-version-test",
          servers: {},
        }),
      readEffectiveStoredConfig,
      readEffectiveRuntimeConfig: readEffectiveStoredConfig,
      readCommonConfig: () =>
        Effect.succeed({
          version: "mcp-version-test",
          servers: {},
        }),
      replaceCommonConfig: (_input) =>
        Effect.succeed({
          version: "mcp-version-test",
          servers: {},
        }),
      readProjectConfig: (projectId: ProjectId) =>
        Effect.succeed({
          projectId,
          version: "mcp-version-test",
          servers: {},
        }),
      replaceProjectConfig: (input) =>
        Effect.succeed({
          projectId: input.projectId,
          version: "mcp-version-test",
          servers: {},
        }),
      readEffectiveConfig: (projectId: ProjectId) =>
        Effect.succeed({
          projectId,
          commonVersion: "mcp-version-test",
          projectVersion: "mcp-version-test",
          effectiveVersion: "mcp-version-test",
          servers: {},
        }),
      readCodexServers: (projectId: ProjectId) =>
        Effect.succeed({
          projectId,
          effectiveVersion: "mcp-version-test",
          servers: {},
        }),
    });
    const providerLayer = input?.realCursorBinary
      ? makeProviderServiceLive().pipe(
          Layer.provide(
            Layer.effect(
              ProviderAdapterRegistry,
              Effect.gen(function* () {
                const adapter = yield* makeCursorAdapter(
                  Schema.decodeSync(CursorSettings)({ binaryPath: input.realCursorBinary }),
                );
                return makeAdapterRegistryMock({ cursor: adapter });
              }),
            ),
          ),
          Layer.provide(projectMcpLayer),
          Layer.provide(settingsLayer),
        )
      : Layer.succeed(ProviderService, service);
    const handoffLayer = input?.handoff
      ? Layer.mergeAll(
          ProviderHandoffStateRepositoryLive,
          ProviderTurnDeliveryRepositoryLive,
          Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId: ProviderInstanceId) =>
              Effect.succeed({
                instanceId,
                enabled: !instanceId.startsWith("disabled"),
                driverKind: ProviderDriverKind.make(
                  instanceId.startsWith("claude")
                    ? "claudeAgent"
                    : instanceId.startsWith("opencode")
                      ? "opencode"
                      : "codex",
                ),
              }),
          } as never),
          // Memoized: the same in-memory database the orchestration layer uses.
        ).pipe(Layer.provide(SqlitePersistenceMemory))
      : Layer.empty;
    const layer = ProviderCommandReactorLive.pipe(
      Layer.provideMerge(settingsLayer),
      Layer.provideMerge(handoffLayer),
      Layer.provideMerge(
        input?.pullRequest || input?.handoff || input?.withSql
          ? orchestrationLayer.pipe(Layer.provideMerge(SqlitePersistenceMemory))
          : orchestrationLayer,
      ),
      Layer.provideMerge(projectMcpLayer),
      Layer.provideMerge(providerLayer),
      Layer.provideMerge(Layer.succeed(ProviderSessionDirectory, providerSessionDirectory)),
      Layer.provideMerge(workspaceGitLayer),
      Layer.provideMerge(
        Layer.succeed(TextGeneration, {
          generateBranchName,
          generateThreadTitle,
        } as unknown as TextGenerationShape),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
      Layer.provideMerge(Layer.succeed(ThreadTitleRetryDelay, "1 millis")),
      Layer.provideMerge(tracerLayer),
      Layer.provideMerge(NodeServices.layer),
    );
    const runtime = ManagedRuntime.make(
      input?.onLog
        ? layer.pipe(
            Layer.provide(
              Logger.layer(
                [Logger.make(({ message }) => input.onLog!(message)), Logger.tracerLogger],
                { mergeWithExisting: false },
              ),
            ),
          )
        : layer,
    );

    const engine = withFixtureWorkspaceWrites(
      await runtime.runPromise(Effect.service(OrchestrationEngineService)),
    );
    readWorkspaceModel = engine.getReadModel;
    const reactor = await runtime.runPromise(Effect.service(ProviderCommandReactor));
    if (input?.orphanedTitleRegenerationBeforeStart) {
      await Effect.runPromise(
        engine.dispatch({
          type: "project.create",
          commandId: CommandId.makeUnsafe("cmd-project-create-before-reactor"),
          projectId: asProjectId("project-1"),
          title: "Provider Project",
          workspaceRoot,
          defaultModel: "gpt-5-codex",
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.makeUnsafe("cmd-thread-create-before-reactor"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          projectId: asProjectId("project-1"),
          title: input.threadTitle ?? "Thread",
          model: input.threadModel ?? "gpt-5-codex",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: now,
        }),
      );
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe("cmd-title-orphaned-before-reactor"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          regenerateTitle: true,
        }),
      );
    }
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reactor.start.pipe(Scope.provide(scope)));
    const pendingDeliveries = new Set<Promise<unknown>>();
    // Turn delivery is outbox-owned in production. These focused reactor tests
    // bridge committed turn intents directly into the exposed delivery entrypoint.
    await Effect.runPromise(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "thread.turn-start-requested" && input?.bridgeTurnDelivery !== false
          ? Effect.promise(() => {
              const delivery = runtime.runPromise(
                reactor.deliverTurnStart(event).pipe(Scope.provide(scope!)),
              );
              pendingDeliveries.add(delivery);
              return delivery.finally(() => pendingDeliveries.delete(delivery));
            }).pipe(Effect.asVoid)
          : Effect.void,
      ).pipe(Effect.forkScoped({ startImmediately: true }), Scope.provide(scope)),
    );
    const drain = () => Effect.runPromise(reactor.drain);

    if (!input?.orphanedTitleRegenerationBeforeStart) {
      await Effect.runPromise(
        engine.dispatch({
          type: "project.create",
          commandId: CommandId.makeUnsafe("cmd-project-create"),
          projectId: asProjectId("project-1"),
          title: "Provider Project",
          workspaceRoot,
          defaultModel: "gpt-5-codex",
          createdAt: now,
        }),
      );
      if (input?.createThread !== false) {
        await Effect.runPromise(
          engine.dispatch({
            type: "thread.create",
            commandId: CommandId.makeUnsafe("cmd-thread-create"),
            threadId: ThreadId.makeUnsafe("thread-1"),
            projectId: asProjectId("project-1"),
            title: input?.threadTitle ?? "Thread",
            ...(input?.pullRequest ? { pullRequest: input.pullRequest } : {}),
            model: input?.threadModel ?? "gpt-5-codex",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            branch: null,
            worktreePath: null,
            createdAt: now,
          }),
        );
      }
    }

    return {
      flushTrace: () => Effect.runPromise(flushTrace),
      waitForDeliveries: () => Promise.all(pendingDeliveries),
      updateSettings: (patch: ServerSettingsPatch) =>
        runtime.runPromise(
          Effect.flatMap(Effect.service(ServerSettingsService), (settings) =>
            settings.updateSettings(patch),
          ),
        ),
      actualProvider: await runtime.runPromise(Effect.service(ProviderService)),
      engine,
      reactor,
      runOneOffPrompt,
      startSession,
      sendTurn,
      interruptTurn,
      respondToRequest,
      respondToUserInput,
      stopSession,
      renameBranch,
      ensureWorktree,
      placeholderReceipt,
      setLocalBranch: (branch: string) => renamedBranches.set(workspaceRoot, branch),
      setWorktreeBranch: (cwd: string, branch: string) => renamedBranches.set(cwd, branch),
      generateBranchName,
      generateThreadTitle,
      runtimeSessions,
      stampSubmissionSource: (
        commandId: CommandId,
        threadId: ThreadId,
        source: "human" | "automation",
      ) =>
        runtime.runPromise(
          Effect.gen(function* () {
            const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
            if (Option.isNone(sql)) throw new Error("Fixture did not expose its database");
            yield* stampSubmissionSource(commandId, threadId, source).pipe(
              Effect.provideService(SqlClient.SqlClient, sql.value),
            );
          }),
        ),
      corruptTitleLink: () =>
        runtime.runPromise(
          Effect.gen(function* () {
            const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
            if (Option.isNone(sql)) throw new Error("Fixture did not expose its link database");
            yield* sql.value`UPDATE projection_thread_pull_requests SET title='' WHERE thread_id='thread-1'`;
          }),
        ),
      mcpReload,
      readEffectiveStoredConfig,
      readEffectiveRuntimeConfig: readEffectiveStoredConfig,
      reloadMcpConfigForProject,
      stateDir,
      workspaceRoot,
      upsertBinding: (binding: ProviderRuntimeBinding) => {
        upsertPersistedBinding(binding);
      },
      getBinding: (threadId: ThreadId) => persistedBindings.get(threadId),
      /** Runs against the durable delivery store the reactor sees (handoff harness only). */
      withDeliveries: <A, E>(
        use: (repository: typeof ProviderTurnDeliveryRepository.Service) => Effect.Effect<A, E>,
      ) =>
        runtime.runPromise(
          Effect.flatMap(Effect.service(ProviderTurnDeliveryRepository), use) as Effect.Effect<
            A,
            E
          >,
        ),
      /** Releases accepted turn reservations, as their completed provider turns would. */
      /** Runs a statement against the harness database (handoff harness only). */
      withSql: <A, E>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
        runtime.runPromise(
          Effect.flatMap(Effect.service(SqlClient.SqlClient), use) as Effect.Effect<A, E>,
        ),
      completeAcceptedTurns: () =>
        runtime.runPromise(
          Effect.flatMap(
            Effect.service(SqlClient.SqlClient),
            (sql) =>
              sql`UPDATE provider_turn_deliveries SET reservation_released_at = ${new Date().toISOString()}
                WHERE state = 'accepted' AND reservation_released_at IS NULL`,
          ) as Effect.Effect<unknown>,
        ),
      readHandoffState: (threadId: ThreadId) =>
        runtime.runPromise(
          Effect.serviceOption(ProviderHandoffStateRepository).pipe(
            Effect.flatMap((repository) =>
              Option.isSome(repository) ? repository.value.get(threadId) : Effect.succeed(null),
            ),
          ),
        ),
      readBinding: providerSessionDirectory.getBinding,
      removeLiveSession: (threadId: ThreadId) => {
        const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
        if (index >= 0) runtimeSessions.splice(index, 1);
      },
      /** Rewrites the adapter's live session record, as a running turn would. */
      replaceLiveSession: (
        threadId: ThreadId,
        update: (session: ProviderSession) => ProviderSession,
      ) => {
        const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
        if (index < 0) throw new Error(`No live session for ${threadId}`);
        runtimeSessions[index] = update(runtimeSessions[index]!);
      },
      drain,
    };
  }

  async function scratchThread(harness: Awaited<ReturnType<typeof createHarness>>) {
    const projectId = asProjectId("scratch");
    const threadId = ThreadId.makeUnsafe("scratch-thread");
    const now = new Date().toISOString();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.scratch.create",
        commandId: CommandId.makeUnsafe("create-scratch"),
        projectId,
        workspaceRoot: path.join(harness.stateDir, "scratch"),
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("create-scratch-thread"),
        threadId,
        projectId,
        title: "Research",
        model: "gpt-5-codex",
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );
    return threadId;
  }

  async function pendingTurn(
    harness: Awaited<ReturnType<typeof createHarness>>,
    threadId: ThreadId,
    suffix: string,
  ) {
    const messageId = asMessageId(`scratch-message-${suffix}`);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe(`scratch-turn-${suffix}`),
        threadId,
        message: { messageId, role: "user", text: "Research the topic", attachments: [] },
        provider: "codex",
        model: "gpt-5-codex",
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: new Date().toISOString(),
      }),
    );
    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const intent = events.find(
      (event) =>
        event.type === "thread.turn-start-requested" && event.payload.messageId === messageId,
    );
    if (!intent || intent.type !== "thread.turn-start-requested")
      throw new Error("Missing scratch intent");
    return intent;
  }

  it.each([
    { scratchPath: null },
    { scratchPath: "/outside/wrong" },
    { branch: "main" },
    { worktreePath: "/wrong" },
  ])("rejects seeded malformed scratch state before adapter startup: %j", async (malformed) => {
    const harness = await createHarness({ bridgeTurnDelivery: false });
    const threadId = await scratchThread(harness);
    const intent = await pendingTurn(harness, threadId, "bad");
    const model = await Effect.runPromise(harness.engine.getReadModel());
    // Simulate persisted corruption that predates the decider invariant.
    Object.assign(model.threads.find((thread) => thread.id === threadId)!, malformed);
    const failure = await Effect.runPromise(
      harness.reactor.deliverTurnStart(intent).pipe(Effect.flip, Effect.scoped),
    );
    expect(failure).toMatchObject({
      _tag: "ProviderTurnDeliveryError",
      certainty: "not_sent",
      retryable: false,
    });
    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const failed = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
      (thread) => thread.id === threadId,
    )!;
    expect(
      failed.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBe(true);
    const other = await pendingTurn(harness, ThreadId.makeUnsafe("thread-1"), "good");
    await Effect.runPromise(harness.reactor.deliverTurnStart(other).pipe(Effect.scoped));
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
  });

  it("omits scratch project title and memories and validates reused sessions before sending", async () => {
    const harness = await createHarness({ bridgeTurnDelivery: false });
    const threadId = await scratchThread(harness);
    const first = await pendingTurn(harness, threadId, "first");
    await Effect.runPromise(harness.reactor.deliverTurnStart(first).pipe(Effect.scoped));
    const binding = harness.getBinding(threadId);
    expect(binding).toBeDefined();
    const context = (
      binding!.runtimePayload as {
        instructionContext: Record<string, unknown>;
      }
    ).instructionContext;
    expect(context.projectTitle).toBeUndefined();
    expect(context.projectMemories).toBeUndefined();
    expect(path.dirname(String(context.cwd))).toBe(path.join(harness.stateDir, "scratch"));
    expect(harness.ensureWorktree).not.toHaveBeenCalled();
    const second = await pendingTurn(harness, threadId, "second");
    const model = await Effect.runPromise(harness.engine.getReadModel());
    Object.assign(model.threads.find((thread) => thread.id === threadId)!, { scratchPath: null });
    const failure = await Effect.runPromise(
      harness.reactor.deliverTurnStart(second).pipe(Effect.flip, Effect.scoped),
    );
    expect(failure).toMatchObject({ certainty: "not_sent", retryable: false });
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
  });

  it.each(["runtime mode", "metadata", "MCP restart"] as const)(
    "rejects malformed scratch workspace during %s refresh without inventing a failed turn",
    async (operation) => {
      const logs: unknown[] = [];
      const harness = await createHarness({
        bridgeTurnDelivery: false,
        onLog: (message) => logs.push(...(Array.isArray(message) ? message : [message])),
      });
      const threadId = await scratchThread(harness);
      const first = await pendingTurn(harness, threadId, "refresh");
      await Effect.runPromise(harness.reactor.deliverTurnStart(first).pipe(Effect.scoped));
      const model = await Effect.runPromise(harness.engine.getReadModel());
      const thread = model.threads.find((entry) => entry.id === threadId)!;
      Object.assign(thread, { scratchPath: null });
      if (operation === "MCP restart") {
        const instanceId = ProviderInstanceId.makeUnsafe("claudeAgent");
        Object.assign(harness.runtimeSessions.find((entry) => entry.threadId === threadId)!, {
          provider: "claudeAgent",
          providerInstanceId: instanceId,
        });
        harness.upsertBinding({
          ...harness.getBinding(threadId)!,
          provider: "claudeAgent",
          providerInstanceId: instanceId,
          mcpEffectiveConfigVersion: "old-config",
        });
        const result = await Effect.runPromise(
          harness.reactor.applyMcpConfigToLiveSessions({
            scope: "project",
            projectId: thread.projectId,
          }),
        );
        expect(result.claudeRestarted).toBe(0);
        expect(result.failures).toHaveLength(1);
      } else {
        await Effect.runPromise(
          harness.engine.dispatch(
            operation === "runtime mode"
              ? {
                  type: "thread.runtime-mode.set",
                  commandId: CommandId.makeUnsafe("bad-scratch-refresh"),
                  threadId,
                  runtimeMode: "full-access",
                  createdAt: new Date().toISOString(),
                }
              : {
                  type: "thread.meta.update",
                  commandId: CommandId.makeUnsafe("bad-scratch-refresh"),
                  threadId,
                  model: "gpt-5-codex",
                },
          ),
        );
        await waitFor(() => logs.includes("provider command reactor failed to refresh session"));
      }
      const current = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (entry) => entry.id === threadId,
      )!;
      expect(
        current.activities.filter((activity) => activity.kind === "provider.turn.start.failed"),
      ).toEqual([]);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["steer", "continuation"] as const)(
    "reports malformed scratch workspace failures for the %s operation",
    async (operation) => {
      const harness = await createHarness({ bridgeTurnDelivery: false });
      const threadId = await scratchThread(harness);
      const intent = await pendingTurn(harness, threadId, operation);
      const model = await Effect.runPromise(harness.engine.getReadModel());
      Object.assign(model.threads.find((thread) => thread.id === threadId)!, {
        scratchPath: null,
      });
      const request =
        operation === "steer"
          ? {
              ...intent,
              type: "thread.turn-steer-requested" as const,
              payload: { ...intent.payload, expectedTurnId: TurnId.makeUnsafe("active-turn") },
            }
          : {
              ...intent,
              payload: { ...intent.payload, continuationRequestId: "native-wake" },
            };
      const failure = await Effect.runPromise(
        harness.reactor.deliverTurnStart(request).pipe(Effect.flip, Effect.scoped),
      );
      expect(failure).toMatchObject({ certainty: "not_sent", retryable: false });
      const failed = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (thread) => thread.id === threadId,
      )!;
      expect(failed.activities.at(-1)).toMatchObject({
        kind: `provider.turn.${operation}.failed`,
        summary: `Provider turn ${operation} failed`,
      });
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    },
  );

  it.each(["native", "summary"] as const)(
    "recovers missing native history only when the latest compaction is %s",
    async (kind) => {
      const harness = await createHarness({
        nativeFallback: true,
        recoverySummary: "Recovered details from F5 transcript",
      });
      const threadId = ThreadId.makeUnsafe("thread-1");
      const now = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.compacted.record",
          commandId: CommandId.makeUnsafe("record-native-compaction"),
          threadId,
          compaction: {
            kind,
            summary: kind === "native" ? "Provider compacted context" : "Existing F5 summary",
            trigger: "manual",
            estimatedTokens: 100,
            modelContextWindowTokens: 200000,
            createdAt: now,
            direction: null,
            pivotMessageId: null,
            fromTurnCount: null,
            toTurnCount: null,
          },
          createdAt: now,
        }),
      );
      harness.upsertBinding({
        threadId,
        provider: "codex",
        projectId: asProjectId("project-1"),
        status: "stopped",
        resumeCursor: { threadId: "missing-native" },
        runtimePayload: { cwd: harness.workspaceRoot },
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("turn-after-missing-native"),
          threadId,
          message: {
            messageId: asMessageId("resume-message"),
            role: "user",
            text: "Continue",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.runOneOffPrompt.mock.calls.length).toBe(kind === "native" ? 1 : 0);
      expect(harness.startSession.mock.calls.length).toBe(kind === "native" ? 2 : 1);
      if (kind === "native")
        expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
          priorWorkSummary: "Recovered details from F5 transcript",
          resumeCursor: { threadId: "replacement-native" },
        });
      else
        expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
          priorWorkSummary: "Existing F5 summary",
        });
    },
  );

  it("summarizes a lost Claude transcript once, then resumes without another summary", async () => {
    const harness = await createHarness({
      recoverySummary: "Recovered details from F5 transcript",
    });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const startTurn = async (id: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe(`turn-${id}`),
          threadId,
          message: {
            messageId: asMessageId(`message-${id}`),
            role: "user",
            text: "Continue",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: new Date().toISOString(),
        }),
      );
    harness.upsertBinding({
      threadId,
      provider: "codex",
      projectId: asProjectId("project-1"),
      status: "stopped",
      resumeCursor: { threadId: "native-1", transcriptIncomplete: true },
      runtimePayload: { cwd: harness.workspaceRoot },
    });
    await startTurn("after-lost-writes");
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.runOneOffPrompt).toHaveBeenCalledTimes(1);
    const first = harness.startSession.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(first).toMatchObject({
      priorWorkSummary: "Recovered details from F5 transcript",
      resumeCursor: { threadId: "native-1" },
    });
    expect(first.resumeCursor).not.toHaveProperty("transcriptIncomplete");

    // The next start (restart, idle reap, setting change) resumes the cleared cursor.
    await Effect.runPromise(harness.stopSession({ threadId }));
    harness.upsertBinding({
      threadId,
      provider: "codex",
      projectId: asProjectId("project-1"),
      status: "stopped",
      resumeCursor: first.resumeCursor,
      runtimePayload: { cwd: harness.workspaceRoot },
    });
    await startTurn("next-start");
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.runOneOffPrompt).toHaveBeenCalledTimes(1);
  });

  it("composes reactor, ProviderService and Cursor ACP: answers and interrupt reach an unresolved prompt", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "f5-composed-acp-"));
    createdStateDirs.add(directory);
    const exitLogPath = path.join(directory, "exit.log");
    const binary = await writeAcpWrapper(
      path.join(directory, "cursor"),
      path.resolve(import.meta.dirname, "../../../scripts/acp-mock-agent.ts"),
      {
        env: {
          T3_ACP_EMIT_TOOL_CALLS: "1",
          T3_ACP_WAIT_AFTER_PERMISSION: "1",
          T3_ACP_EXIT_LOG_PATH: exitLogPath,
        },
      },
    );
    const harness = await createHarness({ realCursorBinary: binary, threadModel: "composer-2" });
    const threadId = ThreadId.makeUnsafe("thread-1");
    try {
      const approvalPromise = Effect.runPromise(
        Stream.runHead(
          harness.actualProvider.streamEvents.pipe(
            Stream.filter((event) => event.type === "request.opened"),
          ),
        ),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("composed-acp:start"),
          threadId,
          provider: "cursor",
          model: "composer-2",
          runtimeMode: "approval-required",
          interactionMode: "default",
          message: {
            messageId: MessageId.makeUnsafe("composed-acp:message"),
            role: "user",
            text: "run tool",
            attachments: [],
          },
          createdAt: new Date().toISOString(),
        }),
      );
      const approval = await approvalPromise;
      expect(Option.isSome(approval)).toBe(true);
      if (Option.isNone(approval) || approval.value.type !== "request.opened")
        throw new Error("No ACP approval");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.approval.respond",
          commandId: CommandId.makeUnsafe("composed-acp:approve"),
          threadId,
          requestId: asApprovalRequestId(approval.value.requestId!),
          decision: "accept",
          createdAt: new Date().toISOString(),
        }),
      );
      await harness.drain();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.makeUnsafe("composed-acp:interrupt"),
          threadId,
          createdAt: new Date().toISOString(),
        }),
      );
      await harness.drain();
      const sessions = await Effect.runPromise(harness.actualProvider.listSessions());
      expect(sessions.find((session) => session.threadId === threadId)?.status).not.toBe("stopped");
    } finally {
      // The agent runs in the workspace and Windows cannot remove a live
      // process's cwd, so stop it even when an assertion above failed.
      await Effect.runPromise(harness.actualProvider.stopSession({ threadId })).catch(
        () => undefined,
      );
      if (fs.existsSync(`${exitLogPath}.pids`)) await waitForAgentExit(exitLogPath);
    }
  }, 20_000);

  it("reuses a read-only document merge session for a profile-less refinement", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.workflow.create",
        commandId: CommandId.makeUnsafe("document-create"),
        projectId: asProjectId("project-1"),
        workflowId: PlanningWorkflowId.makeUnsafe("document"),
        title: "Document",
        slug: "document",
        templateId: "builtin.document.dual",
        templateVersion: 2,
        documentType: "rfc",
        requirementPrompt: "Describe the system",
        plansDirectory: "plans",
        selfReviewEnabled: true,
        authorThreadIdA: ThreadId.makeUnsafe("author-a"),
        authorThreadIdB: ThreadId.makeUnsafe("author-b"),
        branchA: { provider: "codex", model: "gpt-5-codex" },
        branchB: { provider: "claudeAgent", model: "claude-sonnet-4-6" },
        merge: { provider: "codex", model: "gpt-5-codex" },
        createdAt: now,
      }),
    );
    const workflow = (await Effect.runPromise(harness.engine.getReadModel())).planningWorkflows[0]!;
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.workflow.upsert",
        commandId: CommandId.makeUnsafe("document-merge"),
        projectId: workflow.projectId,
        workflow: { ...workflow, merge: { ...workflow.merge, threadId, status: "manual_review" } },
        createdAt: now,
      }),
    );
    for (const [index, mode] of ["plan", "default"].entries()) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe(`document-turn-${index}`),
          threadId,
          message: {
            messageId: asMessageId(`document-message-${index}`),
            role: "user",
            text: index === 0 ? "Merge document" : "Shorten the introduction",
            attachments: [],
          },
          provider: "codex",
          model: "gpt-5-codex",
          runtimeMode: "full-access",
          interactionMode: mode as "plan" | "default",
          ...(index === 0 ? { workflowExecutionProfile: "attended-readonly" as const } : {}),
          createdAt: now,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === index + 1);
    }
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.stopSession).not.toHaveBeenCalled();
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      workflowExecutionProfile: "attended-readonly",
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      workflowExecutionProfile: "attended-readonly",
    });
    expect(harness.getBinding(threadId)?.runtimePayload).toMatchObject({
      instructionContext: { workflowExecutionProfile: "attended-readonly" },
    });
  });

  it.each(["metadata", "runtime mode"] as const)(
    "serializes a %s refresh with delivery without blocking another thread's interrupt",
    async (change) => {
      const harness = await createHarness();
      const threadId = ThreadId.makeUnsafe("thread-1");
      const otherId = ThreadId.makeUnsafe("thread-2");
      const now = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.makeUnsafe("profile-other-create"),
          threadId: otherId,
          projectId: asProjectId("project-1"),
          title: "Other thread",
          model: "gpt-5-codex",
          interactionMode: "default",
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: now,
        }),
      );
      const send = (id: ThreadId, index: number, profile = true) =>
        Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe(`profile-start-${index}`),
            threadId: id,
            message: {
              messageId: asMessageId(`profile-message-${index}`),
              role: "user",
              text: "Continue",
              attachments: [],
            },
            provider: "codex",
            model: "gpt-5-codex",
            interactionMode: "default",
            runtimeMode: "approval-required",
            ...(profile ? { workflowExecutionProfile: "attended-readonly" as const } : {}),
            createdAt: now,
          }),
        );
      await send(threadId, 1);
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.waitForDeliveries();
      await send(otherId, 2);
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      await harness.waitForDeliveries();
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.promise(async () => {
          await blocked;
          return { threadId, turnId: asTurnId("profile-delivered") };
        }),
      );
      try {
        await send(threadId, 3);
        await waitFor(() => harness.sendTurn.mock.calls.length === 3);
        const readsBefore = harness.readEffectiveRuntimeConfig.mock.calls.length;
        await Effect.runPromise(
          harness.engine.dispatch(
            change === "metadata"
              ? {
                  type: "thread.meta.update",
                  commandId: CommandId.makeUnsafe("profile-meta"),
                  threadId,
                  model: "gpt-5-codex",
                }
              : {
                  type: "thread.runtime-mode.set",
                  commandId: CommandId.makeUnsafe("profile-mode"),
                  threadId,
                  runtimeMode: "full-access",
                  createdAt: now,
                },
          ),
        );
        // A completed serial-worker drain proves refresh admission, but must not
        // wait for this thread's blocked send.
        await harness.drain();
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.makeUnsafe("profile-other-interrupt"),
            threadId: otherId,
            createdAt: now,
          }),
        );
        await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
        expect(harness.interruptTurn.mock.calls[0]?.[0]).toMatchObject({ threadId: otherId });
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.startSession).toHaveBeenCalledTimes(2);
        release();
        await harness.waitForDeliveries();
        await waitFor(() => harness.readEffectiveRuntimeConfig.mock.calls.length > readsBefore);
        if (change === "runtime mode") {
          await waitFor(() => harness.startSession.mock.calls.length === 3);
          expect(harness.startSession.mock.calls[2]?.[1]).toMatchObject({
            workflowExecutionProfile: "attended-readonly",
          });
        } else {
          expect(harness.startSession).toHaveBeenCalledTimes(2);
          expect(harness.stopSession).not.toHaveBeenCalled();
        }
        expect(harness.getBinding(threadId)?.runtimePayload).toMatchObject({
          instructionContext: { workflowExecutionProfile: "attended-readonly" },
        });
        const startsBeforeUserTurn = harness.startSession.mock.calls.length;
        await send(threadId, 4, false);
        await waitFor(() => harness.sendTurn.mock.calls.length === 4);
        await harness.waitForDeliveries();
        expect(harness.startSession).toHaveBeenCalledTimes(startsBeforeUserTurn + 1);
        expect(harness.startSession.mock.calls.at(-1)?.[1]).not.toHaveProperty(
          "workflowExecutionProfile",
        );
      } finally {
        release();
      }
    },
  );

  it.each(["stop", "archive", "delete", "generation"] as const)(
    "drops a deferred refresh after %s while delivery holds the gate",
    async (change) => {
      const harness = await createHarness();
      const threadId = ThreadId.makeUnsafe("thread-1");
      const createdAt = new Date().toISOString();
      const send = (index: number) =>
        Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe(`refresh-fence-${index}`),
            threadId,
            message: {
              messageId: asMessageId(`refresh-fence-${index}`),
              role: "user",
              text: "Continue",
              attachments: [],
            },
            provider: "codex",
            model: "gpt-5-codex",
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt,
          }),
        );
      await send(1);
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.waitForDeliveries();
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.promise(async () => {
          await blocked;
          return { threadId, turnId: asTurnId("blocked-delivery") };
        }),
      );
      try {
        await send(2);
        await waitFor(() => harness.sendTurn.mock.calls.length === 2);
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.makeUnsafe("deferred-refresh"),
            threadId,
            runtimeMode: "full-access",
            createdAt,
          }),
        );
        await harness.drain();
        if (change === "generation") {
          const binding = harness.getBinding(threadId)!;
          harness.upsertBinding({
            ...binding,
            runtimePayload: {
              ...(binding.runtimePayload as Record<string, unknown>),
              sessionGeneration: 100,
            },
          });
        } else {
          await Effect.runPromise(
            harness.engine.dispatch({
              type:
                change === "stop"
                  ? "thread.session.stop"
                  : change === "archive"
                    ? "thread.archive"
                    : "thread.delete",
              commandId: CommandId.makeUnsafe("supersede-refresh"),
              threadId,
              createdAt,
            }),
          );
          if (change === "stop") await waitFor(() => harness.stopSession.mock.calls.length === 1);
        }
        const readsBefore = harness.readBinding.mock.calls.length;
        release();
        await harness.waitForDeliveries();
        await waitFor(() => harness.readBinding.mock.calls.length > readsBefore);
        await harness.drain();
        expect(harness.startSession).toHaveBeenCalledTimes(1);
      } finally {
        release();
      }
    },
  );

  it("coalesces model-instance selections made while a delivery holds the gate", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.makeUnsafe("thread-1");
    const createdAt = new Date().toISOString();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness.sendTurn.mockImplementationOnce(() =>
      Effect.promise(async () => {
        await blocked;
        return { threadId, turnId: asTurnId("selected-delivery") };
      }),
    );
    try {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("selections-send"),
          threadId,
          message: {
            messageId: asMessageId("selections-message"),
            role: "user",
            text: "Continue",
            attachments: [],
          },
          provider: "codex",
          model: "gpt-5-codex",
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      for (const instanceId of ["obsolete-codex", "codex"]) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.meta.update",
            commandId: CommandId.makeUnsafe(`selection-${instanceId}`),
            threadId,
            model: "gpt-5-codex",
            modelSelection: {
              model: "gpt-5-codex",
              instanceId: ProviderInstanceId.makeUnsafe(instanceId),
            },
          }),
        );
        await harness.drain();
      }
      const readsBefore = harness.readEffectiveRuntimeConfig.mock.calls.length;
      release();
      await harness.waitForDeliveries();
      await waitFor(() => harness.readEffectiveRuntimeConfig.mock.calls.length >= readsBefore + 2);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.getBinding(threadId)?.resumeCursor).toEqual({ opaque: "cursor-1" });
    } finally {
      release();
    }
  });

  it("reacts to thread.turn.start by ensuring session and sending provider turn", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-1"),
          role: "user",
          text: "hello reactor",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[0]).toEqual(ThreadId.makeUnsafe("thread-1"));
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: harness.workspaceRoot,
      projectTitle: "Provider Project",
      threadTitle: "Thread",
      turnCount: 0,
      model: "gpt-5-codex",
      runtimeMode: "approval-required",
    });

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  it("surfaces oversized user messages without starting a provider turn", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-oversized"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-oversized"),
          role: "user",
          text: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1),
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return Boolean(
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.turn.start.failed",
    );
    expect(failureActivity?.payload).toMatchObject({
      detail: expect.stringContaining("120,000 character provider input limit"),
    });
  });

  describe("thread references", () => {
    const reference = "[Source thread](f5://thread/source-thread)";
    const sentInput = (harness: { readonly sendTurn: { mock: { calls: unknown[][] } } }) =>
      (harness.sendTurn.mock.calls[0]?.[0] as { readonly input?: string } | undefined)?.input;
    const startWithReference = async (
      harness: Awaited<ReturnType<typeof createHarness>>,
      id: string,
      text: string,
      source?: "human" | "automation",
    ) => {
      const commandId = CommandId.makeUnsafe(`cmd-ref-${id}`);
      if (source)
        await harness.stampSubmissionSource(commandId, ThreadId.makeUnsafe("thread-1"), source);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId,
          threadId: ThreadId.makeUnsafe("thread-1"),
          message: {
            messageId: asMessageId(`message-ref-${id}`),
            role: "user",
            text,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: new Date().toISOString(),
        }),
      );
    };

    it("sends the reference block to the provider and labels to title generation", async () => {
      const harness = await createHarness({ withSql: true, threadTitle: DEFAULT_NEW_THREAD_TITLE });
      harness.generateThreadTitle.mockImplementation(() => Effect.succeed({ title: "Titled" }));
      const text = `Continue from ${reference}`;
      await startWithReference(harness, "human", text, "human");
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      const input = String(sentInput(harness));
      expect(input.startsWith(text)).toBe(true);
      expect(input).toContain("<f5-thread-references>");
      expect(input).toContain("- threadId: source-thread (unavailable)");
      expect(getProviderTurnInputLengthIssue(input)).toBeNull();
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const stored = readModel.threads
        .find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"))
        ?.messages.find((message) => message.id === asMessageId("message-ref-human"));
      expect(stored?.text).toBe(text);
      await waitFor(() => harness.generateThreadTitle.mock.calls.length >= 1);
      expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
        message: "Continue from Source thread",
      });
    });

    it("passes thread title instructions to title generation", async () => {
      const harness = await createHarness({
        withSql: true,
        threadTitle: DEFAULT_NEW_THREAD_TITLE,
        settings: { threadTitleInstructions: "Use two to four words." },
      });
      harness.generateThreadTitle.mockImplementation(() => Effect.succeed({ title: "Titled" }));
      await startWithReference(harness, "instructions", "Investigate reconnects", "human");
      await waitFor(() => harness.generateThreadTitle.mock.calls.length >= 1);
      expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
        instructions: "Use two to four words.",
      });
    });

    it("does not authorize references in unstamped or automation sends", async () => {
      const harness = await createHarness({ withSql: true });
      await startWithReference(harness, "bot", `Bot says ${reference}`, "automation");
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(sentInput(harness)).toBe(`Bot says ${reference}`);
    });

    it("fails a near-limit start and steer as not sent before the provider", async () => {
      const harness = await createHarness({ withSql: true });
      // Fits the raw provider limit, but not once the reference block is appended.
      const text = `${reference}${"x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS - reference.length - 100)}`;
      expect(getProviderTurnInputLengthIssue(text)).toBeNull();
      await startWithReference(harness, "long", text, "human");
      await waitFor(async () => {
        const readModel = await Effect.runPromise(harness.engine.getReadModel());
        return Boolean(
          readModel.threads
            .find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"))
            ?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
        );
      });
      expect(harness.sendTurn).not.toHaveBeenCalled();

      const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
      const start = Array.from(events).find(
        (event) => event.type === "thread.turn-start-requested",
      );
      if (!start || start.type !== "thread.turn-start-requested")
        throw new Error("Missing turn start intent.");
      // A steer with the same text fills the provider input past its limit.
      await startWithReference(harness, "steer", text, "human");
      const steer = {
        ...start,
        type: "thread.turn-steer-requested" as const,
        payload: {
          ...start.payload,
          messageId: asMessageId("message-ref-steer"),
          expectedTurnId: TurnId.makeUnsafe("live-turn"),
        },
      };
      const result = await Effect.runPromise(
        harness.reactor.deliverTurnStart(steer).pipe(Effect.result, Effect.scoped),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure")
        expect(result.failure).toMatchObject({ certainty: "not_sent", retryable: false });
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });
  });

  it("seeds thread token usage with hidden instructions and AGENTS.md context", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(harness.workspaceRoot, "AGENTS.md"), "a".repeat(4_000), "utf8");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-hidden-context"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-hidden-context"),
          role: "user",
          text: "hello reactor",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));

    expect(thread?.estimatedContextTokens).toBeGreaterThan(
      roughTokenEstimateFromCharacters("hello reactor".length + 4_000),
    );
    expect(thread?.session?.estimatedContextTokens).toBe(thread?.estimatedContextTokens);
    expect(thread?.session?.tokenUsageSource).toBe("estimated");
  });

  it.each(["codex", "claudeAgent"] as const)(
    "restores workflow compaction context across %s session starts",
    async (provider) => {
      const harness = await createHarness({ nativeCursors: true });
      const threadId = ThreadId.makeUnsafe("thread-1");
      const instanceId = ProviderInstanceId.makeUnsafe(provider);
      const model = provider === "codex" ? "gpt-5-codex" : "claude-sonnet-4-6";
      const recordId = CommandId.makeUnsafe("apply-reviews-compaction-record");
      const at = new Date().toISOString();
      const summary = "The original implementation is complete and remains in the checkout.";
      harness.upsertBinding({
        threadId,
        provider,
        providerInstanceId: instanceId,
        status: "stopped",
        resumeCursor: null,
        runtimePayload: { cwd: harness.workspaceRoot, sessionGeneration: 5 },
      });
      await appendAssistantContext(harness.engine, {
        threadId,
        turnId: asTurnId("implementation-before-compaction"),
        createdAt: at,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.compacted.record",
          commandId: recordId,
          threadId,
          createdAt: at,
          compaction: {
            kind: "summary",
            summary,
            trigger: "automatic",
            estimatedTokens: 11_567,
            freshSessionRecordId: recordId,
            retiredSessionGeneration: 4,
            modelContextWindowTokens: 200_000,
            createdAt: at,
            direction: null,
            pivotMessageId: null,
            fromTurnCount: 1,
            toTurnCount: 1,
          },
        }),
      );
      const send = (id: string) =>
        Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe(id),
            threadId,
            message: {
              messageId: asMessageId(id),
              role: "user",
              text: "Apply the saved reviews.",
              attachments: [],
            },
            provider,
            model,
            interactionMode: "default",
            runtimeMode: "approval-required",
            createdAt: new Date().toISOString(),
          }),
        );
      await send("first-after-compaction");
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      const start = harness.startSession.mock.calls[0]?.[1];
      expect(start).toMatchObject({ priorWorkSummary: summary, cwd: harness.workspaceRoot });
      expect(start).not.toHaveProperty("resumeCursor");
      const newCursor = harness.getBinding(threadId)?.resumeCursor;
      expect(newCursor).toBeDefined();
      const snapshot = await Effect.runPromise(harness.engine.getReadModel());
      const session = snapshot.threads.find((entry) => entry.id === threadId)?.session;
      expect(session?.modelContextWindowTokens).toBe(200_000);
      expect(session?.estimatedContextTokens).toBeGreaterThan(100);
      expect(session?.estimatedContextTokens).toBeLessThan(11_567);
      const contextReset = (model: typeof snapshot) =>
        model.threads
          .find((entry) => entry.id === threadId)
          ?.activities.find((activity) => activity.summary === "Session context reset");
      expect(contextReset(snapshot)).toBeUndefined();

      harness.removeLiveSession(threadId);
      await send("restart-after-compaction");
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      const resume = harness.startSession.mock.calls[1]?.[1];
      expect(resume).toMatchObject({ resumeCursor: newCursor, cwd: harness.workspaceRoot });
      // Claude rebuilds its system prompt on resume. Codex decides whether to
      // inject the same summary after opening the native conversation.
      expect(resume).toHaveProperty("priorWorkSummary", summary);
      harness.removeLiveSession(threadId);
      harness.upsertBinding({
        threadId,
        provider,
        providerInstanceId: instanceId,
        status: "stopped",
        resumeCursor: null,
        runtimePayload: { cwd: harness.workspaceRoot, sessionGeneration: 7 },
      });
      await send("later-cold-start");
      await waitFor(() => harness.sendTurn.mock.calls.length === 3);
      const afterColdStart = await Effect.runPromise(harness.engine.getReadModel());
      expect(contextReset(afterColdStart)).toMatchObject({
        payload: { detail: { reason: "missing-resume-cursor" } },
      });
      expect(harness.runOneOffPrompt).not.toHaveBeenCalled();
    },
  );

  it("records ensure-session traces and reactor event metrics", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3code-reactor-observability-"));
    const tracePath = path.join(stateDir, "logs", "observability", "traces.ndjson");
    const before = await Effect.runPromise(Metric.snapshot);
    const harness = await createHarness({ stateDir, tracePath });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-observability"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-observability"),
          role: "user",
          text: "hello observability",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.flushTrace();

    const after = await Effect.runPromise(Metric.snapshot);
    expect(
      counterValue(after, "t3_orchestration_events_processed_total", {
        eventType: "thread.turn-start-requested",
      }) -
        counterValue(before, "t3_orchestration_events_processed_total", {
          eventType: "thread.turn-start-requested",
        }),
    ).toBeGreaterThanOrEqual(1);

    const traceLines = fs
      .readFileSync(tracePath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { name: string; attributes?: Record<string, unknown> });

    expect(
      traceLines.some(
        (record) =>
          record.name === "provider.ensure-session" &&
          record.attributes?.["provider.session_decision"] === "start",
      ),
    ).toBe(true);
    expect(traceLines.some((record) => record.name === "provider.start-session")).toBe(true);
  });

  it("forwards codex model options through session start and turn send", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-fast"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-fast"),
          role: "user",
          text: "hello fast mode",
          attachments: [],
        },
        provider: "codex",
        model: "gpt-5.3-codex",
        modelOptions: {
          codex: {
            reasoningEffort: "high",
            fastMode: true,
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      model: "gpt-5.3-codex",
      modelOptions: {
        codex: {
          reasoningEffort: "high",
          fastMode: true,
        },
      },
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.makeUnsafe("thread-1"),
      model: "gpt-5.3-codex",
      modelOptions: {
        codex: {
          reasoningEffort: "high",
          fastMode: true,
        },
      },
    });
  });

  it("forwards claude model options through session start and turn send", async () => {
    const harness = await createHarness({ threadModel: "claude-opus-4-6" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-options"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-options"),
          role: "user",
          text: "hello claude options",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        modelOptions: {
          claudeAgent: {
            effort: "max",
            fastMode: true,
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: "claudeAgent",
      model: "claude-opus-4-6",
      modelOptions: {
        claudeAgent: {
          effort: "max",
          fastMode: true,
        },
      },
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.makeUnsafe("thread-1"),
      model: "claude-opus-4-6",
      modelOptions: {
        claudeAgent: {
          effort: "max",
          fastMode: true,
        },
      },
    });
  });

  it("forwards plan interaction mode to the provider turn request", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.makeUnsafe("cmd-interaction-mode-set-plan"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        interactionMode: "plan",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-plan"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-plan"),
          role: "user",
          text: "plan this change",
          attachments: [],
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.makeUnsafe("thread-1"),
      interactionMode: "plan",
    });
  });

  it("reuses the same provider session when runtime mode is unchanged", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-unchanged-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-unchanged-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.stopSession.mock.calls.length).toBe(0);
  });

  it.each([
    ["pr", "off"],
    ["off", "pr"],
  ] as const)(
    "restarts a live session with its conversation when the delivery policy goes %s → %s",
    async (from, to) => {
      const harness = await createHarness();
      await harness.updateSettings({ shipPolicy: { mode: from } });
      const now = new Date().toISOString();
      const turn = (n: number) =>
        Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe(`cmd-ship-policy-${from}-${n}`),
            threadId: ThreadId.makeUnsafe("thread-1"),
            message: {
              messageId: asMessageId(`user-ship-policy-${from}-${n}`),
              role: "user",
              text: `turn ${n}`,
              attachments: [],
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt: now,
          }),
        );

      await turn(1);
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({ shipPolicyMode: from });

      await harness.updateSettings({ shipPolicy: { mode: to } });
      await turn(2);
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      expect(harness.startSession.mock.calls.length).toBe(2);
      const restarted = harness.startSession.mock.calls[1]?.[1] as Record<string, unknown>;
      expect(restarted.shipPolicyMode).toBe(to);
      expect(restarted.resumeCursor).toBeDefined();
    },
  );

  it("preserves stable error identity when re-ensuring the same provider failure", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.makeUnsafe("thread-1");
    const startedAt = "2026-08-18T10:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-error-identity-turn-1"),
        threadId,
        message: {
          messageId: asMessageId("user-error-identity-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: startedAt,
      }),
    );
    await waitFor(() => harness.runtimeSessions.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    const stableErrorId = "provider-error-stable";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-error-identity-session"),
        threadId,
        session: {
          threadId,
          status: "error",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: "provider disconnected",
          lastErrorId: stableErrorId,
          lastErrorOccurredAt: startedAt,
          updatedAt: startedAt,
        },
        createdAt: startedAt,
      }),
    );
    harness.runtimeSessions[0] = {
      ...harness.runtimeSessions[0]!,
      lastError: "provider disconnected",
      updatedAt: "2026-08-18T10:05:00.000Z",
    };

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-error-identity-turn-2"),
        threadId,
        message: {
          messageId: asMessageId("user-error-identity-2"),
          role: "user",
          text: "retry",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-08-18T10:06:00.000Z",
      }),
    );
    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      return (
        readModel.threads.find((thread) => thread.id === threadId)?.session?.updatedAt ===
        "2026-08-18T10:05:00.000Z"
      );
    });

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    expect(readModel.threads.find((thread) => thread.id === threadId)?.session?.lastErrorId).toBe(
      stableErrorId,
    );
  });

  it("preserves provider-reported token usage when reusing a provider session for a new turn", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-provider-usage-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-usage-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-provider-usage"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          estimatedContextTokens: 157_823,
          modelContextWindowTokens: 258_400,
          tokenUsageSource: "provider",
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return (
        thread?.session?.tokenUsageSource === "provider" &&
        thread.session.estimatedContextTokens === 157_823
      );
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-provider-usage-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-usage-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread?.estimatedContextTokens).toBe(157_823);
    expect(thread?.modelContextWindowTokens).toBe(258_400);
    expect(thread?.session?.estimatedContextTokens).toBe(157_823);
    expect(thread?.session?.modelContextWindowTokens).toBe(258_400);
    expect(thread?.session?.tokenUsageSource).toBe("provider");
    expect(harness.startSession.mock.calls.length).toBe(1);
  });

  /**
   * A projected running turn `turn-1` on a live session whose adapter record
   * lags: it reports `running` without the turn id, with an older `updatedAt`.
   */
  async function runningTurnFixture(input: { readonly adapterKeepsCwd: boolean }) {
    const harness = await createHarness();
    const threadId = ThreadId.makeUnsafe("thread-1");
    // A restart binds the resolved instance, so the live session uses it too.
    const codexInstance = ProviderInstanceId.makeUnsafe("codex");
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-rebind-running"),
        threadId,
        message: {
          messageId: asMessageId("user-message-rebind-running"),
          role: "user",
          text: "run",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.drain();

    // Without a cwd the adapter record cannot trigger a cwd restart, so a
    // worktree change re-binds the live session instead.
    harness.replaceLiveSession(threadId, ({ cwd, activeTurnId: _turn, ...session }) => ({
      ...session,
      ...(input.adapterKeepsCwd && cwd !== undefined ? { cwd } : {}),
      providerInstanceId: codexInstance,
      status: "running",
      updatedAt: "2020-01-01T00:00:00.000Z",
    }));
    const readThread = async () =>
      (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (entry) => entry.id === threadId,
      );
    const bound = (await readThread())?.session;
    if (!bound) throw new Error("Missing bound session");
    const projectedAt = new Date().toISOString();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-rebind-running"),
        threadId,
        session: {
          ...bound,
          providerInstanceId: codexInstance,
          status: "running",
          activeTurnId: asTurnId("turn-1"),
          updatedAt: projectedAt,
        },
        createdAt: projectedAt,
      }),
    );
    await waitFor(async () => (await readThread())?.session?.activeTurnId === "turn-1");

    const rebindCount = async () =>
      (await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)))).filter(
        (event) =>
          event.type === "thread.session-set" &&
          event.commandId?.startsWith("server:provider-session-set") === true,
      ).length;
    const changeWorktree = async () => {
      const rebindsBefore = await rebindCount();
      const nextCwd = path.join(harness.workspaceRoot, "worktree-rebind-running");
      fs.mkdirSync(nextCwd);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe("cmd-worktree-rebind-running"),
          threadId,
          worktreePath: nextCwd,
        }),
      );
      await waitFor(async () => (await rebindCount()) > rebindsBefore);
      await harness.drain();
      return (await readThread()) ?? null;
    };
    return { harness, projectedAt, changeWorktree };
  }

  it("keeps the running turn when a worktree change re-binds the live session", async () => {
    const { harness, projectedAt, changeWorktree } = await runningTurnFixture({
      adapterKeepsCwd: false,
    });

    const thread = await changeWorktree();

    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(thread?.session?.status).toBe("running");
    expect(thread?.session?.activeTurnId).toBe("turn-1");
    expect(thread?.session?.updatedAt).toBe(projectedAt);
    expect(thread?.latestTurn).toMatchObject({ turnId: "turn-1", state: "running" });
  });

  it("starts a restarted session without the previous turn even when it reports running", async () => {
    const { harness, changeWorktree } = await runningTurnFixture({ adapterKeepsCwd: true });
    const start = harness.startSession.getMockImplementation();
    if (!start) throw new Error("Missing startSession implementation");
    harness.startSession.mockImplementationOnce((threadId, input) =>
      start(threadId, input).pipe(
        Effect.map((session) => ({ ...session, status: "running" as const })),
      ),
    );

    const thread = await changeWorktree();

    expect(harness.startSession.mock.calls.length).toBe(2);
    expect(thread?.session?.status).toBe("running");
    expect(thread?.session?.activeTurnId).toBeNull();
  });

  it("starts a fresh session when only projected session state exists", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-stale"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-stale"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-stale"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.makeUnsafe("thread-1"),
      model: "gpt-5-codex",
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.makeUnsafe("thread-1"),
    });
  });

  it("resumes a stopped session when persisted resume state still exists", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();

    harness.upsertBinding({
      threadId: ThreadId.makeUnsafe("thread-1"),
      provider: "claudeAgent",
      runtimeMode: "approval-required",
      resumeCursor: {
        resume: "resume-cursor-stopped",
        threadId: "thread-1",
      },
      runtimePayload: { cwd: harness.workspaceRoot },
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-stopped"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "stopped",
          providerName: "claudeAgent",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-resume-stopped"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-resume-stopped"),
          role: "user",
          text: "continue from the saved plan",
          attachments: [],
        },
        provider: "claudeAgent",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: "claudeAgent",
      resumeCursor: {
        resume: "resume-cursor-stopped",
        threadId: "thread-1",
      },
    });
  });

  it("restarts claude sessions when the selected claude model changes", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-model-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-model-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-model-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-model-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: "claudeAgent",
      model: "claude-opus-4-6",
    });
    expect(
      (harness.startSession.mock.calls[1]?.[1] as { resumeCursor?: unknown } | undefined)
        ?.resumeCursor,
    ).toEqual({ opaque: "cursor-1" });
  });

  it("preserves Claude context when a manual turn leaves the workflow profile", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-profile-unattended"),
        threadId,
        message: {
          messageId: asMessageId("message-profile-unattended"),
          role: "user",
          text: "author the plan",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: "plan",
        runtimeMode: "approval-required",
        workflowExecutionProfile: "unattended-readonly",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-profile-manual-follow-up"),
        threadId,
        message: {
          messageId: asMessageId("message-profile-manual-follow-up"),
          role: "user",
          text: "send the last message again",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: "claudeAgent",
      resumeCursor: { opaque: "cursor-1" },
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("workflowExecutionProfile");
  });

  it("preserves Claude context when recovering with a different workflow profile", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-profile-before-recovery"),
        threadId,
        message: {
          messageId: asMessageId("message-profile-before-recovery"),
          role: "user",
          text: "author the plan",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: "plan",
        runtimeMode: "approval-required",
        workflowExecutionProfile: "attended-readonly",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    harness.removeLiveSession(threadId);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-profile-after-recovery"),
        threadId,
        message: {
          messageId: asMessageId("message-profile-after-recovery"),
          role: "user",
          text: "revise the plan",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: "plan",
        runtimeMode: "approval-required",
        workflowExecutionProfile: "unattended-readonly",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: "claudeAgent",
      workflowExecutionProfile: "unattended-readonly",
      resumeCursor: { opaque: "cursor-1" },
    });
  });

  it("restarts claude sessions when claude model options change", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-options-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-options-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        modelOptions: {
          claudeAgent: {
            effort: "medium",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-options-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-options-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        modelOptions: {
          claudeAgent: {
            effort: "max",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: "claudeAgent",
      model: "claude-sonnet-4-6",
      modelOptions: {
        claudeAgent: {
          effort: "max",
        },
      },
    });
    expect(
      (harness.startSession.mock.calls[1]?.[1] as { resumeCursor?: unknown } | undefined)
        ?.resumeCursor,
    ).toEqual({ opaque: "cursor-1" });
  });

  it("does not restart claude sessions when model options are semantically unchanged", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-options-stable-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-options-stable-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        modelOptions: {
          claudeAgent: {
            effort: "max",
            fastMode: true,
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-options-stable-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-options-stable-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        modelOptions: {
          claudeAgent: {
            fastMode: true,
            effort: "max",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession).toHaveBeenCalledTimes(1);
  });

  it("restarts claude sessions when claude provider options change", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-provider-options-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-provider-options-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: {
          claudeAgent: {
            subagentsEnabled: true,
            subagentModel: "inherit",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-provider-options-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-provider-options-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: {
          claudeAgent: {
            subagentsEnabled: false,
            subagentModel: "claude-haiku-4-5",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: "claudeAgent",
      model: "claude-sonnet-4-6",
      providerOptions: {
        claudeAgent: {
          subagentsEnabled: false,
          subagentModel: "claude-haiku-4-5",
        },
      },
    });
    expect(
      (harness.startSession.mock.calls[1]?.[1] as { resumeCursor?: unknown } | undefined)
        ?.resumeCursor,
    ).toEqual({ opaque: "cursor-1" });
  });

  it("does not restart when a workflow-shaped Claude turn is followed by UI defaults", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-workflow-shaped-claude-turn"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-workflow-shaped"),
          role: "user",
          text: "remember marmalade",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-ui-defaults-claude-turn"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-ui-defaults"),
          role: "user",
          text: "what word?",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: {
          claudeAgent: {
            subagentsEnabled: true,
            subagentModel: "inherit",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.runtimeSessions).toHaveLength(1);
  });

  it("persists an explicit provider-options clear across cold recovery", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-provider-options-before-clear"),
        threadId,
        message: {
          messageId: asMessageId("message-provider-options-before-clear"),
          role: "user",
          text: "configured turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: { claudeAgent: { permissionMode: "plan" } },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-provider-options-clear"),
        threadId,
        message: {
          messageId: asMessageId("message-provider-options-clear"),
          role: "user",
          text: "clear settings",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: {},
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({ providerOptions: {} });
    const bindingAfterClear = harness.getBinding(threadId);
    if (bindingAfterClear === undefined) {
      throw new Error("Expected a persisted binding after clearing provider options");
    }
    expect(
      (bindingAfterClear.runtimePayload as { startConfig?: Record<string, unknown> }).startConfig
        ?.providerOptions,
    ).toBeNull();

    harness.removeLiveSession(threadId);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-provider-options-after-clear-recovery"),
        threadId,
        message: {
          messageId: asMessageId("message-provider-options-after-clear-recovery"),
          role: "user",
          text: "recover cleared settings",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 3);
    expect(harness.startSession.mock.calls[2]?.[1]).not.toHaveProperty("providerOptions");
  });

  it("reuses a live session against only the persisted option baseline", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("thread-1");
    const providerInstanceId = ProviderInstanceId.makeUnsafe("claudeAgent");
    harness.runtimeSessions.push({
      threadId,
      provider: "claudeAgent",
      providerInstanceId,
      status: "ready",
      runtimeMode: "approval-required",
      cwd: harness.workspaceRoot,
      model: "claude-sonnet-4-6",
      resumeCursor: { opaque: "persisted-baseline-cursor" },
      createdAt: now,
      updatedAt: now,
    });
    harness.upsertBinding({
      threadId,
      projectId: asProjectId("project-1"),
      provider: "claudeAgent",
      providerInstanceId,
      runtimeMode: "approval-required",
      status: "running",
      mcpEffectiveConfigVersion: "mcp-version-test",
      resumeCursor: { opaque: "persisted-baseline-cursor" },
      runtimePayload: {
        cwd: harness.workspaceRoot,
        startConfig: {
          providerOptions: { claudeAgent: { permissionMode: "plan" } },
          model: "claude-sonnet-4-6",
        },
      },
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-seed-persisted-baseline-session"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "claudeAgent",
          providerInstanceId,
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-persisted-baseline"),
        threadId,
        message: {
          messageId: asMessageId("message-turn-persisted-baseline"),
          role: "user",
          text: "reuse persisted settings",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: { claudeAgent: { permissionMode: "plan" } },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession).not.toHaveBeenCalled();
  });

  it.each(["active", "stopped"] as const)(
    "preserves OpenCode fork history across a cwd change from an %s session",
    async (state) => {
      const harness = await createHarness({
        threadModel: "anthropic/sonnet",
        openCodeFork: true,
      });
      const threadId = ThreadId.makeUnsafe("thread-1");
      const now = new Date().toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("opencode-initial"),
          threadId,
          message: {
            messageId: asMessageId("opencode-first"),
            role: "user",
            text: "remember",
            attachments: [],
          },
          provider: "opencode",
          model: "anthropic/sonnet",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.waitForDeliveries();
      await appendAssistantContext(harness.engine, {
        threadId,
        turnId: asTurnId("turn-1"),
        createdAt: now,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.compacted.record",
          commandId: CommandId.makeUnsafe("opencode-native-compaction"),
          threadId,
          compaction: {
            kind: "native",
            summary: "Native context",
            trigger: "manual",
            estimatedTokens: 100,
            modelContextWindowTokens: 200000,
            createdAt: now,
            direction: null,
            pivotMessageId: null,
            fromTurnCount: null,
            toTurnCount: null,
          },
          createdAt: now,
        }),
      );
      await harness.drain();
      if (state === "stopped") harness.removeLiveSession(threadId);
      const nextCwd = path.join(harness.workspaceRoot, "opencode-worktree");
      fs.mkdirSync(nextCwd);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe("opencode-cwd-change"),
          threadId,
          worktreePath: nextCwd,
        }),
      );
      await waitFor(() => harness.startSession.mock.calls.length >= 2);
      await harness.drain();
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        cwd: nextCwd,
        resumeCursor: { schemaVersion: 1, sessionId: "ses_original" },
      });
      expect(harness.startSession).toHaveBeenCalledTimes(2);
      expect(harness.runOneOffPrompt).not.toHaveBeenCalled();
      expect(harness.getBinding(threadId)?.resumeCursor).toMatchObject({
        sessionId: "ses_fork",
        forkedFromSessionId: "ses_original",
      });
      const snapshot = await Effect.runPromise(harness.engine.getReadModel());
      expect(
        snapshot.threads
          .find((thread) => thread.id === threadId)
          ?.activities.some((activity) => activity.summary === "Session context reset"),
      ).toBe(false);
    },
  );

  it("drops a cold-recovery cursor when the thread cwd changed and surfaces the reset", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-cold-cwd-initial-turn"),
        threadId,
        message: {
          messageId: asMessageId("message-cold-cwd-initial-turn"),
          role: "user",
          text: "remember cwd context",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await appendAssistantContext(harness.engine, {
      threadId,
      turnId: asTurnId("turn-1"),
      createdAt: now,
    });
    harness.removeLiveSession(threadId);
    const nextCwd = path.join(harness.workspaceRoot, "worktree-cold-recovery");
    fs.mkdirSync(nextCwd);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-cold-cwd-change"),
        threadId,
        worktreePath: nextCwd,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 2);

    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.summary === "Session context reset" &&
            (activity.payload as { actionable?: boolean }).actionable === true &&
            (activity.payload as { detail?: { reason?: string } }).detail?.reason === "cwd-changed",
        ) === true
      );
    });
    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    expect(
      readModel.threads
        .find((entry) => entry.id === threadId)
        ?.activities.some(
          (activity) =>
            activity.summary === "Session context reset" &&
            (activity.payload as { actionable?: boolean }).actionable === true &&
            (activity.payload as { detail?: { reason?: string } }).detail?.reason === "cwd-changed",
        ),
    ).toBe(true);
  });

  it("handles same-provider instance changes without cross-provider meta restarts", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-instance-initial-turn"),
        threadId,
        message: {
          messageId: asMessageId("message-instance-initial-turn"),
          role: "user",
          text: "instance context",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-same-provider-instance-change"),
        threadId,
        model: "claude-opus-4-6",
        modelSelection: {
          instanceId: ProviderInstanceId.makeUnsafe("claude-alt"),
          model: "claude-opus-4-6",
        },
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: "claudeAgent",
      providerInstanceId: "claude-alt",
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-cross-provider-picker-change"),
        threadId,
        model: "gpt-5.3-codex",
        modelSelection: {
          instanceId: ProviderInstanceId.makeUnsafe("codex"),
          model: "gpt-5.3-codex",
        },
      }),
    );
    await harness.drain();
    expect(harness.startSession).toHaveBeenCalledTimes(2);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-cross-provider-turn"),
        threadId,
        message: {
          messageId: asMessageId("message-cross-provider-turn"),
          role: "user",
          text: "switch provider",
          attachments: [],
        },
        provider: "codex",
        model: "gpt-5.3-codex",
        modelSelection: {
          instanceId: ProviderInstanceId.makeUnsafe("codex"),
          model: "gpt-5.3-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 3);
    expect(harness.startSession.mock.calls[2]?.[1]).toMatchObject({
      provider: "codex",
      providerInstanceId: "codex",
    });
    expect(harness.startSession.mock.calls[2]?.[1]).not.toHaveProperty("resumeCursor");
  });

  it("uses the live pre-stop cursor when applying MCP config to Claude", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-mcp-cursor-initial-turn"),
        threadId,
        message: {
          messageId: asMessageId("message-mcp-cursor-initial-turn"),
          role: "user",
          text: "mcp context",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);
    const live = harness.runtimeSessions[0];
    expect(live).toBeDefined();
    harness.runtimeSessions[0] = { ...live!, resumeCursor: { opaque: "live-newer-cursor" } };
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.waitForDeliveries();
    const binding = harness.getBinding(threadId);
    expect(binding).toBeDefined();
    harness.upsertBinding({
      ...binding!,
      resumeCursor: { opaque: "persisted-older-cursor" },
      mcpEffectiveConfigVersion: "mcp-version-old",
    });

    const result = await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({
        scope: "project",
        projectId: asProjectId("project-1"),
      }),
    );

    expect(result.claudeRestarted).toBe(1);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "live-newer-cursor" },
    });
  });

  it("continues Claude turns with legacy aliases and keeps an existing session through a config read failure", async () => {
    const harness = await createHarness({
      threadModel: "claude-sonnet-4-6",
      mcpServers: {
        GitHub: { type: "stdio", command: "node" },
        github: { type: "stdio", command: "node" },
      },
    });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const send = (index: number) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe(`legacy-${index}`),
          threadId,
          message: {
            messageId: asMessageId(`legacy-message-${index}`),
            role: "user",
            text: "hello",
            attachments: [],
          },
          provider: "claudeAgent",
          model: "claude-sonnet-4-6",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: new Date().toISOString(),
        }),
      );
    await send(1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.waitForDeliveries();
    // Verify unchanged live config is not checked again at every send.
    harness.readEffectiveStoredConfig.mockImplementationOnce(
      () =>
        Effect.fail(
          new ProjectMcpConfigServiceError({ code: "storage", message: "Temporary read failure" }),
        ) as never,
    );
    await send(2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("isolates project reload errors during common Apply and still reloads healthy Claude sessions", async () => {
    const harness = await createHarness();
    for (const provider of ["codex", "claudeAgent"] as const) {
      const threadId = ThreadId.makeUnsafe(`isolated-${provider}`);
      const projectId = asProjectId(provider === "codex" ? "invalid-project" : "healthy-project");
      await Effect.runPromise(harness.startSession(threadId, { threadId, projectId, provider }));
      harness.upsertBinding({ ...harness.getBinding(threadId)!, mcpEffectiveConfigVersion: "old" });
    }
    harness.reloadMcpConfigForProject.mockImplementation((input) =>
      input.provider === "codex"
        ? (Effect.fail(
            new ProjectMcpConfigServiceError({
              code: "validation",
              message: "Invalid legacy MCP config",
            }),
          ) as never)
        : Effect.succeed({
            sessions: input.threadIds!.map((threadId) => ({
              threadId,
              instanceId: ProviderInstanceId.make(input.provider),
              generation: 0,
              requestedVersion: "mcp-version-test",
              attemptedVersion: "mcp-version-test",
              disposition: "applied" as const,
              result: { converged: true, restartRequired: false, servers: [], errors: [] },
            })),
          }),
    );
    const result = await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({ scope: "common" }),
    );
    expect(result.claudeReconciled).toBe(1);
    expect(result.codexReloaded).toBe(0);
    expect(result.failures).toEqual([
      expect.objectContaining({
        threadId: "isolated-codex",
        errors: [{ message: "Invalid legacy MCP config" }],
      }),
    ]);
  });

  it("reports conflicted Codex targets and continues applying to valid Claude targets", async () => {
    const harness = await createHarness({
      mcpServers: {
        first: { type: "http", url: "http://localhost/first", oauthCallbackPort: 3001 },
        second: { type: "http", url: "http://localhost/second", oauthCallbackPort: 3002 },
      },
    });
    const projectId = asProjectId("project-1");
    for (const provider of ["codex", "claudeAgent"] as const) {
      const threadId = ThreadId.makeUnsafe(`apply-${provider}`);
      await Effect.runPromise(harness.startSession(threadId, { threadId, projectId, provider }));
      harness.upsertBinding({ ...harness.getBinding(threadId)!, mcpEffectiveConfigVersion: "old" });
    }
    harness.mcpReload.result = { converged: true, restartRequired: false, servers: [], errors: [] };
    const result = await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({ scope: "common" }),
    );
    expect(result.codexReloaded).toBe(0);
    expect(result.claudeReconciled).toBe(1);
    expect(result.failures).toEqual([
      expect.objectContaining({
        provider: "codex",
        threadId: "apply-codex",
        errors: [
          expect.objectContaining({ message: expect.stringContaining("conflicting ports") }),
        ],
      }),
    ]);
    expect(harness.reloadMcpConfigForProject).toHaveBeenCalledTimes(1);
    expect(harness.reloadMcpConfigForProject.mock.calls[0]?.[0].provider).toBe("claudeAgent");
  });

  it("applies to both providers across accounts by default, narrowing only for explicit targets", async () => {
    const harness = await createHarness({
      settings: {
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent-work")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Work",
            config: {},
          },
        },
      },
    });
    harness.mcpReload.result = { converged: true, restartRequired: false, servers: [], errors: [] };
    const projectId = asProjectId("project-1");
    for (const provider of ["codex", "claudeAgent"] as const) {
      for (const suffix of ["personal", "work"]) {
        const threadId = ThreadId.makeUnsafe(`${provider}-${suffix}`);
        await Effect.runPromise(
          harness.startSession(threadId, {
            threadId,
            projectId,
            provider,
            providerInstanceId: ProviderInstanceId.make(`${provider}-${suffix}`),
          }),
        );
        harness.upsertBinding({
          ...harness.getBinding(threadId)!,
          mcpEffectiveConfigVersion: "old",
        });
      }
    }
    const all = await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({ scope: "common" }),
    );
    expect(all).toMatchObject({ codexReloaded: 2, claudeReconciled: 2 });
    expect(all.sessions).toHaveLength(4);
    // A common-scope result names each conversation's project, so settings can retry it.
    expect(all.sessions?.every((session) => session.projectId === projectId)).toBe(true);
    harness.reloadMcpConfigForProject.mockClear();
    const work = await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({
        scope: "project",
        projectId,
        instanceId: ProviderInstanceId.make("claudeAgent-work"),
      }),
    );
    expect(work).toMatchObject({ codexReloaded: 0, claudeReconciled: 1 });
    expect(harness.reloadMcpConfigForProject).toHaveBeenCalledTimes(1);
    expect(harness.reloadMcpConfigForProject.mock.calls[0]?.[0]).toMatchObject({
      instanceId: "claudeAgent-work",
      threadIds: ["claudeAgent-work"],
    });
  });

  it("rejects unknown, disabled, and unsupported explicit instances before applying", async () => {
    const harness = await createHarness({
      settings: {
        providerInstances: {
          [ProviderInstanceId.make("disabled")]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Disabled",
            enabled: false,
            config: {},
          },
          [ProviderInstanceId.make("disabled-config")]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Disabled config",
            config: { enabled: false },
          },
          [ProviderInstanceId.make("cursor")]: {
            driver: ProviderDriverKind.make("cursor"),
            displayName: "Cursor",
            config: {},
          },
          [ProviderInstanceId.make("valid")]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Valid",
            config: {},
          },
        },
      },
    });
    for (const id of ["unknown", "disabled", "disabled-config", "cursor"]) {
      const result = await Effect.runPromise(
        harness.reactor
          .applyMcpConfigToLiveSessions({
            scope: "common",
            instanceId: ProviderInstanceId.make(id),
          })
          .pipe(Effect.result),
      );
      expect(result._tag).toBe("Failure");
      expect(harness.reloadMcpConfigForProject).not.toHaveBeenCalled();
    }
    const result = await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({
        scope: "common",
        instanceId: ProviderInstanceId.make("valid"),
      }),
    );
    expect(result.sessions).toEqual([]);
    const threadId = ThreadId.makeUnsafe("wrong-driver");
    await Effect.runPromise(
      harness.startSession(threadId, {
        threadId,
        projectId: asProjectId("project-1"),
        provider: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("valid"),
      }),
    );
    for (const threadIds of [undefined, [threadId]]) {
      const mismatch = await Effect.runPromise(
        harness.reactor
          .applyMcpConfigToLiveSessions({
            scope: "common",
            instanceId: ProviderInstanceId.make("valid"),
            ...(threadIds ? { threadIds } : {}),
          })
          .pipe(Effect.result),
      );
      expect(mismatch._tag).toBe("Failure");
      expect(harness.reloadMcpConfigForProject).not.toHaveBeenCalled();
    }
  });

  it("validates every requested conversation before mutation and supports forced targeted retries", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.makeUnsafe("thread-1"),
      projectId = asProjectId("project-1");
    await Effect.runPromise(
      harness.startSession(threadId, { threadId, projectId, provider: "codex" }),
    );
    harness.mcpReload.result = { converged: true, restartRequired: false, servers: [], errors: [] };
    for (const request of [
      { threadIds: [threadId, ThreadId.makeUnsafe("missing")] },
      { threadIds: [threadId], instanceId: ProviderInstanceId.make("wrong-account") },
      { retryUnchanged: true },
      { retryUnchanged: false },
    ]) {
      const result = await Effect.runPromise(
        harness.reactor
          .applyMcpConfigToLiveSessions({ scope: "project", projectId, ...request })
          .pipe(Effect.result),
      );
      expect(result._tag).toBe("Failure");
      expect(harness.reloadMcpConfigForProject).not.toHaveBeenCalled();
    }
    const unchanged = await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({
        scope: "project",
        projectId,
        threadIds: [threadId],
      }),
    );
    expect(unchanged.codexReloaded).toBe(0);
    const retry = await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({
        scope: "project",
        projectId,
        threadIds: [threadId],
        retryUnchanged: true,
      }),
    );
    expect(retry.codexReloaded).toBe(1);
  });

  it("reports the attempted version separately when another save lands during Apply", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.makeUnsafe("thread-1"),
      projectId = asProjectId("project-1");
    await Effect.runPromise(
      harness.startSession(threadId, { threadId, projectId, provider: "codex" }),
    );
    harness.upsertBinding({ ...harness.getBinding(threadId)!, mcpEffectiveConfigVersion: "older" });
    harness.reloadMcpConfigForProject.mockImplementation((input) =>
      Effect.sync(() => {
        harness.readEffectiveStoredConfig.mockImplementation(() =>
          Effect.succeed({
            projectId,
            commonVersion: "common-v1",
            projectVersion: "project-v2",
            effectiveVersion: "saved-during-apply",
            servers: {},
          }),
        );
        return {
          sessions: [
            {
              threadId,
              instanceId: ProviderInstanceId.make("codex"),
              generation: 0,
              requestedVersion: input.requestedVersion!,
              attemptedVersion: input.requestedVersion!,
              disposition: "applied" as const,
              result: { converged: true, restartRequired: false, servers: [], errors: [] },
            },
          ],
        };
      }),
    );
    const result = await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({ scope: "project", projectId }),
    );
    expect(result.configVersion).toBe("saved-during-apply");
    expect(result.sessions?.[0]).toMatchObject({
      requestedVersion: "mcp-version-test",
      attemptedVersion: "mcp-version-test",
    });
  });

  describe("Claude MCP apply", () => {
    const startClaudeTurn = async (harness: Awaited<ReturnType<typeof createHarness>>) => {
      const threadId = ThreadId.makeUnsafe("thread-1");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("cmd-mcp-apply-initial-turn"),
          threadId,
          message: {
            messageId: asMessageId("message-mcp-apply-initial-turn"),
            role: "user",
            text: "mcp apply",
            attachments: [],
          },
          provider: "claudeAgent",
          model: "claude-sonnet-4-6",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: new Date().toISOString(),
        }),
      );
      await waitFor(() => harness.startSession.mock.calls.length === 1);
      harness.upsertBinding({
        ...harness.getBinding(threadId)!,
        mcpEffectiveConfigVersion: "mcp-version-old",
      });
      return threadId;
    };

    it("reconciles in place without restarting when the session converges", async () => {
      const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
      const threadId = await startClaudeTurn(harness);
      harness.mcpReload.result = {
        converged: true,
        restartRequired: false,
        servers: [],
        errors: [],
      };

      const result = await Effect.runPromise(
        harness.reactor.applyMcpConfigToLiveSessions({
          scope: "project",
          projectId: asProjectId("project-1"),
        }),
      );

      expect(harness.reloadMcpConfigForProject).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "claudeAgent", threadIds: [threadId] }),
      );
      expect(result).toMatchObject({ claudeReconciled: 1, claudeRestarted: 0, deferred: 0 });
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.startSession).toHaveBeenCalledTimes(1);
    });

    it("retries a session on the current version whose last reload did not converge", async () => {
      const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
      const threadId = await startClaudeTurn(harness);
      const binding = harness.getBinding(threadId)!;
      // Up to date, with nothing pending: skipped.
      harness.upsertBinding({ ...binding, mcpEffectiveConfigVersion: "mcp-version-test" });
      harness.mcpReload.result = {
        converged: true,
        restartRequired: false,
        servers: [],
        errors: [],
      };
      const upToDate = await Effect.runPromise(
        harness.reactor.applyMcpConfigToLiveSessions({
          scope: "project",
          projectId: asProjectId("project-1"),
        }),
      );
      expect(upToDate).toMatchObject({ claudeReconciled: 0 });
      expect(harness.reloadMcpConfigForProject).not.toHaveBeenCalled();

      // The last reload of this version left a server failing: Apply retries it.
      harness.upsertBinding({
        ...harness.getBinding(threadId)!,
        runtimePayload: {
          ...(harness.getBinding(threadId)!.runtimePayload as Record<string, unknown>),
          mcpUnconvergedConfigVersion: "mcp-version-test",
        },
      });
      const retried = await Effect.runPromise(
        harness.reactor.applyMcpConfigToLiveSessions({
          scope: "project",
          projectId: asProjectId("project-1"),
        }),
      );
      expect(harness.reloadMcpConfigForProject).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "claudeAgent", threadIds: [threadId] }),
      );
      expect(retried).toMatchObject({ claudeReconciled: 1, claudeRestarted: 0 });
    });

    it("does not stop a session whose turn started while the reload was in flight", async () => {
      const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
      const threadId = await startClaudeTurn(harness);
      const restartRequired = harness.mcpReload.result;
      harness.reloadMcpConfigForProject.mockImplementation((input) =>
        Effect.sync(() => {
          // The user starts a turn while reconciliation is still retrying.
          const live = harness.runtimeSessions[0]!;
          harness.runtimeSessions[0] = {
            ...live,
            status: "running",
            activeTurnId: asTurnId("turn-started-mid-reload"),
          };
          return {
            sessions:
              input.provider === "claudeAgent"
                ? [
                    {
                      threadId,
                      result: restartRequired,
                      instanceId: ProviderInstanceId.make(input.provider),
                      generation: 0,
                      requestedVersion: "mcp-version-test",
                      attemptedVersion: "mcp-version-test",
                      disposition: "restart-required" as const,
                    },
                  ]
                : [],
          };
        }),
      );

      const result = await Effect.runPromise(
        harness.reactor.applyMcpConfigToLiveSessions({
          scope: "project",
          projectId: asProjectId("project-1"),
        }),
      );

      expect(result).toMatchObject({ claudeRestarted: 0, deferred: 1 });
      expect(harness.stopSession).not.toHaveBeenCalled();
    });

    it("delivers a turn while MCP reconciliation is waiting", async () => {
      const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
      const threadId = await startClaudeTurn(harness);
      await harness.waitForDeliveries();
      let release!: () => void;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      harness.reloadMcpConfigForProject.mockImplementation((input) =>
        Effect.promise(async () => {
          entered();
          await waiting;
          return {
            sessions: [
              {
                threadId,
                instanceId: ProviderInstanceId.make("claudeAgent"),
                generation: 0,
                requestedVersion: input.requestedVersion!,
                attemptedVersion: input.requestedVersion!,
                disposition: "applied" as const,
                result: { converged: true, restartRequired: false, servers: [], errors: [] },
              },
            ],
          };
        }),
      );
      const applying = Effect.runPromise(
        harness.reactor.applyMcpConfigToLiveSessions({
          scope: "project",
          projectId: asProjectId("project-1"),
        }),
      );
      await ready;
      try {
        harness.upsertBinding({
          ...harness.getBinding(threadId)!,
          mcpEffectiveConfigVersion: "mcp-version-test",
        });
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe("during-mcp-retry"),
            threadId,
            message: {
              messageId: asMessageId("during-mcp-retry-message"),
              role: "user",
              text: "continue",
              attachments: [],
            },
            provider: "claudeAgent",
            model: "claude-sonnet-4-6",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt: new Date().toISOString(),
          }),
        );
        await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      } finally {
        release();
        await applying;
      }
    });

    it("reports superseded when Claude replacement loses the generation race", async () => {
      const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
      const threadId = await startClaudeTurn(harness);
      await harness.waitForDeliveries();
      const replace = vi.spyOn(harness.actualProvider, "replaceSession").mockImplementation(() =>
        Effect.sync(() => {
          const binding = harness.getBinding(threadId)!;
          harness.upsertBinding({
            ...binding,
            runtimePayload: {
              ...(binding.runtimePayload as Record<string, unknown>),
              sessionGeneration: 1,
            },
            mcpEffectiveConfigVersion: "replacement-version",
          });
          return null;
        }),
      );
      const result = await Effect.runPromise(
        harness.reactor.applyMcpConfigToLiveSessions({
          scope: "project",
          projectId: asProjectId("project-1"),
        }),
      );
      expect(replace).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ claudeRestarted: 0, deferred: 0 });
      expect(result.sessions?.[0]?.disposition).toBe("superseded");
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.getBinding(threadId)?.mcpEffectiveConfigVersion).toBe("replacement-version");
    });

    it("never interrupts a busy session that needs a restart; it waits for the next turn", async () => {
      const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
      const threadId = await startClaudeTurn(harness);
      const live = harness.runtimeSessions[0]!;
      harness.runtimeSessions[0] = {
        ...live,
        status: "running",
        activeTurnId: asTurnId("turn-busy"),
      };

      const result = await Effect.runPromise(
        harness.reactor.applyMcpConfigToLiveSessions({
          scope: "project",
          projectId: asProjectId("project-1"),
        }),
      );

      expect(result).toMatchObject({ claudeRestarted: 0, deferred: 1 });
      expect(result.failures).toEqual([
        expect.objectContaining({ threadId, provider: "claudeAgent", restartRequired: true }),
      ]);
      expect(harness.stopSession).not.toHaveBeenCalled();
      // The stale version makes the next turn start restart the session.
      expect(harness.getBinding(threadId)?.mcpEffectiveConfigVersion).toBe("mcp-version-old");
    });
  });

  it("does not carry an MCP-restart cursor across cwd provenance", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-mcp-cwd-initial-turn"),
        threadId,
        message: {
          messageId: asMessageId("message-mcp-cwd-initial-turn"),
          role: "user",
          text: "mcp cwd context",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.waitForDeliveries();
    const binding = harness.getBinding(threadId);
    expect(binding).toBeDefined();
    harness.upsertBinding({
      ...binding!,
      mcpEffectiveConfigVersion: "mcp-version-old",
      runtimePayload: {
        ...(binding?.runtimePayload as Record<string, unknown>),
        cwd: path.join(harness.workspaceRoot, "different-worktree"),
      },
    });

    await Effect.runPromise(
      harness.reactor.applyMcpConfigToLiveSessions({
        scope: "project",
        projectId: asProjectId("project-1"),
      }),
    );

    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
  });

  it("does not restart claude sessions when provider options are semantically unchanged", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-provider-options-stable-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-provider-options-stable-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: {
          claudeAgent: {
            subagentsEnabled: true,
            subagentModel: "inherit",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-provider-options-stable-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-provider-options-stable-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: {
          claudeAgent: {
            subagentsEnabled: true,
            subagentModel: "inherit",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession).toHaveBeenCalledTimes(1);
  });

  it("does not restart claude sessions when only unrelated provider slices change", async () => {
    const harness = await createHarness({ threadModel: "claude-sonnet-4-6" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-provider-options-mixed-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-provider-options-mixed-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: {
          codex: {
            binaryPath: "/tmp/codex-a",
          },
          claudeAgent: {
            subagentsEnabled: false,
            subagentModel: "claude-haiku-4-5",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-provider-options-mixed-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-provider-options-mixed-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        providerOptions: {
          codex: {
            binaryPath: "/tmp/codex-b",
          },
          claudeAgent: {
            subagentsEnabled: false,
            subagentModel: "claude-haiku-4-5",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession).toHaveBeenCalledTimes(1);
  });

  it("does not restart codex sessions when only codex environment options change", async () => {
    const harness = await createHarness({ threadModel: "gpt-5.3-codex" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-codex-provider-options-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-codex-provider-options-1"),
          role: "user",
          text: "first codex turn",
          attachments: [],
        },
        provider: "codex",
        model: "gpt-5.3-codex",
        providerOptions: {
          codex: {
            binaryPath: "/tmp/codex-a",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-codex-provider-options-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-codex-provider-options-2"),
          role: "user",
          text: "second codex turn",
          attachments: [],
        },
        provider: "codex",
        model: "gpt-5.3-codex",
        providerOptions: {
          codex: {
            binaryPath: "/tmp/codex-b",
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession).toHaveBeenCalledTimes(1);
  });

  it("restarts codex sessions when MCP servers change", async () => {
    const harness = await createHarness({ threadModel: "gpt-5.3-codex" });
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-codex-mcp-options-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-codex-mcp-options-1"),
          role: "user",
          text: "first codex turn",
          attachments: [],
        },
        provider: "codex",
        model: "gpt-5.3-codex",
        providerOptions: {
          mcpServers: {
            filesystem: {
              type: "stdio",
              command: "npx",
              args: ["@modelcontextprotocol/server-filesystem"],
            },
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-codex-mcp-options-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-codex-mcp-options-2"),
          role: "user",
          text: "second codex turn",
          attachments: [],
        },
        provider: "codex",
        model: "gpt-5.3-codex",
        providerOptions: {
          mcpServers: {
            filesystem: {
              type: "stdio",
              command: "node",
              args: ["server.js"],
            },
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(
      (harness.startSession.mock.calls[1]?.[1] as { resumeCursor?: unknown } | undefined)
        ?.resumeCursor,
    ).toEqual({ opaque: "cursor-1" });
  });

  it("restarts the provider session when runtime mode is updated on the thread", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.makeUnsafe("cmd-runtime-mode-set-initial-full-access"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-runtime-mode-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.makeUnsafe("cmd-runtime-mode-set-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-runtime-mode-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.makeUnsafe("thread-1"),
      resumeCursor: { opaque: "cursor-1" },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.makeUnsafe("thread-1"),
    });

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  it.each([
    ["a look-alike branch under another prefix", "alice/wip/spike", "temporary"],
    ["a placeholder-shaped branch the user chose", "f5/wip/spike", "explicit"],
  ] as const)("never renames %s on the first turn", async (_label, branch, namingIntent) => {
    const harness = await createHarness();
    harness.placeholderReceipt.namingIntent = namingIntent;
    const threadId = ThreadId.makeUnsafe("thread-1");
    const worktreePath = path.join(harness.workspaceRoot, "user-worktree");
    fs.mkdirSync(worktreePath);
    harness.generateBranchName.mockImplementation(() =>
      Effect.succeed({ type: "fix" as const, branch: "safe-name" }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("user-meta"),
        threadId,
        branch,
        worktreePath,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("user-start"),
        threadId,
        message: {
          messageId: asMessageId("user-message"),
          role: "user",
          text: "first",
          attachments: [],
        },
        provider: "codex",
        model: "gpt-5.4",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: new Date().toISOString(),
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.generateBranchName).not.toHaveBeenCalled();
    expect(harness.renameBranch).not.toHaveBeenCalled();
    const model = await Effect.runPromise(harness.engine.getReadModel());
    expect(model.threads.find((thread) => thread.id === threadId)?.branch).toBe(branch);
  });

  it("finishes first-turn branch naming before session startup and delivery", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.makeUnsafe("thread-1");
    const worktreePath = path.join(harness.workspaceRoot, "named-worktree");
    fs.mkdirSync(worktreePath);
    harness.generateBranchName.mockImplementation(() =>
      Effect.succeed({ type: "fix" as const, branch: "safe-name" }),
    );
    const startSession = harness.startSession.getMockImplementation()!;
    harness.startSession.mockImplementation((provider, input) =>
      Effect.gen(function* () {
        expect(harness.renameBranch).toHaveBeenCalledOnce();
        const model = yield* harness.engine.getReadModel();
        expect(model.threads.find((thread) => thread.id === threadId)?.branch).toBe(
          "f5/fix/safe-name",
        );
        yield* Effect.sleep("50 millis");
        return yield* startSession(provider, input);
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("named-meta"),
        threadId,
        branch: "t3code/abcdef12",
        worktreePath,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("named-start"),
        threadId,
        message: {
          messageId: asMessageId("named-message"),
          role: "user",
          text: "first",
          attachments: [],
        },
        provider: "codex",
        model: "gpt-5.4",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: new Date().toISOString(),
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.ensureWorktree.mock.calls[0]?.[0]).toMatchObject({ branch: "f5/fix/safe-name" });
  });

  it.each(["none", "shallow"] as const)(
    "recreates a missing worktree with root submodule policy %s and the selected branch account",
    async (submodules) => {
      const harness = await createHarness({
        settings: {
          worktreeSubmodules: "recursive",
          textGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-4-5",
          },
        },
      });
      fs.writeFileSync(
        path.join(harness.workspaceRoot, "f5.json"),
        JSON.stringify({
          worktreeSubmodules: submodules,
        }),
      );
      const worktreePath = path.join(harness.workspaceRoot, "missing-worktree");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe(`meta-${submodules}`),
          threadId: ThreadId.makeUnsafe("thread-1"),
          branch: "t3code/abcdef12",
          worktreePath,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe(`turn-${submodules}`),
          threadId: ThreadId.makeUnsafe("thread-1"),
          message: {
            messageId: asMessageId(`message-${submodules}`),
            role: "user",
            text: "first",
            attachments: [],
          },
          provider: "codex",
          model: "gpt-5.4",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: new Date().toISOString(),
        }),
      );
      await waitFor(() => harness.ensureWorktree.mock.calls.length > 0);
      expect(harness.ensureWorktree.mock.calls[0]?.[0]).toMatchObject({
        cwd: harness.workspaceRoot,
        path: worktreePath,
        submodules,
      });
      await waitFor(() => harness.generateBranchName.mock.calls.length > 0);
      expect(harness.generateBranchName.mock.calls[0]?.[0].modelSelection).toMatchObject({
        instanceId: "claudeAgent",
        model: "claude-haiku-4-5",
      });
    },
  );

  it("restarts claude sessions when thread cwd metadata changes", async () => {
    const harness = await createHarness({ threadModel: "claude-opus-4-6" });
    const now = new Date().toISOString();
    const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-worktree-"));
    createdStateDirs.add(worktreePath);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-cwd"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-cwd"),
          role: "user",
          text: "first",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: "claudeAgent",
      cwd: harness.workspaceRoot,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-thread-cwd-update"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        worktreePath,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.makeUnsafe("thread-1"),
      provider: "claudeAgent",
      cwd: worktreePath,
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
  });

  it("does not restart sessions with unknown cwd when thread cwd metadata changes", async () => {
    const harness = await createHarness({ threadModel: "claude-opus-4-6" });
    const now = new Date().toISOString();
    const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-worktree-"));
    createdStateDirs.add(worktreePath);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-claude-unknown-cwd"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-unknown-cwd"),
          role: "user",
          text: "first",
          attachments: [],
        },
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    // Session startup publishes metadata after invoking the provider mock. Settle it
    // before taking the fixture's expected workspace/session version.
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.waitForDeliveries();
    await harness.drain();
    const legacySession = harness.runtimeSessions[0] as { cwd?: string } | undefined;
    expect(legacySession).toBeDefined();
    delete legacySession!.cwd;

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-thread-unknown-cwd-update"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        worktreePath,
      }),
    );

    await harness.drain();
    expect(harness.startSession).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "generates a first-thread title asynchronously without blocking the provider turn, corrupt PR=%s",
    async (corrupt) => {
      const harness = await createHarness({
        threadTitle: DEFAULT_NEW_THREAD_TITLE,
        pullRequest: {
          provider: "github",
          host: "github.com",
          repository: "team/repo",
          number: 42,
          title: "Fix native transport",
          url: "https://github.com/team/repo/pull/42",
        },
      });
      if (corrupt) await harness.corruptTitleLink();
      const now = new Date().toISOString();
      const titleResult = Promise.withResolvers<{ title: string }>();
      harness.generateThreadTitle.mockImplementationOnce(() =>
        Effect.promise(() => titleResult.promise),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("cmd-turn-start-title-1"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          message: {
            messageId: asMessageId("user-message-title-1"),
            role: "user",
            text: "provider message text",
            attachments: [],
          },
          titleGenerationModel: "custom/title-model",
          titleGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("codex_personal"),
            model: "custom/title-model",
          },
          titleSourceText: "Raw first prompt",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );

      await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
        message: "Raw first prompt",
        model: "custom/title-model",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex_personal"),
          model: "custom/title-model",
        },
      });
      expect(harness.generateThreadTitle.mock.calls[0]?.[0].linkedContext).toEqual(
        corrupt ? undefined : expect.stringContaining("Fix native transport"),
      );

      let readModel = await Effect.runPromise(harness.engine.getReadModel());
      let thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
      expect(thread?.title).toBe(DEFAULT_NEW_THREAD_TITLE);
      expect(thread?.titleRegeneration).toMatchObject({
        requestId: expect.stringContaining("server:thread-title-generate:"),
      });

      titleResult.resolve({ title: "Fix sidebar layout" });

      await waitFor(async () => {
        const nextReadModel = await Effect.runPromise(harness.engine.getReadModel());
        const nextThread = nextReadModel.threads.find(
          (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
        );
        return nextThread?.title === "Fix sidebar layout";
      });

      readModel = await Effect.runPromise(harness.engine.getReadModel());
      thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
      expect(thread).toMatchObject({
        title: "Fix sidebar layout",
        titleSource: "generated",
        titleRevision: 1,
        titleRegeneration: null,
      });
    },
  );

  it("generates a first-thread title after draft-thread bootstrap", async () => {
    const harness = await createHarness({ createThread: false });
    const now = new Date().toISOString();
    harness.generateThreadTitle.mockImplementationOnce(() =>
      Effect.succeed({ title: "Bootstrap thread title" }),
    );

    await Effect.runPromise(
      dispatchBootstrapTurnStart({
        command: {
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe("cmd-turn-start-title-bootstrap"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          message: {
            messageId: asMessageId("user-message-title-bootstrap"),
            role: "user",
            text: "bootstrap message text",
            attachments: [],
          },
          titleGenerationModel: "custom/title-model",
          titleGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "custom/title-model",
          },
          titleSourceText: "Bootstrap raw prompt",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          bootstrap: {
            createThread: {
              projectId: asProjectId("project-1"),
              title: DEFAULT_NEW_THREAD_TITLE,
              model: "gpt-5-codex",
              runtimeMode: "approval-required",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              branch: null,
              worktreePath: null,
              createdAt: now,
            },
          },
          createdAt: now,
        },
        orchestrationEngine: harness.engine,
        rollbackWorktree: () => Effect.die("unexpected rollback"),
        git: {
          inspectCheckoutIdentity: () => Effect.die("unused"),
          resolveCommit: () => Effect.die("unexpected resolve"),
          resolveCommonDir: () => Effect.die("unexpected resolve"),
          allocateWorktreePath: () => Effect.die("unused"),
          createWorktree: () => Effect.die("unexpected worktree creation"),
          fetchRemoteBranchCommit: () => Effect.die("unexpected remote base fetch"),
          hasRemote: () => Effect.die("unexpected remote probe"),
          isAncestor: () => Effect.die("unexpected ancestry check"),
          removeWorktree: () => Effect.die("unexpected worktree removal"),
        },
        projectSetupScriptRunner: {
          runForThread: () => Effect.die("unexpected setup script"),
        },
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      message: "Bootstrap raw prompt",
      model: "custom/title-model",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "custom/title-model",
      },
    });
    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return thread?.title === "Bootstrap thread title";
    });
  });

  it("uses the default title-generation model when the turn omits one", async () => {
    const harness = await createHarness({ threadTitle: DEFAULT_NEW_THREAD_TITLE });
    const now = new Date().toISOString();
    harness.generateThreadTitle.mockImplementationOnce(() =>
      Effect.succeed({ title: "Fallback model title" }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-title-default-model"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-default-model"),
          role: "user",
          text: "provider message text",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      model: DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
      message: "provider message text",
    });
  });

  it("retries default thread title generation with the standard Codex model when ChatGPT rejects the title model", async () => {
    const harness = await createHarness({ threadTitle: DEFAULT_NEW_THREAD_TITLE });
    const now = new Date().toISOString();
    harness.generateThreadTitle
      .mockImplementationOnce(() =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateThreadTitle",
            detail: `Codex CLI command failed: The '${DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex}' model is not supported when using Codex with a ChatGPT account.`,
          }),
        ),
      )
      .mockImplementationOnce(() => Effect.succeed({ title: "Retry succeeded" }));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-title-chatgpt-retry"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-chatgpt-retry"),
          role: "user",
          text: "provider message text",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 2);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      model: DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
      message: "provider message text",
    });
    expect(harness.generateThreadTitle.mock.calls[1]?.[0]).toMatchObject({
      model: DEFAULT_MODEL_BY_PROVIDER.codex,
      message: "provider message text",
    });

    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return thread?.title === "Retry succeeded";
    });
  });

  it("does not generate titles for second and later user messages", async () => {
    const harness = await createHarness({ threadTitle: DEFAULT_NEW_THREAD_TITLE });
    const now = new Date().toISOString();
    harness.generateThreadTitle.mockImplementation(() => Effect.succeed({ title: "First title" }));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-title-first"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-first"),
          role: "user",
          text: "first message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return thread?.title === "First title";
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-title-second"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-second"),
          role: "user",
          text: "second message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.generateThreadTitle.mock.calls.length).toBe(1);
  });

  it("regenerates a title from the current conversation with correlation state", async () => {
    const harness = await createHarness({ threadTitle: "Initial title" });
    const now = new Date().toISOString();
    harness.generateThreadTitle.mockImplementationOnce(() =>
      Effect.succeed({ title: "Current conversation title" }),
    );

    for (const [index, text] of ["initial request", "later change"].entries()) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe(`cmd-turn-title-context-${index}`),
          threadId: ThreadId.makeUnsafe("thread-1"),
          message: {
            messageId: asMessageId(`user-message-title-context-${index}`),
            role: "user",
            text,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
    }

    const requestId = CommandId.makeUnsafe("cmd-explicit-title-regeneration");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: requestId,
        threadId: ThreadId.makeUnsafe("thread-1"),
        regenerateTitle: true,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      previousTitle: "Initial title",
      message: expect.stringContaining("initial request"),
    });
    expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).toContain("later change");
    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      return readModel.threads[0]?.title === "Current conversation title";
    });
    const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads[0];
    expect(thread).toMatchObject({
      titleSource: "generated",
      titleRevision: 1,
      titleRegeneration: null,
    });
  });

  it("clears orphaned title regeneration state when the reactor restarts", async () => {
    const harness = await createHarness({
      threadTitle: "Existing title",
      orphanedTitleRegenerationBeforeStart: true,
    });
    const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads[0];
    expect(thread).toMatchObject({
      title: "Existing title",
      titleRegeneration: null,
    });
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
  });

  it("does not overwrite a manual rename when the generated title arrives later", async () => {
    const harness = await createHarness({ threadTitle: DEFAULT_NEW_THREAD_TITLE });
    const now = new Date().toISOString();
    const titleResult = Promise.withResolvers<{ title: string }>();
    harness.generateThreadTitle.mockImplementationOnce(() =>
      Effect.promise(() => titleResult.promise),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-title-manual-rename"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-manual-rename"),
          role: "user",
          text: "first message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-thread-manual-rename"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        title: "Manual rename wins",
      }),
    );

    titleResult.resolve({ title: "Generated title loses" });
    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return thread?.title === "Manual rename wins";
    });
  });

  it("applies a fallback heuristic title when generation fails", async () => {
    const harness = await createHarness({ threadTitle: DEFAULT_NEW_THREAD_TITLE });
    const now = new Date().toISOString();
    // Every attempt fails, including the retries.
    harness.generateThreadTitle.mockImplementation(() =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "simulated failure",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-title-fallback"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-fallback"),
          role: "user",
          text: "provider message text",
          attachments: [],
        },
        titleSourceText: "  Fix the oversized sidebar width.  ",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return thread?.title === "Fix the oversized sidebar width";
    });
  });

  it("does not apply a generated title after a second user message arrives", async () => {
    const harness = await createHarness({ threadTitle: DEFAULT_NEW_THREAD_TITLE });
    const now = new Date().toISOString();
    const titleResult = Promise.withResolvers<{ title: string }>();
    harness.generateThreadTitle.mockImplementationOnce(() =>
      Effect.promise(() => titleResult.promise),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-title-race-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-race-1"),
          role: "user",
          text: "first message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-title-race-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-race-2"),
          role: "user",
          text: "second message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    titleResult.resolve({ title: "Should not apply" });
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread?.title).toBe(DEFAULT_NEW_THREAD_TITLE);
  });

  it("retries failed deleted-thread shutdown without writing to the deleted conversation", async () => {
    const harness = await createHarness({ bridgeTurnDelivery: false });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const intent = await pendingTurn(harness, threadId, "deleted-shutdown");
    await Effect.runPromise(harness.reactor.deliverTurnStart(intent).pipe(Effect.scoped));
    expect(harness.runtimeSessions).toHaveLength(1);
    harness.stopSession.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderAdapterProcessError({
          provider: "codex",
          threadId,
          detail: "Temporary shutdown failure",
        }),
      ),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.makeUnsafe("delete-with-shutdown-retry"),
        threadId,
      }),
    );
    await waitFor(() => harness.stopSession.mock.calls.length >= 1);
    expect(harness.runtimeSessions).toHaveLength(1);
    const afterDelete = await Effect.runPromise(harness.engine.getReadModel());
    await waitFor(() => harness.runtimeSessions.length === 0);
    expect(harness.stopSession).toHaveBeenCalledTimes(2);
    const afterRetry = await Effect.runPromise(harness.engine.getReadModel());
    expect(afterRetry.snapshotSequence).toBe(afterDelete.snapshotSequence);
    expect(afterRetry.threads.find((thread) => thread.id === threadId)?.deletedAt).not.toBeNull();
    await expect(
      Effect.runPromise(harness.reactor.deliverTurnStart(intent).pipe(Effect.scoped)),
    ).rejects.toMatchObject({ certainty: "not_sent", retryable: false });
    expect(harness.runtimeSessions).toHaveLength(0);
  });

  it("does not apply a generated title after the thread is deleted", async () => {
    const harness = await createHarness({ threadTitle: DEFAULT_NEW_THREAD_TITLE });
    const now = new Date().toISOString();
    const titleResult = Promise.withResolvers<{ title: string }>();
    harness.generateThreadTitle.mockImplementationOnce(() =>
      Effect.promise(() => titleResult.promise),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-title-delete"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-delete"),
          role: "user",
          text: "first message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.makeUnsafe("cmd-thread-delete-before-title"),
        threadId: ThreadId.makeUnsafe("thread-1"),
      }),
    );

    titleResult.resolve({ title: "Should not apply" });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread?.deletedAt).not.toBeNull();
    expect(thread?.title).toBe(DEFAULT_NEW_THREAD_TITLE);
  });

  it("does not stop the active session when restart fails before rebind", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.makeUnsafe("cmd-runtime-mode-set-initial-full-access-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-restart-failure-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: asMessageId("user-message-restart-failure-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await appendAssistantContext(harness.engine, {
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-1"),
      createdAt: now,
    });

    harness.startSession.mockImplementationOnce(
      (_: unknown, __: unknown) => Effect.fail(new Error("simulated restart failure")) as never,
    );

    const failedReplacementCwd = path.join(harness.workspaceRoot, "failed-replacement-worktree");
    fs.mkdirSync(failedReplacementCwd);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-cwd-change-restart-failure"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        worktreePath: failedReplacementCwd,
      }),
    );

    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return thread?.worktreePath === failedReplacementCwd;
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await harness.drain();

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(1);

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("full-access");
    expect(
      thread?.activities.some((activity) => activity.summary === "Session context reset"),
    ).toBe(false);
  });

  it.each(["generation", "turn"] as const)(
    "fences queued controls when the provider %s changes",
    async (change) => {
      const harness = await createHarness();
      const threadId = ThreadId.makeUnsafe("thread-1");
      const createdAt = new Date().toISOString();
      harness.upsertBinding({
        threadId,
        provider: "codex",
        providerInstanceId: ProviderInstanceId.makeUnsafe("codex"),
        runtimePayload: { sessionGeneration: 0 },
      });
      const session = {
        threadId,
        status: "running" as const,
        providerName: "codex",
        runtimeMode: "approval-required" as const,
        activeTurnId: asTurnId("original-turn"),
        lastError: null,
        updatedAt: createdAt,
      };
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("fence-session"),
          threadId,
          session,
          createdAt,
        }),
      );
      const barrier = Promise.withResolvers<void>();
      let entered = false;
      harness.interruptTurn.mockImplementationOnce(() =>
        Effect.promise(async () => {
          entered = true;
          await barrier.promise;
        }),
      );
      try {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.makeUnsafe("fence-blocker"),
            threadId,
            createdAt,
          }),
        );
        await waitFor(() => entered);
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.makeUnsafe("fence-stop"),
            threadId,
            createdAt,
          }),
        );
        if (change === "generation")
          harness.upsertBinding({
            threadId,
            provider: "codex",
            runtimePayload: { sessionGeneration: 1 },
          });
        else
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.session.set",
              commandId: CommandId.makeUnsafe("fence-new-turn"),
              threadId,
              session: { ...session, activeTurnId: asTurnId("replacement-turn") },
              createdAt,
            }),
          );
        barrier.resolve();
        await waitFor(async () =>
          (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!.activities.some(
            (activity) =>
              activity.summary === "The provider session changed before this action ran",
          ),
        );
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.engine.inspectQueue!().entries).toBe(0);
      } finally {
        barrier.resolve();
      }
    },
  );

  it("never sends a queued control that expired while the provider worker was blocked", async () => {
    let time = 0;
    const harness = await createHarness({ controlClock: () => time });
    const threadId = ThreadId.makeUnsafe("thread-1"),
      createdAt = new Date().toISOString();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("expired-session"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("expired-turn"),
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    harness.interruptTurn.mockImplementationOnce(() =>
      Effect.promise(async () => {
        entered.resolve();
        await release.promise;
      }),
    );
    try {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.makeUnsafe("expiry-blocker"),
          threadId,
          createdAt,
        }),
      );
      await entered.promise;
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.makeUnsafe("expiry-queued"),
          threadId,
          createdAt,
        }),
      );
      time = 30_001;
      await waitFor(async () =>
        (await Effect.runPromise(harness.engine.getReadModel())).threads[0]!.activities.some(
          (activity) => activity.summary === "The provider action could not start",
        ),
      );
      release.resolve();
      await Effect.runPromise(harness.reactor.drain);
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.engine.inspectQueue!().entries).toBe(0);
    } finally {
      release.resolve();
    }
  });

  it("reacts to thread.turn.interrupt-requested by calling provider interrupt", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.makeUnsafe("cmd-turn-interrupt"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
    });
  });

  it("closes a session after an interrupt fails and records the failure", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    harness.interruptTurn.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "codex",
          method: "turn/interrupt",
          detail: "interrupt connection lost",
        }),
      ),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("interrupt-failure-session"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.makeUnsafe("interrupt-failure"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        createdAt: now,
      }),
    );
    await waitFor(async () => {
      const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (thread) => thread.id === "thread-1",
      );
      return thread?.session?.status === "stopped";
    });
    expect(harness.stopSession).toHaveBeenCalledWith({ threadId: "thread-1" });
    const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
      (thread) => thread.id === "thread-1",
    );
    expect(thread?.session?.activeTurnId).toBeNull();
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.interrupt.failed"),
    ).toBe(true);
  });

  it("reacts to thread.approval.respond by forwarding provider approval response", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-for-approval"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.makeUnsafe("cmd-approval-respond"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "accept",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.respondToRequest.mock.calls.length === 1);
    expect(harness.respondToRequest.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "approval-request-1",
      decision: "accept",
    });
  });

  it("reacts to thread.user-input.respond by forwarding structured user input answers", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-for-user-input"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.makeUnsafe("cmd-user-input-requested"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        createdAt: now,
        activity: {
          id: EventId.makeUnsafe("user-input-requested"),
          kind: "user-input.requested",
          tone: "info",
          summary: "Question",
          turnId: null,
          createdAt: now,
          payload: {
            requestId: "user-input-request-1",
            questions: [
              {
                id: "sandbox_mode",
                header: "Sandbox",
                question: "Choose a sandbox",
                options: [],
                multiSelect: false,
              },
            ],
          },
        },
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.makeUnsafe("cmd-user-input-respond"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.respondToUserInput.mock.calls.length === 1);
    expect(harness.respondToUserInput.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "user-input-request-1",
      attachments: [],
      answers: {
        sandbox_mode: "workspace-write",
      },
    });
  });

  it("surfaces stale provider approval request failures without faking approval resolution", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();
    harness.respondToRequest.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "codex",
          method: "session/request_permission",
          detail: "Unknown pending permission request: approval-request-1",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-for-approval-error"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.makeUnsafe("cmd-approval-requested"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        activity: {
          id: EventId.makeUnsafe("activity-approval-requested"),
          tone: "approval",
          kind: "approval.requested",
          summary: "Command approval requested",
          payload: {
            requestId: "approval-request-1",
            requestKind: "command",
          },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.makeUnsafe("cmd-approval-respond-stale"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "acceptForSession",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      if (!thread) return false;
      return thread.activities.some(
        (activity) => activity.kind === "provider.approval.respond.failed",
      );
    });

    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread).toBeDefined();

    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.approval.respond.failed",
    );
    expect(failureActivity).toBeDefined();
    expect(failureActivity?.payload).toMatchObject({
      requestId: "approval-request-1",
    });

    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "approval.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "approval-request-1",
    );
    expect(resolvedActivity).toBeUndefined();
  });

  it("reacts to thread.session.stop by stopping provider session and clearing thread session state", async () => {
    const harness = await createHarness();
    const now = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-for-stop"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.makeUnsafe("cmd-session-stop"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    // The reactor records the stopped session only after the provider stop returns.
    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return thread?.session?.status === "stopped";
    });
    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread?.session).not.toBeNull();
    expect(thread?.session?.status).toBe("stopped");
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.activeTurnId).toBeNull();
  });

  it("reacts to thread.archive by stopping provider session and clearing thread session state", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-for-archive"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.makeUnsafe("cmd-thread-archive-stop-session"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    await waitFor(async () => {
      const readModel = await Effect.runPromise(harness.engine.getReadModel());
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
      );
      return thread?.session?.status === "stopped";
    });
    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread?.archivedAt).toBe(now);
    expect(thread?.session?.status).toBe("stopped");
    expect(thread?.session?.activeTurnId).toBeNull();
  });

  it("rejects delivery when archiving races with worktree preparation", async () => {
    const harness = await createHarness({ bridgeTurnDelivery: false });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const createdAt = new Date().toISOString();
    const worktreePath = path.join(harness.workspaceRoot, "race-worktree");
    fs.mkdirSync(worktreePath);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("prepare-workspace"),
        threadId,
        worktreePath,
        branch: "f5/race",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("race-delivery"),
        threadId,
        message: {
          messageId: asMessageId("race-message"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );
    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const intent = events.find((event) => event.type === "thread.turn-start-requested");
    if (!intent || intent.type !== "thread.turn-start-requested") throw new Error("Missing intent");
    const preparing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    harness.ensureWorktree.mockImplementationOnce(() =>
      Effect.promise(async () => {
        preparing.resolve();
        await release.promise;
        return { recreated: false };
      }),
    );
    const delivery = Effect.runPromise(
      harness.reactor.deliverTurnStart(intent).pipe(Effect.flip, Effect.scoped),
    );
    try {
      await preparing.promise;
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.makeUnsafe("archive-during-preparation"),
          threadId,
          createdAt,
        }),
      );
    } finally {
      release.resolve();
    }
    expect(await delivery).toMatchObject({ certainty: "not_sent", retryable: false });
    await harness.drain();
    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(harness.runtimeSessions).toEqual([]);
    const model = await Effect.runPromise(harness.engine.getReadModel());
    expect(model.threads[0]?.session?.status).toBe("stopped");
  });

  it.each([false, true])(
    "delivers buffered native output only to its existing session and never recreates a lost owner: %s",
    async (live) => {
      const harness = await createHarness({
        bridgeTurnDelivery: false,
        threadModel: "default",
        threadTitle: "Native continuation fixture",
      });
      const threadId = ThreadId.make("thread-1");
      const createdAt = new Date().toISOString();
      if (live)
        harness.runtimeSessions.push({
          provider: "pi",
          threadId,
          status: "ready",
          runtimeMode: "approval-required",
          model: "default",
          createdAt,
          updatedAt: createdAt,
        });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("native-intent"),
          threadId,
          message: {
            messageId: MessageId.make("native-message"),
            role: "user",
            text: "Continue native extension work",
            attachments: [],
          },
          continuationRequestId: "owned-wake",
          presentation: "continuation",
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        }),
      );
      const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
      const intent = events.find((event) => event.type === "thread.turn-start-requested");
      if (!intent || intent.type !== "thread.turn-start-requested")
        throw new Error("Missing native intent.");
      expect(intent.payload.continuationRequestId).toBe("owned-wake");
      if (live) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("pi-wake-live-session"),
            threadId,
            session: {
              threadId,
              status: "ready",
              providerName: "pi",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          }),
        );
      }
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("future-pi-model"),
          threadId,
          model: "another-pi-model",
          deferModelSwitch: true,
        }),
      );
      await harness.drain();
      const result = await Effect.runPromise(
        harness.reactor.deliverTurnStart(intent).pipe(Effect.result, Effect.scoped),
      );
      expect(result._tag).toBe(live ? "Success" : "Failure");
      if (result._tag === "Failure")
        expect(result.failure).toMatchObject({ certainty: "not_sent", retryable: false });
      if (live)
        expect(harness.sendTurn).toHaveBeenCalledWith(
          expect.objectContaining({
            continuationRequestId: "owned-wake",
            submissionSource: "automation",
          }),
        );
      else expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.ensureWorktree).not.toHaveBeenCalled();
      if (live) expect(harness.runtimeSessions[0]?.model).toBe("default");
    },
  );

  it("rejects a persisted Apply Reviews delivery when the local branch has changed", async () => {
    const harness = await createHarness({ bridgeTurnDelivery: false });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const expectedLocalCheckout = { cwd: harness.workspaceRoot, branch: "implementation" };
    harness.setLocalBranch("implementation");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("apply-reviews"),
        threadId,
        expectedLocalCheckout,
        message: {
          messageId: asMessageId("reviews"),
          role: "user",
          text: "Apply reviews",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: new Date().toISOString(),
      }),
    );
    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const intent = events.find((event) => event.type === "thread.turn-start-requested");
    if (!intent || intent.type !== "thread.turn-start-requested") throw new Error("Missing intent");
    expect(intent.payload.expectedLocalCheckout).toEqual(expectedLocalCheckout);
    harness.setLocalBranch("other");
    const error = await Effect.runPromise(
      harness.reactor.deliverTurnStart(intent).pipe(Effect.flip, Effect.scoped),
    );
    expect(error).toMatchObject({
      certainty: "not_sent",
      detail: expect.stringContaining("Restore branch implementation"),
    });
    expect(harness.sendTurn).not.toHaveBeenCalled();
    harness.setLocalBranch("implementation");
    await Effect.runPromise(harness.reactor.deliverTurnStart(intent).pipe(Effect.scoped));
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
  });

  it("checks the recorded Apply Reviews branch again when delivering to a linked worktree", async () => {
    const harness = await createHarness({ bridgeTurnDelivery: false });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const projectId = asProjectId("project-1");
    const createdAt = new Date().toISOString();
    const worktreePath = path.join(harness.workspaceRoot, "implementation-worktree");
    fs.mkdirSync(worktreePath);
    const branch = "implementation";
    const dispatchId = CommandId.makeUnsafe("workflow:apply-reviews:worktree-checkout");
    const slot = { provider: "codex" as const, model: "gpt-5-codex" };
    const workflow = buildPlanningWorkflowRecord({
      projectId,
      workflowId: PlanningWorkflowId.makeUnsafe("apply-reviews-worktree"),
      title: "Apply Reviews worktree",
      slug: "apply-reviews-worktree",
      templateId: "builtin.planning.dual",
      templateVersion: 2,
      requirementPrompt: "Implement the plan",
      plansDirectory: "plans",
      selfReviewEnabled: false,
      authors: [
        { slot, threadId: ThreadId.makeUnsafe("author-a") },
        { slot, threadId: ThreadId.makeUnsafe("author-b") },
      ],
      merge: slot,
      createdAt,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("apply-reviews-worktree:attach"),
        threadId,
        worktreePath,
        branch,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.workflow.upsert",
        commandId: CommandId.makeUnsafe("apply-reviews-worktree:record"),
        projectId,
        workflow: {
          ...workflow,
          implementation: {
            implementationSlot: slot,
            threadId,
            branch,
            worktreePath,
            implementationTurnId: "implementation-turn",
            revisionTurnId: null,
            revisionDispatchCommandId: dispatchId,
            codeReviewEnabled: true,
            codeReviews: [],
            status: "applying_reviews",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: createdAt,
          },
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: dispatchId,
        threadId,
        message: {
          messageId: asMessageId("worktree-reviews"),
          role: "user",
          text: "Apply reviews",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt,
      }),
    );
    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const intent = events.find((event) => event.type === "thread.turn-start-requested");
    if (!intent || intent.type !== "thread.turn-start-requested") throw new Error("Missing intent");
    harness.setWorktreeBranch(worktreePath, "other");
    const error = await Effect.runPromise(
      harness.reactor.deliverTurnStart(intent).pipe(Effect.flip, Effect.scoped),
    );
    expect(error).toMatchObject({
      certainty: "not_sent",
      detail: expect.stringContaining("Restore branch implementation"),
    });
    expect(harness.sendTurn).not.toHaveBeenCalled();

    harness.setWorktreeBranch(worktreePath, branch);
    await Effect.runPromise(harness.reactor.deliverTurnStart(intent).pipe(Effect.scoped));
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
  });

  it("does not deliver a pending turn after its thread was archived", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.makeUnsafe("thread-1");
    const createdAt = "2026-10-19T10:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.makeUnsafe("archive-before-delivery"),
        threadId,
        createdAt,
      }),
    );
    const error = await Effect.runPromise(
      harness.reactor
        .deliverTurnStart({
          type: "thread.turn-start-requested",
          sequence: 1,
          eventId: EventId.makeUnsafe("pending-before-archive"),
          commandId: CommandId.makeUnsafe("pending"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: createdAt,
          correlationId: null,
          causationEventId: null,
          metadata: {},
          payload: { threadId, messageId: MessageId.makeUnsafe("pending-message"), createdAt },
        } as never)
        .pipe(Effect.flip, Effect.scoped),
    );
    expect(error).toMatchObject({ certainty: "not_sent", retryable: false });
    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it("reports a session that cannot resume as not sent instead of ambiguous", async () => {
    const harness = await createHarness({ bridgeTurnDelivery: false });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const createdAt = new Date().toISOString();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("unresumable-delivery"),
        threadId,
        message: {
          messageId: asMessageId("unresumable-message"),
          role: "user",
          text: "go ahead",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt,
      }),
    );
    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const intent = events.find((event) => event.type === "thread.turn-start-requested");
    if (!intent || intent.type !== "thread.turn-start-requested") throw new Error("Missing intent");
    harness.startSession.mockImplementationOnce(
      (_: unknown, __: unknown) =>
        Effect.fail(
          new ProviderAdapterProcessError({
            provider: "claudeAgent",
            threadId,
            detail:
              "No persisted Claude resume boundary has a complete parent chain. Use Repair transcript.",
          }),
        ) as never,
    );
    const error = await Effect.runPromise(
      harness.reactor.deliverTurnStart(intent).pipe(Effect.flip, Effect.scoped),
    );
    expect(error).toMatchObject({
      certainty: "not_sent",
      retryable: false,
      detail:
        "No persisted Claude resume boundary has a complete parent chain. Use Repair transcript. This message was not sent.",
    });
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  describe("provider switch with context handoff", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const claude = {
      instanceId: ProviderInstanceId.makeUnsafe("claudeAgent"),
      model: "claude-sonnet-4-6",
    };
    const codex = { instanceId: ProviderInstanceId.makeUnsafe("codex"), model: "gpt-5.3-codex" };
    const base = Date.parse("2026-10-30T10:00:00.000Z");
    let tick = 0;
    const nextAt = () => new Date(base + 1_000 * ++tick).toISOString();

    type Harness = Awaited<ReturnType<typeof createHarness>>;

    /**
     * Commits a turn and delivers it through the reactor, returning the delivery exit.
     * `durable` drives the outbox path: the committed delivery row is claimed, the
     * reactor runs under its attempt, and the row is then accepted or requeued as
     * the delivery worker would, so the stored payload and the receipt transaction
     * are the real ones.
     */
    async function turn(
      harness: Harness,
      input: {
        readonly id: string;
        readonly text: string;
        readonly selection: { readonly instanceId: ProviderInstanceId; readonly model: string };
        readonly durable?: boolean;
        readonly freshContext?: boolean;
        readonly attachments?: ReadonlyArray<ChatAttachment>;
      },
    ) {
      if (!input.durable) return deliver(harness, await commit(harness, input));
      return deliverDurably(harness, await commit(harness, input));
    }

    async function commit(
      harness: Harness,
      input: {
        readonly id: string;
        readonly freshContext?: boolean;
        readonly text: string;
        readonly selection: { readonly instanceId: ProviderInstanceId; readonly model: string };
        readonly attachments?: ReadonlyArray<ChatAttachment>;
      },
    ) {
      const createdAt = nextAt();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe(input.id),
          ...(input.freshContext ? { freshContext: true } : {}),
          threadId,
          message: {
            messageId: asMessageId(`message-${input.id}`),
            role: "user",
            text: input.text,
            attachments: [...(input.attachments ?? [])],
          },
          modelSelection: input.selection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
      const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
      const intent = [...events].find(
        (event) => event.type === "thread.turn-start-requested" && event.commandId === input.id,
      );
      if (!intent || intent.type !== "thread.turn-start-requested")
        throw new Error("Missing turn intent");
      return intent;
    }

    type TurnIntent = Awaited<ReturnType<typeof commit>>;

    const deliver = (harness: Harness, intent: TurnIntent) =>
      Effect.runPromise(harness.reactor.deliverTurnStart(intent).pipe(Effect.scoped, Effect.exit));

    async function deliverDurably(harness: Harness, intent: TurnIntent) {
      const deliveryId = intent.commandId as CommandId;
      const claimed = await harness.withDeliveries((deliveries) =>
        deliveries.claim(deliveryId, []),
      );
      const attemptId = claimed?.attemptId;
      if (!attemptId) throw new Error(`Delivery ${deliveryId} was not claimable`);
      const exit = await Effect.runPromise(
        harness.reactor.deliverTurnStart(intent).pipe(
          Effect.provideService(DeliveryAttemptContext, {
            attemptId,
            accepted: () => Effect.void,
            prepared: () => Effect.void,
          }),
          Effect.scoped,
          Effect.exit,
        ),
      );
      await harness.withDeliveries((deliveries) =>
        exit._tag === "Success"
          ? deliveries.markAccepted({
              deliveryId,
              attemptId,
              providerTurnId: asTurnId(`turn-${deliveryId}`),
            })
          : deliveries.requeue({
              deliveryId,
              notBefore: new Date(0).toISOString(),
              errorCode: "not_sent",
              errorDetail: "not sent",
            }),
      );
      await harness.completeAcceptedTurns();
      return exit;
    }

    const storedHandoff = async (harness: Harness, id: string) =>
      (
        await harness.withDeliveries((deliveries) =>
          deliveries.getByCommandId(CommandId.makeUnsafe(id)),
        )
      )?.handoff ?? null;

    async function assistant(harness: Harness, id: string, text: string) {
      const createdAt = nextAt();
      const messageId = asMessageId(`assistant-${id}`);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.makeUnsafe(`assistant-delta-${id}`),
          threadId,
          messageId,
          delta: text,
          turnId: asTurnId(`turn-${id}`),
          createdAt,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: CommandId.makeUnsafe(`assistant-complete-${id}`),
          threadId,
          messageId,
          turnId: asTurnId(`turn-${id}`),
          createdAt,
        }),
      );
    }

    const sentInput = (harness: Harness, index: number) =>
      (harness.sendTurn.mock.calls[index]?.[0] as { input?: string } | undefined)?.input ?? "";
    const activities = async (harness: Harness) =>
      (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (thread) => thread.id === threadId,
      )?.activities ?? [];

    async function claudeConversation(durable = false) {
      const harness = await createHarness({
        handoff: true,
        nativeCursors: true,
        bridgeTurnDelivery: false,
        threadModel: claude.model,
      });
      expect(
        (
          await turn(harness, {
            id: "c1",
            text: "Remember: always indent with tabs.",
            selection: claude,
            durable,
          })
        )._tag,
      ).toBe("Success");
      await assistant(harness, "c1", "Noted, tabs only.");
      return harness;
    }

    it("starts fresh without handoff and never reintroduces earlier context on a provider switch", async () => {
      const harness = await claudeConversation();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.compacted.record",
          commandId: CommandId.makeUnsafe("before-fresh-summary"),
          threadId,
          compaction: {
            kind: "summary",
            summary: "PRE_CLEAR_SUMMARY",
            trigger: "manual",
            estimatedTokens: 100000,
            modelContextWindowTokens: 200000,
            createdAt: nextAt(),
            direction: "up_to",
            pivotMessageId: asMessageId("message-c1"),
            fromTurnCount: null,
            toTurnCount: null,
          },
          createdAt: nextAt(),
        }),
      );
      const cleared = await turn(harness, {
        id: "clear",
        text: "A new topic",
        selection: claude,
        freshContext: true,
      });
      expect(cleared._tag).toBe("Success");
      expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
      expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("priorWorkSummary");
      const recoveryContext = harness.getBinding(threadId)?.runtimePayload as
        | { instructionContext?: Record<string, unknown> }
        | undefined;
      expect(recoveryContext?.instructionContext).not.toHaveProperty("priorWorkSummary");
      expect(recoveryContext?.instructionContext).not.toHaveProperty("preservedTranscriptBefore");
      expect(recoveryContext?.instructionContext).not.toHaveProperty("restoredActivePlan");
      const freshModel = await Effect.runPromise(harness.engine.getReadModel());
      expect(
        freshModel.threads.find((thread) => thread.id === threadId)?.session
          ?.estimatedContextTokens,
      ).toBeLessThan(100000);
      expect(JSON.stringify(recoveryContext)).not.toContain("PRE_CLEAR_SUMMARY");
      expect(sentInput(harness, 1)).toBe("A new topic");
      await assistant(harness, "clear", "New response");
      expect(
        (await turn(harness, { id: "after-clear", text: "Continue", selection: codex }))._tag,
      ).toBe("Success");
      const switched = sentInput(harness, 2);
      expect(switched).toContain("A new topic");
      expect(switched).not.toContain("indent with tabs");
      expect(switched).not.toContain("tabs only");
      const model = await Effect.runPromise(harness.engine.getReadModel());
      expect(
        model.threads
          .find((thread) => thread.id === threadId)
          ?.messages.some((message) => message.text.includes("indent with tabs")),
      ).toBe(true);
    });

    it("retries an incomplete fresh start on an ordinary send without restoring old history", async () => {
      const harness = await claudeConversation();
      harness.startSession.mockImplementationOnce(() => Effect.die(new Error("Start failed")));
      expect(
        (
          await turn(harness, {
            id: "failed-clear",
            text: "New",
            selection: claude,
            freshContext: true,
          })
        )._tag,
      ).toBe("Failure");
      expect(
        (await turn(harness, { id: "retry-clear", text: "Retry", selection: claude }))._tag,
      ).toBe("Success");
      expect(harness.startSession.mock.calls.at(-1)?.[1]).toMatchObject({
        discardResumeCursor: true,
      });
      expect(harness.startSession.mock.calls.at(-1)?.[1]).not.toHaveProperty("resumeCursor");
      expect(sentInput(harness, 1)).not.toContain("indent with tabs");
    });

    it("hands the full conversation to a fresh target and parks the outgoing session", async () => {
      const harness = await claudeConversation();
      const exit = await turn(harness, { id: "x1", text: "What did I ask?", selection: codex });
      expect(exit._tag).toBe("Success");

      expect(harness.startSession).toHaveBeenCalledTimes(2);
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        provider: "codex",
        providerInstanceId: "codex",
      });
      expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
      expect(harness.runOneOffPrompt).not.toHaveBeenCalled();
      const input = sentInput(harness, 1);
      expect(input.startsWith("<f5-context-handoff v1>")).toBe(true);
      expect(input).toContain("handled by another agent (Claude");
      expect(input).toContain("Remember: always indent with tabs.");
      expect(input).toContain("Noted, tabs only.");
      expect(input.endsWith("</f5-context-handoff>\n\nWhat did I ask?")).toBe(true);
      expect(input.split("What did I ask?").length).toBe(2);

      await waitFor(async () =>
        (await activities(harness)).some(
          (activity) => activity.kind === "provider.context-handoff",
        ),
      );
      const recorded = await activities(harness);
      expect(
        recorded.filter((activity) => activity.kind === "provider.context-handoff"),
      ).toHaveLength(1);
      expect(recorded.some((activity) => activity.summary === "Session context reset")).toBe(false);

      const state = await harness.readHandoffState(threadId);
      expect(state?.pending).toBeNull();
      expect(state?.parked.claudeAgent).toMatchObject({
        provider: "claudeAgent",
        lastSeenMessageId: "assistant-c1",
      });
    });

    it("delivers captured side-chat context once through durable handoff without replaying parent rows", async () => {
      const harness = await createHarness({
        handoff: true,
        nativeCursors: true,
        bridgeTurnDelivery: false,
      });
      const at = nextAt();
      const pending = {
        id: "side-chat-fork",
        mode: "full",
        targetInstanceId: "codex",
        fromProvider: "codex",
        fromInstanceId: "codex",
        fromModel: codex.model,
        sinceMessageId: null,
        expectedNativeIdentity: null,
        createdAt: at,
        sourceContext: {
          effectiveMode: "full",
          messages: [
            {
              id: "parent-context",
              role: "user",
              text: "The parent asked about portable forks.",
              streaming: false,
              createdAt: at,
            },
          ],
          summary: null,
        },
      };
      await harness.withSql(
        (sql) =>
          sql`INSERT INTO provider_handoff_state(thread_id,pending_json,parked_json,revision,updated_at) VALUES (${threadId},${JSON.stringify(pending)},'{}',1,${at})`,
      );
      const delivered = await turn(harness, {
        id: "side-first",
        text: "Explain it.",
        selection: codex,
        durable: true,
      });
      expect(delivered._tag).toBe("Success");
      expect(sentInput(harness, 0)).toContain("The parent asked about portable forks.");
      expect(sentInput(harness, 0)).toContain("Explain it.");
      expect((await harness.readHandoffState(threadId))?.pending).toBeNull();
      await harness.completeAcceptedTurns();
      const second = await turn(harness, {
        id: "side-second",
        text: "Continue.",
        selection: codex,
        durable: true,
      });
      expect(second._tag).toBe("Success");
      expect(sentInput(harness, 1)).toBe("Continue.");
    });

    it("resumes the parked session on the way back and sends only the delta", async () => {
      const harness = await claudeConversation();
      await turn(harness, { id: "x1", text: "Rename the helper.", selection: codex });
      await assistant(harness, "x1", "Renamed helper to formatRow.");
      const claudeCursor = harness.startSession.mock.calls[0]?.[1] as { resumeCursor?: unknown };
      expect(claudeCursor.resumeCursor).toBeUndefined();

      const exit = await turn(harness, { id: "c2", text: "Continue.", selection: claude });
      expect(exit._tag).toBe("Success");
      expect(harness.startSession).toHaveBeenCalledTimes(3);
      expect(harness.startSession.mock.calls[2]?.[1]).toMatchObject({
        provider: "claudeAgent",
        resumeCursor: { resume: "00000000-0000-4000-8000-000000000001" },
      });
      const input = sentInput(harness, 2);
      expect(input).toContain("You worked on this conversation earlier");
      expect(input).toContain("Rename the helper.");
      expect(input).toContain("Renamed helper to formatRow.");
      expect(input).not.toContain("Remember: always indent with tabs.");
      expect(input.endsWith("\n\nContinue.")).toBe(true);

      await waitFor(async () =>
        (await activities(harness)).some((activity) =>
          activity.summary.endsWith("resumed its earlier session"),
        ),
      );
      const state = await harness.readHandoffState(threadId);
      expect(state?.pending).toBeNull();
      expect(Object.keys(state?.parked ?? {})).toEqual(["codex"]);
    });

    it("falls back to a fresh, full handoff when the parked session cannot resume", async () => {
      const harness = await claudeConversation();
      await turn(harness, { id: "x1", text: "Rename the helper.", selection: codex });
      await assistant(harness, "x1", "Renamed.");
      harness.startSession.mockImplementationOnce(
        () =>
          Effect.fail(
            new ProviderAdapterProcessError({
              provider: "claudeAgent",
              threadId,
              detail: "No conversation found with session ID: 00000000",
            }),
          ) as never,
      );
      const exit = await turn(harness, { id: "c2", text: "Continue.", selection: claude });
      expect(exit._tag).toBe("Success");
      expect(harness.startSession).toHaveBeenCalledTimes(4);
      expect(harness.startSession.mock.calls[3]?.[1]).not.toHaveProperty("resumeCursor");
      const input = sentInput(harness, 2);
      expect(input).toContain("handled by another agent (Codex");
      expect(input).toContain("Remember: always indent with tabs.");
      expect((await harness.readHandoffState(threadId))?.parked.claudeAgent).toBeUndefined();
    });

    it("keeps the parked session when the resume fails for another reason", async () => {
      const harness = await claudeConversation();
      await turn(harness, { id: "x1", text: "Rename the helper.", selection: codex });
      await assistant(harness, "x1", "Renamed.");
      harness.startSession.mockImplementationOnce(
        () =>
          Effect.fail(
            new ProviderAdapterProcessError({
              provider: "claudeAgent",
              threadId,
              detail: "401 Unauthorized",
            }),
          ) as never,
      );
      const exit = await turn(harness, { id: "c2", text: "Continue.", selection: claude });
      expect(exit._tag).toBe("Failure");
      expect(harness.startSession).toHaveBeenCalledTimes(3);
      const state = await harness.readHandoffState(threadId);
      expect(state?.parked.claudeAgent).toBeDefined();
      // The pre-written marker still promises the history to the next attempt.
      expect(state?.pending).toMatchObject({ targetInstanceId: "claudeAgent" });
    });

    it("keeps the marker when the send fails before reaching the provider", async () => {
      const harness = await claudeConversation();
      harness.sendTurn.mockImplementationOnce(
        () =>
          Effect.fail(
            new ProviderAdapterRequestError({
              provider: "codex",
              method: "turn/start",
              detail: "not connected",
              deliveryCertainty: "not_sent",
            }),
          ) as never,
      );
      expect((await turn(harness, { id: "x1", text: "First try.", selection: codex }))._tag).toBe(
        "Failure",
      );
      expect((await harness.readHandoffState(threadId))?.pending).toMatchObject({
        targetInstanceId: "codex",
      });
      expect((await turn(harness, { id: "x2", text: "Second try.", selection: codex }))._tag).toBe(
        "Success",
      );
      expect(sentInput(harness, 2)).toContain("Remember: always indent with tabs.");
      expect((await harness.readHandoffState(threadId))?.pending).toBeNull();
    });

    it("refuses a switch before touching the source while an approval is open", async () => {
      const harness = await claudeConversation();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe("open-approval"),
          threadId,
          activity: {
            id: EventId.makeUnsafe("open-approval"),
            tone: "approval",
            kind: "approval.requested",
            summary: "Command approval requested",
            payload: { requestId: "approval-1", requestKind: "command" },
            turnId: null,
            createdAt: nextAt(),
          },
          createdAt: nextAt(),
        }),
      );
      const exit = await turn(harness, { id: "x1", text: "Switch now.", selection: codex });
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(Cause.squash(exit.cause)).toMatchObject({ certainty: "not_sent", retryable: true });
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(await harness.readHandoffState(threadId)).toBeNull();
    });

    it("refuses a switch started by a native command", async () => {
      const harness = await claudeConversation();
      const exit = await turn(harness, { id: "x1", text: "/compact", selection: codex });
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(Cause.squash(exit.cause)).toMatchObject({ certainty: "not_sent", retryable: false });
      expect(harness.startSession).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        "a provider operation is running",
        (sql: SqlClient.SqlClient) =>
          sql`INSERT INTO native_operations (operation_id, thread_id, generation, state, record_json, created_at, updated_at)
            VALUES ('op-1', ${threadId}, 1, 'running', '{}', ${nextAt()}, ${nextAt()})`,
        true,
      ],
      [
        "a rewind is in progress",
        (sql: SqlClient.SqlClient) =>
          sql`INSERT INTO rewind_operations (operation_id, thread_id, target_message_id, provider_session_id, mode, expected_revision, state, relative_count, retained_count, boundary_json, draft_json, created_at, updated_at)
            VALUES ('rw-1', ${threadId}, 'message-c1', 's', 'conversation', 1, 'prepared', 0, 0, '{}', '{}', ${nextAt()}, ${nextAt()})`,
        true,
      ],
    ])("refuses a switch while %s", async (_label, seed, retryable) => {
      const harness = await claudeConversation();
      await harness.withSql(seed);
      const exit = await turn(harness, { id: "x1", text: "Switch now.", selection: codex });
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(Cause.squash(exit.cause)).toMatchObject({ certainty: "not_sent", retryable });
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(await harness.readHandoffState(threadId)).toBeNull();
    });

    it("refuses a switch while the provider's goal is still active", async () => {
      const harness = await claudeConversation();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe("native-goal"),
          threadId,
          activity: {
            id: EventId.makeUnsafe("native-goal"),
            tone: "info",
            kind: "native.metadata",
            summary: "Goal",
            payload: { nativeGoal: { status: "active" } },
            turnId: null,
            createdAt: nextAt(),
          },
          createdAt: nextAt(),
        }),
      );
      const exit = await turn(harness, { id: "x1", text: "Switch now.", selection: codex });
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(Cause.squash(exit.cause)).toMatchObject({ certainty: "not_sent", retryable: true });
      expect(harness.startSession).toHaveBeenCalledTimes(1);
    });

    it("refuses a switch to a disabled instance for good", async () => {
      const harness = await claudeConversation();
      const exit = await turn(harness, {
        id: "x1",
        text: "Switch now.",
        selection: {
          instanceId: ProviderInstanceId.makeUnsafe("disabled-codex"),
          model: codex.model,
        },
      });
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(Cause.squash(exit.cause)).toMatchObject({ certainty: "not_sent", retryable: false });
      expect(harness.startSession).toHaveBeenCalledTimes(1);
    });

    it("hands the conversation off on an attachment-only switch", async () => {
      const harness = await claudeConversation();
      const at = nextAt();
      await harness.withSql(
        (sql) =>
          sql`INSERT INTO attachments (attachment_id, thread_id, type, name, mime_type, size_bytes, content_hash, staging_path, final_path, lifecycle, created_at, updated_at)
            VALUES ('shot-1', ${threadId}, 'image', 'shot.png', 'image/png', 10, 'hash', NULL, '/not/resolvable', 'ready', ${at}, ${at})`,
      );
      const exit = await turn(harness, {
        id: "x1",
        text: "",
        selection: codex,
        attachments: [
          { type: "image", id: "shot-1", name: "shot.png", mimeType: "image/png", sizeBytes: 10 },
        ],
      });
      expect(exit._tag).toBe("Success");
      const input = sentInput(harness, 1);
      expect(input.startsWith("<f5-context-handoff v1>")).toBe(true);
      expect(input).toContain("Remember: always indent with tabs.");
      expect(input.endsWith("</f5-context-handoff>")).toBe(true);
      expect((await harness.readHandoffState(threadId))?.pending).toBeNull();
    });

    it("never restores compaction context next to the handoff, which carries the summary", async () => {
      const harness = await claudeConversation();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.compacted.record",
          commandId: CommandId.makeUnsafe("summary-compaction"),
          threadId,
          compaction: {
            kind: "summary",
            summary: "EARLIER WORK SUMMARY",
            trigger: "manual",
            estimatedTokens: 100,
            modelContextWindowTokens: 200000,
            createdAt: nextAt(),
            direction: "up_to",
            pivotMessageId: asMessageId("message-c1"),
            fromTurnCount: null,
            toTurnCount: null,
          },
          createdAt: nextAt(),
        }),
      );
      expect((await turn(harness, { id: "x1", text: "Continue.", selection: codex }))._tag).toBe(
        "Success",
      );
      const start = harness.startSession.mock.calls[1]?.[1] as Record<string, unknown>;
      expect(start).not.toHaveProperty("priorWorkSummary");
      expect(start).not.toHaveProperty("preservedTranscriptBefore");
      expect(start).not.toHaveProperty("preservedTranscriptAfter");
      const input = sentInput(harness, 1);
      expect(input.split("EARLIER WORK SUMMARY").length).toBe(2);
      expect(input.split("Continue.").length).toBe(2);
      expect(harness.runOneOffPrompt).not.toHaveBeenCalled();
    });

    it("never switches instances on a selection refresh; the next turn hands off", async () => {
      const harness = await claudeConversation();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe("picker-change"),
          threadId,
          model: "claude-opus-4-6",
          modelSelection: {
            instanceId: ProviderInstanceId.makeUnsafe("claude-alt"),
            model: "claude-opus-4-6",
          },
        }),
      );
      await harness.drain();
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(
        (
          await turn(harness, {
            id: "a1",
            text: "Carry on.",
            selection: {
              instanceId: ProviderInstanceId.makeUnsafe("claude-alt"),
              model: "claude-opus-4-6",
            },
          })
        )._tag,
      ).toBe("Success");
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        providerInstanceId: "claude-alt",
      });
      expect(sentInput(harness, 1)).toContain("Remember: always indent with tabs.");
      expect((await harness.readHandoffState(threadId))?.parked.claudeAgent).toBeDefined();
    });

    it("fails before dispatch when the message leaves no room for the conversation", async () => {
      const harness = await claudeConversation();
      const exit = await turn(harness, {
        id: "x1",
        text: "q".repeat(119_950),
        selection: codex,
      });
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(Cause.squash(exit.cause)).toMatchObject({ certainty: "not_sent", retryable: false });
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect((await harness.readHandoffState(threadId))?.pending).toMatchObject({
        targetInstanceId: "codex",
      });
    });

    describe("through durable delivery", () => {
      const notConnected = () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "turn/start",
            detail: "not connected",
            deliveryCertainty: "not_sent",
          }),
        ) as never;

      it("resends identical bytes on retry and clears the marker with the receipt", async () => {
        const harness = await claudeConversation(true);
        harness.sendTurn.mockImplementationOnce(notConnected);
        const first = await commit(harness, {
          id: "x1",
          text: "What did I ask?",
          selection: codex,
        });
        expect((await deliverDurably(harness, first))._tag).toBe("Failure");
        const stored = await storedHandoff(harness, "x1");
        expect(stored).toMatchObject({ disposition: "consumed", effectiveMode: "full" });
        expect((await harness.readHandoffState(threadId))?.pending?.id).toBe(stored?.id);

        expect((await deliverDurably(harness, first))._tag).toBe("Success");
        expect(sentInput(harness, 2)).toBe(sentInput(harness, 1));
        expect(sentInput(harness, 2)).toContain("Remember: always indent with tabs.");
        // markAccepted settles the marker in the receipt transaction.
        expect((await harness.readHandoffState(threadId))?.pending).toBeNull();
        expect(await storedHandoff(harness, "x1")).toEqual(stored);

        expect(
          (await turn(harness, { id: "x2", text: "Next.", selection: codex, durable: true }))._tag,
        ).toBe("Success");
        expect(sentInput(harness, 3)).toBe("Next.");
        expect(await storedHandoff(harness, "x2")).toBeNull();
      });

      it("rebuilds a stored delta as a full handoff when the session changed before the retry", async () => {
        const harness = await claudeConversation(true);
        await turn(harness, {
          id: "x1",
          text: "Rename the helper.",
          selection: codex,
          durable: true,
        });
        await assistant(harness, "x1", "Renamed helper to formatRow.");
        harness.sendTurn.mockImplementationOnce(notConnected);
        const back = await commit(harness, { id: "c2", text: "Continue.", selection: claude });
        expect((await deliverDurably(harness, back))._tag).toBe("Failure");
        expect(await storedHandoff(harness, "c2")).toMatchObject({ effectiveMode: "delta" });

        // The resumed session is lost before the retry; a fresh one starts without it.
        harness.removeLiveSession(threadId);
        harness.upsertBinding({
          threadId,
          provider: "claudeAgent",
          providerInstanceId: claude.instanceId,
          resumeCursor: null,
        });
        expect((await deliverDurably(harness, back))._tag).toBe("Success");
        const retried = sentInput(harness, 3);
        expect(retried).toContain("handled by another agent (Codex");
        expect(retried).toContain("Remember: always indent with tabs.");
        expect(retried).toContain("Rename the helper.");
        expect(await storedHandoff(harness, "c2")).toMatchObject({ effectiveMode: "full" });
        expect((await harness.readHandoffState(threadId))?.pending).toBeNull();
        expect(
          (await activities(harness)).some(
            (activity) => activity.summary === "Session context reset",
          ),
        ).toBe(false);
      });

      it("falls back to a full handoff when the provider rejects the resume at send time", async () => {
        const harness = await claudeConversation(true);
        await turn(harness, {
          id: "x1",
          text: "Rename the helper.",
          selection: codex,
          durable: true,
        });
        await assistant(harness, "x1", "Renamed.");
        harness.sendTurn.mockImplementationOnce(
          () =>
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "claudeAgent",
                method: "turn/start",
                detail:
                  "Claude could not load the saved conversation, so this message was not sent.",
                deliveryCertainty: "not_sent",
                deliveryRetryable: false,
              }),
            ) as never,
        );
        const back = await commit(harness, { id: "c2", text: "Continue.", selection: claude });
        const failed = await deliverDurably(harness, back);
        expect(failed._tag).toBe("Failure");
        if (failed._tag === "Failure")
          expect(Cause.squash(failed.cause)).toMatchObject({
            certainty: "not_sent",
            retryable: true,
          });
        const state = await harness.readHandoffState(threadId);
        expect(state?.pending).toMatchObject({ mode: "full", targetInstanceId: "claudeAgent" });
        expect(state?.parked.claudeAgent).toBeUndefined();
        expect(harness.getBinding(threadId)?.resumeCursor).toBeNull();

        const starts = harness.startSession.mock.calls.length;
        expect((await deliverDurably(harness, back))._tag).toBe("Success");
        expect(harness.startSession.mock.calls[starts]?.[1]).not.toHaveProperty("resumeCursor");
        const retried = sentInput(harness, 3);
        expect(retried).toContain("handled by another agent (Codex");
        expect(retried).toContain("Remember: always indent with tabs.");
        expect((await harness.readHandoffState(threadId))?.pending).toBeNull();
        // The retry starts a session that carries the handoff: no false context-reset
        // warning, and no second summary of the conversation.
        expect(
          (await activities(harness)).some(
            (activity) => activity.summary === "Session context reset",
          ),
        ).toBe(false);
        expect(harness.runOneOffPrompt).not.toHaveBeenCalled();
        // The session that could not resume is recorded for cleanup with the thread.
        expect(
          (await harness.readHandoffState(threadId))?.retired.some(
            (session) => session.provider === "claudeAgent",
          ),
        ).toBe(true);
      });
    });
  });

  it("resumes an idle app thread's session in its workspace without a turn, and refuses archived threads", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.makeUnsafe("thread-1");
    const at = new Date().toISOString();
    const setSession = (status: "stopped" | "ready", providerName: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe(`cmd-app-session-${status}-${providerName}`),
          threadId,
          session: {
            threadId,
            status,
            providerName,
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: at,
          },
          createdAt: at,
        }),
      );
    const resume = (provider: string) =>
      Effect.runPromise(harness.reactor.resumeSessionForApps({ threadId, provider }));
    await setSession("stopped", "cursor");
    await expect(resume("cursor")).rejects.toThrow("earlier provider session");
    expect(harness.startSession).not.toHaveBeenCalled();

    // A saved `ready` session with no live provider (after a server restart) is resumed.
    await setSession("ready", "codex");
    expect(harness.runtimeSessions).toHaveLength(0);
    await resume("codex");
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({ cwd: harness.workspaceRoot });
    expect(harness.sendTurn).not.toHaveBeenCalled();
    // Live now: nothing starts again.
    await resume("codex");
    expect(harness.startSession).toHaveBeenCalledTimes(1);

    // An app captured on another app-capable provider never starts this session.
    await expect(resume("claudeAgent")).rejects.toThrow("earlier provider session");

    // Start failures reach the untrusted app only as a fixed message.
    harness.runtimeSessions.splice(0);
    harness.startSession.mockImplementationOnce(
      (_: unknown, __: unknown) =>
        Effect.fail(new Error("spawn failed in /Users/someone/secret-worktree")) as never,
    );
    const failure = await resume("codex").catch((error: unknown) => error);
    expect(String(failure)).toContain("could not be resumed. Send a message to reconnect.");
    expect(String(failure)).not.toContain("secret-worktree");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.makeUnsafe("cmd-app-session-archive"),
        threadId,
        createdAt: at,
      }),
    );
    await expect(resume("codex")).rejects.toThrow("This thread is unavailable.");
  });
});
