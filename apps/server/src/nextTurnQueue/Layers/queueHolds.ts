import { QueueResumableHoldReason, ThreadId, TurnId } from "@t3tools/contracts";
import { Effect, Metric } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

import { NextTurnQueueConflictError } from "../Errors.ts";
import { queueHoldsTotal, queueHoldDuration } from "../../observability/Metrics.ts";
import { holdKindForReason } from "../holdReasons.ts";
import { queueSessionFailureKey } from "../sessionFailure.ts";
import type { ProjectionThreadSession } from "../../persistence/Services/ProjectionThreadSessions.ts";
import type {
  PlaceQueueHoldInput,
  QueueHold,
  QueueHoldEvent,
  ReleaseQueueHoldInput,
  ResumeQueueInput,
} from "../Services/NextTurnQueueStore.ts";

export function makeQueueHolds(sql: SqlClient) {
  const listHolds = (threadId: ThreadId) =>
    sql<Omit<QueueHold, "turnId"> & { turnId: string | null }>`
      SELECT kind, reason_code AS "reasonCode", detail, actor, turn_id AS "turnId", token,
        placed_at AS "placedAt" FROM next_turn_queue_holds
      WHERE thread_id = ${threadId}
      ORDER BY CASE kind WHEN 'workspace' THEN 0 WHEN 'delivery' THEN 1 ELSE 2 END, placed_at, kind
    `.pipe(
      Effect.map((rows) =>
        rows.map(
          (row): QueueHold => ({
            ...row,
            turnId: row.turnId ? TurnId.makeUnsafe(row.turnId) : null,
          }),
        ),
      ),
    );

  const listHoldEvents = (threadId: ThreadId, limit: number) =>
    sql<QueueHoldEvent>`
      SELECT id, kind, action, reason_code AS "reasonCode", detail, actor, at
      FROM next_turn_queue_hold_events WHERE thread_id = ${threadId}
      ORDER BY id DESC LIMIT ${Math.max(0, Math.min(50, Math.trunc(limit)))}
    `;

  const checkRevision = (threadId: ThreadId, expectedRevision: number | undefined) =>
    Effect.gen(function* () {
      if (expectedRevision === undefined) return;
      const [row] = yield* sql<{ revision: number }>`
        SELECT revision FROM next_turn_queue_state WHERE thread_id = ${threadId}
      `;
      if ((row?.revision ?? 0) !== expectedRevision)
        return yield* new NextTurnQueueConflictError({
          message: "The queue changed in another client. Refresh and try again.",
        });
    });

  const record = (
    threadId: ThreadId,
    action: QueueHoldEvent["action"],
    hold: Pick<QueueHold, "kind" | "reasonCode" | "detail" | "actor">,
    at: string,
  ) =>
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO next_turn_queue_hold_events (thread_id, kind, action, reason_code, detail, actor, at, notify)
        VALUES (${threadId}, ${hold.kind}, ${action}, ${hold.reasonCode}, ${hold.detail}, ${hold.actor}, ${at},
          ${
            action === "placed" &&
            (hold.kind === "workspace" ||
              hold.kind === "delivery" ||
              hold.kind === "usage" ||
              hold.kind === "item" ||
              hold.kind === "rewind" ||
              hold.reasonCode === "turn_failed" ||
              hold.reasonCode === "turn_never_started")
              ? 1
              : 0
          } AND EXISTS (
            SELECT 1 FROM next_turn_queue WHERE thread_id = ${threadId} AND deleted_at IS NULL
          ))
      `;
      yield* sql`
        INSERT INTO next_turn_queue_state (thread_id, revision, updated_at)
        VALUES (${threadId}, 1, ${at})
        ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at
      `;
      yield* Effect.logInfo("queue.hold", {
        threadId,
        kind: hold.kind,
        reason: hold.reasonCode,
        actor: hold.actor,
        action,
      });
    });

  const placeHold = (input: PlaceQueueHoldInput) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* checkRevision(input.threadId, input.expectedRevision);
        if (holdKindForReason[input.reasonCode] !== input.kind)
          return yield* new NextTurnQueueConflictError({
            message: "Invalid queue hold kind for this reason.",
          });
        if (input.interruptRequestedSequence !== undefined) {
          const newerSend = yield* sql`
            SELECT 1 FROM next_turn_queue_state WHERE thread_id = ${input.threadId}
              AND last_human_send_sequence >= ${input.interruptRequestedSequence}
          `;
          if (newerSend.length > 0) return;
        }
        const previous = (yield* listHolds(input.threadId)).find(
          (hold) => hold.kind === input.kind,
        );
        const detail = input.detail ?? null;
        const token = input.token ?? null;
        const turnId = input.turnId ?? null;
        if (
          previous?.reasonCode === input.reasonCode &&
          previous.detail === detail &&
          previous.turnId === turnId &&
          previous.token === token
        )
          return;
        const at = new Date().toISOString();
        yield* sql`
          INSERT INTO next_turn_queue_holds (thread_id, kind, reason_code, detail, actor, turn_id, token, placed_at)
          VALUES (${input.threadId}, ${input.kind}, ${input.reasonCode}, ${detail}, ${input.actor},
            ${turnId}, ${token}, ${previous?.placedAt ?? at})
          ON CONFLICT(thread_id, kind) DO UPDATE SET reason_code = excluded.reason_code,
            detail = excluded.detail, actor = excluded.actor, turn_id = excluded.turn_id, token = excluded.token
        `;
        yield* record(input.threadId, previous ? "updated" : "placed", { ...input, detail }, at);
        if (!previous)
          yield* Metric.update(
            Metric.withAttributes(queueHoldsTotal, {
              kind: input.kind,
              reason: input.reasonCode,
              actor: input.actor,
            }),
            1,
          );
      }),
    );

  const releaseHold = (input: ReleaseQueueHoldInput) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* checkRevision(input.threadId, input.expectedRevision);
        const [hold] = yield* sql<Pick<QueueHold, "reasonCode" | "detail" | "placedAt">>`
          DELETE FROM next_turn_queue_holds WHERE thread_id = ${input.threadId} AND kind = ${input.kind}
            AND (${input.onlyIfReason ?? null} IS NULL OR reason_code = ${input.onlyIfReason ?? null})
            AND (${input.onlyIfToken === undefined ? 0 : 1} = 0 OR token IS ${input.onlyIfToken ?? null})
          RETURNING reason_code AS "reasonCode", detail, placed_at AS "placedAt"
        `;
        if (!hold) return false;
        yield* record(input.threadId, "released", { ...input, ...hold }, new Date().toISOString());
        yield* Metric.update(
          Metric.withAttributes(queueHoldDuration, {
            kind: input.kind,
            reason: hold.reasonCode,
          }),
          Math.max(0, (Date.now() - Date.parse(hold.placedAt)) / 1_000),
        );
        return true;
      }),
    );

  const acknowledgeFailures = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const [terminal] = yield* sql<{ turnId: string; state: string }>`
        SELECT turn_id AS "turnId", state FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id IS NOT NULL
          AND state IN ('error', 'completed', 'interrupted')
        ORDER BY COALESCE(completed_at, started_at, requested_at) DESC, turn_id DESC LIMIT 1
      `;
      const [session] = yield* sql<
        Pick<
          ProjectionThreadSession,
          "status" | "lastErrorId" | "lastError" | "lastErrorOccurredAt"
        >
      >`
        SELECT status, last_error_id AS "lastErrorId", last_error AS "lastError",
          last_error_occurred_at AS "lastErrorOccurredAt"
        FROM projection_thread_sessions WHERE thread_id = ${threadId}
      `;
      const sessionFailure = queueSessionFailureKey(session ?? null);
      const failedTurnId = terminal?.state === "error" ? terminal.turnId : null;
      yield* sql`UPDATE next_turn_queue_state
        SET acknowledged_failed_turn_id = COALESCE(${failedTurnId}, acknowledged_failed_turn_id),
          acknowledged_session_failure_key = COALESCE(${sessionFailure}, acknowledged_session_failure_key),
          revision = revision + 1
        WHERE thread_id = ${threadId} AND (
          (${failedTurnId} IS NOT NULL AND acknowledged_failed_turn_id IS NOT ${failedTurnId}) OR
          (${sessionFailure} IS NOT NULL AND acknowledged_session_failure_key IS NOT ${sessionFailure})
        )`;
    });

  const resume = (input: ResumeQueueInput) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* checkRevision(input.threadId, input.expectedRevision);
        for (const hold of yield* listHolds(input.threadId)) {
          if (!QueueResumableHoldReason.literals.some((reason) => reason === hold.reasonCode))
            continue;
          yield* releaseHold({
            threadId: input.threadId,
            kind: hold.kind,
            onlyIfReason: hold.reasonCode,
            actor: input.actor,
          });
        }
        yield* acknowledgeFailures(input.threadId);
        return yield* listHolds(input.threadId);
      }),
    );

  const listHeldThreads = sql<{ threadId: string }>`
    SELECT DISTINCT thread_id AS "threadId" FROM next_turn_queue_holds ORDER BY thread_id
  `.pipe(Effect.map((rows) => rows.map((row) => ThreadId.makeUnsafe(row.threadId))));

  const pruneHoldEvents = sql`
    DELETE FROM next_turn_queue_hold_events WHERE id IN (
      SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY id DESC) AS position
        FROM next_turn_queue_hold_events
      ) WHERE position > 50
    )
  `;

  return {
    placeHold,
    releaseHold,
    resume,
    acknowledgeFailures,
    listHolds,
    listHoldEvents,
    listHeldThreads,
    pruneHoldEvents,
  };
}
