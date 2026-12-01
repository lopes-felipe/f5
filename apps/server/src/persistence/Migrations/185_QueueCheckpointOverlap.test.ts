import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as SqliteClient from "../NodeSqliteClient.ts";
import migrate from "./185_QueueCheckpointOverlap.ts";

it.layer(SqliteClient.layerMemory())("185_QueueCheckpointOverlap", (it) => {
  it.effect(
    "removes empty archived queues and releases obsolete stalls without pending starts",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE projection_threads (thread_id TEXT, archived_at TEXT, deleted_at TEXT)`;
        yield* sql`CREATE TABLE projection_turns (thread_id TEXT, turn_id TEXT, state TEXT)`;
        yield* sql`CREATE TABLE next_turn_queue (thread_id TEXT, deleted_at TEXT)`;
        yield* sql`CREATE TABLE next_turn_queue_quarantine (thread_id TEXT)`;
        yield* sql`
        CREATE TABLE next_turn_queue_state (
          thread_id TEXT, paused INTEGER, pause_reason_code TEXT, pause_detail TEXT, revision INTEGER
        )
      `;
        yield* sql`
        INSERT INTO projection_threads VALUES
          ('inactive', 'archived', NULL),
          ('deleted', NULL, 'deleted'),
          ('archived-with-item', 'archived', NULL),
          ('active-with-stall', NULL, NULL),
          ('active-with-stale-start', NULL, NULL),
          ('active-with-pending-start', NULL, NULL)
      `;
        yield* sql`INSERT INTO next_turn_queue VALUES ('archived-with-item', NULL), ('inactive', 'removed')`;
        yield* sql`INSERT INTO projection_turns VALUES ('active-with-pending-start', NULL, 'pending')`;
        yield* sql`
        INSERT INTO next_turn_queue_state VALUES
          ('inactive', 1, 'thread_archived', NULL, 2),
          ('deleted', 1, 'manual_pause', NULL, 3),
          ('archived-with-item', 1, 'thread_archived', NULL, 4),
          ('active-with-stall', 1, 'post_processing_stalled', 'detail', 5),
          ('active-with-stale-start', 1, 'turn_never_started', NULL, 6),
          ('active-with-pending-start', 1, 'turn_never_started', NULL, 7)
      `;
        yield* sql`
        WITH RECURSIVE archived(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM archived WHERE id < 450)
        INSERT INTO projection_threads SELECT 'archived-' || id, 'archived', NULL FROM archived
      `;
        yield* sql`
        INSERT INTO next_turn_queue_state
        SELECT thread_id, 1, 'thread_archived', NULL, 1 FROM projection_threads
        WHERE thread_id GLOB 'archived-[0-9]*'
      `;
        yield* migrate;

        const state = yield* sql`SELECT * FROM next_turn_queue_state ORDER BY thread_id`;
        assert.deepEqual(
          state.map((row) => [
            row.thread_id,
            row.paused,
            row.pause_reason_code,
            row.pause_detail,
            row.revision,
          ]),
          [
            ["active-with-pending-start", 1, "turn_never_started", null, 7],
            ["active-with-stale-start", 0, null, null, 7],
            ["active-with-stall", 0, null, null, 6],
            ["archived-with-item", 1, "thread_archived", null, 4],
          ],
        );
        const [row] = yield* sql`SELECT checkpoint_overlapped_at FROM projection_turns`;
        assert.equal(row?.checkpoint_overlapped_at, null);
      }),
  );
});
