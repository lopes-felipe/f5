import { timeOrderedUuid } from "@t3tools/shared/ids";
import { ownsResultSubmission } from "../../orchestration/Layers/WorkflowCompletionRuntime.ts";
import { coordinatorProfile, linked } from "../../threadOrchestrator/gate.ts";
import { isBoundScheduledSubmission, scheduledSendGate } from "../../scheduledTasks/sendGate.ts";
import { registerShutdown } from "../../shutdown.ts";
import { makeQueueRetryScheduler } from "../retryScheduler.ts";
import { readQueueLifecycle } from "../gateInputs.ts";
import { presentQueueHolds } from "../snapshot.ts";
import { makeDeliveryRecovery } from "../deliveryRecovery.ts";
import { makeWorkspaceRestore } from "../workspaceRestore.ts";
import { makeQueueHoldReconciler } from "../holds/HoldReconciler.ts";
import { queueHeldThreads, queueStuckThreads } from "../../observability/Metrics.ts";
import { WorkspaceTransitions } from "../../persistence/Services/WorkspaceTransitions.ts";
import { WorktreePreparation } from "../../project/Services/WorktreePreparation.ts";
import {
  deriveThreadWorkspaceStatus,
  readBranchHolder,
} from "../../project/threadWorkspaceStatus.ts";
import { ServerConfig } from "../../config.ts";
import { appendWorkspaceNote } from "../../project/workspaceNotes.ts";
import { assertWorktreeReady, WorktreeInspectionError } from "../../project/worktreeReadiness.ts";
import { syncObservedBranch } from "../../project/observedBranch.ts";
import { makeBranchNamePrefixReader } from "../../project/branchNamePrefix.ts";
import { readProjectSettings } from "../../project/projectSettings.ts";
import { hasNativeOperationReservation } from "../../provider/nativeOperations.ts";
import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { executionProviderFingerprintFor } from "../../provider/providerConfigurationFingerprint.ts";
import { UsageService } from "../../usage/Services/UsageService.ts";
import { resolveAccountUsageLimit } from "../../provider/usageLimitMessages.ts";
import { ProviderInstanceRegistry } from "../../provider/Services/ProviderInstanceRegistry.ts";
import {
  scheduleUsageLimitResumeFor,
  autoResumeUsageLimitEnabled,
  usageLimitKey,
  LEDGER_RETENTION_MS,
  BUFFER_MS,
  MAX_HORIZON_MS,
  SCAN_EVERY_SWEEPS,
  normalizeTarget,
} from "../usageLimitResume.ts";
import { recoverRestartTurnMarkers } from "../restartTurns.ts";
import { resendAuthFailedTurn } from "../authFailureResend.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  ProviderInstanceId as importProviderInstanceId,
  EventId as importEventIdFactory,
} from "@t3tools/contracts";
import { GitCore } from "../../git/Services/GitCore.ts";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import {
  withWorktreeLifecycleLock,
  RepositoryBusyError,
} from "../../project/Layers/WorktreeLifecycleCoordinator.ts";
import { WorktreeSetupGate } from "../../project/Services/WorktreeSetupGate.ts";
import {
  CommandId,
  MAX_QUEUED_TURNS_PER_THREAD,
  isAdmittedDeliveryQueueItem,
  ThreadId,
  type NextTurnQueueWait,
  type NextTurnQueueItem,
  type NextTurnQueueSnapshot,
  type OrchestrationEvent,
  type OrchestrationThread,
  type QueueReasonCode,
  type QueueHoldReason,
  type ServerSettings,
  type TurnSubmissionResult,
} from "@t3tools/contracts";
import {
  makeBackgroundWorker,
  type BackgroundWorker as DrainableWorker,
} from "../../backgroundWorker.ts";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Scope,
  FileSystem,
  Layer,
  Metric,
  Option,
  PubSub,
  Ref,
  Stream,
  Semaphore,
} from "effect";

import { reconcileAcceptedPendingTurnStartsBestEffort } from "../../orchestration/acceptedPendingTurnReconciliation.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import { ProjectionThreadSessionRepository } from "../../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { RuntimeReceiptBus } from "../../orchestration/Services/RuntimeReceiptBus.ts";
import { ProviderTurnDeliveryRepository } from "../../orchestration/Services/ProviderTurnDeliveryRepository.ts";
import {
  NextTurnQueueStorageError,
  NextTurnQueueConflictError,
  NextTurnQueueUsageLimitStateError,
  type NextTurnQueueError,
} from "../Errors.ts";
import {
  NextTurnQueueDispatcher,
  type NextTurnQueueDispatcherShape,
} from "../Services/NextTurnQueueDispatcher.ts";
import { NextTurnQueueStore } from "../Services/NextTurnQueueStore.ts";
import { holdKindForReason } from "../holdReasons.ts";
import { queueSessionFailureKey } from "../sessionFailure.ts";
import { DISPATCH_LEASE_TTL_MS, QUEUE_WORKER_SHARDS } from "../constants.ts";
import {
  classifyNextTurnDispatchFailure,
  nextTurnDispatchBackoffMs,
  type NextTurnDispatchOutcome,
} from "../dispatchOutcome.ts";
import { resolveNextTurnQueueGate } from "../gate.ts";

function shardFor(threadId: ThreadId): number {
  let hash = 2166136261;
  for (const char of threadId) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % QUEUE_WORKER_SHARDS;
}

const isFailedDeliveryItem = isAdmittedDeliveryQueueItem;

function storageError(cause: unknown): NextTurnQueueStorageError {
  return new NextTurnQueueStorageError({
    message: "Could not read the queued turns.",
    cause,
  });
}

export const makeNextTurnQueueDispatcher = Effect.gen(function* () {
  const store = yield* NextTurnQueueStore;
  const worktreeSettings = yield* Effect.serviceOption(ServerSettingsService);
  const sourceScope = yield* Scope.make("sequential");
  let stopping = false;
  const stopSources = Effect.gen(function* () {
    stopping = true;
    yield* Scope.close(sourceScope, Exit.void);
  });
  yield* Effect.addFinalizer(() => stopSources);
  yield* registerShutdown("queue-sources", "admission", () => stopSources);
  const secretsOption = yield* Effect.serviceOption(ServerSecretStore);
  const protectedFingerprint = (config: import("@t3tools/contracts").ProviderInstanceConfig) => {
    const fingerprint = executionProviderFingerprintFor(config);
    return (
      Option.isSome(secretsOption)
        ? fingerprint.pipe(Effect.provideService(ServerSecretStore, secretsOption.value))
        : fingerprint
    ).pipe(Effect.mapError(storageError));
  };
  const inspectionRetries = new Map<
    ThreadId,
    { commandId: CommandId; count: number; revision: number }
  >();
  const readinessRetries = new Map<ThreadId, { commandId: CommandId; count: number }>();
  const usageOption = yield* Effect.serviceOption(UsageService);
  const registryOption = yield* Effect.serviceOption(ProviderInstanceRegistry);
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  const restartSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
  const threads = yield* ProjectionThreadRepository;
  const sessions = yield* ProjectionThreadSessionRepository;
  const turns = yield* ProjectionTurnRepository;
  const receipts = yield* OrchestrationCommandReceiptRepository;
  const engine = yield* OrchestrationEngineService;
  const receiptBus = yield* RuntimeReceiptBus;
  const deliveries = yield* ProviderTurnDeliveryRepository;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* GitCore;
  const transitions = yield* Effect.serviceOption(WorkspaceTransitions);
  const transitionGate = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const active = Option.isSome(transitions)
        ? yield* transitions.value.forThread(threadId, true).pipe(Effect.mapError(storageError))
        : null;
      return active
        ? {
            kind: "wait" as const,
            // Only a switch that is running holds the queue; one that stopped settles itself.
            reasonCode: "workspace_switch" as const,
            detail: "Switching workspace.",
            retryAfterMs: undefined,
          }
        : null;
    });
  const preparation = yield* Effect.serviceOption(WorktreePreparation);
  const worktreeSetupGate = yield* Effect.serviceOption(WorktreeSetupGate);
  const readWorktreeSetupGate = (threadId: ThreadId, token: string | null) =>
    Option.isSome(worktreeSetupGate)
      ? worktreeSetupGate.value.check(threadId, token)
      : Effect.succeed(token === null ? ("none" as const) : ("orphaned" as const));

  // Brings a missing worktree back when a send stops on it. Registered by the
  // worktree manager, which itself depends on this dispatcher.
  const workspaceRestore = makeWorkspaceRestore({
    store,
    sourceScope,
    publishChanged: (id) => publishChanged(id),
    notify: (id) => notify(id),
  });
  // Says which folders this profile manages, for the status of a branch held elsewhere.
  const serverConfig = yield* Effect.serviceOption(ServerConfig);
  const readWorkspaceStatus = (
    threadId: ThreadId,
    state: {
      readonly paused: boolean;
      readonly pauseReasonCode: QueueReasonCode | null;
      readonly pauseDetail: string | null;
      readonly worktreeBlockToken: string | null;
    },
  ) =>
    Effect.gen(function* () {
      const model = yield* engine.getReadModel();
      const thread = (model.threads ?? []).find(
        (entry) => entry.id === threadId && entry.deletedAt === null,
      );
      const project = thread
        ? (model.projects ?? []).find((entry) => entry.id === thread.projectId)
        : undefined;
      if (!thread || !project) return null;
      const running = Option.isSome(transitions)
        ? yield* transitions.value.forThread(threadId, true).pipe(Effect.mapError(storageError))
        : null;
      return yield* deriveThreadWorkspaceStatus(git, {
        thread,
        project,
        holder: readBranchHolder({
          config: Option.getOrNull(serverConfig),
          project,
          threadId,
          threads: model.threads ?? [],
        }),
        switching: running?.intent ?? null,
        restoring: workspaceRestore.isRestoring(threadId),
        setup: yield* readWorktreeSetupGate(threadId, state.worktreeBlockToken),
        setupToken: state.worktreeBlockToken,
        queue: state,
      });
    });

  const changesPubSub = yield* PubSub.unbounded<ThreadId>();
  const summaryChangesPubSub = yield* PubSub.unbounded<void>();
  const retries = makeQueueRetryScheduler((threadId) => {
    void Effect.runPromise(notify(threadId)).catch((cause) =>
      Effect.runPromise(Effect.logError("queue retry wakeup failed", { cause })),
    );
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => retries.dispose()));
  yield* registerShutdown("queue-retries", "admission", () => Effect.sync(() => retries.dispose()));
  const activeDispatches = yield* Ref.make(new Set<CommandId>());
  const readyHeads = new Map<ThreadId, { itemId: CommandId; since: number; reported: boolean }>();
  const automaticCompacting = yield* Ref.make(new Map<ThreadId, number>());
  const waiters = yield* Ref.make(
    new Map<CommandId, Deferred.Deferred<TurnSubmissionResult, NextTurnQueueError>>(),
  );
  const lastPublishedSnapshots = yield* Ref.make(new Map<ThreadId, string>());

  const publishChanged = (threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* PubSub.publish(changesPubSub, threadId);
      yield* PubSub.publish(summaryChangesPubSub, undefined);
    });

  const settleWaiter = (itemId: CommandId, result: TurnSubmissionResult) =>
    Ref.modify(waiters, (current) => {
      const waiter = current.get(itemId) ?? null;
      if (waiter === null) return [null, current] as const;
      const next = new Map(current);
      next.delete(itemId);
      return [waiter, next] as const;
    }).pipe(
      Effect.flatMap((waiter) =>
        waiter === null ? Effect.void : Deferred.succeed(waiter, result).pipe(Effect.orDie),
      ),
    );

  const readGate = (item: NextTurnQueueItem, recreate = false, requireExisting = false) =>
    Effect.gen(function* () {
      const switching = yield* transitionGate(item.threadId);
      if (switching) return switching;
      if (hasNativeOperationReservation(item.threadId))
        return {
          kind: "wait" as const,
          reasonCode: "active_turn" as const,
          detail: "A native provider operation is still pending.",
        };
      const pendingBeforeRepair = yield* turns
        .getPendingTurnStartByThreadId({ threadId: item.threadId })
        .pipe(Effect.mapError(storageError));
      if (Option.isSome(pendingBeforeRepair)) {
        yield* reconcileAcceptedPendingTurnStartsBestEffort(turns, item.threadId);
      }
      // Read lifecycle barriers after repair: a newly projected turn may have
      // supplied the message association that allowed cleanup to succeed.
      const queue = yield* store.listByThread(item.threadId);
      if (queue.state.holds.length > 0) return { kind: "held" as const };
      if (Option.isSome(sqlOption)) {
        const rewind = yield* sqlOption.value`SELECT 1 FROM rewind_requests
          WHERE thread_id = ${item.threadId} LIMIT 1`.pipe(Effect.mapError(storageError));
        if (rewind.length > 0)
          return { kind: "wait" as const, reasonCode: "rewind_in_progress" as const };
      }
      const { thread, session, pendingTurnStart, runningTurn, terminalTurn } =
        yield* readQueueLifecycle(item.threadId, { threads, sessions, turns }).pipe(
          Effect.mapError(storageError),
        );
      const worktreeExists =
        thread?.worktreePath == null
          ? null
          : yield* fileSystem.stat(thread.worktreePath).pipe(
              Effect.map((entry) => entry.type === "Directory"),
              Effect.catch(() => Effect.succeed(false)),
            );
      const compacting = yield* Ref.get(automaticCompacting);
      const dispatching = queue.items.filter((candidate) => candidate.status === "dispatching");
      const expectedTurnId = item.command.expectedTurnId;
      // ACP prompt delivery remains "sending" for the whole active turn.
      // Permit steering alongside that start, but retain the barrier for other
      // steers, unclaimed starts, mismatched turns and ambiguous deliveries.
      const canSteerAlongsideStart =
        expectedTurnId !== undefined &&
        session?.activeTurnId === expectedTurnId &&
        (yield* Effect.forEach(dispatching, (candidate) =>
          deliveries.getByCommandId(candidate.command.commandId).pipe(
            Effect.map(
              (delivery) =>
                delivery?.state === "sending" &&
                delivery.event.type === "thread.turn-start-requested",
            ),
            Effect.mapError(storageError),
          ),
        )).every(Boolean);
      const resumeContext =
        item.scheduleReason === "usage_limit_reset"
          ? yield* store.getUsageResumeContext(item.itemId)
          : null;
      // Unbound scheduled items keep the delivery worker's gate; only usage-limit resumes
      // and bound items, which apply settings to the user's conversation, are gated here.
      const boundScheduled =
        !resumeContext && Option.isSome(sqlOption) && Option.isSome(restartSettingsOption)
          ? yield* isBoundScheduledSubmission(sqlOption.value, item.command.commandId).pipe(
              Effect.mapError(storageError),
            )
          : false;
      const currentSettings =
        Option.isSome(restartSettingsOption) && (resumeContext || boundScheduled)
          ? yield* restartSettingsOption.value.getSettings.pipe(Effect.mapError(storageError))
          : null;
      const settings = resumeContext ? currentSettings : null;
      const config = resumeContext
        ? settings?.providerInstances[
            importProviderInstanceId.makeUnsafe(resumeContext.providerInstanceId)
          ]
        : null;
      const fingerprintChanged =
        !!resumeContext?.fingerprint &&
        !!settings &&
        (!config || (yield* protectedFingerprint(config)) !== resumeContext.fingerprint);
      // A bound item must be canceled before its turn start can apply stale settings
      // to the user's conversation.
      if (Option.isSome(sqlOption) && currentSettings) {
        const scheduled = yield* scheduledSendGate(
          sqlOption.value,
          currentSettings,
          item.command.commandId,
        ).pipe(Effect.mapError(storageError));
        if (scheduled === "cancel")
          return { kind: "drop" as const, reasonCode: "scheduled_task_canceled" as const };
        if (scheduled === "wait")
          return { kind: "wait" as const, reasonCode: "scheduled_task_wait" as const };
      }
      const gate = resolveNextTurnQueueGate({
        scheduleLimitKey: resumeContext?.limitKey,
        scheduleState: resumeContext?.state,
        scheduleProviderInstanceId: resumeContext?.providerInstanceId,
        providerContextChanged:
          fingerprintChanged ||
          (resumeContext && Option.isSome(registryOption)
            ? !(yield* registryOption.value.getInstance(
                importProviderInstanceId.makeUnsafe(resumeContext.providerInstanceId),
              ))
            : false),
        item,
        state: queue.state,
        thread,
        session: session,
        pendingTurnStart,
        runningTurn,
        terminalTurn,
        hasDispatchingItem: dispatching.length > 0 && !canSteerAlongsideStart,
        automaticCompaction: compacting.has(item.threadId),
        worktreeExists: thread?.branch ? null : worktreeExists,
        worktreeSetup: yield* readWorktreeSetupGate(item.threadId, queue.state.worktreeBlockToken),
      });
      // A new turn starts on whatever branch its folder is on; record it first so
      // the turn, its checkpoint and the picker agree. A steer joins a turn that
      // is already running there, and that turn's end records the branch.
      const followFolder =
        recreate && expectedTurnId === undefined
          ? syncObservedBranch(
              {
                engine,
                git,
                ...(Option.isSome(worktreeSettings)
                  ? {
                      readBranchNamePrefix: makeBranchNamePrefixReader(
                        worktreeSettings.value.getSettings,
                      ),
                    }
                  : {}),
              },
              item.threadId,
            )
          : Effect.succeed(false);
      if (gate.kind !== "ready") return gate;
      if (!thread?.worktreePath) {
        if (thread) yield* followFolder;
        return gate;
      }
      const model = yield* engine.getReadModel();
      const project = model.projects.find((entry) => entry.id === thread.projectId);
      if (!project)
        return {
          kind: "hold" as const,
          holdKind: "workspace" as const,
          reasonCode: "worktree_missing" as const,
        };
      return yield* Effect.gen(function* () {
        // Fails only when the folder is gone and cannot be recreated, or holds
        // something that is not this repository's worktree. The branch the
        // folder is on is never a reason to hold a turn.
        yield* assertWorktreeReady(
          git,
          {
            projectCwd: project.workspaceRoot,
            worktreePath: thread.worktreePath,
            branch: thread.branch,
          },
          !requireExisting,
        );
        if (recreate && thread.branch) {
          const ensured = yield* git.ensureWorktree({
            owner: `thread:${thread.threadId}`,
            submodules: Option.isSome(worktreeSettings)
              ? (yield* readProjectSettings(yield* worktreeSettings.value.getSettings, project))
                  .settings.worktreeSubmodules
              : "none",
            cwd: project.workspaceRoot,
            path: thread.worktreePath!,
            branch: thread.branch!,
          });
          // Nobody asked for this, so the timeline says it happened.
          if (ensured.recreated)
            yield* appendWorkspaceNote(engine, thread.threadId, {
              summary: `Worktree restored on ${thread.branch}`,
            });
          if (
            Option.isSome(preparation) &&
            (ensured.recreated ||
              ((yield* preparation.value.needsPreparation(thread.worktreePath!)) &&
                (yield* git.readWorktreePreparation(thread.worktreePath!))?.phase !==
                  "setup_failed"))
          ) {
            yield* preparation.value.startBackground(
              {
                threadId: thread.threadId,
                projectId: project.id,
                worktreePath: thread.worktreePath!,
                branch: thread.branch,
              },
              () => notify(thread.threadId),
            );
            return {
              kind: "wait" as const,
              reasonCode: "worktree_setup" as const,
              detail: "Preparing the worktree.",
              retryAfterMs: undefined,
            };
          }
        }
        if (recreate || requireExisting) inspectionRetries.delete(item.threadId);
        yield* followFolder;
        return gate;
      }).pipe(
        Effect.catch((error) => {
          const retryable =
            error instanceof WorktreeInspectionError || error.cause instanceof RepositoryBusyError;
          const previous = inspectionRetries.get(item.threadId);
          const count =
            (previous?.commandId === item.command.commandId &&
            previous.revision === queue.state.revision
              ? previous.count
              : 0) + (recreate || requireExisting ? 1 : 0);
          if (retryable && (recreate || requireExisting))
            inspectionRetries.set(item.threadId, {
              commandId: item.command.commandId,
              count,
              revision: queue.state.revision,
            });
          return Effect.succeed(
            retryable && count < 5
              ? {
                  kind: "wait" as const,
                  reasonCode: "worktree_setup" as const,
                  detail: error.message,
                  retryAfterMs: nextTurnDispatchBackoffMs(Math.max(1, count)),
                }
              : {
                  kind: "hold" as const,
                  holdKind: "workspace" as const,
                  reasonCode: "worktree_missing" as const,
                  detail: error.message,
                },
          );
        }),
      );
    });

  const { findBlockingDelivery, readBlockingDelivery } = makeDeliveryRecovery(
    deliveries,
    storageError,
  );

  const holdReconciler = makeQueueHoldReconciler({
    store,
    deliveryState: (item) =>
      deliveries.getByCommandId(item.command.commandId).pipe(
        Effect.map((delivery) => delivery?.state),
        Effect.mapError(storageError),
      ),
    hasBlockingDelivery: (threadId, items) =>
      findBlockingDelivery(threadId, items).pipe(Effect.map((delivery) => delivery !== null)),
    hasPendingStart: (threadId) =>
      Effect.gen(function* () {
        yield* reconcileAcceptedPendingTurnStartsBestEffort(turns, threadId);
        return Option.isSome(yield* turns.getPendingTurnStartByThreadId({ threadId }));
      }).pipe(Effect.mapError(storageError)),
    previousTurnSucceeded: (threadId) =>
      Effect.gen(function* () {
        const session = yield* sessions.getByThreadId({ threadId });
        if (Option.isSome(session) && session.value.status === "error") return false;
        const turn = yield* turns.getLatestTerminalByThreadId({ threadId });
        return Option.isSome(turn) && turn.value.state === "completed";
      }).pipe(Effect.mapError(storageError)),
    workspaceReady: (threadId, hold) =>
      Effect.gen(function* () {
        if (workspaceRestore.isRestoring(threadId) || (yield* transitionGate(threadId)))
          return false;
        const { state } = yield* store.listByThread(threadId);
        if (
          state.worktreeBlockToken !== null ||
          (yield* readWorktreeSetupGate(threadId, null)) !== "none"
        )
          return false;
        const model = yield* engine.getReadModel();
        const thread = model.threads.find((entry) => entry.id === threadId);
        if (!thread) return false;
        if (thread.worktreePath === null)
          return (
            hold.reasonCode === "worktree_missing" ||
            (hold.reasonCode === "worktree_setup_failed" &&
              hold.actor === "dispatcher" &&
              hold.token === null)
          );
        const project = model.projects.find((entry) => entry.id === thread.projectId);
        if (!project) return false;
        if (hold.reasonCode !== "worktree_missing") {
          const receipt = yield* git.readWorktreePreparation(thread.worktreePath);
          if (hold.actor !== "worktree-preparation" || receipt?.phase !== "completed") return false;
        }
        yield* assertWorktreeReady(
          git,
          {
            projectCwd: project.workspaceRoot,
            worktreePath: thread.worktreePath,
            branch: thread.branch,
          },
          false,
        );
        return true;
      }).pipe(Effect.orElseSucceed(() => false)),
  });
  const reconcileDeliveryPause = holdReconciler.delivery;

  const getSnapshot = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const data = yield* store.listByThread(threadId);
      const firstRunnable = data.items.find((item) => item.status !== "failed") ?? null;
      const gate = !data.state.paused
        ? firstRunnable
          ? yield* readGate(firstRunnable)
          : yield* transitionGate(threadId)
        : null;
      const wait: NextTurnQueueWait | null =
        gate?.kind === "wait"
          ? {
              reasonCode: gate.reasonCode,
              detail: gate.detail ?? null,
              retryAt:
                gate.reasonCode === "scheduled_send" && firstRunnable?.sendCondition?.kind === "at"
                  ? firstRunnable.sendCondition.at
                  : gate.reasonCode === "usage_limit_reset" ||
                      gate.reasonCode === "delivery_retrying"
                    ? (firstRunnable?.notBefore ?? null)
                    : null,
            }
          : null;
      const session = ((yield* engine.getReadModel()).threads ?? []).find(
        (entry) => entry.id === threadId,
      )?.session;
      const blockingDelivery = yield* readBlockingDelivery(data, threadId);
      return {
        workspace: yield* readWorkspaceStatus(threadId, data.state),
        threadId,
        items: [...data.items],
        revision: data.state.revision,
        paused: data.state.paused,
        holds: presentQueueHolds(data.state.holds, blockingDelivery !== null),
        wait,
        maxItems: MAX_QUEUED_TURNS_PER_THREAD,
        quarantinedCount: data.quarantinedCount,
        unresolvedDelivery:
          blockingDelivery?.state === "rejected" || blockingDelivery?.state === "ambiguous"
            ? { deliveryId: blockingDelivery.deliveryId, state: blockingDelivery.state }
            : null,
        usageLimitResume: yield* store
          .getUsageResumeLedger(threadId)
          .pipe(
            Effect.map((ledger) =>
              ledger ? { ...ledger, resetsAt: session?.usageLimit?.resetsAt ?? null } : null,
            ),
          ),
      } satisfies NextTurnQueueSnapshot;
    });

  const publishSnapshotIfChanged = (threadId: ThreadId) =>
    getSnapshot(threadId).pipe(
      Effect.flatMap((snapshot) =>
        Ref.modify(lastPublishedSnapshots, (current) => {
          const encoded = JSON.stringify(snapshot);
          if (current.get(threadId) === encoded) return [false, current] as const;
          const next = new Map(current);
          next.set(threadId, encoded);
          return [true, next] as const;
        }).pipe(Effect.flatMap((changed) => (changed ? publishChanged(threadId) : Effect.void))),
      ),
    );

  const finishDispatch = (itemId: CommandId) =>
    Ref.update(activeDispatches, (current) => {
      const next = new Set(current);
      next.delete(itemId);
      return next;
    });

  const scheduleRetry = (threadId: ThreadId, delayMs: number) =>
    Effect.sync(() => retries.schedule(threadId, delayMs));

  const applyDispatchFailure = (
    item: NextTurnQueueItem,
    leaseOwner: string,
    outcome: NextTurnDispatchOutcome,
  ) =>
    outcome.kind === "failed"
      ? store.markFailed({
          itemId: item.itemId,
          leaseOwner,
          errorCode: outcome.errorCode,
          errorDetail: outcome.errorDetail,
          holdOnFailure: true,
        })
      : Effect.gen(function* () {
          const notBefore = new Date(Date.now() + outcome.delayMs).toISOString();
          yield* store.releaseLease({
            itemId: item.itemId,
            leaseOwner,
            notBefore,
            errorCode: outcome.errorCode,
            errorDetail: outcome.errorDetail,
            clearDispatchStartedAt: outcome.clearDispatchStartedAt,
            consumeAttempt: outcome.consumeAttempt,
          });
          yield* scheduleRetry(item.threadId, outcome.delayMs);
        });

  const processThread = (threadId: ThreadId): Effect.Effect<void, NextTurnQueueError> =>
    Effect.gen(function* () {
      if (stopping) return;
      const queue = yield* holdReconciler.reconcile(threadId);
      let deliveryFailure = queue.items.find(isFailedDeliveryItem);
      if (deliveryFailure?.lastErrorCode === "delivery_rejected") {
        const delivery = yield* deliveries
          .getByCommandId(deliveryFailure.command.commandId)
          .pipe(Effect.mapError(storageError));
        const limitKey = usageLimitKey({ usageLimit: delivery?.usageLimit });
        const recovery = queue.items.find(
          (candidate) =>
            candidate.scheduleReason === "usage_limit_reset" && candidate.status === "queued",
        );
        const context = recovery ? yield* store.getUsageResumeContext(recovery.itemId) : null;
        if (delivery?.certainty === "not_sent" && limitKey && context?.limitKey === limitKey)
          deliveryFailure = undefined;
      }
      if (deliveryFailure) {
        const deliveryReason =
          deliveryFailure.lastErrorCode === "delivery_ambiguous"
            ? "delivery_ambiguous"
            : "delivery_rejected";
        yield* store.placeHold({
          threadId,
          kind: "delivery",
          actor: "dispatcher",
          reasonCode: deliveryReason,
          detail: deliveryFailure.lastErrorDetail,
          token: deliveryFailure.command.commandId,
        });
        yield* publishSnapshotIfChanged(threadId);
        return;
      }
      const item = queue.items.find((candidate) => candidate.status !== "failed") ?? null;
      if (item === null) {
        readyHeads.delete(threadId);
        yield* publishSnapshotIfChanged(threadId);
        return;
      }
      // A running worktree setup holds its path lock; check its gate first so
      // this worker shard never blocks behind a long checkout or script.
      if ((yield* readWorktreeSetupGate(threadId, queue.state.worktreeBlockToken)) === "gating") {
        yield* publishSnapshotIfChanged(threadId);
        yield* settleWaiter(item.itemId, {
          disposition: "queued",
          submissionId: item.submissionId,
          itemId: item.itemId,
          snapshot: yield* getSnapshot(threadId),
        });
        return;
      }
      // Gate check through acceptance runs under the lifecycle lock of the
      // directory the turn works in, so cleanup, setup cancellation,
      // recreation and default-branch auto-pull cannot interleave with a start.
      // A thread without a worktree works in its project root.
      const thread = Option.getOrNull(
        yield* threads.getById({ threadId }).pipe(Effect.mapError(storageError)),
      );
      const lockPath = thread
        ? (threadWorkspaceCwd(
            thread,
            (yield* engine.getReadModel()).projects.find(
              (project) => project.id === thread.projectId,
            ),
          ) ?? null)
        : null;
      // Recreation may initialize submodules from the network; finish before taking the acceptance lock.
      const preparedRevision = (yield* store.listByThread(threadId)).state.revision;
      const preparedGate = yield* readGate(item, true);
      const start = Effect.gen(function* () {
        const model = yield* engine.getReadModel();
        const current = Option.getOrNull(
          yield* threads.getById({ threadId }).pipe(Effect.mapError(storageError)),
        );
        const effective =
          threadWorkspaceCwd(
            current,
            model.projects.find((entry) => entry.id === current?.projectId),
          ) ?? null;
        if (effective !== lockPath) {
          yield* notify(threadId);
          return;
        }
        yield* startFromGate(item, preparedGate, preparedRevision);
      });
      yield* lockPath
        ? withWorktreeLifecycleLock(lockPath, start).pipe(
            Effect.catchTag("RepositoryLifecycleError", (error) =>
              Effect.fail(storageError(error)),
            ),
          )
        : start;
    });

  /**
   * The queue has just paused because this message's worktree is not there.
   * Bring it back without asking: the restorer unpauses the queue when it
   * succeeds, and the message is sent. When only the user can decide, or the
   * restore fails twice, the pause stays and the thread's status says why.
   */

  const startFromGate = (
    item: NextTurnQueueItem,
    preparedGate: Awaited<Effect.Success<ReturnType<typeof readGate>>>,
    expectedRevision: number,
  ): Effect.Effect<void, NextTurnQueueError> =>
    Effect.gen(function* () {
      const threadId = item.threadId;
      const gate =
        preparedGate.kind === "ready" ? yield* readGate(item, false, true) : preparedGate;
      if (gate.kind !== "ready") readyHeads.delete(threadId);
      if (gate.kind === "drop") {
        // A canceled scheduled item leaves the rest of the user's queue intact.
        if (
          gate.reasonCode === "scheduled_task_canceled" ||
          (item.scheduleReason === "usage_limit_reset" && gate.reasonCode !== "thread_deleted")
        ) {
          yield* store.softDelete({ itemId: item.itemId });
          yield* notify(threadId);
        } else yield* store.deleteForThread(threadId);
        yield* publishSnapshotIfChanged(threadId);
        yield* settleWaiter(item.itemId, {
          disposition: "rejected",
          submissionId: item.submissionId,
          reasonCode: gate.reasonCode,
        });
        return;
      }
      if (gate.kind === "hold") {
        // The queue changed while this message was inspected: the next pass
        // decides again, and nothing is restored for a message that may be gone.
        const paused = yield* store
          .placeHold({
            threadId,
            kind: gate.holdKind,
            actor: "dispatcher",
            reasonCode: gate.reasonCode,
            detail: gate.detail ?? null,
            turnId: "turnId" in gate ? gate.turnId : undefined,
            token: gate.holdKind === "item" ? item.itemId : undefined,
            expectedRevision,
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag("NextTurnQueueConflictError", () =>
              notify(threadId).pipe(Effect.as(false)),
            ),
          );
        if (paused && gate.reasonCode === "worktree_missing") yield* workspaceRestore.start(item);
        yield* publishSnapshotIfChanged(threadId);
        yield* settleWaiter(item.itemId, {
          disposition: "queued",
          submissionId: item.submissionId,
          itemId: item.itemId,
          snapshot: yield* getSnapshot(threadId),
        });
        return;
      }
      if (gate.kind === "held" || gate.kind === "wait") {
        if (gate.kind === "wait" && gate.retryAfterMs !== undefined)
          yield* scheduleRetry(threadId, gate.retryAfterMs);
        yield* publishSnapshotIfChanged(threadId);
        yield* settleWaiter(item.itemId, {
          disposition: "queued",
          submissionId: item.submissionId,
          itemId: item.itemId,
          snapshot: yield* getSnapshot(threadId),
        });
        return;
      }

      if (item.attemptCount > 0) {
        const receipt = yield* receipts
          .getByCommandId({ commandId: item.command.commandId })
          .pipe(Effect.mapError(storageError));
        const savedDelivery = yield* deliveries
          .getByCommandId(item.command.commandId)
          .pipe(Effect.mapError(storageError));
        const steerFallback =
          savedDelivery?.state === "rejected" &&
          savedDelivery.certainty === "not_sent" &&
          savedDelivery.event.type === "thread.turn-steer-requested" &&
          item.lastErrorCode === "steer_queued";
        if (Option.isSome(receipt) && receipt.value.status === "accepted" && !steerFallback) {
          const delivery = yield* deliveries
            .getByCommandId(item.command.commandId)
            .pipe(Effect.mapError(storageError));
          if (delivery?.state === "accepted") {
            yield* store.completeDelivery({ commandId: item.command.commandId });
          } else if (delivery?.state === "rejected" || delivery?.state === "ambiguous") {
            yield* store.markDeliveryFailed({
              commandId: item.command.commandId,
              errorCode:
                delivery.state === "ambiguous" ? "delivery_ambiguous" : "delivery_rejected",
              errorDetail: delivery.errorDetail ?? "The provider did not confirm this turn.",
            });
          } else {
            yield* store.retryDelivery({ commandId: item.command.commandId });
          }
          yield* publishSnapshotIfChanged(threadId);
          yield* settleWaiter(item.itemId, {
            disposition:
              delivery?.event.type === "thread.turn-steer-requested" &&
              delivery.state === "accepted"
                ? "steered"
                : "started",
            submissionId: item.submissionId,
            sequence: receipt.value.resultSequence,
          });
          return;
        }
      }

      if (item.scheduleReason === "usage_limit_reset" && Option.isSome(restartSettingsOption)) {
        const context = yield* store.getUsageResumeContext(item.itemId);
        if (context?.source === "auto") {
          const thread = ((yield* engine.getReadModel()).threads ?? []).find(
            (entry) => entry.id === threadId,
          );
          const settings = yield* restartSettingsOption.value.getSettings.pipe(
            Effect.mapError(storageError),
          );
          if (!thread || !autoResumeUsageLimitEnabled(settings, thread.projectId)) {
            yield* store.revokeAutoResumes([threadId]);
            yield* publishChanged(threadId);
            return;
          }
        }
      }
      const resultCommand = item.submissionId.startsWith("workflow:results:") ? item.command : null;
      if (
        resultCommand &&
        (item.submissionId !== resultCommand.commandId ||
          !ownsResultSubmission(yield* engine.getReadModel(), resultCommand))
      ) {
        yield* store.softDelete({ itemId: item.itemId, expectedUpdatedAt: item.updatedAt });
        yield* publishChanged(threadId);
        yield* notify(threadId);
        return;
      }
      const leaseOwner = `next-turn-queue:${process.pid}:${crypto.randomUUID()}`;
      const claimed = yield* store.claim({
        itemId: item.itemId,
        expectedRevision,
        leaseOwner,
        now: new Date().toISOString(),
        leaseExpiresAt: new Date(Date.now() + DISPATCH_LEASE_TTL_MS).toISOString(),
      });
      if (claimed === null) {
        const latest = yield* store.listByThread(threadId);
        if (latest.state.revision !== expectedRevision) {
          readyHeads.delete(threadId);
          yield* notify(threadId);
          return;
        }
        const previous = readyHeads.get(threadId);
        const at = Date.now();
        const head =
          previous?.itemId === item.itemId
            ? previous
            : { itemId: item.itemId, since: at, reported: false };
        readyHeads.set(threadId, head);
        if (!head.reported && at - head.since >= 120_000) {
          head.reported = true;
          yield* Effect.logWarning("queue.stuck", {
            threadId,
            itemId: item.itemId,
            expectedRevision,
            gate: gate.kind,
            waitingSince: new Date(head.since).toISOString(),
          });
          yield* notify(threadId);
        }
        return;
      }
      readyHeads.delete(threadId);
      yield* Ref.update(activeDispatches, (current) => new Set(current).add(item.itemId));

      const latestState = yield* store.listByThread(threadId);
      if (latestState.state.paused) {
        yield* store.releaseLease({
          itemId: item.itemId,
          leaseOwner,
          notBefore: new Date().toISOString(),
          errorCode: "manual_pause",
          errorDetail: "Queue paused before dispatch.",
          clearDispatchStartedAt: true,
          consumeAttempt: false,
        });
        yield* finishDispatch(item.itemId);
        return;
      }

      // A bound scheduled turn is rejected, not allowed to restore its admitted settings.
      const bound =
        Option.isSome(sqlOption) &&
        (yield* isBoundScheduledSubmission(sqlOption.value, claimed.item.command.commandId).pipe(
          Effect.mapError(storageError),
        ));
      const owned =
        Option.isSome(sqlOption) &&
        (yield* linked(sqlOption.value, claimed.item.command.commandId).pipe(
          Effect.mapError(storageError),
        ));
      const command = {
        ...claimed.item.command,
        ...(owned && Option.isSome(sqlOption)
          ? yield* coordinatorProfile(sqlOption.value, claimed.item.command.commandId).pipe(
              Effect.mapError(storageError),
            )
          : {}),
        ...(claimed.item.command.expectedTurnId
          ? {
              type: "thread.turn.steer" as const,
              expectedTurnId: claimed.item.command.expectedTurnId,
            }
          : {}),
        ...(bound || owned ? { requireCurrentSettings: true as const } : {}),
        dispatchSource: "next-turn-queue" as const,
        createdAt: claimed.item.dispatchStartedAt ?? claimed.item.command.createdAt,
      };
      const exit = yield* Effect.exit(
        engine.dispatch(
          claimed.item.command.expectedTurnId
            ? {
                ...command,
                type: "thread.turn.steer",
                expectedTurnId: claimed.item.command.expectedTurnId,
              }
            : { ...command, type: "thread.turn.start" },
          owned && Option.isSome(sqlOption)
            ? Object.assign(() => true, {
                inTransaction:
                  sqlOption.value`SELECT 1 FROM next_turn_queue q JOIN thread_orchestrator_submissions s ON q.command_id=s.command_id
             JOIN thread_orchestrator_runs r ON r.id=s.run_id WHERE q.item_id=${item.itemId} AND q.command_id=${command.commandId}
             AND q.lease_owner=${leaseOwner} AND q.deleted_at IS NULL AND q.status='dispatching' AND s.fenced=0
             AND r.active=1 AND s.generation=r.generation AND r.status IN ('dispatching','waiting','deciding')`.pipe(
                    Effect.map((rows) => rows.length === 1),
                    Effect.mapError(toPersistenceSqlError("checkCoordinatorLease")),
                  ),
              })
            : resultCommand
              ? Object.assign(
                  (model: Parameters<typeof ownsResultSubmission>[0]) =>
                    ownsResultSubmission(model, resultCommand),
                  {
                    inTransaction: Option.isSome(sqlOption)
                      ? sqlOption.value`SELECT 1 FROM next_turn_queue
                WHERE item_id = ${item.itemId} AND submission_id = ${item.submissionId}
                  AND command_id = ${resultCommand.commandId} AND status = 'dispatching'
                  AND deleted_at IS NULL AND lease_owner = ${leaseOwner}`.pipe(
                          Effect.map((rows) => rows.length === 1),
                          Effect.mapError(toPersistenceSqlError("checkWorkflowResultLease")),
                        )
                      : Effect.succeed(false),
                  },
                )
              : undefined,
        ),
      );
      yield* finishDispatch(item.itemId);
      if (exit._tag === "Success") {
        readinessRetries.delete(threadId);
        yield* store.markAwaitingDelivery({
          itemId: item.itemId,
          leaseOwner,
          sequence: exit.value.sequence,
        });
        yield* publishSnapshotIfChanged(threadId);
        if (!claimed.item.command.expectedTurnId)
          yield* settleWaiter(item.itemId, {
            disposition: claimed.item.command.expectedTurnId ? "steered" : "started",
            submissionId: item.submissionId,
            sequence: exit.value.sequence,
          });
        return;
      }

      const error = Cause.squash(exit.cause);
      if (
        (resultCommand || owned) &&
        error &&
        typeof error === "object" &&
        "_tag" in error &&
        error._tag === "OrchestrationCommandInvariantError" &&
        "detail" in error &&
        error.detail === "The action is no longer current."
      ) {
        yield* store.releaseLease({
          itemId: item.itemId,
          leaseOwner,
          notBefore: new Date().toISOString(),
          errorCode: "workflow_superseded",
          errorDetail: "The workflow no longer owns this turn.",
          clearDispatchStartedAt: true,
          consumeAttempt: false,
        });
        yield* store.softDelete({ itemId: item.itemId });
        yield* publishChanged(threadId);
        yield* notify(threadId);
        return;
      }
      if (
        error &&
        typeof error === "object" &&
        "_tag" in error &&
        error._tag === "ThreadSettingsChangedError"
      ) {
        const staleReply = claimed.item.command.requireCurrentSettings === true;
        if (staleReply) {
          yield* store.markFailed({
            itemId: item.itemId,
            leaseOwner,
            errorCode: "stale-defaults",
            errorDetail:
              "The conversation settings changed. Review the queued reply before retrying.",
            rejectSubmission: true,
          });
          yield* publishSnapshotIfChanged(threadId);
          yield* notify(threadId);
          yield* settleWaiter(item.itemId, {
            disposition: "rejected",
            submissionId: item.submissionId,
            reasonCode: "stale-defaults",
          });
          return;
        }
        yield* store.releaseLease({
          itemId: item.itemId,
          leaseOwner,
          notBefore: new Date().toISOString(),
          errorCode: "scheduled_task_canceled",
          errorDetail: "The conversation's settings changed before the queued message was sent.",
          clearDispatchStartedAt: true,
          consumeAttempt: false,
        });
        yield* store.softDelete({ itemId: item.itemId });
        yield* notify(threadId);
        yield* publishSnapshotIfChanged(threadId);
        yield* settleWaiter(item.itemId, {
          disposition: "rejected",
          submissionId: item.submissionId,
          reasonCode: "scheduled_task_canceled",
        });
        return;
      }
      if (
        claimed.item.command.expectedTurnId &&
        error &&
        typeof error === "object" &&
        "_tag" in error &&
        error._tag === "OrchestrationCommandInvariantError"
      ) {
        if (claimed.item.command.requireCurrentSettings === true) {
          yield* store.markFailed({
            itemId: item.itemId,
            leaseOwner,
            errorCode: "stale-turn",
            errorDetail: "The active turn changed before steering.",
            rejectSubmission: true,
          });
          yield* publishChanged(threadId);
          yield* notify(threadId);
          yield* settleWaiter(item.itemId, {
            disposition: "rejected",
            submissionId: item.submissionId,
            reasonCode: "stale-turn",
          });
          return;
        }
        yield* store.fallbackSteer(claimed.item.command.commandId);
        yield* engine
          .dispatch({
            type: "thread.activity.append",
            commandId: CommandId.makeUnsafe(`steer-queued:${claimed.item.command.commandId}`),
            threadId,
            activity: {
              id: importEventIdFactory.makeUnsafe(`steer-queued:${claimed.item.command.commandId}`),
              kind: "turn.steer.queued",
              tone: "info",
              summary: "Steer not accepted; queued",
              payload: { messageId: claimed.item.command.message.messageId },
              turnId: null,
              createdAt: new Date().toISOString(),
            },
            createdAt: new Date().toISOString(),
          })
          .pipe(Effect.mapError(storageError));
        yield* notify(threadId);
        yield* publishChanged(threadId);
        yield* settleWaiter(item.itemId, {
          disposition: "queued",
          submissionId: item.submissionId,
          itemId: item.itemId,
          snapshot: yield* getSnapshot(threadId),
        });
        return;
      }
      const notReady =
        !!error &&
        typeof error === "object" &&
        "_tag" in error &&
        error._tag === "ThreadTurnNotReadyError";
      const previousRetry = readinessRetries.get(threadId);
      const readinessAttempt = notReady
        ? (previousRetry?.commandId === claimed.item.command.commandId ? previousRetry.count : 0) +
          1
        : 0;
      if (notReady)
        readinessRetries.set(threadId, {
          commandId: claimed.item.command.commandId,
          count: readinessAttempt,
        });
      else readinessRetries.delete(threadId);
      const outcome = classifyNextTurnDispatchFailure({
        error,
        postClaimAttempt: claimed.item.attemptCount,
        readinessAttempt,
      });
      yield* applyDispatchFailure(claimed.item, leaseOwner, outcome);
      yield* publishSnapshotIfChanged(threadId);
      yield* settleWaiter(item.itemId, {
        disposition: "queued",
        submissionId: item.submissionId,
        itemId: item.itemId,
        snapshot: yield* getSnapshot(threadId),
      });
    });

  let workers: ReadonlyArray<DrainableWorker<ThreadId>> = [];

  const enqueueDirect = (threadId: ThreadId) =>
    Effect.suspend(() => (stopping ? Effect.void : workers[shardFor(threadId)]!.enqueue(threadId)));

  workers = yield* Effect.forEach(
    Array.from({ length: QUEUE_WORKER_SHARDS }),
    (_, index) =>
      makeBackgroundWorker(
        (threadId: ThreadId) =>
          processThread(threadId).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logError("next-turn queue worker failed", {
                    threadId,
                    cause: Cause.pretty(cause),
                  }),
            ),
          ),
        { name: `NextTurnQueueDispatcher.${index}`, key: (item) => String(item) },
      ),
    { concurrency: 1 },
  );

  yield* registerShutdown("queue-work", "drain", () =>
    Effect.forEach(workers, (worker) => worker.drain, { concurrency: "unbounded", discard: true }),
  );

  const notify = (threadId: ThreadId) =>
    Effect.sync(() => retries.cancel(threadId)).pipe(Effect.andThen(enqueueDirect(threadId)));

  const pauseForEvent = (
    threadId: ThreadId,
    reasonCode: QueueHoldReason,
    detail: string,
    interruptRequestedSequence?: number,
  ) =>
    store
      .placeHold({
        threadId,
        kind: holdKindForReason[reasonCode],
        actor: "orchestration",
        reasonCode,
        detail,
        interruptRequestedSequence,
      })
      .pipe(Effect.andThen(notify(threadId)));

  const cancelUnsentResume = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const queue = yield* store.listByThread(threadId);
      for (const item of queue.items)
        if (item.scheduleReason === "usage_limit_reset" && item.status === "queued")
          yield* store.softDelete({ itemId: item.itemId }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("could not cancel unsent usage resume", {
                    threadId,
                    itemId: item.itemId,
                    cause: Cause.pretty(cause),
                  }),
            ),
          );
    });
  const reactToDomainEvent = (event: OrchestrationEvent) =>
    Effect.gen(function* () {
      const threadId = event.aggregateKind === "thread" ? (event.aggregateId as ThreadId) : null;
      if (threadId === null) return;
      switch (event.type) {
        case "thread.activity-appended":
          if (event.payload.activity.kind === "conversation.rewind.failed") yield* notify(threadId);
          return;
        case "thread.session-stop-requested":
          yield* cancelUnsentResume(threadId);
          yield* notify(threadId);
          return;
        case "thread.deleted":
          retries.cancel(threadId);
          workspaceRestore.forget(threadId);
          readyHeads.delete(threadId);
          yield* Ref.update(lastPublishedSnapshots, (snapshots) => {
            const next = new Map(snapshots);
            next.delete(threadId);
            return next;
          });
          yield* store.deleteForThread(threadId);
          yield* publishChanged(threadId);
          return;
        case "thread.archived":
          yield* cancelUnsentResume(threadId);
          yield* notify(threadId);
          return;
        case "thread.conversation-revert-requested":
          yield* cancelUnsentResume(threadId);
          // The durable rewind request gates dispatch until it succeeds or is cancelled.
          yield* notify(threadId);
          return;
        case "thread.checkpoint-revert-requested":
          yield* cancelUnsentResume(threadId);
          yield* pauseForEvent(
            threadId,
            "thread_reverted",
            "Queue paused because the thread was reverted.",
          );
          return;
        case "thread.compact-requested":
          if (event.payload.trigger === "automatic") {
            yield* Ref.update(automaticCompacting, (current) => {
              const next = new Map(current);
              next.set(threadId, Date.now());
              return next;
            });
            yield* notify(threadId);
          } else {
            yield* pauseForEvent(
              threadId,
              "thread_compacted",
              "Queue paused because the thread was compacted.",
            );
          }
          return;
        case "thread.compacted":
          yield* Ref.update(automaticCompacting, (current) => {
            const next = new Map(current);
            next.delete(threadId);
            return next;
          });
          yield* notify(threadId);
          return;
        case "thread.turn-interrupt-requested": {
          const data = yield* store.listByThread(threadId);
          if (
            event.commandId !== null &&
            data.state.interruptSuppressionCommandId === event.commandId
          ) {
            yield* store.setInterruptSuppression({ threadId, commandId: null });
            yield* notify(threadId);
          } else {
            yield* cancelUnsentResume(threadId);
            yield* pauseForEvent(
              threadId,
              "turn_interrupted",
              "Queue paused because the active turn was interrupted.",
              event.sequence,
            );
          }
          return;
        }
        case "thread.session-set": {
          const current = ((yield* engine.getReadModel()).threads ?? []).find(
            (entry) => entry.id === threadId,
          )?.session;
          if (
            event.payload.settledTurnId &&
            current?.status === "ready" &&
            current.lastError === null
          ) {
            yield* store.resetUsageResumeStreak(threadId);
            yield* store.completeUsageResume(threadId);
          }
          if (
            current?.usageLimit &&
            !current.activeTurnId &&
            current.status !== "running" &&
            current.status !== "starting"
          )
            yield* scanUsageLimitResumes(false, threadId);
          yield* notify(threadId);
          return;
        }
        case "thread.user-input-resolved":
        case "thread.unarchived":
        case "thread.reverted":
          yield* notify(threadId);
          return;
        default:
          return;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("next-turn queue event reaction failed", {
          eventType: event.type,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const scheduleResume = (input: {
    threadId: ThreadId;
    source: "manual" | "auto";
    notBefore?: string | undefined;
    expectedLimitKey?: string | undefined;
    thread?: OrchestrationThread | undefined;
  }) =>
    scheduleUsageLimitResumeFor(input).pipe(
      Effect.provideService(OrchestrationEngineService, engine),
      Effect.provideService(NextTurnQueueStore, store),
      (effect) =>
        Option.isSome(secretsOption)
          ? effect.pipe(Effect.provideService(ServerSecretStore, secretsOption.value))
          : effect,
      (effect) =>
        Option.isSome(restartSettingsOption)
          ? effect.pipe(Effect.provideService(ServerSettingsService, restartSettingsOption.value))
          : effect,
    );
  const scanSemaphore = yield* Semaphore.make(1);
  const previousPolicy = new Map<ThreadId, boolean>();
  const refreshAttempts = new Map<
    ThreadId,
    { key: string; inFlight: boolean; attempts: number; nextAllowedAt: number }
  >();
  const refreshLimit = (threadId: ThreadId, expectedKey: string) =>
    Effect.gen(function* () {
      const thread = ((yield* engine.getReadModel()).threads ?? []).find(
        (entry) => entry.id === threadId,
      );
      const session = thread?.session;
      if (
        !session?.usageLimit ||
        usageLimitKey(session) !== expectedKey ||
        Option.isNone(usageOption)
      )
        return { resolved: false };
      const detectedAt = new Date().toISOString();
      const result = yield* usageOption.value
        .refreshAccount(session.usageLimit.providerInstanceId)
        .pipe(Effect.mapError(storageError));
      if (!result.fresh || !result.snapshot)
        return { resolved: false, nextAllowedAt: result.nextAllowedAt };
      const limit = resolveAccountUsageLimit(session.usageLimit, result.snapshot, detectedAt, {
        model: thread?.modelSelection?.model ?? thread?.model,
      });
      if (!limit.resetsAt) return { resolved: false };
      const latest = ((yield* engine.getReadModel()).threads ?? []).find(
        (entry) => entry.id === threadId,
      )?.session;
      if (!latest || usageLimitKey(latest) !== expectedKey) return { resolved: true };
      yield* engine
        .dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe(timeOrderedUuid()),
          threadId,
          session: { ...latest, usageLimit: { ...session.usageLimit, ...limit } },
          createdAt: new Date().toISOString(),
        })
        .pipe(Effect.mapError(storageError));
      const target = Math.max(Date.now(), Date.parse(limit.resetsAt)) + BUFFER_MS;
      const notBefore = normalizeTarget(target);
      if (notBefore && target <= Date.now() + MAX_HORIZON_MS) {
        const queue = yield* store.listByThread(threadId);
        yield* store.rescheduleByInstance(session.usageLimit.providerInstanceId, notBefore, {
          limitKey: expectedKey,
          revision: queue.state.revision,
        });
        yield* notify(threadId);
      }
      return { resolved: true };
    });
  const scanUsageLimitResumes = (
    policyChange = false,
    failureThreadId?: ThreadId,
    emittedSettings?: ServerSettings,
  ) =>
    scanSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (Option.isNone(restartSettingsOption)) return;
        const settings = emittedSettings ?? (yield* restartSettingsOption.value.getSettings);
        const model = yield* engine.getReadModel();
        if (!failureThreadId) {
          const liveThreads = new Map(
            model.threads
              .filter((thread) => !thread.deletedAt)
              .map((thread) => [thread.id, thread]),
          );
          for (const id of previousPolicy.keys())
            if (!liveThreads.has(id)) previousPolicy.delete(id);
          for (const id of inspectionRetries.keys())
            if (!liveThreads.has(id)) inspectionRetries.delete(id);
          for (const id of readinessRetries.keys())
            if (!liveThreads.has(id)) readinessRetries.delete(id);
          for (const [id, attempt] of refreshAttempts) {
            const current = liveThreads.get(id)?.session;
            if (
              !liveThreads.has(id) ||
              usageLimitKey(current) !== attempt.key ||
              current?.usageLimit?.resetsAt
            )
              refreshAttempts.delete(id);
          }
        }
        const candidates = failureThreadId
          ? model.threads.filter((thread) => thread.id === failureThreadId)
          : model.threads;
        const policies = candidates.map((thread) => ({
          thread,
          enabled: autoResumeUsageLimitEnabled(settings, thread.projectId),
          wasEnabled: previousPolicy.get(thread.id),
        }));
        // Only policy transitions need revocation. SQL filters the entire disabled scope once.
        const disabled = policies
          .filter(({ enabled, wasEnabled }) => !enabled && wasEnabled !== false)
          .map(({ thread }) => thread.id);
        for (const id of yield* store.revokeAutoResumes(disabled)) {
          yield* publishChanged(id);
          yield* notify(id);
        }
        for (const { thread, enabled, wasEnabled } of policies) {
          // Failure events and sweeps may see a new setting before its subscription callback.
          // They must not consume the transition that grants eligibility to existing blocks.
          if (!failureThreadId && (policyChange || wasEnabled === undefined))
            previousPolicy.set(thread.id, enabled);
          const session = thread.session;
          if (
            !session?.usageLimit ||
            session.activeTurnId ||
            session.status === "starting" ||
            session.status === "running"
          )
            continue;
          const key = usageLimitKey(session);
          if (!key) continue;
          const future =
            !!session.usageLimit.resetsAt && Date.parse(session.usageLimit.resetsAt) > Date.now();
          // The failure event records the effective policy even when its reset is unknown.
          // Sweeps must not create a row that preempts that decision.
          if (failureThreadId === thread.id || (enabled && future))
            yield* store.recordUsageResumeFailure(thread.id, key, enabled);
          if (policyChange && enabled && wasEnabled !== true) {
            if (!future) continue;
            yield* store.markUsageResumeEligible(thread.id, key);
          }
          if (!enabled) continue;
          if (!failureThreadId && !future && session.usageLimit.resetsAt) {
            const ledger = yield* store.getUsageResumeLedger(thread.id);
            if (!ledger || ledger.limitKey !== key) continue;
          }
          if (!session.usageLimit.resetsAt && !failureThreadId) {
            const previous = refreshAttempts.get(thread.id);
            if (
              !previous ||
              previous.key !== key ||
              (!previous.inFlight && previous.nextAllowedAt <= Date.now())
            ) {
              const attempt = {
                key,
                inFlight: true,
                attempts: (previous?.key === key ? previous.attempts : 0) + 1,
                nextAllowedAt: 0,
              };
              refreshAttempts.set(thread.id, attempt);
              yield* refreshLimit(thread.id, key).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("usage-limit refresh failed", {
                    cause: Cause.pretty(cause),
                  }).pipe(Effect.as({ resolved: false })),
                ),
                Effect.tap((result) =>
                  Effect.sync(() => {
                    if (refreshAttempts.get(thread.id) !== attempt) return;
                    if (result.resolved) refreshAttempts.delete(thread.id);
                    else {
                      attempt.inFlight = false;
                      const providerDeadline =
                        "nextAllowedAt" in result && typeof result.nextAllowedAt === "string"
                          ? Date.parse(result.nextAllowedAt)
                          : 0;
                      attempt.nextAllowedAt = Math.max(
                        Number.isFinite(providerDeadline) ? providerDeadline : 0,
                        Date.now() +
                          Math.min(300_000, 5_000 * 2 ** Math.min(6, attempt.attempts - 1)),
                      );
                    }
                  }),
                ),
                Effect.forkIn(sourceScope),
              );
            }
          }
          const result = yield* scheduleResume({ threadId: thread.id, source: "auto", thread });
          if (result.kind === "created" || result.kind === "rebound") {
            yield* publishChanged(thread.id);
            yield* notify(thread.id);
          }
        }
      }),
    );
  const recoverRestartTurns = Effect.gen(function* () {
    if (Option.isNone(sqlOption)) return;
    const recovery = Option.isSome(restartSettingsOption)
      ? recoverRestartTurnMarkers.pipe(
          Effect.provideService(ServerSettingsService, restartSettingsOption.value),
        )
      : recoverRestartTurnMarkers;
    const markers = yield* sqlOption.value<{
      threadId: ThreadId;
    }>`SELECT thread_id AS "threadId" FROM restart_turn_markers`.pipe(
      Effect.mapError(storageError),
    );
    const resumed = yield* recovery.pipe(
      Effect.provideService(SqlClient.SqlClient, sqlOption.value),
      Effect.provideService(OrchestrationEngineService, engine),
      Effect.provideService(NextTurnQueueStore, store),
      Effect.mapError(storageError),
    );
    for (const threadId of resumed) yield* notify(threadId);
    if (markers.length) {
      const remaining = yield* sqlOption.value<{
        threadId: ThreadId;
      }>`SELECT thread_id AS "threadId" FROM restart_turn_markers`.pipe(
        Effect.mapError(storageError),
      );
      const pending = new Set(remaining.map((marker) => marker.threadId));
      for (const marker of markers)
        if (!pending.has(marker.threadId)) yield* publishChanged(marker.threadId);
    }
  });

  let safetySweepCount = 0;
  let lastHoldSweep = 0;
  const safetySweep = Effect.gen(function* () {
    if (stopping) return;
    const maintenanceDue = safetySweepCount++ % SCAN_EVERY_SWEEPS === 0;
    yield* Ref.update(automaticCompacting, (current) => {
      const next = new Map(current);
      const cutoff = Date.now() - 5 * 60_000;
      for (const [threadId, startedAt] of next) {
        if (startedAt <= cutoff) next.delete(threadId);
      }
      return next;
    });
    const live = yield* Ref.get(activeDispatches);
    const reclaimed = yield* store.reclaimStaleLeases(live);
    const expired = yield* store.hardDeleteExpired;
    yield* store.purgeSettledSubmissions;
    const actionable = yield* store.listActionableThreadIds;
    let held: ReadonlyArray<ThreadId> = [];
    if (Date.now() - lastHoldSweep >= 60_000) {
      held = yield* store.listHeldThreads;
      lastHoldSweep = Date.now();
      yield* Metric.update(queueHeldThreads, held.length);
      yield* Metric.update(
        queueStuckThreads,
        [...readyHeads.values()].filter((head) => head.reported).length,
      );
    }
    yield* Effect.forEach(new Set([...reclaimed, ...expired, ...actionable, ...held]), notify, {
      concurrency: 4,
      discard: true,
    });
    yield* recoverRestartTurns.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("restart recovery sweep failed", { cause: Cause.pretty(cause) }),
      ),
    );
    if (maintenanceDue)
      yield* Effect.gen(function* () {
        yield* scanUsageLimitResumes();
        yield* store.pruneUsageResumeLedger(
          new Date(Date.now() - LEDGER_RETENTION_MS).toISOString(),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("usage-limit maintenance failed", { cause: Cause.pretty(cause) }),
        ),
      );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("next-turn queue safety sweep failed", { cause: Cause.pretty(cause) }),
    ),
  );

  const dispatcher: NextTurnQueueDispatcherShape = {
    notify,
    scheduleUsageLimitResume: (input) =>
      Effect.gen(function* () {
        const thread = (yield* engine.getReadModel()).threads.find(
          (entry) => entry.id === input.threadId,
        );
        if (input.expectedLimitKey && usageLimitKey(thread?.session) !== input.expectedLimitKey)
          return yield* new NextTurnQueueConflictError({
            message: "The usage limit changed. Refresh and try again.",
          });
        const result = yield* scheduleResume({
          ...input,
          source: input.source ?? "manual",
          thread,
        });
        if (result.kind === "ineligible" || result.kind === "transient")
          return yield* new NextTurnQueueUsageLimitStateError({
            message: result.reason,
            reason: result.kind,
          });
        if (result.kind === "already_scheduled" && input.notBefore) {
          const context = (yield* store.listByThread(input.threadId)).items.find(
            (item) => item.scheduleReason === "usage_limit_reset",
          );
          const metadata = context ? yield* store.getUsageResumeContext(context.itemId) : null;
          if (metadata) {
            const queue = yield* store.listByThread(input.threadId);
            const target = normalizeTarget(Date.parse(input.notBefore));
            if (target)
              yield* store.rescheduleByInstance(metadata.providerInstanceId, target, {
                limitKey: metadata.limitKey,
                revision: queue.state.revision,
              });
          }
        }
        yield* publishChanged(input.threadId);
        yield* notify(input.threadId);
        return yield* getSnapshot(input.threadId);
      }),
    resendAuthFailedTurn: (input) =>
      Effect.gen(function* () {
        if (Option.isNone(sqlOption))
          return { kind: "ineligible", reason: "Resend is unavailable." } as const;
        const result = yield* resendAuthFailedTurn(input).pipe(
          Effect.provideService(SqlClient.SqlClient, sqlOption.value),
          Effect.provideService(OrchestrationEngineService, engine),
          Effect.provideService(NextTurnQueueStore, store),
          Effect.catchTag("SqlError", (error) => Effect.fail(storageError(error))),
        );
        if (result.kind === "sent") {
          yield* publishChanged(input.threadId);
          yield* notify(input.threadId);
        }
        return result;
      }),
    cancelUsageLimitResume: (input) =>
      Effect.gen(function* () {
        const data = yield* store.listByThread(input.threadId);
        if (data.state.revision !== input.expectedRevision)
          return yield* new NextTurnQueueConflictError({
            message: "The queue changed. Refresh and try again.",
          });
        const item = data.items.find(
          (item) => item.itemId === input.itemId && item.scheduleReason === "usage_limit_reset",
        );
        if (item?.status === "dispatching")
          return { kind: "already_sending" as const, snapshot: yield* getSnapshot(input.threadId) };
        if (item)
          yield* store.softDelete({
            itemId: item.itemId,
            expectedUpdatedAt: item.updatedAt,
            expectedRevision: input.expectedRevision,
          });
        yield* publishChanged(input.threadId);
        yield* notify(input.threadId);
        return { kind: "cancelled" as const, snapshot: yield* getSnapshot(input.threadId) };
      }).pipe(
        Effect.catchTag("NextTurnQueueItemDispatchingError", () =>
          getSnapshot(input.threadId).pipe(
            Effect.map((snapshot) => ({ kind: "already_sending" as const, snapshot })),
          ),
        ),
      ),
    refreshUsageLimitResume: (input) =>
      Effect.gen(function* () {
        const current = ((yield* engine.getReadModel()).threads ?? []).find(
          (entry) => entry.id === input.threadId,
        )?.session;
        if (usageLimitKey(current) !== input.expectedLimitKey)
          return yield* new NextTurnQueueConflictError({
            message: "The usage limit changed. Refresh and try again.",
          });
        yield* refreshLimit(input.threadId, input.expectedLimitKey);
        yield* publishChanged(input.threadId);
        return yield* getSnapshot(input.threadId);
      }),
    drain: Effect.forEach(workers, (worker) => worker.drain, {
      concurrency: QUEUE_WORKER_SHARDS,
      discard: true,
    }),
    getSnapshot: (threadId) => getSnapshot(threadId),
    diagnostics: (threadId) =>
      Effect.gen(function* () {
        const snapshot = yield* getSnapshot(threadId);
        const { thread, session, runningTurn, terminalTurn, pendingTurnStart } =
          yield* readQueueLifecycle(threadId, {
            threads,
            sessions,
            turns,
          }).pipe(Effect.mapError(storageError));
        const { state } = yield* store.listByThread(threadId);
        return {
          snapshot: {
            threadId,
            revision: snapshot.revision,
            paused: snapshot.paused,
            quarantinedCount: snapshot.quarantinedCount,
            wait: snapshot.wait ? { ...snapshot.wait, detail: null } : null,
            unresolvedDelivery: snapshot.unresolvedDelivery ?? null,
            items: snapshot.items.map((item) => ({
              itemId: item.itemId,
              position: item.position,
              status: item.status,
              attemptCount: item.attemptCount,
              notBefore: item.notBefore,
              sendCondition: item.sendCondition ?? null,
              messageLength: item.command.message.text.length,
              attachmentCount: item.command.message.attachments.length,
            })),
          },
          holds: snapshot.holds.map((hold) => ({ ...hold, detail: null })),
          events: (yield* store.listHoldEvents(threadId, 50)).map((event) => ({
            ...event,
            detail: null,
          })),
          gateInputs: {
            threadExists: thread !== null,
            archived: thread?.archivedAt != null,
            deleted: thread?.deletedAt != null,
            hasWorktree: thread?.worktreePath != null,
            sessionStatus: session?.status ?? null,
            activeTurnId: session?.activeTurnId ?? null,
            runningTurnId: runningTurn?.turnId ?? null,
            terminalTurnId: terminalTurn?.turnId ?? null,
            terminalTurnState: terminalTurn?.state ?? null,
            pendingStartAt: pendingTurnStart?.requestedAt ?? null,
            acknowledgedFailedTurnId: state.acknowledgedFailedTurnId,
            sessionFailureAcknowledged:
              session?.status === "error" &&
              queueSessionFailureKey(session) === state.acknowledgedSessionFailureKey,
            worktreeBlocked: state.worktreeBlockToken !== null,
            automaticCompaction: (yield* Ref.get(automaticCompacting)).has(threadId),
            transitionReason: (yield* transitionGate(threadId))?.reasonCode ?? null,
          },
        };
      }),
    getWorkspaceStatus: (threadId) =>
      store
        .listByThread(threadId)
        .pipe(Effect.flatMap((data) => readWorkspaceStatus(threadId, data.state))),
    setWorkspaceRestorer: workspaceRestore.register,
    getSummary: store.summary,
    submitAndSettle: (input) =>
      Effect.gen(function* () {
        const waiter = yield* Deferred.make<TurnSubmissionResult, NextTurnQueueError>();
        yield* Ref.update(waiters, (current) => new Map(current).set(input.itemId, waiter));
        yield* notify(input.threadId);
        return yield* Deferred.await(waiter).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            onTimeout: () =>
              getSnapshot(input.threadId).pipe(
                Effect.map(
                  (snapshot): TurnSubmissionResult => ({
                    disposition: "queued",
                    submissionId: input.submissionId,
                    itemId: input.itemId,
                    snapshot,
                  }),
                ),
              ),
          }),
          Effect.ensuring(
            Ref.update(waiters, (current) => {
              const next = new Map(current);
              next.delete(input.itemId);
              return next;
            }),
          ),
        );
      }),
    promote: (input) =>
      Effect.gen(function* () {
        const { threadId, interruptCommandId } = yield* store.promote({
          itemId: input.itemId,
          expectedRevision: input.expectedRevision,
          interruptCommandId: input.interruptActive
            ? CommandId.makeUnsafe(timeOrderedUuid())
            : null,
        });
        if (interruptCommandId !== null) {
          const interruptExit = yield* Effect.exit(
            engine.dispatch({
              type: "thread.turn.interrupt",
              commandId: interruptCommandId,
              threadId,
              createdAt: new Date().toISOString(),
            }),
          );
          if (interruptExit._tag === "Failure") {
            yield* store.setInterruptSuppression({ threadId, commandId: null });
          }
        }
        yield* notify(threadId);
        yield* publishChanged(threadId);
        return yield* getSnapshot(threadId);
      }),
    refreshGate: (threadId) =>
      Effect.gen(function* () {
        yield* notify(threadId);
        return yield* getSnapshot(threadId);
      }),
    getBlockingDelivery: (threadId) =>
      store
        .listByThread(threadId)
        .pipe(Effect.flatMap((data) => findBlockingDelivery(threadId, data.items))),
    reconcileDeliveryPause: (threadId) =>
      reconcileDeliveryPause(threadId).pipe(
        Effect.tap((changed) =>
          changed ? publishChanged(threadId).pipe(Effect.andThen(notify(threadId))) : Effect.void,
        ),
        Effect.asVoid,
      ),
    handleDeliveryOutcome: (outcome) =>
      Effect.gen(function* () {
        // The worker already retired the fenced scheduled item; the rest of the queue proceeds.
        if (outcome.state === "abandoned") {
          yield* reconcileDeliveryPause(outcome.threadId);
          yield* publishChanged(outcome.threadId);
          yield* notify(outcome.threadId);
          return;
        }
        const item = yield* store.getByCommandId(outcome.commandId);
        if (
          outcome.state === "rejected" &&
          item?.command.continuationRequestId &&
          Option.isSome(sqlOption)
        ) {
          // Buffered native output cannot be replayed as a prompt. Retire only a
          // proven rejection, under the same writer reservation as the state check.
          const abandoned = yield* sqlOption.value.withTransaction(
            Effect.gen(function* () {
              const current = yield* deliveries.getByCommandId(outcome.commandId);
              if (current?.deliveryId !== outcome.deliveryId || current.state !== "rejected")
                return false;
              if (!(yield* deliveries.markAbandoned(outcome.deliveryId))) return false;
              yield* store.markDeliveryFailed({
                commandId: outcome.commandId,
                errorCode: "delivery_rejected",
                errorDetail: outcome.detail ?? "The buffered native continuation was not adopted.",
              });
              yield* store.discardDelivery({ commandId: outcome.commandId });
              return true;
            }),
          );
          if (abandoned) {
            yield* reconcileDeliveryPause(outcome.threadId);
            yield* publishChanged(outcome.threadId);
            yield* notify(outcome.threadId);
          }
          return;
        }
        if (outcome.state === "rejected" && item?.command.expectedTurnId) {
          if (item.command.requireCurrentSettings) {
            yield* deliveries.markAbandoned(outcome.deliveryId).pipe(Effect.mapError(storageError));
            yield* store.markFailed({
              itemId: item.itemId,
              leaseOwner: null,
              errorCode: "stale-turn",
              errorDetail: "The provider rejected steering the observed turn.",
              rejectSubmission: true,
            });
            yield* settleWaiter(item.itemId, {
              disposition: "rejected",
              submissionId: item.submissionId,
              reasonCode: "stale-turn",
            });
            yield* reconcileDeliveryPause(item.threadId);
            yield* publishChanged(item.threadId);
            yield* notify(item.threadId);
            return;
          }
          yield* store.fallbackSteer(outcome.commandId);
          yield* engine
            .dispatch({
              type: "thread.activity.append",
              commandId: CommandId.makeUnsafe(`steer-queued:${outcome.commandId}`),
              threadId: item.threadId,
              activity: {
                id: importEventIdFactory.makeUnsafe(`steer-queued:${outcome.commandId}`),
                kind: "turn.steer.queued",
                tone: "info",
                summary: "Steer not accepted; queued",
                payload: { messageId: item.command.message.messageId },
                turnId: null,
                createdAt: new Date().toISOString(),
              },
              createdAt: new Date().toISOString(),
            })
            .pipe(Effect.mapError(storageError));
          yield* settleWaiter(item.itemId, {
            disposition: "queued",
            submissionId: item.submissionId,
            itemId: item.itemId,
            snapshot: yield* getSnapshot(item.threadId),
          });
          yield* publishChanged(outcome.threadId);
          yield* notify(outcome.threadId);
          return;
        }
        if (outcome.state === "accepted" && item?.command.expectedTurnId) {
          const receipt = yield* receipts
            .getByCommandId({ commandId: outcome.commandId })
            .pipe(Effect.mapError(storageError));
          yield* settleWaiter(item.itemId, {
            disposition: "steered",
            submissionId: item.submissionId,
            sequence: Option.isSome(receipt) ? receipt.value.resultSequence : 0,
          });
        }
        yield* outcome.state === "accepted"
          ? store
              .completeDelivery({ commandId: outcome.commandId })
              .pipe(
                Effect.andThen(reconcileDeliveryPause(outcome.threadId)),
                Effect.andThen(publishChanged(outcome.threadId)),
                Effect.andThen(notify(outcome.threadId)),
              )
          : store
              .markDeliveryFailed({
                commandId: outcome.commandId,
                errorCode:
                  outcome.state === "ambiguous" ? "delivery_ambiguous" : "delivery_rejected",
                errorDetail: outcome.detail ?? "The provider did not confirm the queued turn.",
              })
              .pipe(
                Effect.andThen(
                  store.placeHold({
                    threadId: outcome.threadId,
                    kind: "delivery",
                    actor: "dispatcher",
                    reasonCode:
                      outcome.state === "ambiguous" ? "delivery_ambiguous" : "delivery_rejected",
                    detail: outcome.detail ?? "The provider did not confirm the queued turn.",
                    token: outcome.commandId,
                  }),
                ),
                Effect.andThen(publishChanged(outcome.threadId)),
                Effect.andThen(notify(outcome.threadId)),
              );
      }).pipe(Effect.mapError(storageError)),
    changes: Stream.fromPubSub(changesPubSub),
    summaryChanges: Stream.fromPubSub(summaryChangesPubSub),
    start: Effect.gen(function* () {
      if (stopping) return;
      yield* Effect.addFinalizer(() => stopSources);
      if (Option.isSome(restartSettingsOption))
        yield* Stream.runForEach(yield* restartSettingsOption.value.subscribeChanges, (settings) =>
          scanUsageLimitResumes(true, undefined, settings).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("usage resume settings scan failed", {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        ).pipe(Effect.forkIn(sourceScope));
      yield* Effect.gen(function* () {
        const live = yield* Ref.get(activeDispatches);
        yield* store.reclaimStaleLeases(live);
        yield* store.deleteOrphans;
        yield* store.drainOrphanedAttachments;
        yield* recoverRestartTurns;
        yield* scanUsageLimitResumes();
        yield* store.scanActionableThreads((page) =>
          Effect.forEach(page, notify, { concurrency: 4, discard: true }),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("next-turn queue startup reconciliation failed", {
            cause: Cause.pretty(cause),
          }),
        ),
      );
      yield* Stream.runForEach(engine.streamDomainEvents, reactToDomainEvent).pipe(
        Effect.forkIn(sourceScope, { startImmediately: true }),
      );
      yield* Stream.runForEach(receiptBus.stream, (receipt) => notify(receipt.threadId)).pipe(
        Effect.forkIn(sourceScope),
      );
      yield* Effect.forever(safetySweep.pipe(Effect.andThen(Effect.sleep("5 seconds")))).pipe(
        Effect.forkIn(sourceScope),
      );
    }),
  };

  return dispatcher;
});

export const NextTurnQueueDispatcherLive = Layer.effect(
  NextTurnQueueDispatcher,
  makeNextTurnQueueDispatcher,
);
