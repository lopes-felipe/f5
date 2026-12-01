import { ThreadId, type NextTurnQueueHoldPlacement } from "@t3tools/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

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
