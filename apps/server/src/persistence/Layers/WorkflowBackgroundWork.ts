import type { ProviderRuntimeEvent, ThreadId, TurnId } from "@t3tools/contracts";
import { Effect } from "effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Fragment } from "effect/unstable/sql/Statement";
import { toPersistenceSqlError } from "../Errors.ts";
import type { ThreadBackgroundWorkTransition } from "../Services/ThreadBackgroundWork.ts";

export interface WorkflowLaunch {
  readonly id: string;
  readonly item: string;
  readonly origin: TurnId | null;
  readonly instance: string | null;
  readonly generation: number | null;
  readonly tool: string | null;
  readonly phase: string | null;
  readonly handling: "native" | "queued-native" | "workflow";
  readonly outcome: string;
  readonly needsResult: number;
  readonly consumer: TurnId | null;
  readonly consumerOrder?: number | null;
  readonly started: number;
}

// A lost provider cannot finish a command or deliver a pending native wake.
// Keep terminal evidence intact for repairs already verified by another turn.
export const unfinishedLaunch = (sql: SqlClient.SqlClient) => sql`(outcome = 'active' OR (
  handling IN ('native','queued-native') AND consumer IS NULL AND needs_result = 1
  AND outcome IN ('completed','failed','stopped') AND NOT EXISTS (
    SELECT 1 FROM projection_planning_workflows w,
      json_each(w.workflow_json,'$.implementation.completion.processed') p
    WHERE w.deleted_at IS NULL AND json_extract(w.summary_json,'$.implementation.threadId')
      = workflow_background_launches.thread_id AND p.value = workflow_background_launches.activation_id
  )))`;

// Keep protection and inspection aligned for human edits in a cumulative patch.
// d, p and wt are the delivery, its provenance and the admitted background turn.
export function workflowHumanFollowup(
  sql: SqlClient.SqlClient,
  after: string | Fragment | null,
  reviewHead: TurnId | Fragment | null,
  root: TurnId | Fragment | null,
) {
  return sql`(p.source = 'human' AND (d.created_at > ${after}
    OR (${reviewHead} IS NOT NULL AND (d.provider_turn_id = ${reviewHead}
      OR wt.rowid > (SELECT rowid FROM workflow_background_turns
        WHERE thread_id = d.thread_id AND turn_id = ${root})))))`;
}

export function workflowBackgroundWork(sql: SqlClient.SqlClient) {
  const activeThreads = sql`
    SELECT json_extract(summary_json, '$.implementation.threadId') AS thread_id,
      json_extract(workflow_json, '$.implementation') AS stage,
      json_extract(summary_json, '$.archivedAt') AS archived_at
    FROM projection_planning_workflows WHERE deleted_at IS NULL
      AND json_extract(summary_json, '$.implementation.status') IN
        ('not_started','implementing','implemented','code_reviews_requested','applying_reviews','error')
    UNION ALL SELECT DISTINCT s.thread_id, '{"status":"implementing"}', NULL
    FROM thread_orchestrator_submissions s JOIN thread_orchestrator_runs r ON r.id=s.run_id
    WHERE r.active=1 AND s.fenced=0`;
  const contributing = workflowHumanFollowup(
    sql,
    sql`json_extract(stage,'$.completion.waitingSince')`,
    sql`t.latest_turn_id`,
    sql`COALESCE(json_extract(stage,'$.completion.turns[0]'),
      (SELECT provider_turn_id FROM provider_turn_deliveries
        WHERE thread_id = l.thread_id AND command_id = json_extract(stage,'$.implementationDispatchCommandId')
          AND state = 'accepted'))`,
  );
  const protectedLaunches = sql`
    SELECT l.thread_id, l.item_id FROM workflow_background_launches l
    JOIN (${activeThreads}) w USING(thread_id)
    WHERE l.outcome = 'active' AND w.archived_at IS NULL AND l.phase IS NOT 'parent'
      AND json_extract(stage,'$.status') <> 'error'
      AND NOT EXISTS (SELECT 1 FROM provider_session_runtime s WHERE s.thread_id = l.thread_id
        AND (s.status = 'stopped' OR s.provider_instance_id <> l.instance
          OR json_extract(s.runtime_payload_json,'$.sessionGeneration') > l.generation))
      AND (l.phase IS NULL OR l.phase NOT IN ('monitor','monitor_mcp','plan','dream')
        OR l.activation_id IN (SELECT value FROM json_each(stage,'$.completion.required')))
      AND l.activation_id NOT IN (SELECT value FROM json_each(stage,'$.completion.passive'))
      AND (l.origin IN (SELECT value FROM json_each(stage,'$.completion.turns'))
        OR EXISTS (SELECT 1 FROM provider_turn_deliveries d WHERE d.thread_id = l.thread_id
          AND d.command_id IN (json_extract(stage,'$.completion.continuation.commandId'),
            CASE WHEN json_extract(stage,'$.status') = 'applying_reviews'
              THEN json_extract(stage,'$.revisionDispatchCommandId')
              ELSE json_extract(stage,'$.implementationDispatchCommandId') END)
          AND (d.provider_turn_id = l.origin OR d.state = 'sending'))
        OR EXISTS (SELECT 1 FROM workflow_background_launches parent
          WHERE parent.thread_id = l.thread_id AND parent.consumer = l.origin
            AND parent.origin IN (SELECT value FROM json_each(stage,'$.completion.turns')))
        OR EXISTS (SELECT 1 FROM workflow_background_turns child
          WHERE child.thread_id = l.thread_id AND child.turn_id = l.origin
            AND child.source_turn_id IN (SELECT value FROM json_each(stage,'$.completion.turns')))
        OR (json_extract(stage,'$.status') IN ('implementing','implemented','code_reviews_requested')
          AND EXISTS (SELECT 1 FROM provider_turn_deliveries d
            JOIN provider_submission_provenance p ON p.thread_id=d.thread_id AND p.command_id=d.command_id
            JOIN projection_threads t ON t.thread_id=d.thread_id
            LEFT JOIN workflow_background_turns wt ON wt.thread_id=d.thread_id AND wt.turn_id=d.provider_turn_id
            WHERE d.thread_id=l.thread_id AND d.provider_turn_id=l.origin AND d.state='accepted'
              AND ${contributing}))
        OR (json_extract(stage,'$.implementationDispatchCommandId') IS NULL
          AND json_extract(stage,'$.completion') IS NULL))`;
  // Native queued wakes can exist before a provider turn or delivery. Keep the
  // request as a result obligation until the provider identifies its consumer.
  const nativeWake = (
    request: {
      threadId: ThreadId;
      requestId: string;
      previousTurnId: TurnId;
      providerInstanceId: string;
    },
    rejected: boolean,
  ) =>
    sql`INSERT INTO workflow_background_launches
      (thread_id,activation_id,item_id,origin,instance,phase,handling,outcome,needs_result,started)
      SELECT ${request.threadId},${`wake:${request.requestId}`},${request.requestId},${request.previousTurnId},
        ${request.providerInstanceId},'continuation','queued-native',${rejected ? "interrupted" : "completed"},1,1
      WHERE EXISTS (SELECT 1 FROM (${activeThreads}) WHERE thread_id = ${request.threadId})
      ON CONFLICT(thread_id,activation_id) DO UPDATE SET outcome = excluded.outcome
        WHERE consumer IS NULL AND excluded.outcome = 'interrupted'`;
  const columns = sql`activation_id AS id, item_id AS item, origin, instance, generation,
    tool_id AS tool, phase, handling, outcome, needs_result AS "needsResult", consumer, started`;
  const read = (threadId: ThreadId, origins: readonly TurnId[]) =>
    Effect.gen(function* () {
      if (!origins.length) return { launches: [], continuations: [] };
      const launches = yield* sql<WorkflowLaunch>`SELECT ${columns},
          (SELECT t.rowid FROM workflow_background_turns t
            WHERE t.thread_id = l.thread_id AND t.turn_id = l.consumer) AS "consumerOrder"
          FROM workflow_background_launches l
        WHERE thread_id = ${threadId} AND origin IN ${sql.in(origins)} ORDER BY rowid`;
      const continuations = yield* sql<{
        source: TurnId;
        turnId: TurnId;
      }>`SELECT source_turn_id AS source,
        turn_id AS "turnId" FROM workflow_background_turns WHERE thread_id = ${threadId}
        AND source_turn_id IN ${sql.in(origins)} ORDER BY rowid`;
      return { launches, continuations };
    }).pipe(Effect.mapError(toPersistenceSqlError("readWorkflowBackgroundWork")));

  const record = (event: ProviderRuntimeEvent, row?: ThreadBackgroundWorkTransition) =>
    Effect.gen(function* () {
      const { threadId, turnId } = event;
      if (
        event.type === "task.progress" ||
        (!row &&
          !["turn.started", "turn.completed", "turn.aborted", "session.exited"].includes(
            event.type,
          ))
      )
        return false;
      if (
        !(yield* sql`SELECT 1 FROM (${activeThreads}) WHERE thread_id = ${threadId} LIMIT 1`).length
      )
        return false;
      const generation = event.sessionGeneration ?? null;
      const instance = event.providerInstanceId ?? null;
      if ((event.type === "turn.started" || event.type === "turn.completed") && turnId) {
        const results = event.payload.backgroundResults;
        // Only the adapter can identify notifications delivered during a native turn.
        if (results?.length) {
          // Results seen during explicit sends are available to that turn,
          // but cannot make a human question an automatic native continuation.
          const explicit =
            event.type === "turn.completed" && event.payload.resultTurn === "explicit";
          yield* sql`UPDATE workflow_background_launches SET consumer = ${turnId}, needs_result = 1,
            handling = CASE WHEN ${explicit ? 1 : 0} THEN 'workflow' ELSE handling END
            WHERE rowid IN (SELECT MAX(rowid) FROM workflow_background_launches
              WHERE thread_id = ${threadId} AND item_id IN ${sql.in(results)}
                AND (generation IS ${generation} OR generation IS NULL)
                AND (${instance} IS NULL OR instance IS ${instance}) AND handling = 'native'
              GROUP BY item_id)
            AND consumer IS NULL`;
        }
        if (event.type === "turn.completed" && event.payload.resultTurn === "superseded")
          yield* sql`UPDATE workflow_background_launches SET outcome = 'interrupted', consumer = NULL,
            needs_result = 1 WHERE thread_id = ${threadId} AND consumer = ${turnId}`;
      }
      if (event.type === "session.exited") {
        const changed =
          yield* sql`UPDATE workflow_background_launches SET outcome = 'interrupted', needs_result = 1
          WHERE thread_id = ${threadId} AND ${unfinishedLaunch(sql)}
            AND (${generation} IS NULL OR generation IS NULL OR generation IS ${generation})
            AND (${instance} IS NULL OR instance IS NULL OR instance IS ${instance}) RETURNING 1`;
        return changed.length > 0;
      }
      if (event.type === "turn.started" && turnId) {
        const source = event.payload.continuationOf ?? null;
        // Snapshot terminal results at admission, before later arrivals. A
        // declaration can only acknowledge work visible at this boundary.
        yield* sql`INSERT INTO workflow_background_turns(thread_id, turn_id, source_turn_id,generation,instance,available_results)
          VALUES (${threadId},${turnId},${source},${generation},${instance},
            (SELECT json_group_array(activation_id) FROM workflow_background_launches
              WHERE thread_id = ${threadId} AND outcome <> 'active'
                AND (needs_result = 1 OR started = 0 OR outcome <> 'completed')))
          ON CONFLICT(thread_id, turn_id) DO UPDATE SET source_turn_id = COALESCE(source_turn_id,excluded.source_turn_id),
            generation = COALESCE(generation,excluded.generation), instance = COALESCE(instance,excluded.instance)`;
        const results = event.payload.backgroundResults ?? [];
        if (results.length) {
          if (source)
            yield* sql`UPDATE workflow_background_launches SET consumer = ${turnId}
            WHERE thread_id = ${threadId} AND origin = ${source} AND handling = 'queued-native'
              AND item_id IN ${sql.in(results)} AND consumer IS NULL`;
        }
        return !!source || results.length > 0;
      }
      if ((event.type === "turn.completed" || event.type === "turn.aborted") && turnId) {
        yield* sql`INSERT INTO workflow_background_turns(thread_id, turn_id, ended)
          VALUES (${threadId},${turnId},1) ON CONFLICT(thread_id,turn_id) DO UPDATE SET ended = 1`;
        yield* sql`UPDATE workflow_background_launches SET needs_result = 1
          WHERE thread_id = ${threadId} AND origin = ${turnId} AND outcome = 'active'`;
        // The terminal receipt wakes reconciliation after the session projection commits.
        return false;
      }
      if (!row) return false;
      const item = row.workItemId;
      const launch =
        event.type === "task.started" ||
        event.type === "item.started" ||
        (event.type === "subagent.activity" && row.active);
      const native = event.type === "task.started" ? event.payload : undefined;
      const prior = (yield* sql<WorkflowLaunch>`SELECT ${columns} FROM workflow_background_launches
        WHERE thread_id = ${threadId} AND item_id = ${item}
          AND (generation IS ${generation} OR generation IS NULL)
          AND instance IS ${row.providerInstanceId}
        ORDER BY (origin IS ${row.turnId}) DESC, rowid DESC LIMIT 1`)[0];
      const reuse =
        launch &&
        prior?.started &&
        ((row.turnId && prior.origin && prior.origin !== row.turnId) ||
          (event.type === "subagent.activity" &&
            event.payload.kind === "interacted" &&
            prior.outcome !== "active"));
      const previous = reuse ? undefined : prior;
      let origin = previous?.started
        ? (previous.origin ?? row.turnId)
        : (row.turnId ?? previous?.origin ?? null);
      if (!origin && launch) {
        const active = yield* sql<{
          turn: TurnId;
        }>`SELECT turn_id AS turn FROM workflow_background_turns
          WHERE thread_id = ${threadId} AND ended = 0 AND generation IS ${generation}
            AND (instance IS NULL OR instance IS ${row.providerInstanceId}) LIMIT 2`;
        if (active.length === 1) origin = active[0]!.turn;
      }
      const disposition = event.type === "task.completed" ? event.payload.disposition : undefined;
      const outcome =
        disposition === "parent"
          ? "completed"
          : disposition === "unknown"
            ? "unknown"
            : row.active
              ? "active"
              : row.status;
      const phase = native?.parentBookkeeping ? "parent" : (previous?.phase ?? row.phase ?? null);
      const ended =
        origin &&
        (yield* sql`SELECT 1 FROM workflow_background_turns WHERE
        thread_id = ${threadId} AND turn_id = ${origin} AND ended = 1`).length;
      const needsResult =
        ended ||
        disposition === "unobserved" ||
        previous?.needsResult ||
        (!launch && !previous?.started)
          ? 1
          : 0;
      if (previous) {
        if (previous.outcome !== "active" && previous.started) {
          if (row.active || previous.outcome === outcome || previous.outcome === "unknown")
            return false;
          yield* sql`UPDATE workflow_background_launches SET outcome='unknown', needs_result=1
            WHERE thread_id = ${threadId} AND activation_id = ${previous.id}`;
          return true;
        }
        if (
          previous.started &&
          row.active &&
          previous.origin === origin &&
          previous.phase === phase &&
          (!native?.toolUseId || previous.tool)
        )
          return false;
        const settled = previous.outcome !== "active";
        yield* sql`UPDATE workflow_background_launches SET origin = ${origin},
          started = MAX(started, ${launch ? 1 : 0}), phase = COALESCE(${phase}, phase),
          tool_id = COALESCE(tool_id, ${native?.toolUseId ?? null}),
          handling = COALESCE(${native?.resultHandling ?? null}, handling),
          needs_result = ${needsResult}, outcome = ${settled ? previous.outcome : outcome}
          WHERE thread_id = ${threadId} AND activation_id = ${previous.id}`;
      } else {
        yield* sql`INSERT OR IGNORE INTO workflow_background_launches
          (thread_id,activation_id,item_id,origin,instance,generation,tool_id,phase,handling,outcome,needs_result,started)
          VALUES (${threadId},${event.eventId},${item},${origin},${row.providerInstanceId},${generation},
            ${native?.toolUseId ?? null},${phase},${native?.resultHandling ?? "workflow"},${outcome},${needsResult},${launch ? 1 : 0})`;
      }
      return true;
    });
  return { read, record, nativeWake, activeThreads, protectedLaunches };
}
