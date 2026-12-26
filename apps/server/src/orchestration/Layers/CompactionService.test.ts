import { makeNativeOperationCoordinator } from "../../provider/nativeOperations.ts";
import {
  CommandId,
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  EventId,
  MessageId,
  ProviderInstanceId,
  ProjectId,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type NativeOperationRecord,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  Deferred,
  type Duration,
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

import { ProviderValidationError, ProviderSessionNotFoundError } from "../../provider/Errors.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import {
  CompactionService,
  type WorkflowCompactionRequest,
} from "../Services/CompactionService.ts";
import {
  ProviderSessionDirectory,
  type ProviderSessionDirectoryShape,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import {
  ProviderTurnDeliveryRepository,
  type ProviderTurnDeliveryRepositoryShape,
} from "../Services/ProviderTurnDeliveryRepository.ts";
import { workflowArchiveFixture } from "../workflowArchive.testUtils.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import { CompactionServiceLive } from "./CompactionService.ts";

const THREAD_ID = ThreadId.makeUnsafe("thread-1");
const PROJECT_ID = ProjectId.makeUnsafe("project-1");
const NOW = "2026-04-03T12:00:00.000Z";

function makeReadModel(): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: NOW,
    projects: [
      {
        id: PROJECT_ID,
        title: "Project",
        workspaceRoot: "/tmp/project",
        defaultModel: null,
        scripts: [],
        memories: [],
        createdAt: NOW,
        updatedAt: NOW,
        deletedAt: null,
      },
    ],
    planningWorkflows: [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
    threads: [
      {
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Thread",
        model: "claude-sonnet-4-6",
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
        messages: [
          {
            id: MessageId.makeUnsafe("message-1"),
            role: "user",
            text: "Compact the conversation",
            streaming: false,
            turnId: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        proposedPlans: [],
        tasks: [],
        tasksTurnId: null,
        tasksUpdatedAt: null,
        activities: [],
        checkpoints: [],
        compaction: null,
        session: {
          threadId: THREAD_ID,
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      },
    ],
  };
}

function makeCompactRequestedEvent(
  eventId: string,
): Extract<OrchestrationEvent, { type: "thread.compact-requested" }> {
  return {
    sequence: 1,
    eventId: EventId.makeUnsafe(eventId),
    aggregateKind: "thread",
    aggregateId: THREAD_ID,
    type: "thread.compact-requested",
    occurredAt: NOW,
    commandId: CommandId.makeUnsafe(`cmd-${eventId}`),
    causationEventId: null,
    correlationId: CommandId.makeUnsafe(`cmd-${eventId}`),
    metadata: {},
    payload: {
      threadId: THREAD_ID,
      createdAt: NOW,
      trigger: "manual",
      direction: null,
      pivotMessageId: null,
    },
  };
}

async function createHarness(input?: {
  readonly nativeOperations?: ProviderServiceShape["nativeOperations"];
  readonly getSessionCapabilities?: ProviderServiceShape["getSessionCapabilities"];
  readonly resumeForCompaction?: ProviderServiceShape["resumeForCompaction"];
  readonly compactConversation?: ProviderServiceShape["compactConversation"];
  readonly runOneOffPrompt?: ProviderServiceShape["runOneOffPrompt"];
  readonly stopSession?: ProviderServiceShape["stopSession"];
  readonly testClock?: boolean;
}) {
  const domainEventPubSub = Effect.runSync(PubSub.unbounded<OrchestrationEvent>());
  let readModel = makeReadModel();
  const dispatched: OrchestrationCommand[] = [];

  const orchestrationEngine: OrchestrationEngineShape = {
    getReadModel: () => Effect.succeed(readModel),
    readEvents: () => Stream.empty,
    dispatch: (command) =>
      Effect.sync(() => {
        dispatched.push(command);
        if (command.type === "thread.compacted.record") {
          readModel = {
            ...readModel,
            threads: readModel.threads.map((thread) =>
              thread.id === command.threadId
                ? {
                    ...thread,
                    compaction: command.compaction,
                    lastInteractionAt: command.createdAt,
                    updatedAt: command.createdAt,
                  }
                : thread,
            ),
          };
        }
        if (command.type === "thread.activity.append") {
          readModel = {
            ...readModel,
            threads: readModel.threads.map((thread) =>
              thread.id === command.threadId
                ? {
                    ...thread,
                    activities: [...thread.activities, command.activity],
                    lastInteractionAt: command.createdAt,
                    updatedAt: command.createdAt,
                  }
                : thread,
            ),
          };
        }
        return { sequence: dispatched.length };
      }),
    acquireMaintenanceLock: () => Scope.make("sequential"),
    streamDomainEvents: Stream.fromPubSub(domainEventPubSub),
  };

  const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
  const providerService: ProviderServiceShape = {
    startSession: () => unsupported(),
    replaceSession: () => unsupported(),
    sendTurn: () => unsupported(),
    interruptTurn: () => unsupported(),
    respondToRequest: () => unsupported(),
    respondToUserInput: () => unsupported(),
    respondToElicitation: () => unsupported(),
    stopSessionIf: () => Effect.succeed(false),
    stopSession:
      input?.stopSession ?? (() => Effect.void as ReturnType<ProviderServiceShape["stopSession"]>),
    withStoppedSessionForCompaction: ({ validate, commit, threadId }) =>
      validate.pipe(
        Effect.andThen(input?.stopSession?.({ threadId }) ?? Effect.void),
        Effect.andThen(commit),
      ),
    listStartingWorkspaces: () => Effect.succeed([]),
    listSessions: () => Effect.succeed([]),
    ...(input?.nativeOperations ? { nativeOperations: input.nativeOperations } : {}),
    ...(input?.resumeForCompaction ? { resumeForCompaction: input.resumeForCompaction } : {}),
    getSessionCapabilities: input?.getSessionCapabilities ?? (() => Effect.succeed(null)),
    assertSessionAction: () => Effect.die(new Error("assertSessionAction is unused here")),
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "restart-session" }),
    readThread: () => unsupported(),
    rollbackConversation: () => unsupported(),
    runOneOffPrompt:
      input?.runOneOffPrompt ??
      (() =>
        Effect.succeed({
          text: "<summary>Compacted summary</summary>",
        })),
    compactConversation:
      input?.compactConversation ??
      (() =>
        Effect.succeed({
          summary: "<summary>Compacted summary</summary>",
        })),
    reloadMcpConfigForProject: () => unsupported(),
    streamEvents: Stream.empty,
  };

  const runtime = ManagedRuntime.make(
    CompactionServiceLive.pipe(
      Layer.provideMerge(Layer.succeed(OrchestrationEngineService, orchestrationEngine)),
      Layer.provideMerge(Layer.succeed(ProviderService, providerService)),
      Layer.provideMerge(
        Layer.succeed(ProviderSessionDirectory, {
          getBinding: (threadId: ThreadId) =>
            Effect.succeed(
              Option.some({
                threadId,
                provider: "claudeAgent",
                providerInstanceId: ProviderInstanceId.makeUnsafe("claudeAgent"),
                status: "stopped",
                lastSeenAt: NOW,
                runtimePayload: { sessionGeneration: 7 },
              }),
            ),
        } as unknown as ProviderSessionDirectoryShape),
      ),
      Layer.provideMerge(
        Layer.succeed(ProviderTurnDeliveryRepository, {
          getUnresolvedByThread: () => Effect.succeed(null),
        } as unknown as ProviderTurnDeliveryRepositoryShape),
      ),
      Layer.provideMerge(input?.testClock ? TestClock.layer() : Layer.empty),
    ),
  );
  const service = await runtime.runPromise(Effect.service(CompactionService));
  const scope = await Effect.runPromise(Scope.make("sequential"));
  await Effect.runPromise(service.start.pipe(Scope.provide(scope)));
  await Effect.runPromise(Effect.sleep("0 millis"));

  return {
    service,
    dispatched,
    requestSummary: (request: WorkflowCompactionRequest) =>
      runtime.runPromise(service.requestSummary(request)),
    adjustClock: (duration: Duration.Input) =>
      runtime.runPromise(TestClock.adjust(duration).pipe(Scope.provide(scope))),
    emit: (event: OrchestrationEvent) => Effect.runSync(PubSub.publish(domainEventPubSub, event)),
    mutateReadModel: (mutator: (current: OrchestrationReadModel) => OrchestrationReadModel) => {
      readModel = mutator(readModel);
    },
    dispose: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await runtime.dispose();
    },
  };
}

function installRevisionAttempt(harness: Awaited<ReturnType<typeof createHarness>>) {
  const { entry } = workflowArchiveFixture("planning");
  if (entry.kind !== "planning") throw new Error("Expected a planning workflow");
  const event = makeCompactRequestedEvent("author-recovery");
  const commandId = CommandId.makeUnsafe("workflow:compact-plan-revision:author");
  const workflow = {
    ...entry.workflow,
    archivedAt: null,
    projectId: PROJECT_ID,
    branchA: {
      ...entry.workflow.branchA,
      status: "revising" as const,
      authorThreadId: THREAD_ID,
      revisionCompactionId: commandId,
    },
  };
  harness.mutateReadModel((model) => ({ ...model, planningWorkflows: [workflow] }));
  return { ...event, commandId, payload: { ...event.payload, trigger: "automatic" as const } };
}

function installApplyReviewsAttempt(
  harness: Awaited<ReturnType<typeof createHarness>>,
): WorkflowCompactionRequest {
  const { entry } = workflowArchiveFixture("planning");
  if (entry.kind !== "planning") throw new Error("Expected a planning workflow");
  const requestId = CommandId.makeUnsafe("summary-request");
  const recordCommandId = CommandId.makeUnsafe("summary-record");
  const dispatchCommandId = CommandId.makeUnsafe("apply-reviews-dispatch");
  const targetSlot = { provider: "claudeAgent", model: "claude-sonnet-4-6" } as const;
  const workflow = {
    ...entry.workflow,
    projectId: PROJECT_ID,
    implementation: {
      threadId: THREAD_ID,
      implementationSlot: targetSlot,
      implementationTurnId: "implementation-turn",
      revisionTurnId: null,
      revisionAttempt: 1,
      revisionDispatchCommandId: dispatchCommandId,
      revisionCompaction: { requestId, recordCommandId },
      codeReviewEnabled: true,
      codeReviews: [],
      status: "applying_reviews" as const,
      error: null,
      retryCount: 0,
      lastRetryAt: null,
      updatedAt: NOW,
    },
  };
  harness.mutateReadModel((model) => ({ ...model, planningWorkflows: [workflow] }));
  return {
    workflowId: workflow.id,
    threadId: THREAD_ID,
    attempt: 1,
    requestId,
    recordCommandId,
    dispatchCommandId,
    targetSlot,
    contextWindowTokens: 200_000,
    interactionMode: "default",
    checkFit: () => null,
  };
}

describe("CompactionService", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(disposers.splice(0).map((dispose) => dispose()));
  });

  it("allows a Claude summary beyond 150 seconds and measures the actual restore", async () => {
    const started = Effect.runSync(Deferred.make<number>());
    const harness = await createHarness({
      testClock: true,
      runOneOffPrompt: (input) =>
        Deferred.succeed(started, input.timeoutMs ?? 0).pipe(
          Effect.andThen(Effect.sleep("160 seconds")),
          Effect.as({ text: "<summary>Synthetic implementation summary</summary>" }),
        ),
    });
    disposers.push(harness.dispose);
    const request = installApplyReviewsAttempt(harness);
    let estimatedTokens = 0;
    const outcome = harness.requestSummary({
      ...request,
      checkFit: (usage) => {
        estimatedTokens = usage;
        return null;
      },
    });
    expect(await Effect.runPromise(Deferred.await(started))).toBe(180_000);
    await harness.adjustClock("160 seconds");
    expect(await outcome).toEqual({ kind: "committed" });
    expect(harness.dispatched).toContainEqual(
      expect.objectContaining({
        type: "thread.compacted.record",
        commandId: request.recordCommandId,
        compaction: expect.objectContaining({
          summary: expect.stringContaining("Synthetic implementation summary"),
          estimatedTokens,
          freshSessionRecordId: request.recordCommandId,
          retiredSessionGeneration: 7,
        }),
      }),
    );
    expect(estimatedTokens).toBeGreaterThan(100);
  });

  it("expires queued recovery before invoking its provider", async () => {
    const blockerId = ThreadId.makeUnsafe("compaction-blocker");
    const started = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    const invocations: ThreadId[] = [];
    const harness = await createHarness({
      testClock: true,
      runOneOffPrompt: (input) =>
        Effect.sync(() => {
          invocations.push(input.threadId);
        }).pipe(
          Effect.andThen(Deferred.succeed(started, undefined)),
          Effect.andThen(Deferred.await(release)),
          Effect.as({ text: "<summary>Unrelated summary</summary>" }),
        ),
    });
    disposers.push(harness.dispose);
    const request = installApplyReviewsAttempt(harness);
    harness.mutateReadModel((model) => ({
      ...model,
      threads: [...model.threads, { ...model.threads[0]!, id: blockerId }],
    }));
    const event = makeCompactRequestedEvent("queue-blocker");
    harness.emit({
      ...event,
      aggregateId: blockerId,
      payload: { ...event.payload, threadId: blockerId },
    });
    await Effect.runPromise(Deferred.await(started));
    const outcome = harness.requestSummary(request);
    await harness.adjustClock("4 minutes");
    expect(await outcome).toMatchObject({ kind: "expired" });
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Effect.runPromise(harness.service.drain);
    expect(invocations).toEqual([blockerId]);
  });

  it("reports a workflow admission refusal and uses the safe F5 summary path", async () => {
    let summaries = 0;
    const harness = await createHarness({
      nativeOperations: {
        execute: () => Effect.die("unused"),
        inspect: () => Effect.die("unused"),
        list: () => Effect.succeed([]),
        executeWithApply: () =>
          Effect.fail(
            new ProviderValidationError({
              operation: "nativeOperation",
              issue: "Native operations are unavailable during a workflow stage.",
            }),
          ),
      },
      getSessionCapabilities: () =>
        Effect.succeed({
          generation: 1,
          discovery: "discovered",
          checkedAt: NOW,
          actions: [{ action: "nativeCompaction", supported: true }],
        }),
      runOneOffPrompt: () =>
        Effect.sync(() => {
          summaries++;
          return { text: "<summary>Workflow context</summary>" };
        }),
    });
    disposers.push(harness.dispose);
    harness.emit(makeCompactRequestedEvent("workflow-refusal"));
    await Effect.runPromise(harness.service.drain);
    expect(summaries).toBe(1);
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.activity.append" &&
          command.activity.kind === "thread.compaction.failed",
      ),
    ).toBe(true);
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.compacted.record" && command.compaction.kind !== "native",
      ),
    ).toBe(true);
  });
  it("reports reserved-thread refusal without falling back while a mutation may be running", async () => {
    let record: NativeOperationRecord = {
      threadId: THREAD_ID,
      operationId: "other-compaction",
      generation: 1,
      command: { kind: "compact" },
      state: "indeterminate",
      createdAt: NOW,
      updatedAt: NOW,
    };
    const coordinator = makeNativeOperationCoordinator({
      get: () => Effect.succeed(record),
      list: () => Effect.succeed([record]),
      save: (next) =>
        Effect.sync(() => {
          record = next;
        }),
    });
    await Effect.runPromise(coordinator.restoreReservations);
    try {
      const harness = await createHarness({
        nativeOperations: {
          execute: () => Effect.die("unused"),
          inspect: () => Effect.die("unused"),
          list: () => Effect.succeed([record]),
          executeWithApply: () =>
            Effect.fail(
              new ProviderValidationError({
                operation: "nativeOperation",
                issue: "A native operation is still pending.",
              }),
            ),
        },
        getSessionCapabilities: () =>
          Effect.succeed({
            generation: 1,
            discovery: "discovered",
            checkedAt: NOW,
            actions: [{ action: "nativeCompaction", supported: true }],
          }),
        runOneOffPrompt: () => Effect.die("must not compact while native work is unsettled"),
      });
      disposers.push(harness.dispose);
      harness.emit(makeCompactRequestedEvent("reservation-refusal"));
      await Effect.runPromise(harness.service.drain);
      expect(
        harness.dispatched.some(
          (command) =>
            command.type === "thread.activity.append" &&
            command.activity.kind === "thread.compaction.failed",
        ),
      ).toBe(true);
      expect(harness.dispatched.some((command) => command.type === "thread.compacted.record")).toBe(
        false,
      );
    } finally {
      await Effect.runPromise(coordinator.abandon(THREAD_ID, record.operationId));
    }
  });
  it.each(["ready", "stopped"] as const)(
    "records native whole compaction for a %s Codex session without generating a summary",
    async (status) => {
      const operations: string[] = [];
      const nativeOperations: NonNullable<ProviderServiceShape["nativeOperations"]> = {
        execute: () => Effect.die("unused"),
        list: () => Effect.succeed([]),
        inspect: () => Effect.die("unused"),
        executeWithApply: (input, apply, _prepare, options) =>
          Effect.gen(function* () {
            expect(options?.planningRevision).toBe(status === "stopped");
            operations.push(input.command.kind + ":" + input.generation);
            yield* apply({ native: true });
            return { ...input, state: "completed" as const, createdAt: NOW, updatedAt: NOW };
          }),
      };
      const active = {
        generation: 4,
        discovery: "discovered",
        checkedAt: NOW,
        actions: [{ action: "nativeCompaction", supported: true }],
      } as const;
      const harness = await createHarness({
        nativeOperations,
        getSessionCapabilities: () =>
          Effect.succeed(
            status === "ready"
              ? active
              : {
                  ...active,
                  generation: 3,
                  actions: [
                    {
                      action: "nativeCompaction",
                      supported: false,
                      unavailableReason: { code: "no-session", message: "Stopped" },
                    },
                  ],
                },
          ),
        resumeForCompaction: () =>
          Effect.sync(() => {
            operations.push("resume");
            return active;
          }),
        stopSession: () => Effect.die("native compaction must keep the session"),
        runOneOffPrompt: () => Effect.die("native compaction must not make a summary"),
      });
      disposers.push(harness.dispose);
      harness.mutateReadModel((model) => ({
        ...model,
        threads: model.threads.map((thread) => ({
          ...thread,
          estimatedContextTokens: 202_509,
          session: { ...thread.session!, providerName: "codex", status },
        })),
      }));
      harness.emit(
        status === "stopped"
          ? installRevisionAttempt(harness)
          : makeCompactRequestedEvent("event-native"),
      );
      await Effect.runPromise(harness.service.drain);
      expect(operations).toEqual(status === "ready" ? ["compact:4"] : ["resume", "compact:4"]);
      expect(
        harness.dispatched.find((command) => command.type === "thread.compacted.record"),
      ).toMatchObject({
        compaction: {
          kind: "native",
          direction: null,
          estimatedTokens: status === "stopped" ? 202_509 : 0,
        },
      });
    },
  );

  it.each(["from", "up_to"] as const)(
    "keeps %s compaction on the F5 summary path",
    async (direction) => {
      let summaries = 0;
      const harness = await createHarness({
        nativeOperations: {
          execute: () => Effect.die("unused"),
          executeWithApply: () => Effect.die("partial compaction must not dispatch native work"),
          list: () => Effect.succeed([]),
          inspect: () => Effect.die("unused"),
        },
        getSessionCapabilities: () =>
          Effect.succeed({
            generation: 4,
            discovery: "discovered",
            checkedAt: NOW,
            actions: [{ action: "nativeCompaction", supported: true }],
          }),
        runOneOffPrompt: () =>
          Effect.sync(() => {
            summaries++;
            return { text: "<summary>Partial history</summary>" };
          }),
      });
      disposers.push(harness.dispose);
      const event = makeCompactRequestedEvent(`event-partial-${direction}`);
      harness.emit({
        ...event,
        payload: {
          ...event.payload,
          direction,
          pivotMessageId: MessageId.makeUnsafe("message-user-1"),
        },
      });
      await Effect.runPromise(harness.service.drain);
      expect(summaries).toBe(1);
      expect(
        harness.dispatched.find((command) => command.type === "thread.compacted.record"),
      ).toMatchObject({ compaction: { direction } });
    },
  );

  it("estimates replacement instructions instead of the discarded planning transcript", async () => {
    const harness = await createHarness();
    disposers.push(harness.dispose);
    const event = installRevisionAttempt(harness);
    harness.mutateReadModel((model) => ({
      ...model,
      threads: model.threads.map((thread) => ({
        ...thread,
        estimatedContextTokens: 160_000,
        modelContextWindowTokens: 200_000,
        messages: thread.messages.map((message) => ({ ...message, text: "x".repeat(100_000) })),
      })),
    }));
    harness.emit(event);
    await Effect.runPromise(harness.service.drain);
    const record = harness.dispatched.find((command) => command.type === "thread.compacted.record");
    expect(record?.compaction.estimatedTokens).toBeGreaterThan(0);
    expect(record?.compaction.estimatedTokens).toBeLessThan(25_000);
    expect(record?.compaction.summary).toContain("Compacted summary");
  });

  it("ignores a stale planning command without resuming or compacting the author", async () => {
    const harness = await createHarness();
    disposers.push(harness.dispose);
    const event = installRevisionAttempt(harness);
    harness.emit({
      ...event,
      commandId: CommandId.makeUnsafe("workflow:compact-plan-revision:stale"),
    });
    await Effect.runPromise(harness.service.drain);
    expect(harness.dispatched.some((command) => command.type === "thread.compacted.record")).toBe(
      false,
    );
  });

  it("does not record compaction success when stopSession fails", async () => {
    const harness = await createHarness({
      stopSession: () =>
        Effect.fail(
          new ProviderSessionNotFoundError({
            threadId: THREAD_ID,
          }),
        ),
    });
    disposers.push(harness.dispose);

    const event = installRevisionAttempt(harness);
    const requestId = event.commandId;
    harness.emit(event);
    await Effect.runPromise(harness.service.drain);
    expect(harness.dispatched).toContainEqual(
      expect.objectContaining({
        type: "thread.activity.append",
        activity: expect.objectContaining({
          kind: "thread.compaction.failed",
          payload: expect.objectContaining({ requestId }),
        }),
      }),
    );

    expect(harness.dispatched.some((command) => command.type === "thread.compacted.record")).toBe(
      false,
    );
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.activity.append" &&
          command.activity.kind === "thread.compaction.stop-session-failed",
      ),
    ).toBe(true);
  });

  it("abandons stale compaction results when thread activity changes mid-flight", async () => {
    const started = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    let stopSessionCalls = 0;
    const runOneOffPrompt: ProviderServiceShape["runOneOffPrompt"] = () =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return {
          text: "<summary>Compacted summary</summary>",
        };
      });
    const harness = await createHarness({
      runOneOffPrompt,
      stopSession: () =>
        Effect.sync(() => {
          stopSessionCalls += 1;
        }),
    });
    disposers.push(harness.dispose);

    harness.emit(makeCompactRequestedEvent("event-stale"));
    await Effect.runPromise(Deferred.await(started));

    harness.mutateReadModel((current) => ({
      ...current,
      threads: current.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              lastInteractionAt: "2026-04-03T12:01:00.000Z",
              updatedAt: "2026-04-03T12:01:00.000Z",
              messages: [
                ...thread.messages,
                {
                  id: MessageId.makeUnsafe("message-2"),
                  role: "user",
                  text: "New request arrived",
                  streaming: false,
                  turnId: null,
                  createdAt: "2026-04-03T12:01:00.000Z",
                  updatedAt: "2026-04-03T12:01:00.000Z",
                },
              ],
            }
          : thread,
      ),
    }));

    await Effect.runPromise(Deferred.succeed(release, undefined).pipe(Effect.orDie));
    await Effect.runPromise(harness.service.drain);

    expect(stopSessionCalls).toBe(0);
    expect(harness.dispatched.some((command) => command.type === "thread.compacted.record")).toBe(
      false,
    );
    expect(
      harness.dispatched.some(
        (command) =>
          command.type === "thread.activity.append" &&
          command.activity.kind === "thread.compaction.aborted",
      ),
    ).toBe(true);
  });

  it("ignores duplicate compaction requests while one is already pending", async () => {
    const started = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    let compactCalls = 0;
    const runOneOffPrompt: ProviderServiceShape["runOneOffPrompt"] = () =>
      Effect.gen(function* () {
        compactCalls += 1;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return {
          text: "<summary>Compacted summary</summary>",
        };
      });
    const harness = await createHarness({
      runOneOffPrompt,
    });
    disposers.push(harness.dispose);

    harness.emit(makeCompactRequestedEvent("event-duplicate-1"));
    await Effect.runPromise(Deferred.await(started));
    harness.emit(makeCompactRequestedEvent("event-duplicate-2"));

    await Effect.runPromise(Deferred.succeed(release, undefined).pipe(Effect.orDie));
    await Effect.runPromise(harness.service.drain);

    expect(compactCalls).toBe(1);
    expect(
      harness.dispatched.filter((command) => command.type === "thread.compacted.record").length,
    ).toBe(1);
  });

  it("runs compaction for non-Claude threads using the thread provider", async () => {
    let requestedProvider: string | undefined;
    let requestedRuntimeMode: string | null = null;
    const harness = await createHarness({
      runOneOffPrompt: (input) =>
        Effect.sync(() => {
          requestedProvider = input.provider;
          requestedRuntimeMode = input.runtimeMode ?? null;
          return {
            text: "<summary>Compacted summary</summary>",
          };
        }),
    });
    disposers.push(harness.dispose);

    harness.mutateReadModel((current) => ({
      ...current,
      threads: current.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              model: "gpt-5.3-codex",
              runtimeMode: "approval-required",
              session: thread.session
                ? {
                    ...thread.session,
                    providerName: "codex",
                  }
                : null,
            }
          : thread,
      ),
    }));

    harness.emit(makeCompactRequestedEvent("event-codex"));
    await Effect.runPromise(harness.service.drain);

    expect(requestedProvider).toBe("codex");
    expect(requestedRuntimeMode).toBe("approval-required");
    expect(harness.dispatched.some((command) => command.type === "thread.compacted.record")).toBe(
      true,
    );
  });

  it("uses a safe Codex one-off model when compacting OpenCode threads", async () => {
    const requests: Array<{ provider: string | undefined; model: string | undefined }> = [];
    const harness = await createHarness({
      runOneOffPrompt: (input) =>
        Effect.sync(() => {
          requests.push({ provider: input.provider, model: input.model });
          return {
            text: "<summary>Compacted summary</summary>",
          };
        }),
    });
    disposers.push(harness.dispose);

    harness.mutateReadModel((current) => ({
      ...current,
      threads: current.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              model: "opencode/big-pickle",
              session: thread.session
                ? {
                    ...thread.session,
                    providerName: "opencode",
                  }
                : null,
            }
          : thread,
      ),
    }));

    harness.emit(makeCompactRequestedEvent("event-opencode"));
    await Effect.runPromise(harness.service.drain);

    expect(requests).toEqual([
      {
        provider: "codex",
        model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
      },
    ]);
    expect(harness.dispatched.some((command) => command.type === "thread.compacted.record")).toBe(
      true,
    );
  });
});
