import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The Agents projection has one mutable, dismissible row per native ID.
  // Keep its workflow evidence separately so reusing an id never erases a launch.
  yield* sql`CREATE INDEX IF NOT EXISTS idx_planning_implementation_thread
    ON projection_planning_workflows(json_extract(summary_json, '$.implementation.threadId'))
    WHERE deleted_at IS NULL`;
  yield* sql`CREATE TABLE IF NOT EXISTS workflow_background_turns (
    thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, source_turn_id TEXT,
    generation INTEGER, instance TEXT, available_results TEXT,
    ended INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread_id, turn_id)
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS workflow_background_launches (
    thread_id TEXT NOT NULL, activation_id TEXT NOT NULL, item_id TEXT NOT NULL,
    origin TEXT, instance TEXT, generation INTEGER, tool_id TEXT, phase TEXT,
    handling TEXT NOT NULL, outcome TEXT NOT NULL, needs_result INTEGER NOT NULL,
    consumer TEXT, started INTEGER NOT NULL, PRIMARY KEY(thread_id, activation_id)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_workflow_launch_origin
    ON workflow_background_launches(thread_id, origin)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_workflow_launch_item
    ON workflow_background_launches(thread_id, item_id, instance, generation)`;
  yield* sql`INSERT OR IGNORE INTO workflow_background_launches
    (thread_id, activation_id, item_id, origin, instance, generation, tool_id, phase,
      handling, outcome, needs_result, consumer, started)
    SELECT thread_id, 'legacy:' || rowid, provider_work_item_id, turn_id, provider_instance_id,
      NULL, NULL, phase,
      CASE WHEN active AND provider_name = 'claudeAgent' THEN 'native' ELSE 'workflow' END,
      CASE WHEN active THEN 'active' ELSE status END,
      CASE WHEN active OR status <> 'completed' OR EXISTS (
        SELECT 1 FROM projection_turns t WHERE t.thread_id = b.thread_id
          AND t.turn_id = b.turn_id AND t.completed_at < b.completed_at
      ) THEN 1 ELSE 0 END, NULL, 1 FROM projection_thread_background_work b
    WHERE thread_id IN (
      SELECT json_extract(summary_json, '$.implementation.threadId') FROM projection_planning_workflows
      WHERE deleted_at IS NULL AND json_extract(summary_json, '$.implementation.status') <> 'completed')
      AND classification <> 'inert'`;
  // Restart recovery also updates Agents rows directly, outside runtime ingestion.
  yield* sql`CREATE TRIGGER IF NOT EXISTS workflow_background_interruption
    AFTER UPDATE OF status ON projection_thread_background_work
    WHEN OLD.active = 1 AND NEW.status = 'interrupted'
    BEGIN
      UPDATE workflow_background_launches SET outcome = 'interrupted', needs_result = 1
      WHERE thread_id = NEW.thread_id AND item_id = NEW.provider_work_item_id AND outcome = 'active';
    END`;
});
