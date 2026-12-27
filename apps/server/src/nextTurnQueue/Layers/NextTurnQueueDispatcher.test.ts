import type { NextTurnQueueSnapshot } from "@t3tools/contracts";
import { WorkspaceTransitionsLive } from "../../persistence/Layers/WorkspaceTransitions.ts";
import {
  WorktreePreparation,
  type WorktreePreparationShape,
} from "../../project/Services/WorktreePreparation.ts";
import { RepositoryBusyError } from "../../project/Layers/WorktreeLifecycleCoordinator.ts";
import * as fs from "node:fs/promises";
import { canonicalWorktreePath } from "../../git/worktreePaths.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { OrchestrationThread, OrchestrationEvent } from "@t3tools/contracts";
import path from "node:path";
import os from "node:os";
import { GitCommandError } from "../../git/Errors.ts";
import { GitCore, type GitCoreShape } from "../../git/Services/GitCore.ts";
import { makeFakeGitCore } from "../../git/testDoubles.ts";
import { CommandId, EventId, MessageId, ProjectId, ThreadId, TurnId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vitest";
import { Deferred, Effect, Fiber, Layer, Option, Queue, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { OrchestrationCommandInvariantError } from "../../orchestration/Errors.ts";
import { ProviderTurnDeliveryRepository } from "../../orchestration/Services/ProviderTurnDeliveryRepository.ts";
import { RuntimeReceiptBus } from "../../orchestration/Services/RuntimeReceiptBus.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import { ProjectionThreadSessionRepository } from "../../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { withWorktreeLifecycleLock } from "../../project/Layers/WorktreeLifecycleCoordinator.ts";
import {
  NextTurnQueueDispatcher,
  WorkspaceRestoreCancelledError,
} from "../Services/NextTurnQueueDispatcher.ts";
import { NextTurnQueueStore } from "../Services/NextTurnQueueStore.ts";
import { NextTurnQueueDispatcherLive } from "./NextTurnQueueDispatcher.ts";
import { NextTurnQueueStoreLive } from "./NextTurnQueueStore.ts";

const dispatched: CommandId[] = [];
const notes: string[] = [];
// The branch observer follows only a thread whose project is known to be live.
// Most tests here leave it out of the read model, so they see no branch writes.
let liveProject = false;
// Provider delivery rows keyed by command id, and the unresolved delivery that
// the repository's supersession rule reports per thread.
const deliveryRows = new Map<string, ReturnType<typeof deliveryRow>>();
const unresolvedDeliveries = new Map<string, unknown>();

const deliveryRow = (input: {
  readonly commandId: string;
  readonly threadId: ThreadId;
  readonly state: "accepted" | "rejected" | "ambiguous" | "abandoned";
}) => ({
  deliveryId: CommandId.makeUnsafe(input.commandId),
  commandId: CommandId.makeUnsafe(input.commandId),
  threadId: input.threadId,
  state: input.state,
  certainty: input.state === "ambiguous" ? "unknown" : null,
  errorDetail: null,
  event: { type: "thread.turn-start-requested" },
});

const makeDependencies = (
  worktreePath: string | null,
  resumeThread?: OrchestrationThread,
  beforeSessionRead: Effect.Effect<void> = Effect.void,
  domainEvents: Stream.Stream<OrchestrationEvent> = Stream.empty,
) =>
  Layer.mergeAll(
    Layer.succeed(ProjectionThreadRepository, {
      getById: ({ threadId }: { threadId: ThreadId }) =>
        Effect.succeed(
          Option.some({
            threadId,
            archivedAt: null,
            deletedAt: null,
            worktreePath,
            branch: "feature",
            projectId: ProjectId.makeUnsafe("queue-dispatcher-project"),
          }),
        ),
    } as never),
    Layer.succeed(ProjectionThreadSessionRepository, {
      getByThreadId: () =>
        beforeSessionRead.pipe(
          Effect.andThen(
            Effect.succeed(
              resumeThread?.session
                ? Option.some({ ...resumeThread.session, threadId: resumeThread.id })
                : Option.none(),
            ),
          ),
        ),
    } as never),
    Layer.succeed(OrchestrationCommandReceiptRepository, {
      getByCommandId: () => Effect.succeed(Option.none()),
    } as never),
    Layer.succeed(ProviderTurnDeliveryRepository, {
      markAbandoned: (deliveryId: CommandId) =>
        Effect.sync(() => {
          const row = [...deliveryRows.values()].find((row) => row.deliveryId === deliveryId);
          if (!row || (row.state !== "rejected" && row.state !== "ambiguous")) return false;
          row.state = "abandoned";
          return true;
        }),
      getByCommandId: (commandId: CommandId) =>
        Effect.sync(() => deliveryRows.get(commandId) ?? null),
      getUnresolvedByThread: (threadId: ThreadId) =>
        Effect.sync(() => unresolvedDeliveries.get(threadId) ?? null),
    } as never),
    Layer.succeed(OrchestrationEngineService, {
      dispatch: (command: {
        readonly commandId: CommandId;
        readonly type?: string;
        readonly activity?: { readonly summary: string };
      }) =>
        Effect.sync(() => {
          // A timeline note is not a turn; `dispatched` lists what was sent.
          if (command.type === "thread.activity.append") notes.push(command.activity!.summary);
          else dispatched.push(command.commandId);
          return { sequence: dispatched.length };
        }),
      getReadModel: () =>
        Effect.succeed({
          threads: resumeThread ? [resumeThread] : [],
          projects: [
            {
              id: ProjectId.makeUnsafe("queue-dispatcher-project"),
              workspaceRoot: process.cwd(),
              ...(liveProject ? { deletedAt: null } : {}),
            },
          ],
        }),
      streamDomainEvents: domainEvents,
    } as never),
    Layer.succeed(RuntimeReceiptBus, {
      publish: () => Effect.void,
      stream: Stream.empty,
    }),
  );

const persistence = Layer.mergeAll(
  SqlitePersistenceMemory,
  ServerConfig.layerTest(process.cwd(), { prefix: "f5-next-turn-dispatcher-" }),
).pipe(Layer.provideMerge(NodeServices.layer));
const storeLayer = NextTurnQueueStoreLive.pipe(Layer.provideMerge(persistence));
const makeTestLayer = (
  git: GitCoreShape = makeFakeGitCore().service,
  worktreePath: string | null = null,
  resumeThread?: OrchestrationThread,
  automatic?: boolean,
  beforeSessionRead?: Effect.Effect<void>,
  preparation?: WorktreePreparationShape,
  domainEvents?: Stream.Stream<OrchestrationEvent>,
) =>
  NextTurnQueueDispatcherLive.pipe(
    Layer.provideMerge(preparation ? Layer.succeed(WorktreePreparation, preparation) : Layer.empty),
    Layer.provide(Layer.succeed(GitCore, git)),
    Layer.provideMerge(ProjectionTurnRepositoryLive.pipe(Layer.provide(persistence))),
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(
      makeDependencies(worktreePath, resumeThread, beforeSessionRead, domainEvents),
    ),
    Layer.provideMerge(
      automatic === undefined
        ? Layer.empty
        : ServerSettingsService.layerTest({ autoResumeUsageLimitedThreads: automatic }),
    ),
  );
const layer = it.layer(makeTestLayer());

const seedThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    yield* sql`
      INSERT OR IGNORE INTO projection_projects (
        project_id, title, workspace_root, default_model, scripts_json,
        created_at, updated_at, deleted_at
      ) VALUES ('queue-dispatcher-project', 'Queue project', '/tmp', NULL, '[]', ${now}, ${now}, NULL)
    `;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model, branch, worktree_path, latest_turn_id,
        archived_at, created_at, last_interaction_at, updated_at, deleted_at
      ) VALUES (
        ${threadId}, ${ProjectId.makeUnsafe("queue-dispatcher-project")}, 'Queue thread',
        'gpt-5.1-codex', NULL, NULL, NULL, NULL, ${now}, ${now}, ${now}, NULL
      )
    `;
  });

it.effect("republishes the restored queue when rewind preflight fails", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<OrchestrationEvent>();
    yield* Effect.gen(function* () {
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("rewind-failed-publication");
      yield* seedThread(threadId);
      yield* store.placeHold({
        threadId,
        kind: "rewind",
        actor: "rewind",
        reasonCode: "reconciliation_required",
      });
      yield* dispatcher.start;
      yield* dispatcher.drain;
      const before = yield* dispatcher.getSnapshot(threadId);
      assert.equal(snapshotReason(before), "reconciliation_required");
      const publication = yield* Stream.runHead(dispatcher.changes).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* store.placeHold({
        threadId,
        kind: "user",
        reasonCode: "manual_pause",
        actor: "test",
        detail: "User paused",
      });
      yield* store.releaseHold({ threadId, kind: "rewind", actor: "rewind" });
      const at = new Date().toISOString();
      yield* Queue.offer(events, {
        sequence: 1,
        eventId: EventId.makeUnsafe("rewind-failure-event"),
        type: "thread.activity-appended",
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          activity: {
            id: EventId.makeUnsafe("rewind-failure"),
            kind: "conversation.rewind.failed",
            tone: "error",
            summary: "Conversation rewind could not start",
            payload: {},
            turnId: null,
            createdAt: at,
          },
        },
      });
      assert.equal(Option.getOrThrow(yield* Fiber.join(publication)), threadId);
      const restored = yield* dispatcher.getSnapshot(threadId);
      assert.equal(restored.paused, true);
      assert.equal(snapshotReason(restored), "manual_pause");
      assert.equal(restored.holds[0]?.detail, "User paused");
    }).pipe(
      Effect.provide(
        makeTestLayer(
          undefined,
          null,
          undefined,
          undefined,
          undefined,
          undefined,
          Stream.fromQueue(events),
        ),
      ),
    );
  }),
);

const snapshotReason = (snapshot: NextTurnQueueSnapshot) =>
  snapshot.holds[0]?.reasonCode ?? snapshot.wait?.reasonCode ?? null;

const insert = (index: number, threadId: ThreadId, result?: CommandId) =>
  Effect.gen(function* () {
    const store = yield* NextTurnQueueStore;
    return yield* store.insertSubmission({
      submissionId: result ?? CommandId.makeUnsafe(`dispatcher-submission-${index}`),
      ...(result ? { submissionSource: "automation" as const } : {}),
      requestHash: `dispatcher-hash-${index}`,
      itemId: CommandId.makeUnsafe(`dispatcher-item-${index}`),
      atHead: false,
      command: {
        type: "thread.turn.start",
        commandId: result ?? CommandId.makeUnsafe(`dispatcher-command-${index}`),
        threadId,
        message: {
          messageId: MessageId.makeUnsafe(`dispatcher-message-${index}`),
          role: "user",
          text: `Turn ${index}`,
          attachments: [],
        },
        provider: "codex",
        model: "gpt-5.1-codex",
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      },
    });
  });

it.effect("advances past a superseded workflow result before claim without a sweep", () =>
  Effect.gen(function* () {
    const dispatcher = yield* NextTurnQueueDispatcher;
    const store = yield* NextTurnQueueStore;
    const threadId = ThreadId.makeUnsafe("early-cancellation");
    const commandId = CommandId.makeUnsafe("workflow:results:superseded");
    yield* seedThread(threadId);
    yield* insert(101, threadId, commandId);
    yield* insert(102, threadId);
    const before = dispatched.length;
    yield* dispatcher.notify(threadId);
    yield* dispatcher.drain;
    assert.equal((yield* store.getBySubmissionId(commandId))?.disposition, "canceled");
    assert.deepEqual(dispatched.slice(before), ["dispatcher-command-102"]);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("retires a superseded workflow result after claim without holding the human queue", () =>
  Effect.gen(function* () {
    const dispatcher = yield* NextTurnQueueDispatcher;
    const store = yield* NextTurnQueueStore;
    const engine = yield* OrchestrationEngineService;
    const threadId = ThreadId.makeUnsafe("late-cancellation");
    const turnId = TurnId.makeUnsafe("render");
    const commandId = CommandId.makeUnsafe("workflow:results:cancelled");
    yield* seedThread(threadId);
    const model = yield* engine.getReadModel();
    const owned = {
      ...model,
      threads: [{ id: threadId, latestTurn: { turnId, state: "completed" } }],
      planningWorkflows: [
        {
          implementation: {
            threadId,
            status: "implementing",
            completion: {
              stage: "implementation",
              root: null,
              turns: [turnId],
              continuation: { commandId },
            },
          },
        },
      ],
    } as unknown as typeof model;
    vi.spyOn(engine, "getReadModel").mockReturnValue(Effect.succeed(owned));
    let checked = false;
    vi.spyOn(engine, "dispatch").mockImplementation((command, guard) =>
      Effect.gen(function* () {
        assert.isDefined(guard?.inTransaction);
        assert.isTrue(yield* guard!.inTransaction!);
        assert.isFalse(guard!({ ...owned, planningWorkflows: [] }));
        checked = true;
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The action is no longer current.",
        });
      }),
    );
    yield* store.insertSubmission({
      submissionId: commandId,
      requestHash: "cancelled",
      itemId: commandId,
      atHead: false,
      submissionSource: "automation",
      command: {
        type: "thread.turn.start",
        threadId,
        commandId,
        runtimeMode: "approval-required",
        interactionMode: "default",
        message: {
          role: "user",
          text: "Verify",
          messageId: MessageId.makeUnsafe("result-message"),
          attachments: [],
        },
        createdAt: new Date().toISOString(),
      },
    });
    yield* dispatcher.notify(threadId);
    yield* dispatcher.drain;
    assert.isTrue(checked);
    assert.equal((yield* store.getBySubmissionId(commandId))?.disposition, "canceled");
    assert.isFalse((yield* store.listByThread(threadId)).state.paused);
  }).pipe(Effect.provide(makeTestLayer())),
);

layer("Queue diagnostics", (it) => {
  it.effect("reports queue metadata without prompts or provider error details", () =>
    Effect.gen(function* () {
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("redacted-queue-diagnostics");
      yield* seedThread(threadId);
      yield* insert(103, threadId);
      yield* store.placeHold({
        threadId,
        kind: "turn",
        reasonCode: "turn_failed",
        actor: "dispatcher",
        detail: "private provider output",
      });
      const diagnostics = yield* dispatcher.diagnostics(threadId);
      assert.equal(diagnostics.snapshot.items[0]?.messageLength, "Turn 103".length);
      assert.equal(diagnostics.snapshot.items[0]?.attachmentCount, 0);
      const json = JSON.stringify(diagnostics);
      assert.notInclude(json, "Turn 103");
      assert.notInclude(json, "private provider output");
    }),
  );
});

const seedAcceptedPending = (threadId: ThreadId, withTurn: boolean) =>
  Effect.gen(function* () {
    const turns = yield* ProjectionTurnRepository;
    const sql = yield* SqlClient.SqlClient;
    const at = new Date().toISOString();
    const turnId = TurnId.makeUnsafe(`${threadId}-turn`);
    const messageId = MessageId.makeUnsafe(`${threadId}-message`);
    yield* turns.replacePendingTurnStart({
      threadId,
      messageId,
      requestedAt: at,
      sourceProposedPlanThreadId: null,
      sourceProposedPlanId: null,
    });
    yield* sql`INSERT INTO provider_turn_deliveries
    (delivery_id, thread_id, command_id, message_id, state, provider_turn_id, event_json, created_at, updated_at)
    VALUES (${threadId}, ${threadId}, ${threadId}, ${messageId}, 'accepted', ${turnId}, '{}', ${at}, ${at})`;
    if (withTurn) {
      yield* turns.upsertByTurnId({
        threadId,
        turnId,
        pendingMessageId: MessageId.makeUnsafe("original-message"),
        assistantMessageId: null,
        state: "completed",
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        processingQuiescedAt: at,
        checkpointTurnCount: null,
        checkpointRef: null,
        checkpointStatus: null,
        checkpointFiles: [],
      });
    }
  });

layer("NextTurnQueueDispatcher", (it) => {
  it.effect(
    "reconciles accepted feedback, waits for completion, then dispatches exactly once",
    () =>
      Effect.gen(function* () {
        dispatched.length = 0;
        const dispatcher = yield* NextTurnQueueDispatcher;
        const store = yield* NextTurnQueueStore;
        const turns = yield* ProjectionTurnRepository;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.makeUnsafe("accepted-feedback-thread");
        const turnId = TurnId.makeUnsafe("existing-feedback-turn");
        const messageId = MessageId.makeUnsafe("feedback-message");
        const at = "2026-01-01T00:00:00.000Z";
        yield* seedThread(threadId);
        const submission = yield* insert(3, threadId);
        assert.equal(submission.kind, "created");
        const turn = {
          threadId,
          turnId,
          pendingMessageId: MessageId.makeUnsafe("original-message"),
          assistantMessageId: null,
          state: "running" as const,
          requestedAt: at,
          startedAt: at,
          completedAt: null,
          processingQuiescedAt: null,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        };
        yield* turns.upsertByTurnId(turn);
        yield* turns.replacePendingTurnStart({
          threadId,
          messageId,
          requestedAt: at,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
        });
        yield* sql`INSERT INTO provider_turn_deliveries
        (delivery_id, thread_id, command_id, message_id, state, provider_turn_id,
         event_json, created_at, updated_at, outcome_projected_at)
        VALUES ('feedback-delivery', ${threadId}, 'feedback-command', ${messageId}, 'accepted',
          ${turnId}, '{}', ${at}, ${at}, ${at})`;

        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.deepEqual(dispatched, []);
        assert.equal(snapshotReason(yield* dispatcher.getSnapshot(threadId)), "active_turn");
        assert.equal(Option.isNone(yield* turns.getPendingTurnStartByThreadId({ threadId })), true);

        const completedAt = new Date().toISOString();
        yield* turns.upsertByTurnId({ ...turn, state: "completed", completedAt });
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.deepEqual(dispatched, [CommandId.makeUnsafe("dispatcher-command-3")]);
        yield* turns.markProcessingQuiesced({
          threadId,
          turnId,
          processingQuiescedAt: completedAt,
        });
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.deepEqual(dispatched, [CommandId.makeUnsafe("dispatcher-command-3")]);
        assert.equal((yield* store.listByThread(threadId)).state.paused, false);
        assert.equal(
          Option.getOrThrow(yield* turns.getByTurnId({ threadId, turnId })).pendingMessageId,
          turn.pendingMessageId,
        );
      }),
  );

  it.effect(
    "keeps snapshots available and the barrier intact when cleanup fails, then recovers",
    () =>
      Effect.gen(function* () {
        dispatched.length = 0;
        const dispatcher = yield* NextTurnQueueDispatcher;
        const turns = yield* ProjectionTurnRepository;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.makeUnsafe("cleanup-failure-thread");
        yield* seedThread(threadId);
        yield* insert(4, threadId);
        yield* seedAcceptedPending(threadId, true);
        yield* sql`CREATE TRIGGER reject_pending_cleanup BEFORE DELETE ON projection_turns
        WHEN OLD.thread_id = 'cleanup-failure-thread' AND OLD.turn_id IS NULL
        BEGIN SELECT RAISE(FAIL, 'simulated cleanup write failure'); END`;
        try {
          assert.equal(snapshotReason(yield* dispatcher.getSnapshot(threadId)), "turn_starting");
          yield* dispatcher.notify(threadId);
          yield* dispatcher.drain;
          assert.deepEqual(dispatched, []);
          assert.equal(
            Option.isSome(yield* turns.getPendingTurnStartByThreadId({ threadId })),
            true,
          );
        } finally {
          yield* sql`DROP TRIGGER reject_pending_cleanup`;
        }
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.deepEqual(dispatched, [CommandId.makeUnsafe("dispatcher-command-4")]);
      }),
  );

  it.effect("waits for turn projection even when the delivery is already accepted", () =>
    Effect.gen(function* () {
      dispatched.length = 0;
      const dispatcher = yield* NextTurnQueueDispatcher;
      const threadId = ThreadId.makeUnsafe("missing-turn-thread");
      yield* seedThread(threadId);
      yield* insert(5, threadId);
      yield* seedAcceptedPending(threadId, false);
      assert.equal(snapshotReason(yield* dispatcher.getSnapshot(threadId)), "turn_starting");
      yield* dispatcher.notify(threadId);
      yield* dispatcher.drain;
      assert.deepEqual(dispatched, []);
      assert.equal((yield* dispatcher.getSnapshot(threadId)).paused, false);
    }),
  );

  it.effect("starts a project-root turn only while holding the project root's lifecycle lock", () =>
    Effect.gen(function* () {
      dispatched.length = 0;
      const dispatcher = yield* NextTurnQueueDispatcher;
      const threadId = ThreadId.makeUnsafe("project-root-lock-thread");
      yield* seedThread(threadId);
      yield* insert(7, threadId);
      // Stands in for a default-branch auto-pull of the project root.
      const locked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* withWorktreeLifecycleLock(
        process.cwd(),
        Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      yield* dispatcher.notify(threadId);
      // Real time (it.effect uses a test clock) for the worker to reach the lock.
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 200)));
      assert.deepEqual(dispatched, []);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      yield* dispatcher.drain;
      assert.deepEqual(dispatched, [CommandId.makeUnsafe("dispatcher-command-7")]);
    }),
  );

  it.effect(
    "does not attempt cleanup writes on snapshots or dispatch without a pending placeholder",
    () =>
      Effect.gen(function* () {
        dispatched.length = 0;
        const dispatcher = yield* NextTurnQueueDispatcher;
        const turns = yield* ProjectionTurnRepository;
        const threadId = ThreadId.makeUnsafe("no-pending-thread");
        yield* seedThread(threadId);
        yield* insert(6, threadId);
        const cleanup = vi.spyOn(turns, "reconcileAcceptedPendingTurnStarts");
        try {
          assert.equal(snapshotReason(yield* dispatcher.getSnapshot(threadId)), null);
          yield* dispatcher.notify(threadId);
          yield* dispatcher.drain;
          assert.deepEqual(dispatched, [CommandId.makeUnsafe("dispatcher-command-6")]);
          assert.equal(cleanup.mock.calls.length, 0);
        } finally {
          cleanup.mockRestore();
        }
      }),
  );

  it.effect(
    "retires rejected buffered native continuations while preserving human items and ambiguous deliveries",
    () =>
      Effect.gen(function* () {
        const dispatcher = yield* NextTurnQueueDispatcher;
        const store = yield* NextTurnQueueStore;
        for (const [index, state] of (["rejected", "ambiguous"] as const).entries()) {
          const threadId = ThreadId.make(`native-${state}`);
          yield* seedThread(threadId);
          const native = yield* insert(100 + 2 * index, threadId);
          const human = yield* insert(101 + 2 * index, threadId);
          if (native.kind !== "created" || human.kind !== "created")
            throw new Error("Expected queued fixtures.");
          const edited = yield* store.updateCommand({
            itemId: native.item.itemId,
            expectedUpdatedAt: native.item.updatedAt,
            update: (command) => ({ ...command, continuationRequestId: command.commandId }),
          });
          deliveryRows.set(
            edited.command.commandId,
            deliveryRow({ commandId: edited.command.commandId, threadId, state }),
          );
          yield* dispatcher.handleDeliveryOutcome({
            deliveryId: edited.command.commandId,
            commandId: edited.command.commandId,
            threadId,
            state,
            detail: "Native fixture ended",
          });
          const queue = yield* store.listByThread(threadId);
          assert.equal(
            queue.items.some((item) => item.itemId === human.item.itemId),
            true,
          );
          assert.equal(
            queue.items.some((item) => item.itemId === native.item.itemId),
            state === "ambiguous",
          );
          assert.equal(
            deliveryRows.get(edited.command.commandId)?.state,
            state === "ambiguous" ? "ambiguous" : "abandoned",
          );
          assert.equal(queue.state.paused, state === "ambiguous");
          yield* store.clear({ threadId, scope: "all", expectedRevision: queue.state.revision });
          deliveryRows.delete(edited.command.commandId);
        }
        yield* dispatcher.drain;
        dispatched.length = 0;
      }),
  );

  it.effect("does not admit a later item after Resume while delivery recovery is unresolved", () =>
    Effect.gen(function* () {
      dispatched.length = 0;
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-delivery-recovery-thread");
      yield* seedThread(threadId);
      const first = yield* insert(1, threadId);
      const second = yield* insert(2, threadId);
      if (first.kind !== "created" || second.kind !== "created") return;

      yield* store.markDeliveryFailed({
        commandId: first.item.command.commandId,
        errorCode: "delivery_rejected",
        errorDetail: "Provider rejected the first turn.",
      });
      yield* store.resume({
        threadId,
        actor: "test",
        expectedRevision: (yield* store.listByThread(threadId)).state.revision,
      });
      yield* dispatcher.notify(threadId);
      yield* dispatcher.drain;

      let queue = yield* store.listByThread(threadId);
      assert.deepEqual(dispatched, []);
      assert.equal(queue.state.paused, true);
      assert.equal(queue.state.pauseReasonCode, "delivery_rejected");
      assert.equal(queue.items[1]?.itemId, second.item.itemId);

      const promoteError = yield* dispatcher
        .promote({
          itemId: first.item.itemId,
          interruptActive: true,
          expectedRevision: queue.state.revision,
        })
        .pipe(Effect.flip);
      assert.match(promoteError.message, /Recheck, Retry, or Discard/u);

      // A generic Resume must not skip the failed head. Only an explicit
      // delivery recovery action may release the following turn.
      yield* store.resume({
        threadId,
        actor: "test",
        expectedRevision: (yield* store.listByThread(threadId)).state.revision,
      });
      yield* dispatcher.notify(threadId);
      yield* dispatcher.drain;
      assert.deepEqual(dispatched, []);

      yield* store.discardDelivery({ commandId: first.item.command.commandId });
      yield* store.resume({
        threadId,
        actor: "test",
        expectedRevision: (yield* store.listByThread(threadId)).state.revision,
      });
      yield* dispatcher.notify(threadId);
      yield* dispatcher.drain;
      queue = yield* store.listByThread(threadId);
      assert.deepEqual(dispatched, [second.item.command.commandId]);
      assert.equal(queue.items[0]?.status, "dispatching");
    }),
  );

  it.effect("clears a delivery pause once a newer accepted delivery supersedes it", () =>
    Effect.gen(function* () {
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-superseded-delivery-thread");
      yield* seedThread(threadId);
      // An ambiguous direct send paused the queue; a later "continue" was then
      // accepted, so the repository no longer reports an unresolved delivery.
      yield* store.placeHold({
        threadId,
        kind: "delivery",
        actor: "test",
        reasonCode: "delivery_ambiguous",
        detail: "The provider delivery outcome is unknown.",
      });
      deliveryRows.set(
        "superseded-continue",
        deliveryRow({ commandId: "superseded-continue", threadId, state: "accepted" }),
      );
      assert.equal((yield* dispatcher.getSnapshot(threadId)).unresolvedDelivery, null);

      yield* dispatcher.handleDeliveryOutcome({
        deliveryId: CommandId.makeUnsafe("superseded-continue"),
        commandId: CommandId.makeUnsafe("superseded-continue"),
        threadId,
        state: "accepted",
        detail: null,
      });

      const snapshot = yield* dispatcher.getSnapshot(threadId);
      assert.equal(snapshot.paused, false);
      assert.equal(snapshotReason(snapshot), null);
      assert.equal(snapshot.unresolvedDelivery, null);
    }),
  );

  it.effect("never pauses the queue for a scheduled delivery abandoned after claim", () =>
    Effect.gen(function* () {
      const dispatcher = yield* NextTurnQueueDispatcher;
      const threadId = ThreadId.makeUnsafe("queue-abandoned-scheduled-thread");
      yield* seedThread(threadId);
      deliveryRows.set(
        "abandoned-scheduled",
        deliveryRow({ commandId: "abandoned-scheduled", threadId, state: "abandoned" }),
      );

      yield* dispatcher.handleDeliveryOutcome({
        deliveryId: CommandId.makeUnsafe("abandoned-scheduled"),
        commandId: CommandId.makeUnsafe("abandoned-scheduled"),
        threadId,
        state: "abandoned",
        detail: "Scheduled execution was canceled before delivery.",
      });

      const snapshot = yield* dispatcher.getSnapshot(threadId);
      assert.equal(snapshot.paused, false);
      assert.equal(snapshotReason(snapshot), null);
      assert.equal(snapshot.unresolvedDelivery, null);
    }),
  );

  it.effect("keeps a delivery pause and reports the delivery while it is unresolved", () =>
    Effect.gen(function* () {
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-unresolved-delivery-thread");
      yield* seedThread(threadId);
      yield* store.placeHold({
        threadId,
        kind: "delivery",
        actor: "test",
        reasonCode: "delivery_ambiguous",
      });
      unresolvedDeliveries.set(
        threadId,
        deliveryRow({ commandId: "unresolved-author", threadId, state: "ambiguous" }),
      );

      yield* dispatcher.reconcileDeliveryPause(threadId);

      const snapshot = yield* dispatcher.getSnapshot(threadId);
      assert.equal(snapshot.paused, true);
      assert.deepEqual(snapshot.unresolvedDelivery, {
        deliveryId: CommandId.makeUnsafe("unresolved-author"),
        state: "ambiguous",
      });
      unresolvedDeliveries.delete(threadId);
    }),
  );

  it.effect("targets a failed queue item's own delivery even after it is superseded", () =>
    Effect.gen(function* () {
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-superseded-item-thread");
      yield* seedThread(threadId);
      const created = yield* insert(31, threadId);
      if (created.kind !== "created") return;
      const commandId = created.item.command.commandId;
      yield* store.markDeliveryFailed({
        commandId,
        errorCode: "delivery_ambiguous",
        errorDetail: "The provider delivery outcome is unknown.",
      });
      yield* store.placeHold({
        threadId,
        kind: "delivery",
        actor: "test",
        reasonCode: "delivery_ambiguous",
      });
      deliveryRows.set(commandId, deliveryRow({ commandId, threadId, state: "ambiguous" }));

      const blocking = yield* dispatcher.getBlockingDelivery(threadId);
      assert.equal(blocking?.deliveryId, commandId);
      yield* dispatcher.reconcileDeliveryPause(threadId);
      assert.equal((yield* store.listByThread(threadId)).state.paused, true);

      // Once Recheck proves the delivery, the failed item completes and the
      // pause clears without any manual database repair.
      deliveryRows.set(commandId, deliveryRow({ commandId, threadId, state: "accepted" }));
      yield* dispatcher.reconcileDeliveryPause(threadId);
      const queue = yield* store.listByThread(threadId);
      assert.equal(queue.items.length, 0);
      assert.equal(queue.state.paused, false);
      deliveryRows.delete(commandId);
    }),
  );
});

for (const scenario of [
  "recoverable",
  "preparing",
  "missing-ref",
  "restored",
  "restore-fails",
  "restore-cancelled",
  "message-removed",
  "checked-out-elsewhere",
  "repository-busy",
  "inspection-error",
] as const) {
  it.effect(`handles a missing worktree before queue dispatch: ${scenario}`, () => {
    const target = path.join(os.tmpdir(), `f5-missing-${crypto.randomUUID()}`);
    const registration = () =>
      Effect.promise(async () => ({
        path: target,
        canonicalPath: await canonicalWorktreePath(target),
        branch: "feature",
        headSha: "abc123",
        bare: false,
        detached: false,
        locked: null,
        prunable: null,
        isMain: false,
      }));
    let backgroundPreparations = 0;
    const preparation: WorktreePreparationShape | undefined =
      scenario === "preparing"
        ? {
            startup: Effect.void,
            needsPreparation: () => Effect.succeed(true),
            scriptRunning: () => Effect.succeed(false),
            stopScript: () => Effect.succeed(false),
            prepare: () =>
              Effect.die("Preparation scripts must never run on the dispatcher shard."),
            startBackground: () =>
              Effect.sync(() => {
                backgroundPreparations++;
              }),
          }
        : undefined;
    let busy = scenario === "repository-busy";
    let unreadable = scenario === "inspection-error";
    let branchGone =
      scenario === "missing-ref" ||
      scenario === "restored" ||
      scenario === "restore-fails" ||
      scenario === "restore-cancelled" ||
      scenario === "message-removed";
    // Runs once while the send inspects the worktree, as another client would.
    let duringInspection: Effect.Effect<void> | null = null;
    const git = makeFakeGitCore({
      listWorktrees: () =>
        unreadable
          ? Effect.fail(
              new GitCommandError({
                operation: "inspect",
                cwd: target,
                command: "git worktree list",
                detail: "unreadable metadata",
              }),
            )
          : Effect.suspend(() => {
              const interfere = duringInspection ?? Effect.void;
              duringInspection = null;
              return interfere;
            }).pipe(
              Effect.andThen(registration()),
              Effect.map((entry) => [entry]),
            ),
      inspectCheckout: () =>
        Effect.gen(function* () {
          const entry = yield* registration();
          return {
            canonicalRoot: entry.canonicalPath,
            commonDir: yield* Effect.promise(() => canonicalWorktreePath(`${process.cwd()}/.git`)),
            registration: entry,
            headSha: "abc123",
            branch: "feature",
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
      branchExists: () => Effect.sync(() => !branchGone),
      ensureWorktree: () =>
        busy
          ? Effect.fail(
              new GitCommandError({
                operation: "ensureWorktree",
                cwd: process.cwd(),
                command: "git worktree add",
                detail: "Repository busy",
                cause: new RepositoryBusyError({ message: "Repository busy" }),
              }),
            )
          : scenario === "checked-out-elsewhere"
            ? Effect.fail(
                new GitCommandError({
                  operation: "ensureWorktree",
                  cwd: process.cwd(),
                  command: "git worktree add",
                  detail: "Branch feature is checked out at another-worktree.",
                }),
              )
            : Effect.promise(() => fs.mkdir(target, { recursive: true })).pipe(
                Effect.as({ recreated: true }),
              ),
    });
    return Effect.gen(function* () {
      dispatched.length = 0;
      notes.length = 0;
      const dispatcher = yield* NextTurnQueueDispatcher;
      const threadId = ThreadId.makeUnsafe(`queue-worktree-${scenario}`);
      const store = yield* NextTurnQueueStore;
      // What brings the worktree back when the send cannot do it alone: it
      // recreates the branch and releases the queue, fails, or reports that
      // only the user can decide (the branch is checked out somewhere else).
      const restores: ThreadId[] = [];
      yield* dispatcher.setWorkspaceRestorer((id) =>
        Effect.gen(function* () {
          restores.push(id);
          if (scenario === "restore-fails") return yield* Effect.fail(new Error("Git said no"));
          if (scenario === "restore-cancelled")
            return yield* Effect.fail(new WorkspaceRestoreCancelledError());
          if (scenario !== "restored") return false;
          branchGone = false;
          const { state } = yield* store.listByThread(id);
          yield* store
            .releaseHold({
              threadId: id,
              kind: "workspace",
              actor: "test",
              expectedRevision: state.revision,
            })
            .pipe(Effect.orDie);
          return true;
        }),
      );
      yield* seedThread(threadId);
      yield* insert(1, threadId);
      const before = yield* dispatcher.getSnapshot(threadId);
      assert.equal(git.calls.ensureWorktree.length, 0);
      if (scenario === "recoverable") assert.equal(snapshotReason(before), null);
      if (scenario === "message-removed")
        // Another client removes the message while the send looks at the worktree.
        duringInspection = store
          .softDelete({ itemId: CommandId.makeUnsafe("dispatcher-item-1") })
          .pipe(Effect.orDie, Effect.asVoid);
      yield* dispatcher.notify(threadId);
      yield* dispatcher.drain;
      // Only a send that stopped on the worktree asks for it to be restored.
      // A failure is tried once more; "the user decides" and a cancel are not.
      const asked =
        scenario === "restore-fails"
          ? [threadId, threadId]
          : scenario === "missing-ref" ||
              scenario === "restored" ||
              scenario === "restore-cancelled" ||
              scenario === "checked-out-elsewhere"
            ? [threadId]
            : [];
      // The restore runs beside the queue worker, so wait for it to land.
      yield* Effect.promise(() => vi.waitFor(() => assert.deepEqual(restores, asked)));
      if (scenario === "message-removed") {
        // The pause lost to the removal, so nothing is restored for a message
        // that is gone, and nothing holds the queue.
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        // A restore would run beside the worker: give it real time to show up.
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
        assert.deepEqual(restores, []);
        assert.equal(git.calls.ensureWorktree.length, 0);
        assert.equal(dispatched.length, 0);
        const left = yield* store.listByThread(threadId);
        assert.equal(left.items.length, 0);
        assert.equal(left.state.paused, false);
        return;
      }
      if (scenario === "restore-cancelled") {
        // Cancelling is a decision: the message stays held and nothing starts again.
        yield* Effect.promise(() =>
          vi.waitFor(async () => {
            const { state } = await Effect.runPromise(store.listByThread(threadId));
            assert.equal(state.pauseDetail, "Restoring the worktree was cancelled.");
          }),
        );
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.equal(restores.length, 1);
        assert.equal(dispatched.length, 0);
        assert.equal((yield* store.listByThread(threadId)).state.paused, true);
        return;
      }
      if (scenario === "restored") {
        yield* Effect.promise(() => vi.waitFor(() => assert.equal(dispatched.length, 1)));
        assert.equal(git.calls.ensureWorktree.length, 1);
        assert.equal((yield* store.listByThread(threadId)).state.paused, false);
        return;
      }
      if (scenario === "restore-fails") {
        // The queue stays held, now with the reason the status card shows.
        yield* Effect.promise(() =>
          vi.waitFor(async () => {
            const { state } = await Effect.runPromise(store.listByThread(threadId));
            assert.equal(state.pauseDetail, "Git said no");
          }),
        );
        assert.equal(dispatched.length, 0);
        // The same message never asks again on its own.
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.equal(restores.length, 2);
        return;
      }
      const queue = yield* store.listByThread(threadId);
      if (scenario === "recoverable") {
        assert.equal(dispatched.length, 1);
        assert.equal(git.calls.ensureWorktree.length, 1);
        // Nobody asked for the worktree to come back, so the timeline says it did.
        assert.deepEqual(notes, ["Worktree restored on feature"]);
      } else if (scenario === "preparing") {
        assert.equal(backgroundPreparations, 1);
        assert.equal(dispatched.length, 0);
        assert.equal(queue.state.paused, false);
        assert.equal(queue.items[0]?.status, "queued");
        assert.equal(git.calls.initializeWorktreeSubmodules.length, 0);
      } else if (scenario === "inspection-error") {
        assert.equal(queue.state.paused, false);
        // Reading snapshots must not consume the worker's bounded retry budget.
        for (let i = 0; i < 10; i++) yield* dispatcher.getSnapshot(threadId);
        for (let i = 0; i < 4; i++) {
          yield* dispatcher.notify(threadId);
          yield* dispatcher.drain;
        }
        const paused = yield* store.listByThread(threadId);
        assert.equal(paused.state.pauseReasonCode, "worktree_missing");
        assert.equal(paused.state.paused, true);
        assert.equal(dispatched.length, 0);
        unreadable = false;
        yield* store.releaseHold({
          threadId,
          kind: "workspace",
          actor: "test",
          expectedRevision: paused.state.revision,
        });
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.equal(dispatched.length, 1);
      } else if (scenario === "repository-busy") {
        assert.equal(dispatched.length, 0);
        assert.equal(queue.state.paused, false);
        busy = false;
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.equal(dispatched.length, 1);
      } else {
        assert.equal(dispatched.length, 0);
        assert.equal(queue.state.pauseReasonCode, "worktree_missing");
        if (scenario === "checked-out-elsewhere")
          assert.match(queue.state.pauseDetail ?? "", /checked out at/);
      }
    }).pipe(
      Effect.provide(
        makeTestLayer(git.service, target, undefined, undefined, undefined, preparation),
      ),
      Effect.ensuring(Effect.promise(() => fs.rm(target, { recursive: true, force: true }))),
    );
  });
}

for (const steering of [true, false]) {
  it.effect(`sends on a worktree whose branch the agent switched, steering: ${steering}`, () => {
    const target = path.join(os.tmpdir(), `f5-drift-${crypto.randomUUID()}`);
    const threadId = ThreadId.makeUnsafe(`queue-drift-${steering}`);
    const liveTurn = TurnId.makeUnsafe("live-turn");
    const thread = {
      id: threadId,
      projectId: ProjectId.makeUnsafe("queue-dispatcher-project"),
      deletedAt: null,
      archivedAt: null,
      pendingUserInputs: [],
      session: {
        threadId,
        providerInstanceId: "codex",
        status: steering ? "running" : "ready",
        activeTurnId: steering ? liveTurn : null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      },
    } as unknown as OrchestrationThread;
    // The agent switched the recorded `feature` worktree to another branch.
    const git = makeFakeGitCore({
      listWorktrees: () =>
        Effect.promise(async () => [
          {
            path: target,
            canonicalPath: await canonicalWorktreePath(target),
            branch: "agent-branch",
            headSha: "abc123",
            bare: false,
            detached: false,
            locked: null,
            prunable: null,
            isMain: false,
          },
        ]),
      inspectCheckout: () =>
        Effect.promise(async () => ({
          canonicalRoot: await canonicalWorktreePath(target),
          commonDir: await canonicalWorktreePath(`${process.cwd()}/.git`),
          branch: "agent-branch",
        })) as never,
    });
    return Effect.gen(function* () {
      dispatched.length = 0;
      yield* Effect.promise(() => fs.mkdir(target, { recursive: true }));
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      yield* seedThread(threadId);
      yield* insert(70, threadId);
      if (steering) {
        const sql = yield* SqlClient.SqlClient;
        const item = (yield* store.listByThread(threadId)).items[0]!;
        yield* sql`UPDATE next_turn_queue SET command_json = ${JSON.stringify({
          ...item.command,
          expectedTurnId: liveTurn,
        })} WHERE item_id = ${item.itemId}`;
      }
      yield* dispatcher.notify(threadId);
      yield* dispatcher.drain;
      const queue = yield* store.listByThread(threadId);
      assert.equal(dispatched.length, 1);
      assert.equal(queue.state.paused, false);
    }).pipe(
      Effect.provide(makeTestLayer(git.service, target, thread)),
      Effect.ensuring(Effect.promise(() => fs.rm(target, { recursive: true, force: true }))),
    );
  });
}

// The engine reads the recorded branch when the turn starts, so the turn, its
// checkpoint and the picker agree only if the record is written first.
for (const scenario of [
  "a new turn in a worktree",
  "a steer in a worktree",
  "a new turn in the project folder",
] as const) {
  it.effect(`records the branch the folder is on before the turn starts: ${scenario}`, () => {
    const steering = scenario === "a steer in a worktree";
    const local = scenario === "a new turn in the project folder";
    const target = path.join(os.tmpdir(), `f5-follow-${crypto.randomUUID()}`);
    const threadId = ThreadId.makeUnsafe(`queue-follow-${scenario.replaceAll(" ", "-")}`);
    const liveTurn = TurnId.makeUnsafe("live-turn");
    const thread = {
      id: threadId,
      projectId: ProjectId.makeUnsafe("queue-dispatcher-project"),
      deletedAt: null,
      archivedAt: null,
      // The record says `feature`; the folder is on `agent-branch`.
      branch: "feature",
      worktreePath: local ? null : target,
      latestTurn: null,
      pendingUserInputs: [],
      session: {
        threadId,
        providerInstanceId: "codex",
        status: steering ? "running" : "ready",
        activeTurnId: steering ? liveTurn : null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      },
    } as unknown as OrchestrationThread;
    const git = makeFakeGitCore({
      listWorktrees: () =>
        Effect.promise(async () => [
          {
            path: target,
            canonicalPath: await canonicalWorktreePath(target),
            branch: "agent-branch",
            headSha: "abc123",
            bare: false,
            detached: false,
            locked: null,
            prunable: null,
            isMain: false,
          },
        ]),
      inspectCheckout: () =>
        Effect.promise(async () => ({
          canonicalRoot: await canonicalWorktreePath(target),
          commonDir: await canonicalWorktreePath(`${process.cwd()}/.git`),
          branch: "agent-branch",
        })) as never,
    });
    return Effect.gen(function* () {
      dispatched.length = 0;
      notes.length = 0;
      liveProject = true;
      yield* Effect.promise(() => fs.mkdir(target, { recursive: true }));
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      yield* seedThread(threadId);
      yield* insert(71, threadId);
      if (steering) {
        const sql = yield* SqlClient.SqlClient;
        const item = (yield* store.listByThread(threadId)).items[0]!;
        yield* sql`UPDATE next_turn_queue SET command_json = ${JSON.stringify({
          ...item.command,
          expectedTurnId: liveTurn,
        })} WHERE item_id = ${item.itemId}`;
      }
      yield* dispatcher.notify(threadId);
      yield* dispatcher.drain;
      const written = dispatched.map((commandId) =>
        commandId.startsWith("server:workspace-branch:") ? "branch" : "turn",
      );
      // A steer joins a turn that is already running there; that turn's end
      // records the branch.
      assert.deepEqual(written, steering ? ["turn"] : ["branch", "turn"]);
      assert.deepEqual(notes, steering ? [] : ["Now on agent-branch (was feature)"]);
    }).pipe(
      Effect.provide(makeTestLayer(git.service, local ? null : target, thread)),
      Effect.ensuring(
        Effect.promise(() => {
          liveProject = false;
          return fs.rm(target, { recursive: true, force: true });
        }),
      ),
    );
  });
}

for (const automatic of [false, true]) {
  it.effect(`schedules reset recovery at startup only when opted in: ${automatic}`, () => {
    const threadId = ThreadId.makeUnsafe(`recovery-startup-${automatic}`);
    const resetsAt = new Date(Date.now() + 2000).toISOString();
    const thread = {
      id: threadId,
      projectId: ProjectId.makeUnsafe("queue-dispatcher-project"),
      deletedAt: null,
      archivedAt: null,
      model: "gpt-5.1-codex",
      runtimeMode: "approval-required",
      interactionMode: "default",
      pendingUserInputs: [],
      session: {
        threadId,
        providerInstanceId: "codex",
        status: "error",
        activeTurnId: null,
        lastError: "Usage limit reached",
        updatedAt: new Date().toISOString(),
        usageLimit: {
          providerInstanceId: "codex",
          turnId: "blocked-turn",
          deliveryId: null,
          windows: [{ id: "five_hour", label: "5-hour", resetsAt }],
          resetsAt,
          resetSource: "provider",
          evidence: "typed",
        },
      },
    } as unknown as OrchestrationThread;
    return Effect.scoped(
      Effect.gen(function* () {
        const dispatcher = yield* NextTurnQueueDispatcher;
        const store = yield* NextTurnQueueStore;
        yield* seedThread(threadId);
        yield* dispatcher.start;
        yield* dispatcher.drain;
        const snapshot = yield* dispatcher.getSnapshot(threadId);
        assert.equal(snapshot.items.length, automatic ? 1 : 0);
        if (!automatic) return;
        assert.equal(snapshotReason(snapshot), "usage_limit_reset");
        assert.equal(
          snapshot.items[0]?.notBefore,
          new Date(Date.parse(resetsAt) + 60_000).toISOString(),
        );
        assert.equal(snapshot.items[0]?.command.message.text, "continue");
        assert.equal(snapshot.items[0]?.command.expectedTurnId, undefined);
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.equal((yield* store.listByThread(threadId)).items.length, 1);
        const result = yield* dispatcher.cancelUsageLimitResume({
          threadId,
          itemId: snapshot.items[0]!.itemId,
          expectedRevision: (yield* store.listByThread(threadId)).state.revision,
        });
        assert.equal(result.kind, "cancelled");
        assert.equal((yield* store.getUsageResumeLedger(threadId))?.state, "cancelled");
      }),
    ).pipe(Effect.provide(makeTestLayer(makeFakeGitCore().service, null, thread, automatic)));
  });
}

it.effect("does not undo a recovery scheduled while a stale auto-pause gate is being read", () =>
  Effect.gen(function* () {
    const gateEntered = yield* Deferred.make<void>();
    const releaseGate = yield* Deferred.make<void>();
    let firstRead = true;
    const beforeSessionRead = Effect.gen(function* () {
      if (!firstRead) return;
      firstRead = false;
      yield* Deferred.succeed(gateEntered, undefined);
      yield* Deferred.await(releaseGate);
    });
    const threadId = ThreadId.makeUnsafe("recovery-stale-auto-pause");
    const resetsAt = new Date(Date.now() + 60_000).toISOString();
    const thread = {
      id: threadId,
      projectId: ProjectId.makeUnsafe("queue-dispatcher-project"),
      deletedAt: null,
      archivedAt: null,
      model: "gpt-5.1-codex",
      runtimeMode: "approval-required",
      interactionMode: "default",
      pendingUserInputs: [],
      session: {
        threadId,
        providerInstanceId: "codex",
        status: "error",
        activeTurnId: null,
        lastError: "Usage limit reached",
        updatedAt: new Date().toISOString(),
        usageLimit: {
          providerInstanceId: "codex",
          turnId: "blocked-turn",
          deliveryId: null,
          windows: [],
          resetsAt,
          resetSource: "provider",
          evidence: "typed",
        },
      },
    } as unknown as OrchestrationThread;
    yield* Effect.gen(function* () {
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      yield* seedThread(threadId);
      yield* insert(901, threadId);
      const original = (yield* store.listByThread(threadId)).items[0]!;
      yield* dispatcher.notify(threadId);
      yield* Deferred.await(gateEntered);
      // The dispatcher has read the old queue revision, but its session read
      // cannot finish until this recovery transaction commits.
      const recoveryId = CommandId.makeUnsafe("stale-pause-recovery");
      yield* store.scheduleUsageLimitResume({
        itemId: recoveryId,
        submissionId: recoveryId,
        requestHash: "stale-pause-recovery",
        command: {
          ...original.command,
          commandId: recoveryId,
          message: {
            ...original.command.message,
            messageId: MessageId.makeUnsafe("stale-pause-recovery-message"),
            text: "continue",
          },
          presentation: "continuation",
        },
        limitKey: "instance:codex:turn:blocked-turn",
        providerInstanceId: "codex",
        source: "manual",
        notBefore: resetsAt,
      });
      yield* Deferred.succeed(releaseGate, undefined);
      yield* dispatcher.drain;
      const queue = yield* store.listByThread(threadId);
      assert.equal(queue.state.paused, false);
      assert.equal(queue.items[0]?.itemId, recoveryId);
      assert.equal(snapshotReason(yield* dispatcher.getSnapshot(threadId)), "usage_limit_reset");
    }).pipe(
      Effect.provide(
        makeTestLayer(makeFakeGitCore().service, null, thread, undefined, beforeSessionRead),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("promotes reset recovery once and returns already-sending on cancellation", () => {
  const threadId = ThreadId.makeUnsafe("recovery-promote");
  const resetsAt = new Date(Date.now() + 60_000).toISOString();
  const thread = {
    id: threadId,
    projectId: ProjectId.makeUnsafe("queue-dispatcher-project"),
    deletedAt: null,
    archivedAt: null,
    model: "gpt-5.1-codex",
    runtimeMode: "approval-required",
    interactionMode: "default",
    pendingUserInputs: [],
    session: {
      threadId,
      providerInstanceId: "codex",
      status: "error",
      activeTurnId: null,
      lastError: "Usage limit reached",
      updatedAt: new Date().toISOString(),
      usageLimit: {
        providerInstanceId: "codex",
        turnId: "blocked-turn",
        deliveryId: null,
        windows: [],
        resetsAt,
        resetSource: "provider",
        evidence: "typed",
      },
    },
  } as unknown as OrchestrationThread;
  return Effect.gen(function* () {
    dispatched.length = 0;
    const dispatcher = yield* NextTurnQueueDispatcher;
    const store = yield* NextTurnQueueStore;
    yield* seedThread(threadId);
    const snapshot = yield* dispatcher.scheduleUsageLimitResume({
      threadId,
      expectedLimitKey: "instance:codex:turn:blocked-turn",
      source: "manual",
    });
    yield* dispatcher.drain;
    assert.equal(dispatched.length, 0);
    yield* dispatcher.promote({
      itemId: snapshot.items[0]!.itemId,
      expectedRevision: (yield* store.listByThread(threadId)).state.revision,
      interruptActive: false,
    });
    yield* dispatcher.drain;
    assert.equal(dispatched.length, 1);
    const queue = yield* store.listByThread(threadId);
    assert.equal(queue.items[0]?.notBefore, null);
    const cancelled = yield* dispatcher.cancelUsageLimitResume({
      threadId,
      itemId: queue.items[0]!.itemId,
      expectedRevision: queue.state.revision,
    });
    assert.equal(cancelled.kind, "already_sending");
    yield* dispatcher.notify(threadId);
    yield* dispatcher.drain;
    assert.equal(dispatched.length, 1);
  }).pipe(Effect.provide(makeTestLayer(makeFakeGitCore().service, null, thread)));
});

it.layer(
  makeTestLayer().pipe(
    Layer.provideMerge(WorkspaceTransitionsLive.pipe(Layer.provide(persistence))),
  ),
)("workspace transition queue barrier", (it) => {
  // Only a switch that is running holds the queue. A row an older version parked
  // for manual recovery holds nothing: it is settled on its own.
  for (const [phase, item] of [
    ["applying", 90],
    ["needs_recovery", 92],
  ] as const) {
    const running = phase === "applying";
    it.effect(
      running
        ? "promotion and Resume cannot clear a running switch or admit later work"
        : "a switch parked by an older version does not hold the queue",
      () => transitionBarrier(phase, item, running),
    );
  }
  const transitionBarrier = (
    phase: "applying" | "needs_recovery",
    item: number,
    running: boolean,
  ) =>
    Effect.gen(function* () {
      const dispatcher = yield* NextTurnQueueDispatcher;
      const store = yield* NextTurnQueueStore;
      const sql = yield* SqlClient.SqlClient;
      const operationId = `transition-barrier-${phase}`;
      const threadId = ThreadId.makeUnsafe(`${operationId}-queue`);
      dispatched.length = 0;
      yield* seedThread(threadId);
      yield* insert(item, threadId);
      const checkout = {
        path: process.cwd(),
        repository: path.join(process.cwd(), ".git"),
        branch: "feature",
        headSha: "head",
      };
      const record = {
        operationId,
        threadId,
        version: 3,
        intent: "checkout_branch",
        phase,
        source: checkout,
        target: { ...checkout, branch: "topic" },
        observed: null,
        result: null,
        error: running ? null : "Inspect the interrupted switch.",
        request: {
          operationId,
          threadId,
          intent: "checkout_branch",
          branch: "topic",
          expected: { branch: null, worktreePath: null, sessionUpdatedAt: null },
        },
        requestHash: "hash",
        fingerprint: null,
        mutationAttempted: true,
        commandId: "workspace:barrier",
        setupOwnerToken: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      yield* sql`INSERT INTO workspace_transitions(operation_id,thread_id,request_hash,phase,version,record_json,created_at,updated_at) VALUES (${operationId},${threadId},'hash',${phase},3,${JSON.stringify(record)},${record.createdAt},${record.updatedAt})`;
      // Not `dispatcher.start`: it stops the shared dispatcher when this test's scope closes.
      yield* dispatcher.notify(threadId);
      yield* dispatcher.drain;
      if (!running) {
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.deepEqual(dispatched, [CommandId.makeUnsafe(`dispatcher-command-${item}`)]);
        assert.notEqual(
          snapshotReason(yield* dispatcher.getSnapshot(threadId)),
          "workspace_switch",
        );
        assert.equal((yield* insert(item + 1, threadId).pipe(Effect.exit))._tag, "Success");
        return;
      }
      assert.deepEqual(dispatched, []);
      const before = yield* store.listByThread(threadId);
      yield* dispatcher.promote({
        itemId: CommandId.makeUnsafe(`dispatcher-item-${item}`),
        interruptActive: false,
        expectedRevision: before.state.revision,
      });
      yield* store.resume({
        threadId,
        actor: "test",
        expectedRevision: (yield* store.listByThread(threadId)).state.revision,
      });
      yield* dispatcher.notify(threadId);
      yield* dispatcher.drain;
      const snapshot = yield* dispatcher.getSnapshot(threadId);
      assert.equal(snapshotReason(snapshot), "workspace_switch");
      assert.isNotNull(snapshot.wait);
      assert.deepEqual(dispatched, []);
      assert.equal((yield* insert(item + 1, threadId).pipe(Effect.exit))._tag, "Failure");
      assert.equal(
        (yield* store.setWorktreeBlockToken({ threadId, token: "setup-retry" }).pipe(Effect.exit))
          ._tag,
        "Failure",
      );
    });
});

it.effect("starts every actionable page before the first safety-sweep interval", () =>
  Effect.gen(function* () {
    const dispatcher = yield* NextTurnQueueDispatcher;
    const store = yield* NextTurnQueueStore;
    const expected = new Set<CommandId>();
    for (let index = 0; index < 130; index++) {
      const threadId = ThreadId.makeUnsafe(`startup-page-${String(index).padStart(3, "0")}`);
      yield* seedThread(threadId);
      yield* insert(20_000 + index, threadId);
      expected.add(CommandId.makeUnsafe(`dispatcher-command-${20_000 + index}`));
    }
    const periodic = yield* store.listActionableThreadIds;
    assert.equal(periodic.length, 64);
    yield* dispatcher.start;
    yield* dispatcher.drain;
    assert.equal(dispatched.filter((id) => expected.has(id)).length, 130);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.live(
  "notification before notBefore reinstates the precise wakeup without waiting for a sweep",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dispatcher = yield* NextTurnQueueDispatcher;
        const store = yield* NextTurnQueueStore;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.makeUnsafe("not-before-notified");
        yield* seedThread(threadId);
        yield* insert(9998, threadId);
        const item = (yield* store.listByThread(threadId)).items[0]!;
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        const at = Date.now();
        yield* sql`UPDATE next_turn_queue SET not_before = ${new Date(at + 200).toISOString()} WHERE item_id = ${item.itemId}`;
        const before = dispatched.length;
        // Do not start the sweep: progress must come from the scheduled retry alone.
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.equal(dispatched.length, before);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(40));
        yield* dispatcher.notify(threadId);
        yield* dispatcher.drain;
        assert.equal(dispatched.length, before);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(160));
        yield* dispatcher.drain;
        assert.equal(dispatched.length, before + 1);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(makeTestLayer())),
);
