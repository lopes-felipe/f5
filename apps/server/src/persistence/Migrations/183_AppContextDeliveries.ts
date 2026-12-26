import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * What app state each thread's provider session last received, so a turn only carries state
 * that changed since, or that a new session, a handoff or a reset has not seen. The label names
 * the app or page, so a later turn can say its state was removed after the source is gone.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS app_context_deliveries (
    thread_id TEXT NOT NULL REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
    source_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    label_json TEXT NOT NULL,
    delivered_at TEXT NOT NULL,
    PRIMARY KEY(thread_id, source_id)
  )`;
});
