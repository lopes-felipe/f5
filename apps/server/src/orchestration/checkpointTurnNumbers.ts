import type { ThreadId, TurnId } from "@t3tools/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

/** Both the diff placeholder and Git capture must claim the same number before publishing. */
export function reserveCheckpointTurnCount(sql: SqlClient, threadId: ThreadId, turnId: TurnId) {
  return sql<{ count: number }>`
    INSERT INTO checkpoint_capture_attempts(thread_id, turn_id, checkpoint_turn_count)
    VALUES (${threadId}, ${turnId}, COALESCE(
      (SELECT checkpoint_turn_count FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id = ${turnId}),
      MAX(
        COALESCE((SELECT MAX(checkpoint_turn_count) FROM projection_turns WHERE thread_id = ${threadId}), 0),
        COALESCE((SELECT MAX(checkpoint_turn_count) FROM checkpoint_capture_attempts WHERE thread_id = ${threadId}), 0)
      ) + 1
    ))
    ON CONFLICT(thread_id, turn_id) DO UPDATE SET checkpoint_turn_count =
      COALESCE(checkpoint_capture_attempts.checkpoint_turn_count, excluded.checkpoint_turn_count)
    RETURNING checkpoint_turn_count AS count
  `.pipe(Effect.map(([row]) => row!.count));
}
