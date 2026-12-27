import type {
  CommandId,
  OrchestrationReadModel,
  ThreadId,
  ThreadTurnStartCommand,
  TurnId,
} from "@t3tools/contracts";
import { holdsAutomaticResume } from "@t3tools/shared/pendingUserInputs";
import { Effect, Layer, ServiceMap, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { NextTurnQueueDispatcher } from "../../nextTurnQueue/Services/NextTurnQueueDispatcher.ts";
import { NextTurnQueueStore } from "../../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { threadHasBlockedWork } from "../../nextTurnQueue/restartTurns.ts";
import { canonicalRequestHash } from "../../nextTurnQueue/canonicalRequestHash.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { MAX_TERMINAL_RECEIPT_ATTEMPTS } from "../../persistence/Services/ProviderTerminalEvents.ts";
import { ProviderContinuationRequests } from "../../provider/ProviderContinuationRequests.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { ThreadBackgroundWork } from "../Services/ThreadBackgroundWork.ts";
import {
  OrchestrationEngineService,
  type OrchestrationCommandGuard,
} from "../Services/OrchestrationEngine.ts";

export function ownsResultSubmission(
  model: OrchestrationReadModel,
  command: ThreadTurnStartCommand,
) {
  const thread = model.threads.find((t) => t.id === command.threadId);
  return (
    !!thread &&
    !thread.deletedAt &&
    !thread.archivedAt &&
    !thread.settledAt &&
    model.planningWorkflows.some((w) => {
      const stage = w.implementation;
      return (
        !w.archivedAt &&
        !w.deletedAt &&
        stage?.threadId === thread.id &&
        (stage.status === "implementing" || stage.status === "applying_reviews") &&
        stage.completion?.stage ===
          (stage.status === "implementing" ? "implementation" : "apply-feedback") &&
        stage.completion.root ===
          ((stage.status === "implementing"
            ? stage.implementationDispatchCommandId
            : stage.revisionDispatchCommandId) ?? null) &&
        stage.completion?.continuation?.commandId === command.commandId &&
        (stage.completion.turns.at(-1) === thread.latestTurn?.turnId ||
          (thread.latestTurn?.state === "completed" && !!thread.latestTurn.processingQuiescedAt)) &&
        (stage.worktreePath === undefined || stage.worktreePath === thread.worktreePath) &&
        (stage.branch == null || stage.branch === thread.branch)
      );
    })
  );
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const work = yield* ThreadBackgroundWork;
  const native = yield* ProviderContinuationRequests;
  const providers = yield* ProviderService;
  const queue = yield* NextTurnQueueStore;
  const dispatcher = yield* NextTurnQueueDispatcher;
  const engine = yield* OrchestrationEngineService;

  const inspect = (id: ThreadId, origins: readonly TurnId[], after?: string, reviewHead?: TurnId) =>
    Effect.gen(function* () {
      const fences = (yield* sql<{
        history: number;
        blocked: number;
        restart: number;
        exhausted: number;
      }>`SELECT
      EXISTS(SELECT 1 FROM provider_session_runtime WHERE thread_id = ${id}
        AND json_type(runtime_payload_json,'$.historyReconciliationRequired') = 'object') AS history,
      EXISTS(SELECT 1 FROM restart_turn_markers WHERE thread_id = ${id}) AS restart,
      EXISTS(SELECT 1 FROM provider_terminal_events WHERE thread_id = ${id} AND applied_at IS NULL AND attempt >= ${MAX_TERMINAL_RECEIPT_ATTEMPTS}) AS exhausted,
      EXISTS(SELECT 1 FROM provider_terminal_events WHERE thread_id = ${id} AND applied_at IS NULL
        UNION ALL SELECT 1 FROM provider_turn_deliveries WHERE thread_id = ${id} AND state IN ('pending','sending','ambiguous')
        UNION ALL SELECT 1 FROM projection_pending_approvals WHERE thread_id = ${id} AND status = 'pending'
        UNION ALL SELECT 1 FROM rewind_requests WHERE thread_id = ${id}
        UNION ALL SELECT 1 FROM next_turn_queue WHERE thread_id = ${id} AND deleted_at IS NULL
          AND status IN ('queued','dispatching') AND (schedule_reason = 'usage_limit_reset' OR command_id LIKE 'resume:%')) AS blocked`)[0]!;
      const resumes = yield* sql<{
        turnId: TurnId;
        commandId: string;
        human: number;
        available: string | null;
        createdAt?: string;
      }>`SELECT d.provider_turn_id AS "turnId",
      wt.available_results AS available, d.created_at AS "createdAt",
      d.command_id AS "commandId", CASE WHEN p.source = 'human' THEN 1 ELSE 0 END AS human
      FROM provider_turn_deliveries d LEFT JOIN provider_submission_provenance p
      ON d.command_id = p.command_id AND d.thread_id = p.thread_id
      LEFT JOIN workflow_background_turns wt ON wt.thread_id=d.thread_id AND wt.turn_id=d.provider_turn_id
      WHERE d.thread_id = ${id} AND d.state = 'accepted' AND d.provider_turn_id IS NOT NULL
        AND (d.command_id LIKE 'resume:%' OR d.command_id LIKE 'usage-resume:%'
          OR (p.source = 'human' AND (d.created_at > ${after ?? null}
            OR (${reviewHead ?? null} IS NOT NULL AND (d.provider_turn_id = ${reviewHead ?? null}
              OR wt.rowid > (SELECT rowid FROM workflow_background_turns
                WHERE thread_id = ${id} AND turn_id = ${origins[0] ?? null}))))))
      ORDER BY d.rowid`;
      // Cumulative patches include interleaved human edits. Track their work
      // independently of the turns allowed to declare the stage complete.
      const contributing = reviewHead ? resumes.filter((r) => r.human).map((r) => r.turnId) : [];
      const evidence = yield* work.readWorkflowWork(id, [
        ...new Set([...origins, ...contributing]),
      ]);
      const pending = native.pendingFor(id);
      return {
        ...evidence,
        resumes: resumes.map(({ available, ...resume }) => ({
          ...resume,
          available: available ? (JSON.parse(available) as string[]) : [],
        })),
        incomplete: !!(fences.history || fences.exhausted || providers.hasIncompleteHistory?.(id)),
        blocked: !!(
          fences.blocked ||
          fences.restart ||
          (pending && origins.includes(pending.previousTurnId))
        ),
      };
    }).pipe(Effect.mapError(toPersistenceSqlError("WorkflowCompletion.inspect")));

  const enqueue = (
    command: ThreadTurnStartCommand,
    stillCurrent: NonNullable<OrchestrationCommandGuard["inTransaction"]>,
  ) =>
    Effect.gen(function* () {
      const { threadId, commandId } = command;
      const notify = yield* sql.withTransaction(
        Effect.gen(function* () {
          const model = yield* engine.getReadModel();
          const thread = model.threads.find((t) => t.id === threadId);
          if (
            !thread ||
            !ownsResultSubmission(model, command) ||
            thread.session?.activeTurnId ||
            thread.pendingUserInputs?.some(holdsAutomaticResume) ||
            native.pendingFor(threadId)
          )
            return false;
          if (
            (yield* sql`SELECT 1 FROM provider_turn_deliveries WHERE command_id = ${commandId}
        UNION ALL SELECT 1 FROM restart_turn_markers WHERE thread_id = ${threadId}`).length
          )
            return false;
          if (yield* queue.getBySubmissionId(commandId)) return false;
          if (!(yield* stillCurrent)) return false;
          const state = yield* queue.listByThread(threadId);
          if (
            state.state.paused ||
            state.state.worktreeBlockToken ||
            state.quarantinedCount ||
            (yield* threadHasBlockedWork(threadId).pipe(
              Effect.provideService(NextTurnQueueStore, queue),
              Effect.provideService(SqlClient.SqlClient, sql),
            ))
          )
            return false;
          yield* queue.insertSubmission({
            command,
            submissionId: commandId,
            itemId: commandId,
            submissionSource: "automation",
            requestHash: canonicalRequestHash(command),
            atHead: false,
          });
          return true;
        }),
      );
      if (notify) yield* dispatcher.notify(threadId);
    }).pipe(Effect.mapError(toPersistenceSqlError("WorkflowCompletion.enqueue")));
  return {
    inspect,
    enqueue,
    canceled: (id: CommandId) =>
      Effect.gen(function* () {
        const submission = yield* queue.getBySubmissionId(id);
        return (
          !!submission &&
          (["canceled", "cleared", "rejected"].includes(submission.disposition) ||
            (yield* queue.getByCommandId(id))?.status === "failed")
        );
      }),
    changes: Stream.merge(Stream.merge(work.lifecycleChanges, native.changes), dispatcher.changes),
  };
});

export class WorkflowCompletionRuntime extends ServiceMap.Service<
  WorkflowCompletionRuntime,
  Effect.Success<typeof make>
>()("t3/orchestration/Layers/WorkflowCompletionRuntime") {}
export const WorkflowCompletionRuntimeLive = Layer.effect(WorkflowCompletionRuntime, make);
