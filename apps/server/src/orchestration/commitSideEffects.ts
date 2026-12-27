import {
  coordinatedWorkflow,
  ownsWorkflowStage,
  workflowReleased,
} from "../threadOrchestrator/gate.ts";
import type { OrchestrationCommand, OrchestrationReadModel } from "@t3tools/contracts";
import { OrchestrationEvent } from "@t3tools/contracts";
import { Effect, Option, Schema } from "effect";
import { scheduledContinuationFor } from "../scheduledTasks/continuations.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { requireAttachmentOwner } from "../attachmentOwnership.ts";
import { canonicalRequestHash } from "../nextTurnQueue/canonicalRequestHash.ts";
import type { NextTurnQueueStoreShape } from "../nextTurnQueue/Services/NextTurnQueueStore.ts";
import type { WorkspaceTransitionsShape } from "../persistence/Services/WorkspaceTransitions.ts";
import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { stopThreadPullRequestWatches } from "./stopThreadPullRequestWatches.ts";
import { usageLimitFailureKey } from "@t3tools/shared/usageLimit";
import { makeQueueHolds } from "../nextTurnQueue/Layers/queueHolds.ts";

/** All calls run inside the engine's existing command/event transaction. */
export function makeCommitSideEffects({
  sql,
  transitions,
  queueStore,
}: {
  readonly sql: SqlClient.SqlClient;
  readonly transitions: Option.Option<Pick<WorkspaceTransitionsShape, "cancel">>;
  readonly queueStore: Option.Option<Pick<NextTurnQueueStoreShape, "insertSubmission">>;
}) {
  const queueHolds = makeQueueHolds(sql);
  return (
    savedEvent: OrchestrationEvent,
    {
      commandType,
      steerFallback,
      readModel,
    }: {
      readonly commandType: OrchestrationCommand["type"];
      readonly steerFallback: boolean;
      /** The read model with `savedEvent` already applied. */
      readonly readModel: OrchestrationReadModel;
    },
  ) =>
    Effect.gen(function* () {
      const closing =
        savedEvent.type === "thread.archived" ||
        savedEvent.type === "thread.deleted" ||
        savedEvent.type === "thread.settled";
      if (
        closing ||
        savedEvent.type === "thread.reverted" ||
        (savedEvent.type === "thread.message-sent" &&
          savedEvent.payload.role === "user" &&
          savedEvent.payload.authorship !== "automation")
      ) {
        const id = savedEvent.payload.threadId;
        const status = closing ? "stopped" : "paused";
        const reason = closing ? "Parent closed." : "Conversation changed. Resume to reconsider.";
        const affected = yield* sql<{
          id: string;
        }>`UPDATE thread_orchestrator_runs SET active=${closing ? 0 : 1},status=${status},revision=revision+1,
          state_json=json_set(json_remove(state_json,'$.run.checkpoint'),'$.run.status',${status},'$.run.revision',revision+1,'$.run.reason',${reason})
          WHERE active=1 AND (thread_id=${id} OR (${savedEvent.type === "thread.reverted" ? 1 : 0}=1 AND EXISTS
          (SELECT 1 FROM thread_orchestrator_tasks t WHERE t.run_id=thread_orchestrator_runs.id AND t.thread_id=${id}))) RETURNING id`;
        for (const row of affected)
          yield* sql`UPDATE thread_orchestrator_submissions SET fenced=1 WHERE run_id=${row.id} AND task_id IS NULL`;
      }
      if (savedEvent.type === "thread.archived" || savedEvent.type === "thread.deleted") {
        if (Option.isSome(transitions))
          yield* transitions.value.cancel(savedEvent.payload.threadId).pipe(Effect.orDie);
      }
      if (
        savedEvent.type === "thread.settled" ||
        savedEvent.type === "thread.archived" ||
        savedEvent.type === "thread.deleted" ||
        savedEvent.type === "thread.turn-interrupt-requested" ||
        savedEvent.type === "thread.session-stop-requested"
      ) {
        yield* sql`DELETE FROM thread_settlement_requests WHERE thread_id=${savedEvent.payload.threadId}`;
        yield* stopThreadPullRequestWatches(
          sql,
          savedEvent.payload.threadId,
          savedEvent.occurredAt,
        );
      }
      if (savedEvent.type === "thread.settled") {
        const settledThread = readModel.threads.find(
          (thread) => thread.id === savedEvent.payload.threadId,
        );
        const project = readModel.projects.find(
          (project) => project.id === settledThread?.projectId,
        );
        const scripts = project?.scripts.filter((script) => script.runOnWorktreeSettle) ?? [];
        if (settledThread?.worktreePath && project && scripts.length) {
          yield* sql`INSERT INTO thread_settlement_hooks(thread_id,job_id,settled_at,worktree_path,project_id,scripts_json,state,updated_at) VALUES(${settledThread.id},${savedEvent.eventId},${savedEvent.payload.settledAt},${settledThread.worktreePath},${project.id},${JSON.stringify(scripts)},'pending',${savedEvent.occurredAt}) ON CONFLICT(thread_id) DO UPDATE SET job_id=excluded.job_id,settled_at=excluded.settled_at,worktree_path=excluded.worktree_path,project_id=excluded.project_id,scripts_json=excluded.scripts_json,state='pending',updated_at=excluded.updated_at`;
        }
      }
      if (
        savedEvent.type === "thread.unsettled" ||
        savedEvent.type === "thread.archived" ||
        savedEvent.type === "thread.deleted"
      ) {
        yield* sql`UPDATE thread_settlement_hooks SET state='canceled',updated_at=${savedEvent.occurredAt} WHERE thread_id=${savedEvent.payload.threadId} AND state='pending'`;
      }
      if (
        savedEvent.type === "thread.session-stop-requested" ||
        savedEvent.type === "thread.archived" ||
        (savedEvent.type === "thread.turn-interrupt-requested" &&
          savedEvent.payload.turnId === undefined)
      ) {
        yield* sql`UPDATE provider_turn_deliveries SET state = 'rejected', certainty = 'not_sent',
        error_code = 'cancelled_before_send', error_detail = 'The session stopped before this turn was sent.',
        updated_at = ${savedEvent.occurredAt}
        WHERE thread_id = ${savedEvent.payload.threadId} AND state = 'pending'`;
      }
      if (
        savedEvent.type === "thread.session-stop-requested" ||
        savedEvent.type === "thread.archived"
      ) {
        // Commit cancellation with the stop intent: a crash before live
        // subscribers run must never revive an unsent continuation.
        const threadId = savedEvent.payload.threadId;
        const limitKey = usageLimitFailureKey(
          readModel.threads.find((thread) => thread.id === threadId)?.session?.usageLimit,
        );
        if (limitKey) {
          yield* sql`INSERT INTO usage_limit_resumes
          (thread_id,limit_key,state,source,auto_eligible_at_failure,created_at,updated_at)
          VALUES (${threadId},${limitKey},'cancelled','auto',0,${savedEvent.occurredAt},${savedEvent.occurredAt})
          ON CONFLICT(thread_id,limit_key) DO UPDATE SET state='cancelled',
          auto_eligible_at_failure=0,updated_at=excluded.updated_at`;
        }
        yield* sql`UPDATE usage_limit_resumes SET state = 'cancelled',
        updated_at = ${savedEvent.occurredAt}
        WHERE thread_id = ${savedEvent.payload.threadId} AND state = 'scheduled'`;
        const cancelled = yield* sql<{ submissionId: string }>`
        UPDATE next_turn_queue SET deleted_at = ${savedEvent.occurredAt},
          updated_at = ${savedEvent.occurredAt}
        WHERE thread_id = ${savedEvent.payload.threadId}
          AND schedule_reason = 'usage_limit_reset'
          AND status = 'queued' AND deleted_at IS NULL
        RETURNING submission_id AS "submissionId"
      `;
        for (const item of cancelled) {
          yield* sql`UPDATE turn_submissions SET disposition = 'canceled',
          reason_code = ${savedEvent.type === "thread.archived" ? "thread_archived" : "session_stopped"}, settled_at = ${savedEvent.occurredAt}
          WHERE submission_id = ${item.submissionId} AND disposition IN ('pending', 'queued')`;
        }
        if (cancelled.length > 0)
          yield* sql`UPDATE next_turn_queue_state SET revision = revision + 1,
          updated_at = ${savedEvent.occurredAt} WHERE thread_id = ${savedEvent.payload.threadId}`;
      }
      if (savedEvent.type === "thread.message-sent" && savedEvent.payload.role === "user") {
        yield* sql`DELETE FROM thread_settlement_requests WHERE thread_id=${savedEvent.payload.threadId}`;
      }
      if (savedEvent.type === "thread.archived") {
        const { threadId } = savedEvent.payload;
        const live =
          yield* sql`SELECT 1 FROM next_turn_queue WHERE thread_id = ${threadId} AND deleted_at IS NULL LIMIT 1`;
        if (live.length > 0) {
          yield* queueHolds
            .placeHold({
              threadId,
              kind: "archive",
              reasonCode: "thread_archived",
              actor: "orchestration",
            })
            .pipe(Effect.orDie);
        }
      }
      if (savedEvent.type === "thread.unarchived") {
        yield* queueHolds
          .releaseHold({
            threadId: savedEvent.payload.threadId,
            kind: "archive",
            actor: "orchestration",
          })
          .pipe(Effect.orDie);
      }
      if (savedEvent.type === "thread.message-sent") {
        yield* Effect.forEach(
          savedEvent.payload.attachments ?? [],
          (attachment) =>
            Effect.gen(function* () {
              yield* sql`
              DELETE FROM attachment_owners
              WHERE attachment_id = ${attachment.id}
                AND owner_kind IN ('ingress', 'queue_item')
            `;
              yield* requireAttachmentOwner(
                sql,
                attachment.id,
                "message",
                savedEvent.payload.messageId,
                savedEvent.occurredAt,
              );
            }),
          { concurrency: 1, discard: true },
        );
      }
      if (
        savedEvent.type === "thread.turn-start-requested" ||
        savedEvent.type === "thread.turn-steer-requested"
      ) {
        const eventJson = Schema.encodeSync(Schema.fromJsonString(OrchestrationEvent))(savedEvent);
        const workflow = coordinatedWorkflow(readModel, savedEvent.payload.threadId);
        if (workflow && savedEvent.type === "thread.turn-start-requested" && savedEvent.commandId) {
          const stage = yield* ownsWorkflowStage(sql, workflow.id, savedEvent.payload.threadId);
          const human =
            yield* sql`SELECT 1 FROM provider_submission_provenance WHERE command_id=${savedEvent.commandId} AND source='human'`;
          if (!stage && !human.length && !(yield* workflowReleased(sql, workflow.id)))
            return yield* new OrchestrationCommandInvariantError({
              commandType,
              detail: "The coordinator no longer owns this workflow stage.",
            });
          if (stage && !human.length) {
            const payload = savedEvent.payload;
            const thread = readModel.threads.find((t) => t.id === payload.threadId);
            const expected = JSON.stringify({
              ...payload,
              workflowId: workflow.id,
              expectedWorktree: thread?.worktreePath ?? null,
            });
            yield* sql`INSERT INTO thread_orchestrator_submissions
              (command_id,run_id,generation,thread_id,task_id,message_id,command_json)
              SELECT ${savedEvent.commandId},r.id,r.generation,${payload.threadId},t.id,${payload.messageId},${expected}
              FROM thread_orchestrator_tasks t JOIN thread_orchestrator_runs r ON r.id=t.run_id
              WHERE r.active=1 AND r.generation=json_extract(t.task_json,'$.generation')
              AND t.status IN ('dispatching','running','blocked')
              AND (t.workflow_id=${workflow.id} OR t.thread_id=${payload.threadId})
              ON CONFLICT(command_id) DO NOTHING`;
          }
        }
        if (steerFallback)
          yield* sql`UPDATE provider_turn_deliveries SET event_json = ${eventJson}, state = 'pending', provider_turn_id = NULL, attempt = 0, error_code = NULL, error_detail = NULL, certainty = NULL, not_before = NULL, outcome_projected_at = NULL WHERE command_id = ${savedEvent.commandId} AND state = 'rejected' AND certainty = 'not_sent'`;
        yield* sql`
        INSERT OR IGNORE INTO provider_turn_deliveries (
          delivery_id, thread_id, command_id, message_id, state, attempt,
          pre_send_turn_ids_json, event_json, created_at, updated_at
        ) VALUES (
          ${savedEvent.commandId}, ${savedEvent.payload.threadId},
          ${savedEvent.commandId}, ${savedEvent.payload.messageId}, 'pending', 0,
          '[]', ${eventJson}, ${savedEvent.occurredAt}, ${savedEvent.occurredAt}
        )
      `;
      }
      if (savedEvent.type === "thread.user-input-resolved") {
        const command = savedEvent.payload.command;
        if (command) {
          if (Option.isNone(queueStore))
            return yield* new OrchestrationCommandInvariantError({
              commandType,
              detail: "The durable answer queue is unavailable.",
            });
          const sourceInput = yield* sql<{
            turn_id: string | null;
          }>`SELECT json_extract(payload_json,'$.turnId') AS turn_id FROM projection_pending_user_inputs WHERE thread_id=${savedEvent.payload.threadId} AND request_id=${savedEvent.payload.requestId}`;
          const scheduledRun = yield* scheduledContinuationFor(
            savedEvent.payload.threadId,
            sourceInput[0]?.turn_id,
            "user_input",
          ).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.mapError(
              (error) =>
                new OrchestrationCommandInvariantError({ commandType, detail: error.message }),
            ),
          );
          yield* queueStore.value
            .insertSubmission({
              scheduledRun,
              submissionId: command.commandId,
              itemId: command.commandId,
              requestHash: canonicalRequestHash(command),
              command,
              atHead: command.expectedTurnId !== undefined,
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestrationCommandInvariantError({
                    commandType,
                    detail: error.message,
                  }),
              ),
            );
          for (const attachment of savedEvent.payload.attachments ?? [])
            yield* sql`DELETE FROM attachment_owners WHERE attachment_id = ${attachment.id} AND owner_kind = 'ingress' AND owner_id = ${savedEvent.commandId}`;
        } else
          for (const attachment of savedEvent.payload.attachments ?? []) {
            yield* sql`DELETE FROM attachment_owners WHERE attachment_id = ${attachment.id} AND owner_kind = 'ingress' AND owner_id = ${savedEvent.commandId}`;
            yield* requireAttachmentOwner(
              sql,
              attachment.id,
              "user_input",
              savedEvent.payload.requestId,
              savedEvent.occurredAt,
            );
          }
      }
      if (savedEvent.type === "thread.rewind-draft-resolved") {
        const { operationId, threadId } = savedEvent.payload;
        if (savedEvent.payload.intent === "cancel") {
          // Cancel an untouched rewind, or an uncertain native file rewind explicitly acknowledged after stopping the provider.
          // Prepared rewinds have not changed provider history. Give the prompt's attachments back to its
          // message, restore the queue, and unblock the thread. Deleting the
          // request row also stops a Retry still queued behind the rewind
          // gate, and a run that already loaded the operation loses its
          // conditional claim of `provider-pending` against this delete.
          const pending = (yield* sql<{
            target_message_id: string;
          }>`SELECT target_message_id FROM rewind_operations WHERE operation_id = ${operationId} AND thread_id = ${threadId} AND (state = 'prepared' OR (mode = 'conversation-and-files' AND state = 'reconciliation-required' AND EXISTS (SELECT 1 FROM native_operations WHERE operation_id = ${`native-files:${operationId}`} AND thread_id = ${threadId} AND state = 'cancelled')))`)[0];
          if (!pending)
            return yield* new OrchestrationCommandInvariantError({
              commandType,
              detail:
                "This rewind is already in progress or finished and can no longer be cancelled.",
            });
          const draftOwners = yield* sql<{
            attachmentId: string;
          }>`SELECT attachment_id AS "attachmentId" FROM attachment_owners WHERE owner_kind = 'rewind_draft' AND owner_id = ${operationId}`;
          for (const owner of draftOwners)
            yield* requireAttachmentOwner(
              sql,
              owner.attachmentId,
              "message",
              pending.target_message_id,
              savedEvent.occurredAt,
            );
          yield* sql`DELETE FROM attachment_owners WHERE owner_kind = 'rewind_draft' AND owner_id = ${operationId}`;
          yield* queueHolds
            .releaseHold({
              threadId,
              kind: "rewind",
              actor: "rewind",
              onlyIfReason: "reconciliation_required",
              onlyIfToken: operationId,
            })
            .pipe(Effect.orDie);
          yield* sql`DELETE FROM rewind_requests WHERE operation_id = ${operationId}`;
          yield* sql`DELETE FROM rewind_operations WHERE operation_id = ${operationId}`;
        } else {
          const draft =
            yield* sql`SELECT operation_id FROM rewind_operations WHERE operation_id = ${operationId} AND thread_id = ${threadId} AND state = 'completed'`;
          if (!draft.length)
            return yield* new OrchestrationCommandInvariantError({
              commandType,
              detail: "This rewind draft is not ready.",
            });
          yield* sql`DELETE FROM attachment_owners WHERE owner_kind = 'rewind_draft' AND owner_id = ${operationId} AND attachment_id IN (SELECT attachment_id FROM attachments WHERE thread_id = ${threadId})`;
          yield* sql`UPDATE rewind_operations SET draft_resolved_at = ${savedEvent.occurredAt} WHERE operation_id = ${operationId} AND thread_id = ${threadId} AND state = 'completed'`;
        }
      }
      if (savedEvent.type === "thread.reverted") {
        yield* sql`DELETE FROM checkpoint_capture_attempts AS attempt
          WHERE attempt.thread_id = ${savedEvent.payload.threadId} AND NOT EXISTS (
            SELECT 1 FROM projection_turns AS turn WHERE
              turn.thread_id = attempt.thread_id AND turn.turn_id = attempt.turn_id
          )`;
      }
      if (savedEvent.type === "thread.reverted" && savedEvent.payload.removedTurnIds) {
        const { threadId } = savedEvent.payload;
        for (const turnId of savedEvent.payload.removedTurnIds)
          yield* sql`INSERT OR IGNORE INTO native_history_retired_turns(thread_id, turn_id, retired_at)
            VALUES (${threadId}, ${turnId}, ${savedEvent.occurredAt})`;
        if (!savedEvent.payload.operationId) {
          const removed = new Set(savedEvent.payload.removedTurnIds);
          const turnHold = (yield* queueHolds.listHolds(threadId)).find(
            (hold) => hold.kind === "turn",
          );
          if (turnHold?.turnId && removed.has(turnHold.turnId))
            yield* queueHolds
              .releaseHold({ threadId, kind: "turn", actor: "rewind" })
              .pipe(Effect.orDie);
          const queued =
            yield* sql`SELECT 1 FROM next_turn_queue WHERE thread_id = ${threadId} AND deleted_at IS NULL LIMIT 1`;
          if (queued.length > 0)
            yield* queueHolds
              .placeHold({
                threadId,
                kind: "lifecycle",
                actor: "rewind",
                reasonCode: "thread_reverted",
              })
              .pipe(Effect.orDie);
        }
        yield* sql`DELETE FROM restart_turn_markers WHERE thread_id = ${threadId}`;
      }
      if (savedEvent.type === "thread.reverted" && savedEvent.payload.operationId) {
        const { operationId, threadId } = savedEvent.payload;
        yield* sql`DELETE FROM restart_turn_markers WHERE thread_id = ${threadId}`;
        const queued =
          yield* sql`SELECT 1 FROM next_turn_queue WHERE thread_id = ${threadId} AND deleted_at IS NULL LIMIT 1`;
        yield* queueHolds
          .releaseHold({
            threadId,
            kind: "rewind",
            actor: "rewind",
            onlyIfReason: "reconciliation_required",
            onlyIfToken: operationId,
          })
          .pipe(Effect.orDie);
        yield* queueHolds
          .releaseHold({ threadId, kind: "turn", actor: "rewind" })
          .pipe(Effect.orDie);
        if (queued.length > 0)
          yield* queueHolds
            .placeHold({
              threadId,
              kind: "lifecycle",
              actor: "rewind",
              reasonCode: "thread_reverted",
            })
            .pipe(Effect.orDie);
        yield* sql`UPDATE rewind_operations SET state = 'completed', updated_at = ${savedEvent.occurredAt} WHERE operation_id = ${savedEvent.payload.operationId} AND thread_id = ${savedEvent.payload.threadId} AND state = 'files-confirmed'`;
        yield* sql`DELETE FROM rewind_requests WHERE operation_id = ${savedEvent.payload.operationId}`;
      }
      if (savedEvent.type === "thread.conversation-revert-requested") {
        yield* sql`INSERT OR IGNORE INTO rewind_requests(operation_id, thread_id, payload_json, created_at)
          VALUES (${savedEvent.payload.operationId}, ${savedEvent.payload.threadId}, ${JSON.stringify(savedEvent.payload)}, ${savedEvent.occurredAt})`;
      }
    });
}
