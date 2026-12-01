import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE checkpoint_capture_attempts (
      thread_id TEXT NOT NULL REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      attempted_at TEXT NOT NULL,
      PRIMARY KEY(thread_id, turn_id)
    )
  `;
});
