import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE projection_turns ADD COLUMN checkpoint_overlapped_at TEXT`;
  const queue = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'next_turn_queue_state'`;
  if (queue.length === 0) return;
  yield* sql`
    DELETE FROM next_turn_queue_state AS state
    WHERE NOT EXISTS (
      SELECT 1 FROM projection_threads AS thread
      WHERE thread.thread_id = state.thread_id
        AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM next_turn_queue AS item
      WHERE item.thread_id = state.thread_id AND item.deleted_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM next_turn_queue_quarantine AS item WHERE item.thread_id = state.thread_id
    )
  `;
  yield* sql`
    UPDATE next_turn_queue_state AS state
    SET paused = 0, pause_reason_code = NULL, pause_detail = NULL, revision = revision + 1
    WHERE paused = 1 AND pause_reason_code IN ('post_processing_stalled', 'turn_never_started')
    AND NOT EXISTS (
      SELECT 1 FROM projection_turns AS turn WHERE turn.thread_id = state.thread_id
        AND turn.turn_id IS NULL AND turn.state = 'pending'
    )
  `;
});
