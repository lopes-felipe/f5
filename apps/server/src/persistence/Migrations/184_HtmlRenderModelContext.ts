import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** The latest state each interactive HTML page told the agent, one row per page. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS html_render_model_context (
    attachment_id TEXT PRIMARY KEY REFERENCES attachments(attachment_id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    context_json TEXT NOT NULL CHECK(json_valid(context_json) AND length(CAST(context_json AS BLOB))<=65536),
    message_bytes INTEGER NOT NULL CHECK(message_bytes BETWEEN 1 AND 262144),
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS html_render_model_context_thread ON html_render_model_context(thread_id,updated_at)`;
});
