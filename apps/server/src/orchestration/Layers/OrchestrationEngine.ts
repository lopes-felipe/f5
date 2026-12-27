import { makeCommitSideEffects } from "../commitSideEffects.ts";
import { makeQueueHolds } from "../../nextTurnQueue/Layers/queueHolds.ts";
import { hydrateDeciderReadModel, withoutDeletedThreadDetails } from "../deciderReadModel.ts";
import { coldThreadIdsOf, eventThreadId, withThreadActivities } from "../coldThreadActivities.ts";
import { ProviderControlTarget } from "../../provider/controlTarget.ts";
import { ProviderSessionDirectory } from "../../provider/Services/ProviderSessionDirectory.ts";
import {
  makeCommandAdmission,
  LosslessCommandAdmission,
  isControlCommand,
  isControlEvent,
} from "../commandAdmission.ts";
import { readPersistedSessionGeneration } from "../../provider/sessionCapabilities.ts";
import {
  readSubmissionSource,
  stampSubmissionSource,
} from "../../provider/submissionProvenance.ts";
import { registerShutdown, AcceptedShutdownWork } from "../../shutdown.ts";
import {
  WorkspaceWriteContext,
  type WorkspaceWrite,
} from "../../project/workspaceTransitionContext.ts";
import { WorkspaceTransitions } from "../../persistence/Services/WorkspaceTransitions.ts";
import { assertWorktreeReady, WorktreeInspectionError } from "../../project/worktreeReadiness.ts";
import { GitCore } from "../../git/Services/GitCore.ts";
import type {
  OrchestrationReadModel,
  OrchestrationThread,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { NextTurnQueueStore } from "../../nextTurnQueue/Services/NextTurnQueueStore.ts";
import {
  CommandId,
  EventId,
  MessageId,
  OrchestrationCommand,
  OrchestrationEvent,
} from "@t3tools/contracts";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Metric,
  Option,
  PubSub,
  Schema,
  Semaphore,
  ServiceMap,
  Stream,
} from "effect";
import { coordinatedWorkflow, managedThread } from "../../threadOrchestrator/gate.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";
import {
  isScratchProject,
  isScratchThreadFolder,
  scratchThreadFolderName,
} from "@t3tools/shared/scratchProject";

import {
  PerformanceStageProbe,
  measurePerformanceStage,
  metricAttributes,
  orchestrationCommandAckDuration,
  orchestrationCommandsTotal,
  orchestrationCommandDuration,
} from "../../observability/Metrics.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import {
  OrchestrationOverloadError,
  OrchestrationCommandIdConflictError,
  OrchestrationCommandInvariantError,
  ThreadTurnNotReadyError,
  OrchestrationCommandPreviouslyRejectedError,
  type OrchestrationDispatchError,
} from "../Errors.ts";
import { decideOrchestrationCommand, GLOBAL_PIN_AGGREGATE_ID } from "../decider.ts";
import { observeReadModelRetention } from "../readModelRetention.ts";
import { createEmptyReadModel, projectEvent } from "../projector.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
  type ControlOrigin,
} from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { DiskSpaceMonitor } from "../../storage/DiskSpaceMonitor.ts";
import { makeStorageMaintenanceLock } from "../../storage/StorageMaintenanceLock.ts";
import { withStartupPhaseTiming } from "../../startupTiming.ts";

interface CommandEnvelope {
  command: OrchestrationCommand;
  guard?: import("../Services/OrchestrationEngine.ts").OrchestrationCommandGuard;
  workspaceWrite?: WorkspaceWrite | null;
  result: Deferred.Deferred<{ sequence: number }, OrchestrationDispatchError>;
  startedAtMs: number;
  admissionOrder: number;
  controlCommitted?: boolean;
  controlCommittedAt?: number;
  controlClaimed?: boolean;
  controlExpired?: boolean;
  controlOrigin?: ControlOrigin;
  controlFinished?: Deferred.Deferred<void, OrchestrationOverloadError>;
  workspace?: { path: string; branch: string | null; projectCwd: string };
}

function commandToAggregateRef(command: OrchestrationCommand): {
  readonly aggregateKind: "project" | "thread";
  readonly aggregateId: ProjectId | ThreadId;
} {
  switch (command.type) {
    case "project.create":
    case "project.scratch.create":
    case "project.meta.update":
    case "project.delete":
    case "project.memory.save":
    case "project.memory.update":
    case "project.memory.delete":
    case "project.skills.replace":
    case "project.workflow.create":
    case "project.workflow.delete":
    case "project.workflow.upsert":
    case "project.workflow.archive":
    case "project.workflow.unarchive":
    case "project.code-review-workflow.create":
    case "project.code-review-workflow.delete":
    case "project.code-review-workflow.upsert":
    case "project.investigation-workflow.create":
    case "project.investigation-workflow.delete":
    case "project.investigation-workflow.upsert":
    case "project.debug-workflow.create":
    case "project.debug-workflow.delete":
    case "project.debug-workflow.upsert":
      return {
        aggregateKind: "project",
        aggregateId: command.projectId,
      };
    default:
      return {
        aggregateKind: "thread",
        aggregateId: command.threadId,
      };
  }
}

function controlCommandConflict(existing: CommandEnvelope, command: OrchestrationCommand) {
  const accepted = commandToAggregateRef(existing.command);
  const incoming = commandToAggregateRef(command);
  return accepted.aggregateKind === incoming.aggregateKind &&
    accepted.aggregateId === incoming.aggregateId
    ? undefined
    : new OrchestrationCommandIdConflictError({
        commandId: command.commandId,
        receiptAggregateKind: accepted.aggregateKind,
        receiptAggregateId: accepted.aggregateId,
        commandAggregateKind: incoming.aggregateKind,
        commandAggregateId: incoming.aggregateId,
      });
}

/** Commands whose decision reads live provider snapshots (read-only workflow certification). */
const COMMANDS_READING_PROVIDER_SNAPSHOTS: ReadonlySet<string> = new Set([
  "thread.turn.start",
  "project.workflow.create",
  "project.code-review-workflow.create",
  "project.investigation-workflow.create",
  "project.debug-workflow.create",
]);

/** Only unclaimed control delivery expires; a running side effect keeps its lease. */
export const ControlDeliveryClock = ServiceMap.Reference<() => number>(
  "f5/orchestration/ControlDeliveryClock",
  { defaultValue: () => Date.now },
);
const CONTROL_DELIVERY_TIMEOUT_MS = 30_000;

const makeOrchestrationEngine = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const queueHolds = makeQueueHolds(sql);
  const transitions = yield* Effect.serviceOption(WorkspaceTransitions);
  const queueStore = yield* Effect.serviceOption(NextTurnQueueStore);
  const commitSideEffects = makeCommitSideEffects({ sql, transitions, queueStore });
  const eventStore = yield* OrchestrationEventStore;
  const commandReceiptRepository = yield* OrchestrationCommandReceiptRepository;
  const projectionPipeline = yield* OrchestrationProjectionPipeline;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const workspaceGit = yield* Effect.serviceOption(GitCore);
  const maintenanceLock = yield* makeStorageMaintenanceLock;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
  const sessionDirectory = yield* Effect.serviceOption(ProviderSessionDirectory);
  const diskSpaceMonitor = yield* Effect.serviceOption(DiskSpaceMonitor);

  let readModel = createEmptyReadModel(new Date().toISOString());
  const nativeReconciledThreads = new Set<string>();
  let hasDeletedThreads = false;
  // Threads whose activity history is still only in SQLite (coldThreadActivities.ts).
  const coldThreadIds = new Set<ThreadId>();
  // A command reads `readModel`, works on a copy and replaces it; an on-demand
  // load replaces it too. Each holds this permit from its first read to its
  // write, so neither overwrites the other with a model it read earlier.
  const readModelWrites = Semaphore.makeUnsafe(1);

  type ColdLoadReason = "event" | "replay" | "on-demand";

  /**
   * Reads the retained activities of the cold threads among `threadIds`. A
   * deleted thread holds no history in memory, so it gets none and reads nothing.
   */
  const readColdThreadActivities = (threadIds: Iterable<ThreadId>) =>
    Effect.gen(function* () {
      const loaded = new Map<ThreadId, OrchestrationThread["activities"]>();
      const read = projectionSnapshotQuery.getRetainedThreadActivities;
      if (!read || coldThreadIds.size === 0) return loaded;
      for (const threadId of new Set(threadIds)) {
        if (!coldThreadIds.has(threadId)) continue;
        const thread = readModel.threads.find((entry) => entry.id === threadId);
        loaded.set(threadId, !thread || thread.deletedAt !== null ? [] : yield* read(threadId));
      }
      return loaded;
    });

  /**
   * Puts loaded activities into `readModel`, for the threads that are still
   * cold, and keeps them for the rest of the run. Callers hold `readModelWrites`.
   * Each load is logged with its reason: the memory saved at startup lasts
   * only while archived threads stay cold.
   */
  const keepColdThreadActivities = (
    loaded: ReadonlyMap<ThreadId, OrchestrationThread["activities"]>,
    reason: ColdLoadReason,
  ) =>
    Effect.suspend(() => {
      const fresh = new Map([...loaded].filter(([threadId]) => coldThreadIds.has(threadId)));
      if (fresh.size === 0) return Effect.void;
      readModel = withThreadActivities(readModel, fresh);
      let activities = 0;
      for (const [threadId, entries] of fresh) {
        coldThreadIds.delete(threadId);
        activities += entries.length;
      }
      return Effect.logInfo("loaded activities of threads archived before startup", {
        reason,
        threads: fresh.size,
        activities,
        coldThreads: coldThreadIds.size,
      });
    });

  /** Reads and keeps in one step. Callers hold `readModelWrites`. */
  const warmThreads = (threadIds: Iterable<ThreadId>, reason: ColdLoadReason) =>
    readColdThreadActivities(threadIds).pipe(
      Effect.flatMap((loaded) => keepColdThreadActivities(loaded, reason)),
    );

  /**
   * Publishes the read model that results from `events`. A cold thread an
   * event reached was projected from its partial activities, so they are
   * replaced by what SQLite holds, which includes the event. This covers a
   * command on the thread and an event no command named, such as a workflow
   * restoring its threads. A failed load leaves the thread cold, still flagged
   * `activitiesOmitted`, and the next event or reader retries it.
   */
  const publishReadModel = (
    next: OrchestrationReadModel,
    events: ReadonlyArray<OrchestrationEvent>,
  ) =>
    Effect.gen(function* () {
      hasDeletedThreads ||= events.some((event) => event.type === "thread.deleted");
      readModel = hasDeletedThreads ? withoutDeletedThreadDetails(next) : next;
      if (coldThreadIds.size === 0) return;
      yield* warmThreads(
        events.flatMap((event) => eventThreadId(event) ?? []),
        "event",
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("failed to load activities for a cold thread after commit", {
            cause,
          }),
        ),
      );
    });

  const controlNow = yield* ControlDeliveryClock;
  const admission = yield* makeCommandAdmission<CommandEnvelope>();
  const controlReservations = new Map<string, CommandEnvelope>();
  let admissionOrder = 0;
  let accepting = true;
  const stoppedSequences = new Map<string, number>();
  const releaseControl = (commandId: string) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const envelope = controlReservations.get(commandId);
        if (!envelope) return;
        controlReservations.delete(commandId);
        yield* admission.release(envelope);
        if (envelope.controlFinished) yield* Deferred.succeed(envelope.controlFinished, undefined);
      }),
    );
  const releaseEnvelopeAdmission = (envelope: CommandEnvelope) =>
    envelope.controlCommitted
      ? Effect.void
      : isControlCommand(envelope.command)
        ? releaseControl(envelope.command.commandId)
        : admission.release(envelope);
  yield* registerShutdown("orchestration-admission", "admission", () =>
    Effect.sync(() => {
      accepting = false;
    }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* admission.close;
      for (const envelope of admission.pending()) {
        yield* Deferred.fail(
          envelope.result,
          new OrchestrationOverloadError({
            lane: isControlCommand(envelope.command) ? "control" : "ordinary",
            reason: "closed",
          }),
        );
        if (envelope.controlFinished)
          yield* Deferred.fail(
            envelope.controlFinished,
            new OrchestrationOverloadError({ lane: "control", reason: "closed" }),
          );
        yield* admission.release(envelope);
      }
      controlReservations.clear();
    }),
  );
  const probe = yield* PerformanceStageProbe;
  const eventPubSub = yield* PubSub.unbounded<OrchestrationEvent>();

  const readSteerFallback = (command: OrchestrationCommand) =>
    Effect.gen(function* () {
      if (command.type !== "thread.turn.start" && command.type !== "thread.turn.steer")
        return false;
      const rows = yield* sql<{
        readonly event: string;
      }>`SELECT d.event_json AS event FROM provider_turn_deliveries d JOIN next_turn_queue q ON q.command_id = d.command_id WHERE d.command_id = ${command.commandId} AND d.thread_id = ${command.threadId} AND d.state = 'rejected' AND d.certainty = 'not_sent' AND q.last_error_code = 'steer_queued' AND q.deleted_at IS NULL`;
      return rows.some(
        (row) =>
          Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationEvent))(row.event).type ===
          "thread.turn-steer-requested",
      );
    }).pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.readSteerFallback")));
  const workspaceWaitError = (
    command: Extract<OrchestrationCommand, { type: "thread.turn.start" | "thread.turn.steer" }>,
    detail: string,
  ) => new ThreadTurnNotReadyError({ threadId: command.threadId, detail });

  const processEnvelope = (envelope: CommandEnvelope): Effect.Effect<void> => {
    const dispatchStartSequence = readModel.snapshotSequence;
    // Events this dispatch appended. Reconcile republishes only these: a
    // shared state directory can contain events another server already
    // handled, and republishing them starts a second provider turn.
    const appendedEventIds = new Set<OrchestrationEvent["eventId"]>();
    let commandReadModel = readModel;
    const processingStartedAtMs = Date.now();
    const aggregateRef = commandToAggregateRef(envelope.command);
    const baseMetricAttributes = {
      commandType: envelope.command.type,
      aggregateKind: aggregateRef.aggregateKind,
    } as const;
    const reconcileReadModelAfterDispatchFailure = Effect.gen(function* () {
      const persistedEvents = yield* Stream.runCollect(
        eventStore.readFromSequence(dispatchStartSequence, Number.MAX_SAFE_INTEGER),
      ).pipe(Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)));
      if (persistedEvents.length === 0) {
        return;
      }

      let nextReadModel = commandReadModel;
      for (const persistedEvent of persistedEvents) {
        nextReadModel = yield* projectEvent(nextReadModel, persistedEvent);
      }
      yield* publishReadModel(nextReadModel, persistedEvents);

      for (const persistedEvent of persistedEvents) {
        if (appendedEventIds.has(persistedEvent.eventId)) {
          yield* PubSub.publish(eventPubSub, persistedEvent);
        }
      }
    });

    return Effect.exit(
      Effect.gen(function* () {
        yield* Effect.annotateCurrentSpan({
          "orchestration.command_id": envelope.command.commandId,
          "orchestration.command_type": envelope.command.type,
          "orchestration.aggregate_kind": aggregateRef.aggregateKind,
          "orchestration.aggregate_id": aggregateRef.aggregateId,
        });

        const existingReceipt = yield* commandReceiptRepository.getByCommandId({
          commandId: envelope.command.commandId,
        });
        const steerFallback =
          Option.isSome(existingReceipt) && (yield* readSteerFallback(envelope.command));
        if (Option.isSome(existingReceipt) && !steerFallback) {
          const receipt = existingReceipt.value;
          let matchesAggregate =
            receipt.aggregateKind === aggregateRef.aggregateKind &&
            receipt.aggregateId === aggregateRef.aggregateId;
          // Old accepted pin receipts used the global event aggregate. Verify the
          // original event's anchor instead of trusting that shared aggregate.
          if (
            !matchesAggregate &&
            receipt.status === "accepted" &&
            receipt.aggregateKind === "project" &&
            receipt.aggregateId === GLOBAL_PIN_AGGREGATE_ID &&
            (envelope.command.type === "thread.pins.replace" ||
              envelope.command.type === "thread.pins.import-legacy")
          ) {
            const events = yield* Stream.runCollect(
              eventStore.readFromSequence(receipt.resultSequence - 1, 1),
            );
            const event = events[0];
            matchesAggregate =
              event !== undefined &&
              event.sequence === receipt.resultSequence &&
              event.commandId === envelope.command.commandId &&
              ((envelope.command.type === "thread.pins.replace" &&
                event.type === "thread.pins-replaced") ||
                (envelope.command.type === "thread.pins.import-legacy" &&
                  event.type === "thread.legacy-pins-imported")) &&
              event.payload.threadId === envelope.command.threadId;
          }
          if (!matchesAggregate) {
            return yield* new OrchestrationCommandIdConflictError({
              commandId: envelope.command.commandId,
              receiptAggregateKind: existingReceipt.value.aggregateKind,
              receiptAggregateId: existingReceipt.value.aggregateId,
              commandAggregateKind: aggregateRef.aggregateKind,
              commandAggregateId: aggregateRef.aggregateId,
            });
          }
          if (existingReceipt.value.status === "accepted") {
            const command = envelope.command;
            if (
              (command.type === "project.workflow.delete" ||
                command.type === "project.code-review-workflow.delete" ||
                command.type === "project.investigation-workflow.delete") &&
              command.deleteThreads === true
            ) {
              const rows = yield* sql<{ threadId: ThreadId }>`
                SELECT stream_id AS "threadId" FROM orchestration_events
                WHERE command_id = ${command.commandId}
                  AND sequence <= ${receipt.resultSequence}
                  AND event_type = 'thread.deleted'
                ORDER BY sequence
              `.pipe(
                Effect.mapError(toPersistenceSqlError("OrchestrationEngine.readDeletedThreadIds")),
              );
              return {
                sequence: receipt.resultSequence,
                deletedThreadIds: rows.map((row) => row.threadId),
              };
            }
            return {
              sequence: existingReceipt.value.resultSequence,
            };
          }
          return yield* new OrchestrationCommandPreviouslyRejectedError({
            commandId: envelope.command.commandId,
            detail: existingReceipt.value.error ?? "Previously rejected.",
          });
        }

        const command = envelope.command;
        if ("threadId" in command && nativeReconciledThreads.has(command.threadId)) {
          const turnId =
            "turnId" in command
              ? command.turnId
              : command.type === "thread.activity.append"
                ? command.activity.turnId
                : command.type === "thread.proposed-plan.upsert"
                  ? command.proposedPlan.turnId
                  : command.type === "thread.command-execution.record"
                    ? command.commandExecution.turnId
                    : command.type === "thread.file-change.record"
                      ? command.fileChange.turnId
                      : command.type === "thread.session.set"
                        ? (command.session.activeTurnId ?? command.settledTurnId)
                        : undefined;
          if (
            turnId &&
            (yield* sql`SELECT 1 FROM native_history_retired_turns WHERE thread_id = ${command.threadId} AND turn_id = ${turnId}`)
              .length
          )
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "This turn was retired by verified native history reconciliation.",
            });
        }

        if (
          envelope.command.type === "thread.turn.start" ||
          envelope.command.type === "thread.turn.steer" ||
          envelope.command.type === "thread.conversation.revert" ||
          envelope.command.type === "thread.native-history.reconcile"
        ) {
          const active = yield* sql<{
            readonly operationId: string;
          }>`SELECT operation_id AS "operationId" FROM rewind_requests WHERE thread_id = ${envelope.command.threadId}`;
          if (
            active.length &&
            !(
              envelope.command.type === "thread.conversation.revert" &&
              active[0]?.operationId === envelope.command.operationId
            )
          ) {
            if (
              envelope.command.type === "thread.turn.start" &&
              envelope.command.dispatchSource === "next-turn-queue"
            )
              return yield* new ThreadTurnNotReadyError({
                threadId: envelope.command.threadId,
                detail: "A conversation rewind is awaiting completion or reconciliation.",
              });
            return yield* new OrchestrationCommandInvariantError({
              commandType: envelope.command.type,
              detail: "A conversation rewind is awaiting completion or reconciliation.",
            });
          }
        }
        if (envelope.command.type === "thread.turn.start" && diskSpaceMonitor._tag === "Some") {
          // A CLI that runs out of disk mid-turn drops transcript entries and
          // the thread cannot resume, so a new turn waits for free space.
          // Queued turns retry on their own; anything else is rejected for
          // good and must be sent again.
          const hold = yield* diskSpaceMonitor.value.turnStartHold;
          if (hold !== null) {
            if (envelope.command.dispatchSource === "next-turn-queue")
              return yield* new ThreadTurnNotReadyError({
                threadId: envelope.command.threadId,
                detail: `${hold} The queued turn starts once there is room.`,
              });
            return yield* new OrchestrationCommandInvariantError({
              commandType: envelope.command.type,
              detail: `${hold} Then send the turn again.`,
            });
          }
        }
        if (envelope.command.type === "thread.conversation.revert") {
          const command = envelope.command;
          const operations = yield* sql<{
            threadId: string;
            targetMessageId: string;
            mode: string;
          }>`SELECT thread_id AS "threadId", target_message_id AS "targetMessageId", mode FROM rewind_operations WHERE operation_id = ${command.operationId}`;
          const requests = yield* sql<{
            payload: string;
          }>`SELECT payload_json AS payload FROM rewind_requests WHERE operation_id = ${command.operationId}`;
          if (
            operations.some(
              (operation) =>
                operation.threadId !== command.threadId ||
                operation.targetMessageId !== command.targetMessageId ||
                (operation.mode === "conversation-and-files") !== command.restoreFiles,
            ) ||
            requests.some((row) => {
              const request = JSON.parse(row.payload);
              return (
                request.threadId !== command.threadId ||
                request.targetMessageId !== command.targetMessageId ||
                request.restoreFiles !== command.restoreFiles
              );
            })
          )
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "That rewind identifier belongs to a different request.",
            });
        }
        if (
          envelope.command.type === "thread.turn.start" ||
          envelope.command.type === "thread.turn.steer"
        ) {
          const command = envelope.command;
          const thread = readModel.threads.find((entry) => entry.id === command.threadId);
          if (
            Option.isSome(queueStore) &&
            (yield* queueStore.value.listByThread(command.threadId)).state.worktreeBlockToken
          )
            return yield* workspaceWaitError(
              command,
              "Workspace preparation is still in progress. Wait for it to finish.",
            );
          if (thread?.worktreePath || envelope.workspace) {
            const project = readModel.projects.find(
              (entry) => entry.id === thread?.projectId && entry.deletedAt === null,
            );
            if (
              !thread ||
              !envelope.workspace ||
              envelope.workspace.path !== thread.worktreePath ||
              envelope.workspace.branch !== thread.branch ||
              envelope.workspace.projectCwd !== project?.workspaceRoot
            )
              return yield* workspaceWaitError(
                command,
                "The workspace changed during verification. Retry the request.",
              );
          }
        }

        const checkWorkspaceBarrier = Effect.gen(function* () {
          const command = envelope.command;
          if (!("threadId" in command)) return;
          const changingWorkspace =
            command.type === "thread.meta.update" &&
            (command.branch !== undefined || command.worktreePath !== undefined);
          const executing =
            command.type === "thread.turn.start" ||
            command.type === "thread.turn.steer" ||
            command.type === "thread.checkpoint.revert" ||
            command.type === "thread.conversation.revert" ||
            command.type === "thread.compact.request" ||
            (command.type === "thread.compacted.record" &&
              command.freshSessionGuard !== undefined) ||
            command.type === "thread.approval.respond" ||
            command.type === "thread.user-input.respond";
          if (!changingWorkspace && !executing) return;
          const active = Option.isSome(transitions)
            ? yield* transitions.value.forThread(command.threadId, true).pipe(
                Effect.mapError(
                  (error) =>
                    new OrchestrationCommandInvariantError({
                      commandType: command.type,
                      detail: error.message,
                    }),
                ),
              )
            : null;
          if (active && active.operationId !== envelope.workspaceWrite?.operationId)
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "A workspace switch is still running. Wait for it to finish.",
            });
          if (!changingWorkspace || command.type !== "thread.meta.update") return;
          const thread = readModel.threads.find((entry) => entry.id === command.threadId);
          const changed =
            thread &&
            ((command.branch !== undefined && command.branch !== thread.branch) ||
              (command.worktreePath !== undefined && command.worktreePath !== thread.worktreePath));
          if (!changed) return;
          const write = envelope.workspaceWrite;
          if (
            !write ||
            !thread ||
            thread.branch !== write.expected.branch ||
            thread.worktreePath !== write.expected.worktreePath ||
            (write.verifyObservation &&
              (thread.session?.activeTurnId || thread.latestTurn?.state === "running")) ||
            (!write.operationId &&
              !write.observation &&
              (thread.session?.updatedAt ?? null) !== write.expected.sessionUpdatedAt)
          )
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "Workspace changes require a verified transition and unchanged context.",
            });
          const token =
            write.operationId && active && Option.isSome(queueStore)
              ? (yield* queueStore.value.listByThread(command.threadId)).state.worktreeBlockToken
              : undefined;
          if (
            token !== undefined &&
            active &&
            token !== active.setupOwnerToken &&
            !(token === null && active.setupOwnerToken !== null && active.setupOwnerOperationId)
          )
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "Workspace setup ownership changed before metadata commit.",
            });
          if (
            write.operationId &&
            (!active || active.phase !== "applied" || active.version !== write.version)
          )
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "The workspace transition changed before metadata commit.",
            });
        });
        yield* checkWorkspaceBarrier;

        if (
          envelope.command.type === "project.meta.update" &&
          envelope.command.workspaceRoot !== undefined
        ) {
          const command = envelope.command;
          const project = readModel.projects.find((entry) => entry.id === command.projectId);
          if (
            project &&
            project.workspaceRoot !== command.workspaceRoot &&
            readModel.threads.some(
              (thread) => thread.projectId === project.id && thread.deletedAt === null,
            )
          )
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail:
                "Conversations still reference this project workspace. Create a separate project for the new workspace.",
            });
        }
        const nativeRemovedMessageIds =
          envelope.command.type === "thread.native-history.reconcile" &&
          envelope.command.removedTurnIds.length
            ? (yield* sql<{ pendingMessageId: string | null; assistantMessageId: string | null }>`
              SELECT pending_message_id AS "pendingMessageId", assistant_message_id AS "assistantMessageId"
              FROM projection_turns WHERE thread_id = ${envelope.command.threadId}
                AND ${sql.in("turn_id", envelope.command.removedTurnIds)}
            `).flatMap((row) =>
                [row.pendingMessageId, row.assistantMessageId].flatMap((id) =>
                  id ? [MessageId.make(id)] : [],
                ),
              )
            : [];
        if (hasDeletedThreads && projectionSnapshotQuery.getRetainedThreadDetails)
          commandReadModel = yield* hydrateDeciderReadModel(
            readModel,
            envelope.command,
            projectionSnapshotQuery.getRetainedThreadDetails,
          );
        if (envelope.guard && !envelope.guard(commandReadModel))
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: "The action is no longer current.",
          });
        const eventBase = yield* decideOrchestrationCommand({
          nativeRemovedMessageIds,
          command: envelope.command,
          readModel: commandReadModel,
          ...(COMMANDS_READING_PROVIDER_SNAPSHOTS.has(envelope.command.type) &&
          providerRegistry._tag === "Some"
            ? { providerInstances: yield* providerRegistry.value.getProviders }
            : {}),
        });
        const eventBases = Array.isArray(eventBase) ? eventBase : [eventBase];
        yield* envelope.workspaceWrite?.verifyObservation ?? Effect.void;
        const committedCommand = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* checkWorkspaceBarrier;
              if (envelope.guard?.inTransaction && !(yield* envelope.guard.inTransaction))
                return yield* new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "The action is no longer current.",
                });
              yield* envelope.workspaceWrite?.commitObservation ?? Effect.void;
              if (
                envelope.command.type === "thread.compacted.record" &&
                envelope.command.freshSessionGuard
              ) {
                const command = envelope.command;
                const guard = envelope.command.freshSessionGuard;
                const thread = commandReadModel.threads.find(
                  (entry) => entry.id === command.threadId,
                );
                const workflow = commandReadModel.planningWorkflows.find(
                  (entry) => entry.id === guard.workflowId,
                );
                const implementation = workflow?.implementation;
                const project = commandReadModel.projects.find(
                  (entry) => entry.id === thread?.projectId,
                );
                const changed = new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail:
                    "Apply Reviews or its implementation thread changed during context recovery.",
                });
                if (
                  !workflow ||
                  workflow.deletedAt ||
                  workflow.archivedAt ||
                  (workflow.maxCostUsd != null && workflow.totalCostUsd >= workflow.maxCostUsd) ||
                  implementation?.threadId !== command.threadId ||
                  implementation.status !== "applying_reviews" ||
                  implementation.revisionAttempt !== guard.attempt ||
                  implementation.revisionDispatchCommandId !== guard.dispatchCommandId ||
                  implementation.revisionCompaction?.requestId !== guard.requestId ||
                  implementation.revisionCompaction.recordCommandId !== command.commandId ||
                  command.compaction.freshSessionRecordId !== command.commandId ||
                  !thread ||
                  thread.deletedAt ||
                  thread.archivedAt ||
                  thread.lastInteractionAt !== guard.lastInteractionAt ||
                  thread.branch !== guard.branch ||
                  thread.worktreePath !== guard.worktreePath ||
                  thread.model !== guard.model ||
                  thread.projectId !== workflow.projectId ||
                  project?.deletedAt !== null ||
                  project.workspaceRoot !== guard.workspaceRoot ||
                  thread.session?.status === "starting" ||
                  thread.session?.status === "running" ||
                  thread.session?.activeTurnId != null ||
                  thread.latestTurn?.state === "running"
                )
                  return yield* changed;
                const competing = yield* sql<{ id: string }>`
                  SELECT delivery.delivery_id AS id FROM provider_turn_deliveries AS delivery
                  WHERE delivery.thread_id = ${command.threadId}
                    AND (delivery.state IN ('pending', 'sending', 'ambiguous')
                      OR (delivery.state = 'accepted' AND delivery.reservation_released_at IS NULL
                        AND ${thread.session?.status === "stopped" ? 1 : 0} = 0
                        AND NOT EXISTS (
                          SELECT 1 FROM projection_turns AS turn WHERE turn.thread_id = delivery.thread_id
                            AND turn.turn_id = delivery.provider_turn_id AND turn.completed_at IS NOT NULL
                        )))
                  UNION ALL
                  SELECT thread_id AS id FROM provider_handoff_state
                  WHERE thread_id = ${command.threadId} AND pending_json IS NOT NULL
                  LIMIT 1
                `;
                if (competing.length > 0) return yield* changed;
                if (guard.binding) {
                  const reset = yield* sql`
                    UPDATE provider_session_runtime
                    SET resume_cursor_json = NULL,
                        runtime_payload_json = json_set(COALESCE(runtime_payload_json, '{}'),
                          '$.sessionGeneration', ${guard.binding.generation + 1},
                          '$.compactionRetiredGeneration', ${guard.binding.generation},
                          '$.activeTurnId', NULL)
                    WHERE thread_id = ${command.threadId}
                      AND provider_name = ${guard.binding.provider}
                      AND COALESCE(provider_instance_id, provider_name) = ${guard.binding.instanceId}
                      AND status = 'stopped'
                      AND COALESCE(json_extract(runtime_payload_json, '$.sessionGeneration'), 0) = ${guard.binding.generation}
                    RETURNING thread_id
                  `;
                  if (reset.length !== 1) return yield* changed;
                } else {
                  const bindings = yield* sql`
                    SELECT thread_id FROM provider_session_runtime WHERE thread_id = ${command.threadId}
                  `;
                  if (bindings.length > 0) return yield* changed;
                }
              }
              if (envelope.command.type === "thread.settle") {
                const command = envelope.command;
                if (command.settledBy !== "user" && (yield* managedThread(sql, command.threadId)))
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "Stop orchestration before settling this thread automatically.",
                  });
                const [blocked] = yield* sql<{
                  request: number;
                  queued: number;
                  background: number;
                  scripts: number;
                  watch: number;
                }>`SELECT
                  (EXISTS(SELECT 1 FROM projection_pending_approvals WHERE thread_id=${command.threadId} AND status='pending')
                    OR EXISTS(SELECT 1 FROM projection_pending_user_inputs WHERE thread_id=${command.threadId} AND resolution IS NULL)) AS request,
                  (EXISTS(SELECT 1 FROM next_turn_queue WHERE thread_id=${command.threadId} AND deleted_at IS NULL)
                    OR EXISTS(SELECT 1 FROM next_turn_queue_quarantine WHERE thread_id=${command.threadId})
                    OR EXISTS(SELECT 1 FROM next_turn_queue_state WHERE thread_id=${command.threadId} AND worktree_block_token IS NOT NULL)) AS queued,
                  EXISTS(SELECT 1 FROM projection_thread_background_work WHERE thread_id=${command.threadId} AND active=1) AS background,
                  EXISTS(SELECT 1 FROM thread_settlement_hooks WHERE thread_id=${command.threadId} AND state IN ('pending','running','orphaned')) AS scripts,
                  (${command.settledBy === "auto" ? 1 : 0}=1 AND EXISTS(SELECT 1 FROM thread_pull_request_watches WHERE thread_id=${command.threadId})) AS watch`;
                // The reason is shown to the user, so it names what to clear first.
                const blocker = blocked?.request
                  ? "This thread is waiting on an approval or question. Answer it before settling."
                  : blocked?.queued
                    ? "This thread has a queued message. Send it or remove it from the queue before settling."
                    : blocked?.background
                      ? "This thread still has background work running. Stop it before settling."
                      : blocked?.scripts
                        ? "Settlement scripts from an earlier settle are still running or need attention."
                        : blocked?.watch
                          ? "This thread is watching a pull request."
                          : null;
                if (blocker !== null)
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: blocker,
                  });
              }
              if (
                envelope.command.type === "thread.turn.start" &&
                envelope.command.dispatchSource === "next-turn-queue"
              ) {
                const recovery = yield* sql<{ state: string | null }>`
                  SELECT l.state FROM next_turn_queue q
                  LEFT JOIN usage_limit_resumes l ON l.thread_id = q.thread_id
                    AND l.limit_key = q.schedule_limit_key
                  WHERE q.command_id = ${envelope.command.commandId}
                    AND q.schedule_reason = 'usage_limit_reset'
                `;
                if (recovery.length > 0 && recovery[0]?.state !== "scheduled")
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: envelope.command.type,
                    detail:
                      "The scheduled usage-limit continuation was cancelled before acceptance.",
                  });
              }
              const committedEvents: OrchestrationEvent[] = [];
              let nextReadModel = commandReadModel;

              for (const nextEvent of eventBases) {
                // Workflow stages bypass the ordinary submission queue. Keep an existing
                // human receipt, and identify generated prompts before projecting them.
                if (
                  nextEvent.type === "thread.message-sent" &&
                  nextEvent.payload.role === "user" &&
                  nextEvent.commandId &&
                  envelope.command.type === "thread.turn.start" &&
                  coordinatedWorkflow(nextReadModel, nextEvent.payload.threadId)
                ) {
                  yield* stampSubmissionSource(
                    nextEvent.commandId,
                    nextEvent.payload.threadId,
                    "automation",
                  ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                }
                // Stamp the durable event as well as the live push so recall behaves
                // identically before and after reconnecting or replaying history.
                const authorship =
                  nextEvent.type === "thread.message-sent" &&
                  nextEvent.payload.role === "user" &&
                  nextEvent.commandId
                    ? envelope.command.type === "thread.turn.start" &&
                      envelope.command.presentation === "continuation"
                      ? "automation"
                      : yield* readSubmissionSource(
                          nextEvent.commandId,
                          nextEvent.payload.threadId,
                        ).pipe(Effect.provideService(SqlClient.SqlClient, sql))
                    : undefined;
                const savedEvent = yield* eventStore.append(
                  nextEvent.type === "thread.message-sent" && authorship === "automation"
                    ? { ...nextEvent, payload: { ...nextEvent.payload, authorship } }
                    : nextEvent,
                );
                appendedEventIds.add(savedEvent.eventId);
                nextReadModel = yield* measurePerformanceStage(
                  probe,
                  "engine.readModelProjection",
                  projectEvent(nextReadModel, savedEvent),
                );
                yield* projectionPipeline.projectEvent(savedEvent, {
                  deferCursor: projectionPipeline.commitCursors !== undefined,
                });
                yield* commitSideEffects(savedEvent, {
                  commandType: envelope.command.type,
                  steerFallback,
                  readModel: nextReadModel,
                });
                committedEvents.push(savedEvent);
              }

              const lastSavedEvent = committedEvents.at(-1) ?? null;
              if (lastSavedEvent === null) {
                if (envelope.command.type === "thread.import") {
                  // A concurrent import may already have applied this history.
                  const lastSequence = nextReadModel.snapshotSequence;
                  yield* commandReceiptRepository.upsert({
                    commandId: envelope.command.commandId,
                    aggregateKind: aggregateRef.aggregateKind,
                    aggregateId: aggregateRef.aggregateId,
                    acceptedAt: new Date().toISOString(),
                    resultSequence: lastSequence,
                    status: "accepted",
                    error: null,
                  });
                  return { committedEvents, lastSequence, nextReadModel } as const;
                }
                return yield* new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "Command produced no events.",
                });
              }

              yield* commandReceiptRepository.upsert({
                commandId: envelope.command.commandId,
                aggregateKind: aggregateRef.aggregateKind,
                aggregateId: aggregateRef.aggregateId,
                acceptedAt: lastSavedEvent.occurredAt,
                resultSequence: lastSavedEvent.sequence,
                status: "accepted",
                error: null,
              });

              if (Option.isSome(transitions) && envelope.workspaceWrite?.operationId) {
                const record = yield* transitions.value
                  .get(envelope.workspaceWrite.operationId)
                  .pipe(Effect.orDie);
                if (
                  !record ||
                  record.phase !== "applied" ||
                  record.version !== envelope.workspaceWrite.version
                )
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: envelope.command.type,
                    detail: "Workspace transition completion lost its reservation.",
                  });
                if (
                  record.intent === "use_project_checkout" &&
                  record.setupOwnerOperationId &&
                  record.operationId === `work-locally:${record.setupOwnerOperationId}` &&
                  record.result?.worktreePath === null
                ) {
                  // Consume only this setup handoff's ownership in the completion transaction.
                  // Manual and unrelated pauses remain untouched.
                  const consumed = yield* sql`UPDATE next_turn_queue_state SET
                    worktree_block_token=NULL,
                    revision=revision+1
                    WHERE thread_id=${record.threadId} AND (worktree_block_token IS NULL OR worktree_block_token=${record.setupOwnerOperationId})
                    RETURNING thread_id`;
                  if (consumed.length > 0) {
                    for (const reason of [
                      "worktree_setup_failed",
                      "worktree_setup_cancelled",
                      "worktree_setup_cancelled_kept",
                    ] as const) {
                      for (const token of [record.setupOwnerOperationId, null])
                        yield* queueHolds
                          .releaseHold({
                            threadId: record.threadId,
                            kind: "workspace",
                            onlyIfReason: reason,
                            onlyIfToken: token,
                            actor: "workspace-transition",
                          })
                          .pipe(Effect.orDie);
                    }
                  }
                }
                yield* transitions.value
                  .update(record, { phase: "completed", error: null })
                  .pipe(Effect.orDie);
              }
              if (projectionPipeline.commitCursors)
                yield* projectionPipeline.commitCursors(lastSavedEvent);
              return {
                committedEvents,
                lastSequence: lastSavedEvent.sequence,
                nextReadModel,
              } as const;
            }),
          )
          .pipe(
            Effect.catchTag("SqlError", (sqlError) =>
              Effect.fail(
                toPersistenceSqlError("OrchestrationEngine.processEnvelope:transaction")(sqlError),
              ),
            ),
          );

        for (const event of committedCommand.committedEvents)
          if (event.type === "thread.reverted" && event.payload.removedTurnIds?.length)
            nativeReconciledThreads.add(event.payload.threadId);
        yield* publishReadModel(committedCommand.nextReadModel, committedCommand.committedEvents);
        for (const [index, event] of committedCommand.committedEvents.entries()) {
          if (isControlEvent(event)) {
            envelope.controlCommitted = true;
            envelope.controlCommittedAt = controlNow();
          }
          if (
            event.type === "thread.session-stop-requested" ||
            event.type === "thread.archived" ||
            (event.type === "thread.turn-interrupt-requested" && event.payload.turnId === undefined)
          ) {
            stoppedSequences.set(event.payload.threadId, event.sequence);
            const cancelled = yield* admission.cancelQueued(
              (queued) =>
                (queued.command.type === "thread.turn.start" ||
                  queued.command.type === "thread.turn.steer") &&
                queued.command.threadId === event.payload.threadId &&
                queued.admissionOrder < envelope.admissionOrder,
            );
            for (const pending of cancelled)
              yield* Deferred.fail(
                pending.result,
                new OrchestrationOverloadError({ lane: "ordinary", reason: "superseded" }),
              );
          }
          if (event.type === "thread.deleted") stoppedSequences.delete(event.payload.threadId);
          yield* PubSub.publish(eventPubSub, event);
          if (index === 0) {
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationCommandAckDuration,
                metricAttributes({
                  ...baseMetricAttributes,
                  ackEventType: event.type,
                }),
              ),
              Duration.millis(Math.max(0, Date.now() - envelope.startedAtMs)),
            );
          }
        }
        return {
          sequence: committedCommand.lastSequence,
          ...(committedCommand.committedEvents.some((event) => event.type === "thread.deleted")
            ? {
                deletedThreadIds: committedCommand.committedEvents.flatMap((event) =>
                  event.type === "thread.deleted" ? [event.payload.threadId] : [],
                ),
              }
            : {}),
        };
      }).pipe(Effect.withSpan(`orchestration.command.${envelope.command.type}`)),
    ).pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          const outcome = Exit.isSuccess(exit)
            ? "success"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupt"
              : "failure";
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandDuration,
              metricAttributes(baseMetricAttributes),
            ),
            Duration.millis(Math.max(0, Date.now() - processingStartedAtMs)),
          );
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandsTotal,
              metricAttributes({
                ...baseMetricAttributes,
                outcome,
              }),
            ),
            1,
          );

          if (Exit.isSuccess(exit)) {
            // Release a completed continuation before its caller can submit the next.
            yield* releaseEnvelopeAdmission(envelope);
            yield* Deferred.succeed(envelope.result, exit.value);
            return;
          }

          const error = Cause.squash(exit.cause) as OrchestrationDispatchError;
          if (
            !Schema.is(OrchestrationCommandPreviouslyRejectedError)(error) &&
            !Schema.is(OrchestrationCommandIdConflictError)(error)
          ) {
            yield* reconcileReadModelAfterDispatchFailure.pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "failed to reconcile orchestration read model after dispatch failure",
                ).pipe(
                  Effect.annotateLogs({
                    commandId: envelope.command.commandId,
                    snapshotSequence: readModel.snapshotSequence,
                  }),
                ),
              ),
            );
          }

          if (
            Schema.is(OrchestrationCommandInvariantError)(error) &&
            !(
              envelope.guard?.inTransaction && error.detail === "The action is no longer current."
            ) &&
            envelope.command.type !== "thread.turn.steer"
          ) {
            yield* commandReceiptRepository
              .upsert({
                commandId: envelope.command.commandId,
                aggregateKind: aggregateRef.aggregateKind,
                aggregateId: aggregateRef.aggregateId,
                acceptedAt: new Date().toISOString(),
                resultSequence: readModel.snapshotSequence,
                status: "rejected",
                error: error.message,
              })
              .pipe(Effect.catch(() => Effect.void));
          }
          yield* releaseEnvelopeAdmission(envelope);
          yield* Deferred.fail(envelope.result, error);
        }),
      ),
    );
  };

  yield* withStartupPhaseTiming("orchestration.projection.bootstrap", projectionPipeline.bootstrap);
  for (const row of yield* sql<{
    threadId: string;
  }>`SELECT DISTINCT thread_id AS "threadId" FROM native_history_retired_turns`)
    nativeReconciledThreads.add(row.threadId);

  let replayFromSequence = 0;
  let bootstrapSource: "projection-snapshot" | "event-replay" = "event-replay";
  const heapUsedBeforeHydrate = process.memoryUsage().heapUsed;
  // Archived threads start cold only when their activities can be loaded later.
  const omitArchivedActivities = projectionSnapshotQuery.getRetainedThreadActivities !== undefined;
  const projectionSnapshotExit = yield* Effect.exit(
    withStartupPhaseTiming(
      "orchestration.snapshot.hydrate",
      projectionSnapshotQuery.getBootstrapSnapshot(
        omitArchivedActivities ? { omitArchivedActivities: true } : undefined,
      ),
    ),
  );
  if (Exit.isSuccess(projectionSnapshotExit)) {
    const projectionSnapshot = projectionSnapshotExit.value;
    if (projectionSnapshot.snapshotSequence > 0) {
      readModel = projectionSnapshot;
      replayFromSequence = projectionSnapshot.snapshotSequence;
      bootstrapSource = "projection-snapshot";
      if (omitArchivedActivities)
        for (const threadId of coldThreadIdsOf(projectionSnapshot)) coldThreadIds.add(threadId);
    } else {
      const hasPersistedEvents = yield* Stream.runCollect(eventStore.readFromSequence(0, 1)).pipe(
        Effect.map((chunk) => chunk.length > 0),
      );
      if (hasPersistedEvents) {
        yield* Effect.logWarning(
          "projection snapshot missing required projector state; falling back to full event replay",
        );
      } else {
        readModel = projectionSnapshot;
        bootstrapSource = "projection-snapshot";
      }
    }
  } else {
    yield* Effect.logWarning("failed to hydrate orchestration engine from projection snapshot", {
      cause: projectionSnapshotExit.cause,
    });
  }

  // Bootstrap the in-memory read model from projections when available, then
  // catch up from any newer persisted events.
  yield* Stream.runForEach(
    eventStore.readFromSequence(replayFromSequence, Number.MAX_SAFE_INTEGER),
    (event) =>
      Effect.gen(function* () {
        // A cold thread gets its stored activities before the event is applied.
        // The projections may already hold the event; applying it again
        // replaces the same activity, so the result is the same either way.
        const threadId = eventThreadId(event);
        if (threadId !== null && coldThreadIds.has(threadId))
          yield* warmThreads([threadId], "replay").pipe(
            Effect.catch((cause) =>
              Effect.logWarning("failed to load activities for a cold thread during replay", {
                threadId,
                cause,
              }),
            ),
          );
        readModel = yield* projectEvent(readModel, event);
      }),
  );

  hasDeletedThreads = readModel.threads.some((thread) => thread.deletedAt !== null);
  if (hasDeletedThreads) readModel = withoutDeletedThreadDetails(readModel);
  yield* observeReadModelRetention(
    readModel,
    heapUsedBeforeHydrate,
    omitArchivedActivities ? coldThreadIds.size : undefined,
  );

  const worker = Effect.gen(function* () {
    for (;;) {
      const envelope = yield* admission.take;
      if (!envelope) return;
      // `processEnvelope` reads `readModel` when it is called, so it is called
      // only once the permit is held.
      yield* maintenanceLock
        .withShared(readModelWrites.withPermit(Effect.suspend(() => processEnvelope(envelope))))
        .pipe(Effect.ensuring(Effect.suspend(() => releaseEnvelopeAdmission(envelope))));
    }
  });

  const ensureThreadActivities: NonNullable<OrchestrationEngineShape["ensureThreadActivities"]> = (
    threadIds,
  ) =>
    Effect.suspend(() => {
      if (!threadIds.some((threadId) => coldThreadIds.has(threadId))) return Effect.void;
      // The read runs outside the permit, so commands do not wait on it. A
      // commit in the meantime can have changed a thread's stored activities
      // without loading them (its own load failed); then they are read again
      // under the permit.
      const sequence = readModel.snapshotSequence;
      return readColdThreadActivities(threadIds).pipe(
        Effect.flatMap((loaded) =>
          readModelWrites.withPermit(
            Effect.suspend(() =>
              readModel.snapshotSequence === sequence
                ? keepColdThreadActivities(loaded, "on-demand")
                : warmThreads(threadIds, "on-demand"),
            ),
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("failed to load activities for a cold thread on demand", {
            threadIds,
            cause,
          }),
        ),
      );
    });
  yield* Effect.forkScoped(worker);
  yield* Effect.log("orchestration engine started").pipe(
    Effect.annotateLogs({
      sequence: readModel.snapshotSequence,
      bootstrapSource,
      replayFromSequence,
    }),
  );

  const getReadModel: OrchestrationEngineShape["getReadModel"] = () =>
    Effect.sync((): OrchestrationReadModel => readModel);

  const readEvents: OrchestrationEngineShape["readEvents"] = (fromSequenceExclusive, options) =>
    eventStore.readFromSequence(
      fromSequenceExclusive,
      options?.limit ?? (options === undefined ? undefined : Number.MAX_SAFE_INTEGER),
      options,
    );

  // Every thread of the scratch project gets its own folder before it is created, whichever
  // path creates it. The name depends only on the command, so a retried create reuses it.
  // A folder the decider would refuse is never created, and one created for a command that is
  // then rejected is removed again while it is still empty.
  const withScratchFolder = (
    command: OrchestrationCommand,
    created: { folder: string | undefined },
  ) =>
    Effect.gen(function* () {
      if (command.type !== "thread.create") return command;
      const project = readModel.projects.find(
        (entry) => entry.id === command.projectId && entry.deletedAt === null,
      );
      if (!isScratchProject(project) || !project) return command;
      if (command.sideChatOf) {
        const parent = readModel.threads.find(
          (thread) =>
            thread.id === command.sideChatOf &&
            thread.deletedAt === null &&
            thread.projectId === project.id &&
            !thread.sideChatOf,
        );
        // Side chats share their main thread's workspace; cleanup already protects live owners.
        if (parent?.scratchPath) return { ...command, scratchPath: parent.scratchPath };
      }
      const { scratchFolderWords, ...rest } = command;
      const folder = NodePath.join(
        project.workspaceRoot,
        scratchThreadFolderName({
          threadId: command.threadId,
          createdAt: command.createdAt,
          text: scratchFolderWords ?? command.title,
        }),
      );
      if (
        !isScratchThreadFolder(project.workspaceRoot, folder) ||
        command.worktreePath !== null ||
        command.branch !== null
      )
        return { ...rest, scratchPath: folder };
      const existed = yield* Effect.promise(() =>
        NodeFS.stat(folder).then(
          () => true,
          () => false,
        ),
      );
      yield* Effect.tryPromise({
        try: () => NodeFS.mkdir(folder, { recursive: true }),
        catch: () =>
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Failed to create the folder for this thread.",
          }),
      });
      if (!existed) created.folder = folder;
      return { ...rest, scratchPath: folder };
    });
  const removeEmptyScratchFolder = (created: { folder: string | undefined }) =>
    created.folder === undefined
      ? Effect.void
      : Effect.promise(() => NodeFS.rmdir(created.folder!).catch(() => undefined));

  const dispatch: OrchestrationEngineShape["dispatch"] = (incoming, guard) =>
    Effect.gen(function* () {
      const created: { folder: string | undefined } = { folder: undefined };
      const command = yield* withScratchFolder(incoming, created);
      // Git I/O must not occupy the serialized projection worker. The worker
      // revalidates this metadata fingerprint before accepting the command.
      let workspace: CommandEnvelope["workspace"];
      if (
        (command.type === "thread.turn.start" || command.type === "thread.turn.steer") &&
        (Option.isNone(
          yield* commandReceiptRepository.getByCommandId({ commandId: command.commandId }),
        ) ||
          (yield* readSteerFallback(command)))
      ) {
        const thread = readModel.threads.find((entry) => entry.id === command.threadId);
        if (thread?.worktreePath) {
          const project = readModel.projects.find(
            (entry) => entry.id === thread.projectId && entry.deletedAt === null,
          );
          if (!project || Option.isNone(workspaceGit))
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "Workspace identity cannot be verified.",
            });
          workspace = {
            path: thread.worktreePath,
            branch: thread.branch,
            projectCwd: project.workspaceRoot,
          };
          yield* assertWorktreeReady(
            workspaceGit.value,
            {
              projectCwd: workspace.projectCwd,
              worktreePath: workspace.path,
              branch: workspace.branch,
            },
            command.type === "thread.turn.start",
          ).pipe(
            Effect.mapError((error) =>
              error instanceof WorktreeInspectionError
                ? workspaceWaitError(command, error.message)
                : new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: error.message,
                  }),
            ),
          );
        }
      }
      const control = isControlCommand(command);
      const inheritedControl =
        command.type === "thread.session.set" || command.type === "thread.activity.append"
          ? yield* ProviderControlTarget
          : undefined;
      const existingControl = controlReservations.get(command.commandId);
      if (control && existingControl) {
        const conflict = controlCommandConflict(existingControl, command);
        if (conflict) return yield* conflict;
        return yield* Deferred.await(existingControl.result);
      }
      let controlOrigin: ControlOrigin | undefined;
      if (control && "threadId" in command) {
        let binding: { provider: string; instanceId: string | null; payload: unknown } | undefined;
        if (Option.isSome(sessionDirectory)) {
          const current = Option.getOrUndefined(
            yield* sessionDirectory.value
              .getBinding(command.threadId)
              .pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.controlOrigin"))),
          );
          if (current)
            binding = {
              provider: current.provider,
              instanceId: current.providerInstanceId ?? current.provider,
              payload: current.runtimePayload,
            };
        } else {
          const rows = yield* sql<{
            provider: string;
            instanceId: string | null;
            payload: string | null;
          }>`SELECT provider_name AS provider, provider_instance_id AS instanceId, runtime_payload_json AS payload FROM provider_session_runtime WHERE thread_id = ${command.threadId}`.pipe(
            Effect.mapError(toPersistenceSqlError("OrchestrationEngine.controlOrigin")),
          );
          if (rows[0])
            binding = {
              ...rows[0],
              instanceId: rows[0].instanceId ?? rows[0].provider,
              payload: rows[0].payload ? JSON.parse(rows[0].payload) : null,
            };
        }
        controlOrigin = {
          threadId: command.threadId,
          provider: binding?.provider ?? null,
          instanceId: binding?.instanceId ?? null,
          generation: binding ? readPersistedSessionGeneration(binding.payload) : null,
          activeTurnId:
            readModel.threads.find((thread) => thread.id === command.threadId)?.session
              ?.activeTurnId ?? null,
        };
      }
      const result = yield* Deferred.make<{ sequence: number }, OrchestrationDispatchError>();
      const envelope: CommandEnvelope = {
        command,
        result,
        ...(guard ? { guard } : {}),
        startedAtMs: Date.now(),
        admissionOrder: 0,
        workspaceWrite: yield* WorkspaceWriteContext,
        ...(controlOrigin
          ? {
              controlOrigin,
              controlFinished: yield* Deferred.make<void, OrchestrationOverloadError>(),
            }
          : {}),
        ...(workspace ? { workspace } : {}),
      };
      const bytes = Buffer.byteLength(JSON.stringify(command));
      const lossless = yield* LosslessCommandAdmission;
      const admittedResult = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (
            !accepting &&
            !(yield* AcceptedShutdownWork) &&
            !(
              inheritedControl &&
              [...controlReservations.values()].some(
                (pending) => pending.controlOrigin === inheritedControl,
              )
            )
          )
            return yield* new OrchestrationOverloadError({
              lane: control ? "control" : "ordinary",
              reason: "closed",
            });
          const existing = control ? controlReservations.get(command.commandId) : undefined;
          if (existing) {
            const conflict = controlCommandConflict(existing, command);
            if (conflict) return yield* conflict;
            return existing.result;
          }
          envelope.admissionOrder = ++admissionOrder;
          const owner =
            inheritedControl &&
            "threadId" in command &&
            command.threadId === inheritedControl.threadId
              ? [...controlReservations.values()].find(
                  (pending) => pending.controlOrigin === inheritedControl,
                )
              : undefined;
          // Publish the identity before waking the engine/consumer. Admission may yield.
          if (control) controlReservations.set(command.commandId, envelope);
          yield* (
            owner
              ? admission.offerContinuation(envelope, bytes, owner)
              : lossless && !control
                ? restore(admission.enqueue(envelope, bytes))
                : admission.offer(envelope, bytes, control)
          ).pipe(
            Effect.onError((cause) =>
              Effect.gen(function* () {
                if (controlReservations.get(command.commandId) === envelope)
                  controlReservations.delete(command.commandId);
                // A duplicate may already be waiting on this temporarily published
                // reservation. Admission failure must settle that waiter as well.
                yield* Deferred.failCause(result, cause);
              }),
            ),
          );
          return result;
        }),
      );
      return yield* Deferred.await(admittedResult).pipe(
        Effect.tapError(() => removeEmptyScratchFolder(created)),
      );
    });

  // PubSub is intentionally not replayed. Detect a missing/dead consumer without
  // releasing controls that have already begun a potentially ambiguous side effect.
  yield* Effect.forever(
    Effect.sleep("1 second").pipe(
      Effect.andThen(
        Effect.gen(function* () {
          for (const envelope of controlReservations.values()) {
            if (
              envelope.controlClaimed ||
              envelope.controlExpired ||
              envelope.controlCommittedAt === undefined ||
              controlNow() - envelope.controlCommittedAt < CONTROL_DELIVERY_TIMEOUT_MS
            )
              continue;
            envelope.controlExpired = true;
            const error = new OrchestrationOverloadError({ lane: "control", reason: "closed" });
            if (envelope.controlFinished) yield* Deferred.fail(envelope.controlFinished, error);
            const command = envelope.command;
            if (!isControlCommand(command) || !("threadId" in command)) continue;
            const createdAt = new Date().toISOString();
            yield* Effect.logWarning("provider control was not consumed; action was not sent", {
              commandId: command.commandId,
              commandType: command.type,
            });
            yield* dispatch({
              type: "thread.activity.append",
              commandId: CommandId.makeUnsafe(`${command.commandId}:unconsumed`),
              threadId: command.threadId,
              activity: {
                id: EventId.makeUnsafe(`${command.commandId}:unconsumed`),
                tone: "error",
                kind:
                  command.type === "thread.session.stop"
                    ? "provider.session.stop.failed"
                    : command.type === "thread.turn.interrupt"
                      ? "provider.turn.interrupt.failed"
                      : command.type === "thread.approval.respond"
                        ? "provider.approval.respond.failed"
                        : "provider.user-input.respond.failed",
                summary: "The provider action could not start",
                payload: {
                  detail:
                    "The action was not sent because the provider command consumer did not start it. Retry the action after recovery.",
                },
                turnId: null,
                createdAt,
              },
              createdAt,
            }).pipe(
              Effect.provideService(ProviderControlTarget, envelope.controlOrigin),
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to record unconsumed control", {
                  cause: Cause.pretty(cause),
                }),
              ),
              Effect.ensuring(releaseControl(command.commandId)),
            );
          }
        }),
      ),
    ),
  ).pipe(Effect.forkScoped);

  return {
    completeControl: releaseControl,
    claimControl: (commandId) =>
      Effect.sync(() => {
        const envelope = controlReservations.get(commandId);
        if (!envelope || envelope.controlExpired || envelope.controlClaimed) return false;
        envelope.controlClaimed = true;
        return true;
      }),
    waitForControlProgress: (threadId) =>
      Effect.suspend(() =>
        Effect.forEach(
          [...controlReservations.values()].filter(
            (envelope) => envelope.controlOrigin?.threadId === threadId,
          ),
          (envelope) =>
            envelope.controlFinished ? Deferred.await(envelope.controlFinished) : Effect.void,
          { concurrency: "unbounded", discard: true },
        ),
      ),
    controlOrigin: (commandId) => controlReservations.get(commandId)?.controlOrigin,
    isTurnStartSuperseded: (event) =>
      event.aggregateKind === "thread" &&
      event.sequence < (stoppedSequences.get(event.aggregateId) ?? 0),
    inspectQueue: admission.snapshot,
    ensureThreadActivities,
    getReadModel,
    readEvents,
    dispatch,
    acquireMaintenanceLock: maintenanceLock.acquireExclusive,
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (wsServer, ProviderRuntimeIngestion, CheckpointReactor, etc.)
    // each independently receive all domain events.
    get streamDomainEvents(): OrchestrationEngineShape["streamDomainEvents"] {
      return Stream.fromPubSub(eventPubSub);
    },
  } satisfies OrchestrationEngineShape;
});

export const OrchestrationEngineLive = Layer.effect(
  OrchestrationEngineService,
  makeOrchestrationEngine,
);
