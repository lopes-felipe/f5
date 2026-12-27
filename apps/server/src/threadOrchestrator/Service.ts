import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import {
  CommandId,
  ThreadId,
  TurnId,
  type CoordinatorControl,
  type CoordinatorRespond,
  type CoordinatorRun,
  type CoordinatorSidebar,
  type CoordinatorStart,
  type CoordinatorTask,
  type OrchestrationThread,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import { Effect, Stream, Semaphore, Cause } from "effect";
import {
  threadIdsForPlanningWorkflow,
  threadIdsForCodeReviewWorkflow,
  threadIdsForInvestigationWorkflow,
} from "@t3tools/shared/workflowThreads";
import { makeOperationGate } from "../provider/operationGate.ts";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";
import { resolveTurnSubmissionStatus } from "../nextTurnQueue/submissionStatus.ts";
import { pendingApprovalActivities } from "../orchestration/pendingApprovals.ts";
import { workflowBackgroundWork } from "../persistence/Layers/WorkflowBackgroundWork.ts";
import { type CoordinatorToolRequest, ThreadToolError } from "../mcp/threadMcpTools.ts";
import {
  account,
  batch,
  done,
  extend,
  next,
  paused,
  reserve,
  terminal,
  validate,
} from "./decisions.ts";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import {
  ReviewBudgetError,
  makeDispatch,
  stageIds,
  supervisor,
  targetFor,
  type Dependencies,
} from "./dispatch.ts";
import { makeStore, automationId, invalid, CoordinatorError } from "./Store.ts";
import { capabilities, select, validateModels } from "./prompts.ts";
import { coordinatedWorkflow } from "./gate.ts";
import { answer, failure, page, patchFor, readEvidence, workflowResult } from "./results.ts";

const fail = (message: string) => Effect.fail(new Error(message));
const blocked = (t: OrchestrationThread) =>
  !!t.pendingUserInputs?.length || pendingApprovalActivities(t).length > 0;
const replace = (r: CoordinatorRun, t: CoordinatorTask): CoordinatorRun => ({
  ...r,
  tasks: r.tasks.map((x) => (x.id === t.id ? t : x)),
});
const canonical = (path: string) =>
  Effect.tryPromise({
    try: () => realpath(path),
    catch: () => new CoordinatorError({ message: "Project folder unavailable." }),
  });
const ownedStages = (m: OrchestrationReadModel) => [
  ...m.planningWorkflows.flatMap(threadIdsForPlanningWorkflow),
  ...m.investigationWorkflows.flatMap(threadIdsForInvestigationWorkflow),
  ...m.codeReviewWorkflows.flatMap(threadIdsForCodeReviewWorkflow),
];
type Options = Dependencies & {
  roles: Map<ThreadId, string>;
  settingsChanges: Stream.Stream<unknown>;
  publish: (r: CoordinatorRun) => Effect.Effect<void>;
};
export function makeCoordinator(deps: Options) {
  const { sql, host, roles } = deps;
  const store = makeStore(sql);
  const dispatch = makeDispatch(deps);
  const gate = makeOperationGate<string>();
  let draining = false;
  const indexedRevision = new Map<string, number>();
  const parents = new Set<ThreadId>();
  const owners = new Map<string, string>();
  const active = new Set<string>();
  const dirty = new Set<string>();
  const interrupted = new Set<string>();
  const workers = new Set<string>();
  const pool = Semaphore.makeUnsafe(4);
  const enabled = host.getSettings.pipe(
    Effect.map((s) => deps.local && s.experimentalThreadOrchestrator),
  );
  const index = (r: CoordinatorRun) => {
    for (const [key, id] of owners) if (id === r.runId) owners.delete(key);
    if (roles.get(r.threadId) === r.runId) roles.delete(r.threadId);
    if (terminal(r)) {
      indexedRevision.delete(r.runId);
      parents.delete(r.threadId);
      active.delete(r.runId);
      return;
    }
    active.add(r.runId);
    indexedRevision.set(r.runId, r.revision);
    parents.add(r.threadId);
    owners.set(r.threadId, r.runId);
    for (const t of r.tasks) {
      if (t.threadId) owners.set(t.threadId, r.runId);
      if (t.workflowId) owners.set(t.workflowId, r.runId);
    }
    if (r.status === "deciding") roles.set(r.threadId, r.runId);
  };
  const indexStages = (r: CoordinatorRun, m: OrchestrationReadModel) => {
    for (const task of batch(r))
      for (const id of stageIds(m, task.workflowId)) owners.set(id, r.runId);
  };
  const changed = (r: CoordinatorRun) =>
    Effect.gen(function* () {
      index(r);
      if (!terminal(r) && batch(r).some((t) => t.workflowId)) {
        indexStages(r, yield* host.readSnapshot);
      }
      yield* deps.publish(r);
      // Re-evaluate dispatchers sleeping on a paused gate, including fenced queued work.
      if (r.status === "paused" || terminal(r) || r.status === "dispatching") {
        const queued = yield* sql<{ id: ThreadId }>`SELECT DISTINCT s.thread_id AS id
          FROM thread_orchestrator_submissions s
          WHERE s.run_id=${r.runId} AND (EXISTS(SELECT 1 FROM next_turn_queue q WHERE q.command_id=s.command_id AND q.deleted_at IS NULL AND q.status IN ('queued','dispatching'))
          OR EXISTS(SELECT 1 FROM provider_turn_deliveries d WHERE d.command_id=s.command_id AND d.state='pending'))`;
        if (queued.length) {
          const runtime = yield* deps.runtime;
          for (const row of queued) yield* runtime.notify(row.id);
        }
      }
      return r;
    });
  const save = (r: CoordinatorRun) => store.save(r).pipe(Effect.flatMap(changed));
  const observe = (r: CoordinatorRun, thread: OrchestrationThread, t?: CoordinatorTask) =>
    Effect.gen(function* () {
      const id = automationId(r, t);
      const record = yield* host.getSubmission(CommandId.makeUnsafe(id));
      if (!record) return { kind: "missing" } as const;
      const delivery = (yield* sql<{
        turn: TurnId | null;
        state: string;
      }>`SELECT provider_turn_id AS turn,state FROM provider_turn_deliveries WHERE command_id=${id} AND thread_id=${thread.id}`)[0];
      if (delivery?.state === "ambiguous") return { kind: "unknown" } as const;
      const result = yield* resolveTurnSubmissionStatus(
        { ...host, getThreadDetails: host.getSubmissionThreadDetails ?? host.getThreadDetails },
        { thread, submissionId: id, knownTurnId: delivery?.turn },
      );
      if (result.status === "rejected")
        return { kind: "failed", reason: result.reason ?? "Submission rejected." } as const;
      if (result.status === "blocked")
        return { kind: "hold", reason: result.reason ?? "Queue blocked." } as const;
      if (!delivery?.turn || delivery.state !== "accepted") return { kind: "pending" } as const;
      yield* sql`UPDATE thread_orchestrator_submissions SET turn_id=${delivery.turn} WHERE command_id=${id} AND turn_id IS NULL`;
      if (!t)
        yield* sql`UPDATE thread_orchestrator_events SET delivered=1 WHERE wake_id=${id} AND delivered=0`;
      const pending =
        yield* sql`SELECT 1 FROM provider_terminal_events WHERE thread_id=${thread.id} AND applied_at IS NULL
 UNION ALL SELECT 1 FROM restart_turn_markers WHERE thread_id=${thread.id}
 UNION ALL SELECT 1 FROM next_turn_queue WHERE thread_id=${thread.id} AND deleted_at IS NULL AND status IN ('queued','dispatching','awaiting_delivery') AND (schedule_reason='usage_limit_reset' OR command_id LIKE 'resume:%')`;
      if (
        pending.length ||
        thread.session?.activeTurnId ||
        thread.latestTurn?.state === "running" ||
        blocked(thread)
      )
        return { kind: "pending" } as const;
      let turn = delivery.turn;
      const latest = thread.latestTurn;
      if (!latest) return { kind: "pending" } as const;
      const lineage = [turn];
      let predecessor = id;
      if (latest.turnId !== turn) {
        const continuations = yield* sql<{
          turn: TurnId;
          id: string;
          predecessor: string | null;
        }>`SELECT d.provider_turn_id AS turn,d.command_id AS id,s.predecessor FROM provider_turn_deliveries d
 LEFT JOIN thread_orchestrator_submissions s ON s.command_id=d.command_id AND s.run_id=${r.runId} AND s.generation=${r.generation}
 WHERE d.thread_id=${thread.id} AND d.rowid>(SELECT rowid FROM provider_turn_deliveries WHERE command_id=${id}) AND d.state='accepted' ORDER BY d.rowid`;
        for (const c of continuations) {
          if (c.predecessor !== predecessor)
            return { kind: "hold", reason: "Unrelated turn on an owned thread." } as const;
          predecessor = c.id;
          turn = c.turn;
          lineage.push(turn);
        }
        const work = yield* workflowBackgroundWork(sql).read(thread.id, lineage);
        for (const c of work.continuations)
          if (lineage.includes(c.source)) {
            turn = c.turnId;
            lineage.push(turn);
          }
        if (latest.turnId !== turn) {
          // The delivery worker can accept a wake before turn.started reaches the
          // snapshot captured by step(). An older delivery is not a takeover.
          const previous = yield* sql`SELECT 1 FROM provider_turn_deliveries prev
            JOIN provider_turn_deliveries owned ON owned.command_id=${predecessor}
            WHERE prev.thread_id=${thread.id} AND prev.provider_turn_id=${latest.turnId}
              AND prev.state='accepted' AND prev.rowid < owned.rowid LIMIT 1`;
          if (previous.length) return { kind: "pending" } as const;
          return { kind: "hold", reason: "Turn ownership changed." } as const;
        }
      }
      if (!latest.processingQuiescedAt) return { kind: "pending" } as const;
      if (latest.state !== "completed")
        return {
          kind: "failed",
          reason: latest.state === "interrupted" ? "Turn interrupted." : "Turn failed.",
        } as const;
      const work = yield* workflowBackgroundWork(sql).read(thread.id, lineage);
      const required = work.launches.filter(
        (x) => !["monitor", "monitor_mcp", "dream", "plan", "parent"].includes(x.phase ?? ""),
      );
      if (required.some((x) => x.outcome === "active")) return { kind: "pending" } as const;
      const missing = required.filter(
        (x) => x.needsResult && (!x.consumer || !lineage.includes(x.consumer)),
      );
      if (missing.length) {
        const repairId = CommandId.makeUnsafe(id + ":results");
        const repair = yield* host.getSubmission(repairId);
        if (!repair) {
          if (
            (t && supervisor(r, t)) ||
            (!t && (r.turns >= r.limits.turns || !!(yield* store.staged(r, predecessor, turn))))
          )
            return { kind: "hold", reason: "Inspect background work before continuing." } as const;
          // Give a native continuation priority over the single explicit recovery turn.
          if (Date.now() - Date.parse(latest.processingQuiescedAt) < 5000)
            return { kind: "pending" } as const;
          if (
            (yield* dispatch.enqueue(r, thread, t, {
              predecessor,
              items: missing.map((x) => x.item),
            })) &&
            !t
          )
            yield* changed(yield* store.load(r.runId));
          return { kind: "pending" } as const;
        }
        const status = yield* resolveTurnSubmissionStatus(
          { ...host, getThreadDetails: host.getSubmissionThreadDetails ?? host.getThreadDetails },
          {
            thread,
            submissionId: repairId,
            knownTurnId: predecessor === repairId ? turn : null,
          },
        );
        if (status.status === "queued" || status.status === "running")
          return { kind: "pending" } as const;
        const visible = yield* sql<{
          id: string;
        }>`SELECT j.value AS id FROM workflow_background_turns wt,
          json_each(wt.available_results) j JOIN provider_turn_deliveries d ON d.provider_turn_id=wt.turn_id AND wt.thread_id=d.thread_id
          WHERE d.command_id=${repairId} AND d.state='accepted' AND wt.turn_id=${turn} AND wt.thread_id=${thread.id}`;
        if (
          status.status !== "completed" ||
          missing.some((x) => !visible.some((row) => row.id === x.id))
        )
          return {
            kind: "hold",
            reason: "Background work could not be verified after recovery.",
          } as const;
      }
      return { kind: "complete", turn, predecessor } as const;
    });
  const progress = (r: CoordinatorRun, t: CoordinatorTask, m: OrchestrationReadModel) =>
    Effect.gen(function* () {
      if (t.workflowId) {
        const result = workflowResult(t, m);
        if (
          t.request.kind === "code_review" &&
          result.status === "succeeded" &&
          (yield* Effect.isFailure(readEvidence(targetFor(r, t)!, m, deps.diff, deps.git)))
        )
          return failure(
            t,
            "Review target changed. Inspect the worktree and request a fresh checkpoint.",
          );
        return result;
      }
      const thread = m.threads.find((x) => x.id === t.threadId);
      if (t.request.kind === "implementation") {
        const w = m.planningWorkflows.find((w) => w.id === targetFor(r, t)?.workflowId);
        if (
          !w ||
          w.archivedAt ||
          w.deletedAt ||
          !w.implementation ||
          w.implementation.threadId !== t.threadId
        )
          return failure(t, "Implementation ownership changed.");
        if (w.implementation.status === "error")
          return failure(t, w.implementation.error ?? "Implementation failed.");
        if (w.implementation.status !== "completed")
          return {
            ...t,
            status: thread && blocked(thread) ? ("blocked" as const) : ("running" as const),
          };
      } else {
        if (!thread || thread.deletedAt || thread.archivedAt)
          return failure(t, "Child archived or deleted.");
        if (blocked(thread)) return { ...t, status: "blocked" as const };
        const result = yield* observe(r, thread, t);
        if (result.kind === "failed") return failure(t, result.reason);
        if (result.kind === "hold") return yield* fail(result.reason);
        if (result.kind === "unknown") return { ...t, status: "unknown" as const };
        if (result.kind !== "complete") return { ...t, status: "running" as const };
        if (!targetFor(r, t)?.evidence?.worktree) return answer(t, thread, result.turn);
      }
      if (!thread) return failure(t, "Implementation thread missing.");
      const patch = yield* patchFor(thread, deps.diff, deps.git);
      return {
        ...t,
        status: "succeeded" as const,
        evidence: patch.evidence,
        preview:
          thread.messages
            .findLast(
              (x) => x.turnId === patch.evidence.turnId && x.role === "assistant" && !x.streaming,
            )
            ?.text.slice(0, 1000) ?? "Patch captured.",
      };
    });
  const recovery = (r: CoordinatorRun, t?: CoordinatorTask): CoordinatorRun => ({
    ...r,
    status: "awaiting_user",
    checkpoint: {
      id: randomUUID(),
      kind: "recovery",
      taskId: t?.id,
      question:
        "Delivery is uncertain. Sending again may duplicate this turn. Confirm retry or stop.",
    },
  });
  const step = (id: string) =>
    Effect.gen(function* () {
      const saved = yield* store.load(id);
      if (terminal(saved)) {
        yield* changed(saved);
        return;
      }
      // Queue recovery and human steering can update the ledger in another transaction.
      if (indexedRevision.get(id) !== saved.revision) yield* changed(saved);
      const r = account(saved, Date.now());
      const m = yield* host.readSnapshot;
      indexStages(r, m);
      const parent = m.threads.find((x) => x.id === r.threadId);
      if (!parent || parent.archivedAt || parent.deletedAt || parent.settledAt)
        return yield* save({ ...r, status: "stopped", reason: "Parent closed." });
      if (interrupted.delete(id) && r.status !== "paused")
        return yield* save(
          paused({ ...r, checkpoint: undefined }, "Conversation changed. Resume to reconsider."),
        );
      if (r.status === "paused") return;
      if (!(yield* enabled)) return yield* save(paused(r, "Experiment disabled."));
      if (r.status === "awaiting_user") return;
      if (r.turns > r.limits.turns) return yield* save(paused(r, "Decision turn limit reached."));
      if (r.activeMs >= r.limits.hours * 3600000)
        return yield* save(paused(r, "Active time limit reached."));
      const project = m.projects.find((x) => x.id === r.projectId && !x.deletedAt);
      if (
        !project ||
        parent.projectId !== r.projectId ||
        threadWorkspaceCwd(parent, project) !== project.workspaceRoot ||
        (yield* canonical(project.workspaceRoot)) !== r.checkout ||
        canonicalJsonHash(r.model) !== canonicalJsonHash(parent.modelSelection)
      )
        return yield* save(paused(r, "Parent model or checkout changed."));
      if (r.status === "deciding") {
        const result = yield* observe(r, parent);
        if (result.kind === "missing") {
          yield* dispatch.enqueue(r, parent);
          return;
        }
        if (result.kind === "pending")
          return r.updatedAt - saved.updatedAt >= 60000 ? yield* save(r) : undefined;
        if (result.kind === "unknown") return yield* save(recovery(r));
        if (result.kind !== "complete") return yield* save(paused(r, result.reason));
        const d = yield* store.staged(r, result.predecessor, result.turn);
        if (!d)
          return yield* save(
            r.reason === "Submit one valid decision."
              ? paused(r, "Two turns omitted a decision.")
              : r.turns >= r.limits.turns
                ? next(r)
                : { ...next(r), reason: "Submit one valid decision." },
          );
        return yield* save(
          reserve(
            { ...r, decisions: [...r.decisions, d], reason: undefined },
            d.action,
            randomUUID,
          ),
        );
      }
      const tasks = batch(r);
      const launch = tasks.find((x) => x.status === "reserved" || x.status === "dispatching");
      if (launch) {
        if (launch.status === "reserved") {
          if (supervisor(r, launch) && !launch.approved) {
            const approval = yield* dispatch
              .approve(r, launch, m)
              .pipe(
                Effect.catch((e) =>
                  e.message === "chrome_unavailable" ? Effect.succeed(null) : Effect.fail(e),
                ),
              );
            if (!approval) return yield* save(replace(r, failure(launch, "chrome_unavailable")));
            return yield* save({
              ...r,
              status: "awaiting_user",
              checkpoint: {
                kind: "execution",
                id: randomUUID(),
                taskId: launch.id,
                question: approval.question,
                fingerprint: approval.fingerprint,
              },
            });
          }
          return yield* save(replace(r, { ...launch, status: "dispatching" }));
        }
        const sent = yield* dispatch.launch(r, launch, m).pipe(
          Effect.catchIf(
            (error) => error instanceof ReviewBudgetError,
            (error) => Effect.succeed(error),
          ),
        );
        if (sent instanceof ReviewBudgetError)
          return yield* save(replace(r, failure(launch, sent.message)));
        if (sent === "confirmation")
          return yield* save(recovery(replace(r, { ...launch, status: "unknown" }), launch));
        if (sent) return yield* save(replace(r, { ...launch, status: "running" }));
        return;
      }
      if (tasks.every(done)) {
        if (
          r.tasks
            .slice(r.acknowledgedTasks ?? 0)
            .slice(-3)
            .filter((t) => t.status === "failed").length === 3
        )
          return yield* save(
            paused(r, "Three consecutive failures. Acknowledge before continuing."),
          );
        return yield* save(next(r));
      }
      let updated: CoordinatorRun = { ...r, status: "waiting" };
      for (const t of tasks.filter((t) => !done(t))) {
        const result = yield* progress(r, t, m);
        updated = replace(updated, result);
        if (result.status === "unknown") return yield* save(recovery(updated, result));
      }
      if (
        r.status !== updated.status ||
        canonicalJsonHash(updated.tasks) !== canonicalJsonHash(r.tasks) ||
        r.updatedAt - saved.updatedAt >= 60000
      )
        return yield* save(updated);
    });
  const start = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const run = (id: string) =>
      Effect.gen(function* () {
        if (draining) return;
        dirty.add(id);
        if (workers.has(id)) return;
        workers.add(id);
        yield* pool
          .withPermit(
            Effect.gen(function* () {
              while (!draining && dirty.delete(id) && active.has(id)) {
                yield* gate(
                  id,
                  step(id).pipe(
                    Effect.catchCause((cause) =>
                      Effect.gen(function* () {
                        if (Cause.hasInterruptsOnly(cause)) return;
                        const error = Cause.squash(cause);
                        if (
                          error instanceof Error &&
                          error.name === "NextTurnQueueLimitExceededError"
                        )
                          return;
                        const current = yield* store.load(id);
                        if (!terminal(current) && current.status !== "paused")
                          yield* save(
                            paused(
                              current,
                              error instanceof Error
                                ? error.message
                                : "Could not verify execution. Inspect this run.",
                            ),
                          );
                      }),
                    ),
                    Effect.tap((value) =>
                      Effect.sync(() => {
                        if (
                          value &&
                          !terminal(value) &&
                          value.status !== "paused" &&
                          value.status !== "awaiting_user"
                        )
                          dirty.add(id);
                      }),
                    ),
                    Effect.ignoreCause({ log: true }),
                  ),
                );
              }
            }),
          )
          .pipe(Effect.ensuring(Effect.sync(() => workers.delete(id))), Effect.forkIn(scope));
      });
    wake = run;
    const notify = (key: string) => {
      const id = owners.get(key);
      return id ? run(id) : Effect.void;
    };
    const all = () => Effect.forEach([...active], run, { discard: true });
    yield* Stream.runForEach(host.domainEvents, (e) => {
      if (!active.size || (e.type === "thread.message-sent" && e.payload.streaming))
        return Effect.void;
      if ("threadId" in e.payload) {
        const id = owners.get(e.payload.threadId);
        if (!id) return Effect.void;
        if (
          e.type === "thread.reverted" ||
          (e.type === "thread.message-sent" &&
            parents.has(e.payload.threadId) &&
            e.payload.role === "user" &&
            e.payload.authorship !== "automation")
        )
          interrupted.add(id);
        return run(id);
      }
      if ("workflow" in e.payload) return notify(e.payload.workflow.id);
      if ("workflowId" in e.payload) return notify(e.payload.workflowId);
      return Effect.void;
    }).pipe(Effect.forkIn(scope));
    yield* Stream.runForEach(host.queueChanges, notify).pipe(Effect.forkIn(scope));
    yield* Stream.runForEach(deps.settingsChanges, all).pipe(Effect.forkIn(scope));
    yield* deps.runtime.pipe(
      Effect.flatMap((runtime) =>
        Stream.runForEach(
          Stream.merge(
            runtime.delivery.outcomes.pipe(Stream.map((e) => e.threadId)),
            runtime.backgroundChanges ?? Stream.empty,
          ),
          notify,
        ),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    for (const row of yield* store.active) {
      yield* sql`UPDATE thread_orchestrator_runs SET state_json=json_set(state_json,'$.run.updatedAt',${Date.now()}) WHERE id=${row.id} AND active=1`;
      yield* changed(yield* store.load(row.id));
    }
    yield* all();
    yield* Effect.forever(
      Effect.sleep("60 seconds").pipe(Effect.andThen(Effect.suspend(all))),
    ).pipe(Effect.forkIn(scope));
  });
  let wake: (id: string) => Effect.Effect<void> = () => Effect.void;
  const begin = (input: typeof CoordinatorStart.Type) =>
    gate(
      input.threadId,
      Effect.gen(function* () {
        if (!(yield* enabled)) return yield* fail("Enable Thread Orchestrator on a local backend.");
        const hash = canonicalJsonHash(input);
        const receipt = yield* store.receipt(input.operationId, hash);
        if (receipt) return receipt;
        const m = yield* host.readSnapshot;
        const t = m.threads.find((x) => x.id === input.threadId);
        const project = m.projects.find((x) => x.id === t?.projectId && !x.deletedAt);
        if (
          !project ||
          !t ||
          threadWorkspaceCwd(t, project) !== project.workspaceRoot ||
          t.archivedAt ||
          t.deletedAt ||
          t.settledAt ||
          t.scheduledOrigin ||
          ownedStages(m).includes(t.id)
        )
          return yield* fail("Choose an existing ordinary local project thread.");
        if (!t.modelSelection)
          return yield* fail(
            "Select an available Codex or Claude model in this thread before starting.",
          );
        const owner = yield* store.find(t.id);
        if (owner && owner.threadId !== t.id)
          return yield* fail("A delegated child cannot become a coordinator.");
        const providers = yield* host.listProviderInstances;
        const slot = yield* Effect.try({
          try: () => select(t.modelSelection!, providers),
          catch: invalid,
        });
        if (!["codex", "claudeAgent"].includes(slot.provider))
          return yield* fail("Choose Codex or Claude.");
        const q = yield* host.getQueueSnapshot(t.id);
        const conflicts =
          yield* sql`SELECT 1 FROM thread_pull_request_watches WHERE thread_id=${t.id}
 UNION ALL SELECT 1 FROM scheduled_task_runs WHERE thread_id=${t.id} AND owns_execution=1
 UNION ALL SELECT 1 FROM provider_turn_deliveries WHERE thread_id=${t.id} AND state IN ('pending','sending','ambiguous')
 UNION ALL SELECT 1 FROM next_turn_queue_state WHERE thread_id=${t.id} AND worktree_block_token IS NOT NULL`;
        if (
          t.latestTurn?.state === "running" ||
          t.session?.activeTurnId ||
          t.session?.status === "starting" ||
          blocked(t) ||
          conflicts.length ||
          q.items.length ||
          q.holds.length ||
          q.paused
        )
          return yield* fail(
            "Finish pending turns, approvals, watches, setup and queued work first.",
          );
        const r = yield* store.create(
          {
            runId: randomUUID(),
            revision: 0,
            threadId: t.id,
            parentTitle: t.title,
            projectId: project.id,
            goal: input.goal,
            checkout: yield* canonical(project.workspaceRoot),
            model: t.modelSelection,
            status: "deciding",
            generation: 1,
            turns: 1,
            activeMs: 0,
            updatedAt: Date.now(),
            limits: input.limits ?? { tasks: 12, turns: 12, hours: 2 },
            tasks: [],
            decisions: [],
          },
          input.operationId,
          hash,
        );
        yield* changed(r);
        yield* wake(r.runId);
        return r;
      }),
    );
  const mutate = (input: typeof CoordinatorControl.Type | typeof CoordinatorRespond.Type) =>
    gate(
      input.runId,
      Effect.gen(function* () {
        let r = account(yield* store.load(input.runId), Date.now());
        if (terminal(r) || r.revision !== input.revision)
          return yield* fail("Run changed. Refresh and try again.");
        if (input.action === "stop" || input.action === "stop_all" || input.action === "cancel") {
          const targets = batch(r).filter(
            (t) =>
              !done(t) &&
              (input.action !== "cancel" || ("taskId" in input && input.taskId === t.id)),
          );
          if (input.action === "cancel" && !targets.length)
            return yield* fail("Task already ended.");
          const stop = input.action !== "cancel";
          const cancel = input.action !== "stop";
          if (cancel)
            for (const t of targets)
              r = replace(r, { ...t, status: "cancelled", preview: "Cancelled by user." });
          r = yield* save({
            ...r,
            status: stop ? "stopped" : r.status === "paused" ? "paused" : "waiting",
            checkpoint: undefined,
            reason:
              stop && !cancel
                ? "Already accepted work can finish independently. " +
                  targets
                    .filter((t) => t.status !== "reserved")
                    .map((t) => t.request.title)
                    .join(", ")
                : undefined,
          });
          const failures: string[] = [];
          if (cancel)
            for (const t of targets)
              if (yield* Effect.isFailure(dispatch.cancel(r, t))) failures.push(t.request.title);
          if (input.action === "stop_all" && (yield* Effect.isFailure(dispatch.cancel(r))))
            failures.push(r.parentTitle);
          if (!stop) yield* wake(r.runId);
          if (failures.length)
            return yield* fail(
              `Automation stopped for the selected work. Check these threads for continued activity: ${failures.join(", ")}`,
            );
          return r;
        }
        if (input.action === "pause") return yield* save(paused(r, "Paused by user."));
        if (!(yield* enabled)) return yield* fail("Enable the experiment first.");
        if ("checkpointId" in input) {
          const c = r.checkpoint;
          if (!c || c.id !== input.checkpointId || r.status !== "awaiting_user")
            return yield* fail("Checkpoint expired.");
          const t = batch(r).find((x) => x.id === c.taskId);
          if (input.action === "approve") {
            if (!t || c.kind !== "execution" || !c.fingerprint)
              return yield* fail("Expected execution approval.");
            const approval = yield* dispatch.approve(r, t, yield* host.readSnapshot);
            if (approval.fingerprint !== c.fingerprint)
              return yield* fail("Approval changed. Reject and request a fresh proposal.");
            r = replace(
              { ...r, status: "dispatching", checkpoint: undefined },
              { ...t, approved: c.fingerprint, destination: approval.approval?.destination },
            );
          } else if (input.action === "confirm") {
            if (c.kind !== "recovery") return yield* fail("Expected recovery confirmation.");
            if (!t && r.turns >= r.limits.turns)
              return yield* fail("Pause and extend the decision turn limit before retrying.");
            if (t?.retryOf && (t.workflowId || t.request.kind === "implementation")) {
              const updated = yield* save(
                replace(
                  { ...r, status: "dispatching", checkpoint: undefined },
                  { ...t, status: "dispatching", duplicateConfirmed: true },
                ),
              );
              yield* wake(r.runId);
              return updated;
            }
            const runtime = yield* deps.runtime;
            if (t) r = replace(r, { ...t, status: "running" });
            r = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  if (!t)
                    yield* sql`DELETE FROM thread_orchestrator_decisions WHERE run_id=${r.runId} AND generation=${r.generation}`;
                  return yield* store.save({
                    ...r,
                    turns: t ? r.turns : r.turns + 1,
                    status: t ? "waiting" : "deciding",
                    checkpoint: undefined,
                  });
                }),
              )
              .pipe(Effect.flatMap(changed));
            yield* runtime.delivery.retry({
              threadId: t?.threadId ?? r.threadId,
              deliveryId: CommandId.makeUnsafe(automationId(r, t)),
              allowPossibleDuplicate: true,
            });
            yield* wake(r.runId);
            return r;
          } else {
            if (
              c.kind === "recovery" ||
              (c.kind === "product" && !["answer", "dismiss"].includes(input.action)) ||
              (c.kind === "execution" && !["reject", "request_changes"].includes(input.action))
            )
              return yield* fail("Invalid checkpoint response.");
            if (input.action === "answer" && !input.answer?.trim())
              return yield* fail("Provide an answer or dismiss this question.");
            if (t)
              r = replace(r, { ...t, status: "cancelled", preview: "Authorization declined." });
            r = next({
              ...r,
              checkpoint: undefined,
              decisions: r.decisions.map((d) =>
                d.generation === r.generation
                  ? { ...d, response: input.action + " " + (input.answer ?? "") }
                  : d,
              ),
            });
          }
        } else {
          if (r.status !== "paused") return yield* fail("Pause the run before resuming.");
          const reason = r.reason;
          // Steering supersedes an unanswered execution proposal.
          if (reason === "Conversation changed. Resume to reconsider." && !r.checkpoint)
            for (const task of batch(r))
              if (task.status === "reserved")
                r = replace(r, {
                  ...task,
                  status: "cancelled",
                  preview: "Superseded by parent input.",
                });
          if (input.action === "extend") r = extend(r);
          r = { ...r, acknowledgedTasks: r.tasks.length };
          r = r.checkpoint
            ? { ...r, status: "awaiting_user", reason: undefined }
            : batch(r).some((t) => !done(t))
              ? { ...r, status: "dispatching", reason: undefined }
              : next(r);
          if (r.status === "deciding" && reason)
            r = {
              ...r,
              reason:
                "Resumed after: " +
                reason +
                " Reconsider the previous decision. Unreserved work was not dispatched.",
            };
        }
        const updated = yield* save(r);
        yield* wake(r.runId);
        return updated;
      }),
    );
  const tool = (threadId: ThreadId, request: CoordinatorToolRequest) =>
    Effect.gen(function* () {
      if (roles.get(threadId) !== request.runId || !(yield* enabled))
        return yield* fail("Inactive coordinator.");
      const r = yield* store.load(request.runId);
      if (r.threadId !== threadId || r.status !== "deciding")
        return yield* fail("No active decision.");
      const owned = (yield* sql<{
        id: string;
        turn: string;
      }>`SELECT s.command_id AS id,d.provider_turn_id AS turn FROM thread_orchestrator_submissions s JOIN provider_turn_deliveries d ON d.command_id=s.command_id
 WHERE s.thread_id=${threadId} AND s.run_id=${r.runId} AND s.generation=${r.generation} AND s.task_id IS NULL AND s.fenced=0 AND d.state='accepted'
 AND NOT EXISTS(SELECT 1 FROM thread_orchestrator_submissions n WHERE n.predecessor=s.command_id) ORDER BY d.rowid DESC LIMIT 1`)[0];
      if (!owned?.turn) return yield* fail("No matching provider submission.");
      if (request.name === "orchestrator_read_result") {
        const t = r.tasks.find((x) => x.id === request.taskId && x.status === "succeeded");
        if (!t) return yield* fail("No owned result.");
        return page(
          yield* readEvidence(t, yield* host.readSnapshot, deps.diff, deps.git),
          request.offset ?? 0,
        );
      }
      const providers = yield* host.listProviderInstances;
      if (request.name === "orchestrator_status")
        return {
          goal: r.goal,
          generation: r.generation,
          limits: r.limits,
          turns: r.turns,
          activeMs: r.activeMs,
          desktop: deps.desktop,
          tasks: r.tasks.map((t) => ({
            id: t.id,
            title: t.request.title,
            kind: t.request.kind,
            status: t.status,
            preview: t.preview.slice(0, 300),
          })),
          providers: yield* Effect.forEach(
            providers.filter(
              (p) =>
                p.enabled &&
                p.installed &&
                p.status === "ready" &&
                p.auth.status !== "unauthenticated",
            ),
            (p) =>
              Effect.gen(function* () {
                const chromeReady =
                  deps.desktop &&
                  p.driver === "claudeAgent" &&
                  !!p.models[0] &&
                  (yield* deps
                    .chrome(r, { instanceId: p.instanceId, model: p.models[0].slug })
                    .pipe(Effect.orElseSucceed(() => false)));
                return {
                  ...capabilities(p),
                  chromeReady,
                  instanceId: p.instanceId,
                  driver: p.driver,
                  models: p.models.slice(0, 25).map((x) => x.slug),
                };
              }),
          ),
        };
      yield* Effect.try({
        try: () =>
          validate(r, request.input.action).forEach((d) =>
            validateModels(d, providers, deps.desktop),
          ),
        catch: invalid,
      });
      return yield* store.stage(r, request.input, owned.id, owned.turn);
    }).pipe(
      Effect.mapError(
        (e) =>
          new ThreadToolError({
            message:
              e.constructor === Error || e instanceof CoordinatorError
                ? e.message
                : "Could not authorize the coordinator request.",
          }),
      ),
    );
  const get = (thread: ThreadId) =>
    Effect.gen(function* () {
      const run = yield* store.find(thread);
      if (run) return run;
      const workflow = coordinatedWorkflow(yield* host.readSnapshot, thread);
      return workflow ? yield* store.find(thread, workflow.id) : null;
    });
  const drain = Effect.gen(function* () {
    draining = true;
    while (workers.size) yield* Effect.sleep("10 millis");
  });
  // Derive attention from the same committed state as the checkpoint, including after reconnect.
  const attention = sql<{
    thread_id: ThreadId;
  }>`SELECT thread_id FROM thread_orchestrator_runs r WHERE active=1 AND
    (status='awaiting_user' OR (status='paused' AND json_extract(state_json,'$.run.reason') IS NOT 'Paused by user.')
     OR EXISTS(SELECT 1 FROM thread_orchestrator_tasks t WHERE t.run_id=r.id AND t.status='blocked'))`.pipe(
    Effect.map((rows) => rows.map((row) => row.thread_id)),
  );
  // A completed run still owns its sidebar links. Workflow stages are already
  // grouped by their workflow, and follow-ups may reuse the same thread.
  const sidebar = sql.withTransaction(
    Effect.gen(function* () {
      const children = yield* sql<CoordinatorSidebar["children"][number]>`
      SELECT DISTINCT r.thread_id AS parentId,
        CASE WHEN t.workflow_id IS NULL THEN t.thread_id END AS threadId,
        t.workflow_id AS workflowId
      FROM thread_orchestrator_tasks t JOIN thread_orchestrator_runs r ON r.id=t.run_id
      WHERE t.workflow_id IS NOT NULL OR t.thread_id IS NOT NULL`;
      return { attention: yield* attention, children };
    }),
  );
  return { start, begin, mutate, tool, get, drain, attention, sidebar };
}
