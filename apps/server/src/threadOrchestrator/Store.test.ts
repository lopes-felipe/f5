import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { CoordinatorRun, CoordinatorDecision, ThreadId } from "@t3tools/contracts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { makeStore } from "./Store.ts";
import { ownsWorkflowStage } from "./gate.ts";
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
      const first = yield* store.stage(run, decision);
      assert.deepEqual(yield* store.stage(run, decision), first);
      assert.isTrue(yield* Effect.isFailure(store.stage(run, { ...decision, requestId: "new" })));
      let n = 0;
      const r = yield* store.save(reserve(run, decision.action, () => String(++n)));
      assert.isTrue(yield* Effect.isFailure(store.save(run)));
      assert.isTrue(yield* Effect.isFailure(store.stage(run, decision)));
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
      assert.isFalse(yield* ownsWorkflowStage(sql, "coordinated-plan", stage));
      yield* store.save({ ...paused, status: "stopped" });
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
it("counts reservations once and excludes overnight decisions", () => {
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
