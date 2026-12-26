import { ThreadId, type NextTurnQueueHoldPlacement } from "@t3tools/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

export const isCurrentQueueHoldPlacement = (
  sql: SqlClient,
  placement: NextTurnQueueHoldPlacement,
) =>
  sql`
    SELECT 1 FROM next_turn_queue_hold_events AS event
    JOIN next_turn_queue_holds AS hold ON hold.thread_id = event.thread_id AND hold.kind = event.kind
    WHERE event.id = ${placement.id} AND event.thread_id = ${placement.threadId}
      AND event.at = ${placement.at} AND event.notify = 1
      AND NOT EXISTS (
        SELECT 1 FROM next_turn_queue_hold_events AS newer
        WHERE newer.thread_id = event.thread_id AND newer.kind = event.kind
          AND newer.id > event.id AND newer.action = 'released'
      )
      AND EXISTS (
        SELECT 1 FROM next_turn_queue WHERE thread_id = event.thread_id AND deleted_at IS NULL
      )
  `.pipe(Effect.map((rows) => rows.length > 0));

/** Reads only committed placements. Starting from the current journal head avoids replay on boot. */
export const makeHoldPlacementReader = (sql: SqlClient) =>
  Effect.gen(function* () {
    const [head] = yield* sql<{
      seq: number;
    }>`SELECT seq FROM sqlite_sequence WHERE name = 'next_turn_queue_hold_events'`;
    let cursor = head?.seq ?? 0;
    return Effect.gen(function* () {
      const rows = yield* sql<Omit<NextTurnQueueHoldPlacement, "threadId"> & { threadId: string }>`
      SELECT id, at, thread_id AS "threadId", reason_code AS "reasonCode", detail
      FROM next_turn_queue_hold_events WHERE id > ${cursor} AND notify = 1 ORDER BY id
    `;
      cursor = rows.at(-1)?.id ?? cursor;
      return rows.map(
        (row): NextTurnQueueHoldPlacement => ({
          ...row,
          threadId: ThreadId.makeUnsafe(row.threadId),
        }),
      );
    });
  });
