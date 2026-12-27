import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE thread_orchestrator_runs (
 id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, checkout TEXT NOT NULL, active INTEGER NOT NULL,
 operation_id TEXT UNIQUE NOT NULL, request_hash TEXT NOT NULL, revision INTEGER NOT NULL,
 generation INTEGER NOT NULL, status TEXT NOT NULL, state_json TEXT NOT NULL)`;
  yield* sql`CREATE UNIQUE INDEX coordinator_parent ON thread_orchestrator_runs(thread_id) WHERE active=1`;
  yield* sql`CREATE UNIQUE INDEX coordinator_checkout ON thread_orchestrator_runs(checkout) WHERE active=1`;
  yield* sql`CREATE TABLE thread_orchestrator_decisions(
 run_id TEXT NOT NULL REFERENCES thread_orchestrator_runs(id) ON DELETE CASCADE,
 generation INTEGER NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, decision_json TEXT NOT NULL,
 PRIMARY KEY(run_id,generation), UNIQUE(run_id,request_id))`;
  yield* sql`CREATE TABLE thread_orchestrator_tasks(
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES thread_orchestrator_runs(id) ON DELETE CASCADE,
 thread_id TEXT, workflow_id TEXT, status TEXT NOT NULL, request_hash TEXT NOT NULL, task_json TEXT NOT NULL)`;
  yield* sql`CREATE INDEX coordinator_target ON thread_orchestrator_tasks(thread_id)`;
  yield* sql`CREATE UNIQUE INDEX coordinator_workflow ON thread_orchestrator_tasks(workflow_id) WHERE workflow_id IS NOT NULL`;
  yield* sql`CREATE UNIQUE INDEX coordinator_busy ON thread_orchestrator_tasks(thread_id)
 WHERE status IN ('reserved','dispatching','running','blocked','unknown')`;
  yield* sql`CREATE TABLE thread_orchestrator_submissions(
 command_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES thread_orchestrator_runs(id) ON DELETE CASCADE,
 generation INTEGER NOT NULL, thread_id TEXT NOT NULL, task_id TEXT, message_id TEXT UNIQUE NOT NULL,
 turn_id TEXT, predecessor TEXT, command_json TEXT NOT NULL, fenced INTEGER NOT NULL DEFAULT 0)`;
  yield* sql`CREATE INDEX coordinator_submission_thread ON thread_orchestrator_submissions(thread_id,turn_id)`;
  yield* sql`CREATE TABLE thread_orchestrator_events(
 run_id TEXT NOT NULL REFERENCES thread_orchestrator_runs(id) ON DELETE CASCADE,
 generation INTEGER NOT NULL, wake_id TEXT UNIQUE NOT NULL, delivered INTEGER DEFAULT 0,
 PRIMARY KEY(run_id,generation))`;
  yield* sql`CREATE TRIGGER coordinator_immutable BEFORE UPDATE OF command_json ON next_turn_queue
 WHEN EXISTS (SELECT 1 FROM thread_orchestrator_submissions WHERE command_id=OLD.command_id)
 AND NEW.command_json<>OLD.command_json BEGIN SELECT RAISE(ABORT,'Orchestrator submissions cannot be edited'); END`;
  yield* sql`CREATE TRIGGER coordinator_purge AFTER DELETE ON projection_threads BEGIN
 DELETE FROM thread_orchestrator_runs WHERE thread_id=OLD.thread_id AND active=0;
 UPDATE thread_orchestrator_tasks SET task_json=json_set(task_json,'$.evidence.unavailable',json('true'))
 WHERE thread_id=OLD.thread_id AND json_type(task_json,'$.evidence')='object';
 END`;
});
