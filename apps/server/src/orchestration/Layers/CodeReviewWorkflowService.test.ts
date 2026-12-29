import { stoppedWorkflowTurn } from "../testUtils/stoppedWorkflowTurn.ts";
import { continuedWorkflowPrompt, transferredContext } from "@t3tools/shared/workflowContinuation";
import { applyArchiveTestCommand } from "../workflowArchive.testUtils.ts";
import {
  CheckpointRef,
  CodeReviewWorkflowId,
  CommandId,
  EventId,
  MessageId,
  OrchestrationProposedPlanId,
  ProjectId,
  ThreadId,
  TurnId,
  type CodeReviewWorkflow,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type PrHubCommentOperation,
} from "@t3tools/contracts";
import { parseSourceControlPullRequestUrl } from "@t3tools/shared/sourceControl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Layer, ManagedRuntime, Queue, Scope, Stream } from "effect";

import { TextGenerationError } from "../../git/Errors.ts";
import { TextGeneration, type TextGenerationShape } from "../../git/Services/TextGeneration.ts";
import { CodeReviewWorkflowService } from "../Services/CodeReviewWorkflowService.ts";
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
import { CodeReviewWorkflowServiceLive } from "./CodeReviewWorkflowService.ts";
import { GitCore, type GitCoreShape } from "../../git/Services/GitCore.ts";
import {
  PrHubFederation,
  type PrHubAccountRuntime,
  type PrHubFederationShape,
} from "../../prHub/Layers/PrHubFederation.ts";
import type { PrHubServiceShape } from "../../prHub/Services/PrHubService.ts";

const NOW = "2026-04-02T12:00:00.000Z";
const ERROR_AT = "2026-04-02T12:01:00.000Z";
const AFTER_ERROR = "2026-04-02T12:02:00.000Z";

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

function makeCompletedThread(input: {
  threadId: ThreadId;
  suffix: string;
  requestedAt?: string;
  completedAt?: string;
  text?: string;
}): OrchestrationReadModel["threads"][number] {
  const requestedAt = input.requestedAt ?? NOW;
  const completedAt = input.completedAt ?? AFTER_ERROR;
  const turnId = TurnId.makeUnsafe(`turn-${input.suffix}`);
  const messageId = MessageId.makeUnsafe(`assistant-${input.suffix}`);
  return makeThread({
    id: input.threadId,
    latestTurn: {
      turnId,
      state: "completed",
      requestedAt,
      startedAt: requestedAt,
      completedAt,
      assistantMessageId: messageId,
    },
    session: {
      threadId: input.threadId,
      status: "ready",
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: completedAt,
    },
    messages: [
      {
        id: messageId,
        role: "assistant",
        text: input.text ?? `${input.suffix} findings`,
        turnId,
        streaming: false,
        createdAt: completedAt,
        updatedAt: completedAt,
      },
    ],
  });
}

function makeWorkflow(overrides: Partial<CodeReviewWorkflow> = {}): CodeReviewWorkflow {
  return {
    id: CodeReviewWorkflowId.makeUnsafe("workflow-1"),
    projectId: ProjectId.makeUnsafe("project-1"),
    title: "Code Review",
    slug: "code-review",
    reviewPrompt: "Review this branch",
    branch: null,
    reviewerA: {
      label: "Reviewer A (codex:gpt-5-codex)",
      slot: { provider: "codex", model: "gpt-5-codex" },
      threadId: ThreadId.makeUnsafe("reviewer-a"),
      status: "pending",
      pinnedTurnId: null,
      pinnedAssistantMessageId: null,
      error: null,
      updatedAt: NOW,
    },
    reviewerB: {
      label: "Reviewer B (codex:gpt-5-codex)",
      slot: { provider: "codex", model: "gpt-5-codex" },
      threadId: ThreadId.makeUnsafe("reviewer-b"),
      status: "pending",
      pinnedTurnId: null,
      pinnedAssistantMessageId: null,
      error: null,
      updatedAt: NOW,
    },
    consolidation: {
      slot: { provider: "codex", model: "gpt-5-codex" },
      threadId: null,
      status: "not_started",
      pinnedTurnId: null,
      pinnedAssistantMessageId: null,
      error: null,
      updatedAt: NOW,
    },
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeReadModel(input: {
  workflow?: CodeReviewWorkflow;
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
    planningWorkflows: [],
    codeReviewWorkflows: input.workflow ? [input.workflow] : [],
    investigationWorkflows: [],
    threads: input.threads ?? [],
  };
}

function makeEvent(
  type: OrchestrationEvent["type"],
  payload: OrchestrationEvent["payload"],
): OrchestrationEvent {
  return {
    sequence: 1,
    eventId: EventId.makeUnsafe(`event-${type}`),
    type,
    aggregateKind: "thread",
    aggregateId: "threadId" in payload ? payload.threadId : ThreadId.makeUnsafe("aggregate-thread"),
    occurredAt: NOW,
    commandId: CommandId.makeUnsafe(`command-${type}`),
    causationEventId: null,
    correlationId: CommandId.makeUnsafe(`command-${type}`),
    metadata: {},
    payload,
  } as OrchestrationEvent;
}

function makeProviderTurnDelivery(
  threadId: ThreadId,
  state: ProviderTurnDelivery["state"],
  overrides: Partial<ProviderTurnDelivery> = {},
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
    ...overrides,
  };
}

function makeDeliveryWorker(
  overrides: Partial<ProviderTurnDeliveryWorkerShape> = {},
): ProviderTurnDeliveryWorkerShape {
  return {
    start: Effect.void,
    drain: Effect.void,
    outcomes: Stream.empty,
    acknowledgeOutcome: () => Effect.void,
    recheck: () => Effect.succeed(null),
    recheckWithReason: () => Effect.succeed({ delivery: null }),
    retry: ({ threadId }) => Effect.succeed(makeProviderTurnDelivery(threadId, "pending")),
    discard: (threadId) => Effect.succeed(makeProviderTurnDelivery(threadId, "abandoned")),
    ...overrides,
  };
}

function lastWorkflowUpsert(dispatched: OrchestrationCommand[]) {
  const upserts = dispatched.filter(
    (
      command,
    ): command is Extract<OrchestrationCommand, { type: "project.code-review-workflow.upsert" }> =>
      command.type === "project.code-review-workflow.upsert",
  );
  return upserts.at(-1) ?? null;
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

function applyCodeReviewWorkflowCommandToSnapshot(
  snapshot: OrchestrationReadModel,
  command: OrchestrationCommand,
): OrchestrationReadModel {
  switch (command.type) {
    case "thread.create":
      return {
        ...snapshot,
        threads: [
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
          }),
        ],
      };
    case "project.workflow.archive":
    case "project.workflow.unarchive":
      return applyArchiveTestCommand(snapshot, command).model;
    case "project.code-review-workflow.create": {
      const workflow: CodeReviewWorkflow = {
        id: command.workflowId,
        projectId: command.projectId,
        title: command.title,
        slug: command.slug,
        ...(command.templateId !== undefined ? { templateId: command.templateId } : {}),
        ...(command.templateVersion !== undefined
          ? { templateVersion: command.templateVersion }
          : {}),
        reviewPrompt: command.reviewPrompt,
        branch: command.branch,
        pullRequest: command.pullRequest ?? null,
        autoPost: command.autoPost ?? false,
        post: null,
        reviewerA: {
          label: `Reviewer A (${command.reviewerA.provider}:${command.reviewerA.model})`,
          slot: command.reviewerA,
          threadId: command.reviewerThreadIdA,
          status: "pending",
          pinnedTurnId: null,
          pinnedAssistantMessageId: null,
          error: null,
          updatedAt: command.createdAt,
        },
        reviewerB: {
          label: `Reviewer B (${command.reviewerB.provider}:${command.reviewerB.model})`,
          slot: command.reviewerB,
          threadId: command.reviewerThreadIdB,
          status: "pending",
          pinnedTurnId: null,
          pinnedAssistantMessageId: null,
          error: null,
          updatedAt: command.createdAt,
        },
        ...(command.additionalReviewers
          ? {
              additionalReviewers: command.additionalReviewers.map((entry, index) => ({
                label: `Reviewer ${"CDEF"[index]} (${entry.slot.provider}:${entry.slot.model})`,
                slot: entry.slot,
                threadId: entry.threadId,
                status: "pending" as const,
                pinnedTurnId: null,
                pinnedAssistantMessageId: null,
                error: null,
                updatedAt: command.createdAt,
              })),
            }
          : {}),
        consolidation: {
          slot: command.consolidation,
          threadId: null,
          status: "not_started",
          pinnedTurnId: null,
          pinnedAssistantMessageId: null,
          error: null,
          updatedAt: command.createdAt,
        },
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
        archivedAt: null,
        deletedAt: null,
      };
      return {
        ...snapshot,
        codeReviewWorkflows: [...snapshot.codeReviewWorkflows, workflow],
        updatedAt: command.createdAt,
      };
    }

    case "project.code-review-workflow.upsert":
      return {
        ...snapshot,
        codeReviewWorkflows: snapshot.codeReviewWorkflows.some(
          (workflow) => workflow.id === command.workflow.id,
        )
          ? snapshot.codeReviewWorkflows.map((workflow) =>
              workflow.id === command.workflow.id ? command.workflow : workflow,
            )
          : [...snapshot.codeReviewWorkflows, command.workflow],
        updatedAt: command.updatedAt,
      };

    case "project.code-review-workflow.delete":
      return {
        ...snapshot,
        codeReviewWorkflows: snapshot.codeReviewWorkflows.map((workflow) =>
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

async function createHarness(
  initialSnapshot: OrchestrationReadModel,
  options?: {
    failDispatch?: (command: OrchestrationCommand, count: number) => unknown | undefined;
    providerTurnDeliveryWorker?: ProviderTurnDeliveryWorkerShape;
    getDeliveryByCommandId?: ProviderTurnDeliveryRepositoryShape["getByCommandId"];
    prHubFederation?: PrHubFederationShape;
    originRemoteUrl?: string | null;
  },
) {
  let snapshot = initialSnapshot;
  let projectionSnapshotsFailing = false;
  let projectionSnapshotCallCount = 0;
  const dispatched: OrchestrationCommand[] = [];
  const queue = await Effect.runPromise(Queue.unbounded<OrchestrationEvent>());
  const generateThreadTitle = vi.fn<TextGenerationShape["generateThreadTitle"]>(() =>
    Effect.fail(
      new TextGenerationError({
        operation: "generateThreadTitle",
        detail: "disabled in CodeReviewWorkflowService test harness",
      }),
    ),
  );

  const engine: OrchestrationEngineShape = {
    getReadModel: () => Effect.succeed(snapshot),
    readEvents: () => Stream.empty,
    dispatch: (command) =>
      Effect.sync(() => {
        const failure = options?.failDispatch?.(command, dispatched.length);
        if (failure !== undefined) {
          throw failure;
        }
        dispatched.push(command);
        snapshot = applyCodeReviewWorkflowCommandToSnapshot(snapshot, command);
        return { sequence: dispatched.length };
      }),
    acquireMaintenanceLock: () => Scope.make("sequential"),
    streamDomainEvents: Stream.fromQueue(queue),
  };

  const serviceLayer = CodeReviewWorkflowServiceLive.pipe(
    Layer.provideMerge(Layer.succeed(OrchestrationEngineService, engine)),
    Layer.provideMerge(
      Layer.succeed(ProjectionSnapshotQuery, {
        searchThread: () => Effect.die("unused thread search"),
        getSnapshot: () =>
          Effect.suspend(() => {
            projectionSnapshotCallCount += 1;
            return projectionSnapshotsFailing
              ? Effect.die(
                  new Error("Projection snapshot disabled by CodeReviewWorkflowService test."),
                )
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
  );
  const withPrHub = options?.prHubFederation
    ? serviceLayer.pipe(Layer.provideMerge(Layer.succeed(PrHubFederation, options.prHubFederation)))
    : serviceLayer;
  const withGit =
    options?.originRemoteUrl !== undefined
      ? withPrHub.pipe(
          Layer.provideMerge(
            Layer.succeed(GitCore, {
              readConfigValue: (_cwd: string, key: string) =>
                Effect.succeed(key === "remote.origin.url" ? options.originRemoteUrl! : null),
            } as unknown as GitCoreShape),
          ),
        )
      : withPrHub;
  const withDeliveryWorker = options?.providerTurnDeliveryWorker
    ? withGit.pipe(
        Layer.provideMerge(
          Layer.succeed(ProviderTurnDeliveryWorker, options.providerTurnDeliveryWorker),
        ),
      )
    : withGit;
  const runtime = ManagedRuntime.make(
    options?.getDeliveryByCommandId
      ? withDeliveryWorker.pipe(
          Layer.provideMerge(
            Layer.succeed(ProviderTurnDeliveryRepository, {
              getByCommandId: options.getDeliveryByCommandId,
            } as unknown as ProviderTurnDeliveryRepositoryShape),
          ),
        )
      : withDeliveryWorker,
  );

  const service = await runtime.runPromise(Effect.service(CodeReviewWorkflowService));
  let closeStartScope: (() => Promise<void>) | null = null;

  return {
    service,
    dispatched,
    generateThreadTitle,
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
      await Effect.runPromise(Queue.offer(queue, event));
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

describe("CodeReviewWorkflowService", () => {
  let harness: Awaited<ReturnType<typeof createHarness>> | null = null;

  it("makes a stopped reviewer retryable without consuming partial output", async () => {
    harness = await createHarness(makeReadModel({}));
    await harness.start();
    const base = makeWorkflow();
    const workflow = makeWorkflow({
      ...base,
      reviewerA: { ...base.reviewerA, status: "running" },
    });
    const { thread, payload } = stoppedWorkflowTurn(workflow.reviewerA.threadId!, NOW);
    harness.setSnapshot(makeReadModel({ workflow, threads: [makeThread(thread)] }));
    const current = () => harness!.getSnapshot().codeReviewWorkflows[0]!.reviewerA;
    await harness.emit(makeEvent("thread.session-set", payload));
    await waitFor(() => current().status === "error");
    expect(current().error).toContain("interrupted");
  });

  afterEach(async () => {
    if (harness) {
      await harness.dispose();
    }
    harness = null;
  });

  it("serializes duplicate explicit ids and resumes a workflow without repeating reviewer turns", async () => {
    harness = await createHarness(makeReadModel({}));
    const input = {
      projectId: ProjectId.makeUnsafe("project-1"),
      title: "Review",
      reviewPrompt: "Review the PR",
      reviewerA: { provider: "codex" as const, model: "gpt-5-codex" },
      reviewerB: { provider: "claudeAgent" as const, model: "claude-sonnet-4-5" },
      consolidation: { provider: "codex" as const, model: "gpt-5-codex" },
    };
    const workflowId = CodeReviewWorkflowId.makeUnsafe("explicit-review");
    const ids = await Effect.runPromise(
      Effect.all(
        Array.from({ length: 3 }, () => harness!.service.createWorkflow(input, { workflowId })),
        { concurrency: "unbounded" },
      ),
    );
    expect(ids).toEqual([workflowId, workflowId, workflowId]);
    expect(
      harness.dispatched.filter(
        (command) => command.type === "project.code-review-workflow.create",
      ),
    ).toHaveLength(1);
    expect(harness.dispatched.filter((command) => command.type === "thread.create")).toHaveLength(
      2,
    );
    expect(
      harness.dispatched.filter((command) => command.type === "thread.turn.start"),
    ).toHaveLength(2);
    const snapshot = harness.getSnapshot();
    harness.setSnapshot({
      ...snapshot,
      codeReviewWorkflows: snapshot.codeReviewWorkflows.map((workflow) => ({
        ...workflow,
        deletedAt: NOW,
      })),
    });
    await expect(
      Effect.runPromise(harness.service.createWorkflow(input, { workflowId })),
    ).rejects.toThrow("was deleted");
  });

  it.each([0, 1, 2])(
    "repairs creation after %i reviewer threads, on explicit retry and startup",
    async (existingCount) => {
      const workflow = makeWorkflow();
      const snapshot = makeReadModel({
        workflow,
        threads: [workflow.reviewerA, workflow.reviewerB]
          .slice(0, existingCount)
          .map((reviewer) => makeThread({ id: reviewer.threadId })),
      });
      harness = await createHarness(snapshot);
      await Effect.runPromise(
        harness.service.createWorkflow(
          {
            projectId: workflow.projectId,
            title: workflow.title,
            reviewPrompt: workflow.reviewPrompt,
            reviewerA: workflow.reviewerA.slot,
            reviewerB: workflow.reviewerB.slot,
            consolidation: workflow.consolidation.slot,
          },
          { workflowId: workflow.id },
        ),
      );
      expect(harness.getSnapshot().threads).toHaveLength(2);
      expect(harness.dispatched.filter((command) => command.type === "thread.create")).toHaveLength(
        2 - existingCount,
      );
      await harness.dispose();
      harness = await createHarness(snapshot);
      await harness.start();
      await vi.waitFor(() => expect(harness!.getSnapshot().threads).toHaveLength(2));
    },
  );

  it("does not recreate purged reviewer history on startup or explicit-id resume", async () => {
    const base = makeWorkflow();
    const workflow = {
      ...base,
      reviewerA: { ...base.reviewerA, status: "completed" as const },
      reviewerB: {
        ...base.reviewerB,
        status: "pending" as const,
        dispatchCommandId: CommandId.makeUnsafe("already-dispatched"),
      },
    };
    harness = await createHarness(makeReadModel({ workflow, threads: [] }));
    await Effect.runPromise(
      harness.service.createWorkflow(
        {
          projectId: workflow.projectId,
          title: workflow.title,
          reviewPrompt: workflow.reviewPrompt,
          reviewerA: workflow.reviewerA.slot,
          reviewerB: workflow.reviewerB.slot,
          consolidation: workflow.consolidation.slot,
        },
        { workflowId: workflow.id },
      ),
    );
    await harness.start();
    expect(harness.dispatched.filter((command) => command.type === "thread.create")).toHaveLength(
      0,
    );
  });

  it("starts v2 reviewers with unattended read-only turns", async () => {
    harness = await createHarness(makeReadModel({}));

    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Code Review",
        reviewPrompt: "Review the implementation",
        reviewerA: { provider: "codex", model: "gpt-5-codex" },
        reviewerB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        consolidation: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    const reviewCommands = harness.dispatched.filter(
      (
        command,
      ): command is Extract<
        OrchestrationCommand,
        { type: "thread.create" | "thread.turn.start" }
      > => command.type === "thread.create" || command.type === "thread.turn.start",
    );

    expect(reviewCommands).not.toHaveLength(0);
    expect(
      reviewCommands
        .filter((command) => command.type === "thread.create")
        .every((command) => command.interactionMode === "default"),
    ).toBe(true);
    const reviewerTurns = reviewCommands.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    expect(reviewerTurns.every((command) => command.interactionMode === "plan")).toBe(true);
    expect(
      reviewerTurns.every((command) => command.workflowExecutionProfile === "unattended-readonly"),
    ).toBe(true);
    expect(
      reviewerTurns.find((command) => command.provider === "claudeAgent")?.message.text,
    ).toContain("Prefer dedicated tools over shell commands");
    expect(reviewerTurns.find((command) => command.provider === "codex")?.message.text).toContain(
      "prefer `rg` and `rg --files`",
    );
    expect(reviewerTurns[0]?.message.text).toContain("file_path:line_number");
  });

  it("creates six reviewers and runs at most four of them at once", async () => {
    harness = await createHarness(makeReadModel({}));
    const reviewer = (model: string) => ({ provider: "codex" as const, model });
    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Six reviewers",
        reviewPrompt: "Review the implementation",
        reviewerA: reviewer("model-a"),
        reviewerB: reviewer("model-b"),
        additionalReviewers: ["c", "d", "e", "f"].map((id) => reviewer(`model-${id}`)),
        consolidation: reviewer("model-a"),
      }),
    );
    const threadCreates = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
        command.type === "thread.create",
    );
    expect(threadCreates.map((command) => command.title)).toEqual(
      ["A", "B", "C", "D", "E", "F"].map((label) => expect.stringContaining(`Reviewer ${label}`)),
    );
    const turns = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    expect(turns.map((command) => command.model)).toEqual([
      "model-a",
      "model-b",
      "model-c",
      "model-d",
    ]);
    const stored = lastWorkflowUpsert(harness.dispatched)?.workflow;
    expect(stored?.additionalReviewers?.map((entry) => entry.status)).toEqual([
      "running",
      "running",
      "pending",
      "pending",
    ]);
    // Each attempt is recorded, with its command id, before that command is dispatched.
    for (const turn of turns) {
      const turnIndex = harness.dispatched.indexOf(turn);
      const recordedBefore = harness.dispatched
        .slice(0, turnIndex)
        .some(
          (command) =>
            command.type === "project.code-review-workflow.upsert" &&
            [
              command.workflow.reviewerA,
              command.workflow.reviewerB,
              ...(command.workflow.additionalReviewers ?? []),
            ].some(
              (reviewer) =>
                reviewer.threadId === turn.threadId &&
                reviewer.status === "running" &&
                reviewer.dispatchCommandId === turn.commandId,
            ),
        );
      expect(recordedBefore, turn.threadId).toBe(true);
    }
  });

  it("rejects a seventh reviewer before creating anything", async () => {
    harness = await createHarness(makeReadModel({}));
    const reviewer = (model: string) => ({ provider: "codex" as const, model });
    await expect(
      Effect.runPromise(
        harness.service.createWorkflow({
          projectId: ProjectId.makeUnsafe("project-1"),
          title: "Too many reviewers",
          reviewPrompt: "Review the implementation",
          reviewerA: reviewer("model-a"),
          reviewerB: reviewer("model-b"),
          additionalReviewers: ["c", "d", "e", "f", "g"].map((id) => reviewer(`model-${id}`)),
          consolidation: reviewer("model-a"),
        }),
      ),
    ).rejects.toThrow("Code review workflows support up to 6 reviewers.");
    expect(harness.dispatched).toEqual([]);
  });

  it("deletes the persisted workflow if reviewer thread creation fails", async () => {
    harness = await createHarness(makeReadModel({}), {
      failDispatch: (command) =>
        command.type === "thread.create" && command.title === "Reviewer B"
          ? new Error("thread create failed")
          : undefined,
    });

    await expect(
      Effect.runPromise(
        harness.service.createWorkflow({
          projectId: ProjectId.makeUnsafe("project-1"),
          title: "Code Review",
          reviewPrompt: "Review the implementation",
          reviewerA: { provider: "codex", model: "gpt-5-codex" },
          reviewerB: { provider: "codex", model: "gpt-5-codex" },
          consolidation: { provider: "codex", model: "gpt-5-codex" },
        }),
      ),
    ).rejects.toThrow("thread create failed");

    expect(
      harness.dispatched.some((command) => command.type === "project.code-review-workflow.delete"),
    ).toBe(true);
  });

  it("creates a fallback-titled code review workflow immediately and upserts the generated title later", async () => {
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
        reviewPrompt: "  Review the workflow title automation.  ",
        branch: "main",
        titleGenerationModel: "custom/title-model",
        reviewerA: { provider: "codex", model: "gpt-5-codex" },
        reviewerB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        consolidation: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    const createCommand = activeHarness.dispatched.find(
      (
        command,
      ): command is Extract<
        OrchestrationCommand,
        { type: "project.code-review-workflow.create" }
      > => command.type === "project.code-review-workflow.create",
    );
    expect(workflowId).toBe(createCommand?.workflowId);
    expect(createCommand?.title).toBe("Branch: main");

    await waitFor(() => activeHarness.generateThreadTitle.mock.calls.length === 1);
    expect(activeHarness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      cwd: "/tmp/project",
      message: "Branch: main\n\n  Review the workflow title automation.  ",
      model: "custom/title-model",
    });
    expect(
      activeHarness.getSnapshot().codeReviewWorkflows.find((workflow) => workflow.id === workflowId)
        ?.title,
    ).toBe("Branch: main");

    generatedTitle.resolve({ title: "Review workflow title automation" });
    await activeHarness.drain();

    expect(
      activeHarness.getSnapshot().codeReviewWorkflows.find((workflow) => workflow.id === workflowId)
        ?.title,
    ).toBe("Review workflow title automation");
  });

  it("skips code review workflow title generation when a manual title is provided", async () => {
    harness = await createHarness(makeReadModel({}));

    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Manual code review title",
        reviewPrompt: "Review the workflow title automation",
        titleGenerationModel: "custom/title-model",
        reviewerA: { provider: "codex", model: "gpt-5-codex" },
        reviewerB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        consolidation: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    await harness.drain();
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    expect(
      harness.dispatched.find(
        (
          command,
        ): command is Extract<
          OrchestrationCommand,
          { type: "project.code-review-workflow.create" }
        > => command.type === "project.code-review-workflow.create",
      )?.title,
    ).toBe("Manual code review title");
  });

  it("does not upsert a generated code review title after the workflow is deleted", async () => {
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
        reviewPrompt: "Review workflow deletion races",
        reviewerA: { provider: "codex", model: "gpt-5-codex" },
        reviewerB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        consolidation: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    await waitFor(() => activeHarness.generateThreadTitle.mock.calls.length === 1);
    await Effect.runPromise(activeHarness.service.deleteWorkflow(workflowId));

    generatedTitle.resolve({ title: "Should not apply" });
    await activeHarness.drain();

    const workflow = activeHarness
      .getSnapshot()
      .codeReviewWorkflows.find((entry) => entry.id === workflowId);
    expect(workflow?.deletedAt).not.toBeNull();
    expect(workflow?.title).toBe("Review workflow deletion races");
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
        reviewPrompt: "Review code review workflow title archive races",
        reviewerA: { provider: "codex", model: "gpt-5-codex" },
        reviewerB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
        consolidation: { provider: "codex", model: "gpt-5-codex" },
      }),
    );

    await waitFor(() => activeHarness.generateThreadTitle.mock.calls.length === 1);
    await Effect.runPromise(activeHarness.service.archiveWorkflow(workflowId));

    generatedTitle.resolve({ title: "Archived code review title still updates" });
    await activeHarness.drain();

    const workflow = activeHarness
      .getSnapshot()
      .codeReviewWorkflows.find((entry) => entry.id === workflowId);
    expect(workflow?.archivedAt).not.toBeNull();
    expect(workflow?.title).toBe("Archived code review title still updates");
  });

  it("archives and unarchives code review workflows without deleting them", async () => {
    const workflow = makeWorkflow();
    harness = await createHarness(makeReadModel({ workflow }));

    await Effect.runPromise(harness.service.archiveWorkflow(workflow.id));

    const archivedWorkflow = harness
      .getSnapshot()
      .codeReviewWorkflows.find((entry) => entry.id === workflow.id);
    expect(archivedWorkflow?.archivedAt).not.toBeNull();
    expect(archivedWorkflow?.deletedAt).toBeNull();

    await Effect.runPromise(harness.service.unarchiveWorkflow(workflow.id));

    const unarchivedWorkflow = harness
      .getSnapshot()
      .codeReviewWorkflows.find((entry) => entry.id === workflow.id);
    expect(unarchivedWorkflow?.archivedAt).toBeNull();
    expect(unarchivedWorkflow?.deletedAt).toBeNull();
  });

  it("accepts repeated archive and restore requests", async () => {
    const archivedWorkflow = makeWorkflow({ archivedAt: NOW });
    harness = await createHarness(makeReadModel({ workflow: archivedWorkflow }));

    await expect(
      Effect.runPromise(harness.service.archiveWorkflow(archivedWorkflow.id)),
    ).resolves.toBeUndefined();

    const activeWorkflow = makeWorkflow({
      id: CodeReviewWorkflowId.makeUnsafe("workflow-2"),
    });
    harness = await createHarness(makeReadModel({ workflow: activeWorkflow }));

    await expect(
      Effect.runPromise(harness.service.unarchiveWorkflow(activeWorkflow.id)),
    ).resolves.toBeUndefined();
  });

  it("keeps archived workflows paused on service start", async () => {
    const workflow = makeWorkflow({ archivedAt: NOW });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: workflow.reviewerA.threadId }),
          makeThread({ id: workflow.reviewerB.threadId }),
        ],
      }),
    );

    await harness.start();

    const turnStarts = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );

    expect(turnStarts).toHaveLength(0);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("pending");
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.archivedAt).toBe(NOW);
  });

  it.each(["startup", "restore"])(
    "starts pending reviewers during %s reconciliation",
    async (mode) => {
      const workflow = makeWorkflow();
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            makeThread({ id: workflow.reviewerA.threadId }),
            makeThread({ id: workflow.reviewerB.threadId }),
          ],
        }),
      );

      if (mode === "restore") {
        await Effect.runPromise(harness.service.archiveWorkflow(workflow.id));
        await Promise.all([
          Effect.runPromise(harness.service.unarchiveWorkflow(workflow.id)),
          Effect.runPromise(harness.service.unarchiveWorkflow(workflow.id)),
        ]);
      } else await harness.start();

      const turnStarts = harness.dispatched.filter(
        (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
          command.type === "thread.turn.start",
      );
      const lastUpsert = harness.dispatched
        .toReversed()
        .find(
          (
            command,
          ): command is Extract<
            OrchestrationCommand,
            { type: "project.code-review-workflow.upsert" }
          > => command.type === "project.code-review-workflow.upsert",
        );

      expect(turnStarts).toHaveLength(2);
      expect(lastUpsert?.workflow.reviewerA.status).toBe("running");
      expect(lastUpsert?.workflow.reviewerB.status).toBe("running");
    },
  );

  it("does not complete reviewers from diff capture while the latest turn is still running", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "running",
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("turn-review-a"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-review-old"),
                role: "assistant",
                text: "Old reviewer finding",
                turnId: TurnId.makeUnsafe("older-turn"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    await harness.emit(
      makeEvent("thread.turn-diff-completed", {
        threadId: workflow.reviewerA.threadId,
        turnId: TurnId.makeUnsafe("turn-review-a"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("checkpoint-review-a"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
        completedAt: NOW,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    ).toBe(false);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.reviewerA.status).toBe("running");
  });

  it("starts consolidation exactly once after a reviewer reaches a final ready state", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "running",
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("turn-review-a"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "ready",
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
                text: "Reviewer A finding",
                turnId: null,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    const readyEvent = makeEvent("thread.session-set", {
      threadId: workflow.reviewerA.threadId,
      session: {
        threadId: workflow.reviewerA.threadId,
        status: "ready",
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: NOW,
      },
    });

    await harness.emit(readyEvent);

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    );

    await harness.emit(readyEvent);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const consolidationCreates = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
        command.type === "thread.create" && command.title === "Review Merge",
    );

    expect(consolidationCreates).toHaveLength(1);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.consolidation.status).toBe("running");
  });

  it("starts consolidation when the final reviewer output is reasoning-only", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "running",
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("turn-review-a"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "ready",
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
                text: "",
                reasoningText: "Reasoning-only reviewer finding",
                turnId: null,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: workflow.reviewerA.threadId,
        session: {
          threadId: workflow.reviewerA.threadId,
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
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    );

    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" &&
          command.message.text.includes("Reasoning-only reviewer finding"),
      ),
    ).toBe(true);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.consolidation.status).toBe("running");
  });

  it("starts consolidation from a ready reviewer session without querying the projection snapshot", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "running",
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("turn-review-a"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "ready",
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
                text: "Reviewer A finding",
                turnId: null,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    const projectionSnapshotCallsBefore = harness.getProjectionSnapshotCallCount();
    harness.failProjectionSnapshots();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: workflow.reviewerA.threadId,
        session: {
          threadId: workflow.reviewerA.threadId,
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
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.consolidation.status).toBe("running");
    expect(harness.getProjectionSnapshotCallCount()).toBe(projectionSnapshotCallsBefore);
  });

  it("completes consolidation from a ready session without querying the projection snapshot", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-a"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-b"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
      },
      consolidation: {
        ...makeWorkflow().consolidation,
        threadId: ThreadId.makeUnsafe("review-merge"),
        status: "running",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.consolidation.threadId!,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-merge"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: workflow.consolidation.threadId!,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("turn-merge"),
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
            id: workflow.consolidation.threadId!,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-merge"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-merge"),
            },
            session: {
              threadId: workflow.consolidation.threadId!,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: NOW,
            },
            messages: [
              {
                id: MessageId.makeUnsafe("assistant-merge"),
                role: "assistant",
                text: "Merged review findings",
                turnId: TurnId.makeUnsafe("turn-merge"),
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
        ],
      }),
    );

    const projectionSnapshotCallsBefore = harness.getProjectionSnapshotCallCount();
    harness.failProjectionSnapshots();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: workflow.consolidation.threadId!,
        session: {
          threadId: workflow.consolidation.threadId!,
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
      () => lastWorkflowUpsert(harness!.dispatched)?.workflow.consolidation.status === "completed",
    );

    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.consolidation.status).toBe("completed");
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.consolidation.pinnedTurnId).toEqual(
      TurnId.makeUnsafe("turn-merge"),
    );
    expect(
      lastWorkflowUpsert(harness.dispatched)?.workflow.consolidation.pinnedAssistantMessageId,
    ).toEqual(MessageId.makeUnsafe("assistant-merge"));
    expect(harness.getProjectionSnapshotCallCount()).toBe(projectionSnapshotCallsBefore);
  });

  it("reconciles finished reviewer threads on service start", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "running",
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "ready",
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
                text: "Reviewer A finding",
                turnId: null,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    );

    const consolidationCreates = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
        command.type === "thread.create" && command.title === "Review Merge",
    );

    expect(consolidationCreates).toHaveLength(1);
    expect(lastWorkflowUpsert(harness.dispatched)?.workflow.consolidation.status).toBe("running");
  });

  it("processes reviewer completion events for archived workflows", async () => {
    const workflow = makeWorkflow({
      archivedAt: NOW,
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "running",
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.makeUnsafe("turn-review-a"),
              lastError: null,
              updatedAt: NOW,
            },
            messages: [],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    harness.setSnapshot(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-a"),
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "ready",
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
                text: "Reviewer A finding",
                turnId: null,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
          }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-review-b"),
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
                text: "Reviewer B finding",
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

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: workflow.reviewerA.threadId,
        session: {
          threadId: workflow.reviewerA.threadId,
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
      () => harness!.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status === "completed",
    );
    expect(harness.dispatched.some((command) => command.type === "thread.create")).toBe(false);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.consolidation.status).toBe("not_started");
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.archivedAt).toBe(NOW);
  });

  it("rejects retryWorkflow for archived workflows", async () => {
    const workflow = makeWorkflow({
      archivedAt: NOW,
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer failed.",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: TurnId.makeUnsafe("newer-active-reviewer"),
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
          }),
        ],
      }),
    );

    await expect(
      Effect.runPromise(
        harness.service.retryWorkflow({
          workflowId: workflow.id,
          scope: "failed",
        }),
      ),
    ).rejects.toThrow("Restore the workflow");

    expect(harness.dispatched.some((command) => command.type === "thread.turn.start")).toBe(false);
  });

  it("preserves both reviewer reconciliation errors in the final upsert", async () => {
    const workflow = makeWorkflow({
      reviewerA: { ...makeWorkflow().reviewerA, status: "running" },
      reviewerB: { ...makeWorkflow().reviewerB, status: "running" },
    });
    harness = await createHarness(makeReadModel({ workflow, threads: [] }));

    await harness.start();

    const lastUpsert = harness.dispatched
      .toReversed()
      .find(
        (
          command,
        ): command is Extract<
          OrchestrationCommand,
          { type: "project.code-review-workflow.upsert" }
        > => command.type === "project.code-review-workflow.upsert",
      );

    expect(lastUpsert?.workflow.reviewerA.status).toBe("error");
    expect(lastUpsert?.workflow.reviewerB.status).toBe("error");
  });

  it("heals archived reviewer evidence without starting consolidation", async () => {
    const workflow = makeWorkflow({
      archivedAt: ERROR_AT,
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A disconnected",
        updatedAt: ERROR_AT,
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "error",
        error: "Reviewer B disconnected",
        updatedAt: ERROR_AT,
      },
    });
    const reviewerAThread = makeCompletedThread({
      threadId: workflow.reviewerA.threadId,
      suffix: "review-a-late",
    });
    const reviewerBThread = makeCompletedThread({
      threadId: workflow.reviewerB.threadId,
      suffix: "review-b-late",
    });
    harness = await createHarness(
      makeReadModel({ workflow, threads: [reviewerAThread, reviewerBThread] }),
    );

    await harness.start();
    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: workflow.reviewerA.threadId,
        session: reviewerAThread.session!,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    const recovered = harness.getSnapshot().codeReviewWorkflows[0]!;
    expect(recovered.reviewerA).toMatchObject({
      status: "completed",
      error: null,
      pinnedTurnId: TurnId.makeUnsafe("turn-review-a-late"),
    });
    expect(recovered.reviewerB).toMatchObject({
      status: "completed",
      error: null,
      pinnedTurnId: TurnId.makeUnsafe("turn-review-b-late"),
    });
    expect(recovered.archivedAt).toBe(ERROR_AT);
    expect(
      harness.dispatched.filter(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    ).toHaveLength(0);
  });

  it("partially heals newer evidence while preserving an error with only older evidence", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A disconnected",
        updatedAt: ERROR_AT,
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "error",
        error: "Original Reviewer B failure",
        updatedAt: ERROR_AT,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeCompletedThread({
            threadId: workflow.reviewerA.threadId,
            suffix: "review-a-newer",
          }),
          makeCompletedThread({
            threadId: workflow.reviewerB.threadId,
            suffix: "review-b-older",
            completedAt: NOW,
          }),
        ],
      }),
    );

    await harness.start();

    const recovered = harness.getSnapshot().codeReviewWorkflows[0]!;
    expect(recovered.reviewerA.status).toBe("completed");
    expect(recovered.reviewerB).toMatchObject({
      status: "error",
      error: "Original Reviewer B failure",
      pinnedTurnId: null,
    });
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    ).toBe(false);
  });

  it("heals a newer consolidation completion without starting another merge", async () => {
    const workflow = makeWorkflow({
      archivedAt: ERROR_AT,
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-a"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-b"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
      },
      consolidation: {
        ...makeWorkflow().consolidation,
        threadId: ThreadId.makeUnsafe("review-merge"),
        status: "error",
        error: "Merge connection reset",
        updatedAt: ERROR_AT,
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeCompletedThread({
            threadId: workflow.consolidation.threadId!,
            suffix: "merge-late",
            text: "Merged findings",
          }),
        ],
      }),
    );

    await harness.start();

    const recovered = harness.getSnapshot().codeReviewWorkflows[0]!;
    expect(recovered.consolidation).toMatchObject({
      status: "completed",
      error: null,
      pinnedTurnId: TurnId.makeUnsafe("turn-merge-late"),
      pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-merge-late"),
    });
    expect(recovered.archivedAt).toBe(ERROR_AT);
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    ).toBe(false);
  });

  it.each(["startup", "restore"])(
    "resumes a persisted pending consolidation after %s",
    async (mode) => {
      const reviewerAThread = makeCompletedThread({
        threadId: ThreadId.makeUnsafe("reviewer-a"),
        suffix: "review-a",
      });
      const reviewerBThread = makeCompletedThread({
        threadId: ThreadId.makeUnsafe("reviewer-b"),
        suffix: "review-b",
      });
      const workflow = makeWorkflow({
        reviewerA: {
          ...makeWorkflow().reviewerA,
          status: "completed",
          pinnedTurnId: reviewerAThread.latestTurn!.turnId,
          pinnedAssistantMessageId: reviewerAThread.latestTurn!.assistantMessageId,
        },
        reviewerB: {
          ...makeWorkflow().reviewerB,
          status: "completed",
          pinnedTurnId: reviewerBThread.latestTurn!.turnId,
          pinnedAssistantMessageId: reviewerBThread.latestTurn!.assistantMessageId,
        },
        consolidation: {
          ...makeWorkflow().consolidation,
          status: "pending_start",
        },
      });
      harness = await createHarness(
        makeReadModel({ workflow, threads: [reviewerAThread, reviewerBThread] }),
      );

      if (mode === "restore") {
        await Effect.runPromise(harness.service.archiveWorkflow(workflow.id));
        await Promise.all([
          Effect.runPromise(harness.service.unarchiveWorkflow(workflow.id)),
          Effect.runPromise(harness.service.unarchiveWorkflow(workflow.id)),
        ]);
      } else await harness.start();

      expect(
        harness.dispatched.filter(
          (command) => command.type === "thread.create" && command.title === "Review Merge",
        ),
      ).toHaveLength(1);
      expect(harness.getSnapshot().codeReviewWorkflows[0]?.consolidation.status).toBe("running");
    },
  );

  it.each([
    {
      name: "the plan when it is longer than the final message",
      message: "The client captured your proposed plan.",
      plan: "# Review\n\nFull report submitted as a plan with every finding.",
      expected: "Full report submitted as a plan",
      unexpected: "The client captured your proposed plan.",
    },
    {
      name: "the plan when only the summary's reasoning is longer than it",
      message: "Summary of the submitted plan.",
      reasoningText: "Long reasoning before the summary. ".repeat(10),
      plan: "# Review\n\nFull report submitted as a plan with every finding.",
      expected: "Full report submitted as a plan",
      unexpected: "Summary of the submitted plan.",
    },
    {
      name: "the final message when it is longer than the plan",
      message: "Full report written as the final message with every finding.",
      plan: "Short plan",
      expected: "Full report written as the final message",
      unexpected: "Short plan",
    },
    {
      name: "the final message when the longer plan belongs to another turn",
      message: "Report from the retried reviewer turn.",
      plan: "# Review\n\nStale report submitted as a plan by an earlier attempt.",
      planTurnId: "turn-review-a-failed",
      expected: "Report from the retried reviewer turn.",
      unexpected: "Stale report",
    },
  ])("consolidates $name for a reviewer turn", async (row) => {
    const { message, plan, expected, unexpected } = row;
    const completed = makeCompletedThread({
      threadId: ThreadId.makeUnsafe("reviewer-a"),
      suffix: "review-a",
      text: message,
    });
    const reviewerAThread = {
      ...completed,
      messages: completed.messages.map((entry) =>
        "reasoningText" in row ? { ...entry, reasoningText: row.reasoningText } : entry,
      ),
      proposedPlans: [
        {
          id: OrchestrationProposedPlanId.makeUnsafe("plan-review-a"),
          turnId: TurnId.makeUnsafe("planTurnId" in row ? row.planTurnId : "turn-review-a"),
          planMarkdown: plan,
          implementedAt: null,
          implementationThreadId: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
    };
    const reviewerBThread = makeCompletedThread({
      threadId: ThreadId.makeUnsafe("reviewer-b"),
      suffix: "review-b",
    });
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "completed",
        pinnedTurnId: reviewerAThread.latestTurn!.turnId,
        pinnedAssistantMessageId: reviewerAThread.latestTurn!.assistantMessageId,
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: reviewerBThread.latestTurn!.turnId,
        pinnedAssistantMessageId: reviewerBThread.latestTurn!.assistantMessageId,
      },
      consolidation: {
        ...makeWorkflow().consolidation,
        status: "pending_start",
      },
    });
    harness = await createHarness(
      makeReadModel({ workflow, threads: [reviewerAThread, reviewerBThread] }),
    );

    await harness.start();

    const consolidationTurn = harness.dispatched.find(
      (command) =>
        command.type === "thread.turn.start" && command.message.text.includes("review-b findings"),
    );
    expect(
      consolidationTurn?.type === "thread.turn.start" && consolidationTurn.message.text,
    ).toEqual(expect.stringContaining(expected));
    expect(
      consolidationTurn?.type === "thread.turn.start" && consolidationTurn.message.text,
    ).not.toContain(unexpected);
  });

  it("reuses a persisted consolidation thread when resuming pending start", async () => {
    const consolidationThreadId = ThreadId.makeUnsafe("persisted-review-merge");
    const reviewerAThread = makeCompletedThread({
      threadId: ThreadId.makeUnsafe("reviewer-a"),
      suffix: "review-a",
    });
    const reviewerBThread = makeCompletedThread({
      threadId: ThreadId.makeUnsafe("reviewer-b"),
      suffix: "review-b",
    });
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "completed",
        pinnedTurnId: reviewerAThread.latestTurn!.turnId,
        pinnedAssistantMessageId: reviewerAThread.latestTurn!.assistantMessageId,
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: reviewerBThread.latestTurn!.turnId,
        pinnedAssistantMessageId: reviewerBThread.latestTurn!.assistantMessageId,
      },
      consolidation: {
        ...makeWorkflow().consolidation,
        threadId: consolidationThreadId,
        status: "pending_start",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [reviewerAThread, reviewerBThread, makeThread({ id: consolidationThreadId })],
      }),
    );

    await harness.start();

    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    ).toBe(false);
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" && command.threadId === consolidationThreadId,
      ),
    ).toBe(true);
  });

  it("marks a crash-window running consolidation retryable when no turn or delivery exists", async () => {
    const consolidationThreadId = ThreadId.makeUnsafe("review-merge-without-turn");
    const workflow = makeWorkflow({
      reviewerA: { ...makeWorkflow().reviewerA, status: "completed" },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
      consolidation: {
        ...makeWorkflow().consolidation,
        threadId: consolidationThreadId,
        status: "running",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: consolidationThreadId,
            session: {
              threadId: consolidationThreadId,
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
      { providerTurnDeliveryWorker: makeDeliveryWorker() },
    );

    await harness.start();

    expect(harness.getSnapshot().codeReviewWorkflows[0]?.consolidation).toMatchObject({
      status: "error",
      error: "Consolidation had no active or recoverable turn during reconciliation.",
    });
  });

  it("ignores stale session errors for completed reviewer and consolidation stages", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-a"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-b"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
      },
      consolidation: {
        ...makeWorkflow().consolidation,
        threadId: ThreadId.makeUnsafe("review-merge"),
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-merge"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-merge"),
      },
    });
    harness = await createHarness(makeReadModel({ workflow }));
    await harness.start();

    for (const threadId of [workflow.reviewerA.threadId, workflow.consolidation.threadId!]) {
      await harness.emit(
        makeEvent("thread.session-set", {
          threadId,
          session: {
            threadId,
            status: "error",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: "Late stale failure",
            updatedAt: AFTER_ERROR,
          },
        }),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    const unchanged = harness.getSnapshot().codeReviewWorkflows[0]!;
    expect(unchanged.reviewerA).toMatchObject({ status: "completed", error: null });
    expect(unchanged.consolidation).toMatchObject({ status: "completed", error: null });
  });

  it("does not restart failed consolidation on a completed reviewer ready event", async () => {
    const reviewerAThread = makeCompletedThread({
      threadId: ThreadId.makeUnsafe("reviewer-a"),
      suffix: "review-a",
    });
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "completed",
        pinnedTurnId: reviewerAThread.latestTurn!.turnId,
        pinnedAssistantMessageId: reviewerAThread.latestTurn!.assistantMessageId,
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-b"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
      },
      consolidation: {
        ...makeWorkflow().consolidation,
        status: "error",
        error: "Merge prompt exceeded the provider limit.",
        updatedAt: ERROR_AT,
      },
    });
    harness = await createHarness(makeReadModel({ workflow, threads: [reviewerAThread] }));
    await harness.start();

    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: workflow.reviewerA.threadId,
        session: reviewerAThread.session!,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    ).toBe(false);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.consolidation).toMatchObject({
      status: "error",
      error: "Merge prompt exceeded the provider limit.",
    });
  });

  it("consumes completed reviewer output during manual retry instead of dispatching a duplicate", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A disconnected",
        updatedAt: ERROR_AT,
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-b"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeCompletedThread({
            threadId: workflow.reviewerA.threadId,
            suffix: "review-a-manual",
          }),
          makeCompletedThread({
            threadId: workflow.reviewerB.threadId,
            suffix: "review-b",
          }),
        ],
      }),
    );

    const result = await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );

    expect(result).toEqual({ status: "started" });
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" && command.threadId === workflow.reviewerA.threadId,
      ),
    ).toBe(false);
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    ).toBe(true);
  });

  it("adopts a newer active reviewer turn without dispatching or rechecking delivery", async () => {
    const activeTurnId = TurnId.makeUnsafe("turn-review-a-active");
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A failed",
        updatedAt: ERROR_AT,
      },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
    });
    const recheck = vi.fn<ProviderTurnDeliveryWorkerShape["recheck"]>(() => Effect.succeed(null));
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: activeTurnId,
              state: "running",
              requestedAt: AFTER_ERROR,
              startedAt: AFTER_ERROR,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: workflow.reviewerA.threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId,
              lastError: null,
              updatedAt: AFTER_ERROR,
            },
          }),
        ],
      }),
      { providerTurnDeliveryWorker: makeDeliveryWorker({ recheck }) },
    );

    await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );

    expect(recheck).not.toHaveBeenCalled();
    expect(harness.dispatched.some((command) => command.type === "thread.turn.start")).toBe(false);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("running");
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.archivedAt).toBeNull();
  });

  it("dispatches a persisted pending reviewer while preserving an active sibling", async () => {
    const reviewerBActiveTurn = TurnId.makeUnsafe("turn-review-b-active");
    const workflow = makeWorkflow({
      reviewerA: { ...makeWorkflow().reviewerA, status: "pending" },
      reviewerB: { ...makeWorkflow().reviewerB, status: "running" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: workflow.reviewerA.threadId }),
          makeThread({
            id: workflow.reviewerB.threadId,
            latestTurn: {
              turnId: reviewerBActiveTurn,
              state: "running",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              threadId: workflow.reviewerB.threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: reviewerBActiveTurn,
              lastError: null,
              updatedAt: NOW,
            },
          }),
        ],
      }),
    );

    const result = await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );

    expect(result).toEqual({ status: "started" });
    expect(
      harness.dispatched.filter(
        (command) =>
          command.type === "thread.turn.start" && command.threadId === workflow.reviewerA.threadId,
      ),
    ).toHaveLength(1);
    expect(
      harness.dispatched.filter(
        (command) =>
          command.type === "thread.turn.start" && command.threadId === workflow.reviewerB.threadId,
      ),
    ).toHaveLength(0);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("running");
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerB.status).toBe("running");
  });

  it("does not overwrite newer workflow state after a slow delivery recheck", async () => {
    const workflow = makeWorkflow({
      totalCostUsd: 1,
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A failed",
        updatedAt: ERROR_AT,
      },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
    });
    const recheckStarted = Promise.withResolvers<void>();
    const recheckResult = Promise.withResolvers<ProviderTurnDelivery | null>();
    const recheck = vi.fn<ProviderTurnDeliveryWorkerShape["recheck"]>(() =>
      Effect.promise(() => {
        recheckStarted.resolve();
        return recheckResult.promise;
      }),
    );
    harness = await createHarness(makeReadModel({ workflow }), {
      providerTurnDeliveryWorker: makeDeliveryWorker({ recheck }),
    });

    const retry = Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );
    await recheckStarted.promise;
    const completedWorkflow: CodeReviewWorkflow = {
      ...workflow,
      totalCostUsd: 4,
      reviewerA: {
        ...workflow.reviewerA,
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-a-newer"),
        pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-a-newer"),
        error: null,
        updatedAt: AFTER_ERROR,
      },
      updatedAt: AFTER_ERROR,
    };
    harness.setSnapshot({
      ...harness.getSnapshot(),
      codeReviewWorkflows: [completedWorkflow],
      updatedAt: AFTER_ERROR,
    });
    recheckResult.resolve(makeProviderTurnDelivery(workflow.reviewerA.threadId, "pending"));

    await expect(retry).resolves.toEqual({ status: "started" });
    expect(harness.getSnapshot().codeReviewWorkflows[0]).toMatchObject({
      totalCostUsd: 4,
      reviewerA: {
        status: "completed",
        pinnedTurnId: TurnId.makeUnsafe("turn-review-a-newer"),
      },
    });
  });

  for (const deliveryState of ["pending", "sending"] as const) {
    it(`reuses a ${deliveryState} reviewer delivery without dispatching another turn`, async () => {
      const workflow = makeWorkflow({
        reviewerA: {
          ...makeWorkflow().reviewerA,
          status: "error",
          error: "Reviewer A failed",
          updatedAt: ERROR_AT,
        },
        reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
      });
      const recheck = vi.fn<ProviderTurnDeliveryWorkerShape["recheck"]>(() =>
        Effect.succeed(makeProviderTurnDelivery(workflow.reviewerA.threadId, deliveryState)),
      );
      harness = await createHarness(makeReadModel({ workflow }), {
        providerTurnDeliveryWorker: makeDeliveryWorker({ recheck }),
      });

      await Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
      );

      expect(recheck).toHaveBeenCalledWith(workflow.reviewerA.threadId, undefined);
      expect(harness.dispatched.some((command) => command.type === "thread.turn.start")).toBe(
        false,
      );
      expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("running");
    });
  }

  it("reuses a correlated accepted delivery that has not reached the projection yet", async () => {
    const oldTurnId = TurnId.makeUnsafe("turn-review-a-old");
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A failed",
        updatedAt: ERROR_AT,
      },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
    });
    const accepted = makeProviderTurnDelivery(workflow.reviewerA.threadId, "accepted", {
      providerTurnId: TurnId.makeUnsafe("turn-review-a-accepted"),
      preSendTurnIds: [oldTurnId],
      errorCode: null,
      errorDetail: null,
      certainty: null,
    });
    const oldThread = makeCompletedThread({
      threadId: workflow.reviewerA.threadId,
      suffix: "review-a-old",
      completedAt: NOW,
    });
    harness = await createHarness(makeReadModel({ workflow, threads: [oldThread] }), {
      providerTurnDeliveryWorker: makeDeliveryWorker({
        recheck: () => Effect.succeed(accepted),
      }),
    });

    await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );

    expect(harness.dispatched.some((command) => command.type === "thread.turn.start")).toBe(false);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("running");
  });

  it("dispatches fresh work for an accepted delivery tied to the stale failed turn", async () => {
    const failedTurnId = TurnId.makeUnsafe("turn-review-a-failed");
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A failed",
        updatedAt: ERROR_AT,
      },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
    });
    const accepted = makeProviderTurnDelivery(workflow.reviewerA.threadId, "accepted", {
      providerTurnId: failedTurnId,
      errorCode: null,
      errorDetail: null,
      certainty: null,
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({
            id: workflow.reviewerA.threadId,
            latestTurn: {
              turnId: failedTurnId,
              state: "error",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: ERROR_AT,
              assistantMessageId: null,
            },
          }),
        ],
      }),
      {
        providerTurnDeliveryWorker: makeDeliveryWorker({
          recheck: () => Effect.succeed(accepted),
        }),
      },
    );

    await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );

    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" && command.threadId === workflow.reviewerA.threadId,
      ),
    ).toBe(true);
  });

  it("requeues rejected delivery and requires confirmation for ambiguous delivery", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A failed",
        updatedAt: ERROR_AT,
      },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
    });
    const retryDelivery = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(({ threadId }) =>
      Effect.succeed(makeProviderTurnDelivery(threadId, "pending")),
    );
    const ambiguous = makeProviderTurnDelivery(workflow.reviewerA.threadId, "ambiguous");
    harness = await createHarness(makeReadModel({ workflow }), {
      providerTurnDeliveryWorker: makeDeliveryWorker({
        recheck: () => Effect.succeed(ambiguous),
        retry: retryDelivery,
      }),
    });

    const confirmation = await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );
    expect(confirmation).toEqual({
      status: "confirmation_required",
      threadIds: [workflow.reviewerA.threadId],
    });
    expect(retryDelivery).not.toHaveBeenCalled();
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("error");

    await Effect.runPromise(
      harness.service.retryWorkflow({
        workflowId: workflow.id,
        scope: "failed",
        allowPossibleDuplicate: true,
      }),
    );
    expect(retryDelivery).toHaveBeenCalledWith({
      threadId: workflow.reviewerA.threadId,
      allowPossibleDuplicate: true,
    });
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("running");
  });

  it("requeues a rejected consolidation delivery on the existing thread", async () => {
    const consolidationThreadId = ThreadId.makeUnsafe("review-merge");
    const workflow = makeWorkflow({
      reviewerA: { ...makeWorkflow().reviewerA, status: "completed" },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
      consolidation: {
        ...makeWorkflow().consolidation,
        threadId: consolidationThreadId,
        status: "error",
        error: "Merge failed",
        updatedAt: ERROR_AT,
      },
    });
    const retryDelivery = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(({ threadId }) =>
      Effect.succeed(makeProviderTurnDelivery(threadId, "pending")),
    );
    harness = await createHarness(makeReadModel({ workflow }), {
      providerTurnDeliveryWorker: makeDeliveryWorker({
        recheck: () => Effect.succeed(makeProviderTurnDelivery(consolidationThreadId, "rejected")),
        retry: retryDelivery,
      }),
    });

    await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "consolidation" }),
    );

    expect(retryDelivery).toHaveBeenCalledWith({
      threadId: consolidationThreadId,
      allowPossibleDuplicate: false,
    });
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    ).toBe(false);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.consolidation).toMatchObject({
      threadId: consolidationThreadId,
      status: "running",
    });
  });

  it("re-marks consolidation as retryable when a fresh merge dispatch fails", async () => {
    const reviewerAThread = makeCompletedThread({
      threadId: ThreadId.makeUnsafe("reviewer-a"),
      suffix: "review-a",
    });
    const reviewerBThread = makeCompletedThread({
      threadId: ThreadId.makeUnsafe("reviewer-b"),
      suffix: "review-b",
    });
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "completed",
        pinnedTurnId: reviewerAThread.latestTurn!.turnId,
        pinnedAssistantMessageId: reviewerAThread.latestTurn!.assistantMessageId,
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: reviewerBThread.latestTurn!.turnId,
        pinnedAssistantMessageId: reviewerBThread.latestTurn!.assistantMessageId,
      },
      consolidation: {
        ...makeWorkflow().consolidation,
        threadId: ThreadId.makeUnsafe("failed-merge"),
        status: "error",
        error: "Original merge failure",
        updatedAt: ERROR_AT,
      },
    });
    harness = await createHarness(
      makeReadModel({ workflow, threads: [reviewerAThread, reviewerBThread] }),
      {
        failDispatch: (command) =>
          command.type === "thread.turn.start"
            ? new Error("Merge dispatch unavailable")
            : undefined,
      },
    );

    await expect(
      Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, scope: "consolidation" }),
      ),
    ).rejects.toThrow("Merge dispatch unavailable");

    expect(harness.getSnapshot().codeReviewWorkflows[0]?.consolidation).toMatchObject({
      status: "error",
      error: "Merge dispatch unavailable",
    });
  });

  it("checks the budget before starting consolidation without an existing retry target", async () => {
    const workflow = makeWorkflow({
      totalCostUsd: 1,
      maxCostUsd: 1,
      reviewerA: { ...makeWorkflow().reviewerA, status: "completed" },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
      consolidation: {
        ...makeWorkflow().consolidation,
        status: "not_started",
      },
    });
    harness = await createHarness(makeReadModel({ workflow }));

    await expect(
      Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
      ),
    ).rejects.toThrow("Workflow cost limit reached");

    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" || command.type === "thread.turn.start",
      ),
    ).toBe(false);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.consolidation).toMatchObject({
      status: "not_started",
      threadId: null,
      error: null,
    });
  });

  it("keeps failed reviewer state when budget, delivery recheck, or dispatch fails", async () => {
    const workflow = makeWorkflow({
      totalCostUsd: 1,
      maxCostUsd: 1,
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Original reviewer failure",
        updatedAt: ERROR_AT,
      },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
    });
    harness = await createHarness(makeReadModel({ workflow }));

    await expect(
      Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
      ),
    ).rejects.toThrow("Workflow cost limit reached");
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA).toMatchObject({
      status: "error",
      error: "Original reviewer failure",
    });

    await harness.dispose();
    harness = await createHarness(makeReadModel({ workflow }), {
      providerTurnDeliveryWorker: makeDeliveryWorker({
        recheck: () => Effect.fail(new Error("Provider disconnected")),
      }),
    });
    await expect(
      Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
      ),
    ).rejects.toThrow("Could not verify provider delivery");
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("error");

    await harness.dispose();
    harness = await createHarness(makeReadModel({ workflow: { ...workflow, maxCostUsd: null } }), {
      failDispatch: (command) =>
        command.type === "thread.turn.start" ? new Error("Dispatch unavailable") : undefined,
    });
    await expect(
      Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
      ),
    ).rejects.toThrow("Dispatch unavailable");
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA).toMatchObject({
      status: "error",
      error: "Original reviewer failure",
    });
  });

  it("starts the event stream even when reconciliation hits a workflow failure", async () => {
    const workflow = makeWorkflow({
      reviewerA: { ...makeWorkflow().reviewerA, status: "running" },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
    });
    let failed = false;
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [],
      }),
      {
        failDispatch: (command) => {
          if (!failed && command.type === "project.code-review-workflow.upsert") {
            failed = true;
            return new Error("reconcile upsert failed");
          }
          return undefined;
        },
      },
    );

    await harness.start();
    await harness.emit(
      makeEvent("thread.session-set", {
        threadId: workflow.reviewerA.threadId,
        session: {
          threadId: workflow.reviewerA.threadId,
          status: "error",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "Reviewer failed after startup",
          updatedAt: NOW,
        },
      }),
    );

    await waitFor(() =>
      harness!.dispatched.some(
        (command) =>
          command.type === "project.code-review-workflow.upsert" &&
          command.workflow.reviewerA.error === "Reviewer failed after startup",
      ),
    );
  });
});

describe("CodeReviewWorkflowService stage dispatch correlation", () => {
  let harness: Awaited<ReturnType<typeof createHarness>> | null = null;
  const DISPATCH_A = CommandId.makeUnsafe("dispatch-reviewer-a");

  afterEach(async () => {
    if (harness) {
      await harness.dispose();
    }
    harness = null;
  });

  function runningReviewerWorkflow(dispatchCommandId?: CommandId) {
    return makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "running",
        ...(dispatchCommandId ? { dispatchCommandId } : {}),
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: "turn-b",
        pinnedAssistantMessageId: "assistant-b",
      },
    });
  }

  function snapshotWithReviewerATurn(workflow: CodeReviewWorkflow, suffix: string) {
    return makeReadModel({
      workflow,
      threads: [
        makeCompletedThread({ threadId: workflow.reviewerA.threadId, suffix }),
        makeCompletedThread({ threadId: workflow.reviewerB.threadId, suffix: "b" }),
      ],
    });
  }

  function readyEvent(threadId: ThreadId) {
    return makeEvent("thread.session-set", {
      threadId,
      session: {
        threadId,
        status: "ready",
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: AFTER_ERROR,
      },
    });
  }

  function acceptedDelivery(threadId: ThreadId, turnId: string) {
    return makeProviderTurnDelivery(threadId, "accepted", {
      deliveryId: DISPATCH_A,
      commandId: DISPATCH_A,
      providerTurnId: TurnId.makeUnsafe(turnId),
      errorCode: null,
      errorDetail: null,
      certainty: null,
    });
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const reviewerACompletions = () =>
    harness!.dispatched.filter(
      (
        command,
      ): command is Extract<
        OrchestrationCommand,
        { type: "project.code-review-workflow.upsert" }
      > =>
        command.type === "project.code-review-workflow.upsert" &&
        command.workflow.reviewerA.status === "completed",
    );

  it("ignores a finished turn on the stage thread that its dispatch did not start", async () => {
    const workflow = runningReviewerWorkflow(DISPATCH_A);
    harness = await createHarness(snapshotWithReviewerATurn(workflow, "stale"), {
      getDeliveryByCommandId: (commandId) =>
        Effect.succeed(
          commandId === DISPATCH_A
            ? acceptedDelivery(workflow.reviewerA.threadId, "turn-own")
            : null,
        ),
    });
    await harness.start();
    await harness.emit(readyEvent(workflow.reviewerA.threadId));
    await settle();
    expect(reviewerACompletions()).toHaveLength(0);
    expect(harness.dispatched.some((command) => command.type === "thread.create")).toBe(false);

    harness.setSnapshot(
      snapshotWithReviewerATurn(harness.getSnapshot().codeReviewWorkflows[0]!, "own"),
    );
    await harness.emit(readyEvent(workflow.reviewerA.threadId));
    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    );

    expect(reviewerACompletions()[0]?.workflow.reviewerA.pinnedTurnId).toBe("turn-own");
    const mergeTurn = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    const consolidation = lastWorkflowUpsert(harness.dispatched)?.workflow.consolidation;
    expect(consolidation?.status).toBe("running");
    expect(consolidation?.dispatchCommandId).toBe(mergeTurn?.commandId);
  });

  it("keeps an interrupted consolidation failed when delivery acceptance arrives late", async () => {
    const threadId = ThreadId.makeUnsafe("consolidation");
    const base = runningReviewerWorkflow();
    const workflow = makeWorkflow({
      ...base,
      reviewerA: {
        ...base.reviewerA,
        status: "completed",
        pinnedTurnId: "turn-a",
        pinnedAssistantMessageId: "assistant-a",
      },
      consolidation: {
        ...base.consolidation,
        threadId,
        status: "running",
        dispatchCommandId: DISPATCH_A,
      },
    });
    const { thread } = stoppedWorkflowTurn(threadId, NOW);
    const outcomes = await Effect.runPromise(Queue.unbounded<ProviderTurnDeliveryOutcome>());
    harness = await createHarness(makeReadModel({}), {
      getDeliveryByCommandId: () =>
        Effect.succeed(acceptedDelivery(threadId, thread.latestTurn.turnId)),
      providerTurnDeliveryWorker: makeDeliveryWorker({ outcomes: Stream.fromQueue(outcomes) }),
    });
    await harness.start();
    const snapshot = snapshotWithReviewerATurn(workflow, "a");
    harness.setSnapshot({ ...snapshot, threads: [...snapshot.threads, makeThread(thread)] });
    await Effect.runPromise(
      Queue.offer(outcomes, {
        deliveryId: DISPATCH_A,
        commandId: DISPATCH_A,
        threadId,
        state: "accepted",
        detail: null,
      }),
    );
    const current = () => harness!.getSnapshot().codeReviewWorkflows[0]!.consolidation;
    await waitFor(
      () =>
        current().status !== "running" ||
        harness!.dispatched.some((c) => c.type === "thread.turn.start"),
    );
    expect(current().error).toContain("interrupted");
    expect(harness.dispatched.filter((c) => c.type === "thread.turn.start")).toHaveLength(0);
  });

  it("completes the stage when its delivery is accepted after the turn already finished", async () => {
    const workflow = runningReviewerWorkflow(DISPATCH_A);
    let delivery: ProviderTurnDelivery = makeProviderTurnDelivery(
      workflow.reviewerA.threadId,
      "sending",
      { deliveryId: DISPATCH_A, commandId: DISPATCH_A },
    );
    const outcomes = await Effect.runPromise(Queue.unbounded<ProviderTurnDeliveryOutcome>());
    harness = await createHarness(snapshotWithReviewerATurn(workflow, "own"), {
      getDeliveryByCommandId: () => Effect.succeed(delivery),
      providerTurnDeliveryWorker: makeDeliveryWorker({
        outcomes: Stream.fromQueue(outcomes),
        recheck: () => Effect.succeed(delivery),
      }),
    });
    await harness.start();
    await harness.emit(readyEvent(workflow.reviewerA.threadId));
    await settle();
    expect(reviewerACompletions()).toHaveLength(0);

    delivery = acceptedDelivery(workflow.reviewerA.threadId, "turn-own");
    await Effect.runPromise(
      Queue.offer(outcomes, {
        deliveryId: DISPATCH_A,
        commandId: DISPATCH_A,
        threadId: workflow.reviewerA.threadId,
        state: "accepted",
        detail: null,
      }),
    );
    await waitFor(() =>
      harness!.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    );
    expect(reviewerACompletions()[0]?.workflow.reviewerA.pinnedTurnId).toBe("turn-own");
  });

  it("attributes a turn that finished across a restart once startup recheck accepts the dispatch", async () => {
    const workflow = runningReviewerWorkflow(DISPATCH_A);
    let delivery: ProviderTurnDelivery = makeProviderTurnDelivery(
      workflow.reviewerA.threadId,
      "sending",
      { deliveryId: DISPATCH_A, commandId: DISPATCH_A },
    );
    const recheck = vi.fn<ProviderTurnDeliveryWorkerShape["recheck"]>((_threadId, deliveryId) =>
      Effect.sync(() => {
        if (deliveryId === DISPATCH_A) {
          delivery = acceptedDelivery(workflow.reviewerA.threadId, "turn-own");
        }
        return delivery;
      }),
    );
    harness = await createHarness(snapshotWithReviewerATurn(workflow, "own"), {
      getDeliveryByCommandId: () => Effect.succeed(delivery),
      providerTurnDeliveryWorker: makeDeliveryWorker({ recheck }),
    });
    await harness.start();

    expect(recheck).toHaveBeenCalledWith(workflow.reviewerA.threadId, DISPATCH_A);
    expect(reviewerACompletions()[0]?.workflow.reviewerA.pinnedTurnId).toBe("turn-own");
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.create" && command.title === "Review Merge",
      ),
    ).toBe(true);
  });

  it("treats a recorded dispatch with no delivery row yet as pending", async () => {
    const workflow = runningReviewerWorkflow(DISPATCH_A);
    harness = await createHarness(snapshotWithReviewerATurn(workflow, "earlier"), {
      getDeliveryByCommandId: () => Effect.succeed(null),
    });
    await harness.start();
    await harness.emit(readyEvent(workflow.reviewerA.threadId));
    await settle();

    expect(reviewerACompletions()).toHaveLength(0);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("running");
  });

  it("retries the stage's own delivery, not a newer one on the thread", async () => {
    const userCommand = CommandId.makeUnsafe("user-typed-command");
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A failed",
        dispatchCommandId: DISPATCH_A,
        updatedAt: ERROR_AT,
      },
      reviewerB: { ...makeWorkflow().reviewerB, status: "completed" },
    });
    const recheck = vi.fn<ProviderTurnDeliveryWorkerShape["recheck"]>((threadId, deliveryId) =>
      Effect.succeed(
        deliveryId === DISPATCH_A
          ? makeProviderTurnDelivery(threadId, "rejected", {
              deliveryId: DISPATCH_A,
              commandId: DISPATCH_A,
            })
          : makeProviderTurnDelivery(threadId, "pending", {
              deliveryId: userCommand,
              commandId: userCommand,
            }),
      ),
    );
    const retry = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(({ threadId, deliveryId }) =>
      Effect.succeed(
        makeProviderTurnDelivery(threadId, "pending", {
          deliveryId: deliveryId ?? userCommand,
          commandId: deliveryId ?? userCommand,
        }),
      ),
    );
    harness = await createHarness(makeReadModel({ workflow }), {
      providerTurnDeliveryWorker: makeDeliveryWorker({ recheck, retry }),
    });

    await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );

    expect(recheck).toHaveBeenCalledWith(workflow.reviewerA.threadId, DISPATCH_A);
    expect(retry).toHaveBeenCalledWith(expect.objectContaining({ deliveryId: DISPATCH_A }));
    const reviewerA = harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA;
    expect(reviewerA?.status).toBe("running");
    expect(reviewerA?.dispatchCommandId).toBe(DISPATCH_A);
  });

  it("keeps a queued resend's delivery across a restart before the resend runs", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "pending",
        error: null,
        dispatchCommandId: DISPATCH_A,
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: "turn-b",
        pinnedAssistantMessageId: "assistant-b",
      },
    });
    const rejected = (threadId: ThreadId) =>
      makeProviderTurnDelivery(threadId, "rejected", {
        deliveryId: DISPATCH_A,
        commandId: DISPATCH_A,
      });
    const options = (retry: ProviderTurnDeliveryWorkerShape["retry"]) => ({
      getDeliveryByCommandId: (commandId: CommandId) =>
        Effect.succeed(commandId === DISPATCH_A ? rejected(workflow.reviewerA.threadId) : null),
      providerTurnDeliveryWorker: makeDeliveryWorker({
        recheck: (threadId, deliveryId) =>
          Effect.succeed(deliveryId === DISPATCH_A ? rejected(threadId) : null),
        retry,
      }),
    });
    // Startup owes reviewer A the resend of its rejected delivery; the process stops after the
    // admission is saved and before the resend returns.
    harness = await createHarness(
      snapshotWithReviewerATurn(workflow, "earlier"),
      options(() => Effect.never),
    );
    void harness.start().catch(() => undefined);
    await waitFor(
      () => harness!.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status === "running",
    );
    const admitted = harness.getSnapshot();
    expect(admitted.codeReviewWorkflows[0]?.reviewerA.dispatchCommandId).toBe(DISPATCH_A);
    await harness.dispose();

    // After the restart the reviewer is judged by its own still-rejected delivery, not
    // completed from the earlier finished turn on its thread.
    harness = await createHarness(
      admitted,
      options(() => Effect.fail(new Error("not resent"))),
    );
    await harness.start();
    await settle();

    expect(reviewerACompletions()).toHaveLength(0);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("error");
  });

  it("keeps the any-finished-turn rule for stages recorded without a dispatch", async () => {
    const workflow = runningReviewerWorkflow();
    const getDeliveryByCommandId = vi.fn<ProviderTurnDeliveryRepositoryShape["getByCommandId"]>(
      () => Effect.succeed(null),
    );
    harness = await createHarness(snapshotWithReviewerATurn(workflow, "legacy"), {
      getDeliveryByCommandId,
    });
    await harness.start();

    await waitFor(() => reviewerACompletions().length > 0);
    expect(reviewerACompletions()[0]?.workflow.reviewerA.pinnedTurnId).toBe("turn-legacy");
    expect(getDeliveryByCommandId).not.toHaveBeenCalled();
  });

  it("records each reviewer's dispatch command when it starts", async () => {
    const workflow = makeWorkflow();
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: workflow.reviewerA.threadId }),
          makeThread({ id: workflow.reviewerB.threadId }),
        ],
      }),
    );
    await harness.start();

    const turnStarts = harness.dispatched.filter(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    const upserted = lastWorkflowUpsert(harness.dispatched)?.workflow;
    expect(upserted?.reviewerA.dispatchCommandId).toBe(
      turnStarts.find((command) => command.threadId === workflow.reviewerA.threadId)?.commandId,
    );
    expect(upserted?.reviewerB.dispatchCommandId).toBe(
      turnStarts.find((command) => command.threadId === workflow.reviewerB.threadId)?.commandId,
    );
    expect(upserted?.reviewerA.dispatchCommandId).not.toBe(upserted?.reviewerB.dispatchCommandId);
  });

  it("requeues a running reviewer whose recorded dispatch never happened", async () => {
    const workflow = runningReviewerWorkflow(DISPATCH_A);
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: workflow.reviewerA.threadId }),
          makeCompletedThread({ threadId: workflow.reviewerB.threadId, suffix: "b" }),
        ],
      }),
      {
        providerTurnDeliveryWorker: makeDeliveryWorker(),
        getDeliveryByCommandId: () => Effect.succeed(null),
      },
    );
    await harness.start();

    const turn = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start" && command.threadId === workflow.reviewerA.threadId,
    );
    expect(turn).toBeDefined();
    expect(turn?.commandId).not.toBe(DISPATCH_A);
    const reviewerA = harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA;
    expect(reviewerA).toMatchObject({ status: "running", error: null });
    expect(reviewerA?.dispatchCommandId).toBe(turn?.commandId);
  });

  it("records a fresh reviewer retry before dispatching it", async () => {
    const workflow = makeWorkflow({
      reviewerA: {
        ...makeWorkflow().reviewerA,
        status: "error",
        error: "Reviewer A failed",
      },
      reviewerB: {
        ...makeWorkflow().reviewerB,
        status: "completed",
        pinnedTurnId: "turn-b",
        pinnedAssistantMessageId: "assistant-b",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: workflow.reviewerA.threadId }),
          makeCompletedThread({ threadId: workflow.reviewerB.threadId, suffix: "b" }),
        ],
      }),
      { providerTurnDeliveryWorker: makeDeliveryWorker() },
    );

    await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );

    const turnIndex = harness.dispatched.findIndex(
      (command) =>
        command.type === "thread.turn.start" && command.threadId === workflow.reviewerA.threadId,
    );
    const turn = harness.dispatched[turnIndex] as Extract<
      OrchestrationCommand,
      { type: "thread.turn.start" }
    >;
    expect(
      harness.dispatched
        .slice(0, turnIndex)
        .some(
          (command) =>
            command.type === "project.code-review-workflow.upsert" &&
            command.workflow.reviewerA.status === "running" &&
            command.workflow.reviewerA.dispatchCommandId === turn.commandId,
        ),
    ).toBe(true);
  });

  it.each([false, true])(
    "resends a queued reviewer's failed delivery when a slot frees (after a restart: %s)",
    async (restart) => {
      const base = makeWorkflow();
      const dispatchE = CommandId.makeUnsafe("dispatch-reviewer-e");
      const liveThread = (threadId: ThreadId) =>
        makeThread({
          id: threadId,
          latestTurn: {
            turnId: TurnId.makeUnsafe(`turn-${threadId}`),
            state: "running",
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: TurnId.makeUnsafe(`turn-${threadId}`),
            lastError: null,
            updatedAt: NOW,
          },
        });
      const extra = (id: "c" | "d" | "e" | "f", status: "running" | "error" | "completed") => ({
        ...base.reviewerA,
        label: `Reviewer ${id.toUpperCase()} (codex:model-${id})`,
        slot: { provider: "codex" as const, model: `model-${id}` },
        threadId: ThreadId.makeUnsafe(`reviewer-${id}`),
        status,
        error: status === "error" ? "Provider rejected the turn." : null,
        ...(status === "error" ? { dispatchCommandId: dispatchE } : {}),
        ...(status === "completed"
          ? { pinnedTurnId: `turn-${id}`, pinnedAssistantMessageId: `assistant-${id}` }
          : {}),
      });
      const workflow = makeWorkflow({
        reviewerA: { ...base.reviewerA, status: "running" },
        reviewerB: { ...base.reviewerB, status: "running" },
        additionalReviewers: [
          extra("c", "running"),
          extra("d", "running"),
          extra("e", "error"),
          extra("f", "completed"),
        ],
      });
      const retry = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(({ threadId }) =>
        Effect.succeed(makeProviderTurnDelivery(threadId, "pending", { commandId: dispatchE })),
      );
      const deliveryWorker = makeDeliveryWorker({
        recheck: (threadId) =>
          Effect.succeed(
            threadId === "reviewer-e"
              ? makeProviderTurnDelivery(threadId, "rejected", { commandId: dispatchE })
              : null,
          ),
        retry,
      });
      harness = await createHarness(
        makeReadModel({
          workflow,
          threads: [
            liveThread(workflow.reviewerA.threadId),
            liveThread(workflow.reviewerB.threadId),
            liveThread(ThreadId.makeUnsafe("reviewer-c")),
            liveThread(ThreadId.makeUnsafe("reviewer-d")),
            makeThread({ id: ThreadId.makeUnsafe("reviewer-e") }),
            makeCompletedThread({ threadId: ThreadId.makeUnsafe("reviewer-f"), suffix: "f" }),
          ],
        }),
        { providerTurnDeliveryWorker: deliveryWorker },
      );

      // Four reviewers are running, so the retry queues Reviewer E instead of resending now.
      await Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
      );
      expect(harness.getSnapshot().codeReviewWorkflows[0]?.additionalReviewers?.[2]?.status).toBe(
        "pending",
      );
      expect(retry).not.toHaveBeenCalled();

      // Reviewer A's thread is gone at startup: it fails, and its slot goes to Reviewer E, whose
      // original delivery is resent rather than replaced by a new turn. After a restart the
      // in-memory queue is empty, and the pending reviewer's saved dispatch carries the resend.
      const afterRetry = {
        ...harness.getSnapshot(),
        threads: harness
          .getSnapshot()
          .threads.filter((thread) => thread.id !== workflow.reviewerA.threadId),
      };
      if (restart) {
        await harness.dispose();
        harness = await createHarness(afterRetry, { providerTurnDeliveryWorker: deliveryWorker });
      } else {
        harness.setSnapshot(afterRetry);
      }
      await harness.start();
      expect(retry).toHaveBeenCalledWith({
        threadId: ThreadId.makeUnsafe("reviewer-e"),
        allowPossibleDuplicate: false,
        deliveryId: dispatchE,
      });
      expect(
        harness.dispatched.some(
          (command) => command.type === "thread.turn.start" && command.threadId === "reviewer-e",
        ),
      ).toBe(false);
      const reviewerE = harness.getSnapshot().codeReviewWorkflows[0]?.additionalReviewers?.[2];
      expect(reviewerE).toMatchObject({ status: "running", dispatchCommandId: dispatchE });
    },
  );

  it("admits queued reviewers when a retry settles every running reviewer's finished turn", async () => {
    const base = makeWorkflow();
    const reviewer = (id: "c" | "d" | "e" | "f", status: "running" | "pending") => ({
      ...base.reviewerA,
      label: `Reviewer ${id.toUpperCase()} (codex:model-${id})`,
      slot: { provider: "codex" as const, model: `model-${id}` },
      threadId: ThreadId.makeUnsafe(`reviewer-${id}`),
      status,
    });
    const workflow = makeWorkflow({
      reviewerA: { ...base.reviewerA, status: "running" },
      reviewerB: { ...base.reviewerB, status: "running" },
      additionalReviewers: [
        reviewer("c", "running"),
        reviewer("d", "running"),
        reviewer("e", "pending"),
        reviewer("f", "pending"),
      ],
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeCompletedThread({ threadId: workflow.reviewerA.threadId, suffix: "a" }),
          makeCompletedThread({ threadId: workflow.reviewerB.threadId, suffix: "b" }),
          makeCompletedThread({ threadId: ThreadId.makeUnsafe("reviewer-c"), suffix: "c" }),
          makeCompletedThread({ threadId: ThreadId.makeUnsafe("reviewer-d"), suffix: "d" }),
          makeThread({ id: ThreadId.makeUnsafe("reviewer-e") }),
          makeThread({ id: ThreadId.makeUnsafe("reviewer-f") }),
        ],
      }),
    );

    await Effect.runPromise(
      harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
    );

    const stored = harness.getSnapshot().codeReviewWorkflows[0]!;
    expect(stored.reviewerA.status).toBe("completed");
    expect(stored.reviewerB.status).toBe("completed");
    expect(stored.additionalReviewers?.map((entry) => entry.status)).toEqual([
      "completed",
      "completed",
      "running",
      "running",
    ]);
    expect(
      harness.dispatched
        .filter(
          (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
            command.type === "thread.turn.start",
        )
        .map((command) => command.threadId),
    ).toEqual(["reviewer-e", "reviewer-f"]);
  });

  it("fails waiting reviewers with the cost limit instead of starting them past it", async () => {
    const base = makeWorkflow();
    const dispatchE = CommandId.makeUnsafe("dispatch-reviewer-e");
    const reviewer = (id: "c" | "d" | "e", status: "running" | "pending") => ({
      ...base.reviewerA,
      label: `Reviewer ${id.toUpperCase()} (codex:model-${id})`,
      slot: { provider: "codex" as const, model: `model-${id}` },
      threadId: ThreadId.makeUnsafe(`reviewer-${id}`),
      status,
    });
    const workflow = makeWorkflow({
      reviewerA: { ...base.reviewerA, status: "running" },
      reviewerB: { ...base.reviewerB, status: "running" },
      additionalReviewers: [
        reviewer("c", "running"),
        reviewer("d", "running"),
        // Queued to resend its rejected delivery, the path that never checked the limit.
        { ...reviewer("e", "pending"), dispatchCommandId: dispatchE },
      ],
      totalCostUsd: 2,
      maxCostUsd: 1,
    });
    const retry = vi.fn<ProviderTurnDeliveryWorkerShape["retry"]>(() =>
      Effect.die("no resend past the limit"),
    );
    const liveThread = (threadId: ThreadId) =>
      makeThread({
        id: threadId,
        latestTurn: {
          turnId: TurnId.makeUnsafe(`turn-${threadId}`),
          state: "running",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: null,
          assistantMessageId: null,
        },
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: TurnId.makeUnsafe(`turn-${threadId}`),
          lastError: null,
          updatedAt: NOW,
        },
      });
    // Reviewer A's thread is gone at startup: it fails and frees a slot for Reviewer E.
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          liveThread(workflow.reviewerB.threadId),
          liveThread(ThreadId.makeUnsafe("reviewer-c")),
          liveThread(ThreadId.makeUnsafe("reviewer-d")),
          makeThread({ id: ThreadId.makeUnsafe("reviewer-e") }),
        ],
      }),
      {
        providerTurnDeliveryWorker: makeDeliveryWorker({
          recheck: (threadId) =>
            Effect.succeed(
              threadId === "reviewer-e"
                ? makeProviderTurnDelivery(threadId, "rejected", { commandId: dispatchE })
                : null,
            ),
          retry,
        }),
      },
    );

    await harness.start();

    const reviewerE = harness.getSnapshot().codeReviewWorkflows[0]?.additionalReviewers?.[2];
    expect(reviewerE?.status).toBe("error");
    expect(reviewerE?.error).toContain("Workflow cost limit reached");
    expect(retry).not.toHaveBeenCalled();
    expect(
      harness.dispatched.some(
        (command) => command.type === "thread.turn.start" && command.threadId === "reviewer-e",
      ),
    ).toBe(false);
  });

  it("drops the reserved merge thread when a first merge is refused before the thread exists", async () => {
    const base = makeWorkflow();
    const workflow = makeWorkflow({
      reviewerA: {
        ...base.reviewerA,
        status: "completed",
        pinnedTurnId: "turn-a",
        pinnedAssistantMessageId: "assistant-a",
      },
      reviewerB: {
        ...base.reviewerB,
        status: "completed",
        pinnedTurnId: "turn-b",
        pinnedAssistantMessageId: "assistant-b",
      },
      totalCostUsd: 2,
      maxCostUsd: 1,
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeCompletedThread({ threadId: workflow.reviewerA.threadId, suffix: "a" }),
          makeCompletedThread({ threadId: workflow.reviewerB.threadId, suffix: "b" }),
        ],
      }),
    );

    await harness.start();

    const consolidation = harness.getSnapshot().codeReviewWorkflows[0]!.consolidation;
    expect(consolidation.status).toBe("error");
    expect(consolidation.error).toContain("Workflow cost limit reached");
    expect(consolidation.threadId).toBeNull();
    expect(harness.dispatched.some((command) => command.type === "thread.create")).toBe(false);
  });

  it("still admits queued reviewers when a later delivery resend fails", async () => {
    const base = makeWorkflow();
    const dispatchB = CommandId.makeUnsafe("dispatch-reviewer-b");
    const completed = (id: "c" | "d") => ({
      ...base.reviewerA,
      label: `Reviewer ${id.toUpperCase()} (codex:model-${id})`,
      slot: { provider: "codex" as const, model: `model-${id}` },
      threadId: ThreadId.makeUnsafe(`reviewer-${id}`),
      status: "completed" as const,
      pinnedTurnId: `turn-${id}`,
      pinnedAssistantMessageId: `assistant-${id}`,
    });
    const workflow = makeWorkflow({
      reviewerA: { ...base.reviewerA, status: "error", error: "Reviewer A failed" },
      reviewerB: {
        ...base.reviewerB,
        status: "error",
        error: "Provider rejected the turn.",
        dispatchCommandId: dispatchB,
      },
      additionalReviewers: [completed("c"), completed("d")],
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: workflow.reviewerA.threadId }),
          makeThread({ id: workflow.reviewerB.threadId }),
          makeCompletedThread({ threadId: ThreadId.makeUnsafe("reviewer-c"), suffix: "c" }),
          makeCompletedThread({ threadId: ThreadId.makeUnsafe("reviewer-d"), suffix: "d" }),
        ],
      }),
      {
        providerTurnDeliveryWorker: makeDeliveryWorker({
          recheck: (threadId) =>
            Effect.succeed(
              threadId === workflow.reviewerB.threadId
                ? makeProviderTurnDelivery(threadId, "rejected", { commandId: dispatchB })
                : null,
            ),
          retry: () => Effect.fail(new Error("Resend unavailable")),
        }),
      },
    );

    // A's fresh retry is queued; B's resend then fails. The caller still sees B's error, and A
    // is admitted rather than left waiting with nothing running to free a slot.
    await expect(
      Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
      ),
    ).rejects.toThrow("Resend unavailable");
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.reviewerA.status).toBe("running");
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.turn.start" && command.threadId === workflow.reviewerA.threadId,
      ),
    ).toBe(true);

    // When admitting A fails too, B's resend failure stays the error the caller sees.
    await harness.dispose();
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeThread({ id: workflow.reviewerA.threadId }),
          makeThread({ id: workflow.reviewerB.threadId }),
          makeCompletedThread({ threadId: ThreadId.makeUnsafe("reviewer-c"), suffix: "c" }),
          makeCompletedThread({ threadId: ThreadId.makeUnsafe("reviewer-d"), suffix: "d" }),
        ],
      }),
      {
        failDispatch: (command) =>
          command.type === "project.code-review-workflow.upsert" &&
          command.workflow.reviewerA.status === "running"
            ? new Error("Admission write failed")
            : undefined,
        providerTurnDeliveryWorker: makeDeliveryWorker({
          recheck: (threadId) =>
            Effect.succeed(
              threadId === workflow.reviewerB.threadId
                ? makeProviderTurnDelivery(threadId, "rejected", { commandId: dispatchB })
                : null,
            ),
          retry: () => Effect.fail(new Error("Resend unavailable")),
        }),
      },
    );
    await expect(
      Effect.runPromise(
        harness.service.retryWorkflow({ workflowId: workflow.id, scope: "failed" }),
      ),
    ).rejects.toThrow("Resend unavailable");
  });
});

const PULL_REQUEST = {
  url: "https://github.com/acme/app/pull/42",
  key: "github:github.com/acme/app#42",
};
const REVIEWED_PULL_REQUEST_LINK = {
  provider: "github" as const,
  host: "github.com",
  repository: "acme/app",
  number: 42,
  title: "Pull request #42",
  url: PULL_REQUEST.url,
};

/** The PR links stage threads were created with, in dispatch order. */
function createdPullRequestLinks(dispatched: ReadonlyArray<OrchestrationCommand>) {
  return dispatched.flatMap((command) =>
    command.type === "thread.create"
      ? [{ threadId: command.threadId, link: command.pullRequest ?? null }]
      : [],
  );
}

/** The PR links added to existing threads, in dispatch order. */
function backfilledPullRequestLinks(dispatched: ReadonlyArray<OrchestrationCommand>) {
  return dispatched.flatMap((command) =>
    command.type === "thread.meta.update" && command.pullRequest
      ? [{ threadId: command.threadId, link: command.pullRequest }]
      : [],
  );
}
const MERGE_THREAD_ID = ThreadId.makeUnsafe("review-merge");
const REVIEW_SLOTS = {
  reviewerA: { provider: "codex", model: "gpt-5-codex" },
  reviewerB: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
  consolidation: { provider: "codex", model: "gpt-5-codex" },
} as const;

const MANAGER_GENERATION = "manager-generation";
const CONTEXT_GENERATION = "context-generation";

/**
 * Models PR Hub federation: the resolved account carries the account manager's
 * generation, the account's own hub only accepts its credential-context
 * generation, and only the federated hub translates between them.
 */
function makeFakePrHub(
  options: {
    submitStatus?: PrHubCommentOperation["status"];
    seed?: ReadonlyArray<PrHubCommentOperation>;
    resolveError?: string;
    trackError?: string;
  } = {},
) {
  const operations = new Map<string, PrHubCommentOperation>(
    (options.seed ?? []).map((operation) => [operation.id, operation]),
  );
  const calls = {
    prepare: [] as Array<{ id: string; body: string }>,
    submit: [] as string[],
    recover: [] as Array<{ id: string; action: string }>,
  };
  let submitStatus = options.submitStatus ?? "succeeded";
  let reconcileUnknownTo: PrHubCommentOperation["status"] | null = null;
  let trackError = options.trackError ?? null;
  const set = (operation: PrHubCommentOperation) => {
    operations.delete(operation.id);
    operations.set(operation.id, operation);
    return operation;
  };
  const checked = <A>(input: { accountGeneration?: string }, effect: () => A) =>
    input.accountGeneration === CONTEXT_GENERATION
      ? Effect.sync(effect)
      : Effect.fail(new Error("The GitHub account changed. Refresh PR Hub before continuing."));
  const reconcile = (operation: PrHubCommentOperation | null) =>
    operation && operation.status === "outcome_unknown" && reconcileUnknownTo
      ? set({
          ...operation,
          status: reconcileUnknownTo,
          remoteId: reconcileUnknownTo === "succeeded" ? "777" : null,
        })
      : operation;
  const accountHub = {
    track: (input: { accountGeneration?: string }) =>
      trackError
        ? Effect.fail(new Error(trackError))
        : checked(input, () => ({ key: PULL_REQUEST.key })),
    prepareComment: (input: { accountGeneration: string; id: string; body: string }) =>
      checked(input, () => {
        calls.prepare.push({ id: input.id, body: input.body });
        return (
          operations.get(input.id) ??
          set({
            id: input.id,
            payloadHash: `hash-${input.id}`,
            remoteId: null,
            status: "prepared",
            errorMessage: null,
            payload: {
              version: 2,
              source: "timeline_comment",
              body: input.body,
              markedBody: input.body,
            },
          })
        );
      }),
    submitComment: (input: { accountGeneration: string; id: string }) =>
      checked(input, () => {
        calls.submit.push(input.id);
        const operation = operations.get(input.id)!;
        return set({
          ...operation,
          status: submitStatus,
          remoteId: submitStatus === "succeeded" ? "999" : null,
          errorMessage: submitStatus === "rejected" ? "Resource not accessible" : null,
        });
      }),
    // Mirrors PR Hub: by id when given, else pending operations first, newest first.
    getCommentOperation: (input: { accountGeneration: string; id?: string }) =>
      checked(input, () => {
        if (input.id) return reconcile(operations.get(input.id) ?? null);
        const all = [...operations.values()];
        const pending = all.filter((operation) =>
          ["prepared", "creating", "outcome_unknown"].includes(operation.status),
        );
        return reconcile(pending.at(-1) ?? all.at(-1) ?? null);
      }),
    recoverComment: (input: { accountGeneration: string; id: string; action: string }) =>
      checked(input, () => {
        calls.recover.push({ id: input.id, action: input.action });
        return set({
          ...operations.get(input.id)!,
          status: input.action === "cancel" ? "failed_before_send" : "abandoned",
        });
      }),
  };
  const translate = <I extends { accountGeneration?: string }>(input: I): I => ({
    ...input,
    accountGeneration:
      input.accountGeneration === MANAGER_GENERATION ? CONTEXT_GENERATION : input.accountGeneration,
  });
  const federatedHub = Object.fromEntries(
    Object.entries(accountHub).map(([name, method]) => [
      name,
      (input: { accountGeneration?: string }) =>
        (method as (value: unknown) => unknown)(translate(input)),
    ]),
  ) as unknown as PrHubServiceShape;
  const federation = {
    hub: federatedHub,
    resolve: () =>
      options.resolveError
        ? Effect.fail(new Error(options.resolveError) as never)
        : Effect.succeed({
            account: { generation: MANAGER_GENERATION },
            hub: accountHub as unknown as PrHubServiceShape,
            provider: {},
          } as unknown as PrHubAccountRuntime),
    parseUrl: (url: string) => Effect.succeed(parseSourceControlPullRequestUrl(url)),
  } satisfies PrHubFederationShape;
  const seedOperation = (operation: Partial<PrHubCommentOperation> & { id: string }) =>
    set({
      payloadHash: `hash-${operation.id}`,
      remoteId: null,
      status: "prepared",
      errorMessage: null,
      payload: { version: 2, source: "timeline_comment", body: "x", markedBody: "x" },
      ...operation,
    });
  return {
    federation,
    operations,
    calls,
    seedOperation,
    setSubmitStatus(status: PrHubCommentOperation["status"]) {
      submitStatus = status;
    },
    reconcileUnknownTo(status: PrHubCommentOperation["status"]) {
      reconcileUnknownTo = status;
    },
    setTrackError(error: string | null) {
      trackError = error;
    },
  };
}

function makeMergingWorkflow(overrides: Partial<CodeReviewWorkflow> = {}): CodeReviewWorkflow {
  const base = makeWorkflow();
  return makeWorkflow({
    reviewerA: {
      ...base.reviewerA,
      status: "completed",
      pinnedTurnId: TurnId.makeUnsafe("turn-review-a"),
      pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-a"),
    },
    reviewerB: {
      ...base.reviewerB,
      status: "completed",
      pinnedTurnId: TurnId.makeUnsafe("turn-review-b"),
      pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-review-b"),
    },
    consolidation: { ...base.consolidation, threadId: MERGE_THREAD_ID, status: "running" },
    pullRequest: PULL_REQUEST,
    autoPost: true,
    post: null,
    ...overrides,
  });
}

function makeCompletedWorkflow(overrides: Partial<CodeReviewWorkflow> = {}): CodeReviewWorkflow {
  const base = makeMergingWorkflow();
  return makeMergingWorkflow({
    consolidation: {
      ...base.consolidation,
      status: "completed",
      pinnedTurnId: TurnId.makeUnsafe("turn-merge"),
      pinnedAssistantMessageId: MessageId.makeUnsafe("assistant-merge"),
    },
    ...overrides,
  });
}

const mergeThread = () =>
  makeCompletedThread({
    threadId: MERGE_THREAD_ID,
    suffix: "merge",
    text: "## Findings\n- Missing null check",
  });

function currentPost(harness: Awaited<ReturnType<typeof createHarness>>) {
  return harness.getSnapshot().codeReviewWorkflows[0]?.post ?? null;
}

describe("CodeReviewWorkflowService pull request posting", () => {
  let harness: Awaited<ReturnType<typeof createHarness>> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.dispose();
    }
    harness = null;
  });

  it("resolves a PR URL at creation and names it in reviewer prompts", async () => {
    const prHub = makeFakePrHub();
    harness = await createHarness(makeReadModel({}), { prHubFederation: prHub.federation });

    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Code Review",
        reviewPrompt: "Review https://github.com/acme/app/pull/42/files please",
        autoPost: true,
        ...REVIEW_SLOTS,
      }),
    );

    const workflow = harness.getSnapshot().codeReviewWorkflows[0]!;
    expect(workflow.pullRequest).toEqual(PULL_REQUEST);
    expect(workflow.autoPost).toBe(true);
    const reviewerTurn = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    expect(reviewerTurn?.message.text).toContain(
      `F5 resolved the review target to pull request ${PULL_REQUEST.url}.`,
    );
  });

  it("never uses copied PR links or numbers as review or posting targets", async () => {
    const copy = transferredContext({
      kind: "investigation",
      request: "See PR #99",
      result: "Fixed in https://github.com/other/repo/pull/91",
      omitted: [],
    });
    harness = await createHarness(makeReadModel({}), {
      originRemoteUrl: "git@github.com:acme/app.git",
    });
    const input = {
      projectId: ProjectId.makeUnsafe("project-1"),
      title: "Code Review",
      autoPost: true,
      ...REVIEW_SLOTS,
    };
    await expect(
      Effect.runPromise(
        harness.service.createWorkflow({
          ...input,
          reviewPrompt: copy,
        }),
      ),
    ).rejects.toThrow("Auto-post needs a GitHub pull request");
    await Effect.runPromise(
      harness.service.createWorkflow({
        ...input,
        reviewPrompt: continuedWorkflowPrompt(
          "Review PR #42\n\n[Source thread](f5://thread/source)",
          copy,
        ),
      }),
    );
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.pullRequest).toEqual(PULL_REQUEST);
    const turn = harness.dispatched.find((command) => command.type === "thread.turn.start");
    expect(turn?.message.text).toContain(copy);
    expect(turn?.message.text).toContain("Only the new instructions");
  });

  it("resolves shorthand PR numbers against the GitHub origin remote", async () => {
    harness = await createHarness(makeReadModel({}), {
      originRemoteUrl: "git@github.com:acme/app.git",
    });

    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Code Review",
        reviewPrompt: "Review PR #42",
        ...REVIEW_SLOTS,
      }),
    );

    expect(harness.getSnapshot().codeReviewWorkflows[0]?.pullRequest).toEqual(PULL_REQUEST);
    const links = createdPullRequestLinks(harness.dispatched);
    expect(links).toHaveLength(2);
    expect(links.map((entry) => entry.link)).toEqual([
      REVIEWED_PULL_REQUEST_LINK,
      REVIEWED_PULL_REQUEST_LINK,
    ]);
  });

  it("creates every reviewer thread with the reviewed PR linked, in one event", async () => {
    const prHub = makeFakePrHub();
    harness = await createHarness(makeReadModel({}), { prHubFederation: prHub.federation });

    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Code Review",
        reviewPrompt: "Review https://github.com/acme/app/pull/42",
        ...REVIEW_SLOTS,
      }),
    );

    const links = createdPullRequestLinks(harness.dispatched);
    expect(links).toHaveLength(2);
    expect(links.map((entry) => entry.link)).toEqual([
      REVIEWED_PULL_REQUEST_LINK,
      REVIEWED_PULL_REQUEST_LINK,
    ]);
    expect(backfilledPullRequestLinks(harness.dispatched)).toEqual([]);
  });

  it("links no PR when the review names none", async () => {
    harness = await createHarness(makeReadModel({}));

    await Effect.runPromise(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Code Review",
        reviewPrompt: "Review the implementation",
        ...REVIEW_SLOTS,
      }),
    );

    expect(harness.getSnapshot().codeReviewWorkflows[0]?.pullRequest).toBeNull();
    expect(createdPullRequestLinks(harness.dispatched).map((entry) => entry.link)).toEqual([
      null,
      null,
    ]);
    expect(backfilledPullRequestLinks(harness.dispatched)).toEqual([]);
  });

  it("rejects auto-post when no GitHub pull request resolves", async () => {
    harness = await createHarness(makeReadModel({}), {
      originRemoteUrl: "git@gitlab.com:acme/app.git",
    });

    const exit = await Effect.runPromiseExit(
      harness.service.createWorkflow({
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Code Review",
        reviewPrompt: "Review PR #42",
        autoPost: true,
        ...REVIEW_SLOTS,
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(String(exit)).toContain("Auto-post needs a GitHub pull request");
    expect(harness.getSnapshot().codeReviewWorkflows).toHaveLength(0);
  });

  it("asks the merge model for a title that links the PR", async () => {
    const prHub = makeFakePrHub();
    const workflow = makeMergingWorkflow({
      consolidation: {
        ...makeMergingWorkflow().consolidation,
        threadId: null,
        status: "not_started",
      },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeCompletedThread({ threadId: workflow.reviewerA.threadId, suffix: "review-a" }),
          makeCompletedThread({ threadId: workflow.reviewerB.threadId, suffix: "review-b" }),
        ],
      }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();

    const mergeTurn = harness.dispatched.find(
      (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
        command.type === "thread.turn.start",
    );
    expect(mergeTurn?.message.text).toContain(
      `linking the pull request as [acme/app#42](${PULL_REQUEST.url})`,
    );
    // The merge thread is created linked; the older reviewer threads are linked on start.
    expect(createdPullRequestLinks(harness.dispatched)).toEqual([
      { threadId: expect.any(String), link: REVIEWED_PULL_REQUEST_LINK },
    ]);
    expect(backfilledPullRequestLinks(harness.dispatched)).toEqual([
      { threadId: workflow.reviewerA.threadId, link: REVIEWED_PULL_REQUEST_LINK },
      { threadId: workflow.reviewerB.threadId, link: REVIEWED_PULL_REQUEST_LINK },
    ]);
  });

  it("links the reviewed PR to existing stage threads that lack it, once", async () => {
    const workflow = makeCompletedWorkflow({ autoPost: false });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeCompletedThread({ threadId: workflow.reviewerA.threadId, suffix: "review-a" }),
          {
            ...makeCompletedThread({ threadId: workflow.reviewerB.threadId, suffix: "review-b" }),
            pullRequests: [REVIEWED_PULL_REQUEST_LINK],
          },
          mergeThread(),
        ],
      }),
    );

    await harness.start();

    expect(backfilledPullRequestLinks(harness.dispatched)).toEqual([
      { threadId: workflow.reviewerA.threadId, link: REVIEWED_PULL_REQUEST_LINK },
      { threadId: MERGE_THREAD_ID, link: REVIEWED_PULL_REQUEST_LINK },
    ]);
  });

  it("starts normally when linking existing threads fails", async () => {
    const workflow = makeCompletedWorkflow({ autoPost: false });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeCompletedThread({ threadId: workflow.reviewerA.threadId, suffix: "review-a" }),
          makeCompletedThread({ threadId: workflow.reviewerB.threadId, suffix: "review-b" }),
          mergeThread(),
        ],
      }),
      {
        failDispatch: (command) =>
          command.type === "thread.meta.update" && command.pullRequest
            ? new Error("link failed")
            : undefined,
      },
    );

    await harness.start();

    expect(backfilledPullRequestLinks(harness.dispatched)).toEqual([]);
    expect(harness.getSnapshot().codeReviewWorkflows[0]?.consolidation.status).toBe("completed");
  });

  it("links nothing when the stored PR key does not parse", async () => {
    const workflow = makeCompletedWorkflow({
      autoPost: false,
      pullRequest: { url: PULL_REQUEST.url, key: "not-a-pull-request-key" },
    });
    harness = await createHarness(
      makeReadModel({
        workflow,
        threads: [
          makeCompletedThread({ threadId: workflow.reviewerA.threadId, suffix: "review-a" }),
          makeCompletedThread({ threadId: workflow.reviewerB.threadId, suffix: "review-b" }),
          mergeThread(),
        ],
      }),
    );

    await harness.start();

    expect(backfilledPullRequestLinks(harness.dispatched)).toEqual([]);
  });

  it("creates missing reviewer threads on start with the reviewed PR linked", async () => {
    const workflow = makeWorkflow({ pullRequest: PULL_REQUEST });
    harness = await createHarness(makeReadModel({ workflow }));

    await harness.start();

    expect(createdPullRequestLinks(harness.dispatched)).toEqual([
      { threadId: workflow.reviewerA.threadId, link: REVIEWED_PULL_REQUEST_LINK },
      { threadId: workflow.reviewerB.threadId, link: REVIEWED_PULL_REQUEST_LINK },
    ]);
  });

  it("auto-posts once when the merge completes", async () => {
    const prHub = makeFakePrHub();
    harness = await createHarness(
      makeReadModel({ workflow: makeMergingWorkflow(), threads: [mergeThread()] }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();

    expect(prHub.calls.prepare).toHaveLength(1);
    expect(prHub.calls.submit).toHaveLength(1);
    const body = prHub.calls.prepare[0]!.body;
    expect(body).toContain(`**Reviewed PR:** [acme/app#42](${PULL_REQUEST.url})`);
    expect(body).toContain("## Findings\n- Missing null check");
    expect(body).toContain("Reviewers: gpt-5-codex, gpt-5-codex · Merge: gpt-5-codex");
    expect(currentPost(harness)).toMatchObject({
      trigger: "auto",
      status: "posted",
      consolidationTurnId: TurnId.makeUnsafe("turn-merge"),
      commentUrl: `${PULL_REQUEST.url}#issuecomment-999`,
      error: null,
    });
    expect(currentPost(harness)?.operationId).toMatch(/^f5-code-review:workflow-1:/);
  });

  it("does not auto-post again after a later merge", async () => {
    const prHub = makeFakePrHub();
    const earlierPost = {
      trigger: "auto" as const,
      status: "posted" as const,
      operationId: "f5-code-review:workflow-1:earlier",
      consolidationTurnId: TurnId.makeUnsafe("turn-merge-old"),
      commentUrl: `${PULL_REQUEST.url}#issuecomment-1`,
      error: null,
      updatedAt: NOW,
    };
    harness = await createHarness(
      makeReadModel({
        workflow: makeMergingWorkflow({ post: earlierPost }),
        threads: [mergeThread()],
      }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();

    expect(harness.getSnapshot().codeReviewWorkflows[0]?.consolidation.status).toBe("completed");
    expect(prHub.calls.prepare).toHaveLength(0);
    expect(currentPost(harness)).toEqual(earlierPost);
  });

  it("resumes an interrupted post with the same operation without resending", async () => {
    const operationId = "f5-code-review:workflow-1:resume";
    const prHub = makeFakePrHub({
      seed: [
        {
          id: operationId,
          payloadHash: `hash-${operationId}`,
          remoteId: "555",
          status: "succeeded",
          errorMessage: null,
          payload: { version: 2, source: "timeline_comment", body: "x", markedBody: "x" },
        },
      ],
    });
    harness = await createHarness(
      makeReadModel({
        workflow: makeCompletedWorkflow({
          post: {
            trigger: "auto",
            status: "posting",
            operationId,
            consolidationTurnId: TurnId.makeUnsafe("turn-merge"),
            commentUrl: null,
            error: null,
            updatedAt: NOW,
          },
        }),
        threads: [mergeThread()],
      }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();

    expect(prHub.calls.prepare).toHaveLength(0);
    expect(prHub.calls.submit).toHaveLength(0);
    expect(currentPost(harness)).toMatchObject({
      status: "posted",
      operationId,
      commentUrl: `${PULL_REQUEST.url}#issuecomment-555`,
    });
  });

  it("marks an unknown outcome for recovery and re-verifies it without resending", async () => {
    const prHub = makeFakePrHub({ submitStatus: "outcome_unknown" });
    harness = await createHarness(
      makeReadModel({ workflow: makeMergingWorkflow(), threads: [mergeThread()] }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();

    expect(currentPost(harness)?.status).toBe("needs_recovery");
    const operationId = currentPost(harness)!.operationId;

    prHub.reconcileUnknownTo("succeeded");
    await Effect.runPromise(harness.service.postWorkflow({ workflowId: makeWorkflow().id }));
    await harness.drain();

    expect(prHub.calls.submit).toEqual([operationId]);
    expect(prHub.calls.prepare).toHaveLength(1);
    expect(currentPost(harness)).toMatchObject({
      status: "posted",
      operationId,
      commentUrl: `${PULL_REQUEST.url}#issuecomment-777`,
    });
  });

  it("retries a rejected post with a new operation", async () => {
    const prHub = makeFakePrHub({ submitStatus: "rejected" });
    harness = await createHarness(
      makeReadModel({ workflow: makeMergingWorkflow(), threads: [mergeThread()] }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();

    expect(currentPost(harness)).toMatchObject({
      status: "failed",
      error: "Resource not accessible",
    });
    const firstOperationId = currentPost(harness)!.operationId;

    prHub.setSubmitStatus("succeeded");
    await Effect.runPromise(harness.service.postWorkflow({ workflowId: makeWorkflow().id }));
    await harness.drain();

    expect(currentPost(harness)).toMatchObject({ trigger: "manual", status: "posted" });
    expect(currentPost(harness)!.operationId).not.toBe(firstOperationId);
    expect(prHub.calls.submit).toHaveLength(2);
  });

  it("rejects manual posts that cannot start", async () => {
    const prHub = makeFakePrHub();
    const cases: Array<[CodeReviewWorkflow, string]> = [
      [makeMergingWorkflow({ autoPost: false }), "not finished"],
      [makeCompletedWorkflow({ pullRequest: null }), "no GitHub pull request"],
      [
        makeCompletedWorkflow({
          post: {
            trigger: "manual",
            status: "posted",
            operationId: "op",
            consolidationTurnId: TurnId.makeUnsafe("turn-merge"),
            commentUrl: PULL_REQUEST.url,
            error: null,
            updatedAt: NOW,
          },
        }),
        "already posted",
      ],
    ];
    for (const [workflow, message] of cases) {
      harness = await createHarness(makeReadModel({ workflow }), {
        prHubFederation: prHub.federation,
      });
      const exit = await Effect.runPromiseExit(
        harness.service.postWorkflow({ workflowId: workflow.id }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain(message);
      await harness.dispose();
      harness = null;
    }
    expect(prHub.calls.prepare).toHaveLength(0);
  });

  it("fails visibly without a PR Hub account", async () => {
    const prHub = makeFakePrHub({ resolveError: "Connect an account before using PR Hub." });
    harness = await createHarness(
      makeReadModel({ workflow: makeMergingWorkflow(), threads: [mergeThread()] }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();

    expect(currentPost(harness)).toMatchObject({
      status: "failed",
      error: "Connect an account before using PR Hub.",
    });
  });

  it("fails visibly when PR Hub is unavailable", async () => {
    harness = await createHarness(
      makeReadModel({ workflow: makeMergingWorkflow(), threads: [mergeThread()] }),
    );

    await harness.start();
    await harness.drain();

    expect(currentPost(harness)).toMatchObject({
      status: "failed",
      error: "PR Hub is unavailable, so the review cannot be posted.",
    });
  });

  it("posts only the pinned message text, never reasoning or a longer plan", async () => {
    const prHub = makeFakePrHub();
    const thread = mergeThread();
    const merged = makeThread({
      ...thread,
      messages: thread.messages.map((message) => ({
        ...message,
        reasoningText: "SECRET reasoning about /Users/me/project",
      })),
      proposedPlans: [
        {
          id: OrchestrationProposedPlanId.makeUnsafe("plan-merge"),
          turnId: TurnId.makeUnsafe("turn-merge"),
          planMarkdown: `PLAN ${"x".repeat(500)}`,
          implementedAt: null,
          implementationThreadId: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
    });
    harness = await createHarness(
      makeReadModel({ workflow: makeMergingWorkflow(), threads: [merged] }),
      {
        prHubFederation: prHub.federation,
      },
    );

    await harness.start();
    await harness.drain();

    const body = prHub.calls.prepare[0]!.body;
    expect(body).toContain("## Findings\n- Missing null check");
    expect(body).not.toContain("SECRET");
    expect(body).not.toContain("Reviewer reasoning");
    expect(body).not.toContain("PLAN");
    expect(currentPost(harness)?.status).toBe("posted");
  });

  it("does not report a resumed post as failed when it cannot be read back", async () => {
    const operationId = "f5-code-review:workflow-1:resume";
    const prHub = makeFakePrHub({ trackError: "offline at launch" });
    prHub.seedOperation({ id: operationId, status: "succeeded", remoteId: "555" });
    harness = await createHarness(
      makeReadModel({
        workflow: makeCompletedWorkflow({
          post: {
            trigger: "auto",
            status: "posting",
            operationId,
            consolidationTurnId: TurnId.makeUnsafe("turn-merge"),
            commentUrl: null,
            error: null,
            updatedAt: NOW,
          },
        }),
        threads: [mergeThread()],
      }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();

    expect(currentPost(harness)).toMatchObject({ status: "needs_recovery", operationId });
    expect(currentPost(harness)?.error).toContain("offline at launch");

    prHub.setTrackError(null);
    await Effect.runPromise(harness.service.postWorkflow({ workflowId: makeWorkflow().id }));
    await harness.drain();

    expect(prHub.calls.submit).toHaveLength(0);
    expect(currentPost(harness)).toMatchObject({
      status: "posted",
      operationId,
      commentUrl: `${PULL_REQUEST.url}#issuecomment-555`,
    });
  });

  it.each([
    ["succeeded", "posted"],
    ["outcome_unknown", "needs_recovery"],
  ] as const)(
    "adopts a %s earlier attempt for the same merge instead of posting again",
    async (earlierStatus, expected) => {
      const earlierId = "f5-code-review:workflow-1:earlier";
      const prHub = makeFakePrHub();
      prHub.seedOperation({
        id: earlierId,
        status: earlierStatus,
        remoteId: earlierStatus === "succeeded" ? "321" : null,
      });
      harness = await createHarness(
        makeReadModel({
          workflow: makeCompletedWorkflow({
            post: {
              trigger: "auto",
              status: "failed",
              operationId: earlierId,
              consolidationTurnId: TurnId.makeUnsafe("turn-merge"),
              commentUrl: null,
              error: "offline",
              updatedAt: NOW,
            },
          }),
          threads: [mergeThread()],
        }),
        { prHubFederation: prHub.federation },
      );

      await Effect.runPromise(harness.service.postWorkflow({ workflowId: makeWorkflow().id }));
      await harness.drain();

      expect(prHub.calls.prepare).toHaveLength(0);
      expect(prHub.calls.submit).toHaveLength(0);
      expect(currentPost(harness)).toMatchObject({ status: expected, operationId: earlierId });
    },
  );

  it("finds its own operation when other comment operations share the PR", async () => {
    const prHub = makeFakePrHub({ submitStatus: "outcome_unknown" });
    harness = await createHarness(
      makeReadModel({ workflow: makeMergingWorkflow(), threads: [mergeThread()] }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();
    const operationId = currentPost(harness)!.operationId;
    expect(currentPost(harness)?.status).toBe("needs_recovery");

    // A newer composer draft is now the PR's "most relevant" operation.
    prHub.seedOperation({ id: "composer-draft", status: "prepared" });
    prHub.reconcileUnknownTo("succeeded");
    await Effect.runPromise(harness.service.postWorkflow({ workflowId: makeWorkflow().id }));
    await harness.drain();

    expect(currentPost(harness)).toMatchObject({ status: "posted", operationId });
    expect(prHub.calls.submit).toEqual([operationId]);
  });

  it("posts anyway by abandoning an unknown earlier attempt", async () => {
    const prHub = makeFakePrHub({ submitStatus: "outcome_unknown" });
    harness = await createHarness(
      makeReadModel({ workflow: makeMergingWorkflow(), threads: [mergeThread()] }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();
    const firstOperationId = currentPost(harness)!.operationId;

    prHub.setSubmitStatus("succeeded");
    await Effect.runPromise(
      harness.service.postWorkflow({
        workflowId: makeWorkflow().id,
        allowPossibleDuplicate: true,
      }),
    );
    await harness.drain();

    expect(prHub.calls.recover).toEqual([{ id: firstOperationId, action: "abandon" }]);
    expect(prHub.calls.submit).toHaveLength(2);
    expect(currentPost(harness)).toMatchObject({ trigger: "manual", status: "posted" });
    expect(currentPost(harness)!.operationId).not.toBe(firstOperationId);
  });

  it("never posts a deleted workflow", async () => {
    const prHub = makeFakePrHub();
    harness = await createHarness(
      makeReadModel({
        workflow: makeCompletedWorkflow({ deletedAt: NOW }),
        threads: [mergeThread()],
      }),
      { prHubFederation: prHub.federation },
    );

    await harness.start();
    await harness.drain();

    expect(prHub.calls.prepare).toHaveLength(0);
    expect(currentPost(harness)).toBeNull();
  });
});
