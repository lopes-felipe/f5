import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqliteClient from "../NodeSqliteClient.ts";
import migrate from "./186_NextTurnQueueHolds.ts";

it.layer(SqliteClient.layerMemory())("186_NextTurnQueueHolds", (it) => {
  it.effect(
    "restores independent rewind holds, filters orphan state and acknowledges a resumed failure",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* sql`CREATE TABLE projection_threads (thread_id TEXT PRIMARY KEY, archived_at TEXT)`;
        yield* sql`CREATE TABLE projection_turns (
        thread_id TEXT, turn_id TEXT, state TEXT, completed_at TEXT, started_at TEXT, requested_at TEXT
      )`;
        yield* sql`CREATE TABLE rewind_requests (
        thread_id TEXT, operation_id TEXT, queue_state_json TEXT, created_at TEXT
      )`;
        yield* sql`CREATE TABLE next_turn_queue_state (
        thread_id TEXT PRIMARY KEY, paused INTEGER, pause_reason_code TEXT, pause_detail TEXT,
        resumed_at TEXT, interrupt_suppression_command_id TEXT, worktree_block_token TEXT,
        last_human_send_sequence INTEGER, revision INTEGER, updated_at TEXT
      )`;
        yield* sql`INSERT INTO projection_threads VALUES
        ('compacted', NULL), ('duplicate', NULL), ('failed', NULL), ('manual-recovery', NULL), ('stalled', NULL)`;
        yield* sql`INSERT INTO projection_turns VALUES ('failed', 'turn-failed', 'error', '2026-01-01', NULL, '2026-01-01')`;
        yield* sql`INSERT INTO rewind_requests VALUES
        ('compacted', 'operation-compacted', '{"paused":1,"pause_reason_code":"thread_compacted","pause_detail":"compacted"}', '2026-01-01'),
        ('duplicate', 'operation-duplicate', '{"paused":1,"pause_reason_code":"reconciliation_required"}', '2026-01-01')`;
        yield* sql`INSERT INTO next_turn_queue_state VALUES
        ('compacted', 1, 'reconciliation_required', 'rewind needed', NULL, NULL, NULL, NULL, 7, '2026-01-02'),
        ('duplicate', 1, 'reconciliation_required', NULL, NULL, NULL, 'unrelated', NULL, 2, '2026-01-02'),
        ('stalled', 1, 'post_processing_stalled', NULL, NULL, NULL, NULL, NULL, 3, '2026-01-02'),
        ('failed', 0, NULL, NULL, '2026-01-02', NULL, NULL, NULL, 4, '2026-01-02'),
        ('manual-recovery', 1, 'reconciliation_required', 'Needs inspection', NULL, NULL, NULL, NULL, 5, '2026-01-02'),
        ('orphan', 1, 'manual_pause', NULL, NULL, NULL, NULL, NULL, 1, '2026-01-02')`;
        yield* migrate;

        const holds = yield* sql`SELECT thread_id, kind, reason_code, token
        FROM next_turn_queue_holds ORDER BY thread_id, kind`;
        assert.deepEqual(
          holds.map((row) => [row.thread_id, row.kind, row.reason_code, row.token]),
          [
            ["compacted", "lifecycle", "thread_compacted", null],
            ["compacted", "rewind", "reconciliation_required", "operation-compacted"],
            ["duplicate", "rewind", "reconciliation_required", "operation-duplicate"],
            ["manual-recovery", "user", "manual_pause", null],
            ["stalled", "turn", "turn_never_started", null],
          ],
        );
        const state = yield* sql`SELECT thread_id, acknowledged_failed_turn_id, revision
        FROM next_turn_queue_state ORDER BY thread_id`;
        assert.deepEqual(
          state.map((row) => [row.thread_id, row.acknowledged_failed_turn_id, row.revision]),
          [
            ["compacted", null, 7],
            ["duplicate", null, 2],
            ["failed", "turn-failed", 4],
            ["manual-recovery", null, 5],
            ["stalled", null, 3],
          ],
        );
      }),
  );
});
