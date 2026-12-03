import type { ThreadId, TurnId } from "@t3tools/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

function reserveOne(sql: SqlClient, threadId: ThreadId, turnId: TurnId) {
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

/** Both the diff placeholder and Git capture must claim the same number before publishing. */
export function reserveCheckpointTurnCount(sql: SqlClient, threadId: ThreadId, turnId: TurnId) {
  return sql.withTransaction(
    Effect.gen(function* () {
      // A provider can publish the next turn's diff while earlier captures still
      // wait for the worker. Reserve those terminals in conversation order first.
      const earlier = yield* sql<{ turnId: TurnId }>`
      SELECT prior.turn_id AS "turnId"
      FROM projection_turns AS target
      JOIN projection_turns AS prior ON prior.thread_id = target.thread_id
      LEFT JOIN checkpoint_capture_attempts AS attempt
        ON attempt.thread_id = prior.thread_id AND attempt.turn_id = prior.turn_id
      WHERE target.thread_id = ${threadId} AND target.turn_id = ${turnId}
        AND (prior.requested_at, prior.row_id) < (target.requested_at, target.row_id)
        AND prior.turn_id IS NOT NULL AND prior.state IN ('completed', 'error', 'interrupted')
        AND prior.processing_quiesced_at IS NULL AND prior.checkpoint_turn_count IS NULL
        AND attempt.checkpoint_turn_count IS NULL AND attempt.finished_at IS NULL
      ORDER BY prior.requested_at, prior.row_id
    `;
      for (const prior of earlier) yield* reserveOne(sql, threadId, prior.turnId);
      return yield* reserveOne(sql, threadId, turnId);
    }),
  );
}
