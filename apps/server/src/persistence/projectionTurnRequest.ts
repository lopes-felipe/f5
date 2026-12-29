import type * as SqlClient from "effect/unstable/sql/SqlClient";

// The turn must be aliased as t. Accepted steers never start an exchange.
export const projectionTurnRequest = (
  sql: SqlClient.SqlClient,
) => sql`COALESCE(t.pending_message_id, (
      SELECT d.message_id FROM provider_turn_deliveries d
      WHERE d.thread_id = t.thread_id AND d.provider_turn_id = t.turn_id
        AND d.state = 'accepted'
        AND json_extract(d.event_json, '$.type') IS NOT 'thread.turn-steer-requested'
      ORDER BY d.created_at, d.rowid LIMIT 1
    ))`;
