import { stoppedWorkflowTurn } from "../testUtils/stoppedWorkflowTurn.ts";
import { createHash } from "node:crypto";
import { WorkflowCompletionRuntime } from "./WorkflowCompletionRuntime.ts";
import { OrchestrationCommandInvariantError } from "../Errors.ts";
import type { WorkflowLaunch } from "../../persistence/Layers/WorkflowBackgroundWork.ts";
import {
  CheckpointDiffQuery,
  type CheckpointDiffQueryShape,
} from "../../checkpointing/Services/CheckpointDiffQuery.ts";
import { CheckpointInvariantError } from "../../checkpointing/Errors.ts";
import { truncatePatchAtFileBoundary } from "../../git/patchTruncation.ts";

import { applyArchiveTestCommand } from "../workflowArchive.testUtils.ts";
import {
  CheckpointRef,
  CommandId,
  defaultInstanceIdForDriver,
  EventId,
  MessageId,
  OrchestrationProposedPlanId,
  PlanningWorkflowId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type PlanningWorkflow,
  type ServerProvider,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Deferred,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Queue,
  Scope,
  Stream,
} from "effect";
import {
  ProjectionTurnRepository,
  type ProjectionTurnRepositoryShape,
} from "../../persistence/Services/ProjectionTurns.ts";
import { summarizePlanningWorkflow } from "@t3tools/shared/workflowSummary";
import { buildPlaceholderBranchName } from "@t3tools/shared/branchNaming";
import {
  OrchestrationCommandReceiptRepository,
  type OrchestrationCommandReceiptRepositoryShape,
} from "../../persistence/Services/OrchestrationCommandReceipts.ts";

import { ServerConfig, type ServerConfigShape } from "../../config.ts";
import { GitCommandError, TextGenerationError } from "../../git/Errors.ts";
import { GitCore, type GitCoreShape } from "../../git/Services/GitCore.ts";
import { TextGeneration, type TextGenerationShape } from "../../git/Services/TextGeneration.ts";
import {
  ProviderRegistry,
  type ProviderRegistryShape,
} from "../../provider/Services/ProviderRegistry.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderTurnDeliveryRepository,
  type ProviderTurnDelivery,
  type ProviderTurnDeliveryRepositoryShape,
} from "../Services/ProviderTurnDeliveryRepository.ts";
import {
  ProviderTurnDeliveryWorker,
  type ProviderTurnDeliveryOutcome,
  type ProviderTurnDeliveryWorkerShape,
} from "../Services/ProviderTurnDeliveryWorker.ts";
import { WorkflowService } from "../Services/WorkflowService.ts";
import {
  CompactionService,
  type CompactionServiceShape,
  type WorkflowCompactionOutcome,
} from "../Services/CompactionService.ts";
import {
  markDocumentMergeDrafted,
  markReaderRunning,
  markReaderSaved,
  markPolishRequested,
  markReaderPassError,
} from "../documentReaderPass.ts";
import {
  reviewFeedbackForPinnedTurn,
  WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT,
} from "../workflowSharedUtils.ts";
import {
  prepareCondenseTurn,
  prepareRevisionTurn,
  WorkflowServiceLive,
  workflowPlanMergeChars,
  workflowPlanMergeFit,
} from "./WorkflowService.ts";
import {
  markBranchCondensing,
  markMergeStarted,
  workflowPlanEvenShare,
  workflowPlanMergeRoom,
  workflowPlanSoftTarget,
} from "../workflowEngine/PlanningWorkflowTransitions.ts";

const NOW = "2026-03-26T12:00:00.000Z";

function claudeProvider(models: ReadonlyArray<string>): ServerProvider {
  const driver = ProviderDriverKind.make("claudeAgent");
  return {
    instanceId: defaultInstanceIdForDriver(driver),
    driver,
    enabled: true,
    installed: true,
    version: models.includes("claude-opus-5-5")
      ? "2.1.280"
      : models.includes("claude-opus-5")
        ? "2.1.220"
        : "2.1.219",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: NOW,
    models: models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

function makeThread(
  overrides: Partial<OrchestrationReadModel["threads"][number]>,
): OrchestrationReadModel["threads"][number] {
  return {
    id: ThreadId.makeUnsafe("thread-1"),
    projectId: ProjectId.makeUnsafe("project-1"),
    title: "Thread",
    model: "gpt-5-codex",
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    archivedAt: null,
    createdAt: NOW,
    lastInteractionAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
    estimatedContextTokens: null,
    messages: [],
    proposedPlans: [],
    tasks: [],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    activities: [],
    ...overrides,
    checkpoints: overrides.checkpoints ?? [],
    compaction: overrides.compaction ?? null,
    session: overrides.session ?? null,
  };
}

function makeWorkflow(overrides: Partial<PlanningWorkflow> = {}): PlanningWorkflow {
  return {
    id: PlanningWorkflowId.makeUnsafe("workflow-1"),
    projectId: ProjectId.makeUnsafe("project-1"),
    title: "Workflow",
    slug: "workflow",
    requirementPrompt: "Implement the plan",
    plansDirectory: "plans",
    selfReviewEnabled: true,
    branchA: {
      branchId: "a",
      authorSlot: { provider: "codex", model: "gpt-5-codex" },
      authorThreadId: ThreadId.makeUnsafe("author-a"),
      planFilePath: null,
      planTurnId: null,
      revisionTurnId: null,
      reviews: [],
      status: "revised",
      error: null,
      errorStage: null,
      retryCount: 0,
      lastRetryAt: null,
      updatedAt: NOW,
    },
    branchB: {
      branchId: "b",
      authorSlot: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
      authorThreadId: ThreadId.makeUnsafe("author-b"),
      planFilePath: null,
      planTurnId: null,
      revisionTurnId: null,
      reviews: [],
      status: "revised",
      error: null,
      errorStage: null,
      retryCount: 0,
      lastRetryAt: null,
      updatedAt: NOW,
    },
    merge: {
      mergeSlot: { provider: "codex", model: "gpt-5-codex" },
      threadId: ThreadId.makeUnsafe("merge-thread"),
      outputFilePath: "plans/workflow-merged.md",
      turnId: "merge-turn",
      approvedPlanId: "approved-plan",
      status: "manual_review",
      error: null,
      updatedAt: NOW,
    },
    implementation: null,
    totalCostUsd: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeImplementation(
  overrides: Partial<NonNullable<PlanningWorkflow["implementation"]>> = {},
): NonNullable<PlanningWorkflow["implementation"]> {
  return {
    implementationSlot: { provider: "codex", model: "gpt-5-codex" },
    threadId: ThreadId.makeUnsafe("implementation-thread"),
    implementationTurnId: null,
    revisionTurnId: null,
    codeReviewEnabled: true,
    codeReviews: [],
    status: "implementing",
    error: null,
    retryCount: 0,
    lastRetryAt: null,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeReadModel(input: {
  workflow?: PlanningWorkflow;
  threads?: OrchestrationReadModel["threads"];
}): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: NOW,
    projects: [
      {
        id: ProjectId.makeUnsafe("project-1"),
        title: "Project",
        workspaceRoot: "/tmp/project",
        defaultModel: "gpt-5-codex",
        scripts: [],
        memories: [],
        createdAt: NOW,
        updatedAt: NOW,
        deletedAt: null,
      },
    ],
    planningWorkflows: input.workflow ? [input.workflow] : [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
    threads: input.threads ?? [],
  };
}

function makeEvent(
  type: OrchestrationEvent["type"],
  payload: OrchestrationEvent["payload"],
  occurredAt = NOW,
): OrchestrationEvent {
  return {
    sequence: 1,
    eventId: EventId.makeUnsafe(`event-${type}`),
    type,
    aggregateKind: "thread",
    aggregateId: "threadId" in payload ? payload.threadId : ThreadId.makeUnsafe("aggregate-thread"),
    occurredAt,
    commandId: CommandId.makeUnsafe(`command-${type}`),
    causationEventId: null,
    correlationId: CommandId.makeUnsafe(`command-${type}`),
    metadata: {},
    payload,
  } as OrchestrationEvent;
}

function lastWorkflowUpsert(dispatched: OrchestrationCommand[]) {
  const upserts = dispatched.filter(
    (command): command is Extract<OrchestrationCommand, { type: "project.workflow.upsert" }> =>
      command.type === "project.workflow.upsert",
  );
  return upserts.at(-1) ?? null;
}

function turnStartsForThread(dispatched: OrchestrationCommand[], threadId: ThreadId) {
  return dispatched.filter(
    (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
      command.type === "thread.turn.start" && command.threadId === threadId,
  );
}

function makeProviderTurnDelivery(
  threadId: ThreadId,
  state: ProviderTurnDelivery["state"],
): ProviderTurnDelivery {
  return {
    deliveryId: CommandId.makeUnsafe(`delivery-${threadId}`),
    threadId,
    commandId: CommandId.makeUnsafe(`delivery-command-${threadId}`),
    messageId: MessageId.makeUnsafe(`delivery-message-${threadId}`),
    state,
    providerTurnId: null,
    attempt: 1,
    preSendTurnIds: [],
    event: makeEvent("thread.turn-start-requested", {
      threadId,
      turnId: TurnId.makeUnsafe(`pending-${threadId}`),
      messageId: MessageId.makeUnsafe(`delivery-message-${threadId}`),
      requestedAt: NOW,
    } as never),
    errorCode: "transport_error",
    errorDetail: "Timed out waiting for thread/start.",
    certainty: "unknown",
    notBefore: null,
    createdAt: NOW,
    updatedAt: NOW,
    outcomeProjectedAt: null,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function applyWorkflowCommandToSnapshot(
  snapshot: OrchestrationReadModel,
  command: OrchestrationCommand,
): OrchestrationReadModel {
  switch (command.type) {
    case "project.workflow.archive":
    case "project.workflow.unarchive":
      return applyArchiveTestCommand(snapshot, command).model;
    case "thread.create":
      return {
        ...snapshot,
        threads: snapshot.threads.some((thread) => thread.id === command.threadId)
          ? snapshot.threads.map((thread) =>
              thread.id === command.threadId
                ? makeThread({
                    ...thread,
                    id: command.threadId,
                    projectId: command.projectId,
                    title: command.title,
                    model: command.model,
                    runtimeMode: command.runtimeMode,
                    interactionMode: command.interactionMode,
                    branch: command.branch,
                    worktreePath: command.worktreePath,
                    updatedAt: command.createdAt,
                    lastInteractionAt: command.createdAt,
                  })
                : thread,
            )
          : [
              ...snapshot.threads,
              makeThread({
                id: command.threadId,
                projectId: command.projectId,
                title: command.title,
                model: command.model,
                runtimeMode: command.runtimeMode,
                interactionMode: command.interactionMode,
                branch: command.branch,
                worktreePath: command.worktreePath,
                createdAt: command.createdAt,
                updatedAt: command.createdAt,
                lastInteractionAt: command.createdAt,
              }),
            ],
        updatedAt: command.createdAt,
      };

    case "thread.proposed-plan.upsert":
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === command.threadId
            ? {
                ...thread,
                proposedPlans: thread.proposedPlans.some(
                  (plan) => plan.id === command.proposedPlan.id,
                )
                  ? thread.proposedPlans.map((plan) =>
                      plan.id === command.proposedPlan.id ? command.proposedPlan : plan,
                    )
                  : [...thread.proposedPlans, command.proposedPlan],
                updatedAt: command.createdAt,
                lastInteractionAt: command.createdAt,
              }
            : thread,
        ),
        updatedAt: command.createdAt,
      };

    case "project.workflow.create": {
      const workflow: PlanningWorkflow = {
        id: command.workflowId,
        projectId: command.projectId,
        title: command.title,
        slug: command.slug,
        requirementPrompt: command.requirementPrompt,
        plansDirectory: command.plansDirectory,
        selfReviewEnabled: command.selfReviewEnabled,
        templateId: command.templateId,
        templateVersion: command.templateVersion,
        documentType: command.documentType ?? null,
        readerReviewEnabled: command.readerReviewEnabled ?? false,
        readerPersona: command.readerPersona ?? null,
        readerSlot: command.readerSlot ?? null,
        readerPass: null,
        branchA: {
          branchId: "a",
          authorSlot: command.branchA,
          authorThreadId: command.authorThreadIdA,
          planFilePath: null,
          planTurnId: null,
          revisionTurnId: null,
          reviews: [],
          status: "pending",
          error: null,
          errorStage: null,
          retryCount: 0,
          lastRetryAt: null,
          updatedAt: command.createdAt,
        },
        branchB: {
          branchId: "b",
          authorSlot: command.branchB,
          authorThreadId: command.authorThreadIdB,
          planFilePath: null,
          planTurnId: null,
          revisionTurnId: null,
          reviews: [],
          status: "pending",
          error: null,
          errorStage: null,
          retryCount: 0,
          lastRetryAt: null,
          updatedAt: command.createdAt,
        },
        merge: {
          mergeSlot: command.merge,
          threadId: null,
          outputFilePath: null,
          turnId: null,
          approvedPlanId: null,
          status: "not_started",
          error: null,
          updatedAt: command.createdAt,
        },
        implementation: null,
        totalCostUsd: 0,
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
        archivedAt: null,
        deletedAt: null,
      };
      return {
        ...snapshot,
        planningWorkflows: [...snapshot.planningWorkflows, workflow],
        updatedAt: command.createdAt,
      };
    }

    case "project.workflow.upsert":
      return {
        ...snapshot,
        planningWorkflows: snapshot.planningWorkflows.some(
          (workflow) => workflow.id === command.workflow.id,
        )
          ? snapshot.planningWorkflows.map((workflow) =>
              workflow.id === command.workflow.id ? command.workflow : workflow,
            )
          : [...snapshot.planningWorkflows, command.workflow],
        updatedAt: command.createdAt,
      };

    case "project.workflow.delete":
      return {
        ...snapshot,
        planningWorkflows: snapshot.planningWorkflows.map((workflow) =>
          workflow.id === command.workflowId
            ? {
                ...workflow,
                deletedAt: command.createdAt,
                updatedAt: command.createdAt,
              }
            : workflow,
        ),
        updatedAt: command.createdAt,
      };

    default:
      return snapshot;
  }
}

function applyWorkflowEventToSnapshot(
  snapshot: OrchestrationReadModel,
  event: OrchestrationEvent,
): OrchestrationReadModel {
  switch (event.type) {
    case "thread.session-set":
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === event.payload.threadId
            ? {
                ...thread,
                session: event.payload.session,
                updatedAt: event.occurredAt,
              }
            : thread,
        ),
        updatedAt: event.occurredAt,
      };

    case "thread.proposed-plan-upserted":
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === event.payload.threadId
            ? {
                ...thread,
                proposedPlans: thread.proposedPlans.some(
                  (plan) => plan.id === event.payload.proposedPlan.id,
                )
                  ? thread.proposedPlans.map((plan) =>
                      plan.id === event.payload.proposedPlan.id ? event.payload.proposedPlan : plan,
                    )
                  : [...thread.proposedPlans, event.payload.proposedPlan],
                updatedAt: event.occurredAt,
                lastInteractionAt: event.occurredAt,
              }
            : thread,
        ),
        updatedAt: event.occurredAt,
      };

    case "thread.turn-diff-completed":
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === event.payload.threadId && thread.latestTurn?.turnId === event.payload.turnId
            ? {
                ...thread,
                latestTurn: {
                  ...thread.latestTurn,
                  state: event.payload.status === "error" ? "error" : "completed",
                  completedAt: event.payload.completedAt,
                  assistantMessageId:
                    event.payload.assistantMessageId ?? thread.latestTurn.assistantMessageId,
                },
                updatedAt: event.occurredAt,
                lastInteractionAt: event.occurredAt,
              }
            : thread,
        ),
        updatedAt: event.occurredAt,
      };

    case "thread.turn-processing-quiesced":
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === event.payload.threadId && thread.latestTurn?.turnId === event.payload.turnId
            ? {
                ...thread,
                latestTurn: {
                  ...thread.latestTurn,
                  processingQuiescedAt: event.payload.processingQuiescedAt,
                },
                updatedAt: event.occurredAt,
              }
            : thread,
        ),
        updatedAt: event.occurredAt,
      };

    default:
      return snapshot;
  }
}

async function createHarness(
  initialSnapshot: OrchestrationReadModel,
  options?: {
    readonly launches?: () => readonly WorkflowLaunch[];
    readonly blocked?: () => boolean;
    readonly incomplete?: () => boolean;
    readonly canceled?: () => boolean;
    readonly resumes?: () => {
      turnId: TurnId;
      commandId: string;
      human: number;
      available: string[];
    }[];
    readonly continuations?: () => { turnId: TurnId; source: TurnId }[];
    readonly enqueue?: (command: import("@t3tools/contracts").ThreadTurnStartCommand) => void;
    readonly getProviders?: () => ReadonlyArray<ServerProvider>;
    readonly recheckDelivery?: ProviderTurnDeliveryWorkerShape["recheck"];
    readonly retryDelivery?: ProviderTurnDeliveryWorkerShape["retry"];
    readonly getRevisionDelivery?: ProviderTurnDeliveryRepositoryShape["getByCommandId"];
    readonly getProjectedTurn?: ProjectionTurnRepositoryShape["getByTurnId"];
    readonly latestDelivery?: ProviderTurnDelivery;
    readonly getLatestDelivery?: ProviderTurnDeliveryRepositoryShape["getLatestByThread"];
    readonly reviewPatch?: CheckpointDiffQueryShape["getImplementationReviewPatch"];
    readonly getCommandReceipt?: OrchestrationCommandReceiptRepositoryShape["getByCommandId"];
    readonly requestSummary?: CompactionServiceShape["requestSummary"];
    readonly readEvents?: OrchestrationEngineShape["readEvents"];
    readonly dispatchDefect?: (command: OrchestrationCommand) => Error | null;
    readonly checkoutBranch?: string | null;
    readonly checkoutError?: string;
    readonly verifyCheckoutRename?: NonNullable<GitCoreShape["wasWorktreeBranchRenamed"]>;
  },
) {
  let snapshot = initialSnapshot;
  let projectionSnapshotsFailing = false;
  let projectionSnapshotCallCount = 0;
  const dispatched: OrchestrationCommand[] = [];
  const acceptedCommandIds = new Set<string>();
  const queue = await Effect.runPromise(Queue.unbounded<OrchestrationEvent>());
  const outcomes = await Effect.runPromise(Queue.unbounded<ProviderTurnDeliveryOutcome>());
  const changes = await Effect.runPromise(Queue.unbounded<ThreadId>());
  const generateThreadTitle = vi.fn<TextGenerationShape["generateThreadTitle"]>(() =>
    Effect.fail(
      new TextGenerationError({
        operation: "generateThreadTitle",
        detail: "disabled in WorkflowService test harness",
      }),
    ),
  );

  const createWorktree = vi.fn<GitCoreShape["createWorktree"]>((input) =>
    Effect.succeed({
      worktree: {
        path: input.path ?? `${input.cwd}/.f5/worktrees/${input.newBranch ?? "worktree"}`,
        branch: input.newBranch ?? "mocked-worktree-branch",
      },
    }),
  );
  const serverConfig = {
    mode: "web",
    port: 0,
    host: undefined,
    cwd: "/tmp/workflow-service",
    baseDir: "/tmp/f5-workflow",
    stateDir: "/tmp/f5-workflow/userdata",
    dbPath: "/tmp/f5-workflow/userdata/state.sqlite",
    keybindingsConfigPath: "/tmp/f5-workflow/userdata/keybindings.json",
    worktreesDir: "/tmp/f5-workflow/worktrees",
    attachmentsDir: "/tmp/f5-workflow/userdata/attachments",
    logsDir: "/tmp/f5-workflow/userdata/logs",
    serverLogPath: "/tmp/f5-workflow/userdata/logs/server.log",
    providerLogsDir: "/tmp/f5-workflow/userdata/logs/provider",
    providerEventLogPath: "/tmp/f5-workflow/userdata/logs/provider/events.log",
    terminalLogsDir: "/tmp/f5-workflow/userdata/logs/terminals",
    staticDir: undefined,
    devUrl: undefined,
    noBrowser: true,
    authToken: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    observabilityEnabled: false,
    acpHardeningEnabled: false,
  } satisfies ServerConfigShape;

  const getReadModel = vi.fn(() => Effect.succeed(snapshot));
  const engine: OrchestrationEngineShape = {
    getReadModel,
    readEvents: options?.readEvents ?? (() => Stream.empty),
    dispatch: (command, guard) =>
      Effect.gen(function* () {
        if (guard && (!guard(snapshot) || (guard.inTransaction && !(yield* guard.inTransaction)))) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The action is no longer current.",
          });
        }
        if (acceptedCommandIds.has(command.commandId)) {
          return { sequence: dispatched.length };
        }
        const defect = options?.dispatchDefect?.(command) ?? null;
        if (defect) {
          throw defect;
        }
        acceptedCommandIds.add(command.commandId);
        dispatched.push(command);
        snapshot = applyWorkflowCommandToSnapshot(snapshot, command);
        return { sequence: dispatched.length };
      }),
    acquireMaintenanceLock: () => Scope.make("sequential"),
    streamDomainEvents: Stream.fromQueue(queue),
  };

  const runtime = ManagedRuntime.make(
    WorkflowServiceLive.pipe(
      Layer.provideMerge(
        Layer.succeed(WorkflowCompletionRuntime, {
          changes: Stream.fromQueue(changes),
          inspect: (_id, origins, _after, reviewHead) =>
            Effect.sync(() => {
              const resumes = options?.resumes?.() ?? [];
              const scope = new Set([
                ...origins,
                ...(reviewHead ? resumes.filter((r) => r.human).map((r) => r.turnId) : []),
              ]);
              return {
                launches: (options?.launches?.() ?? []).filter(
                  (t) => t.origin && scope.has(t.origin),
                ),
                continuations: (options?.continuations?.() ?? []).filter((c) =>
                  origins.includes(c.source),
                ),
                resumes,
                blocked: options?.blocked?.() ?? false,
                incomplete: options?.incomplete?.() ?? false,
              };
            }),
          enqueue: (command) => Effect.sync(() => options?.enqueue?.(command)),
          canceled: () => Effect.succeed(options?.canceled?.() ?? false),
        }),
      ),
      Layer.provideMerge(
        options?.reviewPatch
          ? Layer.succeed(CheckpointDiffQuery, {
              getImplementationReviewPatch: options.reviewPatch,
              getTurnDiff: () => Effect.die("unexpected turn diff"),
              getFullThreadDiff: () => Effect.die("unexpected buffered capture"),
            })
          : Layer.empty,
      ),
      Layer.provideMerge(
        options?.getCommandReceipt
          ? Layer.succeed(OrchestrationCommandReceiptRepository, {
              getByCommandId: options.getCommandReceipt,
              upsert: () => Effect.die("unexpected receipt write"),
            })
          : Layer.empty,
      ),
      Layer.provideMerge(
        options?.getProjectedTurn
          ? Layer.succeed(ProjectionTurnRepository, {
              getByTurnId: options.getProjectedTurn,
            } as unknown as ProjectionTurnRepositoryShape)
          : Layer.empty,
      ),
      Layer.provideMerge(
        options?.requestSummary
          ? Layer.succeed(CompactionService, {
              requestSummary: options.requestSummary,
              start: Effect.void,
              drain: Effect.void,
            })
          : Layer.empty,
      ),
      Layer.provideMerge(Layer.succeed(OrchestrationEngineService, engine)),
      Layer.provideMerge(
        Layer.succeed(ProjectionSnapshotQuery, {
          searchThread: () => Effect.die("unused thread search"),
          getSnapshot: () =>
            Effect.suspend(() => {
              projectionSnapshotCallCount += 1;
              return projectionSnapshotsFailing
                ? Effect.die(new Error("Projection snapshot disabled by WorkflowService test."))
                : Effect.succeed(snapshot);
            }),
          getBootstrapSnapshot: () => Effect.succeed(snapshot),
          getStartupSnapshot: () =>
            Effect.succeed({
              snapshot,
              threadTailDetails: null,
            }),
          getRewindDrafts: ({ threadId }) => Effect.succeed({ threadId, drafts: [] }),
          getThreadTailDetails: (input) =>
            Effect.succeed({
              threadId: input.threadId,
              messages: [],
              checkpoints: [],
              activities: [],
              commandExecutions: [],
              proposedPlans: [],
              tasks: [],
              tasksTurnId: null,
              tasksUpdatedAt: null,
              sessionNotes: null,
              threadReferences: [],
              hasOlderMessages: false,
              hasOlderCheckpoints: false,
              hasOlderActivities: false,
              hasOlderCommandExecutions: false,
              oldestLoadedMessageCursor: null,
              oldestLoadedCheckpointTurnCount: null,
              oldestLoadedActivityCursor: null,
              oldestLoadedCommandExecutionCursor: null,
              detailSequence: snapshot.snapshotSequence,
            }),
          getThreadHistoryPage: (input) =>
            Effect.succeed({
              threadId: input.threadId,
              messages: [],
              checkpoints: [],
              activities: [],
              commandExecutions: [],
              hasOlderMessages: false,
              hasOlderCheckpoints: false,
              hasOlderActivities: false,
              hasOlderCommandExecutions: false,
              oldestLoadedMessageCursor: null,
              oldestLoadedCheckpointTurnCount: null,
              oldestLoadedActivityCursor: null,
              oldestLoadedCommandExecutionCursor: null,
              detailSequence: snapshot.snapshotSequence,
            }),
          getThreadDetails: (input) =>
            Effect.succeed({
              threadId: input.threadId,
              messages: [],
              checkpoints: [],
              tasks: [],
              tasksTurnId: null,
              tasksUpdatedAt: null,
              sessionNotes: null,
              threadReferences: [],
              detailSequence: snapshot.snapshotSequence,
            }),
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(TextGeneration, {
          generateCommitMessage: () => Effect.die("unsupported"),
          generatePrContent: () => Effect.die("unsupported"),
          generateBranchName: () => Effect.die("unsupported"),
          generateThreadTitle,
        } as unknown as TextGenerationShape),
      ),
      Layer.provideMerge(
        Layer.succeed(GitCore, {
          allocateWorktreePath: ({ cwd, branch }: { cwd: string; branch: string }) =>
            Effect.succeed(`${cwd}/worktrees/${branch.replaceAll("/", "-")}`),
          branchExists: () => Effect.succeed(false),
          resolveAvailableBranchName: (_cwd: string, branch: string) => Effect.succeed(branch),
          createWorktree,
          wasWorktreeBranchRenamed: options?.verifyCheckoutRename,
          inspectCheckoutIdentity: (path: string) =>
            options?.checkoutBranch === undefined || options.checkoutError
              ? Effect.fail(
                  new GitCommandError({
                    cwd: path,
                    operation: "GitCore.inspectCheckoutIdentity",
                    command: "git rev-parse",
                    detail:
                      options?.checkoutError ??
                      "fatal: not a git repository (or any of the parent directories): .git",
                  }),
                )
              : Effect.succeed({
                  canonicalRoot: path,
                  commonDir: `${path}/.git`,
                  branch: options?.checkoutBranch ?? null,
                }),
        } as unknown as GitCoreShape),
      ),
      Layer.provideMerge(Layer.succeed(ServerConfig, serverConfig)),
      Layer.provideMerge(
        Layer.succeed(ProviderRegistry, {
          getProviders: Effect.sync(() => options?.getProviders?.() ?? []),
          refresh: () => Effect.sync(() => options?.getProviders?.() ?? []),
          refreshInstance: () => Effect.sync(() => options?.getProviders?.() ?? []),
          streamChanges: Stream.empty,
        } satisfies ProviderRegistryShape),
      ),
      Layer.provideMerge(
        Layer.succeed(ProviderTurnDeliveryRepository, {
          getByCommandId: options?.getRevisionDelivery ?? (() => Effect.succeed(null)),
          getLatestByThread:
            options?.getLatestDelivery ?? (() => Effect.succeed(options?.latestDelivery ?? null)),
          getUnresolvedByThread: () => Effect.succeed(null),
        } as unknown as ProviderTurnDeliveryRepositoryShape),
      ),
      Layer.provideMerge(
        Layer.succeed(ProviderTurnDeliveryWorker, {
          start: Effect.void,
          drain: Effect.void,
          outcomes: Stream.fromQueue(outcomes),
          acknowledgeOutcome: () => Effect.void,
          recheck: options?.recheckDelivery ?? (() => Effect.succeed(null)),
          recheckWithReason: () => Effect.die(new Error("Unexpected recheck with reason in test.")),
          retry:
            options?.retryDelivery ??
            (() => Effect.die(new Error("Unexpected provider delivery retry in test."))),
          discard: () => Effect.die(new Error("Unexpected provider delivery discard in test.")),
        } satisfies ProviderTurnDeliveryWorkerShape),
      ),
    ),
  );

  const service = await runtime.runPromise(Effect.service(WorkflowService));
  let closeStartScope: (() => Promise<void>) | null = null;

  return {
    service,
    getReadModel,
    dispatched,
    generateThreadTitle,
    createWorktree,
    getSnapshot() {
      return snapshot;
    },
    getProjectionSnapshotCallCount() {
      return projectionSnapshotCallCount;
    },
    failProjectionSnapshots() {
      projectionSnapshotsFailing = true;
    },
    setSnapshot(nextSnapshot: OrchestrationReadModel) {
      snapshot = nextSnapshot;
    },
    async start() {
      const scope = await Effect.runPromise(Scope.make("sequential"));
      closeStartScope = () => Effect.runPromise(Scope.close(scope, Exit.void));
      await runtime.runPromise(service.start.pipe(Scope.provide(scope)));
    },
    async emit(event: OrchestrationEvent) {
      snapshot = applyWorkflowEventToSnapshot(snapshot, event);
      await Effect.runPromise(Queue.offer(queue, event));
    },
    async emitOutcome(outcome: ProviderTurnDeliveryOutcome) {
      await Effect.runPromise(Queue.offer(outcomes, outcome));
    },
    async backgroundChanged(id: ThreadId) {
      await Effect.runPromise(Queue.offer(changes, id));
    },
    async drain() {
      await runtime.runPromise(service.drain);
    },
    async dispose() {
      if (closeStartScope) {
        await closeStartScope();
      }
      await runtime.dispose();
    },
  };
}

describe("WorkflowService", () => {
  let harness: Awaited<ReturnType<typeof createHarness>> | null = null;

  const stages = ["authoring", "revising", "review", "merge", "reader", "polish"] as const;
  function runningStage(stage: (typeof stages)[number]) {
    const base = makeWorkflow();
    const readerThreadId = ThreadId.makeUnsafe("reader");
    const reviewId = ThreadId.makeUnsafe("review");
    let workflow = base;
    let target = base.branchA.authorThreadId;
    if (stage === "reader" || stage === "polish") {
      const draft = markReaderRunning(
        markDocumentMergeDrafted(documentWorkflow(), {
          turnId: "merge",
          draftPlanId: "plan-merge",
          readerThreadId,
          updatedAt: NOW,
        }),
        NOW,
      );
      workflow =
        stage === "reader"
          ? draft
          : markPolishRequested(
              markReaderSaved(draft, {
                turnId: "reader",
                messageId: "message-reader",
                updatedAt: NOW,
              }),
              NOW,
            );
      target = stage === "reader" ? readerThreadId : base.merge.threadId!;
    } else if (stage === "merge") {
      workflow = makeWorkflow({ merge: { ...base.merge, status: "in_progress" } });
      target = base.merge.threadId!;
    } else if (stage === "review") {
      workflow = makeWorkflow({
        branchA: {
          ...base.branchA,
          status: "reviews_requested",
          reviews: [
            {
              slot: "cross",
              threadId: reviewId,
              status: "running",
              outputFilePath: null,
              error: null,
              retryCount: 0,
              lastRetryAt: null,
              updatedAt: NOW,
            },
          ],
        },
      });
      target = reviewId;
    } else workflow = makeWorkflow({ branchA: { ...base.branchA, status: stage } });
    const stageError = (current: PlanningWorkflow) => {
      if (stage === "reader" || stage === "polish") return current.readerPass?.error;
      if (stage === "merge") return current.merge.error;
      if (stage === "review") return current.branchA.reviews[0]?.error;
      return current.branchA.error;
    };
    return { workflow, target, stageError };
  }

  it.each(stages)("ignores a delayed Stop after a replacement %s dispatch", async (stage) => {
    const { workflow, target, stageError } = runningStage(stage);
    const { thread, payload } = stoppedWorkflowTurn(target, NOW);
    const getLatestDelivery = vi.fn(() =>
      Effect.succeed(makeProviderTurnDelivery(target, "pending")),
    );
    harness = await createHarness(makeReadModel({}), { getLatestDelivery });
    await harness.start();
    harness.setSnapshot(makeReadModel({ workflow, threads: [makeThread(thread)] }));
    await harness.emit(makeEvent("thread.session-set", payload));
    await waitFor(() => getLatestDelivery.mock.calls.length > 0);
    expect(harness.getSnapshot().planningWorkflows[0]).toEqual(workflow);

    // A Stop for the replacement itself must still make the step retryable.
    const replacement = TurnId.makeUnsafe("replacement");
    getLatestDelivery.mockReturnValue(
      Effect.succeed({
        ...makeProviderTurnDelivery(target, "accepted"),
        providerTurnId: replacement,
      }),
    );
    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ ...thread, latestTurn: { ...thread.latestTurn, turnId: replacement } }),
        ],
      }),
    );
    await harness.emit(makeEvent("thread.session-set", { ...payload, settledTurnId: replacement }));
    await waitFor(() => lastWorkflowUpsert(harness!.dispatched) !== null);
    expect(stageError(harness.getSnapshot().planningWorkflows[0]!)).toContain("interrupted");
    expect(
      harness.dispatched.filter((command) => command.type === "project.workflow.upsert"),
    ).toHaveLength(1);
  });

  it.each(stages)("recovers interrupted %s on startup without restarting it", async (stage) => {
    const { workflow, target, stageError } = runningStage(stage);
    const { thread } = stoppedWorkflowTurn(target, NOW);
    const delivery = {
      ...makeProviderTurnDelivery(target, "accepted"),
      providerTurnId: thread.latestTurn.turnId,
    };
    harness = await createHarness(makeReadModel({ workflow, threads: [makeThread(thread)] }), {
      latestDelivery: delivery,
      recheckDelivery: () => Effect.succeed(delivery),
    });
    await harness.start();
    const current = harness.getSnapshot().planningWorkflows[0]!;
    expect(stageError(current)).toContain("interrupted");
    expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(0);
    if (stage === "authoring") {
      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
      expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(1);
    }
  });

  it("leaves a replacement author delivery alone when the previous turn was stopped", async () => {
    const base = makeWorkflow();
    const workflow = makeWorkflow({ branchA: { ...base.branchA, status: "authoring" } });
    const target = workflow.branchA.authorThreadId;
    const { thread } = stoppedWorkflowTurn(target, NOW);
    harness = await createHarness(makeReadModel({ workflow, threads: [makeThread(thread)] }), {
      latestDelivery: {
        ...makeProviderTurnDelivery(target, "accepted"),
        providerTurnId: TurnId.makeUnsafe("replacement"),
        preSendTurnIds: [thread.latestTurn.turnId],
      },
    });
    await harness.start();
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.status).toBe("authoring");
    expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(0);
  });

  it.each(["Feature", "Document"])(
    "makes a stopped %s author retryable without consuming partial output",
    async (type) => {
      harness = await createHarness(makeReadModel({}));
      await harness.start();
      const base = type === "Document" ? documentWorkflow() : makeWorkflow();
      const workflow = makeWorkflow({
        ...base,
        branchA: { ...base.branchA, status: "authoring" },
        merge: { ...base.merge, status: "not_started", threadId: null },
      });
      const { thread, payload } = stoppedWorkflowTurn(workflow.branchA.authorThreadId!, NOW);
      harness.setSnapshot(makeReadModel({ workflow, threads: [makeThread(thread)] }));
      const current = () => harness!.getSnapshot().planningWorkflows[0]!.branchA;
      await harness.emit(makeEvent("thread.session-set", payload));
      await waitFor(() => current().status === "error");
      expect(current().error).toContain("interrupted");
    },
  );

  afterEach(async () => {
    vi.useRealTimers();
    if (harness) {
      await harness.dispose();
    }
    harness = null;
  });

  describe("implementation background work", () => {
    const threadId = ThreadId.makeUnsafe("implementation-thread");
    const commandId = CommandId.makeUnsafe("root-dispatch");
    const root = TurnId.makeUnsafe("render-turn");
    const verify = TurnId.makeUnsafe("verification-turn");
    const final = TurnId.makeUnsafe("final-turn");
    const current = () => harness!.getSnapshot().planningWorkflows[0]!.implementation!;
    const starts = () => harness!.dispatched.filter((c) => c.type === "thread.turn.start");
    const launch = (item: string, origin = root): WorkflowLaunch => ({
      item,
      id: `launch-${item}`,
      origin,
      phase: "local_bash",
      instance: "claudeAgent",
      generation: 1,
      tool: null,
      handling: "native",
      outcome: "active",
      needsResult: 1,
      consumer: null,
      started: 1,
    });
    const thread = (turnId: TurnId, count = 1, text = "Turn output") => {
      const id = MessageId.makeUnsafe(`assistant-${turnId}`);
      return makeThread({
        id: threadId,
        latestTurn: {
          turnId,
          state: "completed",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          processingQuiescedAt: NOW,
          assistantMessageId: id,
        },
        messages: [
          { id, role: "assistant", turnId, text, streaming: false, createdAt: NOW, updatedAt: NOW },
        ],
        checkpoints: [
          {
            turnId,
            checkpointRef: CheckpointRef.makeUnsafe(`refs/checkpoints/${turnId}`),
            checkpointTurnCount: count,
            status: "ready",
            files: [],
            assistantMessageId: id,
            completedAt: NOW,
          },
        ],
      });
    };
    const model = (mode: "review" | "disabled" | "revision", source = thread(root)) => {
      const base = makeWorkflow();
      return makeReadModel({
        workflow: makeWorkflow({
          templateId: "builtin.planning.dual",
          templateVersion: 2,
          additionalBranches: [
            { ...base.branchA, branchId: "c", authorThreadId: ThreadId.makeUnsafe("author-c") },
          ],
          implementation: makeImplementation(
            mode === "revision"
              ? {
                  status: "applying_reviews",
                  revisionAttempt: 1,
                  revisionDispatchCommandId: commandId,
                  implementationTurnId: TurnId.makeUnsafe("original"),
                }
              : {
                  implementationDispatchCommandId: commandId,
                  codeReviewEnabled: mode === "review",
                },
          ),
        }),
        threads: [
          source,
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      });
    };
    const setSource = (source: ReturnType<typeof makeThread>) => {
      const snapshot = harness!.getSnapshot();
      harness!.setSnapshot({
        ...snapshot,
        threads: snapshot.threads.map((t) => (t.id === threadId ? source : t)),
      });
    };
    const accepted = (id: CommandId, providerTurnId: TurnId) => ({
      ...makeProviderTurnDelivery(threadId, "accepted"),
      commandId: id,
      providerTurnId,
    });
    const getRevisionDelivery = (id: CommandId) =>
      Effect.succeed(id === commandId ? accepted(id, root) : null);

    it.each([true, false])(
      "accepts only a verified placeholder rename (verified=%s)",
      async (verified) => {
        const worktreePath = "/tmp/project/worktrees/implementation";
        const branch = "implementation-branch";
        const base = model("disabled", { ...thread(root), branch, worktreePath });
        harness = await createHarness(
          {
            ...base,
            planningWorkflows: base.planningWorkflows.map((w) => ({
              ...w,
              implementation: {
                ...w.implementation!,
                branch: buildPlaceholderBranchName({ sourceText: "implement plan" }),
                worktreePath,
              },
            })),
          },
          {
            getRevisionDelivery,
            readEvents: () =>
              Stream.succeed({
                ...makeEvent("thread.meta-updated", {
                  threadId,
                  branch,
                  worktreePath,
                  updatedAt: NOW,
                }),
                commandId: CommandId.makeUnsafe(
                  verified ? "server:worktree-branch-rename:test" : "manual",
                ),
              } as OrchestrationEvent),
          },
        );
        await harness.start();
        expect(current().status).toBe(verified ? "completed" : "error");
        if (verified) expect(current().branch).toBe(branch);
        else expect(current().error).toContain("checkout changed");
      },
    );

    it("gives an unrelated human answer no authority over a waiting implementation", async () => {
      let completed = false;
      let intervened = false;
      harness = await createHarness(model("disabled"), {
        getRevisionDelivery,
        launches: () => [{ ...launch("render"), outcome: completed ? "completed" : "active" }],
        resumes: () =>
          intervened
            ? [{ turnId: verify, commandId: "question", human: 1, available: ["launch-render"] }]
            : [],
      });
      await harness.start();
      const since = current().completion?.waitingSince;
      completed = true;
      await harness.backgroundChanged(threadId);
      await waitFor(() => current().waitingReason === "results");
      expect(current().completion?.waitingSince).toBe(since);
      intervened = true;
      setSource(thread(verify, 2, "Here is the answer to your question."));
      await harness.backgroundChanged(threadId);
      await harness.drain();
      expect(current().implementationTurnId).toBeNull();
      expect(current().status).toBe("implementing");
      setSource(
        thread(
          verify,
          2,
          'Verified render.\n<workflow_stage>\n{"resolved":["render"]}\n</workflow_stage>',
        ),
      );
      await harness.backgroundChanged(threadId);
      await waitFor(() => current().status === "completed");
      expect(current().implementationTurnId).toBe(verify);
      expect(current().stageDeclarationMessageIds).toEqual(["assistant-verification-turn"]);
    });

    it("allows a later explicit intervention to detach an optional server", async () => {
      let intervened = false;
      harness = await createHarness(model("disabled"), {
        getRevisionDelivery,
        launches: () => [launch("server")],
        resumes: () =>
          intervened ? [{ turnId: verify, commandId: "detach", human: 1, available: [] }] : [],
      });
      await harness.start();
      expect(current().waitingReason).toBe("work");
      intervened = true;
      setSource(
        thread(verify, 2, 'Detached.\n<workflow_stage>\n{"passive":["server"]}\n</workflow_stage>'),
      );
      await harness.backgroundChanged(threadId);
      await waitFor(() => current().status === "completed");
      expect(current().completion?.passive).toEqual(["launch-server"]);
    });

    it.each([
      ["disabled", true, "resume"],
      ["disabled", false, "resume"],
      ["revision", false, "resume"],
      ["revision", false, "usage-resume"],
    ] as const)(
      "defers %s recovery and accepts verified interrupted work (saved=%s, %s)",
      async (mode, saved, resume) => {
        let blocked = false;
        let resumed = false;
        let interrupted = false;
        const options = {
          getRevisionDelivery,
          blocked: () => blocked,
          getProjectedTurn: () =>
            Effect.succeed(
              Option.some({
                ...thread(root).latestTurn!,
                threadId,
                state: "interrupted" as const,
                assistantMessageId: null,
                pendingMessageId: null,
                checkpointTurnCount: null,
                checkpointRef: null,
                checkpointStatus: null,
                checkpointFiles: [],
                processingQuiescedAt: NOW,
              }),
            ),
          launches: () => [
            { ...launch("render"), outcome: interrupted ? "interrupted" : "active" },
          ],
          resumes: () =>
            resumed
              ? [
                  {
                    turnId: verify,
                    commandId:
                      resume === "resume"
                        ? `resume:${threadId}:${root}`
                        : `usage-resume:${threadId}:instance:codex:turn:${root}`,
                    human: 0,
                    available: ["launch-render"],
                  },
                ]
              : [],
        };
        let base = model(mode);
        if (saved) {
          harness = await createHarness(base, options);
          await harness.start();
          base = harness.getSnapshot();
          await harness.dispose();
        }
        const original = thread(root);
        const stopped = {
          ...original,
          latestTurn: { ...original.latestTurn!, state: "interrupted" as const },
          session: {
            threadId,
            status: "stopped" as const,
            providerName: "codex" as const,
            runtimeMode: "full-access" as const,
            activeTurnId: null,
            lastError: null,
            updatedAt: NOW,
          },
        };
        interrupted = blocked = true;
        harness = await createHarness(
          { ...base, threads: base.threads.map((t) => (t.id === threadId ? stopped : t)) },
          options,
        );
        await harness.start();
        expect(current().status).toBe(mode === "revision" ? "applying_reviews" : "implementing");
        blocked = false;
        resumed = true;
        const next = thread(
          verify,
          2,
          'Rebuilt.\n<workflow_stage>\n{"resolved":["render"]}\n</workflow_stage>',
        );
        setSource(next);
        await harness.backgroundChanged(threadId);
        await waitFor(() => current().status === "completed");
        expect(
          mode === "revision" ? current().revisionTurnId : current().implementationTurnId,
        ).toBe(verify);
        expect(starts()).toHaveLength(0);
      },
    );

    it("retries a legacy implementation error on the first request despite an accepted root", async () => {
      const base = model("disabled");
      const workflow = base.planningWorkflows[0]!;
      harness = await createHarness(
        {
          ...base,
          planningWorkflows: [
            {
              ...workflow,
              implementation: {
                ...workflow.implementation!,
                status: "error",
                errorStage: null,
                error: "Session lost",
              },
            },
          ],
        },
        { getRevisionDelivery, recheckDelivery: () => Effect.succeed(accepted(commandId, root)) },
      );
      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
      expect(starts()).toHaveLength(1);
      expect(starts()[0]?.commandId).not.toBe(commandId);
      expect(current().status).toBe("implementing");
    });

    it("replays a persisted retry intent with the original command after a crash before dispatch", async () => {
      const base = model("disabled");
      harness = await createHarness({
        ...base,
        planningWorkflows: base.planningWorkflows.map((w) => ({
          ...w,
          implementation: { ...w.implementation!, retryDispatch: { createdAt: NOW } },
        })),
      });
      await harness.start();
      expect(starts()).toHaveLength(1);
      expect(starts()[0]?.commandId).toBe(commandId);
      expect(starts()[0]?.message.text).toContain("# Approved plan");
      expect(current().implementationTurnId).toBeNull();
    });

    it("drains multiple already settled continuation hops after a queued verification", async () => {
      let command: CommandId | undefined;
      let sent = false;
      harness = await createHarness(model("disabled"), {
        launches: () => [{ ...launch("render"), handling: "workflow", outcome: "completed" }],
        enqueue: (c) => {
          command = c.commandId;
        },
        getRevisionDelivery: (id) =>
          sent && id === command ? Effect.succeed(accepted(id, verify)) : getRevisionDelivery(id),
        continuations: () => (sent ? [{ source: verify, turnId: final }] : []),
        getProjectedTurn: () =>
          Effect.succeed(
            Option.some({
              ...thread(verify).latestTurn!,
              threadId,
              pendingMessageId: null,
              checkpointTurnCount: null,
              checkpointRef: null,
              checkpointStatus: null,
              checkpointFiles: [],
              processingQuiescedAt: NOW,
            }),
          ),
      });
      await harness.start();
      expect(command).toBeDefined();
      sent = true;
      setSource({
        ...thread(final),
        messages: [...thread(verify).messages, ...thread(final).messages],
      });
      await harness.backgroundChanged(threadId);
      await waitFor(() => current().status === "completed");
      expect(current().implementationTurnId).toBe(final);
    });

    it.each(["cancelled", "rejected", "abandoned"] as const)(
      "accepts verification after %s result processing",
      async (reason) => {
        let canceled = false;
        let acknowledged = false;
        harness = await createHarness(model("disabled"), {
          getRevisionDelivery: (id) =>
            id !== commandId && canceled && reason !== "cancelled"
              ? Effect.succeed({
                  ...makeProviderTurnDelivery(threadId, reason),
                  commandId: id,
                  errorDetail: reason,
                })
              : getRevisionDelivery(id),
          canceled: () => canceled,
          resumes: () =>
            acknowledged
              ? [{ turnId: verify, commandId: "repair", human: 1, available: ["launch-render"] }]
              : [],
          launches: () => [{ ...launch("render"), handling: "workflow", outcome: "completed" }],
        });
        await harness.start();
        canceled = true;
        await harness.backgroundChanged(threadId);
        await waitFor(() => current().status === "error");
        expect(current().error).toContain(reason);
        expect(current().completion?.continuation).toBeUndefined();
        acknowledged = true;
        setSource(
          thread(
            verify,
            2,
            'Verified.\n<workflow_stage>\n{"resolved":["render"]}\n</workflow_stage>',
          ),
        );
        await harness.backgroundChanged(threadId);
        await waitFor(() => current().status === "completed");
        expect(current().implementationTurnId).toBe(verify);
      },
    );

    it("surfaces incomplete history before review admission", async () => {
      harness = await createHarness(model("review"), {
        getRevisionDelivery,
        incomplete: () => true,
      });
      await harness.start();
      expect(current().error).toContain("history is incomplete");
      expect(starts()).toHaveLength(0);
    });

    it("does not let a later unrelated turn complete an ambiguous legacy attempt", async () => {
      const later = thread(verify);
      const legacy = model("disabled", {
        ...later,
        messages: [...thread(root).messages, ...later.messages],
      });
      harness = await createHarness(
        {
          ...legacy,
          planningWorkflows: legacy.planningWorkflows.map((w) => ({
            ...w,
            implementation: { ...w.implementation!, implementationDispatchCommandId: null },
          })),
        },
        { launches: () => [launch("render")] },
      );
      await harness.start();
      await harness.backgroundChanged(threadId);
      expect(current()).toMatchObject({ status: "error", errorStage: "implementation" });
      expect(starts()).toHaveLength(0);
    });

    it.each([true, false])(
      "gates a queued human checkpoint without giving it completion authority (render=%s)",
      async (render) => {
        const source = thread(root);
        const later = thread(verify, 2);
        const reviewPatch = vi.fn<CheckpointDiffQueryShape["getImplementationReviewPatch"]>(() =>
          Effect.succeed({
            patchText: "diff --git a/later b/later\n+updated\n",
            fullPatchHash: "b".repeat(64),
            truncated: false,
            truncationReason: null,
          }),
        );
        harness = await createHarness(
          model("review", {
            ...later,
            messages: [...source.messages, ...later.messages],
            checkpoints: [...source.checkpoints, ...later.checkpoints],
          }),
          {
            getRevisionDelivery,
            resumes: () => [{ turnId: verify, commandId: "follow-up", human: 1, available: [] }],
            launches: () => (render ? [launch("follow-up-shell", verify)] : []),
            getProjectedTurn: () =>
              Effect.succeed(
                Option.some({
                  ...source.latestTurn!,
                  threadId,
                  pendingMessageId: null,
                  checkpointTurnCount: 1,
                  checkpointRef: source.checkpoints[0]!.checkpointRef,
                  checkpointStatus: "ready",
                  checkpointFiles: [],
                  processingQuiescedAt: NOW,
                }),
              ),
            reviewPatch,
          },
        );
        await harness.start();
        if (render) {
          expect(current().waitingReason).toBe("work");
          expect(current().implementationTurnId).toBeNull();
          expect(reviewPatch).not.toHaveBeenCalled();
          expect(starts()).toHaveLength(0);
          return;
        }
        expect(current().implementationTurnId).toBe(root);
        expect(reviewPatch).toHaveBeenCalledWith({ threadId, toTurnCount: 2 });
        expect(starts()).toHaveLength(3);
      },
    );

    it("pins the latest consumer when two native results finish in reverse launch order", async () => {
      let finished = false;
      const reviewPatch = vi.fn<CheckpointDiffQueryShape["getImplementationReviewPatch"]>(() =>
        Effect.succeed({
          patchText: "+last verification",
          fullPatchHash: "a".repeat(64),
          truncated: false,
          truncationReason: null,
        }),
      );
      harness = await createHarness(model("review"), {
        getRevisionDelivery,
        reviewPatch,
        launches: () =>
          finished
            ? [
                { ...launch("first"), outcome: "completed", consumer: final, consumerOrder: 3 },
                { ...launch("second"), outcome: "completed", consumer: verify, consumerOrder: 2 },
              ]
            : [launch("first"), launch("second")],
        getProjectedTurn: ({ turnId }) =>
          Effect.succeed(
            Option.some({
              ...thread(turnId).latestTurn!,
              threadId,
              pendingMessageId: null,
              checkpointTurnCount: 2,
              checkpointRef: null,
              checkpointStatus: null,
              checkpointFiles: [],
              processingQuiescedAt: NOW,
            }),
          ),
      });
      await harness.start();
      finished = true;
      setSource({
        ...thread(final, 3),
        messages: [...thread(verify).messages, ...thread(final).messages],
      });
      await harness.backgroundChanged(threadId);
      await waitFor(() => starts().length === 3);
      expect(current().completion?.turns).toEqual([root, verify, final]);
      expect(reviewPatch.mock.calls).toEqual([[{ threadId, toTurnCount: 3 }]]);
    });

    it("retries a stale capture and preserves sibling progress and cost during reviewer admission", async () => {
      const update = (completed?: ThreadId) => {
        const snapshot = harness!.getSnapshot();
        harness!.setSnapshot({
          ...snapshot,
          planningWorkflows: snapshot.planningWorkflows.map((w) => ({
            ...w,
            totalCostUsd: w.totalCostUsd + 1,
            implementation: {
              ...w.implementation!,
              codeReviews: w.implementation!.codeReviews.map((review) =>
                completed && review.threadId === completed
                  ? { ...review, status: "completed" as const }
                  : review,
              ),
            },
          })),
        });
      };
      let captures = 0;
      harness = await createHarness(model("review"), {
        getRevisionDelivery,
        reviewPatch: () =>
          Effect.sync(() => {
            if (++captures === 1) update();
            return {
              patchText: "diff --git a/out b/out\n+verified",
              fullPatchHash: "a".repeat(64),
              truncated: false,
              truncationReason: null,
            };
          }),
        dispatchDefect: (command) => {
          if (command.type === "thread.turn.start" && !starts().length) update(command.threadId);
          return null;
        },
      });
      await harness.start();
      await harness.drain();
      expect(captures).toBe(2);
      expect(starts()).toHaveLength(3);
      expect(harness.getSnapshot().planningWorkflows[0]?.totalCostUsd).toBe(2);
      expect(current().codeReviews.map((r) => r.status)).toEqual([
        "completed",
        "running",
        "running",
      ]);
    });

    it("does not overwrite an archive with a late checkpoint failure", async () => {
      harness = await createHarness(model("review"), {
        getRevisionDelivery,
        reviewPatch: () =>
          Effect.suspend(() => {
            const saved = harness!.getSnapshot();
            harness!.setSnapshot({
              ...saved,
              planningWorkflows: saved.planningWorkflows.map((w) => ({ ...w, archivedAt: NOW })),
            });
            return Effect.fail(
              new CheckpointInvariantError({ operation: "test", detail: "late failure" }),
            );
          }),
      });
      await harness.start();
      await harness.drain();
      expect(harness.getSnapshot().planningWorkflows[0]?.archivedAt).toBe(NOW);
      expect(current().error).toBeNull();
      expect(starts()).toHaveLength(0);
    });

    it.each([false, true])(
      "recaptures a stale review artifact only before delivery (sent=%s)",
      async (sent) => {
        const base = model("review", thread(verify, 2));
        const workflow = base.planningWorkflows[0]!;
        const reviewer = ThreadId.makeUnsafe("reviewer");
        const retry = {
          ...workflow,
          implementation: makeImplementation({
            status: "error",
            errorStage: "review-setup",
            error: "Patch changed",
            implementationTurnId: root,
            implementationDispatchCommandId: commandId,
            reviewArtifact: {
              sourceThreadId: threadId,
              sourceTurnCount: 1,
              patchText: "old",
              fullPatchHash: "old",
              truncated: false,
              truncationReason: null,
              createdAt: NOW,
            },
            codeReviews: [
              {
                reviewerSlot: workflow.branchA.authorSlot,
                reviewerLabel: "Author A",
                threadId: reviewer,
                status: "pending",
                error: null,
                retryCount: 0,
                lastRetryAt: null,
                updatedAt: NOW,
              },
            ],
          }),
        };
        const reviewPatch = vi.fn<CheckpointDiffQueryShape["getImplementationReviewPatch"]>(() =>
          Effect.succeed({
            patchText: "+follow-up",
            fullPatchHash: "a".repeat(64),
            truncated: false,
            truncationReason: null,
          }),
        );
        harness = await createHarness(
          { ...base, planningWorkflows: [retry] },
          {
            getRevisionDelivery,
            reviewPatch,
            getLatestDelivery: (id) =>
              Effect.succeed(
                sent && id === reviewer ? makeProviderTurnDelivery(reviewer, "accepted") : null,
              ),
            resumes: () => [{ turnId: verify, commandId: "follow-up", human: 1, available: [] }],
          },
        );
        await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
        if (sent) {
          expect(current().error).toContain("earlier patch");
          expect(reviewPatch).not.toHaveBeenCalled();
          expect(starts()).toHaveLength(0);
        } else {
          expect(current().reviewArtifact?.sourceTurnCount).toBe(2);
          expect(starts()).toHaveLength(1);
          expect(starts()[0]?.message.text).toContain("+follow-up");
        }
      },
    );

    it("waits for a background render across restart and reviews only the final verified patch once", async () => {
      let tasks = [launch("render"), launch("export")];
      const reviewPatch = vi.fn<CheckpointDiffQueryShape["getImplementationReviewPatch"]>(() =>
        Effect.succeed({
          patchText: "diff --git a/final b/final\n+verified-output\n",
          fullPatchHash: "a".repeat(64),
          truncated: false,
          truncationReason: null,
        }),
      );
      const options = { launches: () => tasks, getRevisionDelivery, reviewPatch };
      const source = thread(root, 1, "Rendering in the background.");
      harness = await createHarness(
        model("review", {
          ...source,
          latestTurn: { ...source.latestTurn!, processingQuiescedAt: null },
        }),
        options,
      );
      await harness.start();
      expect(current().status).toBe("implementing");
      setSource(source);
      await harness.emit(
        makeEvent("thread.turn-processing-quiesced", {
          threadId,
          turnId: root,
          processingQuiescedAt: NOW,
        }),
      );
      await waitFor(() => current().waitingReason === "work");
      const saved = harness.getSnapshot();
      expect(current().implementationTurnId).toBeNull();
      expect(starts()).toHaveLength(0);
      await harness.dispose();
      harness = await createHarness(saved, options);
      await harness.start();
      tasks = tasks.map((t) => ({ ...t, outcome: "completed" }));
      await harness.backgroundChanged(threadId);
      await waitFor(() => current().waitingReason === "results");
      expect(reviewPatch).not.toHaveBeenCalled();
      expect(starts()).toHaveLength(0);
      tasks = [...tasks.map((t) => ({ ...t, consumer: verify })), launch("test", verify)];
      setSource(thread(verify, 2));
      await harness.backgroundChanged(threadId);
      await waitFor(() => current().waitingReason === "work");
      expect(current().completion?.pending).toEqual([{ id: "launch-test", outcome: "active" }]);
      expect(starts()).toHaveLength(0);
      tasks = tasks.map((t) =>
        t.origin === verify ? { ...t, outcome: "completed", consumer: final } : t,
      );
      setSource(thread(final, 3));
      await harness.backgroundChanged(threadId);
      await harness.backgroundChanged(threadId);
      await harness.emit(
        makeEvent("thread.turn-processing-quiesced", {
          threadId,
          turnId: root,
          processingQuiescedAt: NOW,
        }),
      );
      await waitFor(() => starts().length >= 3 || current().status === "error");
      await harness.drain();
      expect(current().error).toBeNull();
      expect(current().implementationTurnId).toBe(final);
      expect(reviewPatch.mock.calls).toEqual([[{ threadId, toTurnCount: 3 }]]);
      expect(starts()).toHaveLength(3);
      expect(new Set(starts().map((c) => c.threadId)).size).toBe(3);
      for (const start of starts()) expect(start.message.text).toContain("verified-output");
    });

    it.each(["disabled", "revision"] as const)(
      "requires an owned result turn for %s",
      async (mode) => {
        let tasks = [launch("render")];
        harness = await createHarness(model(mode), { getRevisionDelivery, launches: () => tasks });
        await harness.start();
        expect(current().status).toBe(mode === "disabled" ? "implementing" : "applying_reviews");
        expect(current().waitingReason).toBe("work");
        tasks = tasks.map((t) => ({ ...t, outcome: "completed" }));
        await harness.backgroundChanged(threadId);
        await waitFor(() => current().waitingReason === "results");
        setSource(thread(final));
        tasks = tasks.map((t) => ({ ...t, consumer: final }));
        await harness.backgroundChanged(threadId);
        await waitFor(() => current().status === "completed");
        expect(
          mode === "disabled" ? current().implementationTurnId : current().revisionTurnId,
        ).toBe(final);
        expect(starts()).toHaveLength(0);
      },
    );

    it("completes synchronously with a detached server, a passive monitor and a previous attempt", async () => {
      const output = 'Done.\n<workflow_stage>\n{"passive":["server"]}\n</workflow_stage>';
      harness = await createHarness(model("disabled", thread(root, 1, output)), {
        getRevisionDelivery,
        launches: () => [
          launch("server"),
          { ...launch("monitor"), phase: "monitor" },
          launch("build", verify),
        ],
      });
      await harness.start();
      expect(current().status).toBe("completed");
      expect(starts()).toHaveLength(0);
    });

    it("discards a review patch when pending work appears during capture", async () => {
      const tasks: WorkflowLaunch[] = [];
      harness = await createHarness(model("review"), {
        getRevisionDelivery,
        launches: () => [...tasks],
        reviewPatch: () =>
          Effect.sync(() => {
            tasks.push(launch("late"));
            return {
              patchText: "stale",
              fullPatchHash: "a".repeat(64),
              truncated: false,
              truncationReason: null,
            };
          }),
      });
      await harness.start();
      await waitFor(() => current().waitingReason === "work");
      expect(current().implementationTurnId).toBeNull();
      expect(current().reviewArtifact).toBeFalsy();
      expect(current().codeReviews).toHaveLength(0);
      expect(starts()).toHaveLength(0);
    });

    it("persists a result submission before admission and retries the original request after failure", async () => {
      const commands: CommandId[] = [];
      harness = await createHarness(model("disabled"), {
        getRevisionDelivery: (id) =>
          Effect.succeed(
            id === commandId
              ? accepted(id, root)
              : commands.includes(id)
                ? accepted(id, verify)
                : null,
          ),
        launches: () => [{ ...launch("build"), handling: "workflow", outcome: "failed" }],
        recheckDelivery: () => Effect.succeed(accepted(commands[0]!, verify)),
        enqueue: (command) => {
          expect(current().completion?.continuation?.commandId).toBe(command.commandId);
          commands.push(command.commandId);
        },
      });
      await harness.start();
      expect(commands).toHaveLength(1);
      const verified = thread(verify);
      const request = { role: "user" as const, streaming: false, createdAt: NOW, updatedAt: NOW };
      setSource({
        ...verified,
        messages: [
          {
            ...request,
            id: accepted(commandId, root).messageId,
            turnId: root,
            text: "Original implementation request",
          },
          {
            ...request,
            id: MessageId.makeUnsafe("process-results"),
            turnId: verify,
            text: "Inspect the build.",
          },
          ...verified.messages,
        ],
      });
      await harness.backgroundChanged(threadId);
      await waitFor(() => current().status === "error");
      expect(current().error).toContain("build");
      expect(current().errorStage).toBe("implementation");
      expect(current().implementationTurnId).toBeNull();
      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: makeWorkflow().id }));
      expect(starts().map((c) => c.message.text)).toEqual(["Original implementation request"]);
      expect(current().implementationDispatchCommandId).not.toBe(commandId);
      expect(current().completion).toBeUndefined();
    });
  });

  function documentWorkflow(overrides: Partial<PlanningWorkflow> = {}) {
    const base = makeWorkflow();
    return makeWorkflow({
      ...base,
      templateId: "builtin.document.dual",
      templateVersion: 2,
      documentType: "rfc",
      readerReviewEnabled: true,
      readerSlot: base.branchB.authorSlot,
      branchA: { ...base.branchA, status: "revised", revisionTurnId: "revision-a" },
      branchB: { ...base.branchB, status: "revised", revisionTurnId: "revision-b" },
      ...overrides,
    });
  }
  const documentMarkdown =
    "# Retry safety\n\n" +
    [
      "Summary",
      "Background",
      "Problem Statement",
      "Goals and Non-Goals",
      "Proposal",
      "Alternatives Considered",
      "Risks and Mitigations",
      "Rollout and Migration",
      "Open Questions",
    ]
      .map((heading) => `## ${heading}\nEvidence and actionable guidance.\n`)
      .join("\n");
  function completedDocumentThread(
    id: ThreadId,
    turn: string,
    markdown: string,
    requestedAt = NOW,
    native = true,
  ) {
    const turnId = TurnId.makeUnsafe(turn);
    const messageId = MessageId.makeUnsafe(`message-${turn}`);
    return makeThread({
      id,
      latestTurn: {
        turnId,
        state: "completed",
        requestedAt,
        startedAt: requestedAt,
        completedAt: requestedAt,
        assistantMessageId: messageId,
      },
      messages: [
        {
          id: messageId,
          role: "assistant",
          text: markdown,
          turnId,
          streaming: false,
          attachments: [],
          createdAt: requestedAt,
          updatedAt: requestedAt,
        },
      ],
      proposedPlans: native
        ? [
            {
              id: `plan-${turn}`,
              turnId,
              planMarkdown: markdown,
              implementedAt: null,
              implementationThreadId: null,
              createdAt: requestedAt,
              updatedAt: requestedAt,
            },
          ]
        : [],
    });
  }
  it.each(["authoring", "revision", "merge"] as const)(
    "retries exhausted %s capture despite an accepted delivery",
    async (stage) => {
      const base = documentWorkflow();
      const mergeId = ThreadId.makeUnsafe("invalid-merge");
      const reviewId = ThreadId.makeUnsafe("review-for-retry");
      const error = "Invalid document: Return a complete document.";
      const failedBranch = {
        ...base.branchA,
        status: "error" as const,
        errorStage: stage === "revision" ? ("revision" as const) : ("authoring" as const),
        error,
        authorFormatRepairAttempts: 1,
        revisionFormatRepairAttempts: 1,
        planTurnId: "original",
        reviews: [
          {
            slot: "cross" as const,
            threadId: reviewId,
            status: "completed" as const,
            outputFilePath: null,
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            pinnedTurnId: "review",
            pinnedAssistantMessageId: "message-review",
            updatedAt: NOW,
          },
        ],
      };
      const workflow =
        stage === "merge"
          ? {
              ...base,
              merge: {
                ...base.merge,
                threadId: mergeId,
                status: "error" as const,
                error,
                formatRepairAttempts: 1,
              },
            }
          : { ...base, branchA: failedBranch };
      const target = stage === "merge" ? mergeId : base.branchA.authorThreadId;
      const author = completedDocumentThread(
        base.branchA.authorThreadId,
        stage === "merge" ? "revision-a" : "invalid",
        stage === "merge" ? documentMarkdown : "No document",
      );
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            {
              ...author,
              proposedPlans: [
                ...author.proposedPlans,
                ...completedDocumentThread(author.id, "original", documentMarkdown).proposedPlans,
              ],
            },
            completedDocumentThread(base.branchB.authorThreadId, "revision-b", documentMarkdown),
            completedDocumentThread(reviewId, "review", "Add more evidence."),
            ...(stage === "merge"
              ? [completedDocumentThread(mergeId, "invalid", "No document")]
              : []),
          ],
        }),
        {
          recheckDelivery: (threadId) =>
            Effect.succeed(makeProviderTurnDelivery(threadId, "accepted")),
        },
      );
      expect(
        await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id })),
      ).toEqual({ status: "started" });
      expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(1);
      expect(turnStartsForThread(harness.dispatched, target)[0]!.message.text).toContain(error);
      const next = harness.getSnapshot().planningWorkflows[0]!;
      expect(
        stage === "merge"
          ? next.merge.formatRepairAttempts
          : stage === "revision"
            ? next.branchA.revisionFormatRepairAttempts
            : next.branchA.authorFormatRepairAttempts,
      ).toBe(0);
      expect(next.merge.threadId).toBe(workflow.merge.threadId);
    },
  );

  it("preserves previous reader ownership when retrying in a fresh thread", async () => {
    const mergeId = ThreadId.makeUnsafe("merge-history");
    const readerId = ThreadId.makeUnsafe("old-reader");
    const draft = markDocumentMergeDrafted(
      documentWorkflow({ merge: { ...makeWorkflow().merge, threadId: mergeId } }),
      { turnId: "merge", draftPlanId: "plan-merge", readerThreadId: readerId, updatedAt: NOW },
    );
    const failed = markReaderPassError(draft, "reader", "Stopped", NOW);
    harness = await createHarness(
      makeReadModel({
        workflow: failed,
        threads: [
          completedDocumentThread(mergeId, "merge", documentMarkdown),
          makeThread({ id: readerId }),
        ],
      }),
    );
    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: failed.id }));
    const next = harness.getSnapshot().planningWorkflows[0]!;
    expect(next.readerPass!.readerThreadId).not.toBe(readerId);
    expect(next.readerPass!.previousReaderThreadIds).toEqual([readerId]);
    expect(await Effect.runPromise(harness.service.workflowForThread(readerId))).toMatchObject({
      label: "Reader review",
    });
    expect(
      turnStartsForThread(harness.dispatched, next.readerPass!.readerThreadId)[0],
    ).toMatchObject({
      provider: next.readerSlot!.provider,
      model: next.readerSlot!.model,
      workflowExecutionProfile: "unattended-readonly",
    });
  });

  it("consumes an already completed requested reader after restart without dispatching twice", async () => {
    const mergeId = ThreadId.makeUnsafe("merge-restart");
    const readerId = ThreadId.makeUnsafe("reader-restart");
    const workflow = markDocumentMergeDrafted(
      documentWorkflow({ merge: { ...makeWorkflow().merge, threadId: mergeId } }),
      { turnId: "merge", draftPlanId: "plan-merge", readerThreadId: readerId, updatedAt: NOW },
    );
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          completedDocumentThread(mergeId, "merge", documentMarkdown),
          completedDocumentThread(readerId, "reader", "Define the acronym."),
        ],
      }),
      {
        recheckDelivery: (threadId) =>
          Effect.succeed(
            threadId === readerId ? makeProviderTurnDelivery(threadId, "accepted") : null,
          ),
      },
    );
    await harness.start();
    await waitFor(() => turnStartsForThread(harness!.dispatched, mergeId).length === 1);
    expect(turnStartsForThread(harness.dispatched, readerId)).toHaveLength(0);
    expect(harness.getSnapshot().planningWorkflows[0]!.readerPass).toMatchObject({
      status: "polishing",
      pinnedTurnId: "reader",
      readerStartedAt: NOW,
    });
  });

  it.each(["pending", "rejected", "ambiguous"] as const)(
    "restores the reader completion boundary before replaying %s delivery",
    async (state) => {
      const mergeId = ThreadId.makeUnsafe("merge-boundary");
      const readerId = ThreadId.makeUnsafe("reader-boundary");
      const workflow = markReaderPassError(
        markDocumentMergeDrafted(
          documentWorkflow({ merge: { ...makeWorkflow().merge, threadId: mergeId } }),
          { turnId: "merge", draftPlanId: "plan-merge", readerThreadId: readerId, updatedAt: NOW },
        ),
        "reader",
        "Delivery failed",
        "2026-01-02T00:00:00.000Z",
      );
      const retryDelivery = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(() => {
        expect(harness!.getSnapshot().planningWorkflows[0]!.readerPass).toMatchObject({
          status: "reader_running",
          readerStartedAt: NOW,
        });
        return Effect.succeed(makeProviderTurnDelivery(readerId, "pending"));
      });
      harness = await createHarness(makeReadModel({ workflow }), {
        recheckDelivery: (threadId) => Effect.succeed(makeProviderTurnDelivery(threadId, state)),
        retryDelivery,
      });
      await Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, allowPossibleDuplicate: true }),
      );
      expect(retryDelivery).toHaveBeenCalledOnce();
    },
  );

  it("allows skipping an accepted polish delivery whose session failed before running", async () => {
    const mergeId = ThreadId.makeUnsafe("merge-skip-accepted");
    const readerId = ThreadId.makeUnsafe("reader-skip-accepted");
    const draft = markDocumentMergeDrafted(
      documentWorkflow({ merge: { ...makeWorkflow().merge, threadId: mergeId } }),
      { turnId: "merge", draftPlanId: "plan-merge", readerThreadId: readerId, updatedAt: NOW },
    );
    const workflow = markReaderPassError(
      markPolishRequested(draft, NOW),
      "polish",
      "Provider died",
      NOW,
    );
    const deliveryAt = "2026-06-01T00:00:00.000Z";
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          {
            ...completedDocumentThread(mergeId, "merge", documentMarkdown),
            session: {
              threadId: mergeId,
              status: "error",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "Provider died",
              updatedAt: deliveryAt,
            },
          },
        ],
      }),
      {
        recheckDelivery: (threadId) =>
          Effect.succeed(
            threadId === mergeId
              ? { ...makeProviderTurnDelivery(threadId, "accepted"), createdAt: deliveryAt }
              : null,
          ),
      },
    );
    expect(
      await Effect.runPromise(harness.service.skipDocumentReaderPass({ workflowId: workflow.id })),
    ).toEqual({ status: "completed" });
    expect(harness.getSnapshot().planningWorkflows[0]!.merge.approvedPlanId).toBe("plan-merge");
  });

  it("does not auto-retry a session error before a reader turn failed", async () => {
    vi.useFakeTimers();
    const readerId = ThreadId.makeUnsafe("reader-pending");
    const mergeId = ThreadId.makeUnsafe("merge-pending");
    const workflow = markReaderRunning(
      markDocumentMergeDrafted(
        documentWorkflow({ merge: { ...makeWorkflow().merge, threadId: mergeId } }),
        { turnId: "merge", draftPlanId: "plan-merge", readerThreadId: readerId, updatedAt: NOW },
      ),
      NOW,
    );
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: readerId,
            session: {
              threadId: readerId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();
    for (let i = 0; i < 2; i++) {
      await harness.emit(
        makeEvent("thread.session-set", {
          threadId: readerId,
          session: {
            threadId: readerId,
            status: "error",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: "503 overloaded",
            lastErrorRetryability: "retryable",
            updatedAt: NOW,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(5001);
    }
    expect(turnStartsForThread(harness.dispatched, readerId)).toHaveLength(0);
    expect(harness.getSnapshot().planningWorkflows[0]!.readerPass?.retryCount).toBe(0);
  });
  it("repairs a partial polish once, then reports a polish error", async () => {
    const mergeId = ThreadId.makeUnsafe("partial-polish");
    const readerId = ThreadId.makeUnsafe("partial-reader");
    const drafted = markDocumentMergeDrafted(
      documentWorkflow({ merge: { ...makeWorkflow().merge, threadId: mergeId } }),
      { turnId: "merge", draftPlanId: "plan-merge", readerThreadId: readerId, updatedAt: NOW },
    );
    const workflow = markPolishRequested(
      markReaderSaved(markReaderRunning(drafted, NOW), {
        turnId: "reader",
        messageId: "message-reader",
        updatedAt: NOW,
      }),
      NOW,
    );
    const partial = completedDocumentThread(
      mergeId,
      "partial",
      "# Retry safety\n## Risks and Mitigations\nSome risks.",
    );
    const draftThread = completedDocumentThread(mergeId, "merge", documentMarkdown);
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          { ...partial, proposedPlans: [...draftThread.proposedPlans, ...partial.proposedPlans] },
          completedDocumentThread(readerId, "reader", "Explain risks."),
        ],
      }),
    );
    await harness.start();
    await waitFor(() => turnStartsForThread(harness!.dispatched, mergeId).length === 1);
    expect(turnStartsForThread(harness.dispatched, mergeId)[0]!.message.text).toContain(
      "complete document",
    );
    const at = new Date(Date.now() + 1000).toISOString();
    const nextThread = completedDocumentThread(
      mergeId,
      "partial-again",
      "# Retry safety\n## Risks and Mitigations\nSome risks.",
      at,
      false,
    );
    harness.setSnapshot({
      ...harness.getSnapshot(),
      threads: harness
        .getSnapshot()
        .threads.map((thread) =>
          thread.id === mergeId
            ? { ...nextThread, proposedPlans: draftThread.proposedPlans }
            : thread,
        ),
    });
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        { threadId: mergeId, turnId: TurnId.makeUnsafe("partial-again"), processingQuiescedAt: at },
        at,
      ),
    );
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]!.readerPass?.status === "error",
    );
    expect(harness.getSnapshot().planningWorkflows[0]!.readerPass).toMatchObject({
      errorStage: "polish",
      polishFormatRepairAttempts: 1,
    });
    expect(turnStartsForThread(harness.dispatched, mergeId)).toHaveLength(1);
  });

  it.each([false, true])(
    "repairs an oversized merge only within budget (exhausted: %s)",
    async (exhausted) => {
      const base = documentWorkflow();
      const mergeId = ThreadId.makeUnsafe("oversized-merge");
      const workflow = {
        ...base,
        maxCostUsd: 1,
        totalCostUsd: exhausted ? 2 : 0,
        merge: { ...base.merge, threadId: mergeId, status: "in_progress" as const },
      };
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            completedDocumentThread(mergeId, "merge", documentMarkdown + "x".repeat(36_000)),
            completedDocumentThread(base.branchA.authorThreadId, "revision-a", documentMarkdown),
            completedDocumentThread(base.branchB.authorThreadId, "revision-b", documentMarkdown),
          ],
        }),
      );
      await harness.start();
      await waitFor(() =>
        exhausted
          ? harness!.getSnapshot().planningWorkflows[0]!.merge.status === "error"
          : turnStartsForThread(harness!.dispatched, mergeId).length > 0,
      );
      expect(turnStartsForThread(harness.dispatched, mergeId)).toHaveLength(exhausted ? 0 : 1);
      if (!exhausted)
        expect(turnStartsForThread(harness.dispatched, mergeId)[0]!.message.text).toContain(
          "36,000",
        );
    },
  );

  it("includes a plan-only Claude review in a Feature revision", async () => {
    const base = makeWorkflow();
    const reviewId = ThreadId.makeUnsafe("feature-review-plan-only");
    const workflow = makeWorkflow({
      branchA: {
        ...base.branchA,
        status: "error",
        errorStage: "revision",
        error: "Retry revision",
        planTurnId: "original",
        reviews: [
          {
            slot: "cross",
            threadId: reviewId,
            status: "completed",
            pinnedTurnId: "review",
            pinnedAssistantMessageId: "message-review",
            error: null,
            outputFilePath: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
      branchB: { ...base.branchB, status: "authoring" },
    });
    const review = completedDocumentThread(
      reviewId,
      "review",
      "The client captured your proposed plan.",
    );
    const actualReview =
      "Verify the rollback strategy against the database constraints before approving this migration.";
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          completedDocumentThread(base.branchA.authorThreadId, "original", "# Feature plan"),
          {
            ...review,
            proposedPlans: review.proposedPlans.map((plan) => ({
              ...plan,
              planMarkdown: actualReview,
            })),
          },
        ],
      }),
    );
    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
    expect(
      turnStartsForThread(harness.dispatched, base.branchA.authorThreadId)[0]!.message.text,
    ).toContain(actualReview);
  });
  it.each(["authoring", "merge"] as const)(
    "recovers an accepted document %s turn requested before its session error",
    async (stage) => {
      for (const finishesBeforeRetry of [false, true]) {
        const base = documentWorkflow({ readerReviewEnabled: false });
        const mergeId = ThreadId.makeUnsafe("accepted-document-merge");
        const target = stage === "merge" ? mergeId : base.branchA.authorThreadId;
        const failedAt = new Date(Date.parse(NOW) + 1000).toISOString();
        const finishedAt = new Date(Date.parse(NOW) + 2000).toISOString();
        const workflow = {
          ...base,
          branchA:
            stage === "authoring"
              ? {
                  ...base.branchA,
                  status: "error" as const,
                  errorStage: "authoring" as const,
                  error: "Provider disconnected",
                  updatedAt: failedAt,
                }
              : base.branchA,
          branchB:
            stage === "authoring"
              ? { ...base.branchB, status: "authoring" as const }
              : base.branchB,
          merge:
            stage === "merge"
              ? {
                  ...base.merge,
                  threadId: mergeId,
                  status: "error" as const,
                  error: "Provider disconnected",
                  updatedAt: failedAt,
                }
              : base.merge,
        };
        const completed = completedDocumentThread(
          target,
          "accepted-document-turn",
          documentMarkdown,
        );
        const active = {
          ...completed,
          latestTurn: { ...completed.latestTurn!, state: "running" as const, completedAt: null },
          proposedPlans: [],
          messages: [],
          session: {
            threadId: target,
            status: "running" as const,
            providerName: "codex",
            runtimeMode: "full-access" as const,
            activeTurnId: TurnId.makeUnsafe("accepted-document-turn"),
            lastError: null,
            updatedAt: NOW,
          },
        };
        const otherThreads =
          stage === "merge"
            ? [
                completedDocumentThread(
                  base.branchA.authorThreadId,
                  "revision-a",
                  documentMarkdown,
                ),
                completedDocumentThread(
                  base.branchB.authorThreadId,
                  "revision-b",
                  documentMarkdown,
                ),
              ]
            : [];
        harness = await createHarness(
          makeReadModel({
            workflow,
            threads: [
              ...otherThreads,
              finishesBeforeRetry
                ? {
                    ...completed,
                    latestTurn: { ...completed.latestTurn!, completedAt: finishedAt },
                  }
                : active,
            ],
          }),
          {
            recheckDelivery: (threadId) =>
              Effect.succeed(makeProviderTurnDelivery(threadId, "accepted")),
          },
        );
        await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
        expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(0);
        if (!finishesBeforeRetry) {
          await harness.start();
          const at = new Date(Date.now() + 1000).toISOString();
          harness.setSnapshot({
            ...harness.getSnapshot(),
            threads: [
              ...otherThreads,
              { ...completed, latestTurn: { ...completed.latestTurn!, completedAt: at } },
            ],
          });
          await harness.emit(
            makeEvent(
              "thread.turn-processing-quiesced",
              {
                threadId: target,
                turnId: TurnId.makeUnsafe("accepted-document-turn"),
                processingQuiescedAt: at,
              },
              at,
            ),
          );
          await waitFor(() => {
            const current = harness!.getSnapshot().planningWorkflows[0]!;
            return stage === "merge"
              ? current.merge.status === "manual_review"
              : current.branchA.status === "plan_saved";
          });
        }
        const next = harness.getSnapshot().planningWorkflows[0]!;
        expect(stage === "merge" ? next.merge.status : next.branchA.status).toBe(
          stage === "merge" ? "manual_review" : "plan_saved",
        );
        expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(0);
        await harness.dispose();
        harness = null;
      }
    },
  );

  it("ignores streamed and user messages before reading workflow state, and never rechecks active polish", async () => {
    const mergeId = ThreadId.makeUnsafe("streaming-polish");
    const readerId = ThreadId.makeUnsafe("streaming-reader");
    const workflow = markPolishRequested(
      markDocumentMergeDrafted(
        documentWorkflow({ merge: { ...makeWorkflow().merge, threadId: mergeId } }),
        { turnId: "draft", draftPlanId: "plan-draft", readerThreadId: readerId, updatedAt: NOW },
      ),
      NOW,
    );
    const draft = completedDocumentThread(mergeId, "draft", documentMarkdown);
    const active = {
      ...draft,
      latestTurn: {
        ...draft.latestTurn!,
        turnId: TurnId.makeUnsafe("polish"),
        state: "running" as const,
        completedAt: null,
      },
      session: {
        threadId: mergeId,
        status: "running" as const,
        providerName: "codex",
        runtimeMode: "full-access" as const,
        activeTurnId: TurnId.makeUnsafe("polish"),
        lastError: null,
        updatedAt: NOW,
      },
    };
    const recheck = vi.fn<ProviderTurnDeliveryWorkerShape["recheck"]>(() =>
      Effect.fail(new Error("Should not recheck active polish")),
    );
    harness = await createHarness(makeReadModel({ workflow, threads: [active] }), {
      recheckDelivery: recheck,
    });
    await harness.start();
    await harness.drain();
    const reads = harness.getReadModel.mock.calls.length;
    for (const threadId of [mergeId, ThreadId.makeUnsafe("unrelated")]) {
      for (let i = 0; i < 20; i++)
        await harness.emit(
          makeEvent("thread.message-sent", {
            threadId,
            messageId: MessageId.makeUnsafe(`delta-${threadId}-${i}`),
            role: i % 2 === 0 ? "assistant" : "user",
            text: "token",
            attachments: [],
            streaming: i % 2 === 0,
            turnId: TurnId.makeUnsafe("polish"),
            createdAt: NOW,
            updatedAt: NOW,
          }),
        );
    }
    await harness.drain();
    expect(harness.getReadModel.mock.calls.length).toBe(reads);
    await harness.emit(
      makeEvent("thread.message-sent", {
        threadId: mergeId,
        messageId: MessageId.makeUnsafe("finished-message"),
        role: "assistant",
        text: "Still processing",
        attachments: [],
        streaming: false,
        turnId: TurnId.makeUnsafe("polish"),
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );
    await harness.drain();
    await waitFor(() => harness!.getReadModel.mock.calls.length > reads);
    expect(harness.getReadModel.mock.calls.length).toBe(reads + 2);
    expect(recheck).not.toHaveBeenCalled();
    expect(harness.getSnapshot().planningWorkflows[0]!.readerPass?.status).toBe("polishing");
  });

  it("does not substitute another turn's reply for a missing pinned review", () => {
    const thread = completedDocumentThread(
      ThreadId.makeUnsafe("review"),
      "other-turn",
      "Unrelated reply",
      NOW,
      false,
    );
    expect(reviewFeedbackForPinnedTurn(thread, "missing-turn", null)).toBeNull();
  });
  it("creates document authors read-only with a distinct default reader and no worktree", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    harness = await createHarness(makeReadModel({}), {
      dispatchDefect: (command) => {
        if (command.type === "thread.turn.start") vi.setSystemTime(Date.now() + 1000);
        return null;
      },
    });
    const base = makeWorkflow();
    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: base.projectId,
        templateId: "builtin.document.dual",
        documentType: "one-pager",
        requirementPrompt: "Request approval",
        selfReviewEnabled: true,
        branchA: base.branchA.authorSlot,
        branchB: base.branchB.authorSlot,
        merge: base.merge.mergeSlot,
      }),
    );
    const turns = harness.dispatched.filter((entry) => entry.type === "thread.turn.start");
    expect(turns).toHaveLength(2);
    const workflow = lastWorkflowUpsert(harness.dispatched)!.workflow;
    expect(workflow.branchA.updatedAt).toBe(turns[0]!.createdAt);
    expect(workflow.branchB.updatedAt).toBe(turns[1]!.createdAt);
    for (const turn of turns) {
      expect(turn.workflowExecutionProfile).toBe("attended-readonly");
      expect(turn.message.text).toContain("One-pager");
    }
    const created = harness.dispatched.find((entry) => entry.type === "project.workflow.create");
    expect(created).toMatchObject({
      readerReviewEnabled: true,
      readerSlot: base.branchB.authorSlot,
    });
    expect(
      harness.dispatched
        .filter((entry) => entry.type === "thread.create")
        .map((entry) => entry.title),
    ).toEqual(["Draft A", "Draft B"]);
    expect(harness.createWorktree).not.toHaveBeenCalled();
  });
  it("rejects identical document authors and implementation", async () => {
    const workflow = documentWorkflow();
    harness = await createHarness(makeReadModel({ workflow }));
    await expect(
      Effect.runPromise(
        harness.service.createWorkflow({
          projectId: workflow.projectId,
          templateId: "builtin.document.dual",
          documentType: "rfc",
          requirementPrompt: "Brief",
          selfReviewEnabled: true,
          branchA: workflow.branchA.authorSlot,
          branchB: workflow.branchA.authorSlot,
          merge: workflow.merge.mergeSlot,
        }),
      ),
    ).rejects.toThrow("two different author models");
    await expect(
      Effect.runPromise(
        harness.service.startImplementation({
          workflowId: workflow.id,
          provider: "codex",
          model: "gpt-5-codex",
        }),
      ),
    ).rejects.toThrow("no implementation phase");
  });
  it("runs reader review over the merged draft, then polishes in the merge thread", async () => {
    const mergeId = ThreadId.makeUnsafe("document-merge");
    const workflow = documentWorkflow({
      merge: { ...makeWorkflow().merge, threadId: mergeId, status: "in_progress" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [completedDocumentThread(mergeId, "merge", documentMarkdown)],
      }),
    );
    await harness.start();
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]?.readerPass?.status === "reader_running",
    );
    let current = harness.getSnapshot().planningWorkflows[0]!;
    expect(current.merge).toMatchObject({ status: "merged", approvedPlanId: null });
    const readerId = current.readerPass!.readerThreadId;
    const readerStart = turnStartsForThread(harness.dispatched, readerId)[0]!;
    expect(readerStart.workflowExecutionProfile).toBe("unattended-readonly");
    expect(readerStart.provider).toBe(workflow.readerSlot!.provider);
    expect(readerStart.message.text).toContain(documentMarkdown.trim());
    const readerAt = new Date(Date.now() + 1_000).toISOString();
    const reader = completedDocumentThread(
      readerId,
      "reader",
      "# Reader report\nThe acronym needs defining.",
      readerAt,
    );
    harness.setSnapshot({
      ...harness.getSnapshot(),
      threads: harness
        .getSnapshot()
        .threads.map((thread) => (thread.id === readerId ? reader : thread)),
    });
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        { threadId: readerId, turnId: TurnId.makeUnsafe("reader"), processingQuiescedAt: readerAt },
        readerAt,
      ),
    );
    await waitFor(() => turnStartsForThread(harness!.dispatched, mergeId).length === 1);
    current = harness.getSnapshot().planningWorkflows[0]!;
    expect(current.readerPass?.status).toBe("polishing");
    expect(current.readerPass?.polishRequestedAt).not.toBeNull();
    const polish = turnStartsForThread(harness.dispatched, mergeId)[0]!;
    expect(polish.message.text).toContain("acronym needs defining");
    expect(polish.workflowExecutionProfile).toBe("attended-readonly");
    // An old merge completion cannot finish polish.
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        { threadId: mergeId, turnId: TurnId.makeUnsafe("merge"), processingQuiescedAt: readerAt },
        readerAt,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.getSnapshot().planningWorkflows[0]!.merge.status).toBe("merged");
    const finalAt = new Date(Date.now() + 2_000).toISOString();
    const finalThread = completedDocumentThread(
      mergeId,
      "polish",
      documentMarkdown.replace("Retry safety", "Polished safety"),
      finalAt,
      false,
    );
    const oldMerge = harness.getSnapshot().threads.find((thread) => thread.id === mergeId)!;
    harness.setSnapshot({
      ...harness.getSnapshot(),
      threads: harness
        .getSnapshot()
        .threads.map((thread) =>
          thread.id === mergeId
            ? { ...finalThread, proposedPlans: oldMerge.proposedPlans }
            : thread,
        ),
    });
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        { threadId: mergeId, turnId: TurnId.makeUnsafe("polish"), processingQuiescedAt: finalAt },
        finalAt,
      ),
    );
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]?.readerPass?.status === "completed",
    );
    current = harness.getSnapshot().planningWorkflows[0]!;
    expect(current.merge.status).toBe("manual_review");
    expect(current.merge.turnId).toBe("polish");
    expect(current.merge.approvedPlanId).not.toBe("plan-merge");
  });
  it("finalizes directly with reader review disabled", async () => {
    const mergeId = ThreadId.makeUnsafe("document-merge");
    const workflow = documentWorkflow({
      readerReviewEnabled: false,
      merge: { ...makeWorkflow().merge, threadId: mergeId, status: "in_progress" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [completedDocumentThread(mergeId, "merge", documentMarkdown)],
      }),
    );
    await harness.start();
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]?.merge.status === "manual_review",
    );
    expect(harness.getSnapshot().planningWorkflows[0]?.readerPass).toBeFalsy();
    expect(harness.dispatched.filter((entry) => entry.type === "thread.create")).toHaveLength(0);
  });
  it("offers a no-cost finish when reader budget is exhausted", async () => {
    const mergeId = ThreadId.makeUnsafe("document-merge");
    const workflow = documentWorkflow({
      maxCostUsd: 0.01,
      totalCostUsd: 1,
      merge: { ...makeWorkflow().merge, threadId: mergeId, status: "in_progress" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [completedDocumentThread(mergeId, "merge", documentMarkdown)],
      }),
    );
    await harness.start();
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]?.readerPass?.status === "error",
    );
    expect(harness.getSnapshot().planningWorkflows[0]?.readerPass?.errorStage).toBe("reader");
    await Effect.runPromise(harness.service.skipDocumentReaderPass({ workflowId: workflow.id }));
    expect(harness.getSnapshot().planningWorkflows[0]?.merge).toMatchObject({
      status: "manual_review",
      approvedPlanId: "plan-merge",
      turnId: "merge",
    });
    await expect(
      Effect.runPromise(harness.service.skipDocumentReaderPass({ workflowId: workflow.id })),
    ).rejects.toThrow("Only a failed");
  });
  it.each(["authoring", "revision"] as const)(
    "preserves a watchdog %s error when the late document turn completes without a document",
    async (stage) => {
      const base = documentWorkflow();
      const authorId = base.branchA.authorThreadId;
      const workflow = documentWorkflow({
        branchA: {
          ...base.branchA,
          status: stage === "revision" ? "revising" : "authoring",
          planTurnId: "original",
        },
        branchB: {
          ...base.branchB,
          status: "error",
          errorStage: "authoring",
          error: "Paused for test",
        },
      });
      harness = await createHarness(
        makeReadModel({ workflow, threads: [makeThread({ id: authorId })] }),
      );
      await harness.start();
      const failedAt = new Date(Date.now() + 1_000).toISOString();
      const completedAt = new Date(Date.now() + 2_000).toISOString();
      const failedBranch = {
        ...workflow.branchA,
        status: "error" as const,
        errorStage: stage,
        error: "Read-only workflow turn exceeded its time limit.",
        updatedAt: failedAt,
      };
      harness.setSnapshot({
        ...harness.getSnapshot(),
        planningWorkflows: [{ ...workflow, branchA: failedBranch }],
        threads: [
          completedDocumentThread(
            authorId,
            "late-watchdog-turn",
            "Still working on the document.",
            completedAt,
            false,
          ),
        ],
      });
      const readsBefore = harness.getReadModel.mock.calls.length;
      await harness.emit(
        makeEvent(
          "thread.turn-processing-quiesced",
          {
            threadId: authorId,
            turnId: TurnId.makeUnsafe("late-watchdog-turn"),
            processingQuiescedAt: completedAt,
          },
          completedAt,
        ),
      );
      await waitFor(() => harness!.getReadModel.mock.calls.length > readsBefore);
      await harness.drain();
      expect(turnStartsForThread(harness.dispatched, authorId)).toHaveLength(0);
      expect(harness.getSnapshot().planningWorkflows[0]!.branchA).toEqual(failedBranch);
    },
  );

  it.each(["authoring", "revision", "merge"] as const)(
    "captures valid late %s documents without starting another turn",
    async (stage) => {
      const base = documentWorkflow({ readerReviewEnabled: false });
      const failedAt = new Date(Date.now() + 1_000).toISOString();
      const completedAt = new Date(Date.now() + 2_000).toISOString();
      const mergeId = ThreadId.makeUnsafe("late-merge");
      const target = stage === "merge" ? mergeId : base.branchA.authorThreadId;
      const workflow = {
        ...base,
        branchA:
          stage === "merge"
            ? base.branchA
            : {
                ...base.branchA,
                status: "error" as const,
                errorStage: stage,
                error: "Read-only turn timed out",
                updatedAt: failedAt,
              },
        branchB: {
          ...base.branchB,
          status: "error" as const,
          errorStage: "authoring" as const,
          error: "Paused for test",
        },
        merge:
          stage === "merge"
            ? {
                ...base.merge,
                threadId: mergeId,
                status: "error" as const,
                error: "Read-only turn timed out",
                updatedAt: failedAt,
              }
            : base.merge,
      };
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            completedDocumentThread(target, "late-valid", documentMarkdown, completedAt, false),
          ],
        }),
      );
      await harness.start();
      await waitFor(() => {
        const current = harness!.getSnapshot().planningWorkflows[0]!;
        return stage === "merge"
          ? current.merge.status === "manual_review"
          : current.branchA.status === (stage === "revision" ? "revised" : "plan_saved");
      });
      expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(0);
      expect(
        harness.getSnapshot().threads.find((thread) => thread.id === target)?.proposedPlans[0]
          ?.planMarkdown,
      ).toContain("# Retry safety");
    },
  );
  // Mirrors WorkflowService's stable review thread id for a reviewed draft turn.
  function reviewThreadIdForDraft(branchId: "a" | "b", slot: "cross" | "self", turn: string) {
    const digest = createHash("sha256")
      .update(["plan-review-thread", "workflow-1", branchId, slot, turn].join("\0"))
      .digest("hex");
    return ThreadId.makeUnsafe(
      `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
    );
  }
  function completedReviewsForDraft(branchId: "a" | "b", turn: string) {
    return (["cross", "self"] as const).map((slot) => ({
      slot,
      threadId: reviewThreadIdForDraft(branchId, slot, turn),
      outputFilePath: null,
      status: "completed" as const,
      error: null,
      retryCount: 0,
      lastRetryAt: null,
      updatedAt: NOW,
    }));
  }
  // An author thread holding the reviewed draft and a later revised document.
  function draftAndRevisionThread(
    id: ThreadId,
    draftTurn: string,
    revisionTurn: string,
    revisionMarkdown: string,
    revisedAt: string,
  ) {
    const thread = completedDocumentThread(id, revisionTurn, revisionMarkdown, revisedAt);
    return {
      ...thread,
      proposedPlans: [
        {
          id: `plan-${draftTurn}`,
          turnId: TurnId.makeUnsafe(draftTurn),
          planMarkdown: documentMarkdown,
          implementedAt: null,
          implementationThreadId: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
        ...thread.proposedPlans,
      ],
    };
  }

  it("records an author turn after completed reviews as a revision despite a stale authoring stage", async () => {
    const base = documentWorkflow({ readerReviewEnabled: false });
    const failedAt = new Date(Date.now() + 1_000).toISOString();
    const revisedAt = new Date(Date.now() + 2_000).toISOString();
    const revisedMarkdown = documentMarkdown.replace("# Retry safety", "# Revised A");
    harness = await createHarness(
      makeReadModel({
        workflow: {
          ...base,
          branchA: {
            ...base.branchA,
            status: "error",
            errorStage: "authoring",
            error: "Invalid document: The response must start with a # title heading.",
            planTurnId: "draft-a",
            revisionTurnId: null,
            reviews: completedReviewsForDraft("a", "draft-a"),
            updatedAt: failedAt,
          },
          branchB: {
            ...base.branchB,
            status: "error",
            errorStage: "authoring",
            error: "Paused for test",
          },
          merge: { ...base.merge, threadId: null, status: "not_started" },
        },
        threads: [
          draftAndRevisionThread(
            base.branchA.authorThreadId,
            "draft-a",
            "revision-a2",
            revisedMarkdown,
            revisedAt,
          ),
        ],
      }),
    );
    await harness.start();
    await waitFor(() => harness!.getSnapshot().planningWorkflows[0]!.branchA.status === "revised");
    const branchA = harness.getSnapshot().planningWorkflows[0]!.branchA;
    expect(branchA.planTurnId).toBe("draft-a");
    expect(branchA.revisionTurnId).toBe("revision-a2");
    expect(turnStartsForThread(harness.dispatched, base.branchA.authorThreadId)).toHaveLength(0);
  });

  it("repairs revisions recorded as fresh drafts on startup and starts the merge", async () => {
    const base = documentWorkflow({ readerReviewEnabled: false });
    const revisedAt = new Date(Date.now() + 2_000).toISOString();
    const revised = (label: string) => documentMarkdown.replace("# Retry safety", `# ${label}`);
    harness = await createHarness(
      makeReadModel({
        workflow: {
          ...base,
          branchA: {
            ...base.branchA,
            status: "plan_saved",
            planTurnId: "revision-a2",
            revisionTurnId: null,
            reviews: completedReviewsForDraft("a", "draft-a"),
          },
          branchB: {
            ...base.branchB,
            status: "plan_saved",
            planTurnId: "revision-b2",
            revisionTurnId: null,
            reviews: completedReviewsForDraft("b", "draft-b"),
          },
          merge: { ...base.merge, threadId: null, status: "not_started" },
        },
        threads: [
          draftAndRevisionThread(
            base.branchA.authorThreadId,
            "draft-a",
            "revision-a2",
            revised("Revised A"),
            revisedAt,
          ),
          draftAndRevisionThread(
            base.branchB.authorThreadId,
            "draft-b",
            "revision-b2",
            revised("Revised B"),
            revisedAt,
          ),
        ],
      }),
    );
    await harness.start();
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]!.merge.status === "in_progress",
    );
    const current = harness.getSnapshot().planningWorkflows[0]!;
    expect(current.branchA).toMatchObject({
      status: "revised",
      planTurnId: "draft-a",
      revisionTurnId: "revision-a2",
    });
    expect(current.branchB).toMatchObject({
      status: "revised",
      planTurnId: "draft-b",
      revisionTurnId: "revision-b2",
    });
    await waitFor(
      () => turnStartsForThread(harness!.dispatched, current.merge.threadId!).length > 0,
    );
    const mergePrompt = turnStartsForThread(harness.dispatched, current.merge.threadId!)[0]!.message
      .text;
    expect(mergePrompt).toContain("# Revised A");
    expect(mergePrompt).toContain("# Revised B");
    expect(turnStartsForThread(harness.dispatched, base.branchA.authorThreadId)).toHaveLength(0);
    expect(turnStartsForThread(harness.dispatched, base.branchB.authorThreadId)).toHaveLength(0);
  });

  it.each([
    ["reviews of the current draft", "revision-a2", "completed"],
    ["no reviews", null, "completed"],
    ["unfinished reviews", "draft-a", "running"],
  ] as const)(
    "leaves a plan_saved branch with %s unrepaired",
    async (_case, reviewedTurn, status) => {
      const base = documentWorkflow({ readerReviewEnabled: false });
      const revisedAt = new Date(Date.now() + 2_000).toISOString();
      const reviews = reviewedTurn
        ? completedReviewsForDraft("a", reviewedTurn).map((review, index) =>
            index === 0 ? { ...review, status } : review,
          )
        : [];
      harness = await createHarness(
        makeReadModel({
          workflow: {
            ...base,
            branchA: {
              ...base.branchA,
              status: "plan_saved",
              planTurnId: "revision-a2",
              revisionTurnId: null,
              reviews,
            },
            branchB: {
              ...base.branchB,
              status: "error",
              errorStage: "authoring",
              error: "Paused for test",
            },
            merge: { ...base.merge, threadId: null, status: "not_started" },
          },
          threads: [
            draftAndRevisionThread(
              base.branchA.authorThreadId,
              "draft-a",
              "revision-a2",
              documentMarkdown,
              revisedAt,
            ),
          ],
        }),
      );
      await harness.start();
      await harness.drain();
      const branchA = harness.getSnapshot().planningWorkflows[0]!.branchA;
      expect(branchA.status).not.toBe("revised");
      expect(branchA.planTurnId).toBe("revision-a2");
      expect(branchA.revisionTurnId).toBeNull();
    },
  );

  it("preserves an errored merge when late output cannot be captured", async () => {
    const base = documentWorkflow({ readerReviewEnabled: false });
    const mergeId = ThreadId.makeUnsafe("late-invalid-merge");
    const failedAt = new Date(Date.now() + 1_000).toISOString();
    const completedAt = new Date(Date.now() + 2_000).toISOString();
    const merge = {
      ...base.merge,
      threadId: mergeId,
      status: "error" as const,
      error: "Read-only turn timed out",
      updatedAt: failedAt,
    };
    harness = await createHarness(
      makeReadModel({
        workflow: { ...base, merge },
        threads: [
          completedDocumentThread(mergeId, "late-invalid", "Still working.", completedAt, false),
        ],
      }),
    );
    await harness.start();
    const readsBefore = harness.getReadModel.mock.calls.length;
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        {
          threadId: mergeId,
          turnId: TurnId.makeUnsafe("late-invalid"),
          processingQuiescedAt: completedAt,
        },
        completedAt,
      ),
    );
    await waitFor(() => harness!.getReadModel.mock.calls.length > readsBefore);
    await harness.drain();
    expect(turnStartsForThread(harness.dispatched, mergeId)).toHaveLength(0);
    expect(harness.getSnapshot().planningWorkflows[0]!.merge).toEqual(merge);
  });

  it("repairs an invalid document once with a precise reason, then errors", async () => {
    const base = makeWorkflow();
    const authorId = base.branchA.authorThreadId;
    const ready = {
      status: "ready" as const,
      providerName: "codex",
      provider: "codex" as const,
      runtimeMode: "full-access" as const,
      interactionMode: "plan" as const,
      activeTurnId: null,
      lastError: null,
      updatedAt: NOW,
      threadId: authorId,
    };
    const workflow = documentWorkflow({
      branchA: { ...base.branchA, status: "authoring" },
      branchB: {
        ...base.branchB,
        status: "error",
        errorStage: "authoring",
        error: "Paused for test",
      },
    });
    harness = await createHarness(
      makeReadModel({ workflow, threads: [makeThread({ id: authorId, session: ready })] }),
    );
    await harness.start();
    const firstAt = new Date(Date.now() + 1_000).toISOString();
    const first = {
      ...completedDocumentThread(authorId, "bad-first", "I will write it later.", firstAt, false),
      session: ready,
    };
    harness.setSnapshot({ ...harness.getSnapshot(), threads: [first] });
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        {
          threadId: authorId,
          turnId: TurnId.makeUnsafe("bad-first"),
          processingQuiescedAt: firstAt,
        },
        firstAt,
      ),
    );
    await waitFor(() => turnStartsForThread(harness!.dispatched, authorId).length === 1);
    expect(turnStartsForThread(harness.dispatched, authorId)[0]!.message.text).toContain(
      "# title heading",
    );
    expect(harness.getSnapshot().planningWorkflows[0]!.branchA.authorFormatRepairAttempts).toBe(1);
    const secondAt = new Date(Date.now() + 2_000).toISOString();
    harness.setSnapshot({
      ...harness.getSnapshot(),
      threads: [
        {
          ...completedDocumentThread(authorId, "bad-second", "Still no document.", secondAt, false),
          session: ready,
        },
      ],
    });
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        {
          threadId: authorId,
          turnId: TurnId.makeUnsafe("bad-second"),
          processingQuiescedAt: secondAt,
        },
        secondAt,
      ),
    );
    await waitFor(() => harness!.getSnapshot().planningWorkflows[0]!.branchA.status === "error");
    expect(turnStartsForThread(harness.dispatched, authorId)).toHaveLength(1);
    expect(harness.getSnapshot().planningWorkflows[0]!.branchA.error).toContain("Invalid document");
  });
  it("retries polish in the existing merge thread and rejects ambiguous reader retries", async () => {
    const mergeId = ThreadId.makeUnsafe("merge-doc");
    const draft = markDocumentMergeDrafted(
      documentWorkflow({ merge: { ...makeWorkflow().merge, threadId: mergeId } }),
      {
        turnId: "merge",
        draftPlanId: "plan-merge",
        readerThreadId: ThreadId.makeUnsafe("reader-doc"),
        updatedAt: NOW,
      },
    );
    const failed = markReaderPassError(
      markReaderSaved(markReaderRunning(draft, NOW), {
        turnId: "reader",
        messageId: "message-reader",
        updatedAt: NOW,
      }),
      "polish",
      "Provider stopped",
      NOW,
    );
    harness = await createHarness(
      makeReadModel({
        workflow: failed,
        threads: [
          completedDocumentThread(mergeId, "merge", documentMarkdown),
          completedDocumentThread(
            failed.readerPass!.readerThreadId,
            "reader",
            "Define the acronym",
            NOW,
          ),
        ],
      }),
    );
    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: failed.id }));
    expect(turnStartsForThread(harness.dispatched, mergeId)).toHaveLength(1);
    expect(harness.getSnapshot().planningWorkflows[0]!.merge.threadId).toBe(mergeId);
    expect(harness.dispatched.some((command) => command.type === "thread.create")).toBe(false);
    await harness.dispose();
    const readerFailed = markReaderPassError(
      markReaderRunning(draft, NOW),
      "reader",
      "Uncertain delivery",
      NOW,
    );
    harness = await createHarness(makeReadModel({ workflow: readerFailed }), {
      recheckDelivery: (threadId) =>
        Effect.succeed(makeProviderTurnDelivery(threadId, "ambiguous")),
    });
    expect(
      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: draft.id })),
    ).toEqual({
      status: "confirmation_required",
      threadIds: [readerFailed.readerPass!.readerThreadId],
    });
    expect(harness.dispatched).toHaveLength(0);
  });
  it("reconciles a stripped reader record and errors stuck polish without consuming the draft turn", async () => {
    const mergeId = ThreadId.makeUnsafe("merge-doc");
    const workflow = documentWorkflow({
      merge: { ...makeWorkflow().merge, threadId: mergeId, status: "merged", turnId: "merge" },
      readerPass: null,
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [completedDocumentThread(mergeId, "merge", documentMarkdown)],
      }),
    );
    await harness.start();
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]!.merge.status === "manual_review",
    );
    expect(harness.getSnapshot().planningWorkflows[0]!.merge.approvedPlanId).toBe("plan-merge");
    await harness.dispose();
    const draft = markDocumentMergeDrafted(workflow, {
      turnId: "merge",
      draftPlanId: "plan-merge",
      readerThreadId: ThreadId.makeUnsafe("reader-doc"),
      updatedAt: NOW,
    });
    const polishing = markPolishRequested(draft, "2026-04-01T00:00:00.000Z");
    harness = await createHarness(
      makeReadModel({
        workflow: polishing,
        threads: [completedDocumentThread(mergeId, "merge", documentMarkdown)],
      }),
    );
    await harness.start();
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]!.readerPass?.status === "error",
    );
    expect(harness.getSnapshot().planningWorkflows[0]!.readerPass?.errorStage).toBe("polish");
    expect(harness.getSnapshot().planningWorkflows[0]!.merge.approvedPlanId).toBeNull();
  });
  it("keeps the approved document through partial native refinements and captures full plain markdown", async () => {
    const mergeId = ThreadId.makeUnsafe("merge-doc");
    const workflow = documentWorkflow({
      readerReviewEnabled: false,
      merge: {
        ...makeWorkflow().merge,
        threadId: mergeId,
        status: "manual_review",
        approvedPlanId: "plan-merge",
        turnId: "merge",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [completedDocumentThread(mergeId, "merge", documentMarkdown)],
      }),
    );
    await harness.start();
    const partialAt = new Date(Date.now() + 1_000).toISOString();
    const partial = completedDocumentThread(
      mergeId,
      "partial",
      "# Retry safety\n## Risks and Mitigations\nChanged risk",
      partialAt,
    );
    const originalPlans = harness.getSnapshot().threads[0]!.proposedPlans;
    harness.setSnapshot({
      ...harness.getSnapshot(),
      threads: [{ ...partial, proposedPlans: [...originalPlans, ...partial.proposedPlans] }],
    });
    await harness.emit(
      makeEvent(
        "thread.proposed-plan-upserted",
        { threadId: mergeId, proposedPlan: partial.proposedPlans[0]! },
        partialAt,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.getSnapshot().planningWorkflows[0]!.merge.approvedPlanId).toBe("plan-merge");
    const fullAt = new Date(Date.now() + 2_000).toISOString();
    const full = completedDocumentThread(
      mergeId,
      "refined",
      documentMarkdown.replace("Retry safety", "Refined safety"),
      fullAt,
      false,
    );
    harness.setSnapshot({
      ...harness.getSnapshot(),
      threads: [{ ...full, proposedPlans: originalPlans }],
    });
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        { threadId: mergeId, turnId: TurnId.makeUnsafe("refined"), processingQuiescedAt: fullAt },
        fullAt,
      ),
    );
    await waitFor(() => harness!.getSnapshot().threads[0]!.proposedPlans.length === 2);
    const captured = harness.getSnapshot().threads[0]!.proposedPlans[1]!;
    await harness.emit(
      makeEvent(
        "thread.proposed-plan-upserted",
        { threadId: mergeId, proposedPlan: captured },
        fullAt,
      ),
    );
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]!.merge.approvedPlanId === captured.id,
    );
  });
  it("recovers plan-only reviewer feedback without changing richer Codex feedback", () => {
    const thread = completedDocumentThread(
      ThreadId.makeUnsafe("review"),
      "review",
      "# Detailed review\nEvidence and concrete changes",
    );
    expect(
      reviewFeedbackForPinnedTurn(
        {
          ...thread,
          messages: [{ ...thread.messages[0]!, text: "The client captured your proposed plan." }],
        },
        "review",
        "message-review",
      )?.text,
    ).toContain("Detailed review");
    const recovered = reviewFeedbackForPinnedTurn(
      {
        ...thread,
        messages: [{ ...thread.messages[0]!, text: "Captured.", reasoningText: "Evidence" }],
      },
      "review",
      "message-review",
    );
    expect(recovered?.text).toContain("Detailed review");
    expect(recovered?.text).toContain("## Reviewer reasoning\n\nEvidence");
    expect(recovered?.source).toBe("combined");
    const text = "Longer independent feedback with detailed reasoning. ".repeat(5);
    expect(
      reviewFeedbackForPinnedTurn(
        { ...thread, messages: [{ ...thread.messages[0]!, text }] },
        "review",
        "message-review",
      )?.text,
    ).toBe(text.trim());
  });
  it("auto-retries a transient reader twice on its own model and accrues reader cost", async () => {
    vi.useFakeTimers();
    const readerId = ThreadId.makeUnsafe("reader-retry");
    const mergeId = ThreadId.makeUnsafe("merge-retry");
    const draft = markReaderRunning(
      markDocumentMergeDrafted(
        documentWorkflow({ merge: { ...makeWorkflow().merge, threadId: mergeId } }),
        { turnId: "merge", draftPlanId: "plan-merge", readerThreadId: readerId, updatedAt: NOW },
      ),
      NOW,
    );
    harness = await createHarness(
      makeReadModel({
        workflow: draft,
        threads: [
          completedDocumentThread(mergeId, "merge", documentMarkdown),
          makeThread({
            id: readerId,
            session: {
              threadId: readerId,
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("reader-in-flight"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();
    const failure = makeEvent("thread.session-set", {
      threadId: readerId,
      session: {
        threadId: readerId,
        status: "error",
        providerName: "claudeAgent",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: "503 overloaded",
        lastErrorRetryability: "retryable",
        turnCostUsd: 0.12,
        updatedAt: NOW,
      },
    });
    const recordFailedReaderTurn = () => {
      const requestedAt = harness!.getSnapshot().planningWorkflows[0]!.readerPass!.readerStartedAt!;
      harness!.setSnapshot({
        ...harness!.getSnapshot(),
        threads: harness!.getSnapshot().threads.map((thread) =>
          thread.id === readerId
            ? {
                ...thread,
                latestTurn: {
                  turnId: TurnId.makeUnsafe(`failed-${requestedAt}`),
                  state: "error",
                  requestedAt,
                  startedAt: requestedAt,
                  completedAt: new Date().toISOString(),
                  assistantMessageId: null,
                },
              }
            : thread,
        ),
      });
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      recordFailedReaderTurn();
      await harness.emit(failure);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(turnStartsForThread(harness.dispatched, readerId)).toHaveLength(attempt);
      expect(turnStartsForThread(harness.dispatched, readerId).at(-1)?.provider).toBe(
        draft.readerSlot!.provider,
      );
    }
    recordFailedReaderTurn();
    await harness.emit(failure);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(turnStartsForThread(harness.dispatched, readerId)).toHaveLength(2);
    expect(harness.getSnapshot().planningWorkflows[0]!.readerPass).toMatchObject({
      status: "error",
      errorStage: "reader",
      retryCount: 2,
    });
    expect(harness.getSnapshot().planningWorkflows[0]!.totalCostUsd).toBeCloseTo(0.36);
  });
  it("keeps a finished document ready after a failed refinement session", async () => {
    const mergeId = ThreadId.makeUnsafe("finished-doc");
    const workflow = documentWorkflow({
      merge: {
        ...makeWorkflow().merge,
        threadId: mergeId,
        status: "manual_review",
        approvedPlanId: "plan-merge",
        turnId: "merge",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [completedDocumentThread(mergeId, "merge", documentMarkdown)],
      }),
    );
    await harness.start();
    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: mergeId,
        session: {
          threadId: mergeId,
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "Connection lost",
          updatedAt: NOW,
          turnCostUsd: 0.25,
        },
      }),
    );
    await waitFor(() => harness!.getSnapshot().planningWorkflows[0]!.totalCostUsd === 0.25);
    expect(harness.getSnapshot().planningWorkflows[0]!.merge).toMatchObject({
      status: "manual_review",
      approvedPlanId: "plan-merge",
      error: null,
    });
  });
  function oversizedReviewSnapshot(
    options: {
      retry?: boolean;
      planSize?: number;
      acceptedFirst?: boolean;
      exhaustedSecond?: boolean;
    } = {},
  ) {
    const base = makeWorkflow();
    const implementation = makeImplementation({
      worktreePath: "/tmp/android-implementation",
      status: options.retry ? "error" : "implemented",
      errorStage: options.retry ? "review-setup" : null,
      error: options.retry
        ? "Implementation review inputs rendered prompt is 157166 characters; maximum is 116000."
        : null,
      implementationTurnId: "implementation-turn",
      reviewArtifact: {
        sourceThreadId: ThreadId.makeUnsafe("implementation-thread"),
        sourceTurnCount: 1,
        patchText: `diff --git a/large.ts b/large.ts\n${"+payload\n".repeat(13_000)}`,
        fullPatchHash: "persisted-full-patch-hash",
        truncated: true,
        truncationReason: "Original capture limit.",
        createdAt: NOW,
      },
      codeReviews: [base.branchA, base.branchB].map((branch) => ({
        reviewerLabel: `Author ${branch.branchId}`,
        reviewerSlot: branch.authorSlot,
        threadId: ThreadId.makeUnsafe(`code-review-${branch.branchId}`),
        status: "pending",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      })),
    });
    const workflow = makeWorkflow({
      templateId: "builtin.planning.dual",
      templateVersion: 2,
      implementation,
    });
    return makeReadModel({
      workflow,
      threads: [
        makeThread({
          id: ThreadId.makeUnsafe("merge-thread"),
          proposedPlans: [
            {
              id: "approved-plan",
              turnId: TurnId.makeUnsafe("merge-turn"),
              planMarkdown: `# Approved plan\n${"p".repeat(options.planSize ?? 38_000)}`,
              implementedAt: null,
              implementationThreadId: null,
              createdAt: NOW,
              updatedAt: NOW,
            },
          ],
        }),
        // No implementation user message: review setup must not require or replay one.
        makeThread({
          id: ThreadId.makeUnsafe("implementation-thread"),
          worktreePath: implementation.worktreePath ?? null,
        }),
        ...(options.acceptedFirst
          ? [makeThread({ id: ThreadId.makeUnsafe("code-review-a") })]
          : []),
        ...(options.exhaustedSecond
          ? [
              makeThread({
                id: ThreadId.makeUnsafe("code-review-b"),
                estimatedContextTokens: 2_000_000,
              }),
            ]
          : []),
      ],
    });
  }

  it.each([false, true])(
    "budgets saved implementation review artifacts on %s retry",
    async (retry) => {
      const snapshot = oversizedReviewSnapshot({ retry });
      harness = await createHarness(snapshot);
      if (retry)
        await Effect.runPromise(
          harness.service.retryWorkflow({ workflowId: snapshot.planningWorkflows[0]!.id }),
        );
      else await harness.start();
      await waitFor(
        () =>
          turnStartsForThread(harness!.dispatched, ThreadId.makeUnsafe("code-review-b")).length ===
          1,
      );
      for (const branch of ["a", "b"]) {
        const starts = turnStartsForThread(
          harness.dispatched,
          ThreadId.makeUnsafe(`code-review-${branch}`),
        );
        expect(
          harness.getSnapshot().threads.find((thread) => thread.id === starts[0]?.threadId),
        ).toMatchObject({ worktreePath: "/tmp/android-implementation", branch: null });
        expect(starts).toHaveLength(1);
        expect(starts[0]!.message.text.length).toBeLessThanOrEqual(116_000);
        expect(starts[0]!.message.text).toContain(
          snapshot.threads[0]!.proposedPlans[0]!.planMarkdown,
        );
        expect(starts[0]!.message.text).toContain("Original capture limit.");
        expect(starts[0]!.message.text).toContain(
          "## Implementation Worktree\n\n/tmp/android-implementation",
        );
      }
      expect(
        turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("implementation-thread")),
      ).toHaveLength(0);
      expect(harness.getSnapshot().planningWorkflows[0]!.implementation!.reviewArtifact).toEqual(
        snapshot.planningWorkflows[0]!.implementation!.reviewArtifact,
      );
      expect(harness.getSnapshot().planningWorkflows[0]!.implementation!.error).toBeNull();
    },
  );

  it.each(["startup", "retry", "capture failure"])(
    "captures a completed checkpoint on %s before dispatch",
    async (mode) => {
      const base = oversizedReviewSnapshot({ retry: mode === "retry", planSize: 42 });
      const workflow = base.planningWorkflows[0]!;
      const implementation = workflow.implementation!;
      const id = implementation.threadId!;
      const snapshot = {
        ...base,
        planningWorkflows: [
          { ...workflow, implementation: { ...implementation, reviewArtifact: null } },
        ],
        threads: base.threads.map((thread) =>
          thread.id !== id
            ? thread
            : {
                ...thread,
                checkpoints: [
                  {
                    turnId: TurnId.makeUnsafe(implementation.implementationTurnId!),
                    checkpointTurnCount: 1,
                    checkpointRef: CheckpointRef.makeUnsafe("refs/checkpoints/completed"),
                    status: "ready" as const,
                    files: [],
                    assistantMessageId: null,
                    completedAt: NOW,
                  },
                ],
              },
        ),
      };
      const patch =
        "diff --git a/diagrams.generated.json b/diagrams.generated.json\n+" +
        "g".repeat(921_000) +
        "\n" +
        ["menu", "theme", "router"]
          .map(
            (name) =>
              "diff --git a/" +
              name +
              " b/" +
              name +
              "\n+" +
              name +
              "-marker" +
              "x".repeat(31_500) +
              "\n",
          )
          .join("");
      const bounded = truncatePatchAtFileBoundary(patch, false);
      const artifact = {
        patchText: bounded.patch,
        fullPatchHash: createHash("sha256").update(patch).digest("hex"),
        truncated: bounded.truncated,
        truncationReason: bounded.reason,
      };
      const reviewPatch = vi.fn<CheckpointDiffQueryShape["getImplementationReviewPatch"]>(() =>
        mode === "capture failure"
          ? Effect.fail(
              new CheckpointInvariantError({ operation: "test", detail: "capture failed" }),
            )
          : Effect.succeed(artifact),
      );
      harness = await createHarness(snapshot, { reviewPatch });
      if (mode === "retry")
        await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
      else await harness.start();
      await waitFor(() =>
        mode === "capture failure"
          ? harness!.getSnapshot().planningWorkflows[0]!.implementation!.status === "error"
          : turnStartsForThread(harness!.dispatched, ThreadId.makeUnsafe("code-review-b"))
              .length === 1,
      );
      expect(reviewPatch.mock.calls).toEqual([[{ threadId: id, toTurnCount: 1 }]]);
      expect(turnStartsForThread(harness.dispatched, id)).toHaveLength(0);
      if (mode === "capture failure") {
        expect(harness.getSnapshot().planningWorkflows[0]!.implementation).toMatchObject({
          errorStage: "review-setup",
          reviewArtifact: null,
        });
        expect(harness.dispatched.filter((c) => c.type === "thread.turn.start")).toHaveLength(0);
        return;
      }
      const persisted = harness.dispatched.findIndex(
        (c) =>
          c.type === "project.workflow.upsert" &&
          c.workflow.implementation?.reviewArtifact?.fullPatchHash === artifact.fullPatchHash,
      );
      expect(persisted).toBeGreaterThanOrEqual(0);
      expect(persisted).toBeLessThan(
        harness.dispatched.findIndex((c) => c.type === "thread.turn.start"),
      );
      for (const branch of ["a", "b"]) {
        const starts = turnStartsForThread(
          harness.dispatched,
          ThreadId.makeUnsafe("code-review-" + branch),
        );
        expect(starts).toHaveLength(1);
        for (const value of [
          "menu-marker",
          "theme-marker",
          "router-marker",
          "diagrams.generated.json",
          artifact.fullPatchHash,
        ])
          expect(starts[0]!.message.text).toContain(value);
      }
    },
  );

  it("retries review setup without duplicating a review with accepted delivery", async () => {
    const snapshot = oversizedReviewSnapshot({ retry: true, acceptedFirst: true });
    const recheckDelivery = vi.fn<ProviderTurnDeliveryWorkerShape["recheck"]>((threadId) =>
      Effect.succeed(
        threadId === "code-review-a" ? makeProviderTurnDelivery(threadId, "accepted") : null,
      ),
    );
    harness = await createHarness(snapshot, { recheckDelivery });
    await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: snapshot.planningWorkflows[0]!.id }),
    );
    expect(
      turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("code-review-a")),
    ).toHaveLength(0);
    expect(
      turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("code-review-b")),
    ).toHaveLength(1);
    expect(recheckDelivery).not.toHaveBeenCalledWith("implementation-thread");
  });

  it.each(["characters", "second-reviewer-context"])(
    "preflights both implementation reviews before fan-out on %s overflow",
    async (kind) => {
      const snapshot = oversizedReviewSnapshot({
        retry: true,
        ...(kind === "characters" ? { planSize: 116_000 } : { exhaustedSecond: true }),
      });
      harness = await createHarness(snapshot);
      await Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: snapshot.planningWorkflows[0]!.id }),
      );
      expect(
        harness.dispatched.filter(
          (command) => command.type === "thread.create" || command.type === "thread.turn.start",
        ),
      ).toHaveLength(0);
      expect(harness.getSnapshot().planningWorkflows[0]!.implementation).toMatchObject({
        status: "error",
        errorStage: "review-setup",
      });
      expect(harness.getSnapshot().planningWorkflows[0]!.implementation!.error).toContain(
        "requirement",
      );
    },
  );

  async function expectPlanSavedBranchRepinSkipped(input: {
    readonly reviews?: PlanningWorkflow["branchA"]["reviews"];
    readonly mergeStatus?: PlanningWorkflow["merge"]["status"];
    readonly branchUpdatedAt?: string;
    readonly finalRequestedAt?: string;
    readonly trigger?: "message-sent" | "proposed-plan-upserted";
  }) {
    const savedTurnId = TurnId.makeUnsafe("saved-plan-turn-a");
    const finalTurnId = TurnId.makeUnsafe("final-turn-a");
    const savedAt = "2026-03-26T12:00:00.000Z";
    const finalAt = "2026-03-26T12:02:00.000Z";
    const mergeStatus = input.mergeStatus ?? "not_started";
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: savedTurnId,
        reviews: input.reviews ?? [],
        status: "plan_saved",
        updatedAt: input.branchUpdatedAt ?? savedAt,
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: null,
        reviews: [],
        status: "authoring",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: mergeStatus === "not_started" ? null : ThreadId.makeUnsafe("merge-thread"),
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: mergeStatus,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: finalTurnId,
              state: "completed",
              requestedAt: input.finalRequestedAt ?? finalAt,
              startedAt: input.finalRequestedAt ?? finalAt,
              completedAt: input.finalRequestedAt ?? finalAt,
              assistantMessageId: MessageId.makeUnsafe("assistant-final-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: finalAt,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-saved-a"),
                role: "assistant",
                text: "SAVED_PLAN_A",
                turnId: savedTurnId,
                streaming: false,
                createdAt: savedAt,
                updatedAt: savedAt,
              },
              {
                id: MessageId.makeUnsafe("assistant-final-a"),
                role: "assistant",
                text: "FINAL_PLAN_A_SHOULD_NOT_PIN",
                turnId: finalTurnId,
                streaming: false,
                createdAt: finalAt,
                updatedAt: finalAt,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("saved-plan-a"),
                turnId: savedTurnId,
                planMarkdown: "SAVED_PLAN_A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: savedAt,
                updatedAt: savedAt,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    if ((input.trigger ?? "proposed-plan-upserted") === "message-sent") {
      await harness.emit(
        makeEvent(
          "thread.message-sent",
          {
            threadId: ThreadId.makeUnsafe("author-a"),
            messageId: MessageId.makeUnsafe("assistant-final-a"),
            role: "assistant",
            text: "FINAL_PLAN_A_SHOULD_NOT_PIN",
            turnId: finalTurnId,
            streaming: false,
            createdAt: finalAt,
            updatedAt: finalAt,
          },
          finalAt,
        ),
      );
    } else {
      await harness.emit(
        makeEvent(
          "thread.proposed-plan-upserted",
          {
            threadId: ThreadId.makeUnsafe("author-a"),
            proposedPlan: {
              id: OrchestrationProposedPlanId.makeUnsafe("final-plan-a"),
              turnId: finalTurnId,
              planMarkdown: "FINAL_PLAN_A_SHOULD_NOT_PIN",
              implementedAt: null,
              implementationThreadId: null,
              createdAt: finalAt,
              updatedAt: finalAt,
            },
          },
          finalAt,
        ),
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 50));

    const currentWorkflow = harness.getSnapshot().planningWorkflows[0];
    expect(currentWorkflow?.branchA.planTurnId).toBe(savedTurnId);
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "project.workflow.upsert" &&
          command.workflow.branchA.planTurnId === finalTurnId,
      ),
    ).toBe(false);
  }

  it("rejects startImplementation unless the merge is ready for manual review", async () => {
    const workflow = makeWorkflow({
      merge: {
        ...makeWorkflow().merge,
        status: "in_progress",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [makeThread({ id: ThreadId.makeUnsafe("merge-thread") })],
      }),
    );

    await expect(
      Effect.runPromise(
        harness.service.startImplementation({
          workflowId: workflow.id,
          provider: "codex",
          model: "gpt-5-codex",
        }),
      ),
    ).rejects.toThrow("not ready for implementation");
  });

  it("starts workflow authoring threads in plan interaction mode", async () => {
    harness = await createHarness(makeReadModel({}));

    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Workflow",
        requirementPrompt: "Investigate the bug and propose a fix",
        selfReviewEnabled: true,
        branchA: { provider: "codex", model: "gpt-5-codex" },
        branchB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        merge: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    const authorCommands = harness.dispatched.filter(
      (
        command,
      ): command is Extract<
        OrchestrationCommand,
        { type: "thread.create" | "thread.turn.start" }
      > =>
        (command.type === "thread.create" && command.branch !== null) ||
        command.type === "thread.turn.start",
    );

    expect(authorCommands).not.toHaveLength(0);
    expect(authorCommands.every((command) => command.interactionMode === "plan")).toBe(true);
    const authorTurns = authorCommands.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    expect(
      authorTurns.find((command) => command.provider === "claudeAgent")?.message.text,
    ).toContain("Prefer dedicated tools over shell commands");
    expect(authorTurns.find((command) => command.provider === "codex")?.message.text).toContain(
      "prefer `rg` and `rg --files`",
    );
  });

  it("creates workflow thread titles without repeating the workflow name", async () => {
    harness = await createHarness(makeReadModel({}));

    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Code review-only workflow",
        requirementPrompt: "Investigate the bug and propose a fix",
        selfReviewEnabled: true,
        branchA: { provider: "codex", model: "gpt-5-codex" },
        branchB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        merge: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    const createdThreads = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
        command.type === "thread.create",
    );
    const createdTitles = createdThreads.map((command) => command.title);

    expect(createdTitles).toContain("Branch A");
    expect(createdTitles).toContain("Branch B");
    // Lanes are not Git branches; recording them trips the send-time branch check.
    expect(createdThreads.map((command) => command.branch)).toEqual([null, null]);
    expect(createdTitles).not.toContain("Code review-only workflow Branch A");
    expect(createdTitles).not.toContain("Code review-only workflow Branch B");
  });

  it("creates a fallback-titled workflow immediately and upserts the generated title later", async () => {
    harness = await createHarness(makeReadModel({}));
    const activeHarness = harness;
    if (!activeHarness) {
      throw new Error("Harness not initialized.");
    }
    const generatedTitle = Promise.withResolvers<{ title: string }>();
    activeHarness.generateThreadTitle.mockImplementationOnce(() =>
      Effect.promise(() => generatedTitle.promise),
    );

    const workflowId = await Effect.runPromise(
      activeHarness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        requirementPrompt: "  Build workflow auto-title generation.  ",
        titleGenerationModel: "custom/title-model",
        selfReviewEnabled: true,
        branchA: { provider: "codex", model: "gpt-5-codex" },
        branchB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        merge: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    const createCommand = activeHarness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "project.workflow.create" }> =>
        command.type === "project.workflow.create",
    );
    expect(workflowId).toBe(createCommand?.workflowId);
    expect(createCommand?.title).toBe("Build workflow auto-title generation");

    await waitFor(() => activeHarness.generateThreadTitle.mock.calls.length === 1);
    expect(activeHarness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      cwd: "/tmp/project",
      message: "  Build workflow auto-title generation.  ",
      model: "custom/title-model",
    });
    expect(
      activeHarness.getSnapshot().planningWorkflows.find((workflow) => workflow.id === workflowId)
        ?.title,
    ).toBe("Build workflow auto-title generation");

    generatedTitle.resolve({ title: "Ship automatic workflow titles" });
    await activeHarness.drain();

    expect(
      activeHarness.getSnapshot().planningWorkflows.find((workflow) => workflow.id === workflowId)
        ?.title,
    ).toBe("Ship automatic workflow titles");
  });

  it("skips workflow title generation when a manual title is provided", async () => {
    harness = await createHarness(makeReadModel({}));

    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Manual workflow title",
        requirementPrompt: "Build workflow auto-title generation",
        titleGenerationModel: "custom/title-model",
        selfReviewEnabled: true,
        branchA: { provider: "codex", model: "gpt-5-codex" },
        branchB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        merge: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    await harness.drain();
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    expect(
      harness.dispatched.find(
        (command): command is Extract<OrchestrationCommand, { type: "project.workflow.create" }> =>
          command.type === "project.workflow.create",
      )?.title,
    ).toBe("Manual workflow title");
  });

  it("does not upsert a generated title after the workflow is deleted", async () => {
    harness = await createHarness(makeReadModel({}));
    const activeHarness = harness;
    if (!activeHarness) {
      throw new Error("Harness not initialized.");
    }
    const generatedTitle = Promise.withResolvers<{ title: string }>();
    activeHarness.generateThreadTitle.mockImplementationOnce(() =>
      Effect.promise(() => generatedTitle.promise),
    );

    const workflowId = await Effect.runPromise(
      activeHarness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        requirementPrompt: "Review workflow title deletion races",
        selfReviewEnabled: true,
        branchA: { provider: "codex", model: "gpt-5-codex" },
        branchB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        merge: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    await waitFor(() => activeHarness.generateThreadTitle.mock.calls.length === 1);
    await Effect.runPromise(activeHarness.service.deleteWorkflow(workflowId));

    generatedTitle.resolve({ title: "Should not apply" });
    await activeHarness.drain();

    const workflow = activeHarness
      .getSnapshot()
      .planningWorkflows.find((entry) => entry.id === workflowId);
    expect(workflow?.deletedAt).not.toBeNull();
    expect(workflow?.title).toBe("Review workflow title deletion races");
  });

  it("applies a generated title after the workflow is archived", async () => {
    harness = await createHarness(makeReadModel({}));
    const activeHarness = harness;
    if (!activeHarness) {
      throw new Error("Harness not initialized.");
    }
    const generatedTitle = Promise.withResolvers<{ title: string }>();
    activeHarness.generateThreadTitle.mockImplementationOnce(() =>
      Effect.promise(() => generatedTitle.promise),
    );

    const workflowId = await Effect.runPromise(
      activeHarness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        requirementPrompt: "Review workflow title archive races",
        selfReviewEnabled: true,
        branchA: { provider: "codex", model: "gpt-5-codex" },
        branchB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        merge: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    await waitFor(() => activeHarness.generateThreadTitle.mock.calls.length === 1);
    await Effect.runPromise(activeHarness.service.archiveWorkflow(workflowId));

    generatedTitle.resolve({ title: "Archived workflow title still updates" });
    await activeHarness.drain();

    const workflow = activeHarness
      .getSnapshot()
      .planningWorkflows.find((entry) => entry.id === workflowId);
    expect(workflow?.archivedAt).not.toBeNull();
    expect(workflow?.title).toBe("Archived workflow title still updates");
  });

  it.each([false, true])(
    "deletes a workflow with one atomic command (deleteThreads=%s)",
    async (deleteThreads) => {
      const workflow = makeWorkflow();
      harness = await createHarness(makeReadModel({ workflow }));
      const result = await Effect.runPromise(
        harness.service.deleteWorkflow(workflow.id, deleteThreads),
      );
      const commands = harness.dispatched.filter(
        (command) =>
          command.type === "project.workflow.delete" || command.type === "project.workflow.archive",
      );
      expect(commands).toEqual([
        expect.objectContaining({
          type: "project.workflow.delete",
          workflowId: workflow.id,
          deleteThreads,
        }),
      ]);
      // This narrow engine fixture commits no child events; never guess its IDs.
      expect(result).toEqual(deleteThreads ? { deletedThreadIds: [] } : undefined);
    },
  );

  it("archives and unarchives workflows without deleting them", async () => {
    const workflow = makeWorkflow();
    harness = await createHarness(makeReadModel({ workflow }));

    await Effect.runPromise(harness.service.archiveWorkflow(workflow.id));

    const archivedWorkflow = harness
      .getSnapshot()
      .planningWorkflows.find((entry) => entry.id === workflow.id);
    expect(archivedWorkflow?.archivedAt).not.toBeNull();
    expect(archivedWorkflow?.deletedAt).toBeNull();

    await Effect.runPromise(harness.service.unarchiveWorkflow(workflow.id));

    const unarchivedWorkflow = harness
      .getSnapshot()
      .planningWorkflows.find((entry) => entry.id === workflow.id);
    expect(unarchivedWorkflow?.archivedAt).toBeNull();
    expect(unarchivedWorkflow?.deletedAt).toBeNull();
  });

  it("reconciles pending stages on restore without retrying an interrupted turn", async () => {
    const base = makeWorkflow();
    const workflow = makeWorkflow({
      branchA: { ...base.branchA, status: "pending" },
      branchB: { ...base.branchB, status: "authoring" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: workflow.branchA.authorThreadId }),
          makeThread({ id: workflow.branchB.authorThreadId }),
        ],
      }),
    );
    await Effect.runPromise(harness.service.archiveWorkflow(workflow.id));
    await Promise.all([
      Effect.runPromise(harness.service.unarchiveWorkflow(workflow.id)),
      Effect.runPromise(harness.service.unarchiveWorkflow(workflow.id)),
    ]);
    const starts = harness.dispatched.filter((command) => command.type === "thread.turn.start");
    expect(starts.map((command) => command.threadId)).toEqual([workflow.branchA.authorThreadId]);
    expect(harness.getSnapshot().planningWorkflows[0]?.branchB.status).toBe("error");
  });

  it("accepts repeated archive and restore requests", async () => {
    const archivedWorkflow = makeWorkflow({ archivedAt: NOW });
    harness = await createHarness(makeReadModel({ workflow: archivedWorkflow }));

    await expect(
      Effect.runPromise(harness.service.archiveWorkflow(archivedWorkflow.id)),
    ).resolves.toBeUndefined();

    const activeWorkflow = makeWorkflow({
      id: PlanningWorkflowId.makeUnsafe("workflow-2"),
    });
    harness = await createHarness(makeReadModel({ workflow: activeWorkflow }));

    await expect(
      Effect.runPromise(harness.service.unarchiveWorkflow(activeWorkflow.id)),
    ).resolves.toBeUndefined();
  });

  it("rejects startImplementation when implementation already exists", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [],
        status: "implementing",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [makeThread({ id: ThreadId.makeUnsafe("merge-thread") })],
      }),
    );

    await expect(
      Effect.runPromise(
        harness.service.startImplementation({
          workflowId: workflow.id,
          provider: "codex",
          model: "gpt-5-codex",
        }),
      ),
    ).rejects.toThrow("already been started");
  });

  it("rejects startImplementation for archived workflows", async () => {
    const workflow = makeWorkflow({ archivedAt: NOW });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await expect(
      Effect.runPromise(
        harness.service.startImplementation({
          workflowId: workflow.id,
          provider: "codex",
          model: "gpt-5-codex",
        }),
      ),
    ).rejects.toThrow("Restore the workflow");

    expect(harness.dispatched.some((command) => command.type === "thread.turn.start")).toBe(false);
  });

  it("resumes implementation setup from persisted intent after thread creation fails", async () => {
    const workflow = makeWorkflow({ templateId: "builtin.planning.dual", templateVersion: 2 });
    let failImplementationThreadCreate = true;
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
      {
        dispatchDefect: (command) => {
          if (
            failImplementationThreadCreate &&
            command.type === "thread.create" &&
            command.title === "Implementation"
          ) {
            failImplementationThreadCreate = false;
            return new Error("injected implementation thread creation failure");
          }
          return null;
        },
      },
    );

    await expect(
      Effect.runPromise(
        harness.service.startImplementation({
          workflowId: workflow.id,
          provider: "codex",
          model: "gpt-5-codex",
          runtimeMode: "auto-accept-edits",
        }),
      ),
    ).rejects.toThrow("injected implementation thread creation failure");

    const failed = harness.getSnapshot().planningWorkflows[0]?.implementation;
    expect(failed).toMatchObject({
      status: "error",
      errorStage: "implementation-start",
      runtimeMode: "auto-accept-edits",
      branch: null,
      worktreePath: null,
    });
    const intendedThreadId = failed?.threadId;
    expect(intendedThreadId).not.toBeNull();

    await expect(
      Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id })),
    ).resolves.toEqual({ status: "started" });

    expect(
      harness.dispatched.filter(
        (command) => command.type === "thread.create" && command.threadId === intendedThreadId,
      ),
    ).toHaveLength(1);
    expect(turnStartsForThread(harness.dispatched, intendedThreadId!)).toHaveLength(1);
    expect(harness.getSnapshot().planningWorkflows[0]?.implementation?.status).toBe("implementing");
  });

  it("does not duplicate implementation delivery when the post-dispatch upsert fails", async () => {
    const workflow = makeWorkflow({ templateId: "builtin.planning.dual", templateVersion: 2 });
    let turnWasDispatched = false;
    let failPostDispatchUpsert = true;
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
      {
        recheckDelivery: (threadId) =>
          Effect.succeed(
            turnWasDispatched
              ? {
                  ...makeProviderTurnDelivery(threadId, "pending"),
                  createdAt: "9999-12-31T23:59:59.999Z",
                }
              : null,
          ),
        dispatchDefect: (command) => {
          if (command.type === "thread.turn.start") turnWasDispatched = true;
          if (
            turnWasDispatched &&
            failPostDispatchUpsert &&
            command.type === "project.workflow.upsert" &&
            command.workflow.implementation?.status === "implementing"
          ) {
            failPostDispatchUpsert = false;
            return new Error("injected post-dispatch workflow upsert failure");
          }
          return null;
        },
      },
    );

    await expect(
      Effect.runPromise(
        harness.service.startImplementation({
          workflowId: workflow.id,
          provider: "codex",
          model: "gpt-5-codex",
        }),
      ),
    ).rejects.toThrow("post-dispatch workflow upsert failure");

    const implementationThreadId =
      harness.getSnapshot().planningWorkflows[0]?.implementation?.threadId;
    expect(implementationThreadId).not.toBeNull();
    expect(turnStartsForThread(harness.dispatched, implementationThreadId!)).toHaveLength(1);

    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
    expect(turnStartsForThread(harness.dispatched, implementationThreadId!)).toHaveLength(1);
    expect(harness.getSnapshot().planningWorkflows[0]?.implementation?.status).toBe("implementing");
  });

  it("rejects retryWorkflow for archived workflows", async () => {
    const workflow = makeWorkflow({
      archivedAt: NOW,
      branchA: {
        ...makeWorkflow().branchA,
        status: "error",
        error: "Authoring failed.",
      },
    });
    harness = await createHarness(makeReadModel({ workflow }));

    await expect(
      Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id })),
    ).rejects.toThrow("Restore the workflow");

    expect(harness.dispatched.some((command) => command.type === "thread.turn.start")).toBe(false);
  });

  it("starts implementation from the pinned approved merged plan and links sourceProposedPlan", async () => {
    const workflow = makeWorkflow();
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "older-plan",
                turnId: TurnId.makeUnsafe("merge-turn-old"),
                planMarkdown: "# Older plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn-approved"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
              {
                id: "latest-plan",
                turnId: TurnId.makeUnsafe("merge-turn-latest"),
                planMarkdown: "# Latest plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
      { checkoutBranch: "main" },
    );

    await Effect.runPromise(
      harness.service.startImplementation({
        workflowId: workflow.id,
        provider: "codex",
        model: "gpt-5-codex",
        runtimeMode: "approval-required",
      }),
    );

    const turnStart = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    const threadCreate = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
        command.type === "thread.create",
    );
    const workflowUpsert = lastWorkflowUpsert(harness.dispatched);

    expect(threadCreate).toBeDefined();
    expect(threadCreate?.branch).toBe("main");
    expect(turnStart?.expectedLocalCheckout).toEqual({ cwd: "/tmp/project", branch: "main" });
    expect(workflowUpsert?.workflow.implementation?.branch).toBe("main");
    expect(workflowUpsert?.workflow.implementation?.localWorkspaceRoot).toBe("/tmp/project");
    expect(workflowUpsert?.workflow.implementation?.implementationDispatchCommandId).toBe(
      turnStart?.commandId,
    );
    expect(turnStart?.message.text).toContain("checkout assigned to this thread");
    if (!threadCreate) {
      throw new Error("Expected implementation thread.create command.");
    }

    expect(threadCreate?.threadReferences).toHaveLength(1);
    expect(threadCreate.threadReferences?.[0]).toMatchObject({
      relation: "source",
      threadId: "merge-thread",
    });
    expect(typeof threadCreate.threadReferences?.[0]?.createdAt).toBe("string");
    expect(turnStart?.sourceProposedPlan).toEqual({
      threadId: "merge-thread",
      planId: "approved-plan",
    });
    expect(turnStart?.message.text).toContain("# Approved plan");
    expect(turnStart?.message.text).toContain(
      "Read the relevant existing code before modifying it",
    );
    expect(turnStart?.message.text).toContain("prefer `rg` and `rg --files`");
    expect(turnStart?.interactionMode).toBe("default");
    expect(workflowUpsert?.workflow.implementation?.status).toBe("implementing");
  });

  it("starts implementation from a newer unimplemented merge plan when approval re-pin is pending", async () => {
    const refinedAt = "2026-03-26T12:05:00.000Z";
    const workflow = makeWorkflow({
      merge: {
        ...makeWorkflow().merge,
        approvedPlanId: "approved-plan",
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn-approved"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
              {
                id: "refined-plan",
                turnId: TurnId.makeUnsafe("merge-turn-refined"),
                planMarkdown: "# Refined plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: refinedAt,
                updatedAt: refinedAt,
              },
            ],
          }),
        ],
      }),
    );

    await Effect.runPromise(
      harness.service.startImplementation({
        workflowId: workflow.id,
        provider: "codex",
        model: "gpt-5-codex",
      }),
    );

    const turnStart = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    const workflowUpsert = lastWorkflowUpsert(harness.dispatched);

    expect(turnStart?.sourceProposedPlan).toEqual({
      threadId: "merge-thread",
      planId: "refined-plan",
    });
    expect(turnStart?.message.text).toContain("# Refined plan");
    expect(turnStart?.message.text).not.toContain("# Approved plan");
    expect(workflowUpsert?.workflow.merge.approvedPlanId).toBe("refined-plan");
    expect(workflowUpsert?.workflow.merge.turnId).toBe("merge-turn-refined");
    expect(workflowUpsert?.workflow.implementation?.status).toBe("implementing");
  });

  it.each(["outside Git", "unreadable", "detached", "placeholder"])(
    "checks the Local implementation checkout at setup: %s",
    async (scenario) => {
      const workflow = makeWorkflow();
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            makeThread({
              id: ThreadId.makeUnsafe("merge-thread"),
              proposedPlans: [
                {
                  id: "approved-plan",
                  turnId: TurnId.makeUnsafe("merge-turn"),
                  planMarkdown: "# Approved plan",
                  implementedAt: null,
                  implementationThreadId: null,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
            }),
          ],
        }),
        scenario === "detached"
          ? { checkoutBranch: null }
          : scenario === "placeholder"
            ? { checkoutBranch: buildPlaceholderBranchName({ sourceText: "draft" }) }
            : scenario === "unreadable"
              ? { checkoutError: "timed out" }
              : {},
      );

      const start = harness.service.startImplementation({
        workflowId: workflow.id,
        provider: "codex",
        model: "gpt-5-codex",
        envMode: "local",
      });
      if (scenario !== "outside Git") {
        await expect(Effect.runPromise(start)).rejects.toThrow(
          scenario === "unreadable" ? "Could not read" : "non-placeholder branch",
        );
        expect(harness.dispatched.some((command) => command.type === "thread.create")).toBe(false);
        return;
      }
      await Effect.runPromise(start);

      const threadCreate = harness.dispatched.find(
        (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
          command.type === "thread.create",
      );
      expect(threadCreate?.branch).toBeNull();
      expect(threadCreate?.worktreePath).toBeNull();
      expect(harness.createWorktree).not.toHaveBeenCalled();
    },
  );

  it("creates a worktree and links branch/path on thread.create when envMode=worktree", async () => {
    const workflow = makeWorkflow();
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await Effect.runPromise(
      harness.service.startImplementation({
        workflowId: workflow.id,
        provider: "codex",
        model: "gpt-5-codex",
        envMode: "worktree",
        baseBranch: "main",
      }),
    );

    expect(harness.createWorktree).toHaveBeenCalledTimes(1);
    const createWorktreeArgs = harness.createWorktree.mock.calls[0]?.[0];
    expect(createWorktreeArgs?.cwd).toBe("/tmp/project");
    expect(createWorktreeArgs?.branch).toBe("main");
    expect(createWorktreeArgs?.newBranch).toMatch(/^f5\/wip\/[a-z0-9][a-z0-9-]*$/);
    expect(createWorktreeArgs?.path).toBe(
      `/tmp/project/worktrees/${createWorktreeArgs!.newBranch!.replaceAll("/", "-")}`,
    );

    const threadCreate = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
        command.type === "thread.create",
    );
    expect(threadCreate?.branch).toBe(createWorktreeArgs?.newBranch);
    expect(threadCreate?.worktreePath).toBe(createWorktreeArgs?.path);
  });

  it("rejects startImplementation when envMode=worktree without a base branch", async () => {
    const workflow = makeWorkflow();
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await expect(
      Effect.runPromise(
        harness.service.startImplementation({
          workflowId: workflow.id,
          provider: "codex",
          model: "gpt-5-codex",
          envMode: "worktree",
        }),
      ),
    ).rejects.toThrow("base branch is required");
    expect(harness.createWorktree).not.toHaveBeenCalled();
  });

  it("does not start code reviews from diff capture while the implementation turn is still running", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [],
        status: "implementing",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-turn"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("implementation-turn"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-old"),
                role: "assistant",
                text: "Old implementation output",
                turnId: TurnId.makeUnsafe("older-turn"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        turnId: TurnId.makeUnsafe("implementation-turn"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("checkpoint-1"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: NOW,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title.includes("Code Review"),
      ),
    ).toBe(false);
    expect(lastWorkflowUpsert(harness.dispatched)).toBeNull();
  });

  it("starts code reviews exactly once after the implementation reaches a final ready state", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [],
        status: "implementing",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-turn"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("implementation-turn"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
        ],
      }),
    );
    await harness.start();

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-turn"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              processingQuiescedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-implementation"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-implementation"),
                role: "assistant",
                text: "Implementation complete",
                turnId: TurnId.makeUnsafe("implementation-turn"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    const readyEvent = makeEvent("thread.session-set", {
      threadId: ThreadId.makeUnsafe("implementation-thread"),
      session: {
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        status: "ready",
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: NOW,
      },
    });

    await harness.emit(readyEvent);

    await waitFor(() => {
      const createdReviewThreads = harness!.dispatched.filter(
        (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
          command.type === "thread.create" && command.title.includes("Code Review"),
      );
      return createdReviewThreads.length === 2;
    });

    await harness.emit(readyEvent);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const createdReviewThreads = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
        command.type === "thread.create" && command.title.includes("Code Review"),
    );
    const reviewTurnStarts = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" &&
        command.threadId !== ThreadId.makeUnsafe("implementation-thread"),
    );
    const latestUpsert = lastWorkflowUpsert(harness.dispatched);

    expect(createdReviewThreads).toHaveLength(2);
    expect(createdReviewThreads.map((command) => command.title)).toEqual([
      "Code Review (Author A (codex:gpt-5-codex))",
      "Code Review (Author B (claudeAgent:claude-sonnet-4-5))",
    ]);
    expect(
      reviewTurnStarts.find((command) => command.provider === "claudeAgent")?.message.text,
    ).toContain("Prefer dedicated tools over shell commands");
    expect(reviewTurnStarts[0]?.message.text).toContain("file_path:line_number");
    expect(latestUpsert?.workflow.implementation?.status).toBe("code_reviews_requested");
    expect(latestUpsert?.workflow.implementation?.codeReviews).toHaveLength(2);
  });

  it("starts v2 code reviews at quiescence when a multi-repository workspace has no checkpoint", async () => {
    const implementationThreadId = ThreadId.makeUnsafe("implementation-thread");
    const implementationTurnId = TurnId.makeUnsafe("implementation-turn");
    const workflow = makeWorkflow({
      templateId: "builtin.planning.dual",
      templateVersion: 2,
      implementation: makeImplementation({
        threadId: implementationThreadId,
        implementationTurnId,
        status: "implemented",
      }),
    });
    const mergeThread = makeThread({
      id: ThreadId.makeUnsafe("merge-thread"),
      proposedPlans: [
        {
          id: "approved-plan",
          turnId: TurnId.makeUnsafe("merge-turn"),
          planMarkdown: "# Approved plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
    });
    const implementationThread = (processingQuiescedAt: string | null) =>
      makeThread({
        id: implementationThreadId,
        latestTurn: {
          turnId: implementationTurnId,
          state: "completed",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          processingQuiescedAt,
          assistantMessageId: MessageId.makeUnsafe("assistant-implementation"),
        },
        session: {
          threadId: implementationThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-implementation"),
            role: "assistant",
            text: "Implementation complete",
            turnId: implementationTurnId,
            streaming: false,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        checkpoints: [],
      });

    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [mergeThread, implementationThread(null)],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.turn-processing-quiesced", {
        threadId: implementationThreadId,
        turnId: TurnId.makeUnsafe("stale-implementation-turn"),
        processingQuiescedAt: NOW,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title.includes("Code Review"),
      ),
    ).toBe(false);

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [mergeThread, implementationThread(NOW)],
      }),
    );
    await harness.emit(
      makeEvent("thread.turn-processing-quiesced", {
        threadId: implementationThreadId,
        turnId: implementationTurnId,
        processingQuiescedAt: NOW,
      }),
    );

    await waitFor(() => {
      const reviewStarts = harness!.dispatched.filter(
        (command) =>
          command.type === "thread.turn.start" && command.threadId !== implementationThreadId,
      );
      return reviewStarts.length === 2;
    });

    const reviewStarts = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" && command.threadId !== implementationThreadId,
    );
    expect(reviewStarts).toHaveLength(2);
    expect(
      reviewStarts.every((command) => command.message.text.includes("nested Git repositories")),
    ).toBe(true);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe(
      "code_reviews_requested",
    );
    expect(
      lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.reviewArtifact,
    ).toBeUndefined();
  });

  it("reconciles a finished implementation thread on service start", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [],
        status: "implementing",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-turn"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              processingQuiescedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-implementation"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-implementation"),
                role: "assistant",
                text: "Implementation complete",
                turnId: TurnId.makeUnsafe("implementation-turn"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title.includes("Code Review"),
      ),
    );

    const createdReviewThreads = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
        command.type === "thread.create" && command.title.includes("Code Review"),
    );

    expect(createdReviewThreads).toHaveLength(2);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe(
      "code_reviews_requested",
    );
  });

  it("does not mark stopped implementation sessions as errors when the latest turn already completed on startup", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [],
        status: "implementing",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-turn"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              processingQuiescedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-implementation"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "stopped",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-implementation"),
                role: "assistant",
                text: "Implementation complete",
                turnId: TurnId.makeUnsafe("implementation-turn"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title.includes("Code Review"),
      ),
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe(
      "code_reviews_requested",
    );
  });

  it("skips code review and completes when codeReviewEnabled is false", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: false,
        codeReviews: [],
        status: "implementing",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-turn"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("implementation-turn"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
        ],
      }),
    );
    await harness.start();

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-turn"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              processingQuiescedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-implementation"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-implementation"),
                role: "assistant",
                text: "Implementation complete",
                turnId: TurnId.makeUnsafe("implementation-turn"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        session: {
          threadId: ThreadId.makeUnsafe("implementation-thread"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(
      () =>
        (lastWorkflowUpsert(harness!.dispatched)?.workflow.implementation?.status ?? "") ===
        "completed",
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe(
      "completed",
    );
  });

  it("processes implementation completion events for archived workflows", async () => {
    const workflow = makeWorkflow({
      archivedAt: NOW,
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: false,
        codeReviews: [],
        status: "implementing",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-turn"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("implementation-turn"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
        ],
      }),
    );
    await harness.start();

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-turn"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              processingQuiescedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-implementation"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-implementation"),
                role: "assistant",
                text: "Implementation complete",
                turnId: TurnId.makeUnsafe("implementation-turn"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        session: {
          threadId: ThreadId.makeUnsafe("implementation-thread"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await harness.drain();
    expect(harness.getSnapshot().planningWorkflows[0]?.implementation?.status).toBe("implementing");
    await Effect.runPromise(harness.service.unarchiveWorkflow(workflow.id));
    expect(harness.getSnapshot().planningWorkflows[0]?.implementation?.status).toBe("completed");
  });

  it("starts an implementation revision turn once all code reviews complete", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: "implementation-turn",
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [
          {
            reviewerLabel: "Author A (codex:gpt-5-codex)",
            reviewerSlot: { provider: "codex", model: "gpt-5-codex" },
            threadId: ThreadId.makeUnsafe("code-review-a"),
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
          {
            reviewerLabel: "Author B (claudeAgent:claude-sonnet-4-5)",
            reviewerSlot: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
            threadId: ThreadId.makeUnsafe("code-review-b"),
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "code_reviews_requested",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: ThreadId.makeUnsafe("implementation-thread") }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                text: "Finding A",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-b"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: ThreadId.makeUnsafe("code-review-b"),
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("review-turn-b"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
        ],
      }),
    );
    await harness.start();

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: ThreadId.makeUnsafe("implementation-thread") }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                text: "Finding A",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("code-review-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-b"),
                role: "assistant",
                text: "Finding B",
                turnId: TurnId.makeUnsafe("review-turn-b"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("code-review-b"),
        session: {
          threadId: ThreadId.makeUnsafe("code-review-b"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" &&
          command.threadId === ThreadId.makeUnsafe("implementation-thread"),
      ),
    );

    const revisionTurn = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" &&
        command.threadId === ThreadId.makeUnsafe("implementation-thread"),
    );

    expect(revisionTurn?.message.text).toContain("Finding A");
    expect(revisionTurn?.message.text).toContain("Finding B");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe(
      "applying_reviews",
    );
  });

  it("starts an implementation revision turn when the final code review is reasoning-only", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: "implementation-turn",
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [
          {
            reviewerLabel: "Author A (codex:gpt-5-codex)",
            reviewerSlot: { provider: "codex", model: "gpt-5-codex" },
            threadId: ThreadId.makeUnsafe("code-review-a"),
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
          {
            reviewerLabel: "Author B (claudeAgent:claude-sonnet-4-5)",
            reviewerSlot: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
            threadId: ThreadId.makeUnsafe("code-review-b"),
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "code_reviews_requested",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: ThreadId.makeUnsafe("implementation-thread") }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                text: "Finding A",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-b"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: ThreadId.makeUnsafe("code-review-b"),
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("review-turn-b"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
        ],
      }),
    );
    await harness.start();

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: ThreadId.makeUnsafe("implementation-thread") }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                text: "Finding A",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("code-review-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-b"),
                role: "assistant",
                text: "",
                reasoningText: "Reasoning-only Finding B",
                turnId: TurnId.makeUnsafe("review-turn-b"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("code-review-b"),
        session: {
          threadId: ThreadId.makeUnsafe("code-review-b"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" &&
          command.threadId === ThreadId.makeUnsafe("implementation-thread"),
      ),
    );

    const revisionTurn = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" &&
        command.threadId === ThreadId.makeUnsafe("implementation-thread"),
    );

    expect(revisionTurn?.message.text).toContain("Finding A");
    expect(revisionTurn?.message.text).toContain("Reasoning-only Finding B");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe(
      "applying_reviews",
    );
  });

  it("does not mark stopped code review sessions as errors when the latest turn already completed on startup", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: "implementation-turn",
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [
          {
            reviewerLabel: "Author A (codex:gpt-5-codex)",
            reviewerSlot: { provider: "codex", model: "gpt-5-codex" },
            threadId: ThreadId.makeUnsafe("code-review-a"),
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "code_reviews_requested",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: ThreadId.makeUnsafe("implementation-thread") }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("code-review-a"),
              status: "stopped",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                text: "Finding A",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(
      () =>
        (lastWorkflowUpsert(harness!.dispatched)?.workflow.implementation?.status ?? "") ===
        "applying_reviews",
      100,
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe(
      "applying_reviews",
    );
  });

  it.each(["acceptance", "completion", "completion with a newer latest turn"] as const)(
    "waits for the exact Apply Reviews turn when %s arrives first",
    async (first) => {
      const threadId = ThreadId.makeUnsafe("implementation-thread");
      const originalTurnId = TurnId.makeUnsafe("original-implementation");
      const revisionTurnId = TurnId.makeUnsafe("apply-reviews-turn");
      const commandId = CommandId.makeUnsafe("apply-reviews-dispatch");
      const deliveryId = CommandId.makeUnsafe("exact-delivery-id");
      let delivery: ProviderTurnDelivery = {
        ...makeProviderTurnDelivery(threadId, "pending"),
        commandId,
        deliveryId,
      };
      const workflow = makeWorkflow({
        implementation: {
          ...makeImplementation(),
          threadId,
          implementationTurnId: originalTurnId,
          revisionAttempt: 1,
          revisionDispatchCommandId: commandId,
          status: "applying_reviews",
        },
      });
      const session = {
        threadId,
        status: "ready" as const,
        providerName: "codex" as const,
        runtimeMode: "full-access" as const,
        activeTurnId: null,
        lastError: null,
        updatedAt: NOW,
      };
      const completedThread = (turnId: TurnId) => {
        const messageId = MessageId.makeUnsafe(`assistant-${turnId}`);
        return makeThread({
          id: threadId,
          session,
          latestTurn: {
            turnId,
            assistantMessageId: messageId,
            state: "completed",
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: NOW,
          },
          messages: [
            {
              id: messageId,
              role: "assistant",
              turnId,
              text: "Completed successfully.",
              streaming: false,
              createdAt: NOW,
              updatedAt: NOW,
            },
          ],
        });
      };
      const historicalTurn = first === "completion with a newer latest turn";
      const revision = completedThread(revisionTurnId);
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [completedThread(originalTurnId)],
        }),
        {
          getRevisionDelivery: (requestedId) =>
            Effect.sync(() => (requestedId === commandId ? delivery : null)),
          getProjectedTurn: ({ turnId }) =>
            Effect.succeed(
              historicalTurn && turnId === revisionTurnId
                ? Option.some({
                    ...revision.latestTurn!,
                    threadId,
                    pendingMessageId: null,
                    processingQuiescedAt: NOW,
                    checkpointTurnCount: null,
                    checkpointRef: null,
                    checkpointStatus: null,
                    checkpointFiles: [],
                  })
                : Option.none(),
            ),
        },
      );
      await harness.start();
      await harness.emit(
        makeEvent("thread.session-set", {
          threadId,
          session: { ...session, turnCostUsd: 0.01 },
        }),
      );
      await waitFor(() => harness!.getSnapshot().planningWorkflows[0]?.totalCostUsd === 0.01);
      const current = () => harness!.getSnapshot().planningWorkflows[0]?.implementation;
      expect(current()?.status).toBe("applying_reviews");
      expect(current()?.revisionTurnId).toBeNull();

      const accept = async () => {
        delivery = { ...delivery, state: "accepted", providerTurnId: revisionTurnId };
        await harness!.emitOutcome({
          commandId,
          deliveryId,
          threadId,
          state: "accepted",
          detail: null,
        });
      };
      const complete = async () => {
        harness!.setSnapshot({
          ...harness!.getSnapshot(),
          threads: historicalTurn
            ? [
                {
                  ...revision,
                  latestTurn: completedThread(TurnId.makeUnsafe("unrelated-later-turn")).latestTurn,
                },
              ]
            : [revision],
        });
        await harness!.emit(
          makeEvent("thread.turn-processing-quiesced", {
            threadId,
            turnId: revisionTurnId,
            processingQuiescedAt: NOW,
          }),
        );
      };
      const [before, after] = first === "acceptance" ? [accept, complete] : [complete, accept];
      await before();
      await harness.emit(
        makeEvent("thread.turn-processing-quiesced", {
          threadId,
          turnId: originalTurnId,
          processingQuiescedAt: NOW,
        }),
      );
      expect(current()?.revisionTurnId).toBeNull();
      await after();
      await waitFor(() => current()?.status === "completed");
      expect(current()?.revisionTurnId).toBe(revisionTurnId);
      expect(turnStartsForThread(harness.dispatched, threadId)).toHaveLength(0);
    },
  );

  it.each([
    "recovered",
    "already fits",
    "verified rename",
    "observed rename",
    "retry observed rename",
    "observed branch switch",
    "observed rename with mismatched worktree",
    "observed rename with unreadable reflog",
    "recorded local branch",
    "moved local project with same branch",
    "moved legacy local project",
    "late local branch discovery",
    "unobserved local branch switch",
    "unknown local branch in Git",
    "unreadable local branch",
    "unreadable unknown local branch",
    "restored local branch with stale metadata",
    "implementation created local branch",
    "changed local worktree",
    "unverified checkout",
    "intrinsically oversized",
    "missing report",
    "cost limit",
    "provider failure",
    "busy",
    "restored context too large",
  ] as const)("handles Apply Reviews preflight when %s", async (scenario) => {
    const retryObservedRename = scenario === "retry observed rename";
    const observedRename = scenario === "observed rename" || retryObservedRename;
    const observedWorktreeChange = observedRename || scenario.startsWith("observed ");
    const threadId = ThreadId.makeUnsafe("implementation-thread");
    const implementationTurnId = TurnId.makeUnsafe("original-implementation");
    const reportA =
      scenario === "intrinsically oversized"
        ? "A".repeat(116_001)
        : "  First saved finding\n".padEnd(3712, "A");
    const reportB = "Second saved finding\n".padEnd(3712, "B");
    const reviews = [reportA, reportB].map((text, index) => {
      const reviewerLabel = `Reviewer ${index + 1}`;
      const threadId = ThreadId.makeUnsafe(`review-${index}`);
      const turnId = TurnId.makeUnsafe(`review-turn-${index}`);
      const messageId = MessageId.makeUnsafe(`review-message-${index}`);
      return {
        state: {
          threadId,
          reviewerLabel,
          reviewerSlot: { provider: "codex" as const, model: "gpt-5-codex" },
          status: "completed" as const,
          error: null,
          retryCount: 0,
          lastRetryAt: null,
          updatedAt: NOW,
          pinnedTurnId: turnId,
          pinnedAssistantMessageId: messageId,
        },
        thread: makeThread({
          id: threadId,
          messages:
            scenario === "missing report" && index === 1
              ? []
              : [
                  {
                    id: messageId,
                    role: "assistant",
                    turnId,
                    text: index === 0 ? text : "",
                    ...(index === 1 ? { reasoningText: text } : {}),
                    streaming: false,
                    createdAt: NOW,
                    updatedAt: NOW,
                  },
                ],
        }),
      };
    });
    const workflow = makeWorkflow({
      templateVersion: 2,
      totalCostUsd: scenario === "cost limit" ? 1 : 0,
      maxCostUsd: 1,
      implementation: makeImplementation({
        threadId,
        implementationTurnId,
        status: "code_reviews_saved",
        ...(retryObservedRename
          ? {
              status: "error",
              errorStage: "apply-feedback",
              error:
                "The implementation checkout changed. Restore it before applying the saved reviews.",
            }
          : {}),
        codeReviews: reviews.map((review) => review.state),
        branch:
          scenario === "verified rename" ||
          observedWorktreeChange ||
          scenario === "unverified checkout"
            ? buildPlaceholderBranchName({ sourceText: "implement plan" })
            : scenario === "late local branch discovery" ||
                scenario === "unknown local branch in Git" ||
                scenario === "unreadable unknown local branch"
              ? null
              : "implementation-branch",
        worktreePath: scenario.includes("local") ? null : "/tmp/project/worktrees/implementation",
        ...(scenario === "moved local project with same branch"
          ? { localWorkspaceRoot: "/tmp/original-project" }
          : {}),
      }),
    });
    const implementationThread = makeThread({
      id: threadId,
      branch:
        scenario === "restored local branch with stale metadata" ||
        scenario === "implementation created local branch"
          ? "other-branch"
          : scenario === "unknown local branch in Git"
            ? null
            : "implementation-branch",
      worktreePath:
        scenario.includes("local") && scenario !== "changed local worktree"
          ? null
          : "/tmp/project/worktrees/implementation",
      latestTurn: {
        turnId: implementationTurnId,
        state: "completed",
        requestedAt: NOW,
        startedAt: NOW,
        completedAt: NOW,
        assistantMessageId: null,
      },
      // Prefer the provider session even when the thread has stale lower usage.
      estimatedContextTokens: 42,
      session: {
        threadId,
        status: "ready",
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: NOW,
        modelContextWindowTokens: 200_000,
        estimatedContextTokens:
          scenario === "already fits" ||
          scenario === "verified rename" ||
          observedWorktreeChange ||
          scenario.includes("local")
            ? 11_567
            : 195_238,
        tokenUsageSource: "provider",
      },
    });
    const result = Effect.runSync(Deferred.make<WorkflowCompactionOutcome>());
    let request: Parameters<CompactionServiceShape["requestSummary"]>[0] | undefined;
    const verifyCheckoutRename = vi.fn<NonNullable<GitCoreShape["wasWorktreeBranchRenamed"]>>(
      ({ cwd }) =>
        scenario === "observed rename with unreadable reflog"
          ? Effect.fail(
              new GitCommandError({
                cwd,
                operation: "GitCore.wasWorktreeBranchRenamed",
                command: "git log",
                detail: "Reflog is unreadable.",
              }),
            )
          : Effect.succeed(observedRename),
    );
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [implementationThread, ...reviews.map((review) => review.thread)],
      }),
      {
        verifyCheckoutRename,
        checkoutBranch:
          scenario === "unobserved local branch switch" ||
          scenario === "implementation created local branch"
            ? "other-branch"
            : "implementation-branch",
        ...(scenario.startsWith("unreadable") ? { checkoutError: "timed out" } : {}),
        readEvents: () =>
          scenario === "moved legacy local project"
            ? Stream.succeed(
                makeEvent("project.meta-updated", {
                  projectId: workflow.projectId,
                  workspaceRoot: "/tmp/project",
                  updatedAt: NOW,
                }),
              )
            : scenario === "verified rename" ||
                observedWorktreeChange ||
                scenario === "late local branch discovery"
              ? Stream.succeed({
                  ...makeEvent("thread.meta-updated", {
                    threadId,
                    branch: implementationThread.branch,
                    ...(scenario === "verified rename"
                      ? { worktreePath: implementationThread.worktreePath }
                      : scenario === "observed rename with mismatched worktree"
                        ? { worktreePath: "/tmp/other-worktree" }
                        : {}),
                    updatedAt: NOW,
                  }),
                  commandId: CommandId.makeUnsafe(
                    scenario === "verified rename"
                      ? "server:worktree-branch-rename:test"
                      : "server:workspace-branch:test",
                  ),
                } as OrchestrationEvent)
              : Stream.empty,
        requestSummary: (input) =>
          Effect.sync(() => {
            request = input;
          }).pipe(Effect.andThen(Deferred.await(result))),
      },
    );
    await harness.start();
    if (retryObservedRename) {
      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
    }
    const current = () => harness!.getSnapshot().planningWorkflows[0]?.implementation;
    const starts = () => turnStartsForThread(harness!.dispatched, threadId);
    if (
      ["provider failure", "restored context too large", "busy", "recovered"].includes(scenario)
    ) {
      await waitFor(() => request !== undefined);
      expect(current()?.revisionCompaction?.requestId).toBe(request?.requestId);
      expect(request?.contextWindowTokens).toBe(200_000);
      expect(request?.checkFit(195_238)).toContain("1856 tokens");
      expect(starts()).toHaveLength(0);
      await Promise.all(
        [1, 2].map(() =>
          Effect.runPromise(harness!.service.retryWorkflow({ workflowId: workflow.id })),
        ),
      );
      expect(starts()).toHaveLength(0);
      if (scenario === "recovered") {
        expect(request?.checkFit(11_567)).toBeNull();
        const beforeCommit = harness.getSnapshot();
        const session = {
          ...implementationThread.session!,
          status: "stopped" as const,
          tokenUsageSource: "estimated" as const,
          estimatedContextTokens: 11_567,
        };
        const snapshot = beforeCommit;
        harness.setSnapshot({
          ...snapshot,
          threads: snapshot.threads.map((thread) =>
            thread.id === threadId
              ? {
                  ...thread,
                  session,
                  compaction: {
                    kind: "summary",
                    trigger: "automatic",
                    summary: "Recovered context",
                    freshSessionRecordId: request!.recordCommandId,
                    estimatedTokens: 11_567,
                    modelContextWindowTokens: 200_000,
                    direction: null,
                    pivotMessageId: null,
                    fromTurnCount: 1,
                    toTurnCount: 1,
                    createdAt: NOW,
                  },
                }
              : thread,
          ),
        });
        for (const [committed, interruptedSnapshot] of [
          [false, beforeCommit],
          [true, harness.getSnapshot()],
        ] as const) {
          const restarted = await createHarness(interruptedSnapshot, {
            getCommandReceipt: ({ commandId }) =>
              Effect.succeed(
                committed && commandId === request!.recordCommandId
                  ? Option.some({
                      commandId,
                      aggregateKind: "thread",
                      aggregateId: threadId,
                      acceptedAt: NOW,
                      resultSequence: 1,
                      status: "accepted",
                      error: null,
                    })
                  : Option.none(),
              ),
          });
          try {
            await restarted.start();
            const restartedImplementation =
              restarted.getSnapshot().planningWorkflows[0]?.implementation;
            const revisionStarts = turnStartsForThread(restarted.dispatched, threadId);
            if (committed) {
              expect(revisionStarts).toHaveLength(1);
              expect(revisionStarts[0]?.commandId).toBe(request?.dispatchCommandId);
              expect(restartedImplementation?.revisionCompaction).toBeNull();
            } else {
              expect(revisionStarts).toHaveLength(0);
              expect(restartedImplementation?.errorStage).toBe("apply-feedback");
              expect(restartedImplementation?.error).toContain("interrupted");
            }
          } finally {
            await restarted.dispose();
          }
        }
        await Effect.runPromise(Deferred.succeed(result, { kind: "committed" }));
      } else {
        const detail =
          scenario === "restored context too large"
            ? request!.checkFit(169_999)!
            : scenario === "busy"
              ? "Another compaction is already reserved."
              : "Summary provider failed.";
        await Effect.runPromise(
          Deferred.succeed(result, {
            kind: scenario === "busy" ? "busy" : "failed",
            detail,
          }),
        );
      }
    } else {
      expect(request).toBeUndefined();
    }
    if (
      scenario === "recovered" ||
      scenario === "already fits" ||
      scenario === "verified rename" ||
      observedRename ||
      scenario === "recorded local branch" ||
      scenario === "restored local branch with stale metadata"
    ) {
      await waitFor(() => starts().length === 1);
      expect(starts()[0]?.message.text).toContain(reportA);
      if (scenario === "restored local branch with stale metadata")
        expect(harness.dispatched).toContainEqual(
          expect.objectContaining({
            type: "thread.meta.update",
            threadId,
            branch: "implementation-branch",
          }),
        );
      expect(starts()[0]?.message.text).toContain(reportB);
      expect(current()?.status).toBe("applying_reviews");
      expect(current()?.revisionTurnId).toBeNull();
      expect(current()?.branch).toBe("implementation-branch");
      if (scenario === "recovered") {
        expect(current()?.revisionCompaction).toBeNull();
        const revision = TurnId.makeUnsafe("compacted-revision");
        const id = MessageId.makeUnsafe("compacted-response");
        const snapshot = harness.getSnapshot();
        const delivery = {
          ...makeProviderTurnDelivery(threadId, "accepted"),
          commandId: starts()[0]!.commandId,
          providerTurnId: revision,
        };
        const finished = await createHarness(
          {
            ...snapshot,
            threads: snapshot.threads.map((t) =>
              t.id === threadId
                ? {
                    ...t,
                    latestTurn: {
                      turnId: revision,
                      state: "completed" as const,
                      requestedAt: NOW,
                      startedAt: NOW,
                      completedAt: NOW,
                      processingQuiescedAt: NOW,
                      assistantMessageId: id,
                    },
                    messages: [
                      ...t.messages,
                      {
                        role: "assistant" as const,
                        id,
                        turnId: revision,
                        text: "Revised",
                        streaming: false,
                        createdAt: NOW,
                        updatedAt: NOW,
                      },
                    ],
                  }
                : t,
            ),
          },
          {
            getRevisionDelivery: (command) =>
              Effect.succeed(command === delivery.commandId ? delivery : null),
          },
        );
        try {
          await finished.start();
          expect(finished.getSnapshot().planningWorkflows[0]?.implementation).toMatchObject({
            status: "completed",
            revisionTurnId: revision,
          });
        } finally {
          await finished.dispose();
        }
      }
      if (observedRename)
        expect(verifyCheckoutRename).toHaveBeenCalledWith({
          cwd: implementationThread.worktreePath,
          previousBranch: workflow.implementation!.branch,
          branch: implementationThread.branch,
        });
      expect(
        harness.getSnapshot().threads.find((thread) => thread.id === threadId)?.worktreePath,
      ).toBe(scenario.includes("local") ? null : "/tmp/project/worktrees/implementation");
      if (scenario.includes("local"))
        expect(starts()[0]?.expectedLocalCheckout?.branch).toBe("implementation-branch");
      const summary = summarizePlanningWorkflow(harness.getSnapshot().planningWorkflows[0]!);
      expect(summary.implementation).not.toHaveProperty("revisionCompaction");
      expect(summary.implementation).not.toHaveProperty("revisionDispatchCommandId");
      expect(summary.implementation).not.toHaveProperty("revisionAttempt");
      expect(summary.implementation?.codeReviews[0]).not.toHaveProperty("pinnedTurnId");
      expect(summary.implementation?.codeReviews[0]).not.toHaveProperty("pinnedAssistantMessageId");

      if (scenario === "already fits") {
        const initial = starts()[0]!;
        const revisionTurn = TurnId.makeUnsafe("legacy-revision");
        const responseId = MessageId.makeUnsafe("legacy-revision-response");
        const accepted = makeProviderTurnDelivery(threadId, "accepted");
        const legacy = {
          ...accepted,
          providerTurnId: revisionTurn,
          event: {
            ...makeEvent("thread.turn-start-requested", {
              threadId,
              messageId: accepted.messageId,
              requestedAt: NOW,
            } as never),
            commandId: accepted.commandId,
          } as OrchestrationEvent,
        };
        const projected = {
          threadId,
          turnId: revisionTurn,
          state: "completed" as const,
          assistantMessageId: responseId,
          pendingMessageId: legacy.messageId,
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          processingQuiescedAt: NOW,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        };
        for (const status of ["code_reviews_saved", "completed"] as const) {
          const restarted = await createHarness(
            makeReadModel({
              workflow: {
                ...workflow,
                implementation: {
                  ...workflow.implementation!,
                  status,
                  revisionTurnId: status === "completed" ? implementationTurnId : null,
                },
              },
              threads: [
                {
                  ...implementationThread,
                  latestTurn: projected,
                  messages: [
                    {
                      id: legacy.messageId,
                      role: "user",
                      text: initial.message.text.replace(reportA, reportA.trim()),
                      turnId: revisionTurn,
                      streaming: false,
                      createdAt: NOW,
                      updatedAt: NOW,
                    },
                    {
                      id: responseId,
                      role: "assistant",
                      text: "Applied the reviews.",
                      turnId: revisionTurn,
                      streaming: false,
                      createdAt: NOW,
                      updatedAt: NOW,
                    },
                  ],
                },
                ...reviews.map((review) => review.thread),
              ],
            }),
            {
              latestDelivery: legacy,
              getRevisionDelivery: () => Effect.succeed(legacy),
              getProjectedTurn: () => Effect.succeed(Option.some(projected)),
            },
          );
          try {
            await restarted.start();
            expect(restarted.getSnapshot().planningWorkflows[0]?.implementation).toMatchObject({
              status: "completed",
              revisionTurnId: revisionTurn,
            });
            expect(turnStartsForThread(restarted.dispatched, threadId)).toHaveLength(0);
          } finally {
            await restarted.dispose();
          }
        }
        const ambiguousLegacy = await createHarness(
          makeReadModel({
            workflow: {
              ...workflow,
              implementation: {
                ...workflow.implementation!,
                status: "completed",
                revisionTurnId: implementationTurnId,
              },
            },
            threads: [implementationThread, ...reviews.map((review) => review.thread)],
          }),
        );
        try {
          await ambiguousLegacy.start();
          expect(ambiguousLegacy.getSnapshot().planningWorkflows[0]?.implementation).toMatchObject({
            status: "completed",
            revisionTurnId: implementationTurnId,
          });
          const retry = (allowPossibleDuplicate = false) =>
            Effect.runPromise(
              ambiguousLegacy.service.retryWorkflow({
                workflowId: workflow.id,
                allowPossibleDuplicate,
              }),
            );
          expect(await retry()).toEqual({ status: "confirmation_required", threadIds: [threadId] });
          expect(turnStartsForThread(ambiguousLegacy.dispatched, threadId)).toHaveLength(0);
          expect(await retry(true)).toEqual({ status: "started" });
          expect(turnStartsForThread(ambiguousLegacy.dispatched, threadId)).toHaveLength(1);
          expect(
            ambiguousLegacy.getSnapshot().planningWorkflows[0]?.implementation?.revisionTurnId,
          ).toBeNull();
        } finally {
          await ambiguousLegacy.dispose();
        }
        const targetDeliveryId = CommandId.makeUnsafe("revision-delivery-id");
        for (const state of ["missing", "pending", "sending", "rejected", "ambiguous"] as const) {
          const delivery =
            state === "missing"
              ? null
              : {
                  ...makeProviderTurnDelivery(threadId, state),
                  commandId: initial.commandId,
                  deliveryId: targetDeliveryId,
                  certainty: state === "rejected" ? ("not_sent" as const) : ("unknown" as const),
                };
          const recheck = vi.fn<ProviderTurnDeliveryWorkerShape["recheck"]>(() =>
            Effect.succeed(delivery),
          );
          const retry = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(() =>
            Effect.succeed({
              ...makeProviderTurnDelivery(threadId, "pending"),
              commandId: initial.commandId,
              deliveryId: targetDeliveryId,
            }),
          );
          const restarted = await createHarness(harness.getSnapshot(), {
            getRevisionDelivery: () => Effect.succeed(delivery),
            recheckDelivery: recheck,
            retryDelivery: retry,
          });
          try {
            await restarted.start();
            const replayed = turnStartsForThread(restarted.dispatched, threadId);
            if (state === "missing") {
              expect(replayed).toHaveLength(1);
              expect(replayed[0]).toMatchObject({
                commandId: initial.commandId,
                message: initial.message,
              });
            } else {
              expect(replayed).toHaveLength(0);
              if (state === "sending")
                expect(recheck).toHaveBeenCalledWith(threadId, targetDeliveryId);
              if (state === "rejected" || state === "ambiguous") {
                const result = await Effect.runPromise(
                  restarted.service.retryWorkflow({ workflowId: workflow.id }),
                );
                if (state === "ambiguous") {
                  expect(result).toEqual({
                    status: "confirmation_required",
                    threadIds: [threadId],
                  });
                  expect(retry).not.toHaveBeenCalled();
                  await Effect.runPromise(
                    restarted.service.retryWorkflow({
                      workflowId: workflow.id,
                      allowPossibleDuplicate: true,
                    }),
                  );
                }
                expect(retry).toHaveBeenCalledWith({
                  threadId,
                  deliveryId: targetDeliveryId,
                  allowPossibleDuplicate: state === "ambiguous",
                });
              }
            }
          } finally {
            await restarted.dispose();
          }
        }
      }
    } else {
      await waitFor(() => current()?.status === "error");
      expect(current()?.errorStage).toBe("apply-feedback");
      expect(starts()).toHaveLength(0);
      expect(current()?.codeReviews.map((review) => review.pinnedAssistantMessageId)).toEqual(
        reviews.map((review) => review.state.pinnedAssistantMessageId),
      );
      const details = {
        "unverified checkout": "checkout changed",
        "observed branch switch": "checkout changed",
        "observed rename with mismatched worktree": "checkout changed",
        "observed rename with unreadable reflog": "checkout changed",
        "unreadable local branch": "Could not read",
        "unreadable unknown local branch": "Could not read",
        "late local branch discovery": "Apply the saved feedback manually",
        "unobserved local branch switch": "checkout changed",
        "moved local project with same branch": "Restore /tmp/original-project",
        "moved legacy local project": "original implementation folder was not recorded",
        "implementation created local branch": "Restore branch implementation-branch",
        "unknown local branch in Git": "Apply the saved feedback manually",
        "changed local worktree": "checkout changed",
        "intrinsically oversized": "maximum",
        "missing report": "Reviewer 2",
        "cost limit": "cost limit",
        "provider failure": "Summary provider failed",
        busy: "Another compaction",
        "restored context too large": "1856 tokens",
      };
      expect(current()?.error).toContain(details[scenario]);
      if (
        scenario === "observed rename with unreadable reflog" ||
        scenario === "observed branch switch"
      )
        expect(verifyCheckoutRename).toHaveBeenCalledOnce();
      if (
        scenario === "unverified checkout" ||
        scenario === "observed rename with mismatched worktree"
      )
        expect(verifyCheckoutRename).not.toHaveBeenCalled();
      if (scenario === "provider failure") {
        const failed = current()!;
        const delivery = {
          ...makeProviderTurnDelivery(threadId, "rejected"),
          commandId: failed.revisionDispatchCommandId!,
          certainty: "not_sent" as const,
        };
        const retryDelivery = vi.fn(() => Effect.succeed(delivery));
        let recoveryId: CommandId | undefined;
        const persisted = harness.getSnapshot();
        const restarted = await createHarness(persisted, {
          getRevisionDelivery: () => Effect.succeed(delivery),
          retryDelivery,
          requestSummary: (recovery) =>
            Effect.sync(() => {
              recoveryId = recovery.requestId;
              restarted.setSnapshot({
                ...restarted.getSnapshot(),
                threads: persisted.threads.map((thread) =>
                  thread.id === threadId
                    ? {
                        ...thread,
                        session: {
                          ...implementationThread.session!,
                          estimatedContextTokens: 11_567,
                        },
                      }
                    : thread,
                ),
              });
              return { kind: "skipped" as const, detail: "Another operation freed capacity." };
            }),
        });
        try {
          await restarted.start();
          await Effect.runPromise(restarted.service.retryWorkflow({ workflowId: workflow.id }));
          await waitFor(() => retryDelivery.mock.calls.length === 1);
          expect(recoveryId).toBeDefined();
          expect(recoveryId).not.toBe(failed.revisionCompaction?.requestId);
          expect(retryDelivery).toHaveBeenCalledWith({
            threadId,
            deliveryId: delivery.deliveryId,
            allowPossibleDuplicate: false,
          });
          expect(turnStartsForThread(restarted.dispatched, threadId)).toHaveLength(0);
        } finally {
          await restarted.dispose();
        }
      }
    }
  });

  it("marks implementation and code review failures on session errors", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [
          {
            reviewerLabel: "Author A (codex:gpt-5-codex)",
            reviewerSlot: { provider: "codex", model: "gpt-5-codex" },
            threadId: ThreadId.makeUnsafe("code-review-a"),
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "code_reviews_requested",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(makeReadModel({ workflow, threads: [] }));
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("code-review-a"),
        session: {
          threadId: ThreadId.makeUnsafe("code-review-a"),
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "review failed",
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(
      () =>
        (lastWorkflowUpsert(harness!.dispatched)?.workflow.implementation?.status ?? "") ===
        "error",
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe("error");
    expect(
      lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.codeReviews[0]?.status,
    ).toBe("error");
  });

  it("does not mark plan reviews completed when a review session becomes ready", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-a"),
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_requested",
      },
      branchB: {
        ...makeWorkflow().branchB,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-b"),
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_requested",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("review-a"),
            session: {
              threadId: ThreadId.makeUnsafe("review-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
          }),
          makeThread({
            id: ThreadId.makeUnsafe("review-b"),
            session: {
              threadId: ThreadId.makeUnsafe("review-b"),
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("review-turn-b"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("review-a"),
        session: {
          threadId: ThreadId.makeUnsafe("review-a"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(lastWorkflowUpsert(harness.dispatched)).toBeNull();
  });

  it("returns review comments to authors when a ready review session has assistant output", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-a"),
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_saved",
      },
      branchB: {
        ...makeWorkflow().branchB,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-b"),
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_requested",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                text: "Finding A",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("review-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-b"),
                role: "assistant",
                text: "Finding B",
                turnId: TurnId.makeUnsafe("review-turn-b"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("review-b"),
        session: {
          threadId: ThreadId.makeUnsafe("review-b"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" &&
          command.threadId === ThreadId.makeUnsafe("author-a"),
      ),
    );

    const revisionTurns = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" &&
        (command.threadId === ThreadId.makeUnsafe("author-a") ||
          command.threadId === ThreadId.makeUnsafe("author-b")),
    );

    expect(revisionTurns).toHaveLength(2);
    expect(revisionTurns.every((command) => command.message.text.includes("Finding"))).toBe(true);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.status).toBe("revising");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe("revising");
  });

  it.each(["session-then-diff", "diff-then-session"] as const)(
    "starts revisions once when review completion arrives as %s",
    async (triggerOrder) => {
      const reviewTurnId = TurnId.makeUnsafe("review-turn-b");
      const reviewThreadId = ThreadId.makeUnsafe("review-b");
      const workflow = makeWorkflow({
        branchA: {
          ...makeWorkflow().branchA,
          reviews: [
            {
              slot: "cross",
              threadId: ThreadId.makeUnsafe("review-a"),
              outputFilePath: null,
              status: "completed",
              error: null,
              retryCount: 0,
              lastRetryAt: null,
              updatedAt: NOW,
            },
          ],
          status: "reviews_saved",
        },
        branchB: {
          ...makeWorkflow().branchB,
          reviews: [
            {
              slot: "cross",
              threadId: reviewThreadId,
              outputFilePath: null,
              status: "running",
              error: null,
              retryCount: 0,
              lastRetryAt: null,
              updatedAt: NOW,
            },
          ],
          status: "reviews_requested",
        },
        merge: {
          ...makeWorkflow().merge,
          threadId: null,
          outputFilePath: null,
          turnId: null,
          approvedPlanId: null,
          status: "not_started",
        },
      });
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            makeThread({
              id: ThreadId.makeUnsafe("review-a"),
              latestTurn: {
                turnId: TurnId.makeUnsafe("review-turn-a"),
                state: "completed",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
              },
              messages: [
                {
                  id: MessageId.makeUnsafe("assistant-review-a"),
                  role: "assistant",
                  text: "Finding A",
                  turnId: TurnId.makeUnsafe("review-turn-a"),
                  streaming: false,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
            }),
            makeThread({
              id: reviewThreadId,
              latestTurn: {
                turnId: reviewTurnId,
                state: "completed",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
              },
              session: {
                threadId: reviewThreadId,
                status: "running",
                providerName: "claudeAgent",
                runtimeMode: "full-access",
                activeTurnId: reviewTurnId,
                lastError: null,
                updatedAt: NOW,
              },
              messages: [
                {
                  id: MessageId.makeUnsafe("assistant-review-b"),
                  role: "assistant",
                  text: "Finding B",
                  turnId: reviewTurnId,
                  streaming: false,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
            }),
          ],
        }),
      );
      await harness.start();

      const emitReady = (occurredAt = NOW) =>
        harness!.emit(
          makeEvent(
            "thread.session-set",
            {
              threadId: reviewThreadId,
              session: {
                threadId: reviewThreadId,
                status: "ready",
                providerName: "claudeAgent",
                runtimeMode: "full-access",
                activeTurnId: null,
                lastError: null,
                updatedAt: occurredAt,
              },
            },
            occurredAt,
          ),
        );
      const emitDiffCompleted = (occurredAt = NOW) =>
        harness!.emit(
          makeEvent(
            "thread.turn-diff-completed",
            {
              threadId: reviewThreadId,
              turnId: reviewTurnId,
              checkpointTurnCount: 1,
              checkpointRef: CheckpointRef.makeUnsafe("checkpoint-review-b"),
              status: "ready",
              files: [],
              assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
              completedAt: occurredAt,
            },
            occurredAt,
          ),
        );

      if (triggerOrder === "session-then-diff") {
        await emitReady();
      } else {
        await emitDiffCompleted();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(
          turnStartsForThread(harness.dispatched, workflow.branchA.authorThreadId),
        ).toHaveLength(0);
        expect(
          turnStartsForThread(harness.dispatched, workflow.branchB.authorThreadId),
        ).toHaveLength(0);
        await emitReady();
      }

      await waitFor(
        () => harness!.getSnapshot().planningWorkflows[0]?.branchA.status === "revising",
      );
      const workflowUpdatedAt = harness.getSnapshot().planningWorkflows[0]?.updatedAt;

      const replayedAt = "2026-03-26T12:01:00.000Z";
      await emitDiffCompleted(replayedAt);
      await emitReady(replayedAt);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(turnStartsForThread(harness.dispatched, workflow.branchA.authorThreadId)).toHaveLength(
        1,
      );
      expect(turnStartsForThread(harness.dispatched, workflow.branchB.authorThreadId)).toHaveLength(
        1,
      );
      expect(harness.getSnapshot().planningWorkflows[0]?.branchA.status).toBe("revising");
      expect(harness.getSnapshot().planningWorkflows[0]?.branchB.status).toBe("revising");
      expect(harness.getSnapshot().planningWorkflows[0]?.updatedAt).toBe(workflowUpdatedAt);
      const revisionIntentIndex = harness.dispatched.findIndex(
        (command) =>
          command.type === "project.workflow.upsert" &&
          command.workflow.branchA.status === "revising" &&
          command.workflow.branchB.status === "revising",
      );
      const firstRevisionTurnIndex = harness.dispatched.findIndex(
        (command) =>
          command.type === "thread.turn.start" &&
          (command.threadId === workflow.branchA.authorThreadId ||
            command.threadId === workflow.branchB.authorThreadId),
      );
      expect(revisionIntentIndex).toBeGreaterThanOrEqual(0);
      expect(firstRevisionTurnIndex).toBeGreaterThan(revisionIntentIndex);
    },
  );

  it("returns reasoning-only review output to authors when the final review chat completes", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-a"),
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_saved",
      },
      branchB: {
        ...makeWorkflow().branchB,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-b"),
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_requested",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                text: "Finding A",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("review-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-b"),
                role: "assistant",
                text: "",
                reasoningText: "Reasoning-only review finding",
                turnId: TurnId.makeUnsafe("review-turn-b"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("review-b"),
        session: {
          threadId: ThreadId.makeUnsafe("review-b"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" &&
          command.threadId === ThreadId.makeUnsafe("author-a"),
      ),
    );

    const revisionTurns = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" &&
        (command.threadId === ThreadId.makeUnsafe("author-a") ||
          command.threadId === ThreadId.makeUnsafe("author-b")),
    );

    expect(revisionTurns).toHaveLength(2);
    expect(revisionTurns.some((command) => command.message.text.includes("Finding A"))).toBe(true);
    expect(
      revisionTurns.some((command) =>
        command.message.text.includes("Reasoning-only review finding"),
      ),
    ).toBe(true);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.status).toBe("revising");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe("revising");
  });

  it("includes reviewer reasoning when the assistant text is empty", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-a"),
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_saved",
      },
      branchB: {
        ...makeWorkflow().branchB,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-b"),
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_saved",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                // Empty text simulates a Codex reviewer that only emitted reasoning.
                text: "",
                reasoningText: "Substantive findings delivered via reasoning channel.",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("review-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-b"),
                role: "assistant",
                text: "Preamble text.",
                reasoningText: "Detailed findings.",
                turnId: TurnId.makeUnsafe("review-turn-b"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("review-b"),
        session: {
          threadId: ThreadId.makeUnsafe("review-b"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" &&
          command.threadId === ThreadId.makeUnsafe("author-a"),
      ),
    );

    const revisionForA = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" &&
        command.threadId === ThreadId.makeUnsafe("author-a"),
    );
    const revisionForB = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" &&
        command.threadId === ThreadId.makeUnsafe("author-b"),
    );

    // Reasoning-only review: the revision prompt must carry the reasoning content.
    expect(revisionForA?.message.text).toContain(
      "Substantive findings delivered via reasoning channel.",
    );
    // Mixed review: both text and reasoning must be preserved.
    expect(revisionForB?.message.text).toContain("Preamble text.");
    expect(revisionForB?.message.text).toContain("## Reviewer reasoning");
    expect(revisionForB?.message.text).toContain("Detailed findings.");
  });

  it("retries returning saved review comments once the assistant message is projected", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-a"),
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_saved",
      },
      branchB: {
        ...makeWorkflow().branchB,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-b"),
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_saved",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                text: "Finding A",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("review-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
            },
            messages: [],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.makeUnsafe("review-b"),
        turnId: TurnId.makeUnsafe("review-turn-b"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("checkpoint-review-b"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
        completedAt: NOW,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" &&
          command.threadId === ThreadId.makeUnsafe("author-a"),
      ),
    ).toBe(false);

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("review-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-a"),
                role: "assistant",
                text: "Finding A",
                turnId: TurnId.makeUnsafe("review-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("review-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-b"),
                role: "assistant",
                text: "Finding B",
                turnId: TurnId.makeUnsafe("review-turn-b"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.emit(
      makeEvent("thread.message-sent", {
        threadId: ThreadId.makeUnsafe("review-b"),
        messageId: MessageId.makeUnsafe("assistant-review-b"),
        role: "assistant",
        text: "Finding B",
        turnId: TurnId.makeUnsafe("review-turn-b"),
        streaming: false,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" &&
          command.threadId === ThreadId.makeUnsafe("author-a"),
      ),
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.status).toBe("revising");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe("revising");
  });

  it("retries the revision-to-merge handoff once revised author output is projected", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        revisionTurnId: "revision-turn-a",
        status: "revised",
      },
      branchB: {
        ...makeWorkflow().branchB,
        revisionTurnId: null,
        status: "revising",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-a"),
                role: "assistant",
                text: "Revised plan A",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: "plan-a",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.makeUnsafe("author-b"),
        turnId: TurnId.makeUnsafe("revision-turn-b"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("checkpoint-author-b"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
        completedAt: NOW,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    ).toBe(false);

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-a"),
                role: "assistant",
                text: "Revised plan A",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: "plan-a",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-b"),
                role: "assistant",
                text: "<proposed_plan>\nRevised plan B\n</proposed_plan>",
                turnId: TurnId.makeUnsafe("revision-turn-b"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.emit(
      makeEvent("thread.message-sent", {
        threadId: ThreadId.makeUnsafe("author-b"),
        messageId: MessageId.makeUnsafe("assistant-author-b"),
        role: "assistant",
        text: "Revised plan B",
        turnId: TurnId.makeUnsafe("revision-turn-b"),
        streaming: false,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe("revised");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.merge.status).toBe("in_progress");
  });

  it("does not start merge from a proposed revised plan until the revision turn finishes", async () => {
    const revisionTurnA = TurnId.makeUnsafe("revision-turn-a");
    const revisionTurnB = TurnId.makeUnsafe("revision-turn-b");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        revisionTurnId: revisionTurnA,
        status: "revised",
      },
      branchB: {
        ...makeWorkflow().branchB,
        revisionTurnId: null,
        status: "revising",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: revisionTurnA,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-a"),
                role: "assistant",
                text: "Revised plan A",
                turnId: revisionTurnA,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: revisionTurnA,
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: revisionTurnB,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: revisionTurnB,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-b"),
                role: "assistant",
                text: "Revised plan B",
                turnId: revisionTurnB,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.proposed-plan-upserted", {
        threadId: ThreadId.makeUnsafe("author-b"),
        proposedPlan: {
          id: OrchestrationProposedPlanId.makeUnsafe("plan-b"),
          turnId: revisionTurnB,
          planMarkdown: "Revised plan B",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(harness.getSnapshot().planningWorkflows[0]?.branchB.status).toBe("revising");
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    ).toBe(false);

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-b"),
        session: {
          threadId: ThreadId.makeUnsafe("author-b"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe("revised");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.revisionTurnId).toBe(
      revisionTurnB,
    );
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.merge.status).toBe("in_progress");
  });

  it("does not complete a revising branch from the previous authoring turn", async () => {
    const oldPlanTurn = TurnId.makeUnsafe("plan-turn-b");
    const revisionStartedAt = "2026-03-26T12:01:00.000Z";
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        revisionTurnId: TurnId.makeUnsafe("revision-turn-a"),
        status: "revised",
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: oldPlanTurn,
        revisionTurnId: null,
        status: "revising",
        updatedAt: revisionStartedAt,
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: oldPlanTurn,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b-old"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: revisionStartedAt,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b-old"),
                turnId: oldPlanTurn,
                planMarkdown: "Original plan B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent(
        "thread.session-set",
        {
          threadId: ThreadId.makeUnsafe("author-b"),
          session: {
            threadId: ThreadId.makeUnsafe("author-b"),
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: revisionStartedAt,
          },
        },
        revisionStartedAt,
      ),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(harness.getSnapshot().planningWorkflows[0]?.branchB.status).toBe("revising");
    expect(harness.getSnapshot().planningWorkflows[0]?.branchB.revisionTurnId).toBeNull();
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    ).toBe(false);
  });

  it("advances a revising branch from a completed turn when its plan was already captured", async () => {
    const revisionTurnA = TurnId.makeUnsafe("revision-turn-a");
    const revisionTurnB = TurnId.makeUnsafe("revision-turn-b");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        revisionTurnId: revisionTurnA,
        status: "revised",
      },
      branchB: {
        ...makeWorkflow().branchB,
        revisionTurnId: null,
        status: "revising",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: revisionTurnA,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: revisionTurnA,
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: revisionTurnB,
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b"),
                turnId: revisionTurnB,
                planMarkdown: "Revised plan B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.makeUnsafe("author-b"),
        turnId: revisionTurnB,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("checkpoint-revision-b"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
        completedAt: NOW,
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe("revised");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.revisionTurnId).toBe(
      revisionTurnB,
    );
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.merge.status).toBe("in_progress");
  });

  it("repairs stale revised branch turn ids during reconciliation and starts merge", async () => {
    const planTurnA = TurnId.makeUnsafe("plan-turn-a");
    const planTurnB = TurnId.makeUnsafe("plan-turn-b");
    const revisionTurnA = TurnId.makeUnsafe("revision-turn-a");
    const revisionTurnB = TurnId.makeUnsafe("revision-turn-b");
    const revisionStartedAt = "2026-03-26T12:00:30.000Z";
    const revisionRequestedAt = "2026-03-26T12:01:00.000Z";
    const workflow = makeWorkflow({
      templateId: "builtin.planning.dual",
      templateVersion: 2,
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: planTurnA,
        revisionTurnId: planTurnA,
        status: "revised",
        updatedAt: revisionStartedAt,
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: planTurnB,
        revisionTurnId: planTurnB,
        status: "revised",
        updatedAt: revisionStartedAt,
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: revisionTurnA,
              state: "completed",
              requestedAt: revisionRequestedAt,
              startedAt: revisionRequestedAt,
              completedAt: revisionRequestedAt,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: revisionRequestedAt,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-a"),
                role: "assistant",
                text: "<proposed_plan>\nRevised plan A\n</proposed_plan>",
                turnId: revisionTurnA,
                streaming: false,
                createdAt: revisionRequestedAt,
                updatedAt: revisionRequestedAt,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a-revision"),
                turnId: revisionTurnA,
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: revisionRequestedAt,
                updatedAt: revisionRequestedAt,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: revisionTurnB,
              state: "completed",
              requestedAt: revisionRequestedAt,
              startedAt: revisionRequestedAt,
              completedAt: revisionRequestedAt,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: revisionRequestedAt,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-b"),
                role: "assistant",
                text: "Revised plan B",
                turnId: revisionTurnB,
                streaming: false,
                createdAt: revisionRequestedAt,
                updatedAt: revisionRequestedAt,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b-revision"),
                turnId: revisionTurnB,
                planMarkdown: "Revised plan B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: revisionRequestedAt,
                updatedAt: revisionRequestedAt,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    );

    const finalWorkflow = lastWorkflowUpsert(harness.dispatched)?.workflow;
    expect(finalWorkflow?.branchA.revisionTurnId).toBe(revisionTurnA);
    expect(finalWorkflow?.branchB.revisionTurnId).toBe(revisionTurnB);
    expect(finalWorkflow?.merge.status).toBe("in_progress");
    const mergeIntentIndex = harness.dispatched.findIndex(
      (command) =>
        command.type === "project.workflow.upsert" &&
        command.workflow.merge.status === "in_progress",
    );
    const mergeThreadCreateIndex = harness.dispatched.findIndex(
      (command) => command.type === "thread.create" && command.title === "Merge",
    );
    expect(mergeIntentIndex).toBeGreaterThanOrEqual(0);
    expect(mergeThreadCreateIndex).toBeGreaterThan(mergeIntentIndex);
    const synthesizedCapture = harness.dispatched.find(
      (command) =>
        command.type === "thread.proposed-plan.upsert" &&
        command.threadId === ThreadId.makeUnsafe("author-b") &&
        command.proposedPlan.turnId === revisionTurnB,
    );
    expect(synthesizedCapture).toBeUndefined();
  });

  it("repins a preliminary revision to the latest completed plan during startup reconciliation", async () => {
    const revisionTurnA = TurnId.makeUnsafe("revision-turn-a");
    const preliminaryTurnB = TurnId.makeUnsafe("revision-turn-b-preliminary");
    const finalTurnB = TurnId.makeUnsafe("revision-turn-b-final");
    const preliminaryCompletedAt = "2026-03-26T12:01:00.000Z";
    const finalRequestedAt = "2026-03-26T12:02:00.000Z";
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        revisionTurnId: revisionTurnA,
        status: "revised",
      },
      branchB: {
        ...makeWorkflow().branchB,
        revisionTurnId: preliminaryTurnB,
        status: "revised",
        updatedAt: preliminaryCompletedAt,
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.branchA.authorThreadId,
            latestTurn: {
              turnId: revisionTurnA,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: workflow.branchA.authorThreadId,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: revisionTurnA,
                planMarkdown: "FINAL_REVISED_PLAN_A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: workflow.branchB.authorThreadId,
            latestTurn: {
              turnId: finalTurnB,
              state: "completed",
              requestedAt: finalRequestedAt,
              startedAt: finalRequestedAt,
              completedAt: finalRequestedAt,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b-final"),
            },
            session: {
              threadId: workflow.branchB.authorThreadId,
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: finalRequestedAt,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b-preliminary"),
                turnId: preliminaryTurnB,
                planMarkdown: "PRELIMINARY_PREAMBLE_B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: preliminaryCompletedAt,
                updatedAt: preliminaryCompletedAt,
              },
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b-final"),
                turnId: finalTurnB,
                planMarkdown: "FINAL_REVISED_PLAN_B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: finalRequestedAt,
                updatedAt: finalRequestedAt,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    );

    const repinnedWorkflow = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "project.workflow.upsert" }> =>
        command.type === "project.workflow.upsert" &&
        command.workflow.branchB.revisionTurnId === finalTurnB,
    )?.workflow;
    const mergeTurn = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" &&
        command.message.text.includes("FINAL_REVISED_PLAN_B"),
    );

    expect(repinnedWorkflow?.merge.status).toBe("not_started");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.revisionTurnId).toBe(
      finalTurnB,
    );
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.merge.status).toBe("in_progress");
    expect(mergeTurn?.message.text).toContain("FINAL_REVISED_PLAN_A");
    expect(mergeTurn?.message.text).not.toContain("PRELIMINARY_PREAMBLE_B");
  });

  it("repins a newer revision after its live turn finishes and then starts merge", async () => {
    const revisionTurnA = TurnId.makeUnsafe("revision-turn-a");
    const preliminaryTurnB = TurnId.makeUnsafe("revision-turn-b-preliminary");
    const finalTurnB = TurnId.makeUnsafe("revision-turn-b-final");
    const preliminaryCompletedAt = "2026-03-26T12:01:00.000Z";
    const finalRequestedAt = "2026-03-26T12:02:00.000Z";
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        revisionTurnId: revisionTurnA,
        status: "revised",
      },
      branchB: {
        ...makeWorkflow().branchB,
        revisionTurnId: preliminaryTurnB,
        status: "revised",
        updatedAt: preliminaryCompletedAt,
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.branchA.authorThreadId,
            latestTurn: {
              turnId: revisionTurnA,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: workflow.branchA.authorThreadId,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: revisionTurnA,
                planMarkdown: "FINAL_REVISED_PLAN_A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: workflow.branchB.authorThreadId,
            latestTurn: {
              turnId: finalTurnB,
              state: "running",
              requestedAt: finalRequestedAt,
              startedAt: finalRequestedAt,
              completedAt: null,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b-final"),
            },
            session: {
              threadId: workflow.branchB.authorThreadId,
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: finalTurnB,
              lastError: null,
              updatedAt: finalRequestedAt,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-b-final"),
                role: "assistant",
                text: "FINAL_REVISED_PLAN_B",
                turnId: finalTurnB,
                streaming: false,
                createdAt: finalRequestedAt,
                updatedAt: finalRequestedAt,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b-preliminary"),
                turnId: preliminaryTurnB,
                planMarkdown: "PRELIMINARY_PREAMBLE_B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: preliminaryCompletedAt,
                updatedAt: preliminaryCompletedAt,
              },
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b-final"),
                turnId: finalTurnB,
                planMarkdown: "FINAL_REVISED_PLAN_B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: finalRequestedAt,
                updatedAt: finalRequestedAt,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.turn-diff-completed", {
        threadId: workflow.branchB.authorThreadId,
        turnId: finalTurnB,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("checkpoint-author-b-final"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.makeUnsafe("assistant-author-b-final"),
        completedAt: finalRequestedAt,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(harness.getSnapshot().planningWorkflows[0]?.branchB.revisionTurnId).toBe(
      preliminaryTurnB,
    );

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: workflow.branchB.authorThreadId,
        session: {
          threadId: workflow.branchB.authorThreadId,
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: finalRequestedAt,
        },
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.revisionTurnId).toBe(
      finalTurnB,
    );
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.merge.status).toBe("in_progress");
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" &&
          command.message.text.includes("FINAL_REVISED_PLAN_B") &&
          !command.message.text.includes("PRELIMINARY_PREAMBLE_B"),
      ),
    ).toBe(true);
  });

  it.each([
    { name: "newer turn is still running", latestState: "running", hasPlan: true },
    {
      name: "newer turn predates the pinned revision",
      latestState: "completed",
      hasPlan: true,
      latestRequestedAt: "2026-03-26T12:00:00.000Z",
    },
    {
      name: "newer turn shares the pinned revision timestamp",
      latestState: "completed",
      hasPlan: true,
      latestRequestedAt: "2026-03-26T12:01:00.000Z",
    },
    { name: "newer turn has no consumable plan", latestState: "completed", hasPlan: false },
    {
      name: "merge has already started",
      latestState: "completed",
      hasPlan: true,
      mergeStatus: "in_progress",
    },
    {
      name: "workflow is archived",
      latestState: "completed",
      hasPlan: true,
      archivedAt: "2026-03-26T12:03:00.000Z",
    },
    {
      name: "workflow is deleted",
      latestState: "completed",
      hasPlan: true,
      deletedAt: "2026-03-26T12:03:00.000Z",
    },
  ] as const)(
    "does not repin a revised branch when $name",
    async ({ latestState, hasPlan, latestRequestedAt, mergeStatus, archivedAt, deletedAt }) => {
      const revisionTurnA = TurnId.makeUnsafe("revision-turn-a");
      const pinnedTurnB = TurnId.makeUnsafe("revision-turn-b-pinned");
      const newerTurnB = TurnId.makeUnsafe("revision-turn-b-newer");
      const branchUpdatedAt = "2026-03-26T12:01:00.000Z";
      const requestedAt = latestRequestedAt ?? "2026-03-26T12:02:00.000Z";
      const resolvedMergeStatus = mergeStatus ?? "not_started";
      const workflow = makeWorkflow({
        branchA: {
          ...makeWorkflow().branchA,
          revisionTurnId: revisionTurnA,
          status: "revised",
        },
        branchB: {
          ...makeWorkflow().branchB,
          revisionTurnId: pinnedTurnB,
          status: "revised",
          updatedAt: branchUpdatedAt,
        },
        merge: {
          ...makeWorkflow().merge,
          threadId:
            resolvedMergeStatus === "not_started"
              ? null
              : ThreadId.makeUnsafe("merge-thread-running"),
          outputFilePath: null,
          turnId: null,
          approvedPlanId: null,
          status: resolvedMergeStatus,
        },
        archivedAt: archivedAt ?? null,
        deletedAt: deletedAt ?? null,
      });
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            makeThread({
              id: workflow.branchA.authorThreadId,
              latestTurn: {
                turnId: revisionTurnA,
                state: "completed",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
              },
              session: {
                threadId: workflow.branchA.authorThreadId,
                status: "ready",
                providerName: "codex",
                runtimeMode: "full-access",
                activeTurnId: null,
                lastError: null,
                updatedAt: NOW,
              },
              proposedPlans: [
                {
                  id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                  turnId: revisionTurnA,
                  planMarkdown: "FINAL_REVISED_PLAN_A",
                  implementedAt: null,
                  implementationThreadId: null,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
            }),
            makeThread({
              id: workflow.branchB.authorThreadId,
              latestTurn: {
                turnId: newerTurnB,
                state: latestState,
                requestedAt,
                startedAt: requestedAt,
                completedAt: latestState === "completed" ? requestedAt : null,
                assistantMessageId: hasPlan
                  ? MessageId.makeUnsafe("assistant-author-b-newer")
                  : null,
              },
              session: {
                threadId: workflow.branchB.authorThreadId,
                status: latestState === "completed" ? "ready" : "running",
                providerName: "claudeAgent",
                runtimeMode: "full-access",
                activeTurnId: latestState === "completed" ? null : newerTurnB,
                lastError: null,
                updatedAt: requestedAt,
              },
              proposedPlans: hasPlan
                ? [
                    {
                      id: OrchestrationProposedPlanId.makeUnsafe("plan-b-newer"),
                      turnId: newerTurnB,
                      planMarkdown: "NEWER_REVISED_PLAN_B",
                      implementedAt: null,
                      implementationThreadId: null,
                      createdAt: requestedAt,
                      updatedAt: requestedAt,
                    },
                  ]
                : [],
            }),
            ...(resolvedMergeStatus === "in_progress"
              ? [
                  makeThread({
                    id: ThreadId.makeUnsafe("merge-thread-running"),
                    session: {
                      threadId: ThreadId.makeUnsafe("merge-thread-running"),
                      status: "running",
                      providerName: "codex",
                      runtimeMode: "full-access",
                      activeTurnId: TurnId.makeUnsafe("merge-turn-running"),
                      lastError: null,
                      updatedAt: requestedAt,
                    },
                  }),
                ]
              : []),
          ],
        }),
      );

      await harness.start();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(harness.getSnapshot().planningWorkflows[0]?.branchB.revisionTurnId).toBe(pinnedTurnB);
      expect(
        harness.dispatched.some(
          (command) =>
            command.type === "project.workflow.upsert" &&
            command.workflow.branchB.revisionTurnId === newerTurnB,
        ),
      ).toBe(false);
      expect(
        harness.dispatched.some(
          (command) => command.type === "thread.create" && command.title === "Merge",
        ),
      ).toBe(false);
    },
  );

  it("starts merge with the proposed plans that match each recorded revision turn", async () => {
    const revisionTurnA = TurnId.makeUnsafe("revision-turn-a");
    const revisionTurnB = TurnId.makeUnsafe("revision-turn-b");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        revisionTurnId: revisionTurnA,
        status: "revised",
      },
      branchB: {
        ...makeWorkflow().branchB,
        revisionTurnId: revisionTurnB,
        status: "revised",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: revisionTurnA,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: revisionTurnA,
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a-stale"),
                turnId: TurnId.makeUnsafe("stale-turn-a"),
                planMarkdown: "Stale later plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: "2026-03-26T12:00:01.000Z",
                updatedAt: "2026-03-26T12:00:01.000Z",
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: revisionTurnB,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b"),
                turnId: revisionTurnB,
                planMarkdown: "Revised plan B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    );

    const mergeTurnStart = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" &&
        command.message.text.includes(
          "You have two independently authored and reviewed implementation plans",
        ),
    );
    expect(mergeTurnStart?.message.text).toContain("Revised plan A");
    expect(mergeTurnStart?.message.text).not.toContain("Stale later plan A");
    expect(mergeTurnStart?.message.text).toContain("Revised plan B");
  });

  it("does not mark merge ready for manual review until the merge turn finishes", async () => {
    const mergeTurnId = TurnId.makeUnsafe("merge-turn");
    const workflow = makeWorkflow({
      merge: {
        ...makeWorkflow().merge,
        threadId: ThreadId.makeUnsafe("merge-thread"),
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "in_progress",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            latestTurn: {
              turnId: mergeTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-merge"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("merge-thread"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: mergeTurnId,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-merge"),
                role: "assistant",
                text: "Merged plan",
                turnId: mergeTurnId,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.proposed-plan-upserted", {
        threadId: ThreadId.makeUnsafe("merge-thread"),
        proposedPlan: {
          id: OrchestrationProposedPlanId.makeUnsafe("merged-plan"),
          turnId: mergeTurnId,
          planMarkdown: "Merged plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(harness.getSnapshot().planningWorkflows[0]?.merge.status).toBe("in_progress");

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("merge-thread"),
        session: {
          threadId: ThreadId.makeUnsafe("merge-thread"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(
      () => lastWorkflowUpsert(harness!.dispatched)?.workflow.merge.status === "manual_review",
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.merge.turnId).toBe(mergeTurnId);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.merge.approvedPlanId).toBe(
      "merged-plan",
    );
  });

  it("re-pins the approved merged plan when the manual-review merge chat is refined", async () => {
    const refineTurnId = TurnId.makeUnsafe("merge-refine-turn");
    const refinedAt = "2026-03-26T12:05:00.000Z";
    const workflow = makeWorkflow({
      merge: {
        ...makeWorkflow().merge,
        turnId: "old-merge-turn",
        approvedPlanId: "old-plan",
        status: "manual_review",
      },
      implementation: null,
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            interactionMode: "plan",
            latestTurn: {
              turnId: refineTurnId,
              state: "completed",
              requestedAt: refinedAt,
              startedAt: refinedAt,
              completedAt: refinedAt,
              assistantMessageId: MessageId.makeUnsafe("assistant-refine"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("merge-thread"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: refinedAt,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("old-plan"),
                turnId: TurnId.makeUnsafe("old-merge-turn"),
                planMarkdown: "# Old merged plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent(
        "thread.proposed-plan-upserted",
        {
          threadId: ThreadId.makeUnsafe("merge-thread"),
          proposedPlan: {
            id: OrchestrationProposedPlanId.makeUnsafe("refined-plan"),
            turnId: refineTurnId,
            planMarkdown: "# Refined merged plan",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: refinedAt,
            updatedAt: refinedAt,
          },
        },
        refinedAt,
      ),
    );

    await waitFor(
      () =>
        lastWorkflowUpsert(harness!.dispatched)?.workflow.merge.approvedPlanId === "refined-plan",
    );

    const workflowUpsert = lastWorkflowUpsert(harness.dispatched);
    expect(workflowUpsert?.workflow.merge.turnId).toBe(refineTurnId);
    expect(workflowUpsert?.workflow.merge.updatedAt).toBe(refinedAt);
    expect(workflowUpsert?.workflow.updatedAt).toBe(refinedAt);
  });

  it("does not re-pin manual-review merge plans after implementation has started", async () => {
    const refineTurnId = TurnId.makeUnsafe("merge-refine-turn");
    const workflow = makeWorkflow({
      merge: {
        ...makeWorkflow().merge,
        approvedPlanId: "old-plan",
        status: "manual_review",
      },
      implementation: makeImplementation(),
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            interactionMode: "plan",
          }),
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("implementation-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.proposed-plan-upserted", {
        threadId: ThreadId.makeUnsafe("merge-thread"),
        proposedPlan: {
          id: OrchestrationProposedPlanId.makeUnsafe("refined-plan"),
          turnId: refineTurnId,
          planMarkdown: "# Refined merged plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(lastWorkflowUpsert(harness.dispatched)).toBeNull();
    expect(harness.getSnapshot().planningWorkflows[0]?.merge.approvedPlanId).toBe("old-plan");
  });

  it("does not re-pin manual-review merge plans from implemented source-plan upserts", async () => {
    const implementedAt = "2026-03-26T12:06:00.000Z";
    const workflow = makeWorkflow({
      merge: {
        ...makeWorkflow().merge,
        approvedPlanId: "old-plan",
        status: "manual_review",
      },
      implementation: null,
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            interactionMode: "plan",
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent(
        "thread.proposed-plan-upserted",
        {
          threadId: ThreadId.makeUnsafe("merge-thread"),
          proposedPlan: {
            id: OrchestrationProposedPlanId.makeUnsafe("implemented-plan"),
            turnId: TurnId.makeUnsafe("merge-turn"),
            planMarkdown: "# Implemented merged plan",
            implementedAt,
            implementationThreadId: ThreadId.makeUnsafe("implementation-thread"),
            createdAt: NOW,
            updatedAt: implementedAt,
          },
        },
        implementedAt,
      ),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(lastWorkflowUpsert(harness.dispatched)).toBeNull();
    expect(harness.getSnapshot().planningWorkflows[0]?.merge.approvedPlanId).toBe("old-plan");
  });

  it("synthesizes an explicitly wrapped revised plan and starts merge", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        revisionTurnId: "revision-turn-a",
        status: "revised",
      },
      branchB: {
        ...makeWorkflow().branchB,
        revisionTurnId: null,
        status: "revising",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-a"),
                role: "assistant",
                text: "Revised plan A",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: "plan-a",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.makeUnsafe("author-b"),
        turnId: TurnId.makeUnsafe("revision-turn-b"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("checkpoint-author-b"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
        completedAt: NOW,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    ).toBe(false);

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-a"),
                role: "assistant",
                text: "Revised plan A",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: "plan-a",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-b"),
                role: "assistant",
                text: "<proposed_plan>\nRevised plan B\n</proposed_plan>",
                reasoningText: "Private planning reasoning",
                turnId: TurnId.makeUnsafe("revision-turn-b"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.emit(
      makeEvent("thread.message-sent", {
        threadId: ThreadId.makeUnsafe("author-b"),
        messageId: MessageId.makeUnsafe("assistant-author-b"),
        role: "assistant",
        text: "<proposed_plan>\nRevised plan B\n</proposed_plan>",
        reasoningText: "Private planning reasoning",
        turnId: TurnId.makeUnsafe("revision-turn-b"),
        streaming: false,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    );

    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.proposed-plan.upsert" &&
          command.threadId === ThreadId.makeUnsafe("author-b") &&
          command.proposedPlan.planMarkdown === "Revised plan B",
      ),
    ).toBe(true);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe("revised");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.merge.status).toBe("in_progress");
  });

  it.each([1, 2])(
    "repairs ordinary assistant text instead of capturing a plan in v%s",
    async (templateVersion) => {
      const turnId = TurnId.makeUnsafe("natural-plan-turn");
      const workflow = makeWorkflow({
        templateId: "builtin.planning.dual",
        templateVersion,
        branchA: {
          ...makeWorkflow().branchA,
          status: "authoring",
        },
      });
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            makeThread({
              id: workflow.branchA.authorThreadId,
              latestTurn: {
                turnId,
                state: "completed",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: MessageId.makeUnsafe(`assistant-${turnId}`),
              },
              session: {
                threadId: workflow.branchA.authorThreadId,
                status: "ready",
                providerName: "codex",
                runtimeMode: "full-access",
                activeTurnId: null,
                lastError: null,
                updatedAt: NOW,
              },
              messages: [
                {
                  id: MessageId.makeUnsafe(`assistant-${turnId}`),
                  role: "assistant",
                  text: "Three exploration agents are still running. Waiting on the explorers now.",
                  turnId,
                  streaming: false,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
              proposedPlans: [],
            }),
          ],
        }),
      );
      await harness.start();

      await waitFor(
        () => harness!.getSnapshot().planningWorkflows[0]?.branchA.authorFormatRepairAttempts === 1,
      );
      expect(
        harness.dispatched.some((command) => command.type === "thread.proposed-plan.upsert"),
      ).toBe(false);
      expect(turnStartsForThread(harness.dispatched, workflow.branchA.authorThreadId)).toHaveLength(
        1,
      );
      expect(
        harness.getSnapshot().planningWorkflows[0]?.branchA.authorFormatRepairAttempts ?? 0,
      ).toBe(1);
    },
  );

  it.each([
    { stage: "authoring", repairValid: true },
    { stage: "authoring", repairValid: false },
    { stage: "merge", repairValid: true },
    { stage: "merge", repairValid: false },
  ] as const)(
    "does not re-evaluate a rejected $stage turn while its repair starts (repair valid: $repairValid)",
    async ({ stage, repairValid }) => {
      const rejectedTurnId = TurnId.makeUnsafe("rejected-turn"),
        repairTurnId = TurnId.makeUnsafe("repair-turn");
      const plan = (threadId: ThreadId, turnId: string, at = NOW) =>
        makeThread({
          id: threadId,
          latestTurn: {
            turnId: TurnId.makeUnsafe(turnId),
            state: "completed",
            requestedAt: at,
            startedAt: at,
            completedAt: at,
            assistantMessageId: MessageId.makeUnsafe(`assistant-${turnId}`),
          },
          proposedPlans: [
            {
              id: `plan-${turnId}`,
              turnId: TurnId.makeUnsafe(turnId),
              planMarkdown: `# Plan ${turnId}`,
              implementedAt: null,
              implementationThreadId: null,
              createdAt: at,
              updatedAt: at,
            },
          ],
        });
      const target =
        stage === "merge" ? ThreadId.makeUnsafe("merge-thread") : ThreadId.makeUnsafe("author-a");
      const targetThread = (turnId: TurnId, valid: boolean, at: string) =>
        makeThread({
          id: target,
          latestTurn: {
            turnId,
            state: "completed",
            requestedAt: at,
            startedAt: at,
            completedAt: at,
            assistantMessageId: MessageId.makeUnsafe(`assistant-${turnId}`),
          },
          session: {
            threadId: target,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: at,
          },
          messages: [
            {
              id: MessageId.makeUnsafe(`assistant-${turnId}`),
              role: "assistant",
              text: "Still exploring; the plan follows.",
              turnId,
              streaming: false,
              createdAt: at,
              updatedAt: at,
            },
          ],
          proposedPlans: valid
            ? [
                {
                  id: `plan-${turnId}`,
                  turnId,
                  planMarkdown: "# Repaired plan",
                  implementedAt: null,
                  implementationThreadId: null,
                  createdAt: at,
                  updatedAt: at,
                },
              ]
            : [],
        });
      const base = makeWorkflow();
      const workflow =
        stage === "merge"
          ? makeWorkflow({
              branchA: { ...base.branchA, revisionTurnId: "revision-a" },
              branchB: { ...base.branchB, revisionTurnId: "revision-b" },
              merge: {
                ...base.merge,
                turnId: null,
                approvedPlanId: null,
                status: "in_progress",
              },
            })
          : makeWorkflow({ branchA: { ...base.branchA, status: "authoring" } });
      const others =
        stage === "merge"
          ? [
              plan(ThreadId.makeUnsafe("author-a"), "revision-a"),
              plan(ThreadId.makeUnsafe("author-b"), "revision-b"),
            ]
          : [];
      const withTarget = (thread: OrchestrationReadModel["threads"][number]) => ({
        ...harness!.getSnapshot(),
        threads: [...others, thread],
      });
      const repairAttempts = () => {
        const current = harness!.getSnapshot().planningWorkflows[0]!;
        return stage === "merge"
          ? current.merge.formatRepairAttempts
          : current.branchA.authorFormatRepairAttempts;
      };
      const stageState = () => {
        const current = harness!.getSnapshot().planningWorkflows[0]!;
        return stage === "merge"
          ? {
              status: current.merge.status,
              error: current.merge.error,
              updatedAt: current.merge.updatedAt,
            }
          : {
              status: current.branchA.status,
              error: current.branchA.error,
              updatedAt: current.branchA.updatedAt,
            };
      };
      const sessionReady = (id: string, at: string, turnCostUsd?: number) => ({
        ...makeEvent(
          "thread.session-set",
          {
            threadId: target,
            session: {
              threadId: target,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: at,
              // A processed event adds its cost: a signal that it was handled.
              ...(turnCostUsd !== undefined ? { turnCostUsd } : {}),
            },
          },
          at,
        ),
        eventId: EventId.makeUnsafe(id),
        commandId: CommandId.makeUnsafe(`command-${id}`),
        correlationId: CommandId.makeUnsafe(`command-${id}`),
      });

      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [...others, targetThread(rejectedTurnId, false, NOW)],
        }),
      );
      await harness.start();
      const rejected = () =>
        stage === "merge"
          ? harness!.getSnapshot().planningWorkflows[0]!.merge.rejectedDocumentTurnId
          : harness!.getSnapshot().planningWorkflows[0]!.branchA.rejectedDocumentTurnId;
      // The rejected turn is recorded once the repair turn was dispatched.
      await waitFor(() => repairAttempts() === 1 && rejected() === rejectedTurnId);
      const repairStartedAt = stageState().updatedAt;
      expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(1);

      // The session-ready the reactor emits while setting up the repair turn
      // reuses the request's timestamp, equal to the rejected turn's completion.
      harness.setSnapshot(withTarget(targetThread(rejectedTurnId, false, repairStartedAt)));
      const costHandled = (total: number) =>
        waitFor(() => harness!.getSnapshot().planningWorkflows[0]!.totalCostUsd === total);
      await harness.emit(sessionReady("reactor-session-ready", repairStartedAt, 0.25));
      await harness.emit(sessionReady("reactor-session-ready-again", repairStartedAt, 0.25));
      await costHandled(0.5);
      await harness.drain();
      expect(stageState()).toMatchObject({
        status: stage === "merge" ? "in_progress" : "authoring",
        error: null,
      });
      expect(repairAttempts()).toBe(1);
      expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(1);

      // The repair turn itself decides the stage.
      harness.setSnapshot(withTarget(targetThread(repairTurnId, repairValid, repairStartedAt)));
      await harness.emit(sessionReady("repair-session-ready", repairStartedAt));
      await waitFor(
        () => stageState().status !== (stage === "merge" ? "in_progress" : "authoring"),
      );
      if (repairValid) {
        expect(stageState().status).not.toBe("error");
        expect(stageState().status).not.toBe(stage === "merge" ? "in_progress" : "authoring");
      } else {
        expect(stageState().status).toBe("error");
        expect(stageState().error).toContain("Invalid proposed-plan capture");
      }
      expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(1);
    },
  );

  it.each(["authoring", "merge"] as const)(
    "fails the %s stage visibly when its repair turn cannot be dispatched",
    async (stage) => {
      const rejectedTurnId = TurnId.makeUnsafe("rejected-turn");
      const target =
        stage === "merge" ? ThreadId.makeUnsafe("merge-thread") : ThreadId.makeUnsafe("author-a");
      const plan = (threadId: ThreadId, turnId: string) =>
        makeThread({
          id: threadId,
          latestTurn: {
            turnId: TurnId.makeUnsafe(turnId),
            state: "completed",
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: NOW,
            assistantMessageId: MessageId.makeUnsafe(`assistant-${turnId}`),
          },
          proposedPlans: [
            {
              id: `plan-${turnId}`,
              turnId: TurnId.makeUnsafe(turnId),
              planMarkdown: `# Plan ${turnId}`,
              implementedAt: null,
              implementationThreadId: null,
              createdAt: NOW,
              updatedAt: NOW,
            },
          ],
        });
      const rejectedThread = makeThread({
        id: target,
        latestTurn: {
          turnId: rejectedTurnId,
          state: "completed",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          assistantMessageId: MessageId.makeUnsafe("assistant-rejected"),
        },
        session: {
          threadId: target,
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-rejected"),
            role: "assistant",
            text: "Still exploring; the plan follows.",
            turnId: rejectedTurnId,
            streaming: false,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      });
      const base = makeWorkflow();
      const workflow =
        stage === "merge"
          ? makeWorkflow({
              branchA: { ...base.branchA, revisionTurnId: "revision-a" },
              branchB: { ...base.branchB, revisionTurnId: "revision-b" },
              merge: { ...base.merge, turnId: null, approvedPlanId: null, status: "in_progress" },
            })
          : makeWorkflow({ branchA: { ...base.branchA, status: "authoring" } });
      const others =
        stage === "merge"
          ? [
              plan(ThreadId.makeUnsafe("author-a"), "revision-a"),
              plan(ThreadId.makeUnsafe("author-b"), "revision-b"),
            ]
          : [];
      harness = await createHarness(
        makeReadModel({ workflow, threads: [...others, rejectedThread] }),
        {
          dispatchDefect: (command) =>
            command.type === "thread.turn.start" && command.threadId === target
              ? new Error("repair turn could not be dispatched")
              : null,
        },
      );
      const current = () => harness!.getSnapshot().planningWorkflows[0]!;
      const stageState = () => (stage === "merge" ? current().merge : current().branchA);
      const attempts = () =>
        stage === "merge"
          ? current().merge.formatRepairAttempts
          : current().branchA.authorFormatRepairAttempts;
      await harness.start();
      // The failed dispatch fails the stage with a Retry, instead of leaving it running
      // with no turn and the rejected turn skipped.
      await waitFor(() => stageState().status === "error");
      expect(attempts()).toBe(1);
      expect(stageState().error).toContain("Invalid proposed-plan capture");
      expect(stageState().error).toContain("could not be started");
      expect(stageState().rejectedDocumentTurnId ?? null).toBeNull();
      expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(0);
    },
  );

  it.each([
    {
      name: "native Claude plan",
      native: true,
      text: "Plan submitted.",
      running: false,
      accepted: true,
    },
    {
      name: "wrapped Claude plan",
      native: false,
      text: "<proposed_plan>\n# Plan\n</proposed_plan>",
      running: false,
      accepted: true,
    },
    {
      name: "empty wrapper",
      native: false,
      text: "<proposed_plan>\n\n</proposed_plan>",
      running: false,
      accepted: false,
    },
    {
      name: "unclosed wrapper",
      native: false,
      text: "<proposed_plan>\n# Plan",
      running: false,
      accepted: false,
    },
    { name: "reasoning-only wrapper", native: false, text: "", running: false, accepted: false },
    {
      name: "active native plan",
      native: true,
      text: "Still checking.",
      running: true,
      accepted: false,
    },
    {
      name: "active waiting message",
      native: false,
      text: "Waiting on explorers.",
      running: true,
      accepted: false,
    },
  ])(
    "enforces explicit capture and completion for $name",
    async ({ native, text, running, accepted }) => {
      const turnId = TurnId.makeUnsafe("capture-turn");
      const messageId = MessageId.makeUnsafe("capture-message");
      const workflow = makeWorkflow({
        branchA: {
          ...makeWorkflow().branchA,
          authorSlot: { provider: "claudeAgent", model: "claude-opus-5-5" },
          status: "authoring",
          // Exercise the bounded repair path: invalid output must fail, not loop.
          authorFormatRepairAttempts: 1,
        },
      });
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            makeThread({
              id: workflow.branchA.authorThreadId,
              latestTurn: {
                turnId,
                state: "completed",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: messageId,
              },
              session: {
                threadId: workflow.branchA.authorThreadId,
                providerName: "claudeAgent",
                runtimeMode: "full-access",
                status: running ? "running" : "ready",
                activeTurnId: running ? turnId : null,
                lastError: null,
                updatedAt: NOW,
              },
              messages: [
                {
                  id: messageId,
                  turnId,
                  role: "assistant",
                  text,
                  reasoningText:
                    "<proposed_plan>\nPrivate reasoning, not a submission\n</proposed_plan>",
                  streaming: false,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
              proposedPlans: native
                ? [
                    {
                      id: "native-plan",
                      turnId,
                      planMarkdown: "# Plan",
                      implementedAt: null,
                      implementationThreadId: null,
                      createdAt: NOW,
                      updatedAt: NOW,
                    },
                  ]
                : [],
              activities: [
                {
                  id: EventId.makeUnsafe("markdown-edit"),
                  turnId,
                  createdAt: NOW,
                  tone: "info",
                  kind: "tool.completed",
                  summary: "Edited unrelated Markdown",
                  payload: { changedFiles: ["README.md"] },
                },
              ],
            }),
          ],
        }),
      );
      await harness.start();
      if (!running)
        await waitFor(
          () =>
            harness!.getSnapshot().planningWorkflows[0]?.branchA.status ===
            (accepted ? "plan_saved" : "error"),
        );
      const branch = harness.getSnapshot().planningWorkflows[0]?.branchA;
      expect(branch?.status).toBe(running ? "authoring" : accepted ? "plan_saved" : "error");
      expect(turnStartsForThread(harness.dispatched, workflow.branchA.authorThreadId)).toHaveLength(
        0,
      );
      if (!accepted) {
        expect(
          harness.dispatched.some((command) => command.type === "thread.proposed-plan.upsert"),
        ).toBe(false);
      }
      if (!running && !accepted) expect(branch?.error).toContain("Invalid proposed-plan capture");
    },
  );

  it("ignores stale proposed-plan upserts while a branch is revising", async () => {
    const oldPlanTurnId = TurnId.makeUnsafe("plan-turn-old");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: oldPlanTurnId,
        revisionTurnId: TurnId.makeUnsafe("revision-turn-new"),
        status: "revising",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: oldPlanTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-plan-old"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-plan-old"),
                role: "assistant",
                text: "Original plan",
                turnId: oldPlanTurnId,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    const workflowUpsertCountBefore = harness.dispatched.filter(
      (command) => command.type === "project.workflow.upsert",
    ).length;

    await harness.emit(
      makeEvent("thread.proposed-plan-upserted", {
        threadId: ThreadId.makeUnsafe("author-a"),
        proposedPlan: {
          id: OrchestrationProposedPlanId.makeUnsafe("plan-old"),
          turnId: oldPlanTurnId,
          planMarkdown: "Original plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      harness.dispatched.filter((command) => command.type === "project.workflow.upsert"),
    ).toHaveLength(workflowUpsertCountBefore);
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Merge",
      ),
    ).toBe(false);
  });

  it("ignores late proposed-plan upserts after reviews have started", async () => {
    const planTurnId = TurnId.makeUnsafe("plan-turn-a");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId,
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-a"),
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_requested",
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: TurnId.makeUnsafe("plan-turn-b"),
        reviews: [
          {
            slot: "cross",
            threadId: ThreadId.makeUnsafe("review-b"),
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "reviews_requested",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: planTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-plan-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-plan-a"),
                role: "assistant",
                text: "Plan A",
                turnId: planTurnId,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: planTurnId,
                planMarkdown: "Plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("review-a"),
            session: {
              threadId: ThreadId.makeUnsafe("review-a"),
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("review-turn-a"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
          makeThread({
            id: ThreadId.makeUnsafe("review-b"),
            session: {
              threadId: ThreadId.makeUnsafe("review-b"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("review-turn-b"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();

    const workflowUpsertCountBefore = harness.dispatched.filter(
      (command) => command.type === "project.workflow.upsert",
    ).length;

    await harness.emit(
      makeEvent("thread.proposed-plan-upserted", {
        threadId: ThreadId.makeUnsafe("author-a"),
        proposedPlan: {
          id: OrchestrationProposedPlanId.makeUnsafe("plan-a-late"),
          turnId: planTurnId,
          planMarkdown: "Plan A",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      harness.dispatched.filter((command) => command.type === "project.workflow.upsert"),
    ).toHaveLength(workflowUpsertCountBefore);
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.status).toBe("reviews_requested");
  });

  it("re-pins a plan-saved branch to a later proposed plan before reviews start", async () => {
    const statusTurnId = TurnId.makeUnsafe("status-turn-a");
    const finalTurnId = TurnId.makeUnsafe("final-turn-a");
    const planTurnIdB = TurnId.makeUnsafe("plan-turn-b");
    const statusAt = "2026-03-26T12:00:00.000Z";
    const finalAt = "2026-03-26T12:02:00.000Z";
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: statusTurnId,
        status: "plan_saved",
        updatedAt: statusAt,
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: planTurnIdB,
        status: "plan_saved",
        updatedAt: statusAt,
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: finalTurnId,
              state: "completed",
              requestedAt: finalAt,
              startedAt: finalAt,
              completedAt: finalAt,
              processingQuiescedAt: null,
              assistantMessageId: MessageId.makeUnsafe("assistant-final-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: finalAt,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-status-a"),
                role: "assistant",
                text: "STATUS_ONLY_DO_NOT_REVIEW",
                turnId: statusTurnId,
                streaming: false,
                createdAt: statusAt,
                updatedAt: statusAt,
              },
              {
                id: MessageId.makeUnsafe("assistant-final-a"),
                role: "assistant",
                text: "FINAL_PLAN_A_FOR_REVIEW",
                turnId: finalTurnId,
                streaming: false,
                createdAt: finalAt,
                updatedAt: finalAt,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("status-plan-a"),
                turnId: statusTurnId,
                planMarkdown: "STATUS_ONLY_DO_NOT_REVIEW",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: statusAt,
                updatedAt: statusAt,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: planTurnIdB,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-plan-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-plan-b"),
                role: "assistant",
                text: "Plan B",
                turnId: planTurnIdB,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b"),
                turnId: planTurnIdB,
                planMarkdown: "Plan B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent(
        "thread.proposed-plan-upserted",
        {
          threadId: ThreadId.makeUnsafe("author-a"),
          proposedPlan: {
            id: OrchestrationProposedPlanId.makeUnsafe("final-plan-a"),
            turnId: finalTurnId,
            planMarkdown: "FINAL_PLAN_A_FOR_REVIEW",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: finalAt,
            updatedAt: finalAt,
          },
        },
        finalAt,
      ),
    );
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        {
          threadId: ThreadId.makeUnsafe("author-a"),
          turnId: finalTurnId,
          processingQuiescedAt: finalAt,
        },
        finalAt,
      ),
    );

    await waitFor(
      () =>
        lastWorkflowUpsert(harness!.dispatched)?.workflow.branchA.status === "reviews_requested",
    );

    const finalWorkflow = lastWorkflowUpsert(harness.dispatched)?.workflow;
    expect(finalWorkflow?.branchA.planTurnId).toBe(finalTurnId);
    expect(finalWorkflow?.branchB.status).toBe("reviews_requested");

    const reviewPrompts = harness.dispatched
      .filter(
        (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
          command.type === "thread.turn.start",
      )
      .map((command) => command.message.text);
    expect(reviewPrompts.some((prompt) => prompt.includes("FINAL_PLAN_A_FOR_REVIEW"))).toBe(true);
    expect(reviewPrompts.some((prompt) => prompt.includes("STATUS_ONLY_DO_NOT_REVIEW"))).toBe(
      false,
    );
  });

  it("does not re-pin a plan-saved branch after reviews have started", async () => {
    await expectPlanSavedBranchRepinSkipped({
      reviews: [
        {
          slot: "cross",
          threadId: ThreadId.makeUnsafe("review-a"),
          outputFilePath: null,
          status: "running",
          error: null,
          retryCount: 0,
          lastRetryAt: null,
          updatedAt: NOW,
        },
      ],
    });
  });

  it("does not re-pin a plan-saved branch after merge has started", async () => {
    await expectPlanSavedBranchRepinSkipped({
      mergeStatus: "in_progress",
    });
  });

  it("does not re-pin a plan-saved branch to a later turn without a proposed plan", async () => {
    await expectPlanSavedBranchRepinSkipped({
      trigger: "message-sent",
    });
  });

  it("starts reviews from pinned plans after a newer no-plan follow-up quiesces", async () => {
    const planTurnIdA = TurnId.makeUnsafe("plan-turn-a");
    const planTurnIdB = TurnId.makeUnsafe("plan-turn-b");
    const followUpTurnIdB = TurnId.makeUnsafe("follow-up-turn-b");
    const savedAt = "2026-08-31T17:01:57.000Z";
    const followUpAt = "2026-08-31T17:08:41.000Z";
    const quiescedAt = "2026-08-31T17:12:19.000Z";
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "plan_saved",
        planTurnId: planTurnIdA,
        revisionTurnId: null,
        updatedAt: savedAt,
      },
      branchB: {
        ...makeWorkflow().branchB,
        status: "plan_saved",
        planTurnId: planTurnIdB,
        revisionTurnId: null,
        updatedAt: savedAt,
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: planTurnIdA,
              state: "completed",
              requestedAt: savedAt,
              startedAt: savedAt,
              completedAt: savedAt,
              processingQuiescedAt: savedAt,
              assistantMessageId: MessageId.makeUnsafe("assistant-plan-a"),
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: planTurnIdA,
                planMarkdown: "PINNED_PLAN_A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: savedAt,
                updatedAt: savedAt,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: followUpTurnIdB,
              state: "completed",
              requestedAt: followUpAt,
              startedAt: followUpAt,
              completedAt: quiescedAt,
              processingQuiescedAt: quiescedAt,
              assistantMessageId: MessageId.makeUnsafe("assistant-follow-up-b"),
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b"),
                turnId: planTurnIdB,
                planMarkdown: "PINNED_PLAN_B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: savedAt,
                updatedAt: savedAt,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]?.branchA.status === "reviews_requested",
    );

    const finalWorkflow = harness.getSnapshot().planningWorkflows[0];
    expect(finalWorkflow?.branchA.planTurnId).toBe(planTurnIdA);
    expect(finalWorkflow?.branchB.planTurnId).toBe(planTurnIdB);
    expect(finalWorkflow?.branchB.status).toBe("reviews_requested");
    const reviewPrompts = harness.dispatched
      .filter(
        (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
          command.type === "thread.turn.start",
      )
      .map((command) => command.message.text);
    expect(reviewPrompts).toHaveLength(4);
    expect(reviewPrompts.some((prompt) => prompt.includes("PINNED_PLAN_A"))).toBe(true);
    expect(reviewPrompts.some((prompt) => prompt.includes("PINNED_PLAN_B"))).toBe(true);
  });

  /** Three authors whose plans are all saved, before any review exists. */
  const meshSavedPlans = (extraIds: ReadonlyArray<"c" | "d"> = ["c"]) => {
    const savedAt = "2026-08-31T17:01:57.000Z";
    const savedBranch = (
      branch: PlanningWorkflow["branchA"],
      id: "a" | "b" | "c" | "d",
      slot: PlanningWorkflow["branchA"]["authorSlot"],
    ) => ({
      ...branch,
      branchId: id,
      authorSlot: slot,
      authorThreadId: ThreadId.makeUnsafe(`author-${id}`),
      status: "plan_saved" as const,
      planTurnId: TurnId.makeUnsafe(`plan-turn-${id}`),
      revisionTurnId: null,
      updatedAt: savedAt,
    });
    const base = makeWorkflow();
    const workflow = makeWorkflow({
      branchA: savedBranch(base.branchA, "a", base.branchA.authorSlot),
      branchB: savedBranch(base.branchB, "b", base.branchB.authorSlot),
      additionalBranches: extraIds.map((id) =>
        savedBranch(base.branchA, id, { provider: "codex", model: `gpt-5.5-${id}` }),
      ),
      merge: {
        ...base.merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    const authorThread = (id: "a" | "b" | "c" | "d") =>
      makeThread({
        id: ThreadId.makeUnsafe(`author-${id}`),
        latestTurn: {
          turnId: TurnId.makeUnsafe(`plan-turn-${id}`),
          state: "completed",
          requestedAt: savedAt,
          startedAt: savedAt,
          completedAt: savedAt,
          processingQuiescedAt: savedAt,
          assistantMessageId: MessageId.makeUnsafe(`assistant-plan-${id}`),
        },
        proposedPlans: [
          {
            id: OrchestrationProposedPlanId.makeUnsafe(`plan-${id}`),
            turnId: TurnId.makeUnsafe(`plan-turn-${id}`),
            planMarkdown: `PLAN_${id.toUpperCase()}`,
            implementedAt: null,
            implementationThreadId: null,
            createdAt: savedAt,
            updatedAt: savedAt,
          },
        ],
      });
    return {
      workflow,
      threads: [authorThread("a"), authorThread("b"), ...extraIds.map(authorThread)],
    };
  };

  it("reviews a newer replacement plan even when it is longer than an even merge share", async () => {
    const fixture = meshSavedPlans();
    const repliedAt = "2026-08-31T17:03:00.000Z";
    const threads = fixture.threads.map((thread) =>
      thread.id === "author-c"
        ? {
            ...thread,
            latestTurn: {
              turnId: TurnId.makeUnsafe("replacement-turn-c"),
              state: "completed" as const,
              requestedAt: repliedAt,
              startedAt: repliedAt,
              completedAt: repliedAt,
              processingQuiescedAt: repliedAt,
              assistantMessageId: MessageId.makeUnsafe("assistant-replacement-c"),
            },
            proposedPlans: [
              ...thread.proposedPlans,
              {
                id: OrchestrationProposedPlanId.makeUnsafe("replacement-plan-c"),
                turnId: TurnId.makeUnsafe("replacement-turn-c"),
                planMarkdown: `OVERSIZED_${"x".repeat(60_000)}`,
                implementedAt: null,
                implementationThreadId: null,
                createdAt: repliedAt,
                updatedAt: repliedAt,
              },
            ],
          }
        : thread,
    );
    harness = await createHarness(makeReadModel({ ...fixture, threads }));

    await harness.start();
    // Length is measured only before the merge: the long replacement is Author C's plan.
    await waitFor(
      () =>
        harness!.dispatched.filter((command) => command.type === "thread.turn.start").length === 4,
    );

    const current = harness.getSnapshot().planningWorkflows[0]!;
    expect(current.additionalBranches![0]!.planTurnId).toBe("replacement-turn-c");
    const turnStarts = () =>
      harness!.dispatched.filter(
        (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
          command.type === "thread.turn.start",
      );

    // Reviews of C wait behind the cap: finish the first four so they start.
    const finishedAt = "2099-01-01T00:00:00.000Z";
    for (const [index, command] of turnStarts().entries()) {
      const turnId = TurnId.makeUnsafe(`finished-review-${index}`);
      const messageId = MessageId.makeUnsafe(`finished-review-message-${index}`);
      harness.setSnapshot({
        ...harness.getSnapshot(),
        threads: harness.getSnapshot().threads.map((thread) =>
          thread.id === command.threadId
            ? {
                ...thread,
                latestTurn: {
                  turnId,
                  state: "completed",
                  requestedAt: finishedAt,
                  startedAt: finishedAt,
                  completedAt: finishedAt,
                  processingQuiescedAt: finishedAt,
                  assistantMessageId: messageId,
                },
                messages: [
                  {
                    id: messageId,
                    role: "assistant",
                    text: "Review findings",
                    turnId,
                    streaming: false,
                    createdAt: finishedAt,
                    updatedAt: finishedAt,
                  },
                ],
              }
            : thread,
        ),
      });
      await harness.emit(
        makeEvent(
          "thread.turn-processing-quiesced",
          { threadId: command.threadId, turnId, processingQuiescedAt: finishedAt },
          finishedAt,
        ),
      );
    }
    const reviewsOfC = new Set(
      harness
        .getSnapshot()
        .planningWorkflows[0]!.additionalBranches![0]!.reviews.map((review) => review.threadId),
    );
    await waitFor(
      () => turnStarts().filter((command) => reviewsOfC.has(command.threadId)).length > 0,
    );
    const promptsForC = turnStarts()
      .filter((command) => reviewsOfC.has(command.threadId))
      .map((command) => command.message.text);
    for (const prompt of promptsForC) {
      expect(prompt).toContain("OVERSIZED_");
    }
  });

  it.each([
    { name: "saves a long plan that fits its reviews", length: 60_000, saved: true },
    {
      name: "asks again for a plan too long for any review",
      length: WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT,
      saved: false,
    },
  ])("$name, synthesized from a wrapped reply", async ({ length, saved }) => {
    const fixture = meshSavedPlans();
    const repliedAt = "2026-08-31T17:03:00.000Z";
    const turnId = TurnId.makeUnsafe("authoring-turn-c");
    const reply = `<proposed_plan>\nOVERSIZED_${"x".repeat(length)}\n</proposed_plan>`;
    const workflow: PlanningWorkflow = {
      ...fixture.workflow,
      additionalBranches: [
        {
          ...fixture.workflow.additionalBranches![0]!,
          status: "authoring",
          planTurnId: null,
          updatedAt: "2026-08-31T17:02:00.000Z",
        },
      ],
    };
    const threads = fixture.threads.map((thread) =>
      thread.id === "author-c"
        ? {
            ...thread,
            latestTurn: {
              turnId,
              state: "completed" as const,
              requestedAt: repliedAt,
              startedAt: repliedAt,
              completedAt: repliedAt,
              processingQuiescedAt: repliedAt,
              assistantMessageId: MessageId.makeUnsafe("assistant-authoring-c"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-c"),
              status: "ready" as const,
              providerName: "codex",
              runtimeMode: "full-access" as const,
              activeTurnId: null,
              lastError: null,
              updatedAt: repliedAt,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-authoring-c"),
                role: "assistant" as const,
                text: reply,
                turnId,
                streaming: false,
                createdAt: repliedAt,
                updatedAt: repliedAt,
              },
            ],
            proposedPlans: [],
          }
        : thread,
    );
    harness = await createHarness(makeReadModel({ workflow, threads }));

    await harness.start();
    await harness.emit(
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.makeUnsafe("author-c"),
        turnId,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("checkpoint-author-c"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.makeUnsafe("assistant-authoring-c"),
        completedAt: repliedAt,
      }),
    );

    const authorTurns = () =>
      harness!.dispatched.filter(
        (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
          command.type === "thread.turn.start" && command.threadId === "author-c",
      );
    if (!saved) {
      // No review could hold it, so it would block the run before the merge: repair it.
      await waitFor(() => authorTurns().length === 1);
      expect(authorTurns()[0]!.message.text).toContain("too long to review");
      const branchC = harness.getSnapshot().planningWorkflows[0]!.additionalBranches![0]!;
      expect(branchC).toMatchObject({ status: "authoring", planTurnId: null });
      expect(branchC.authorFormatRepairAttempts).toBe(1);
      return;
    }
    // Length is otherwise measured only before the merge: the reply is Author C's plan.
    await waitFor(
      () =>
        harness!.getSnapshot().planningWorkflows[0]!.additionalBranches![0]!.planTurnId === turnId,
    );
    const branchC = harness.getSnapshot().planningWorkflows[0]!.additionalBranches![0]!;
    expect(branchC.authorFormatRepairAttempts ?? 0).toBe(0);
    expect(
      harness
        .getSnapshot()
        .threads.find((thread) => thread.id === "author-c")!
        .proposedPlans.some((plan) => plan.turnId === turnId),
    ).toBe(true);
    // No repair turn was sent to the author.
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.turn.start" && command.threadId === "author-c",
      ),
    ).toBe(false);
  });

  it("asks a two-author revision for the soft length target", () => {
    const workflow = makeWorkflow();
    const prepared = prepareRevisionTurn({
      workflow,
      branch: workflow.branchA,
      originalPlanMarkdown: "PLAN_A",
      reviews: [
        {
          reviewerLabel: "Reviewer B",
          reviewMarkdown: "Findings",
          source: { workflowId: workflow.id, stage: "review-b" },
        },
      ],
      createdAt: "2026-08-31T17:05:00.000Z",
    });
    if (!("command" in prepared)) throw new Error(prepared.rejection);
    expect(prepared.command.message.text).toContain(
      `Aim to keep the complete plan under ${workflowPlanSoftTarget(workflow)} characters`,
    );
  });

  it("excerpts long reviews to fit a four-author revision, and keeps short ones whole", () => {
    const { workflow } = meshSavedPlans(["c", "d"]);
    const review = (label: string, text: string) => ({
      reviewerLabel: label,
      reviewMarkdown: text,
      source: { workflowId: workflow.id, stage: `review-${label}` },
    });
    const prepare = (reviews: ReadonlyArray<ReturnType<typeof review>>) =>
      prepareRevisionTurn({
        workflow,
        branch: workflow.branchA,
        originalPlanMarkdown: "PLAN_A",
        reviews,
        createdAt: "2026-08-31T17:05:00.000Z",
      });

    // Three cross-reviews and the self-review, each 40k characters: 160k in full.
    const long = ["B", "C", "D", "Self"].map((label) =>
      review(`Reviewer ${label}`, `${label}:${"x".repeat(40_000)}`),
    );
    const excerpted = prepare(long);
    if (!("command" in excerpted)) throw new Error(excerpted.rejection);
    const text = excerpted.command.message.text;
    expect(text.length).toBeLessThanOrEqual(WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT);
    for (const label of ["B", "C", "D", "Self"]) {
      expect(text).toContain(`${label}:xxx`);
      expect(text).toMatch(
        new RegExp(
          `\\[Excerpt: the first \\d+ of ${40_000 + label.length + 1} characters of the Reviewer ${label} review\\.`,
        ),
      );
    }

    // Reviews that fit are sent unchanged.
    const short = prepare(long.map((entry) => ({ ...entry, reviewMarkdown: "short review" })));
    if (!("command" in short)) throw new Error(short.rejection);
    expect(short.command.message.text).not.toContain("[Excerpt:");
  });

  it("queues sixteen reviews for four authors with self-review and runs at most four", async () => {
    const fixture = meshSavedPlans(["c", "d"]);
    harness = await createHarness(
      makeReadModel({ ...fixture, workflow: { ...fixture.workflow, selfReviewEnabled: true } }),
    );

    await harness.start();
    await waitFor(() => {
      const current = harness!.getSnapshot().planningWorkflows[0];
      return (
        current !== undefined &&
        [current.branchA, current.branchB, ...(current.additionalBranches ?? [])].every(
          (branch) => branch.status === "reviews_requested",
        )
      );
    });

    const current = harness.getSnapshot().planningWorkflows[0]!;
    const reviews = [
      current.branchA,
      current.branchB,
      ...(current.additionalBranches ?? []),
    ].flatMap((branch) => branch.reviews);
    expect(reviews).toHaveLength(16);
    expect(reviews.filter((review) => review.slot === "self")).toHaveLength(4);
    expect(reviews.filter((review) => review.status === "running")).toHaveLength(4);
    expect(reviews.filter((review) => review.status === "pending")).toHaveLength(12);
    expect(
      harness.dispatched.filter((command) => command.type === "thread.turn.start"),
    ).toHaveLength(4);
  });

  it("queues the full review mesh for three authors and runs at most four reviews", async () => {
    harness = await createHarness(makeReadModel(meshSavedPlans()));

    await harness.start();
    await waitFor(() => {
      const current = harness!.getSnapshot().planningWorkflows[0];
      return (
        current !== undefined &&
        [current.branchA, current.branchB, ...(current.additionalBranches ?? [])].every(
          (branch) => branch.status === "reviews_requested",
        )
      );
    });

    const current = harness.getSnapshot().planningWorkflows[0]!;
    const branches = [current.branchA, current.branchB, ...(current.additionalBranches ?? [])];
    expect(
      branches.map((branch) =>
        branch.reviews.map((review) => `${review.slot}:${review.reviewerBranchId}`),
      ),
    ).toEqual([
      ["cross:b", "cross:c", "self:a"],
      ["cross:a", "cross:c", "self:b"],
      ["cross:a", "cross:b", "self:c"],
    ]);
    const reviewTurns = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    expect(reviewTurns).toHaveLength(4);
    const running = branches.flatMap((branch) =>
      branch.reviews.filter((review) => review.status === "running"),
    );
    expect(running).toHaveLength(4);
    const reviewThreadIds = branches.flatMap((branch) =>
      branch.reviews.map((review) => review.threadId).filter((id) => id !== null),
    );
    expect(new Set(reviewThreadIds).size).toBe(reviewThreadIds.length);
  });

  it("backfills failed review launches and retries them through the capped launcher", async () => {
    const fixture = meshSavedPlans();
    const authorThreadIds = new Set(fixture.threads.map((thread) => thread.id));
    let failReviewThreads = 6;
    harness = await createHarness(makeReadModel(fixture), {
      dispatchDefect: (command) =>
        command.type === "thread.create" &&
        !authorThreadIds.has(command.threadId) &&
        failReviewThreads-- > 0
          ? new Error("thread create failed")
          : null,
    });
    const reviewsOf = () => {
      const current = harness!.getSnapshot().planningWorkflows[0]!;
      return [current.branchA, current.branchB, ...(current.additionalBranches ?? [])].flatMap(
        (branch) => branch.reviews,
      );
    };
    const countBy = (status: string) =>
      reviewsOf().filter((review) => review.status === status).length;
    const turnStarts = () =>
      harness!.dispatched.filter((command) => command.type === "thread.turn.start");

    await harness.start();
    // The first six launches fail; their slots go to the next reviews in line.
    await waitFor(() => countBy("error") === 6 && countBy("running") === 3);
    expect(turnStarts()).toHaveLength(3);

    // Retry requeues all six; one slot is free, so exactly one starts, on a recreated thread
    // with its saved id.
    const firstFailed = reviewsOf().find((review) => review.status === "error")!;
    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: fixture.workflow.id }));
    await waitFor(() => countBy("running") === 4);
    expect(countBy("pending")).toBe(5);
    expect(countBy("error")).toBe(0);
    expect(turnStarts()).toHaveLength(4);
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.threadId === firstFailed.threadId,
      ),
    ).toBe(true);
  });

  it.each([false, true])(
    "resends failed review deliveries only into free review slots (after a restart: %s)",
    async (restart) => {
      // Three authors: nine reviews, all with a rejected delivery.
      const fixture = meshSavedPlans();
      const failedAt = "2026-08-31T17:05:00.000Z";
      const reviewEdges = {
        a: [
          ["cross", "b"],
          ["cross", "c"],
          ["self", "a"],
        ],
        b: [
          ["cross", "a"],
          ["cross", "c"],
          ["self", "b"],
        ],
        c: [
          ["cross", "a"],
          ["cross", "b"],
          ["self", "c"],
        ],
      } as const;
      const failedBranch = (
        branch: PlanningWorkflow["branchA"],
        id: keyof typeof reviewEdges,
      ): PlanningWorkflow["branchA"] => ({
        ...branch,
        status: "reviews_requested",
        reviews: reviewEdges[id].map(([slot, reviewerBranchId]) => ({
          slot,
          reviewerBranchId,
          threadId: ThreadId.makeUnsafe(`review-${id}-${reviewerBranchId}`),
          outputFilePath: null,
          status: "error" as const,
          error: "Provider rejected the turn.",
          retryCount: 0,
          lastRetryAt: null,
          updatedAt: failedAt,
        })),
      });
      const workflow: PlanningWorkflow = {
        ...fixture.workflow,
        branchA: failedBranch(fixture.workflow.branchA, "a"),
        branchB: failedBranch(fixture.workflow.branchB, "b"),
        additionalBranches: [failedBranch(fixture.workflow.additionalBranches![0]!, "c")],
      };
      const reviewThreadIds = [
        workflow.branchA,
        workflow.branchB,
        ...workflow.additionalBranches!,
      ].flatMap((branch) => branch.reviews.map((review) => review.threadId));
      const deliveryStates = new Map<ThreadId, ProviderTurnDelivery["state"]>(
        reviewThreadIds.map((threadId) => [threadId, "rejected"]),
      );
      const retryDelivery = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>((input) => {
        deliveryStates.set(input.threadId, "pending");
        return Effect.succeed(makeProviderTurnDelivery(input.threadId, "pending"));
      });
      const deliveryOptions = {
        recheckDelivery: (threadId: ThreadId) => {
          const state = deliveryStates.get(threadId);
          return Effect.succeed(state ? makeProviderTurnDelivery(threadId, state) : null);
        },
        getLatestDelivery: (threadId: ThreadId) => {
          const state = deliveryStates.get(threadId);
          return Effect.succeed(state ? makeProviderTurnDelivery(threadId, state) : null);
        },
        retryDelivery,
      };
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            ...fixture.threads,
            ...reviewThreadIds.map((threadId) => makeThread({ id: threadId })),
          ],
        }),
        deliveryOptions,
      );
      const reviewsOf = () => {
        const current = harness!.getSnapshot().planningWorkflows[0]!;
        return [current.branchA, current.branchB, ...(current.additionalBranches ?? [])].flatMap(
          (branch) => branch.reviews,
        );
      };

      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
      // Four resends fill the slots; those reviews stay visibly failed until their turns finish.
      expect(retryDelivery).toHaveBeenCalledTimes(4);
      expect(reviewsOf().filter((review) => review.status === "pending")).toHaveLength(5);
      expect(reviewsOf().filter((review) => review.status === "error")).toHaveLength(4);
      expect(harness.dispatched.filter((command) => command.type === "thread.turn.start")).toEqual(
        [],
      );

      // A resent review finishing frees a slot: the launcher resends the next queued delivery
      // instead of starting a new turn, even after a restart dropped the in-memory resend intent.
      if (restart) {
        const saved = harness.getSnapshot();
        await harness.dispose();
        harness = await createHarness(saved, deliveryOptions);
      }
      await harness.start();
      // Slots stay full until a resent review finishes, so startup must not resend.
      expect(retryDelivery).toHaveBeenCalledTimes(4);
      const queuedThreadIds = new Set(
        reviewsOf()
          .filter((review) => review.status === "pending")
          .map((review) => review.threadId),
      );
      expect(queuedThreadIds.size).toBe(5);
      const finishedThreadId = retryDelivery.mock.calls[0]![0].threadId;
      deliveryStates.set(finishedThreadId, "accepted");
      const finishedAt = "2099-01-01T00:00:00.000Z";
      const finishedTurnId = TurnId.makeUnsafe("resent-review-turn");
      harness.setSnapshot({
        ...harness.getSnapshot(),
        threads: harness.getSnapshot().threads.map((thread) =>
          thread.id === finishedThreadId
            ? {
                ...thread,
                latestTurn: {
                  turnId: finishedTurnId,
                  state: "completed",
                  requestedAt: finishedAt,
                  startedAt: finishedAt,
                  completedAt: finishedAt,
                  processingQuiescedAt: finishedAt,
                  assistantMessageId: MessageId.makeUnsafe("resent-review-message"),
                },
                messages: [
                  {
                    id: MessageId.makeUnsafe("resent-review-message"),
                    role: "assistant",
                    text: "Review findings",
                    turnId: finishedTurnId,
                    streaming: false,
                    createdAt: finishedAt,
                    updatedAt: finishedAt,
                  },
                ],
              }
            : thread,
        ),
      });
      await harness.emit(
        makeEvent(
          "thread.turn-processing-quiesced",
          { threadId: finishedThreadId, turnId: finishedTurnId, processingQuiescedAt: finishedAt },
          finishedAt,
        ),
      );
      await waitFor(() => retryDelivery.mock.calls.length === 5);
      expect(retryDelivery.mock.calls[4]![0].allowPossibleDuplicate).toBe(false);
      // The fifth resend is one of the queued reviews, not an in-flight one.
      expect(queuedThreadIds.has(retryDelivery.mock.calls[4]![0].threadId)).toBe(true);
      expect(reviewsOf().filter((review) => review.status === "pending")).toHaveLength(4);
      expect(harness.dispatched.filter((command) => command.type === "thread.turn.start")).toEqual(
        [],
      );
    },
  );

  it("keeps a launcher pass out of the slots a manual retry is resending into", async () => {
    // Three authors: Branch A's two cross-reviews failed with a rejected delivery, and the other
    // seven reviews wait for a slot.
    const fixture = meshSavedPlans();
    const at = "2026-08-31T17:05:00.000Z";
    const edges = {
      a: [
        ["cross", "b"],
        ["cross", "c"],
        ["self", "a"],
      ],
      b: [
        ["cross", "a"],
        ["cross", "c"],
        ["self", "b"],
      ],
      c: [
        ["cross", "a"],
        ["cross", "b"],
        ["self", "c"],
      ],
    } as const;
    const failedThreadIds = new Set([
      ThreadId.makeUnsafe("review-a-b"),
      ThreadId.makeUnsafe("review-a-c"),
    ]);
    const queuedBranch = (
      branch: PlanningWorkflow["branchA"],
      id: keyof typeof edges,
    ): PlanningWorkflow["branchA"] => ({
      ...branch,
      status: "reviews_requested",
      reviews: edges[id].map(([slot, reviewerBranchId]) => {
        const threadId = ThreadId.makeUnsafe(`review-${id}-${reviewerBranchId}`);
        const failed = failedThreadIds.has(threadId);
        return {
          slot,
          reviewerBranchId,
          threadId,
          outputFilePath: null,
          status: failed ? ("error" as const) : ("pending" as const),
          error: failed ? "Provider rejected the turn." : null,
          retryCount: 0,
          lastRetryAt: null,
          updatedAt: at,
        };
      }),
    });
    const workflow: PlanningWorkflow = {
      ...fixture.workflow,
      branchA: queuedBranch(fixture.workflow.branchA, "a"),
      branchB: queuedBranch(fixture.workflow.branchB, "b"),
      additionalBranches: [queuedBranch(fixture.workflow.additionalBranches![0]!, "c")],
    };
    const reviewThreadIds = [workflow.branchA, workflow.branchB, ...workflow.additionalBranches!]
      .flatMap((branch) => branch.reviews.map((review) => review.threadId))
      .filter((threadId) => threadId !== null);
    const deliveryStates = new Map<ThreadId, ProviderTurnDelivery["state"]>(
      [...failedThreadIds].map((threadId) => [threadId, "rejected"]),
    );
    let releaseResend!: () => void;
    const resendPaused = new Promise<void>((resolve) => {
      releaseResend = resolve;
    });
    let resends = 0;
    const retryDelivery = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>((input) =>
      Effect.promise(async () => {
        resends += 1;
        // The first resend stalls after the retry has counted the free slots.
        if (resends === 1) await resendPaused;
        deliveryStates.set(input.threadId, "pending");
        return makeProviderTurnDelivery(input.threadId, "pending");
      }),
    );
    const delivery = (threadId: ThreadId) => {
      const state = deliveryStates.get(threadId);
      return Effect.succeed(state ? makeProviderTurnDelivery(threadId, state) : null);
    };
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          ...fixture.threads,
          ...reviewThreadIds.map((threadId) => makeThread({ id: threadId })),
        ],
      }),
      { recheckDelivery: delivery, getLatestDelivery: delivery, retryDelivery },
    );
    const reviewTurnStarts = () =>
      harness!.dispatched.filter(
        (command) =>
          command.type === "thread.turn.start" &&
          reviewThreadIds.includes(command.threadId) &&
          !failedThreadIds.has(command.threadId),
      );

    const retried = Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
    await waitFor(() => retryDelivery.mock.calls.length === 1);
    // A launcher pass starts while the retry is between counting and resending.
    const started = harness.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reviewTurnStarts()).toHaveLength(0);

    releaseResend();
    await retried;
    await started;
    await waitFor(() => reviewTurnStarts().length === 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Two resends and two new turns: never more than four reviews in flight.
    expect(retryDelivery).toHaveBeenCalledTimes(2);
    expect(reviewTurnStarts()).toHaveLength(2);
  });

  describe("merge fit and condense turns", () => {
    const revisedAt = "2026-08-31T17:20:00.000Z";
    // Each plan fits on its own; together they exceed one merge prompt.
    const longPlan = (id: string) => `# Plan ${id}\n${"Step detail. ".repeat(6_000)}`;
    const revisedFixture = (
      plans: { readonly a: string; readonly b: string },
      branchPatch: Partial<PlanningWorkflow["branchA"]> = {},
    ) => {
      const revisedBranch = (branch: PlanningWorkflow["branchA"], id: "a" | "b") => ({
        ...branch,
        status: "revised" as const,
        revisionTurnId: TurnId.makeUnsafe(`revision-turn-${id}`),
        updatedAt: revisedAt,
        ...branchPatch,
      });
      const base = makeWorkflow();
      const workflow = makeWorkflow({
        branchA: revisedBranch(base.branchA, "a"),
        branchB: revisedBranch(base.branchB, "b"),
        merge: {
          ...base.merge,
          threadId: null,
          outputFilePath: null,
          turnId: null,
          approvedPlanId: null,
          status: "not_started",
        },
      });
      const revisedThread = (id: "a" | "b") =>
        makeThread({
          id: ThreadId.makeUnsafe(`author-${id}`),
          latestTurn: {
            turnId: TurnId.makeUnsafe(`revision-turn-${id}`),
            state: "completed",
            requestedAt: revisedAt,
            startedAt: revisedAt,
            completedAt: revisedAt,
            processingQuiescedAt: revisedAt,
            assistantMessageId: MessageId.makeUnsafe(`assistant-revision-${id}`),
          },
          proposedPlans: [
            {
              id: OrchestrationProposedPlanId.makeUnsafe(`revised-plan-${id}`),
              turnId: TurnId.makeUnsafe(`revision-turn-${id}`),
              planMarkdown: plans[id],
              implementedAt: null,
              implementationThreadId: null,
              createdAt: revisedAt,
              updatedAt: revisedAt,
            },
          ],
        });
      return { workflow, threads: [revisedThread("a"), revisedThread("b")] };
    };
    const turnStartsTo = (threadId: string) =>
      harness!.dispatched.filter(
        (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
          command.type === "thread.turn.start" && command.threadId === threadId,
      );
    const branchOf = (id: "a" | "b") =>
      harness!.getSnapshot().planningWorkflows[0]![id === "a" ? "branchA" : "branchB"];
    /** Finishes a condense turn in an author thread with `planMarkdown` as its captured plan. */
    const finishCondenseTurn = async (
      id: "a" | "b",
      attempt: number,
      planMarkdown: string | null,
    ) => {
      const finishedAt = `2099-01-01T00:0${attempt}:00.000Z`;
      const turnId = TurnId.makeUnsafe(`condense-turn-${id}-${attempt}`);
      const messageId = MessageId.makeUnsafe(`assistant-condense-${id}-${attempt}`);
      const threadId = ThreadId.makeUnsafe(`author-${id}`);
      harness!.setSnapshot({
        ...harness!.getSnapshot(),
        threads: harness!.getSnapshot().threads.map((thread) =>
          thread.id === threadId
            ? {
                ...thread,
                latestTurn: {
                  turnId,
                  state: "completed" as const,
                  requestedAt: finishedAt,
                  startedAt: finishedAt,
                  completedAt: finishedAt,
                  processingQuiescedAt: finishedAt,
                  assistantMessageId: messageId,
                },
                proposedPlans:
                  planMarkdown === null
                    ? thread.proposedPlans
                    : [
                        ...thread.proposedPlans,
                        {
                          id: OrchestrationProposedPlanId.makeUnsafe(
                            `condensed-plan-${id}-${attempt}`,
                          ),
                          turnId,
                          planMarkdown,
                          implementedAt: null,
                          implementationThreadId: null,
                          createdAt: finishedAt,
                          updatedAt: finishedAt,
                        },
                      ],
              }
            : thread,
        ),
      });
      await harness!.emit(
        makeEvent(
          "thread.turn-diff-completed",
          {
            threadId,
            turnId,
            checkpointTurnCount: attempt + 1,
            checkpointRef: CheckpointRef.makeUnsafe(`checkpoint-condense-${id}-${attempt}`),
            status: "ready",
            files: [],
            assistantMessageId: messageId,
            completedAt: finishedAt,
          },
          finishedAt,
        ),
      );
    };

    it("condenses only the plans over their share, then merges the condensed plans", async () => {
      // Plan A fits an even share; plan B overflows what A leaves.
      const planA = `# Plan a\nSHORT_A\n${"Alpha. ".repeat(6_000)}`;
      const planB = `# Plan b\n${"Step detail. ".repeat(7_000)}`;
      const fixture = revisedFixture({ a: planA, b: planB });
      harness = await createHarness(makeReadModel(fixture));

      await harness.start();
      await waitFor(() => turnStartsTo("author-b").length === 1);
      expect(turnStartsTo("author-a")).toHaveLength(0);
      const fit = workflowPlanMergeFit(fixture.workflow, [
        { planMarkdown: planA, turnId: "revision-turn-a" },
        { planMarkdown: planB, turnId: "revision-turn-b" },
      ]);
      const allowanceB = fit.perBranch[1]!.allowanceChars;
      // Water-fill: A keeps its whole length and B gets the rest of the room.
      expect(fit.perBranch[0]!.allowanceChars).toBe(fit.perBranch[0]!.renderedChars);
      expect(allowanceB).toBeGreaterThan(60_000);
      expect(branchOf("b")).toMatchObject({
        status: "revising",
        condenseAttempts: 1,
        condenseTargetChars: allowanceB,
      });
      expect(branchOf("a").status).toBe("revised");
      const prompt = turnStartsTo("author-b")[0]!.message.text;
      expect(prompt).toContain("Condense your revised plan below.");
      expect(prompt).toContain(
        `the merge has room for ${allowanceB.toLocaleString("en-US")} from you`,
      );
      expect(prompt).toContain(
        `under ${Math.floor(allowanceB * 0.85).toLocaleString("en-US")} characters`,
      );
      // The merge waits for the condensed plan.
      expect(harness.getSnapshot().planningWorkflows[0]!.merge.status).toBe("not_started");
      expect(harness.dispatched.some((command) => command.type === "thread.create")).toBe(false);

      await finishCondenseTurn("b", 1, "# Plan b\nSHORT_B");
      await waitFor(
        () => harness!.getSnapshot().planningWorkflows[0]!.merge.status === "in_progress",
      );
      expect(branchOf("b")).toMatchObject({
        status: "revised",
        revisionTurnId: "condense-turn-b-1",
        planTurnId: fixture.workflow.branchB.planTurnId,
        condenseTargetChars: null,
      });
      const mergeThreadId = harness.getSnapshot().planningWorkflows[0]!.merge.threadId!;
      await waitFor(() => turnStartsTo(mergeThreadId).length === 1);
      const mergePrompt = turnStartsTo(mergeThreadId)[0]!.message.text;
      expect(mergePrompt).toContain("SHORT_A");
      expect(mergePrompt).toContain("SHORT_B");
      expect(mergePrompt).not.toContain("Step detail.");
    });

    it("fails a branch after two condense attempts and condenses again on Retry", async () => {
      const fixture = revisedFixture({ a: longPlan("a"), b: longPlan("b") });
      harness = await createHarness(makeReadModel(fixture));

      await harness.start();
      await waitFor(
        () => turnStartsTo("author-a").length === 1 && turnStartsTo("author-b").length === 1,
      );
      // B condenses to its share; A comes back still too long, twice.
      await finishCondenseTurn("b", 1, `# Plan b\nSHORT_B\n${"Beta. ".repeat(8_000)}`);
      await finishCondenseTurn("a", 1, longPlan("a"));
      await waitFor(() => turnStartsTo("author-a").length === 2);
      expect(branchOf("a")).toMatchObject({ status: "revising", condenseAttempts: 2 });
      // The second attempt is a new command, aimed at the plan the first attempt produced.
      expect(turnStartsTo("author-a")[1]!.commandId).not.toBe(
        turnStartsTo("author-a")[0]!.commandId,
      );
      await finishCondenseTurn("a", 2, longPlan("a"));
      await waitFor(() => branchOf("a").status === "error");
      expect(branchOf("a")).toMatchObject({ errorStage: "revision", condenseAttempts: 2 });
      expect(branchOf("a").error).toContain("after 2 condense attempts it still exceeds its");
      expect(branchOf("a").error).toContain("Retry to condense again.");
      expect(turnStartsTo("author-a")).toHaveLength(2);
      expect(harness.getSnapshot().planningWorkflows[0]!.merge.status).toBe("not_started");

      await Effect.runPromise(
        harness.service.retryWorkflow({
          workflowId: harness.getSnapshot().planningWorkflows[0]!.id,
        }),
      );
      // Retry measures the plans again and starts a fresh first attempt.
      await waitFor(() => turnStartsTo("author-a").length === 3);
      expect(branchOf("a")).toMatchObject({
        status: "revising",
        condenseAttempts: 1,
        error: null,
      });
      expect(turnStartsTo("author-a")[2]!.message.text).toContain("Condense your revised plan");
      await finishCondenseTurn("a", 3, "# Plan a\nSHORT_A");
      await waitFor(
        () => harness!.getSnapshot().planningWorkflows[0]!.merge.status === "in_progress",
      );
    });

    // A condense intent saved after the revision turn, whose condense turn never started.
    const condensingPatch = {
      status: "revising" as const,
      condenseAttempts: 1,
      condenseTargetChars: 50_000,
      updatedAt: "2026-08-31T17:30:00.000Z",
    };

    it("resumes an in-flight condense once after a restart, with the same command", async () => {
      const fixture = revisedFixture({ a: longPlan("a"), b: longPlan("b") }, condensingPatch);
      harness = await createHarness(makeReadModel(fixture));
      await harness.start();
      await waitFor(
        () => turnStartsTo("author-a").length === 1 && turnStartsTo("author-b").length === 1,
      );
      const firstCommandId = turnStartsTo("author-a")[0]!.commandId;
      expect(turnStartsTo("author-a")[0]!.message.text).toContain(
        "the merge has room for 50,000 from you",
      );
      // The attempt was already counted when its intent was saved.
      expect(branchOf("a").condenseAttempts).toBe(1);
      await harness.dispose();

      harness = await createHarness(makeReadModel(fixture));
      await harness.start();
      await waitFor(() => turnStartsTo("author-a").length === 1);
      expect(turnStartsTo("author-a")[0]!.commandId).toBe(firstCommandId);
    });

    it("repairs a condense reply with no plan by resending the condense prompt", async () => {
      // No reviews exist: a repair that rebuilt the revision would fail with "Revision inputs
      // could not be reconstructed".
      const fixture = revisedFixture({ a: longPlan("a"), b: longPlan("b") }, condensingPatch);
      harness = await createHarness(makeReadModel(fixture));
      await harness.start();
      await waitFor(() => turnStartsTo("author-a").length === 1);

      await finishCondenseTurn("a", 1, null);
      await waitFor(() => turnStartsTo("author-a").length === 2);
      const repair = turnStartsTo("author-a")[1]!.message.text;
      expect(repair).toContain("Condense your revised plan below.");
      expect(repair).toContain("## Retry Context");
      expect(branchOf("a")).toMatchObject({
        status: "revising",
        condenseAttempts: 1,
        revisionFormatRepairAttempts: 1,
        error: null,
      });
    });

    it("does not take the plan being condensed as the condense reply", async () => {
      // The condense intent was saved at the revision turn's own completion time, as the
      // diff-completed event that started it stamps both.
      const fixture = revisedFixture(
        { a: longPlan("a"), b: longPlan("b") },
        { ...condensingPatch, updatedAt: revisedAt },
      );
      harness = await createHarness(makeReadModel(fixture));
      await harness.start();
      // Resumed, not mistaken for a turn already in flight.
      await waitFor(() => turnStartsTo("author-a").length === 1);
      // A later event for the revision turn itself must not complete the condense.
      await harness.emit(
        makeEvent(
          "thread.turn-processing-quiesced",
          {
            threadId: ThreadId.makeUnsafe("author-a"),
            turnId: TurnId.makeUnsafe("revision-turn-a"),
            processingQuiescedAt: revisedAt,
          },
          revisedAt,
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(branchOf("a")).toMatchObject({
        status: "revising",
        condenseAttempts: 1,
        condenseTargetChars: 50_000,
        revisionTurnId: "revision-turn-a",
      });
      expect(turnStartsTo("author-a")).toHaveLength(1);
    });

    it.each([
      {
        name: "attempts used up",
        attempts: 2,
        error: "The plan takes 70,000 characters in the merge; after 2 condense attempts...",
      },
      { name: "a session error with no capture", attempts: 1, error: "Provider session crashed." },
    ])(
      "condenses again on Retry after $name, past a settled accepted delivery",
      async ({ attempts, error }) => {
        const previousKey = `condense:${attempts}:2026-08-31T17:30:00.000Z`;
        const fixture = revisedFixture(
          { a: longPlan("a"), b: longPlan("b") },
          {
            status: "error",
            error,
            errorStage: "revision",
            condenseAttempts: attempts,
            condenseTargetChars: null,
            condenseCommandKey: previousKey,
            updatedAt: "2026-08-31T17:30:00.000Z",
          },
        );
        // Production rechecks find the failed condense turn's accepted delivery.
        harness = await createHarness(makeReadModel(fixture), {
          recheckDelivery: (threadId) =>
            Effect.succeed(makeProviderTurnDelivery(threadId, "accepted")),
        });
        await Effect.runPromise(harness.service.retryWorkflow({ workflowId: fixture.workflow.id }));
        await waitFor(() => turnStartsTo("author-a").length === 1);
        expect(branchOf("a")).toMatchObject({
          status: "revising",
          condenseAttempts: 1,
          error: null,
        });
        const previous = prepareCondenseTurn({
          workflow: fixture.workflow,
          branch: {
            ...fixture.workflow.branchA,
            condenseTargetChars: 50_000,
            condenseCommandKey: previousKey,
          },
          planMarkdown: longPlan("a"),
          createdAt: NOW,
        });
        if ("rejection" in previous) throw new Error(previous.rejection);
        // A new command, even with the plan being condensed unchanged.
        expect(turnStartsTo("author-a")[0]!.commandId).not.toBe(previous.command.commandId);
      },
    );

    it("resends a saved format repair after a restart, not the original condense", async () => {
      const failedAt = "2099-01-01T00:00:00.000Z";
      const repairKey = "condense:1:2026-08-31T17:30:00.000Z:repair:1";
      const fixture = revisedFixture(
        { a: longPlan("a"), b: longPlan("b") },
        {
          ...condensingPatch,
          revisionFormatRepairAttempts: 1,
          condenseCommandKey: repairKey,
          updatedAt: "2099-01-01T00:01:00.000Z",
        },
      );
      // The malformed condense reply was already rejected; the repair was saved, not sent.
      const workflow: PlanningWorkflow = {
        ...fixture.workflow,
        branchA: {
          ...fixture.workflow.branchA,
          rejectedDocumentTurnId: TurnId.makeUnsafe("malformed-condense-a"),
        },
      };
      const threads = fixture.threads.map((thread) =>
        thread.id === "author-a"
          ? {
              ...thread,
              latestTurn: {
                turnId: TurnId.makeUnsafe("malformed-condense-a"),
                state: "completed" as const,
                requestedAt: failedAt,
                startedAt: failedAt,
                completedAt: failedAt,
                processingQuiescedAt: failedAt,
                assistantMessageId: MessageId.makeUnsafe("assistant-malformed-a"),
              },
            }
          : thread,
      );
      harness = await createHarness(makeReadModel({ workflow, threads }));
      await harness.start();
      await waitFor(() => turnStartsTo("author-a").length === 1);
      const repair = prepareCondenseTurn({
        workflow,
        branch: workflow.branchA,
        planMarkdown: longPlan("a"),
        createdAt: NOW,
      });
      if ("rejection" in repair) throw new Error(repair.rejection);
      const sent = turnStartsTo("author-a")[0]!;
      expect(sent.commandId).toBe(repair.command.commandId);
      expect(sent.message.text).toContain("## Retry Context");
    });

    it("does not resend a condense turn that already started", async () => {
      const startedAt = "2099-01-01T00:00:00.000Z";
      const fixture = revisedFixture({ a: longPlan("a"), b: longPlan("b") }, condensingPatch);
      const threads = fixture.threads.map((thread) => ({
        ...thread,
        latestTurn: {
          turnId: TurnId.makeUnsafe(`condense-turn-${thread.id}`),
          state: "running" as const,
          requestedAt: startedAt,
          startedAt,
          completedAt: null,
          processingQuiescedAt: null,
          assistantMessageId: null,
        },
      }));
      harness = await createHarness(makeReadModel({ ...fixture, threads }));
      await harness.start();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(turnStartsTo("author-a")).toHaveLength(0);
      expect(turnStartsTo("author-b")).toHaveLength(0);
    });
  });

  it("waits for a newer no-plan follow-up to quiesce before starting reviews", async () => {
    const planTurnIdA = TurnId.makeUnsafe("plan-turn-a-waiting");
    const planTurnIdB = TurnId.makeUnsafe("plan-turn-b-waiting");
    const followUpTurnIdB = TurnId.makeUnsafe("follow-up-turn-b-waiting");
    const savedAt = "2026-08-31T17:01:57.000Z";
    const completedAt = "2026-08-31T17:12:18.000Z";
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "plan_saved",
        planTurnId: planTurnIdA,
        revisionTurnId: null,
        updatedAt: savedAt,
      },
      branchB: {
        ...makeWorkflow().branchB,
        status: "plan_saved",
        planTurnId: planTurnIdB,
        revisionTurnId: null,
        updatedAt: savedAt,
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: planTurnIdA,
              state: "completed",
              requestedAt: savedAt,
              startedAt: savedAt,
              completedAt: savedAt,
              processingQuiescedAt: savedAt,
              assistantMessageId: null,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a-waiting"),
                turnId: planTurnIdA,
                planMarkdown: "Plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: savedAt,
                updatedAt: savedAt,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: followUpTurnIdB,
              state: "completed",
              requestedAt: "2026-08-31T17:08:41.000Z",
              startedAt: "2026-08-31T17:08:41.000Z",
              completedAt,
              processingQuiescedAt: null,
              assistantMessageId: null,
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b-waiting"),
                turnId: planTurnIdB,
                planMarkdown: "Plan B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: savedAt,
                updatedAt: savedAt,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.status).toBe("plan_saved");

    const quiescedAt = "2026-08-31T17:12:19.000Z";
    await harness.emit(
      makeEvent(
        "thread.turn-processing-quiesced",
        {
          threadId: ThreadId.makeUnsafe("author-b"),
          turnId: followUpTurnIdB,
          processingQuiescedAt: quiescedAt,
        },
        quiescedAt,
      ),
    );
    await waitFor(
      () => harness!.getSnapshot().planningWorkflows[0]?.branchA.status === "reviews_requested",
    );
    expect(harness.getSnapshot().planningWorkflows[0]?.branchB.planTurnId).toBe(planTurnIdB);
  });

  it("does not fail a plan-saved branch when a later author follow-up errors", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "plan_saved",
        planTurnId: TurnId.makeUnsafe("saved-plan-turn-a-error"),
      },
      branchB: {
        ...makeWorkflow().branchB,
        status: "authoring",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [makeThread({ id: ThreadId.makeUnsafe("author-a") })],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: TurnId.makeUnsafe("failed-follow-up-turn-a"),
          lastError: "follow-up failed",
          updatedAt: NOW,
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.status).toBe("plan_saved");
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.error).toBeNull();
  });

  it("does not re-pin a plan-saved branch from a stale completed turn", async () => {
    await expectPlanSavedBranchRepinSkipped({
      branchUpdatedAt: "2026-03-26T12:03:00.000Z",
      finalRequestedAt: "2026-03-26T12:02:00.000Z",
    });
  });

  it("starts reviews from a ready author session without querying the projection snapshot", async () => {
    const planTurnIdA = TurnId.makeUnsafe("plan-turn-a");
    const planTurnIdB = TurnId.makeUnsafe("plan-turn-b");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "authoring",
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: planTurnIdB,
        status: "plan_saved",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: planTurnIdA,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-plan-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: planTurnIdA,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-plan-a"),
                role: "assistant",
                text: "Plan A",
                turnId: planTurnIdA,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: planTurnIdA,
                planMarkdown: "Plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: planTurnIdB,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-plan-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-plan-b"),
                role: "assistant",
                text: "Plan B",
                turnId: planTurnIdB,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-b"),
                turnId: planTurnIdB,
                planMarkdown: "Plan B",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    const projectionSnapshotCallsBefore = harness.getProjectionSnapshotCallCount();
    harness.failProjectionSnapshots();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(
      () =>
        lastWorkflowUpsert(harness!.dispatched)?.workflow.branchA.status === "reviews_requested",
      100,
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe(
      "reviews_requested",
    );
    const reviewIntentIndex = harness.dispatched.findIndex(
      (command) =>
        command.type === "project.workflow.upsert" &&
        command.workflow.branchA.status === "reviews_requested" &&
        command.workflow.branchB.status === "reviews_requested",
    );
    const firstReviewThreadIndex = harness.dispatched.findIndex(
      (command) => command.type === "thread.create" && command.title.includes("Review"),
    );
    expect(reviewIntentIndex).toBeGreaterThanOrEqual(0);
    expect(firstReviewThreadIndex).toBeGreaterThan(reviewIntentIndex);
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title.includes("Review"),
      ),
    ).toBe(true);
    expect(harness.getProjectionSnapshotCallCount()).toBe(projectionSnapshotCallsBefore);
  });

  it("does not synthesize a revised plan from stale assistant text on a reused author thread", async () => {
    const oldPlanTurnId = TurnId.makeUnsafe("plan-turn-old");
    const revisionTurnId = TurnId.makeUnsafe("revision-turn-new");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: oldPlanTurnId,
        revisionTurnId,
        status: "revising",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: oldPlanTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-plan-old"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-plan-old"),
                role: "assistant",
                text: "Original plan that must not be reused",
                turnId: oldPlanTurnId,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-old"),
                turnId: oldPlanTurnId,
                planMarkdown: "Original plan that must not be reused",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.makeUnsafe("author-a"),
        turnId: revisionTurnId,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("checkpoint-revision"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: NOW,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.proposed-plan.upsert" &&
          command.proposedPlan.turnId === revisionTurnId,
      ),
    ).toBe(false);
  });

  it("auto-retries authoring turns on retryable session errors", async () => {
    vi.useFakeTimers();
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "authoring",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("author-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "429 too many requests for api key pool",
          updatedAt: NOW,
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(1);

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.status).toBe("authoring");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.retryCount).toBe(1);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.error).toBeNull();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      1,
    );
  });

  const makeAuthoringRetryHarness = async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "authoring",
      },
    });
    return createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("author-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
  };

  const setAuthorSessionStatus = (
    target: NonNullable<typeof harness>,
    status: "starting" | "ready",
  ) => {
    const current = target.getSnapshot();
    target.setSnapshot({
      ...current,
      threads: current.threads.map((thread) =>
        thread.id === ThreadId.makeUnsafe("author-a") && thread.session
          ? { ...thread, session: { ...thread.session, status, activeTurnId: null } }
          : thread,
      ),
    });
  };

  it("does not auto-retry authoring after a Claude resume point is missing", async () => {
    vi.useFakeTimers();
    harness = await makeAuthoringRetryHarness();
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "error",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          // "timed out" alone would be retryable; the resume failure is not.
          lastError:
            "Claude Code process exited: timed out. No message found with message.uuid of: e66ba90e-0000-4000-8000-000000000000",
          updatedAt: NOW,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.status).toBe("error");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.retryCount).toBe(0);
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      0,
    );
  });

  it("waits for a restarting author session before the automatic retry", async () => {
    vi.useFakeTimers();
    harness = await makeAuthoringRetryHarness();
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "error",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "503 overloaded",
          updatedAt: NOW,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(1);
    setAuthorSessionStatus(harness, "starting");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      0,
    );

    setAuthorSessionStatus(harness, "ready");
    // One settled observation is not enough; the next one releases the retry.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      0,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const retries = turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"));
    expect(retries).toHaveLength(1);
    expect(retries[0]?.message.text).toContain("## Resuming After an Interruption");
    expect(retries[0]?.message.text).toContain("503 overloaded");
  });

  it("records an authoring error when the session never settles for the retry", async () => {
    vi.useFakeTimers();
    harness = await makeAuthoringRetryHarness();
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "error",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "503 overloaded",
          updatedAt: NOW,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(1);
    setAuthorSessionStatus(harness, "starting");
    await vi.advanceTimersByTimeAsync(130_000);

    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      0,
    );
    const branch = lastWorkflowUpsert(harness.dispatched)?.workflow.branchA;
    expect(branch?.status).toBe("error");
    expect(branch?.error).toContain("did not become ready for an automatic retry");
  });

  it("revalidates a persisted Opus 5 slot after a CLI downgrade before an automatic retry", async () => {
    vi.useFakeTimers();
    let providers: ReadonlyArray<ServerProvider> = [
      claudeProvider(["claude-opus-5", "claude-fable-5"]),
    ];
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        authorSlot: {
          provider: "claudeAgent",
          model: "claude-opus-5",
          modelOptions: { claudeAgent: { effort: "high", fastMode: true } },
        },
        status: "authoring",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("author-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
      { getProviders: () => providers },
    );
    await harness.start();

    providers = [claudeProvider(["claude-fable-5", "claude-opus-4-8"])];
    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "error",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "429 too many requests for api key pool",
          updatedAt: NOW,
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(5_001);
    const retry = turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a")).at(-1);
    expect(retry).toMatchObject({
      provider: "claudeAgent",
      model: "claude-fable-5",
    });
    expect(retry?.modelOptions).toBeUndefined();
  });

  it("marks authoring errors once automatic retries are exhausted", async () => {
    vi.useFakeTimers();
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "authoring",
        retryCount: 2,
        lastRetryAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("author-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "rate limit exceeded",
          updatedAt: NOW,
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(1);

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.error).toBe(
      "rate limit exceeded | provider: codex",
    );

    await vi.advanceTimersByTimeAsync(5_000);
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      0,
    );
  });

  it("does not auto-retry non-retryable authoring errors", async () => {
    vi.useFakeTimers();
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "authoring",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("author-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();
    await vi.advanceTimersByTimeAsync(1);

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "authentication failed",
          updatedAt: NOW,
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(1);

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.error).toBe(
      "authentication failed | provider: codex",
    );

    await vi.advanceTimersByTimeAsync(5_000);
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      0,
    );
  });

  it("skips stale auto-retries when the workflow is deleted during backoff", async () => {
    vi.useFakeTimers();
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "authoring",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("author-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("author-a"),
        session: {
          threadId: ThreadId.makeUnsafe("author-a"),
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "503 overloaded",
          updatedAt: NOW,
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(1);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.retryCount).toBe(1);

    await Effect.runPromise(harness.service.deleteWorkflow(workflow.id));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      0,
    );
  });

  it.each(["live", "restart"])(
    "exposes Retry for a rejected implementation delivery (%s)",
    async (mode) => {
      const threadId = ThreadId.makeUnsafe("implementation-thread");
      const commandId = CommandId.makeUnsafe("original-start");
      const workflow = makeWorkflow({
        implementation: makeImplementation({
          threadId,
          implementationDispatchCommandId: commandId,
          localWorkspaceRoot: "/tmp/project",
          branch: "main",
          worktreePath: null,
          status: "implementing",
        }),
      });
      const rejected: ProviderTurnDelivery = {
        ...makeProviderTurnDelivery(threadId, "rejected"),
        commandId,
        deliveryId: commandId,
        certainty: "not_sent",
        errorDetail: "Restore branch main.",
      };
      let delivery: ProviderTurnDelivery = {
        ...rejected,
        state: mode === "restart" ? "rejected" : "pending",
      };
      const retry = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(() => {
        delivery = { ...delivery, state: "pending" };
        return Effect.succeed(delivery);
      });
      harness = await createHarness(
        makeReadModel({ workflow, threads: [makeThread({ id: threadId })] }),
        {
          getRevisionDelivery: (id) => Effect.succeed(id === commandId ? delivery : null),
          recheckDelivery: (thread, id) =>
            Effect.succeed(thread === threadId && id === commandId ? delivery : null),
          retryDelivery: retry,
        },
      );
      await harness.start();
      const current = () => harness!.getSnapshot().planningWorkflows[0]?.implementation;
      if (mode === "live") {
        expect(current()?.status).toBe("implementing");
        delivery = rejected;
        await harness.emitOutcome({
          threadId,
          deliveryId: commandId,
          commandId,
          state: "rejected",
          detail: rejected.errorDetail,
        });
      }
      await waitFor(() => current()?.errorStage === "implementation-start");
      expect(current()).toMatchObject({ status: "error", error: "Restore branch main." });
      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
      expect(retry).toHaveBeenCalledExactlyOnceWith({
        threadId,
        deliveryId: commandId,
        allowPossibleDuplicate: false,
      });
      expect(current()).toMatchObject({
        status: "implementing",
        error: null,
        implementationDispatchCommandId: commandId,
      });
      expect(turnStartsForThread(harness.dispatched, threadId)).toHaveLength(0);
    },
  );

  it.each([false, true])(
    "auto-retries implementation turns on retryable session errors (terminal first=%s)",
    async (terminalFirst) => {
      vi.useFakeTimers();
      const workflow = makeWorkflow({
        implementation: {
          branch: "implementation",
          worktreePath: null,
          implementationSlot: { provider: "codex", model: "gpt-5-codex" },
          threadId: ThreadId.makeUnsafe("implementation-thread"),
          implementationTurnId: null,
          revisionTurnId: null,
          codeReviewEnabled: true,
          codeReviews: [],
          status: "implementing",
          error: null,
          retryCount: 0,
          lastRetryAt: null,
          updatedAt: NOW,
        },
      });
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            makeThread({
              id: ThreadId.makeUnsafe("implementation-thread"),
              session: {
                threadId: ThreadId.makeUnsafe("implementation-thread"),
                status: "running",
                providerName: "codex",
                runtimeMode: "full-access",
                activeTurnId: TurnId.makeUnsafe("implementation-turn"),
                lastError: null,
                updatedAt: NOW,
              },
              latestTurn: {
                turnId: TurnId.makeUnsafe("implementation-turn"),
                state: "error",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                processingQuiescedAt: NOW,
                assistantMessageId: null,
              },
              messages: [
                {
                  id: MessageId.makeUnsafe("implementation-user-message"),
                  role: "user",
                  text: "Apply the implementation plan",
                  turnId: null,
                  streaming: false,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
            }),
          ],
        }),
      );
      await harness.start();
      await vi.advanceTimersByTimeAsync(1);

      const id = ThreadId.makeUnsafe("implementation-thread");
      const failure = makeEvent("thread.session-set", {
        threadId: id,
        session: {
          threadId: id,
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "timeout while generating response",
          updatedAt: NOW,
        },
      });
      if (terminalFirst) {
        harness.setSnapshot(applyWorkflowEventToSnapshot(harness.getSnapshot(), failure));
        await harness.backgroundChanged(id);
        await vi.advanceTimersByTimeAsync(1);
      }
      await harness.emit(failure);
      if (!terminalFirst) {
        await vi.advanceTimersByTimeAsync(1);
        await harness.backgroundChanged(id);
      }

      await vi.advanceTimersByTimeAsync(1);
      expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe(
        "implementing",
      );
      expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.retryCount).toBe(1);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(
        turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("implementation-thread")),
      ).toHaveLength(1);

      expect(
        turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("implementation-thread"))[0]
          ?.message.text,
      ).toBe("Apply the implementation plan");
      expect(
        turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("implementation-thread"))[0]
          ?.expectedLocalCheckout,
      ).toEqual({ cwd: "/tmp/project", branch: "implementation" });
    },
  );

  it("auto-retries code review turns on retryable session errors", async () => {
    vi.useFakeTimers();
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        worktreePath: "/tmp/android-implementation",
        implementationTurnId: "implementation-turn",
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [
          {
            reviewerLabel: "Author A (codex:gpt-5-codex)",
            reviewerSlot: { provider: "codex", model: "gpt-5-codex" },
            threadId: ThreadId.makeUnsafe("code-review-a"),
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "code_reviews_requested",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("code-review-a"),
            session: {
              threadId: ThreadId.makeUnsafe("code-review-a"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("code-review-turn-a"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();
    await vi.advanceTimersByTimeAsync(1);

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("code-review-a"),
        session: {
          threadId: ThreadId.makeUnsafe("code-review-a"),
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "429 from provider",
          updatedAt: NOW,
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(1);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.status).toBe(
      "code_reviews_requested",
    );
    expect(
      lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.codeReviews[0]?.retryCount,
    ).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    const retry = turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("code-review-a"));
    expect(retry).toHaveLength(1);
    expect(retry[0]!.message.text).toContain(
      "## Implementation Worktree\n\n/tmp/android-implementation",
    );
  });

  it("auto-retries a planning review only after an accepted turn definitively fails", async () => {
    vi.useFakeTimers();
    const reviewThreadId = ThreadId.makeUnsafe("review-a-cross");
    const planTurnId = TurnId.makeUnsafe("plan-a");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId,
        status: "reviews_requested",
        reviews: [
          {
            slot: "cross",
            threadId: reviewThreadId,
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
      branchB: {
        ...makeWorkflow().branchB,
        status: "reviews_requested",
      },
      merge: { ...makeWorkflow().merge, threadId: null, status: "not_started" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: planTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("plan-a-message"),
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: planTurnId,
                planMarkdown: "# Plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: reviewThreadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("review-turn-a"),
              state: "error",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: null,
            },
            session: {
              threadId: reviewThreadId,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: reviewThreadId,
        session: {
          threadId: reviewThreadId,
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "WebSocket connection reset",
          updatedAt: NOW,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(1);

    const retriedReview = lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.reviews[0];
    expect(retriedReview?.status).toBe("running");
    expect(retriedReview?.retryCount).toBe(1);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.status).toBe(
      "reviews_requested",
    );

    await vi.advanceTimersByTimeAsync(5_000);
    expect(turnStartsForThread(harness.dispatched, reviewThreadId)).toHaveLength(1);
  });

  it("restores a planning review error when automatic retry dispatch fails", async () => {
    vi.useFakeTimers();
    const reviewThreadId = ThreadId.makeUnsafe("review-auto-retry-dispatch-failure");
    const planTurnId = TurnId.makeUnsafe("plan-auto-retry-dispatch-failure");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId,
        status: "reviews_requested",
        reviews: [
          {
            slot: "cross",
            threadId: reviewThreadId,
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: planTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("plan-auto-retry-message"),
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-auto-retry"),
                turnId: planTurnId,
                planMarkdown: "# Plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: reviewThreadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("failed-review-turn"),
              state: "error",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: null,
            },
            session: {
              threadId: reviewThreadId,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
      {
        dispatchDefect: (command) =>
          command.type === "thread.turn.start" && command.threadId === reviewThreadId
            ? new Error("provider dispatch unavailable")
            : null,
      },
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: reviewThreadId,
        session: {
          threadId: reviewThreadId,
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "WebSocket connection reset",
          updatedAt: NOW,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(5_001);

    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.reviews[0]).toMatchObject({
      status: "error",
      retryCount: 1,
    });
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.reviews[0]?.error).toContain(
      "Automatic retry failed",
    );
  });

  it("does not auto-retry an ambiguous planning review thread/start delivery", async () => {
    vi.useFakeTimers();
    const reviewThreadId = ThreadId.makeUnsafe("review-a-cross");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "reviews_requested",
        reviews: [
          {
            slot: "cross",
            threadId: reviewThreadId,
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
      branchB: { ...makeWorkflow().branchB, status: "reviews_requested" },
      merge: { ...makeWorkflow().merge, threadId: null, status: "not_started" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: reviewThreadId,
            latestTurn: null,
            session: {
              threadId: reviewThreadId,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: reviewThreadId,
        session: {
          threadId: reviewThreadId,
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "Timed out waiting for thread/start.",
          updatedAt: NOW,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(5_001);

    const failedReview = lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.reviews[0];
    expect(failedReview?.status).toBe("error");
    expect(failedReview?.error).toContain("Timed out waiting for thread/start.");
    expect(failedReview?.retryCount).toBe(0);
    expect(turnStartsForThread(harness.dispatched, reviewThreadId)).toHaveLength(0);
  });

  it("recovers a planning review when a newer successful completion arrives after error", async () => {
    const reviewThreadId = ThreadId.makeUnsafe("review-a-cross");
    const reviewTurnId = TurnId.makeUnsafe("review-turn-a");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "reviews_requested",
        reviews: [
          {
            slot: "cross",
            threadId: reviewThreadId,
            outputFilePath: null,
            status: "error",
            error: "connection reset",
            retryCount: 1,
            lastRetryAt: NOW,
            updatedAt: NOW,
          },
        ],
      },
      branchB: { ...makeWorkflow().branchB, status: "reviews_requested" },
      merge: { ...makeWorkflow().merge, threadId: null, status: "not_started" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: reviewThreadId,
            latestTurn: {
              turnId: reviewTurnId,
              state: "error",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: null,
            },
            session: {
              threadId: reviewThreadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: reviewTurnId,
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();
    harness.setSnapshot({
      ...harness.getSnapshot(),
      threads: harness.getSnapshot().threads.map((thread) =>
        thread.id === reviewThreadId
          ? {
              ...thread,
              latestTurn: {
                turnId: reviewTurnId,
                state: "completed" as const,
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: MessageId.makeUnsafe("review-answer"),
              },
              messages: [
                {
                  id: MessageId.makeUnsafe("review-answer"),
                  role: "assistant" as const,
                  text: "Looks good",
                  turnId: reviewTurnId,
                  streaming: false,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
              session: {
                ...thread.session!,
                status: "ready" as const,
                activeTurnId: null,
              },
            }
          : thread,
      ),
    });

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: reviewThreadId,
        session: harness.getSnapshot().threads.find((thread) => thread.id === reviewThreadId)!
          .session!,
      }),
    );
    await waitFor(
      () =>
        lastWorkflowUpsert(harness!.dispatched)?.workflow.branchA.reviews[0]?.status ===
        "completed",
      100,
    );

    const recovered = lastWorkflowUpsert(harness.dispatched)?.workflow.branchA;
    expect(recovered?.reviews[0]?.status).toBe("completed");
    expect(recovered?.reviews[0]?.error).toBeNull();
    expect(recovered?.status).toBe("reviews_saved");
  });

  it("does not complete a requeued running review from an earlier attempt's turn", async () => {
    const reviewThreadId = ThreadId.makeUnsafe("review-a-cross");
    const staleTurnId = TurnId.makeUnsafe("review-turn-earlier");
    const earlier = "2026-03-26T11:00:00.000Z";
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "reviews_requested",
        reviews: [
          {
            slot: "cross",
            threadId: reviewThreadId,
            outputFilePath: null,
            // Requeued and admitted at NOW; its new turn has not been projected yet.
            status: "running",
            error: null,
            retryCount: 1,
            lastRetryAt: NOW,
            updatedAt: NOW,
          },
        ],
      },
      branchB: { ...makeWorkflow().branchB, status: "reviews_requested" },
      merge: { ...makeWorkflow().merge, threadId: null, status: "not_started" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: reviewThreadId,
            latestTurn: {
              turnId: staleTurnId,
              state: "completed",
              requestedAt: earlier,
              startedAt: earlier,
              completedAt: earlier,
              processingQuiescedAt: earlier,
              assistantMessageId: MessageId.makeUnsafe("earlier-answer"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("earlier-answer"),
                role: "assistant",
                text: "Earlier attempt's review",
                turnId: staleTurnId,
                streaming: false,
                createdAt: earlier,
                updatedAt: earlier,
              },
            ],
            session: {
              threadId: reviewThreadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();
    await harness.emit(
      makeEvent("thread.turn-processing-quiesced", {
        threadId: reviewThreadId,
        turnId: staleTurnId,
        processingQuiescedAt: earlier,
      }),
    );

    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "project.workflow.upsert" &&
          command.workflow.branchA.reviews[0]?.status === "completed",
      ),
    ).toBe(false);
    expect(harness.getSnapshot().planningWorkflows[0]!.branchA.reviews[0]?.status).not.toBe(
      "completed",
    );
  });

  it("requires confirmation for ambiguous manual retry and reuses its durable delivery", async () => {
    const reviewThreadId = ThreadId.makeUnsafe("review-a-cross");
    const planTurnId = TurnId.makeUnsafe("plan-a");
    const ambiguous = makeProviderTurnDelivery(reviewThreadId, "ambiguous");
    const retryDelivery = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(() =>
      Effect.succeed({ ...ambiguous, state: "pending" }),
    );
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId,
        status: "reviews_requested",
        reviews: [
          {
            slot: "cross",
            threadId: reviewThreadId,
            outputFilePath: null,
            status: "error",
            error: "Timed out waiting for thread/start.",
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: planTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("plan-a-message"),
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("plan-a"),
                turnId: planTurnId,
                planMarkdown: "# Plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
      {
        recheckDelivery: () => Effect.succeed(ambiguous),
        retryDelivery,
      },
    );

    const firstResult = await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id }),
    );
    expect(firstResult).toEqual({
      status: "confirmation_required",
      threadIds: [reviewThreadId],
    });
    expect(retryDelivery).not.toHaveBeenCalled();

    const confirmedResult = await Effect.runPromise(
      harness.service.retryWorkflow({
        workflowId: workflow.id,
        allowPossibleDuplicate: true,
      }),
    );
    expect(confirmedResult).toEqual({ status: "started" });
    expect(retryDelivery).toHaveBeenCalledWith({
      threadId: reviewThreadId,
      allowPossibleDuplicate: true,
    });
    expect(turnStartsForThread(harness.dispatched, reviewThreadId)).toHaveLength(0);
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.reviews[0]?.status).toBe("error");
  });

  it.each(["pending", "sending"] as const)(
    "keeps a review visibly retryable while its durable delivery is %s",
    async (deliveryState) => {
      const reviewThreadId = ThreadId.makeUnsafe(`review-${deliveryState}`);
      const workflow = makeWorkflow({
        branchA: {
          ...makeWorkflow().branchA,
          planTurnId: "plan-a",
          status: "reviews_requested",
          reviews: [
            {
              slot: "cross",
              threadId: reviewThreadId,
              outputFilePath: null,
              status: "error",
              error: "delivery failed",
              retryCount: 0,
              lastRetryAt: null,
              updatedAt: NOW,
            },
          ],
        },
      });
      harness = await createHarness(makeReadModel({ workflow }), {
        recheckDelivery: () =>
          Effect.succeed(makeProviderTurnDelivery(reviewThreadId, deliveryState)),
      });

      expect(
        await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id })),
      ).toEqual({ status: "started" });
      expect(harness.getSnapshot().planningWorkflows[0]?.branchA.reviews[0]).toMatchObject({
        status: "error",
        error: "delivery failed",
      });
      expect(turnStartsForThread(harness.dispatched, reviewThreadId)).toHaveLength(0);
    },
  );

  it("reconciles a completed accepted delivery before advancing its review", async () => {
    const reviewThreadId = ThreadId.makeUnsafe("review-accepted-complete");
    const reviewTurnId = TurnId.makeUnsafe("review-accepted-turn");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "reviews_requested",
        reviews: [
          {
            slot: "cross",
            threadId: reviewThreadId,
            outputFilePath: null,
            status: "error",
            error: "delivery outcome was unknown",
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: reviewThreadId,
            latestTurn: {
              turnId: reviewTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("accepted-review-message"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("accepted-review-message"),
                role: "assistant",
                text: "Accepted review completed",
                turnId: reviewTurnId,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
      {
        recheckDelivery: () => Effect.succeed(makeProviderTurnDelivery(reviewThreadId, "accepted")),
      },
    );

    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));

    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.reviews[0]).toMatchObject({
      status: "completed",
      error: null,
    });
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.status).toBe("reviews_saved");
    expect(turnStartsForThread(harness.dispatched, reviewThreadId)).toHaveLength(0);
  });

  it.each(["author", "plan review", "implementation review"] as const)(
    "keeps Stop retryable after restoring an accepted Feature %s",
    async (stage) => {
      const base = makeWorkflow();
      const target =
        stage === "author" ? base.branchA.authorThreadId : ThreadId.makeUnsafe("review-a");
      const { thread, payload } = stoppedWorkflowTurn(target, NOW);
      const delivery = {
        ...makeProviderTurnDelivery(target, "accepted"),
        providerTurnId: thread.latestTurn.turnId,
      };
      const failed = {
        threadId: target,
        status: "error" as const,
        error: "Unknown delivery",
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      };
      const workflow =
        stage === "implementation review"
          ? makeWorkflow({
              implementation: makeImplementation({
                status: "error",
                implementationTurnId: "implementation-turn",
                error: failed.error,
                codeReviews: [
                  { ...failed, reviewerLabel: "Author A", reviewerSlot: base.branchA.authorSlot },
                ],
              }),
            })
          : makeWorkflow({
              branchA:
                stage === "plan review"
                  ? {
                      ...base.branchA,
                      planTurnId: "plan-a",
                      status: "reviews_requested",
                      reviews: [{ ...failed, slot: "cross", outputFilePath: null }],
                    }
                  : {
                      ...base.branchA,
                      status: "error",
                      error: failed.error,
                      errorStage: "authoring",
                    },
            });
      const attempt = (run: PlanningWorkflow) =>
        stage === "author"
          ? run.branchA
          : stage === "plan review"
            ? run.branchA.reviews[0]!
            : run.implementation!.codeReviews[0]!;
      harness = await createHarness(makeReadModel({}), {
        recheckDelivery: () => Effect.succeed(delivery),
        getLatestDelivery: () => Effect.succeed(delivery),
      });
      await harness.start();
      harness.setSnapshot(
        makeReadModel({
          workflow,
          threads: [
            makeThread({
              id: target,
              session: {
                ...thread.session,
                status: "running",
                activeTurnId: delivery.providerTurnId,
              },
              latestTurn: { ...thread.latestTurn, state: "running", completedAt: null },
            }),
          ],
        }),
      );
      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));
      const restored = harness.getSnapshot().planningWorkflows[0]!;
      expect(attempt(restored)).toMatchObject({
        status: stage === "author" ? "authoring" : "running",
        updatedAt: NOW,
      });
      expect(turnStartsForThread(harness.dispatched, target)).toHaveLength(0);
      harness.setSnapshot(makeReadModel({ workflow: restored, threads: [makeThread(thread)] }));
      await harness.emit(makeEvent("thread.session-set", payload));
      await waitFor(() => attempt(harness!.getSnapshot().planningWorkflows[0]!).status === "error");
      expect(attempt(harness.getSnapshot().planningWorkflows[0]!).error).toContain("interrupted");
    },
  );

  it.each([
    { session: "stopped", replacement: false, starts: 1 },
    { session: "stopped", replacement: true, starts: 0 },
    { session: "running", replacement: false, starts: 0 },
  ] as const)(
    "retries an accepted authoring error with a $session session and replacement=$replacement",
    async ({ session, replacement, starts }) => {
      const base = makeWorkflow();
      const author = base.branchA.authorThreadId;
      const { thread } = stoppedWorkflowTurn(author, NOW);
      const delivery = {
        ...makeProviderTurnDelivery(author, "accepted"),
        providerTurnId: replacement ? TurnId.makeUnsafe("replacement") : thread.latestTurn.turnId,
        errorCode: null,
        errorDetail: null,
        certainty: null,
      };
      const workflow = makeWorkflow({
        templateId: "builtin.planning.dual",
        templateVersion: 2,
        selfReviewEnabled: false,
        branchA: {
          ...base.branchA,
          status: "error",
          errorStage: "authoring",
          error: "Provider output is incomplete.",
        },
        branchB: { ...base.branchB, status: "plan_saved", planTurnId: "saved-b" },
        merge: {
          ...base.merge,
          status: "not_started",
          threadId: null,
          turnId: null,
          approvedPlanId: null,
        },
      });
      const failedAuthor = makeThread({
        ...thread,
        interactionMode: "plan",
        latestTurn: { ...thread.latestTurn, state: "error" },
        session: {
          ...thread.session,
          status: session,
          activeTurnId: session === "running" ? thread.latestTurn.turnId : null,
        },
      });
      harness = await createHarness(makeReadModel({ workflow, threads: [failedAuthor] }), {
        recheckDelivery: () => Effect.succeed(delivery),
      });

      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));

      const dispatched = turnStartsForThread(harness.dispatched, author);
      expect(dispatched).toHaveLength(starts);
      if (starts) {
        expect(dispatched[0]).toMatchObject({
          interactionMode: "plan",
          workflowExecutionProfile: "attended-readonly",
        });
      }
      const retried = harness.getSnapshot().planningWorkflows[0]!;
      expect(retried.branchA).toMatchObject({ status: "authoring", planTurnId: null });
      expect(retried.branchB).toEqual(workflow.branchB);
      expect(
        turnStartsForThread(harness.dispatched, workflow.branchB!.authorThreadId),
      ).toHaveLength(0);
    },
  );

  it("recovers completed accepted authoring instead of creating a duplicate turn", async () => {
    const authorThreadId = ThreadId.makeUnsafe("author-a");
    const acceptedTurnId = TurnId.makeUnsafe("accepted-author-turn");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "error",
        error: "delivery outcome was unknown",
        errorStage: "authoring",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: authorThreadId,
            latestTurn: {
              turnId: acceptedTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("accepted-author-message"),
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe("accepted-author-plan"),
                turnId: acceptedTurnId,
                planMarkdown: "# Accepted author plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
      {
        recheckDelivery: () => Effect.succeed(makeProviderTurnDelivery(authorThreadId, "accepted")),
      },
    );

    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));

    expect(harness.getSnapshot().planningWorkflows[0]?.branchA).toMatchObject({
      status: "plan_saved",
      planTurnId: acceptedTurnId,
      error: null,
      errorStage: null,
    });
    expect(turnStartsForThread(harness.dispatched, authorThreadId)).toHaveLength(0);
  });

  it("persists accepted completion evidence even when another retry fails preflight", async () => {
    const acceptedReviewId = ThreadId.makeUnsafe("accepted-review-before-preflight-error");
    const missingPlanReviewId = ThreadId.makeUnsafe("missing-plan-review");
    const acceptedTurnId = TurnId.makeUnsafe("accepted-review-before-preflight-turn");
    const review = (threadId: ThreadId) => ({
      slot: "cross" as const,
      threadId,
      outputFilePath: null,
      status: "error" as const,
      error: "review failed",
      retryCount: 0,
      lastRetryAt: null,
      updatedAt: NOW,
    });
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "reviews_requested",
        reviews: [review(acceptedReviewId)],
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: "plan-b",
        status: "reviews_requested",
        reviews: [review(missingPlanReviewId)],
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: acceptedReviewId,
            latestTurn: {
              turnId: acceptedTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("accepted-before-preflight-message"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("accepted-before-preflight-message"),
                role: "assistant",
                text: "Accepted feedback",
                turnId: acceptedTurnId,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
      {
        recheckDelivery: (threadId) =>
          Effect.succeed(
            threadId === acceptedReviewId
              ? makeProviderTurnDelivery(acceptedReviewId, "accepted")
              : null,
          ),
      },
    );

    const error = await Effect.runPromise(
      Effect.flip(harness.service.retryWorkflow({ workflowId: workflow.id })),
    );

    expect(error.message).toContain("Saved plan not found for Branch B");
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.reviews[0]?.status).toBe(
      "completed",
    );
    expect(harness.getSnapshot().planningWorkflows[0]?.branchB.reviews[0]?.status).toBe("error");
  });

  it("surfaces a delivery-recheck failure without mutating the failed stage", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "error",
        error: "authoring failed",
        errorStage: "authoring",
      },
    });
    harness = await createHarness(makeReadModel({ workflow }), {
      recheckDelivery: () => Effect.fail(new Error("provider offline")),
    });

    const error = await Effect.runPromise(
      Effect.flip(harness.service.retryWorkflow({ workflowId: workflow.id })),
    );

    expect(error.message).toContain("Could not verify provider delivery");
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA).toMatchObject({
      status: "error",
      error: "authoring failed",
      errorStage: "authoring",
    });
  });

  it("preflights the workflow budget before changing retry state", async () => {
    const workflow = makeWorkflow({
      totalCostUsd: 1,
      maxCostUsd: 1,
      branchA: {
        ...makeWorkflow().branchA,
        status: "error",
        error: "authoring failed",
        errorStage: "authoring",
      },
    });
    harness = await createHarness(makeReadModel({ workflow }));

    const error = await Effect.runPromise(
      Effect.flip(harness.service.retryWorkflow({ workflowId: workflow.id })),
    );

    expect(error.message).toContain("Workflow cost limit reached");
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.status).toBe("error");
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      0,
    );
  });

  it("applies the workflow budget to durable delivery retries", async () => {
    const authorThreadId = ThreadId.makeUnsafe("author-a");
    const retryDelivery = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(() =>
      Effect.succeed(makeProviderTurnDelivery(authorThreadId, "pending")),
    );
    const workflow = makeWorkflow({
      totalCostUsd: 1,
      maxCostUsd: 1,
      branchA: {
        ...makeWorkflow().branchA,
        status: "error",
        error: "authoring failed",
        errorStage: "authoring",
      },
    });
    harness = await createHarness(makeReadModel({ workflow }), {
      recheckDelivery: () => Effect.succeed(makeProviderTurnDelivery(authorThreadId, "rejected")),
      retryDelivery,
    });

    const error = await Effect.runPromise(
      Effect.flip(harness.service.retryWorkflow({ workflowId: workflow.id })),
    );

    expect(error.message).toContain("Workflow cost limit reached");
    expect(retryDelivery).not.toHaveBeenCalled();
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.status).toBe("error");
  });

  it("keeps a failed stage retryable when dispatch itself fails", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "error",
        error: "authoring failed",
        errorStage: "authoring",
      },
    });
    harness = await createHarness(makeReadModel({ workflow }), {
      dispatchDefect: (command) =>
        command.type === "thread.turn.start" && command.threadId === workflow.branchA.authorThreadId
          ? new Error("dispatch unavailable")
          : null,
    });

    const exit = await Effect.runPromiseExit(
      harness.service.retryWorkflow({ workflowId: workflow.id }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA).toMatchObject({
      status: "error",
      error: "authoring failed",
      errorStage: "authoring",
    });
  });

  describe("per-plan merge budget", () => {
    const meshDocument = () => {
      const base = makeWorkflow();
      return makeWorkflow({
        templateId: "builtin.document.dual",
        templateVersion: 2,
        documentType: "rfc",
        additionalBranches: [
          { ...base.branchA, branchId: "c", authorThreadId: ThreadId.makeUnsafe("author-c") },
        ],
      });
    };

    it("measures a draft as the merge renders it, with escaped terminators and its turn", () => {
      const workflow = meshDocument();
      const terminator = "</workflow_upstream_artifact>";
      const plain = "# Draft\n\nBody";
      const withTerminators = `${plain}\n${terminator.repeat(10)}`;
      const turnId = "turn-0123456789";
      const plainChars = workflowPlanMergeChars(workflow, "c", plain, turnId);
      // The turn is named in the draft's source line, beyond the body itself.
      expect(plainChars).toBeGreaterThanOrEqual(plain.length + turnId.length);
      // Each escaped terminator renders six characters longer than written.
      expect(workflowPlanMergeChars(workflow, "c", withTerminators, turnId)).toBe(
        plainChars + 1 + terminator.length * 10 + 6 * 10,
      );
    });

    it("counts only the plan text for feature plans", () => {
      const base = makeWorkflow();
      const workflow = makeWorkflow({
        additionalBranches: [
          { ...base.branchA, branchId: "c", authorThreadId: ThreadId.makeUnsafe("author-c") },
        ],
      });
      expect(workflowPlanMergeChars(workflow, "c", "PLAN_C", "turn-c")).toBe("PLAN_C".length);
    });

    const threeAuthors = () => {
      const base = makeWorkflow();
      return makeWorkflow({
        additionalBranches: [
          { ...base.branchA, branchId: "c", authorThreadId: ThreadId.makeUnsafe("author-c") },
        ],
      });
    };
    const plansOf = (...lengths: number[]) =>
      lengths.map((length, index) => ({
        planMarkdown: "x".repeat(length),
        turnId: `turn-${index}`,
      }));

    it("fits three plans of different lengths that an even share would have rejected", () => {
      const workflow = threeAuthors();
      // 50k is over an even third of the room, but the shorter plans leave it enough.
      expect(workflowPlanEvenShare(workflow)).toBeLessThan(50_000);
      const fit = workflowPlanMergeFit(workflow, plansOf(20_000, 30_000, 50_000));
      expect(fit.fits).toBe(true);
      expect(fit.perBranch.map((entry) => entry.allowanceChars)).toEqual([20_000, 30_000, 50_000]);
    });

    it("splits the room evenly when every plan is too long", () => {
      const workflow = threeAuthors();
      const fit = workflowPlanMergeFit(workflow, plansOf(50_000, 50_000, 50_000));
      expect(fit.fits).toBe(false);
      const room = workflowPlanMergeRoom(workflow);
      const share = Math.floor(room / 3);
      const allowances = fit.perBranch.map((entry) => entry.allowanceChars);
      // Every plan gets an even share (the last one picks up the rounding remainder), and
      // together they use the whole room.
      for (const allowance of allowances) {
        expect(allowance).toBeGreaterThanOrEqual(share);
        expect(allowance).toBeLessThanOrEqual(share + 1);
      }
      expect(allowances.reduce((sum, allowance) => sum + allowance, 0)).toBe(room);
      expect(share).toBeGreaterThan(35_000);
    });

    it("gives one plan of a two-author run more than 60,000 characters", () => {
      const workflow = makeWorkflow();
      expect(workflowPlanMergeFit(workflow, plansOf(80_000, 20_000)).fits).toBe(true);
      const fit = workflowPlanMergeFit(workflow, plansOf(90_000, 40_000));
      expect(fit.fits).toBe(false);
      expect(fit.perBranch[1]!.allowanceChars).toBe(40_000);
      expect(fit.perBranch[0]!.allowanceChars).toBe(workflowPlanMergeRoom(workflow) - 40_000);
      expect(fit.perBranch[0]!.allowanceChars).toBeGreaterThan(60_000);
    });

    it("asks authors of any run for 85% of an even share", () => {
      for (const workflow of [makeWorkflow(), threeAuthors()]) {
        expect(workflowPlanSoftTarget(workflow)).toBe(
          Math.floor(workflowPlanEvenShare(workflow) * 0.85),
        );
      }
    });
  });

  describe("condense prompt", () => {
    const condensingBranch = (workflow: PlanningWorkflow) => ({
      ...workflow.branchA,
      status: "revising" as const,
      revisionTurnId: TurnId.makeUnsafe("revision-turn-a"),
      condenseAttempts: 1,
      condenseTargetChars: 40_000,
    });
    const promptOf = (result: ReturnType<typeof prepareCondenseTurn>) => {
      if ("rejection" in result) throw new Error(result.rejection);
      return result.command.message.text;
    };

    it("carries the plan, its size in the merge, its share and an 85% target", () => {
      const workflow = makeWorkflow();
      const planMarkdown = `# Plan\n${"Step. ".repeat(10_000)}`;
      const prompt = promptOf(
        prepareCondenseTurn({
          workflow,
          branch: condensingBranch(workflow),
          planMarkdown,
          createdAt: NOW,
        }),
      );
      expect(prompt).toContain(planMarkdown);
      expect(prompt).toContain(
        `takes ${workflowPlanMergeChars(workflow, "a", planMarkdown, "revision-turn-a").toLocaleString("en-US")} characters in the merge`,
      );
      expect(prompt).toContain("the merge has room for 40,000 from you");
      expect(prompt).toContain("under 34,000 characters (about 5,666 words)");
      expect(prompt).toContain("<proposed_plan>");
    });

    it("refers to the last complete plan when the plan can't travel in the message", () => {
      const workflow = makeWorkflow();
      const planMarkdown = "x".repeat(WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT);
      const prompt = promptOf(
        prepareCondenseTurn({
          workflow,
          branch: condensingBranch(workflow),
          planMarkdown,
          createdAt: NOW,
        }),
      );
      // Not "the previous response": on a repair that is the malformed reply.
      expect(prompt).toContain("Condense the most recent complete plan you submitted");
      expect(prompt).toContain("did not contain a complete submission");
      expect(prompt).not.toContain("previous response");
      expect(prompt).not.toContain(planMarkdown);
      expect(prompt.length).toBeLessThanOrEqual(WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT);
    });

    it("refuses to refer to a plan the thread was compacted past", () => {
      const workflow = makeWorkflow();
      const result = prepareCondenseTurn({
        workflow,
        branch: condensingBranch(workflow),
        planMarkdown: "x".repeat(WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT),
        planCreatedAt: "2026-03-26T10:00:00.000Z",
        thread: { compaction: { createdAt: "2026-03-26T11:00:00.000Z" } },
        createdAt: NOW,
      });
      expect("rejection" in result && result.rejection).toContain("Condense input");
    });

    it("wraps a document draft in its envelope and keeps the document format", () => {
      const workflow = makeWorkflow({
        templateId: "builtin.document.dual",
        templateVersion: 2,
        documentType: "rfc",
      });
      const prompt = promptOf(
        prepareCondenseTurn({
          workflow,
          branch: condensingBranch(workflow),
          planMarkdown: "# RFC\n\nBody",
          createdAt: NOW,
        }),
      );
      expect(prompt).toContain("Your revised draft");
      expect(prompt).toContain("Your revised document takes");
      expect(prompt).toContain("## Output Format");
    });

    it("sends the saved command key, so a restart resends the same command", () => {
      const workflow = makeWorkflow();
      const command = (condenseCommandKey: string) => {
        const result = prepareCondenseTurn({
          workflow,
          branch: { ...condensingBranch(workflow), condenseCommandKey },
          planMarkdown: "# Plan",
          createdAt: NOW,
        });
        if ("rejection" in result) throw new Error(result.rejection);
        return result.command.commandId;
      };
      const first = command("condense:1:2026-03-26T12:00:00.000Z");
      expect(command("condense:1:2026-03-26T12:00:00.000Z")).toBe(first);
      // A fresh intent after Retry has attempt 1 again but a new save time.
      expect(command("condense:1:2026-03-26T12:30:00.000Z")).not.toBe(first);
      expect(command("condense:1:2026-03-26T12:00:00.000Z:repair:1")).not.toBe(first);
    });

    it("stamps each fresh condense intent with its own command key", () => {
      const workflow = makeWorkflow({
        branchA: { ...makeWorkflow().branchA, status: "revised", condenseAttempts: 0 },
      });
      const first = markBranchCondensing(workflow, "a", {
        allowanceChars: 40_000,
        updatedAt: "2026-03-26T12:00:00.000Z",
      }).branchA;
      expect(first).toMatchObject({ condenseAttempts: 1, condenseTargetChars: 40_000 });
      // Retry resets the count to 0; the next intent has attempt 1 again, under a new key.
      const again = markBranchCondensing(workflow, "a", {
        allowanceChars: 40_000,
        updatedAt: "2026-03-26T12:30:00.000Z",
      }).branchA;
      expect(again.condenseAttempts).toBe(1);
      expect(again.condenseCommandKey).not.toBe(first.condenseCommandKey);
    });

    it("lets the merge start reset condense attempts", () => {
      const base = makeWorkflow();
      const workflow = makeWorkflow({
        branchA: { ...base.branchA, status: "revised", condenseAttempts: 2 },
        branchB: { ...base.branchB, status: "revised", condenseAttempts: 1 },
      });
      const started = markMergeStarted(workflow, ThreadId.makeUnsafe("merge"), NOW);
      expect(started.branchA.condenseAttempts).toBe(0);
      expect(started.branchB.condenseAttempts).toBe(0);
    });
  });

  describe("planning revision context budget", () => {
    const planCreatedAt = "2026-03-26T11:59:00.000Z";
    const authoringRequestedAt = "2026-03-26T11:58:00.000Z";
    const planMarkdown = "# Original plan\n\n" + "x".repeat(34_000);
    const crossReview = "Cross review asks for validation.";
    const selfReview = "Self review asks for a migration check.";

    function revisionFixture(input: {
      statusA: PlanningWorkflow["branchA"]["status"];
      statusB: PlanningWorkflow["branchB"]["status"];
      contextTokens: number;
      reportedWindow?: number;
      /** Branch A's author conversation was compacted at this time. */
      compactedAt?: string;
      planMarkdown?: string;
    }) {
      const branchPlanMarkdown = input.planMarkdown ?? planMarkdown;
      const base = makeWorkflow();
      const reviewThreads: OrchestrationReadModel["threads"][number][] = [];
      const authors = [base.branchA, base.branchB].map((branch) => {
        const reviews = (["cross", "self"] as const).map((slot) => {
          const id = ThreadId.makeUnsafe(`review-${branch.branchId}-${slot}`);
          const messageId = MessageId.makeUnsafe(`${id}-message`);
          const turnId = TurnId.makeUnsafe(`${id}-turn`);
          reviewThreads.push(
            makeThread({
              id,
              messages: [
                {
                  id: messageId,
                  role: "assistant",
                  text: slot === "cross" ? crossReview : selfReview,
                  turnId,
                  streaming: false,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
            }),
          );
          return {
            slot,
            threadId: id,
            outputFilePath: null,
            status: "completed" as const,
            pinnedTurnId: turnId,
            pinnedAssistantMessageId: messageId,
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          };
        });
        const planTurnId = TurnId.makeUnsafe(`plan-${branch.branchId}`);
        const isBranchA = branch.branchId === "a";
        const status = isBranchA ? input.statusA : input.statusB;
        return {
          branch: {
            ...branch,
            status,
            planTurnId,
            reviews,
            error: status === "error" ? "Revision preflight failed." : null,
            errorStage: status === "error" ? ("revision" as const) : null,
          },
          thread: makeThread({
            id: branch.authorThreadId,
            model: branch.authorSlot.model,
            estimatedContextTokens: isBranchA ? input.contextTokens : 0,
            ...(isBranchA && input.compactedAt
              ? {
                  compaction: {
                    kind: "summary" as const,
                    trigger: "manual" as const,
                    summary: "Compacted author conversation",
                    estimatedTokens: input.contextTokens,
                    modelContextWindowTokens: 200_000,
                    direction: null,
                    pivotMessageId: null,
                    fromTurnCount: 1,
                    toTurnCount: 1,
                    createdAt: input.compactedAt,
                  },
                }
              : {}),
            session: {
              threadId: branch.authorThreadId,
              providerName: branch.authorSlot.provider,
              status: isBranchA ? "ready" : "stopped",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
              ...(isBranchA && input.reportedWindow
                ? { modelContextWindowTokens: input.reportedWindow }
                : {}),
            },
            proposedPlans: [
              {
                id: OrchestrationProposedPlanId.makeUnsafe(planTurnId),
                turnId: planTurnId,
                planMarkdown: branchPlanMarkdown,
                implementedAt: null,
                implementationThreadId: null,
                createdAt: planCreatedAt,
                updatedAt: planCreatedAt,
              },
            ],
          }),
        };
      });
      const workflow = makeWorkflow({
        templateId: "builtin.planning.dual",
        templateVersion: 2,
        branchA: authors[0]!.branch,
        branchB: authors[1]!.branch,
        merge: { ...base.merge, threadId: null, status: "not_started" },
      });
      return { workflow, threads: [...authors.map(({ thread }) => thread), ...reviewThreads] };
    }

    it("starts both revisions with the reported Codex context window", async () => {
      const fixture = revisionFixture({
        statusA: "reviews_saved",
        statusB: "reviews_saved",
        contextTokens: 154_508,
        reportedWindow: 475_000,
      });
      const { branchA, branchB } = fixture.workflow;
      harness = await createHarness(makeReadModel(fixture));

      await harness.start();

      expect(turnStartsForThread(harness.dispatched, branchA.authorThreadId)).toHaveLength(1);
      expect(turnStartsForThread(harness.dispatched, branchB.authorThreadId)).toHaveLength(1);
      expect(harness.getSnapshot().planningWorkflows[0]).toMatchObject({
        branchA: { status: "revising", error: null },
        branchB: { status: "revising", error: null },
      });
    });

    it.each(["reviews_saved", "revising"] as const)(
      "records a revision overflow and starts the sibling from %s",
      async (status) => {
        const fixture = revisionFixture({
          statusA: status,
          statusB: status,
          contextTokens: 154_508,
        });
        const { branchA, branchB } = fixture.workflow;
        harness = await createHarness(makeReadModel(fixture));

        await harness.start();

        expect(turnStartsForThread(harness.dispatched, branchA.authorThreadId)).toHaveLength(0);
        expect(turnStartsForThread(harness.dispatched, branchB.authorThreadId)).toHaveLength(1);
        const workflow = harness.getSnapshot().planningWorkflows[0];
        expect(workflow?.branchA).toMatchObject({ status: "error", errorStage: "revision" });
        expect(workflow?.branchA.error).toContain("only 7746 authoritative-artifact tokens");
        expect(workflow?.branchA.error).toContain("Compact the Branch A author conversation");
        expect(workflow?.branchB).toMatchObject({ status: "revising", error: null });
      },
    );

    it("dispatches the revision on the model its prompt was sized for, even if the catalog changes", async () => {
      const fixture = revisionFixture({
        statusA: "error",
        statusB: "revising",
        contextTokens: 5_000,
      });
      const { branchB } = fixture.workflow;
      let reads = 0;
      harness = await createHarness(makeReadModel(fixture), {
        // The first read lists the saved model; later reads would swap in a smaller one.
        getProviders: () => [
          claudeProvider(++reads === 1 ? [branchB.authorSlot.model] : ["claude-haiku-4-5"]),
        ],
      });

      await harness.start();

      const [revision] = turnStartsForThread(harness.dispatched, branchB.authorThreadId);
      expect(revision?.model).toBe(branchB.authorSlot.model);
    });

    it("resumes the sibling after a revision error was persisted before its dispatch", async () => {
      const fixture = revisionFixture({
        statusA: "error",
        statusB: "revising",
        contextTokens: 154_508,
      });
      const { branchA, branchB } = fixture.workflow;
      harness = await createHarness(makeReadModel(fixture));

      await harness.start();

      expect(turnStartsForThread(harness.dispatched, branchA.authorThreadId)).toHaveLength(0);
      expect(turnStartsForThread(harness.dispatched, branchB.authorThreadId)).toHaveLength(1);
      expect(harness.getSnapshot().planningWorkflows[0]).toMatchObject({
        branchA,
        branchB: { status: "revising", error: null },
      });
    });

    it.each(["accepted", "ambiguous"] as const)(
      "reuses the saved plan and reviews after compaction with an old %s authoring delivery",
      async (oldState) => {
        const fixture = revisionFixture({
          statusA: "error",
          statusB: "revising",
          contextTokens: 5_000,
          compactedAt: "2026-03-26T12:00:30.000Z",
        });
        const { branchA, branchB } = fixture.workflow;
        const retry = () =>
          Effect.runPromise(harness!.service.retryWorkflow({ workflowId: fixture.workflow.id }));
        const retryDelivery = vi.fn(() =>
          Effect.die("The authoring delivery must not be retried."),
        );
        harness = await createHarness(makeReadModel(fixture), {
          retryDelivery,
          recheckDelivery: (threadId) => {
            const dispatched = turnStartsForThread(harness?.dispatched ?? [], threadId)[0];
            return Effect.succeed({
              ...makeProviderTurnDelivery(
                threadId,
                threadId === branchA.authorThreadId && !dispatched ? oldState : "accepted",
              ),
              createdAt:
                dispatched?.createdAt ??
                (threadId === branchA.authorThreadId ? authoringRequestedAt : NOW),
            });
          },
        });

        expect(await Promise.all([retry(), retry()])).toEqual([
          { status: "started" },
          { status: "started" },
        ]);

        const [revision] = turnStartsForThread(harness.dispatched, branchA.authorThreadId);
        expect(revision?.message.text.includes(planMarkdown)).toBe(true);
        expect(revision?.message.text).toContain(crossReview);
        expect(revision?.message.text).toContain(selfReview);
        expect(
          harness.dispatched.filter((command) => command.type === "thread.turn.start"),
        ).toEqual([revision]);
        expect(retryDelivery).not.toHaveBeenCalled();
        expect(harness.getSnapshot().planningWorkflows[0]).toMatchObject({
          branchA: { status: "revising", planTurnId: branchA.planTurnId, reviews: branchA.reviews },
          branchB,
        });
      },
    );

    it("restarts only the timed-out revision after the provider accepted it and stopped", async () => {
      const { workflow: base, threads } = revisionFixture({
        statusA: "revised",
        statusB: "error",
        contextTokens: 5_000,
      });
      const timeout = "Workflow read-only turn timed out after 30 minutes";
      const workflow = {
        ...base,
        branchA: { ...base.branchA, revisionTurnId: "revision-a" },
        branchB: { ...base.branchB, error: timeout },
      };
      const { branchA, branchB } = workflow;
      const author = branchB.authorThreadId;
      const { thread } = stoppedWorkflowTurn(author, NOW);
      const failedThreads = threads.map((entry) =>
        entry.id === author
          ? makeThread({
              ...entry,
              latestTurn: { ...thread.latestTurn, state: "error" },
              session: { ...entry.session!, lastError: timeout },
            })
          : entry,
      );
      harness = await createHarness(makeReadModel({ workflow, threads: failedThreads }), {
        recheckDelivery: (threadId) =>
          Effect.succeed({
            ...makeProviderTurnDelivery(threadId, "accepted"),
            providerTurnId: thread.latestTurn.turnId,
            errorCode: null,
            errorDetail: null,
            certainty: null,
          }),
      });

      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));

      const starts = harness.dispatched.filter((command) => command.type === "thread.turn.start");
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({
        threadId: author,
        interactionMode: "plan",
        workflowExecutionProfile: "attended-readonly",
      });
      expect(starts[0]!.message.text).toContain(crossReview);
      expect(starts[0]!.message.text).toContain(selfReview);
      expect(harness.getSnapshot().planningWorkflows[0]).toMatchObject({
        branchA,
        branchB: {
          status: "revising",
          error: null,
          planTurnId: branchB.planTurnId,
          reviews: branchB.reviews,
        },
      });
    });

    it("retries a large plan without resending it while the author thread still holds it", async () => {
      // About 90k characters: rendering it again would breach the 116k message limit.
      const largePlan = "# Original plan\n\n" + "y".repeat(90_000);
      const fixture = revisionFixture({
        statusA: "error",
        statusB: "revising",
        contextTokens: 5_000,
        planMarkdown: largePlan,
      });
      const { branchA } = fixture.workflow;
      harness = await createHarness(makeReadModel(fixture));

      expect(
        await Effect.runPromise(harness.service.retryWorkflow({ workflowId: fixture.workflow.id })),
      ).toEqual({ status: "started" });

      const [revision] = turnStartsForThread(harness.dispatched, branchA.authorThreadId);
      expect(revision?.message.text).not.toContain("## Original plan");
      expect(revision?.message.text).toContain(crossReview);
      expect(harness.getSnapshot().planningWorkflows[0]?.branchA).toMatchObject({
        status: "revising",
        error: null,
      });
    });

    it("fails visibly, without a compaction hint, when a compacted plan can't be resent in one message", async () => {
      const largePlan = "# Original plan\n\n" + "y".repeat(120_000);
      const fixture = revisionFixture({
        statusA: "error",
        statusB: "revising",
        contextTokens: 5_000,
        reportedWindow: 1_000_000,
        planMarkdown: largePlan,
        compactedAt: "2026-03-26T12:00:30.000Z",
      });
      const { branchA } = fixture.workflow;
      harness = await createHarness(makeReadModel(fixture));

      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: fixture.workflow.id }));

      expect(turnStartsForThread(harness.dispatched, branchA.authorThreadId)).toHaveLength(0);
      const failed = harness.getSnapshot().planningWorkflows[0]?.branchA;
      expect(failed).toMatchObject({ status: "error", errorStage: "revision" });
      expect(failed?.error).toContain("no longer fit in one message");
      expect(failed?.error).not.toContain("Compact the Branch A author conversation, then retry");
    });

    it("marks only the branch whose revision delivery can't resume at startup", async () => {
      const fixture = revisionFixture({
        statusA: "revising",
        statusB: "revising",
        contextTokens: 5_000,
      });
      const { branchA, branchB } = fixture.workflow;
      harness = await createHarness(makeReadModel(fixture), {
        recheckDelivery: (threadId) =>
          Effect.succeed(
            threadId === branchB.authorThreadId
              ? { ...makeProviderTurnDelivery(threadId, "ambiguous"), createdAt: NOW }
              : null,
          ),
      });

      await harness.start();

      expect(turnStartsForThread(harness.dispatched, branchA.authorThreadId)).toHaveLength(1);
      expect(turnStartsForThread(harness.dispatched, branchB.authorThreadId)).toHaveLength(0);
      const workflow = harness.getSnapshot().planningWorkflows[0];
      expect(workflow?.branchA).toMatchObject({ status: "revising", error: null });
      expect(workflow?.branchB).toMatchObject({ status: "error", errorStage: "revision" });
      expect(workflow?.branchB.error).toContain("delivery is 'ambiguous'");
    });

    it("does not send a new revision when the provider accepted the existing one", async () => {
      const fixture = revisionFixture({
        statusA: "error",
        statusB: "revising",
        contextTokens: 5_000,
      });
      const { branchA, branchB } = fixture.workflow;
      harness = await createHarness(makeReadModel(fixture), {
        recheckDelivery: (threadId) =>
          Effect.succeed(makeProviderTurnDelivery(threadId, "accepted")),
      });

      await Effect.runPromise(harness.service.retryWorkflow({ workflowId: fixture.workflow.id }));

      expect(harness.dispatched.some((command) => command.type === "thread.turn.start")).toBe(
        false,
      );
      expect(harness.getSnapshot().planningWorkflows[0]).toMatchObject({
        branchA: { status: "revising", planTurnId: branchA.planTurnId, reviews: branchA.reviews },
        branchB,
      });
    });

    it("keeps the revision retryable when the inputs still exceed the context budget", async () => {
      const fixture = revisionFixture({
        statusA: "error",
        statusB: "revising",
        contextTokens: 154_508,
      });
      const { branchA, branchB } = fixture.workflow;
      harness = await createHarness(makeReadModel(fixture), {
        recheckDelivery: (threadId) =>
          Effect.succeed(
            threadId === branchB.authorThreadId
              ? makeProviderTurnDelivery(threadId, "accepted")
              : null,
          ),
      });

      await expect(
        Effect.runPromise(harness.service.retryWorkflow({ workflowId: fixture.workflow.id })),
      ).resolves.toEqual({ status: "started" });

      expect(harness.dispatched.some((command) => command.type === "thread.turn.start")).toBe(
        false,
      );
      const workflow = harness.getSnapshot().planningWorkflows[0];
      expect(workflow).toMatchObject({
        branchA: { status: "error", errorStage: "revision", reviews: branchA.reviews },
        branchB,
      });
      expect(workflow?.branchA.error).toContain("only 7746 authoritative-artifact tokens");
    });
  });

  it("retries only a failed revision while preserving its plan, reviews, and sibling branch", async () => {
    const reviewThreadId = ThreadId.makeUnsafe("completed-review-a");
    const reviewTurnId = TurnId.makeUnsafe("completed-review-turn-a");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "error",
        error: "revision failed",
        errorStage: "revision",
        reviews: [
          {
            slot: "cross",
            threadId: reviewThreadId,
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: "plan-b",
        revisionTurnId: "revision-b",
        status: "revised",
      },
      merge: { ...makeWorkflow().merge, threadId: null, status: "not_started" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: reviewThreadId,
            latestTurn: {
              turnId: reviewTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("completed-review-message-a"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("completed-review-message-a"),
                role: "assistant",
                text: "Keep the completed review",
                turnId: reviewTurnId,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));

    const retried = lastWorkflowUpsert(harness.dispatched)?.workflow;
    expect(retried?.branchA.planTurnId).toBe("plan-a");
    expect(retried?.branchA.reviews[0]?.status).toBe("completed");
    expect(retried?.branchA.status).toBe("revising");
    expect(retried?.branchB.status).toBe("revised");
    expect(retried?.branchB.revisionTurnId).toBe("revision-b");
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      1,
    );
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-b"))).toHaveLength(
      0,
    );
  });

  it("retries revision with available feedback when a completed review has no text", async () => {
    const availableReviewId = ThreadId.makeUnsafe("available-revision-feedback");
    const emptyReviewId = ThreadId.makeUnsafe("empty-revision-feedback");
    const availableTurnId = TurnId.makeUnsafe("available-revision-feedback-turn");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "error",
        error: "revision failed",
        errorStage: "revision",
        reviews: [
          {
            slot: "self",
            threadId: emptyReviewId,
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
          {
            slot: "cross",
            threadId: availableReviewId,
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: emptyReviewId }),
          makeThread({
            id: availableReviewId,
            latestTurn: {
              turnId: availableTurnId,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("available-revision-feedback-message"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("available-revision-feedback-message"),
                role: "assistant",
                text: "Use the available feedback",
                turnId: availableTurnId,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));

    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.status).toBe("revising");
    const revisionTurn = turnStartsForThread(
      harness.dispatched,
      workflow.branchA.authorThreadId,
    )[0];
    expect(revisionTurn?.message.text).toContain("Use the available feedback");
  });

  it("fails clearly when an errored implementation has no thread", async () => {
    const workflow = makeWorkflow({
      implementation: makeImplementation({
        threadId: null,
        status: "error",
        error: "implementation failed",
      }),
    });
    harness = await createHarness(makeReadModel({ workflow }));

    const error = await Effect.runPromise(
      Effect.flip(harness.service.retryWorkflow({ workflowId: workflow.id })),
    );

    expect(error.message).toBe("Implementation thread not found for retry.");
    expect(harness.getSnapshot().planningWorkflows[0]?.implementation?.status).toBe("error");
  });

  it("resets only retry counters for manually retried stages", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "error",
        error: "authoring failed",
        errorStage: "authoring",
        retryCount: 2,
        lastRetryAt: NOW,
      },
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: "implementation-turn",
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [
          {
            reviewerLabel: "Author A (codex:gpt-5-codex)",
            reviewerSlot: { provider: "codex", model: "gpt-5-codex" },
            threadId: ThreadId.makeUnsafe("code-review-a"),
            status: "error",
            error: "review failed",
            retryCount: 1,
            lastRetryAt: NOW,
            updatedAt: NOW,
          },
        ],
        status: "error",
        error: "implementation failed",
        retryCount: 2,
        lastRetryAt: NOW,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("merge-thread"),
            proposedPlans: [
              {
                id: "approved-plan",
                turnId: TurnId.makeUnsafe("merge-turn"),
                planMarkdown: "# Approved plan",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await Effect.runPromise(harness.service.retryWorkflow({ workflowId: workflow.id }));

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.retryCount).toBe(0);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.lastRetryAt).toBeNull();
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.retryCount).toBe(2);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.lastRetryAt).toBe(NOW);
    expect(
      lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.codeReviews[0]?.retryCount,
    ).toBe(0);
    expect(
      lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.codeReviews[0]?.lastRetryAt,
    ).toBeNull();
  });

  it("reconciles authoring branches with errored sessions on startup", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "authoring",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "error",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "provider crashed",
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(
      () => (lastWorkflowUpsert(harness!.dispatched)?.workflow.branchA.status ?? "") === "error",
      100,
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.error).toBe(
      "provider crashed | provider: codex",
    );
  });

  it("does not clear a sibling revision error when another branch review completes", async () => {
    const reviewAId = ThreadId.makeUnsafe("completed-review-a-before-revision-error");
    const reviewBId = ThreadId.makeUnsafe("completing-review-b");
    const review = (threadId: ThreadId, status: "completed" | "running") => ({
      slot: "cross" as const,
      threadId,
      outputFilePath: null,
      status,
      error: null,
      retryCount: 0,
      lastRetryAt: null,
      updatedAt: NOW,
    });
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "error",
        error: "revision failed",
        errorStage: "revision",
        reviews: [review(reviewAId, "completed")],
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: "plan-b",
        status: "reviews_requested",
        reviews: [review(reviewBId, "running")],
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: reviewBId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("completed-review-b-turn"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("completed-review-b-message"),
            },
            messages: [
              {
                id: MessageId.makeUnsafe("completed-review-b-message"),
                role: "assistant",
                text: "Review B complete",
                turnId: TurnId.makeUnsafe("completed-review-b-turn"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();

    expect(harness.getSnapshot().planningWorkflows[0]?.branchA).toMatchObject({
      status: "error",
      error: "revision failed",
      errorStage: "revision",
      updatedAt: NOW,
    });
    expect(harness.getSnapshot().planningWorkflows[0]?.branchB.status).toBe("reviews_saved");
    expect(turnStartsForThread(harness.dispatched, workflow.branchA.authorThreadId)).toHaveLength(
      0,
    );
  });

  it("ignores stale review session errors after the branch was revised", async () => {
    const reviewThreadId = ThreadId.makeUnsafe("stale-review-error");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        revisionTurnId: "revision-a",
        status: "revised",
        reviews: [
          {
            slot: "cross",
            threadId: reviewThreadId,
            outputFilePath: null,
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
    });
    harness = await createHarness(
      makeReadModel({ workflow, threads: [makeThread({ id: reviewThreadId })] }),
    );
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: reviewThreadId,
        session: {
          threadId: reviewThreadId,
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "late transport error",
          updatedAt: NOW,
        },
      }),
    );

    expect(harness.getSnapshot().planningWorkflows[0]?.branchA).toMatchObject({
      status: "revised",
      revisionTurnId: "revision-a",
      error: null,
      errorStage: null,
    });
    expect(harness.getSnapshot().planningWorkflows[0]?.branchA.reviews[0]).toMatchObject({
      status: "completed",
      error: null,
    });
  });

  it("partially heals legacy branch-level review errors and preserves the provider error", async () => {
    const completedReviewId = ThreadId.makeUnsafe("review-a-completed");
    const failedReviewId = ThreadId.makeUnsafe("review-a-failed");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "error",
        error: "legacy branch review failure",
        errorStage: null,
        reviews: [
          {
            slot: "cross",
            threadId: completedReviewId,
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
          {
            slot: "self",
            threadId: failedReviewId,
            outputFilePath: null,
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: completedReviewId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("completed-review-turn"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("completed-review-message"),
            },
            session: {
              threadId: completedReviewId,
              status: "stopped",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("completed-review-message"),
                role: "assistant",
                text: "Completed review",
                turnId: TurnId.makeUnsafe("completed-review-turn"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: failedReviewId,
            session: {
              threadId: failedReviewId,
              status: "error",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "Timed out waiting for thread/start.",
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );

    await harness.start();

    const repaired = lastWorkflowUpsert(harness.dispatched)?.workflow.branchA;
    expect(repaired?.status).toBe("reviews_requested");
    expect(repaired?.error).toBeNull();
    expect(repaired?.reviews.find((review) => review.threadId === completedReviewId)?.status).toBe(
      "completed",
    );
    expect(repaired?.reviews.find((review) => review.threadId === failedReviewId)).toMatchObject({
      status: "error",
      error: "Timed out waiting for thread/start. | provider: codex",
    });
  });

  it("restarts legacy review setup without discarding saved branch plans", async () => {
    const planATurnId = TurnId.makeUnsafe("legacy-plan-a-turn");
    const planBTurnId = TurnId.makeUnsafe("legacy-plan-b-turn");
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: planATurnId,
        status: "error",
        error: "review setup failed",
        errorStage: null,
        reviews: [],
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: planBTurnId,
        status: "error",
        error: "review setup failed",
        errorStage: null,
        reviews: [],
      },
      merge: { ...makeWorkflow().merge, threadId: null, status: "not_started" },
    });
    const planThread = (threadId: ThreadId, turnId: TurnId, suffix: string) =>
      makeThread({
        id: threadId,
        latestTurn: {
          turnId,
          state: "completed",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          assistantMessageId: MessageId.makeUnsafe(`legacy-plan-${suffix}-message`),
        },
        proposedPlans: [
          {
            id: OrchestrationProposedPlanId.makeUnsafe(`legacy-plan-${suffix}`),
            turnId,
            planMarkdown: `# Plan ${suffix.toUpperCase()}`,
            implementedAt: null,
            implementationThreadId: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          planThread(workflow.branchA.authorThreadId, planATurnId, "a"),
          planThread(workflow.branchB.authorThreadId, planBTurnId, "b"),
        ],
      }),
    );

    await harness.start();

    const repaired = harness.getSnapshot().planningWorkflows[0];
    expect(repaired?.branchA.planTurnId).toBe(planATurnId);
    expect(repaired?.branchB.planTurnId).toBe(planBTurnId);
    expect(repaired?.branchA.status).toBe("reviews_requested");
    expect(repaired?.branchB.status).toBe("reviews_requested");
    expect(repaired?.branchA.reviews).toHaveLength(2);
    expect(repaired?.branchB.reviews).toHaveLength(2);
    expect(turnStartsForThread(harness.dispatched, workflow.branchA.authorThreadId)).toHaveLength(
      0,
    );
    expect(turnStartsForThread(harness.dispatched, workflow.branchB.authorThreadId)).toHaveLength(
      0,
    );
  });

  it("fully heals legacy review errors and starts each revision exactly once", async () => {
    const reviewAId = ThreadId.makeUnsafe("legacy-review-a");
    const reviewBId = ThreadId.makeUnsafe("legacy-review-b");
    const review = (threadId: ThreadId) => ({
      slot: "cross" as const,
      threadId,
      outputFilePath: null,
      status: "running" as const,
      error: null,
      retryCount: 0,
      lastRetryAt: null,
      updatedAt: NOW,
    });
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        planTurnId: "plan-a",
        status: "error",
        error: "legacy review failure A",
        errorStage: null,
        reviews: [review(reviewAId)],
      },
      branchB: {
        ...makeWorkflow().branchB,
        planTurnId: "plan-b",
        status: "error",
        error: "legacy review failure B",
        errorStage: null,
        reviews: [review(reviewBId)],
      },
      merge: { ...makeWorkflow().merge, threadId: null, status: "not_started" },
    });
    const completedReviewThread = (threadId: ThreadId, suffix: string) => {
      const turnId = TurnId.makeUnsafe(`legacy-review-turn-${suffix}`);
      const messageId = MessageId.makeUnsafe(`legacy-review-message-${suffix}`);
      return makeThread({
        id: threadId,
        latestTurn: {
          turnId,
          state: "completed",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          assistantMessageId: messageId,
        },
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
        messages: [
          {
            id: messageId,
            role: "assistant",
            text: `Review ${suffix}`,
            turnId,
            streaming: false,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      });
    };
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [completedReviewThread(reviewAId, "a"), completedReviewThread(reviewBId, "b")],
      }),
    );

    await harness.start();

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.status).toBe("revising");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe("revising");
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      1,
    );
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-b"))).toHaveLength(
      1,
    );

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: reviewAId,
        session: harness.getSnapshot().threads.find((thread) => thread.id === reviewAId)!.session!,
      }),
    );
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      1,
    );
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-b"))).toHaveLength(
      1,
    );
  });

  it("reconciles pending branches by re-dispatching authoring turns on startup", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "pending",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("author-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(
      () => turnStartsForThread(harness!.dispatched, ThreadId.makeUnsafe("author-a")).length === 1,
      100,
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.status).toBe("authoring");
  });

  it("revalidates persisted Opus 5 slots during startup reconciliation", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        authorSlot: {
          provider: "claudeAgent",
          model: "claude-opus-5",
          modelOptions: { claudeAgent: { effort: "high", fastMode: true } },
        },
        status: "pending",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("author-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
      {
        getProviders: () => [claudeProvider(["claude-fable-5", "claude-opus-4-8"])],
      },
    );

    await harness.start();
    await waitFor(
      () => turnStartsForThread(harness!.dispatched, ThreadId.makeUnsafe("author-a")).length === 1,
      100,
    );

    const restarted = turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))[0];
    expect(restarted).toMatchObject({
      provider: "claudeAgent",
      model: "claude-fable-5",
    });
    expect(restarted?.modelOptions).toBeUndefined();
  });

  it("reconciles completed revision output into a merge on startup", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        revisionTurnId: "revision-turn-a",
        status: "revised",
      },
      branchB: {
        ...makeWorkflow().branchB,
        revisionTurnId: null,
        status: "revising",
      },
      merge: {
        ...makeWorkflow().merge,
        threadId: null,
        outputFilePath: null,
        turnId: null,
        approvedPlanId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-a"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-a"),
                role: "assistant",
                text: "Revised plan A",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            proposedPlans: [
              {
                id: "plan-a",
                turnId: TurnId.makeUnsafe("revision-turn-a"),
                planMarkdown: "Revised plan A",
                implementedAt: null,
                implementationThreadId: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: ThreadId.makeUnsafe("author-b"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("revision-turn-b"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-author-b"),
            },
            session: {
              threadId: ThreadId.makeUnsafe("author-b"),
              status: "ready",
              providerName: "claudeAgent",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-author-b"),
                role: "assistant",
                text: "<proposed_plan>\nRevised plan B\n</proposed_plan>",
                turnId: TurnId.makeUnsafe("revision-turn-b"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(
      () =>
        harness!.dispatched.some(
          (command) => command.type === "thread.create" && command.title === "Merge",
        ),
      100,
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchB.status).toBe("revised");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.merge.status).toBe("in_progress");
  });

  it("reconciles implementing workflows with stopped sessions on startup", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [],
        status: "implementing",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "stopped",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(
      () =>
        (lastWorkflowUpsert(harness!.dispatched)?.workflow.implementation?.status ?? "") ===
        "error",
      100,
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.error).toBe(
      "Implementation session was not running during reconciliation.",
    );
  });

  it("reconciles revising branches with stopped sessions on startup", async () => {
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "revising",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "stopped",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(
      () => (lastWorkflowUpsert(harness!.dispatched)?.workflow.branchA.status ?? "") === "error",
      100,
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.error).toBe(
      "Revision session was not running during reconciliation.",
    );
  });

  it("reconciles applying review workflows with stopped sessions on startup", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: "implementation-turn",
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [],
        status: "applying_reviews",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("implementation-thread"),
            latestTurn: {
              turnId: TurnId.makeUnsafe("implementation-revision-turn"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: ThreadId.makeUnsafe("implementation-thread"),
              status: "stopped",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
        ],
      }),
    );

    await harness.start();

    await waitFor(
      () =>
        (lastWorkflowUpsert(harness!.dispatched)?.workflow.implementation?.status ?? "") ===
        "error",
      100,
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.implementation?.error).toBe(
      "Could not identify the previous Apply Reviews delivery. Wait for outstanding work to settle, then retry.",
    );
  });

  it("skips archived and deleted workflows during startup reconciliation", async () => {
    const archivedWorkflow = makeWorkflow({
      id: PlanningWorkflowId.makeUnsafe("workflow-archived"),
      archivedAt: NOW,
      branchA: {
        ...makeWorkflow().branchA,
        status: "pending",
      },
    });
    const deletedWorkflow = makeWorkflow({
      id: PlanningWorkflowId.makeUnsafe("workflow-deleted"),
      deletedAt: NOW,
      branchA: {
        ...makeWorkflow().branchA,
        status: "authoring",
      },
    });
    harness = await createHarness({
      ...makeReadModel({ threads: [] }),
      planningWorkflows: [archivedWorkflow, deletedWorkflow],
    });

    await harness.start();

    expect(harness.dispatched).toHaveLength(0);
  });

  it.each(["codex", "claudeAgent"] as const)(
    "accumulates %s turn deltas through workflow session updates",
    async (provider) => {
      const workflow = makeWorkflow({
        branchA: {
          ...makeWorkflow().branchA,
          status: "authoring",
        },
        implementation: {
          implementationSlot: { provider: "codex", model: "gpt-5-codex" },
          threadId: ThreadId.makeUnsafe("implementation-thread"),
          implementationTurnId: null,
          revisionTurnId: null,
          codeReviewEnabled: true,
          codeReviews: [],
          status: "implementing",
          error: null,
          retryCount: 0,
          lastRetryAt: null,
          updatedAt: NOW,
        },
      });
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [makeThread({ id: ThreadId.makeUnsafe("implementation-thread") })],
        }),
      );
      await harness.start();

      await harness.emit(
        makeEvent("thread.session-set", {
          threadId: ThreadId.makeUnsafe("author-a"),
          session: {
            threadId: ThreadId.makeUnsafe("author-a"),
            status: "ready",
            providerName: provider,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            turnCostUsd: 0.12,
            updatedAt: NOW,
          },
        }),
      );

      await waitFor(
        () => (lastWorkflowUpsert(harness!.dispatched)?.workflow.totalCostUsd ?? 0) === 0.12,
        100,
      );

      await harness.emit(
        makeEvent("thread.session-set", {
          threadId: ThreadId.makeUnsafe("implementation-thread"),
          session: {
            threadId: ThreadId.makeUnsafe("implementation-thread"),
            status: "ready",
            providerName: provider,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            turnCostUsd: 0.34,
            updatedAt: NOW,
          },
        }),
      );

      await waitFor(
        () => (lastWorkflowUpsert(harness!.dispatched)?.workflow.totalCostUsd ?? 0) === 0.46,
        100,
      );
    },
  );

  it("transitions from automatic retries to a permanent error after the final retryable failure", async () => {
    vi.useFakeTimers();
    const workflow = makeWorkflow({
      branchA: {
        ...makeWorkflow().branchA,
        status: "authoring",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: ThreadId.makeUnsafe("author-a"),
            session: {
              threadId: ThreadId.makeUnsafe("author-a"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("author-turn"),
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );
    await harness.start();

    const sessionErrorEvent = makeEvent("thread.session-set", {
      threadId: ThreadId.makeUnsafe("author-a"),
      session: {
        threadId: ThreadId.makeUnsafe("author-a"),
        status: "error",
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: "503 overloaded",
        updatedAt: NOW,
      },
    });

    await harness.emit(sessionErrorEvent);
    await vi.advanceTimersByTimeAsync(1);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.retryCount).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      1,
    );

    await harness.emit(sessionErrorEvent);
    await vi.advanceTimersByTimeAsync(1);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.retryCount).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      2,
    );

    await harness.emit(sessionErrorEvent);
    await vi.advanceTimersByTimeAsync(1);

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.status).toBe("error");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.branchA.error).toBe(
      "503 overloaded | provider: codex",
    );

    await vi.advanceTimersByTimeAsync(5_000);
    expect(turnStartsForThread(harness.dispatched, ThreadId.makeUnsafe("author-a"))).toHaveLength(
      2,
    );
  });

  it("labels implementation and code review threads in workflowForThread", async () => {
    const workflow = makeWorkflow({
      implementation: {
        implementationSlot: { provider: "codex", model: "gpt-5-codex" },
        threadId: ThreadId.makeUnsafe("implementation-thread"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [
          {
            reviewerLabel: "Author A (codex:gpt-5-codex)",
            reviewerSlot: { provider: "codex", model: "gpt-5-codex" },
            threadId: ThreadId.makeUnsafe("code-review-a"),
            status: "running",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: NOW,
          },
        ],
        status: "implementing",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: NOW,
      },
    });
    harness = await createHarness(makeReadModel({ workflow, threads: [] }));

    await expect(
      Effect.runPromise(
        harness.service.workflowForThread(ThreadId.makeUnsafe("implementation-thread")),
      ),
    ).resolves.toMatchObject({ label: "Implementation" });
    await expect(
      Effect.runPromise(harness.service.workflowForThread(ThreadId.makeUnsafe("code-review-a"))),
    ).resolves.toMatchObject({ label: "Code review (Author A (codex:gpt-5-codex))" });
  });
});
