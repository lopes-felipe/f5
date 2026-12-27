import { Data, Effect, Schema } from "effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  CoordinatorRun,
  CoordinatorTask,
  CoordinatorDecision,
  type ThreadId,
  type ThreadTurnStartCommand,
} from "@t3tools/contracts";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";
import { terminal, validate } from "./decisions.ts";

export class CoordinatorError extends Data.TaggedError("CoordinatorError")<{ message: string }> {}
export const invalid = (e: unknown) =>
  new CoordinatorError({
    message: e instanceof Error ? e.message : "Invalid coordinator request.",
  });

const state = Schema.Struct({ version: Schema.Literal(1), run: CoordinatorRun });
const encode = (run: CoordinatorRun) => JSON.stringify({ version: 1, run: { ...run, tasks: [] } });
export const automationId = (r: CoordinatorRun, t?: CoordinatorTask) =>
  `orchestrator:${r.runId}:${r.generation}:${t?.id ?? "parent"}`;
export function makeStore(sql: SqlClient.SqlClient) {
  const load = (id: string) =>
    Effect.gen(function* () {
      const row = (yield* sql<{
        state_json: string;
      }>`SELECT state_json FROM thread_orchestrator_runs WHERE id=${id}`)[0];
      if (!row) return yield* Effect.fail(new Error("Unknown orchestration."));
      const { run } = Schema.decodeUnknownSync(state)(JSON.parse(row.state_json));
      const tasks = yield* sql<{
        task_json: string;
      }>`SELECT task_json FROM thread_orchestrator_tasks WHERE run_id=${id} ORDER BY rowid`;
      return {
        ...run,
        tasks: tasks.map((t) => Schema.decodeUnknownSync(CoordinatorTask)(JSON.parse(t.task_json))),
      };
    });
  const find = (thread: ThreadId, workflowId?: string) =>
    Effect.gen(function* () {
      const row = (yield* sql<{
        id: string;
      }>`SELECT r.id FROM thread_orchestrator_runs r WHERE r.thread_id=${thread}
 OR EXISTS (SELECT 1 FROM thread_orchestrator_tasks t WHERE t.run_id=r.id AND (t.thread_id=${thread} OR t.workflow_id=${workflowId ?? null})) ORDER BY active DESC,r.rowid DESC LIMIT 1`)[0];
      return row ? yield* load(row.id) : null;
    });
  const receipt = (operation: string, hash: string) =>
    Effect.gen(function* () {
      const row = (yield* sql<{
        id: string;
        request_hash: string;
      }>`SELECT id,request_hash FROM thread_orchestrator_runs WHERE operation_id=${operation}`)[0];
      if (row && row.request_hash !== hash)
        return yield* Effect.fail(new Error("Operation ID already used."));
      return row ? yield* load(row.id) : null;
    });
  const create = (r: CoordinatorRun, operation: string, hash: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* receipt(operation, hash);
        if (existing) return existing;
        const current = yield* find(r.threadId);
        if (current && !terminal(current))
          return yield* Effect.fail(new Error("Already coordinated."));
        const rows = yield* sql`INSERT OR IGNORE INTO thread_orchestrator_runs VALUES
 (${r.runId},${r.threadId},${r.checkout},1,${operation},${hash},${r.revision},${r.generation},${r.status},${encode(r)}) RETURNING id`;
        if (!rows.length)
          return yield* Effect.fail(new Error("Another coordinator owns this checkout."));
        return r;
      }),
    );
  const save = (input: CoordinatorRun) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const r = { ...input, revision: input.revision + 1 };
        const rows =
          yield* sql`UPDATE thread_orchestrator_runs SET revision=${r.revision},generation=${r.generation},status=${r.status},active=${terminal(r) ? 0 : 1},state_json=${encode(r)}
 WHERE id=${r.runId} AND revision=${input.revision} AND active=1 RETURNING id`;
        if (!rows.length)
          return yield* Effect.fail(new Error("Run changed. Refresh and try again."));
        for (const t of r.tasks) {
          // Transfer the unique workflow index to the retry while retaining the original task's history.
          if (t.retryOf && t.workflowId)
            yield* sql`UPDATE thread_orchestrator_tasks SET workflow_id=NULL
            WHERE run_id=${r.runId} AND id=${t.retryOf} AND status='failed' AND workflow_id=${t.workflowId}`;
          yield* sql`INSERT INTO thread_orchestrator_tasks VALUES(${t.id},${r.runId},${t.threadId ?? null},${t.workflowId ?? null},${t.status},${canonicalJsonHash(t.request)},${JSON.stringify(t)})
 ON CONFLICT(id) DO UPDATE SET status=excluded.status,thread_id=excluded.thread_id,task_json=excluded.task_json
 WHERE run_id=excluded.run_id AND task_json<>excluded.task_json`;
          if (t.status === "cancelled")
            yield* sql`UPDATE thread_orchestrator_submissions SET fenced=1 WHERE task_id=${t.id}`;
        }
        if (terminal(r) || r.status === "paused")
          yield* sql`UPDATE thread_orchestrator_submissions SET fenced=1 WHERE run_id=${r.runId} AND (task_id IS NULL OR ${terminal(r) && r.status !== "stopped" ? 1 : 0}=1)`;
        return r;
      }),
    );
  const staged = (r: CoordinatorRun, commandId: string, turnId: string) =>
    Effect.gen(function* () {
      const row = (yield* sql<{
        decision_json: string;
      }>`SELECT decision_json FROM thread_orchestrator_decisions WHERE run_id=${r.runId} AND generation=${r.generation}
 AND json_extract(decision_json,'$.submission')=${commandId}
 AND json_extract(decision_json,'$.turnId')=${turnId}`)[0];
      return row
        ? Schema.decodeUnknownSync(CoordinatorDecision)(JSON.parse(row.decision_json))
        : null;
    });
  const stage = (r: CoordinatorRun, d: CoordinatorDecision, commandId: string, turnId: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const live = yield* load(r.runId);
        if (live.status !== "deciding" || live.generation !== d.generation)
          return yield* Effect.fail(new Error("Decision generation expired."));
        const hash = canonicalJsonHash(d);
        const current =
          yield* sql`SELECT 1 FROM thread_orchestrator_submissions s JOIN provider_turn_deliveries d ON d.command_id=s.command_id
            WHERE s.command_id=${commandId} AND s.run_id=${r.runId} AND s.generation=${r.generation} AND s.fenced=0 AND s.task_id IS NULL
            AND d.state='accepted' AND d.provider_turn_id=${turnId}
            AND NOT EXISTS (SELECT 1 FROM thread_orchestrator_submissions next WHERE next.predecessor=s.command_id)`;
        if (!current.length) return yield* Effect.fail(new Error("Decision turn expired."));
        const prior = yield* staged(live, commandId, turnId);
        if (prior && canonicalJsonHash(prior) !== hash)
          return yield* Effect.fail(new Error("Conflicting decision."));
        if (!prior) {
          yield* Effect.try({ try: () => validate(live, d.action), catch: invalid });
          yield* sql`DELETE FROM thread_orchestrator_decisions WHERE run_id=${r.runId} AND generation=${d.generation}`;
          yield* sql`INSERT INTO thread_orchestrator_decisions VALUES(${r.runId},${d.generation},${d.requestId},${hash},${JSON.stringify({ ...d, submission: commandId, turnId })})`;
        }
        return {
          requestId: d.requestId,
          generation: d.generation,
          staged: true,
          instruction: "End this turn now. F5 dispatches after successful completion.",
        };
      }),
    );
  const record = (
    r: CoordinatorRun,
    c: ThreadTurnStartCommand,
    t?: CoordinatorTask,
    expectedWorktree?: string | null,
    predecessor?: string,
  ) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO thread_orchestrator_submissions(command_id,run_id,generation,thread_id,task_id,message_id,command_json,predecessor)
 VALUES(${c.commandId},${r.runId},${r.generation},${c.threadId},${t?.id ?? null},${c.message.messageId},${JSON.stringify({ ...c, expectedWorktree })},${predecessor ?? null})`;
      if (!t && !predecessor)
        yield* sql`INSERT INTO thread_orchestrator_events(run_id,generation,wake_id) VALUES(${r.runId},${r.generation},${c.commandId})`;
    });
  return {
    load,
    find,
    receipt,
    create,
    save,
    stage,
    staged,
    record,
    active: sql<{ id: string }>`SELECT id FROM thread_orchestrator_runs WHERE active=1`,
  };
}
