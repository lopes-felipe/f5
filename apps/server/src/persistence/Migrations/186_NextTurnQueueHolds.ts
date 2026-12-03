import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { holdKindForReason } from "../../nextTurnQueue/holdReasons.ts";
import { ensureNextTurnQueueSchema } from "./NextTurnQueueSchema.ts";
import migrateHumanSend from "./141_QueueHumanSend.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const existing = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'next_turn_queue_state'`;
  if (existing.length === 0) {
    yield* ensureNextTurnQueueSchema;
    yield* migrateHumanSend;
  }
  yield* sql`
    CREATE TABLE next_turn_queue_holds (
      thread_id TEXT NOT NULL REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      detail TEXT,
      actor TEXT NOT NULL,
      turn_id TEXT,
      token TEXT,
      placed_at TEXT NOT NULL,
      PRIMARY KEY(thread_id, kind)
    )
  `;
  yield* sql`
    CREATE TABLE next_turn_queue_hold_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('placed', 'updated', 'released')),
      reason_code TEXT NOT NULL,
      detail TEXT,
      actor TEXT NOT NULL,
      notify INTEGER NOT NULL DEFAULT 0,
      at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX idx_next_turn_queue_hold_events_thread ON next_turn_queue_hold_events(thread_id, id DESC)`;
  yield* sql`CREATE INDEX idx_next_turn_queue_hold_events_notify ON next_turn_queue_hold_events(id) WHERE notify = 1`;

  // An in-flight rewind masked the prior pause. Restore that independent
  // hold while the durable rewind request continues to provide the wait.
  yield* sql`
    CREATE TEMP TABLE legacy_queue_holds AS
    WITH latest_rewind AS (
      SELECT thread_id, operation_id, queue_state_json,
        ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY created_at DESC, operation_id DESC) AS position
      FROM rewind_requests
    ), legacy AS (
      SELECT state.thread_id, state.updated_at, state.worktree_block_token,
        CASE WHEN state.pause_reason_code IN ('rewind_in_progress', 'reconciliation_required')
            AND json_valid(rewind.queue_state_json)
          THEN CASE WHEN json_extract(rewind.queue_state_json, '$.paused') = 1
            THEN COALESCE(json_extract(rewind.queue_state_json, '$.pause_reason_code'), 'manual_pause')
            ELSE NULL END
          WHEN state.pause_reason_code IN ('rewind_in_progress') THEN NULL
          WHEN state.pause_reason_code = 'post_processing_stalled' THEN 'turn_never_started'
          ELSE COALESCE(state.pause_reason_code, 'manual_pause') END AS reason_code,
        CASE WHEN state.pause_reason_code IN ('rewind_in_progress', 'reconciliation_required')
            AND json_valid(rewind.queue_state_json)
          THEN json_extract(rewind.queue_state_json, '$.pause_detail') ELSE state.pause_detail END AS detail,
        state.pause_reason_code AS current_reason,
        state.pause_detail AS current_detail,
        rewind.operation_id
      FROM next_turn_queue_state state
      LEFT JOIN latest_rewind rewind ON rewind.thread_id = state.thread_id AND rewind.position = 1
      WHERE state.paused = 1
    )
    SELECT thread_id, updated_at, worktree_block_token,
      CASE WHEN reason_code = 'post_processing_stalled' THEN 'turn_never_started' ELSE reason_code END AS reason_code,
      detail
    FROM legacy WHERE reason_code <> 'reconciliation_required'
    UNION ALL
    SELECT thread_id, updated_at, operation_id, current_reason, current_detail FROM legacy
    WHERE current_reason = 'reconciliation_required' AND operation_id IS NOT NULL
    UNION ALL
    SELECT thread_id, updated_at, NULL, 'manual_pause', current_detail FROM legacy
    WHERE current_reason = 'reconciliation_required' AND operation_id IS NULL
  `;
  for (const [reason, kind] of Object.entries(holdKindForReason)) {
    yield* sql`
      INSERT INTO next_turn_queue_holds(thread_id, kind, reason_code, detail, actor, turn_id, token, placed_at)
      SELECT legacy.thread_id, ${kind}, ${reason}, legacy.detail, 'migration',
        CASE WHEN ${reason} = 'turn_failed' THEN (
          SELECT turn_id FROM projection_turns AS turn WHERE turn.thread_id = legacy.thread_id
            AND turn.turn_id IS NOT NULL AND turn.state = 'error'
          ORDER BY COALESCE(turn.completed_at, turn.started_at, turn.requested_at) DESC, turn.turn_id DESC LIMIT 1
        ) END,
        CASE WHEN ${kind} = 'workspace' OR ${reason} = 'reconciliation_required'
          THEN legacy.worktree_block_token END,
        legacy.updated_at
      FROM legacy_queue_holds legacy
      JOIN projection_threads thread ON thread.thread_id = legacy.thread_id
      WHERE legacy.reason_code = ${reason}
        AND (${kind} <> 'archive' OR thread.archived_at IS NOT NULL)
    `;
  }
  yield* sql`DROP TABLE legacy_queue_holds`;
  yield* sql`
    INSERT INTO next_turn_queue_hold_events(thread_id, kind, action, reason_code, detail, actor, at)
    SELECT thread_id, kind, 'placed', reason_code, detail, actor, placed_at FROM next_turn_queue_holds
  `;

  yield* sql`
    CREATE TEMP TABLE legacy_queue_state AS
    SELECT state.thread_id,
      CASE WHEN state.resumed_at IS NOT NULL THEN (
        SELECT CASE WHEN turn.state = 'error' AND turn.completed_at <= state.resumed_at THEN turn.turn_id END
        FROM projection_turns AS turn WHERE turn.thread_id = state.thread_id
          AND turn.turn_id IS NOT NULL AND turn.state IN ('interrupted', 'completed', 'error')
        ORDER BY COALESCE(turn.completed_at, turn.started_at, turn.requested_at) DESC, turn.turn_id DESC LIMIT 1
      ) END,
      state.interrupt_suppression_command_id, state.worktree_block_token, state.last_human_send_sequence,
      state.revision, state.updated_at
    FROM next_turn_queue_state state
    JOIN projection_threads thread ON thread.thread_id = state.thread_id
  `;
  yield* sql`DROP TABLE next_turn_queue_state`;
  yield* sql`
    CREATE TABLE next_turn_queue_state (
      thread_id TEXT PRIMARY KEY REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
      acknowledged_failed_turn_id TEXT,
      interrupt_suppression_command_id TEXT,
      worktree_block_token TEXT,
      last_human_send_sequence INTEGER,
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`INSERT INTO next_turn_queue_state SELECT * FROM legacy_queue_state`;
  yield* sql`DROP TABLE legacy_queue_state`;
});
