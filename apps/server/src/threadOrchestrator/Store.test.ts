import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { CoordinatorRun, CoordinatorDecision, ThreadId } from "@t3tools/contracts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { makeStore } from "./Store.ts";
import { linkRecovery, ownsWorkflowStage } from "./gate.ts";
import { account, extend, next, reserve, validate } from "./decisions.ts";
import { assertScheduledThreadPurgeable } from "../storage/threadPurgePolicy.ts";

const model = { model: "test", instanceId: "codex" };
const run = Schema.decodeUnknownSync(CoordinatorRun)({
  runId: "run",
  revision: 0,
  threadId: "parent",
  parentTitle: "Example",
  projectId: "p",
  checkout: "/repo",
  goal: "Find bugs",
  model,
  status: "deciding",
  generation: 1,
  limits: { tasks: 12, turns: 12, hours: 2 },
  turns: 1,
  activeMs: 0,
  updatedAt: 1,
  decisions: [],
  tasks: [],
});
const research = { kind: "research", title: "Audit", prompt: "Check navigation", model };
const decision = Schema.decodeUnknownSync(CoordinatorDecision)({
  requestId: "decision",
  generation: 1,
  action: {
    kind: "delegate",
    rationale: "Investigate",
    tasks: [research, { ...research, prompt: "Check tests" }],
  },
});
it.layer(SqlitePersistenceMemory)("Coordinator store", (it) => {
  it.effect("invalidates an interrupted proposal and counts its replacement only once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = makeStore(sql);
      const r = {
        ...run,
        runId: "recovery",
        limits: { ...run.limits, turns: 2 },
        checkout: "/recovery",
        threadId: ThreadId.makeUnsafe("recovery-parent"),
      };
      yield* store.create(r, "recovery", "hash");
      yield* sql`INSERT INTO thread_orchestrator_submissions(command_id,run_id,generation,thread_id,message_id,command_json) VALUES('before','recovery',1,${r.threadId},'message','{}')`;
      yield* sql`INSERT INTO provider_turn_deliveries(delivery_id,thread_id,command_id,message_id,state,provider_turn_id,event_json,created_at,updated_at) VALUES('before',${r.threadId},'before','message','accepted','original','{}','now','now')`;
      yield* store.stage(r, decision, "before", "original");
      const successor = {
        threadId: r.threadId,
        commandId: "resume",
        message: { messageId: "message-2" },
      } as import("@t3tools/contracts").ThreadTurnStartCommand;
      yield* linkRecovery(sql, "original", successor);
      yield* linkRecovery(sql, "original", successor);
      assert.equal((yield* store.load(r.runId)).turns, 2);
      assert.isNull(yield* store.staged(r, "before", "original"));
      assert.isTrue(yield* Effect.isFailure(store.stage(r, decision, "before", "original")));
      yield* sql`INSERT INTO provider_turn_deliveries(delivery_id,thread_id,command_id,message_id,state,provider_turn_id,event_json,created_at,updated_at) VALUES('resume',${r.threadId},'resume','message-2','accepted','replacement','{}','now','now')`;
      yield* store.stage(r, { ...decision, requestId: "replacement" }, "resume", "replacement");
      assert.equal((yield* store.staged(r, "resume", "replacement"))?.requestId, "replacement");
      yield* linkRecovery(sql, "replacement", {
        ...successor,
        commandId: "over-limit",
        message: { messageId: "third-message" },
      } as unknown as typeof successor);
      const stopped = yield* store.load(r.runId);
      assert.equal(stopped.turns, 2);
      assert.equal(stopped.status, "paused");
      assert.isNull(yield* store.staged(r, "resume", "replacement"));
      assert.lengthOf(
        yield* sql`SELECT 1 FROM thread_orchestrator_submissions WHERE command_id='over-limit' AND fenced=1`,
        1,
      );
    }),
  );
  it.effect("serializes reservations, replays receipts and fences stale writes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = makeStore(sql);
      yield* store.create(run, "op", "a");
      assert.deepEqual(yield* store.create(run, "op", "a"), run);
      assert.isTrue(yield* Effect.isFailure(store.create(run, "op", "other")));
      assert.isTrue(
        yield* Effect.isFailure(
          store.create(
            { ...run, runId: "other", threadId: ThreadId.makeUnsafe("other") },
            "other",
            "other",
          ),
        ),
      );
      yield* sql`INSERT INTO thread_orchestrator_submissions(command_id,run_id,generation,thread_id,message_id,command_json) VALUES('decision-command','run',1,'parent','decision-message','{}')`;
      yield* sql`INSERT INTO provider_turn_deliveries(delivery_id,thread_id,command_id,message_id,state,provider_turn_id,event_json,created_at,updated_at) VALUES('decision-command','parent','decision-command','decision-message','accepted','decision-turn','{}','now','now')`;
      const propose = (input = decision) =>
        store.stage(run, input, "decision-command", "decision-turn");
      const first = yield* propose();
      assert.deepEqual(yield* propose(), first);
      assert.isTrue(yield* Effect.isFailure(propose({ ...decision, requestId: "new" })));
      let n = 0;
      const r = yield* store.save(reserve(run, decision.action, () => String(++n)));
      assert.isTrue(yield* Effect.isFailure(store.save(run)));
      assert.isTrue(yield* Effect.isFailure(propose()));
      assert.deepEqual(yield* store.find(r.tasks[0]!.threadId!), r);
      assert.isTrue(
        yield* Effect.isFailure(assertScheduledThreadPurgeable(sql, r.tasks[0]!.threadId!)),
      );
      const stage = ThreadId.makeUnsafe("reviewer");
      const workflow = yield* store.save({
        ...r,
        tasks: [
          {
            id: "plan",
            request: {
              kind: "planning",
              title: "Plan",
              requirement: "Compare",
              authors: [run.model, run.model],
              merge: run.model,
            },
            workflowId: "coordinated-plan",
            generation: r.generation,
            status: "dispatching",
            preview: "",
          },
        ],
      });
      assert.isTrue(yield* ownsWorkflowStage(sql, "coordinated-plan", stage));
      assert.isFalse(yield* ownsWorkflowStage(sql, "other", stage));
      const paused = yield* store.save({ ...workflow, status: "paused" });
      assert.isTrue(yield* ownsWorkflowStage(sql, "coordinated-plan", stage));
      const failed = { ...workflow.tasks[0]!, status: "failed" as const };
      const retry = { ...failed, id: "replay", retryOf: failed.id, status: "dispatching" as const };
      const replayed = yield* store.save({ ...paused, tasks: [failed, retry] });
      yield* store.save({ ...replayed, status: "stopped" });
      yield* sql`UPDATE provider_turn_deliveries SET state='ambiguous' WHERE command_id='decision-command'`;
      assert.isTrue(yield* Effect.isFailure(assertScheduledThreadPurgeable(sql, r.threadId)));
      yield* sql`UPDATE provider_turn_deliveries SET state='abandoned' WHERE command_id='decision-command'`;
      yield* assertScheduledThreadPurgeable(sql, r.threadId);
    }),
  );
});
it("rejects mixed batches, unavailable targets and excess authority", () => {
  assert.throws(() =>
    Schema.decodeUnknownSync(CoordinatorDecision)(
      {
        ...decision,
        action: { kind: "delegate", rationale: "r", tasks: [{ ...research, path: "/tmp" }] },
      },
      { onExcessProperty: "error" },
    ),
  );
  assert.throws(() =>
    validate(run, {
      kind: "delegate",
      rationale: "r",
      tasks: [{ kind: "retry", title: "retry", target: "unknown" }],
    }),
  );
  assert.throws(() =>
    validate(
      run,
      Schema.decodeUnknownSync(CoordinatorDecision)({
        ...decision,
        action: {
          kind: "delegate",
          rationale: "r",
          tasks: [research, { ...research, kind: "visual_exploration" }],
        },
      }).action,
    ),
  );
});
it("keeps the last successful patch after declined corrections and preserves workflow retry identity", () => {
  const target = {
    threadId: ThreadId.makeUnsafe("impl"),
    id: "i",
    generation: 1,
    status: "succeeded" as const,
    preview: "ok",
    evidence: { worktree: "/impl", sourceId: "1", hash: "hash" },
    request: {
      kind: "implementation" as const,
      title: "Implement",
      model: run.model,
      target: "plan",
    },
  };
  const correction = { kind: "follow_up" as const, target: "i", title: "Repair", prompt: "repair" };
  const declined = {
    ...target,
    status: "cancelled" as const,
    request: correction,
    evidence: undefined,
  };
  const r = { ...run, tasks: [target, { ...declined, id: "one" }, { ...declined, id: "two" }] };
  assert.equal(
    reserve(r, { kind: "delegate", rationale: "fix", tasks: [correction] }, () => "new").status,
    "dispatching",
  );
  assert.lengthOf(
    validate(r, {
      kind: "delegate",
      rationale: "review",
      tasks: [
        {
          kind: "code_review",
          target: "i",
          title: "Review",
          reviewers: [run.model, run.model],
          consolidation: run.model,
        },
      ],
    }),
    1,
  );
  const retried = reserve(
    { ...run, tasks: [{ ...target, status: "failed" }] },
    {
      kind: "delegate",
      rationale: "retry",
      tasks: [{ kind: "retry", title: "Retry", target: "i" }],
    },
    () => "retry",
  );
  assert.equal(retried.tasks[1]?.threadId, target.threadId);
  assert.equal(retried.tasks[1]?.retryOf, target.id);
});
it("counts reservations once and excludes overnight decisions", () => {
  assert.isAtMost(account(run, 86400000).activeMs, 75000);
  assert.equal(account({ ...run, status: "awaiting_user" }, 86400000).activeMs, 0);
  assert.equal(next({ ...run, turns: 12 }).status, "paused");
  assert.equal(
    reserve({ ...run, limits: { ...run.limits, tasks: 1 } }, decision.action, () => "x").status,
    "paused",
  );
  assert.deepEqual(extend({ ...run, limits: { tasks: 29, turns: 29, hours: 8 } }).limits, {
    tasks: 30,
    turns: 30,
    hours: 8,
  });
});
