import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * One row per MCP app call to a tool that is not read-only, keyed by the client's operation id,
 * so a retried request returns the first outcome instead of calling the tool again. A retry
 * must match the thread, app, tool and arguments hash. A large result is not kept: its row
 * says only that the call ran.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS mcp_app_tool_call_receipts (
    operation_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
    attachment_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    arguments_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('running','done','failed')),
    result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS mcp_app_tool_call_receipts_created ON mcp_app_tool_call_receipts(created_at)`;
});
