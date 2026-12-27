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
export const linkRecovery = (
  sql: SqlClient.SqlClient,
  source: string,
  c: ThreadTurnStartCommand,
) => sql`
 INSERT OR IGNORE INTO thread_orchestrator_submissions(command_id,run_id,generation,thread_id,task_id,message_id,predecessor,command_json,fenced)
 SELECT ${c.commandId},s.run_id,s.generation,s.thread_id,s.task_id,${c.message.messageId},s.command_id,s.command_json,s.fenced
 FROM thread_orchestrator_submissions s JOIN provider_turn_deliveries d ON d.command_id=s.command_id
 WHERE s.thread_id=${c.threadId} AND d.provider_turn_id=${source} AND d.state='accepted'`;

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
      WHERE r.active=1 AND r.status IN ('dispatching','waiting')
        AND r.generation=json_extract(t.task_json,'$.generation')
        AND t.status IN ('dispatching','running','blocked')
        AND (t.workflow_id=${workflowId} OR t.thread_id=${threadId}) LIMIT 1`.pipe(
    Effect.map((rows) => rows.length > 0),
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
  actual?: { instanceId: string; model: string },
) =>
  Effect.gen(function* () {
    const row = (yield* sql<{
      status: string;
      command_json: string;
      model: string;
      runtime_mode: string;
      interaction_mode: string;
      worktree_path: string | null;
      expected: string | null;
    }>`SELECT r.status,s.command_json,t.model_selection_json AS model,t.runtime_mode,t.interaction_mode,t.worktree_path,
 json_extract(s.command_json,'$.expectedWorktree') AS expected
 FROM thread_orchestrator_submissions s JOIN thread_orchestrator_runs r ON s.run_id=r.id
 JOIN projection_threads t ON t.thread_id=s.thread_id
 WHERE s.command_id=${id} AND s.fenced=0 AND r.active=1 AND r.generation=s.generation
 AND t.archived_at IS NULL AND t.deleted_at IS NULL AND t.project_id=json_extract(r.state_json,'$.run.projectId')
 AND (s.task_id IS NULL OR EXISTS (SELECT 1 FROM thread_orchestrator_tasks a WHERE a.id=s.task_id AND a.run_id=r.id
 AND (a.thread_id=s.thread_id OR a.workflow_id=json_extract(s.command_json,'$.workflowId')) AND a.status IN ('dispatching','running','blocked')))`)[0];
    if (!row || !settings.experimentalThreadOrchestrator || !row.model) return "cancel" as const;
    const cmd = JSON.parse(row.command_json) as ThreadTurnStartCommand;
    if (
      canonicalJsonHash(JSON.parse(row.model)) !== canonicalJsonHash(cmd.modelSelection) ||
      row.runtime_mode !== cmd.runtimeMode ||
      row.interaction_mode !== cmd.interactionMode ||
      row.worktree_path !== row.expected ||
      (actual &&
        (actual.instanceId !== cmd.modelSelection?.instanceId ||
          actual.model !== cmd.modelSelection.model))
    )
      return "cancel" as const;
    return row.status === "paused" ? ("wait" as const) : ("ready" as const);
  });
