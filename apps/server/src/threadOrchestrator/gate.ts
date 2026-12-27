import { Effect } from "effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type {
  ServerSettings,
  ThreadTurnStartCommand,
  OrchestrationReadModel,
  ThreadId,
} from "@t3tools/contracts";
import {
  threadIdsForPlanningWorkflow,
  threadIdsForInvestigationWorkflow,
  threadIdsForCodeReviewWorkflow,
} from "@t3tools/shared/workflowThreads";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";

export const coordinated = (id: string) => id.startsWith("orchestrator:");
export const linked = (sql: SqlClient.SqlClient, id: string) =>
  coordinated(id)
    ? Effect.succeed(true)
    : sql`SELECT 1 FROM thread_orchestrator_submissions WHERE command_id=${id}`.pipe(
        Effect.map((rows) => rows.length > 0),
      );
export const coordinatorProfile = (sql: SqlClient.SqlClient, id: string) =>
  sql<{
    readonly: number;
  }>`SELECT json_extract(command_json,'$.workflowExecutionProfile')='unattended-readonly' AS readonly
    FROM thread_orchestrator_submissions WHERE command_id=${id}`.pipe(
    Effect.map((rows) =>
      rows[0]?.readonly === 1 ? { workflowExecutionProfile: "unattended-readonly" as const } : {},
    ),
  );
export const linkRecovery = (sql: SqlClient.SqlClient, source: string, c: ThreadTurnStartCommand) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql<{
        run_id: string;
        task_id: string | null;
        generation: number;
        fenced: number;
      }>`
 INSERT OR IGNORE INTO thread_orchestrator_submissions(command_id,run_id,generation,thread_id,task_id,message_id,predecessor,command_json,fenced)
 SELECT ${c.commandId},s.run_id,s.generation,s.thread_id,s.task_id,${c.message.messageId},s.command_id,s.command_json,s.fenced
 FROM thread_orchestrator_submissions s JOIN provider_turn_deliveries d ON d.command_id=s.command_id
 WHERE s.thread_id=${c.threadId} AND d.provider_turn_id=${source} AND d.state='accepted'
 RETURNING run_id,task_id,generation,fenced`;
      for (const row of rows) {
        if (row.task_id || row.fenced) continue;
        yield* sql`DELETE FROM thread_orchestrator_decisions WHERE run_id=${row.run_id} AND generation=${row.generation}`;
        const admitted = yield* sql`UPDATE thread_orchestrator_runs SET revision=revision+1,
          state_json=json_set(state_json,'$.run.turns',json_extract(state_json,'$.run.turns')+1,'$.run.revision',revision+1)
          WHERE id=${row.run_id} AND generation=${row.generation} AND active=1 AND status='deciding'
            AND json_extract(state_json,'$.run.turns') < json_extract(state_json,'$.run.limits.turns') RETURNING id`;
        if (!admitted.length) {
          yield* sql`UPDATE thread_orchestrator_submissions SET fenced=1 WHERE run_id=${row.run_id} AND generation=${row.generation} AND task_id IS NULL`;
          yield* sql`UPDATE thread_orchestrator_runs SET status='paused',revision=revision+1,
            state_json=json_set(state_json,'$.run.status','paused','$.run.reason','Decision turn limit reached.','$.run.revision',revision+1)
            WHERE id=${row.run_id} AND generation=${row.generation} AND active=1 AND status='deciding'`;
        }
      }
    }),
  );

export function coordinatedWorkflow(m: OrchestrationReadModel, id: ThreadId) {
  return (
    m.planningWorkflows?.find(
      (w) => w.id.startsWith("coordinated-") && threadIdsForPlanningWorkflow(w).includes(id),
    ) ??
    m.codeReviewWorkflows?.find(
      (w) => w.id.startsWith("coordinated-") && threadIdsForCodeReviewWorkflow(w).includes(id),
    ) ??
    m.investigationWorkflows?.find(
      (w) => w.id.startsWith("coordinated-") && threadIdsForInvestigationWorkflow(w).includes(id),
    )
  );
}
export const ownsWorkflowStage = (
  sql: SqlClient.SqlClient,
  workflowId: string,
  threadId: ThreadId,
) =>
  sql`SELECT 1 FROM thread_orchestrator_tasks t JOIN thread_orchestrator_runs r ON t.run_id=r.id
      WHERE r.active=1 AND r.status IN ('dispatching','waiting','paused','awaiting_user')
        AND r.generation=json_extract(t.task_json,'$.generation')
        AND t.status IN ('dispatching','running','blocked')
        AND (t.workflow_id=${workflowId} OR t.thread_id=${threadId}) LIMIT 1`.pipe(
    Effect.map((rows) => rows.length > 0),
  );
export const workflowReleased = (sql: SqlClient.SqlClient, workflowId: string) =>
  sql`SELECT 1 FROM thread_orchestrator_tasks t JOIN thread_orchestrator_runs r ON r.id=t.run_id
  WHERE t.workflow_id=${workflowId} AND (r.active=1 OR t.status='cancelled') LIMIT 1`.pipe(
    Effect.map((rows) => !rows.length),
  );
export const managedThread = (sql: SqlClient.SqlClient, id: ThreadId) =>
  sql`SELECT 1 FROM thread_orchestrator_runs r
 WHERE active=1 AND (thread_id=${id} OR EXISTS(SELECT 1 FROM thread_orchestrator_tasks t WHERE t.run_id=r.id AND t.thread_id=${id})) LIMIT 1`.pipe(
    Effect.map((rows) => rows.length > 0),
  );
export const coordinatorGate = (
  sql: SqlClient.SqlClient,
  settings: ServerSettings,
  id: string,
  actual?: {
    instanceId: string;
    model: string;
    modelSelection?: import("@t3tools/contracts").ModelSelection | undefined;
  },
) =>
  Effect.gen(function* () {
    const row = (yield* sql<{
      status: string;
      budget: string;
      command_json: string;
      model: string;
      runtime_mode: string;
      interaction_mode: string;
      worktree_path: string | null;
      expected: string | null;
    }>`SELECT r.status,json_extract(r.state_json,'$.run') AS budget,s.command_json,t.model_selection_json AS model,t.runtime_mode,t.interaction_mode,t.worktree_path,
 json_extract(s.command_json,'$.expectedWorktree') AS expected
 FROM thread_orchestrator_submissions s JOIN thread_orchestrator_runs r ON s.run_id=r.id
 JOIN projection_threads t ON t.thread_id=s.thread_id
 WHERE s.command_id=${id} AND s.fenced=0 AND (r.active=1 OR (r.status='stopped' AND s.task_id IS NOT NULL)) AND r.generation=s.generation
 AND t.archived_at IS NULL AND t.deleted_at IS NULL AND t.project_id=json_extract(r.state_json,'$.run.projectId')
 AND (s.task_id IS NULL OR EXISTS (SELECT 1 FROM thread_orchestrator_tasks a WHERE a.id=s.task_id AND a.run_id=r.id
 AND (a.thread_id=s.thread_id OR a.workflow_id=json_extract(s.command_json,'$.workflowId')) AND a.status IN ('dispatching','running','blocked')))`)[0];
    if (!row || !row.model) return "cancel" as const;
    if (row.status !== "stopped") {
      const run = JSON.parse(row.budget) as import("@t3tools/contracts").CoordinatorRun;
      const elapsed = Math.min(75000, Math.max(0, Date.now() - run.updatedAt));
      if (
        !settings.experimentalThreadOrchestrator ||
        row.status === "paused" ||
        run.turns > run.limits.turns ||
        run.activeMs + elapsed >= run.limits.hours * 3600000
      )
        return "wait" as const;
    }
    const cmd = JSON.parse(row.command_json) as ThreadTurnStartCommand;
    if (
      !cmd.modelSelection ||
      canonicalJsonHash(JSON.parse(row.model)) !== canonicalJsonHash(cmd.modelSelection) ||
      row.runtime_mode !== cmd.runtimeMode ||
      row.interaction_mode !== cmd.interactionMode ||
      row.worktree_path !== row.expected ||
      (actual &&
        (actual.instanceId !== cmd.modelSelection?.instanceId ||
          actual.model !== cmd.modelSelection.model ||
          (actual.modelSelection &&
            canonicalJsonHash(actual.modelSelection) !== canonicalJsonHash(cmd.modelSelection))))
    )
      return "cancel" as const;
    return "ready" as const;
  });
