import Migration0129 from "../../persistence/Migrations/134_BackgroundWorkEffort.ts";
import Migration0155 from "../../persistence/Migrations/155_BackgroundWorkNativeParentSession.ts";
import Migration0190 from "../../persistence/Migrations/190_WorkflowBackgroundWork.ts";
import { recoverRestartBackgroundWork } from "../../nextTurnQueue/restartMarkerCapture.ts";
import {
  EventId,
  ProviderInstanceId,
  RuntimeItemId,
  RuntimeTaskId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as SqliteClient from "../../persistence/NodeSqliteClient.ts";
import Migration0066 from "../../persistence/Migrations/066_ThreadBackgroundWork.ts";
import Migration0111 from "../../persistence/Migrations/111_ThreadBackgroundWorkIdentity.ts";
import {
  ProviderSessionDirectory,
  type ProviderSessionDirectoryShape,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import { ThreadBackgroundWork } from "../Services/ThreadBackgroundWork.ts";
import {
  GrokBackgroundTaskCompletions,
  buildGrokBackgroundTaskEvents,
  type GrokBackgroundTaskRecord,
} from "../../provider/acp/XAiBackgroundTasks.ts";
import { ThreadBackgroundWorkLive, transitionFromProviderEvent } from "./ThreadBackgroundWork.ts";

const threadId = ThreadId.makeUnsafe("background-thread");
const turnId = TurnId.makeUnsafe("background-turn");

const directory: ProviderSessionDirectoryShape = {
  removePendingImport: () => Effect.succeed(false),
  upsert: () => Effect.void,
  getProvider: () => Effect.succeed("claudeAgent"),
  getBinding: () =>
    Effect.succeed(
      Option.some({
        threadId,
        provider: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        adapterKey: "claudeAgent",
        launchFingerprint: "launch-fingerprint",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      }),
    ),
  listThreadIds: () => Effect.succeed([threadId]),
  listBindings: () => Effect.succeed([]),
  updateMcpStateIfCurrent: () => Effect.succeed(true),
  updateHistoryReconciliationIfCurrent: () => Effect.succeed(true),
  updateTerminalLifecycleIfCurrent: () => Effect.succeed(true),
  listBindingsByProject: () => Effect.succeed([]),
};

const testLayer = ThreadBackgroundWorkLive.pipe(
  Layer.provide(Layer.succeed(ProviderSessionDirectory, directory)),
  Layer.provideMerge(SqliteClient.layerMemory()),
);

const migrateBackgroundWork = Effect.gen(function* () {
  yield* Migration0066;
  yield* Migration0111;
  yield* Migration0129;
  yield* Migration0155;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS projection_planning_workflows (workflow_json TEXT, summary_json TEXT, deleted_at TEXT)`;
  yield* sql`CREATE TABLE IF NOT EXISTS thread_orchestrator_runs (id TEXT PRIMARY KEY, active INTEGER)`;
  yield* sql`CREATE TABLE IF NOT EXISTS thread_orchestrator_submissions (run_id TEXT,thread_id TEXT,fenced INTEGER)`;
  yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, latest_turn_id TEXT)`;
  yield* sql`CREATE TABLE IF NOT EXISTS provider_turn_deliveries (thread_id TEXT, command_id TEXT, provider_turn_id TEXT, state TEXT, created_at TEXT)`;
  yield* sql`CREATE TABLE IF NOT EXISTS provider_submission_provenance (thread_id TEXT, command_id TEXT, source TEXT)`;
  yield* sql`CREATE TABLE IF NOT EXISTS provider_terminal_events (thread_id TEXT, turn_id TEXT, event_type TEXT, applied_at TEXT)`;
  yield* sql`CREATE TABLE IF NOT EXISTS projection_turns (thread_id TEXT, turn_id TEXT, completed_at TEXT)`;
  yield* sql`CREATE TABLE IF NOT EXISTS provider_session_runtime (thread_id TEXT PRIMARY KEY, status TEXT, provider_instance_id TEXT, runtime_payload_json TEXT)`;
  yield* Migration0190;
});

function eventBase(index: number) {
  return {
    eventId: EventId.makeUnsafe(`background-event-${index}`),
    provider: "claudeAgent" as const,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    threadId,
    turnId,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  };
}

it("classifies inert, monitor, and workflow task starts", () => {
  const monitor = transitionFromProviderEvent({
    ...eventBase(1),
    type: "task.started",
    payload: { taskId: RuntimeTaskId.makeUnsafe("monitor-1"), taskType: "local_bash" },
  });
  const inert = transitionFromProviderEvent({
    ...eventBase(2),
    type: "task.started",
    payload: { taskId: RuntimeTaskId.makeUnsafe("plan-1"), taskType: "plan" },
  });
  const workflow = transitionFromProviderEvent({
    ...eventBase(3),
    type: "task.started",
    payload: { taskId: RuntimeTaskId.makeUnsafe("workflow-1"), taskType: "local_workflow" },
  });

  assert.equal(monitor?.classification, "monitoring");
  assert.equal(monitor?.status, "monitoring");
  assert.equal(inert?.classification, "inert");
  assert.equal(inert?.active, false);
  assert.equal(workflow?.classification, "working");
  assert.equal(workflow?.ownership, "workflow");
});

it("includes the full Claude command duration in the settled row", () => {
  const result = transitionFromProviderEvent({
    ...eventBase(2),
    type: "task.completed",
    payload: {
      taskId: RuntimeTaskId.makeUnsafe("shell"),
      status: "completed",
      summary: "Build finished",
      durationMs: 3300,
    },
  });
  assert.equal(result?.latestOutput, "Build finished · 3.3 s");
});

it.layer(testLayer)("ThreadBackgroundWork", (it) => {
  it.effect(
    "backfills synchronous, late, and active tasks using their actual provider and boundary",
    () =>
      Effect.gen(function* () {
        yield* migrateBackgroundWork;
        const sql = yield* SqlClient.SqlClient;
        const work = yield* ThreadBackgroundWork;
        const id = ThreadId.makeUnsafe("legacy-upgrade");
        yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
        yield* sql`INSERT INTO projection_threads (thread_id) VALUES (${id})`;
        const base = (i: number) => ({ ...eventBase(i), threadId: id, provider: "grok" as const });
        for (const item of ["sync", "late", "active"]) {
          const taskId = RuntimeTaskId.makeUnsafe(item);
          yield* work.recordProviderEvent({
            ...base(1),
            type: "task.started",
            payload: { taskId, taskType: "subagent" },
          });
          if (item !== "active")
            yield* work.recordProviderEvent({
              ...base(item === "sync" ? 2 : 4),
              type: "task.completed",
              payload: { taskId, status: "completed" },
            });
        }
        const workflow = JSON.stringify({
          implementation: { threadId: id, status: "implementing" },
        });
        yield* sql`INSERT INTO projection_planning_workflows VALUES (${workflow},${workflow},NULL)`;
        yield* sql`INSERT INTO projection_turns VALUES (${id},${turnId},${base(3).createdAt})`;
        yield* Migration0190;
        const { launches } = yield* work.readWorkflowWork(id, [turnId]);
        assert.equal(launches.length, 3);
        assert.isTrue(launches.every((l) => l.handling === "workflow"));
        assert.deepEqual(Object.fromEntries(launches.map((l) => [l.item, l.needsResult])), {
          sync: 0,
          late: 1,
          active: 1,
        });
        assert.deepEqual(yield* work.readWorkflowWork(id, []), { launches: [], continuations: [] });
        yield* sql`UPDATE projection_thread_background_work SET status='interrupted', active=0
          WHERE thread_id=${id} AND active=1`;
        const interrupted = (yield* work.readWorkflowWork(id, [turnId])).launches;
        assert.equal(interrupted.find((l) => l.item === "active")?.outcome, "interrupted");
        assert.equal(interrupted.find((l) => l.item === "sync")?.outcome, "completed");
      }),
  );
  for (const mode of ["exit", "restart", "retired"] as const) {
    it.effect(`recovers unfinished native launches on ${mode} without interrupting live work`, () =>
      Effect.gen(function* () {
        yield* migrateBackgroundWork;
        const sql = yield* SqlClient.SqlClient;
        const work = yield* ThreadBackgroundWork;
        const id = ThreadId.makeUnsafe(`native-${mode}`);
        yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
        yield* sql`INSERT INTO projection_threads (thread_id) VALUES (${id})`;
        const workflow = JSON.stringify({
          implementation: { threadId: id, status: "implementing", completion: { turns: [turnId] } },
        });
        yield* sql`INSERT INTO projection_planning_workflows VALUES (${workflow},${workflow},NULL)`;
        const base = (i: number) => ({ ...eventBase(i), threadId: id, sessionGeneration: 4 });
        const taskId = RuntimeTaskId.makeUnsafe("finished");
        for (const [i, item] of [taskId, RuntimeTaskId.makeUnsafe("running")].entries())
          yield* work.recordProviderEvent({
            ...base(i),
            type: "task.started",
            payload: { taskId: item, taskType: "shell", resultHandling: "native" },
          });
        yield* work.recordProviderEvent({
          ...base(3),
          type: "turn.completed",
          payload: { state: "completed" },
        });
        yield* work.recordProviderEvent({
          ...base(4),
          type: "task.completed",
          payload: { taskId, status: "completed" },
        });
        const read = work
          .readWorkflowWork(id, [turnId])
          .pipe(Effect.map(({ launches }) => launches.map((l) => l.outcome)));
        if (mode === "restart") {
          const recover = (live: boolean) =>
            recoverRestartBackgroundWork({
              bindings: [],
              liveThreadIds: new Set(live ? [id] : []),
              settings: { resumeActiveTurnsAfterRestart: false, projectSettingsOverrides: {} },
            });
          yield* recover(true);
          assert.deepEqual(yield* read, ["completed", "active"]);
          yield* recover(false);
        } else if (mode === "retired") {
          yield* sql`INSERT INTO provider_session_runtime (thread_id,status,runtime_payload_json)
            VALUES (${id}, 'running', '{"sessionGeneration":5}')`;
          const freshSince = "2026-01-02T00:00:00.000Z";
          yield* work.expireStale({ freshSince, expiredAt: freshSince });
          assert.deepEqual(yield* read, ["completed", "expired"]);
          return;
        } else {
          yield* work.recordProviderEvent({
            ...base(5),
            sessionGeneration: 3,
            type: "session.exited",
            payload: {},
          });
          assert.deepEqual(yield* read, ["completed", "active"]);
          yield* work.recordProviderEvent({
            ...eventBase(6),
            threadId: id,
            type: "session.exited",
            payload: {},
          });
        }
        assert.deepEqual(yield* read, ["interrupted", "interrupted"]);
      }),
    );
  }
  it.effect(
    "records the Grok launch before settlement and attributes its late ACK without an active turn",
    () =>
      Effect.gen(function* () {
        yield* migrateBackgroundWork;
        const sql = yield* SqlClient.SqlClient;
        const work = yield* ThreadBackgroundWork;
        const id = ThreadId.makeUnsafe("late-grok");
        yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
        yield* sql`INSERT INTO projection_threads (thread_id) VALUES (${id})`;
        const workflow = JSON.stringify({
          implementation: { threadId: id, status: "implementing" },
        });
        yield* sql`INSERT INTO projection_planning_workflows VALUES (${workflow},${workflow},NULL)`;
        const completions = new GrokBackgroundTaskCompletions();
        const tasks = new Map<string, GrokBackgroundTaskRecord>();
        const base = (i: number) => ({ ...eventBase(i), threadId: id, provider: "grok" as const });
        completions.observeTool("exec", turnId);
        completions.remember(
          { sessionId: "session", update: { task_id: "render", tool_call_id: "exec" } },
          undefined,
          tasks,
        );
        const [start] = completions.reserveUnacknowledged(tasks);
        assert.isDefined(start);
        yield* work.recordProviderEvent({ ...base(1), ...start });
        yield* work.recordProviderEvent({
          ...base(2),
          type: "turn.completed",
          payload: { state: "completed" },
        });
        const read = work.readWorkflowWork(id, [turnId]);
        assert.equal((yield* read).launches[0]?.outcome, "active");
        const ack = buildGrokBackgroundTaskEvents({
          tasks,
          completions,
          toolCallId: "exec",
          toolCallKind: "execute",
          rawOutput: { type: "BackgroundTaskStarted", task_id: "render" },
          toolCallStatus: "completed",
          rawInput: {},
        });
        let i = 3;
        for (const event of [...ack, ...completions.drain(tasks)]) {
          assert.equal(event.turnId, turnId);
          yield* work.recordProviderEvent({ ...base(i++), ...event });
        }
        const { launches } = yield* read;
        assert.lengthOf(launches, 1);
        assert.equal(launches[0]?.outcome, "completed");
        assert.equal(launches[0]?.needsResult, 1);
        assert.equal(launches[0]?.phase, "shell");
      }),
  );
  it.effect("retains distinct same-turn delegations and freezes result visibility at resume", () =>
    Effect.gen(function* () {
      yield* migrateBackgroundWork;
      const sql = yield* SqlClient.SqlClient;
      const work = yield* ThreadBackgroundWork;
      const id = ThreadId.makeUnsafe("reactivated");
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT INTO projection_threads (thread_id) VALUES (${id})`;
      const workflow = JSON.stringify({ implementation: { threadId: id, status: "implementing" } });
      yield* sql`INSERT INTO projection_planning_workflows VALUES (${workflow},${workflow},NULL)`;
      const delegate = (n: number, kind: "started" | "completed" | "interacted") =>
        work.recordProviderEvent({
          ...eventBase(n),
          threadId: id,
          provider: "codex",
          type: "subagent.activity",
          payload: { kind, agentThreadId: "child", agentPath: "/root/worker" },
        });
      yield* delegate(1, "started");
      yield* delegate(2, "completed");
      yield* delegate(3, "interacted");
      yield* delegate(3, "interacted");
      const read = work.readWorkflowWork(id, [turnId]);
      assert.deepEqual(
        (yield* read).launches.map((l) => l.outcome),
        ["completed", "active"],
      );
      yield* work.recordProviderEvent({
        ...eventBase(4),
        threadId: id,
        type: "turn.completed",
        payload: { state: "completed" },
      });
      const resume = TurnId.makeUnsafe("resume");
      const started = work.recordProviderEvent({
        ...eventBase(5),
        threadId: id,
        turnId: resume,
        type: "turn.started",
        payload: {},
      });
      yield* started;
      yield* delegate(6, "completed");
      yield* started;
      const [row] =
        yield* sql`SELECT available_results FROM workflow_background_turns WHERE thread_id=${id} AND turn_id=${resume}`;
      assert.equal(row?.available_results, "[]");
      assert.deepEqual(
        (yield* read).launches.map((l) => l.needsResult),
        [0, 1],
      );
    }),
  );
  it.effect("protects silent human follow-up work only while its provider is live", () =>
    Effect.gen(function* () {
      yield* migrateBackgroundWork;
      const sql = yield* SqlClient.SqlClient;
      const work = yield* ThreadBackgroundWork;
      const id = ThreadId.makeUnsafe("follow-up-thread");
      const followup = TurnId.makeUnsafe("human-edit");
      const workflow = JSON.stringify({
        implementation: { threadId: id, status: "implementing", completion: { turns: [turnId] } },
      });
      yield* sql`INSERT INTO projection_planning_workflows VALUES (${workflow},${workflow},NULL)`;
      yield* sql`INSERT INTO projection_threads (thread_id,latest_turn_id) VALUES (${id},'later')`;
      yield* sql`INSERT INTO provider_turn_deliveries VALUES (${id},'edit',${followup},'accepted',NULL)`;
      yield* sql`INSERT INTO provider_submission_provenance VALUES (${id},'edit','human')`;
      for (const turn of [turnId, followup]) {
        yield* sql`INSERT INTO workflow_background_turns(thread_id,turn_id) VALUES (${id},${turn})`;
      }
      yield* work.recordProviderEvent({
        ...eventBase(1),
        threadId: id,
        turnId: followup,
        type: "task.started",
        payload: { taskType: "shell", taskId: RuntimeTaskId.makeUnsafe("build") },
      });
      const freshSince = "2026-01-02T00:00:00.000Z";
      const expire = work.expireStale({ freshSince, expiredAt: freshSince });
      const read = work.readWorkflowWork(id, [followup]);
      yield* expire;
      assert.equal((yield* read).launches[0]?.outcome, "active");
      yield* sql`INSERT INTO provider_session_runtime (thread_id,status) VALUES (${id},'stopped')`;
      yield* expire;
      assert.equal((yield* read).launches[0]?.outcome, "expired");
    }),
  );
  it.effect(
    "keeps silent shell work and its native result consumer independent of Agents dismissal",
    () =>
      Effect.gen(function* () {
        yield* migrateBackgroundWork;
        const sql = yield* SqlClient.SqlClient;
        const work = yield* ThreadBackgroundWork;
        const id = ThreadId.makeUnsafe("render-thread");
        yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
        yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${id})`;
        const taskId = RuntimeTaskId.makeUnsafe("render-process");
        const workflow = JSON.stringify({
          implementation: { threadId: id, status: "implementing", completion: { turns: [turnId] } },
        });
        yield* sql`INSERT INTO projection_planning_workflows VALUES (${workflow},${workflow},NULL)`;
        const base = (i: number) => ({ ...eventBase(i), threadId: id, sessionGeneration: 4 });
        const start = {
          type: "task.started" as const,
          payload: { taskType: "local_bash", taskId, resultHandling: "native" as const },
        };
        yield* work.recordProviderEvent({ ...base(1), ...start });
        yield* work.recordProviderEvent({
          ...base(2),
          type: "turn.completed",
          payload: { state: "completed" },
        });
        const freshSince = "2026-01-02T00:00:00.000Z";
        yield* work.expireStale({ freshSince, expiredAt: freshSince });
        assert.isTrue((yield* work.listProtectedThreadIds({ freshSince })).has(id));
        const read = work.readWorkflowWork(id, [turnId]);
        assert.equal((yield* read).launches[0]?.outcome, "active");
        const consumer = TurnId.makeUnsafe("result-turn");
        yield* work.recordProviderEvent({
          ...base(3),
          turnId: consumer,
          type: "task.completed",
          payload: { taskId, status: "completed" },
        });
        yield* work.dismiss({ threadId: id, workItemIds: [taskId] });
        yield* work.recordProviderEvent({ ...base(4), ...start });
        yield* work.recordProviderEvent({
          ...base(5),
          type: "task.progress",
          payload: { taskId, description: "late" },
        });
        const settled = (yield* read).launches;
        assert.lengthOf(settled, 1);
        assert.equal(settled[0]?.outcome, "completed");
        assert.equal(settled[0]?.consumer, null);
        assert.equal(settled[0]?.needsResult, 1);
        yield* work.recordProviderEvent({
          ...base(6),
          turnId: consumer,
          type: "turn.started",
          payload: { backgroundResults: [taskId] },
        });
        assert.equal((yield* read).launches[0]?.consumer, consumer);
        yield* work.recordProviderEvent({ ...base(7), turnId: consumer, ...start });
        assert.equal((yield* work.readWorkflowWork(id, [consumer])).launches[0]?.outcome, "active");
        assert.equal((yield* read).launches[0]?.outcome, "completed");
        yield* work.recordProviderEvent({
          ...base(8),
          type: "task.completed",
          payload: { taskId: RuntimeTaskId.makeUnsafe("early"), status: "failed" },
        });
        yield* work.recordProviderEvent({
          ...base(9),
          type: "task.started",
          payload: { taskId: RuntimeTaskId.makeUnsafe("early") },
        });
        assert.equal((yield* read).launches[1]?.outcome, "failed");
      }),
  );
  it.effect("preserves native session identity and reads dismissed owned rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;
      const work = yield* ThreadBackgroundWork;
      const taskId = RuntimeTaskId.makeUnsafe("identity-agent");
      yield* work.recordProviderEvent({
        ...eventBase(1),
        type: "task.started",
        payload: { taskId, nativeParentSessionId: "original-session" },
      });
      const { turnId: originalTurn, ...unattributed } = eventBase(2);
      yield* work.recordProviderEvent({
        ...unattributed,
        type: "task.started",
        payload: { taskId },
      });
      assert.equal((yield* work.getThreadSnapshot(threadId)).entries[0]?.turnId, originalTurn);
      yield* work.recordProviderEvent({
        ...eventBase(3),
        type: "task.completed",
        payload: { taskId, status: "completed" },
      });
      yield* work.dismiss({ threadId, workItemIds: [taskId] });
      const owned = yield* work.getOwnedEntries({ threadId, workItemIds: [taskId, "foreign"] });
      assert.equal(owned.length, 1);
      assert.equal(owned[0]?.nativeParentSessionId, "original-session");
      assert.equal((yield* work.getThreadSnapshot(threadId)).entries.length, 0);
      yield* sql`UPDATE projection_threads SET deleted_at='2026-01-01T00:00:05.000Z' WHERE thread_id=${threadId}`;
      assert.equal((yield* work.getOwnedEntries({ threadId, workItemIds: [taskId] })).length, 0);
      assert.equal(
        (yield* work.getOwnedEntries({
          threadId: ThreadId.makeUnsafe("other"),
          workItemIds: [taskId],
        })).length,
        0,
      );
    }),
  );
  it.effect("persists liveness, bounds output, and expires stale work", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;

      const work = yield* ThreadBackgroundWork;
      const taskId = RuntimeTaskId.makeUnsafe("monitor-1");
      yield* work.recordProviderEvent({
        ...eventBase(1),
        type: "task.started",
        payload: { taskId, taskType: "local_bash", description: "Watching logs" },
      });

      let snapshot = yield* work.getSnapshot;
      assert.equal(snapshot.entries.length, 1);
      assert.equal(snapshot.entries[0]?.classification, "monitoring");
      assert.equal(snapshot.entries[0]?.active, true);
      assert.match(snapshot.entries[0]?.providerSessionIdentity ?? "", /launch-fingerprint/);

      yield* work.recordProviderEvent({
        ...eventBase(2),
        type: "task.progress",
        payload: {
          taskId,
          description: "x".repeat(20_000),
          lastToolName: "tail",
        },
      });
      snapshot = yield* work.getSnapshot;
      assert.equal(snapshot.entries[0]?.classification, "monitoring");
      assert.equal(snapshot.entries[0]?.outputTruncated, true);
      assert.equal(
        Buffer.byteLength(snapshot.entries[0]?.latestOutput ?? "", "utf8") <= 8 * 1024,
        true,
      );

      const protectedBefore = yield* work.listProtectedThreadIds({
        freshSince: "2026-01-01T00:00:00.000Z",
      });
      assert.equal(protectedBefore.has(threadId), true);
      yield* work.expireStale({
        freshSince: "2026-01-01T00:00:03.000Z",
        expiredAt: "2026-01-01T00:00:04.000Z",
      });

      const protectedAfter = yield* work.listProtectedThreadIds({
        freshSince: "2026-01-01T00:00:03.000Z",
      });
      assert.equal(protectedAfter.has(threadId), false);
      snapshot = yield* work.getSnapshot;
      assert.equal(snapshot.entries[0]?.active, false);
      assert.equal(snapshot.entries[0]?.status, "stopped");
    }),
  );

  it.effect(
    "persists subagent completion and clears protection despite duplicate notifications",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
        yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
        yield* migrateBackgroundWork;
        yield* sql`DELETE FROM projection_thread_background_work`;
        const work = yield* ThreadBackgroundWork;
        yield* work.recordProviderEvent({
          ...eventBase(1),
          provider: "codex",
          type: "subagent.activity",
          payload: { kind: "started", agentThreadId: "agent-1", agentPath: "/root/reviewer" },
        });
        const freshSince = "2026-01-01T00:00:00.000Z";
        assert.equal((yield* work.listProtectedThreadIds({ freshSince })).has(threadId), true);
        for (const index of [2, 3]) {
          yield* work.recordProviderEvent({
            ...eventBase(index),
            provider: "codex",
            type: "subagent.activity",
            payload: { kind: "completed", agentThreadId: "agent-1", agentPath: "/root/reviewer" },
          });
          const snapshot = yield* work.getSnapshot;
          assert.equal(snapshot.entries.length, 1);
          assert.equal(snapshot.entries[0]?.status, "completed");
          assert.equal(snapshot.entries[0]?.active, false);
          assert.equal(snapshot.entries[0]?.ownership, "direct-subagent");
          assert.equal((yield* work.listProtectedThreadIds({ freshSince })).has(threadId), false);
          const rows =
            yield* sql`SELECT status, active, completed_at FROM projection_thread_background_work`;
          assert.equal(rows[0]?.status, "completed");
          assert.equal(rows[0]?.active, 0);
          assert.equal(rows[0]?.completed_at, eventBase(2).createdAt);
        }

        yield* work.recordProviderEvent({
          ...eventBase(4),
          provider: "codex",
          type: "subagent.activity",
          payload: { kind: "interacted", agentThreadId: "agent-1", agentPath: "/root/reviewer" },
        });
        const reactivated = yield* work.getSnapshot;
        assert.equal(reactivated.entries[0]?.status, "running");
        assert.equal(reactivated.entries[0]?.active, true);
        assert.equal(reactivated.entries[0]?.completedAt, null);
        assert.equal((yield* work.listProtectedThreadIds({ freshSince })).has(threadId), true);

        yield* work.recordProviderEvent({
          ...eventBase(5),
          provider: "codex",
          type: "subagent.activity",
          payload: { kind: "completed", agentThreadId: "agent-1", agentPath: "/root/reviewer" },
        });
        const completedAgain = yield* work.getSnapshot;
        assert.equal(completedAgain.entries[0]?.completedAt, eventBase(5).createdAt);
        assert.equal(completedAgain.entries[0]?.active, false);
        assert.equal((yield* work.listProtectedThreadIds({ freshSince })).has(threadId), false);
      }),
  );

  it.effect("keeps an explicit send distinct from a superseded native consumer", () =>
    Effect.gen(function* () {
      yield* migrateBackgroundWork;
      const sql = yield* SqlClient.SqlClient;
      const work = yield* ThreadBackgroundWork;
      const id = ThreadId.makeUnsafe("consumer-types");
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT INTO projection_threads (thread_id) VALUES (${id})`;
      const workflow = JSON.stringify({ implementation: { threadId: id, status: "implementing" } });
      yield* sql`INSERT INTO projection_planning_workflows VALUES (${workflow},${workflow},NULL)`;
      const base = (n: number) => ({ ...eventBase(n), threadId: id });
      const explicit = TurnId.makeUnsafe("question");
      const native = TurnId.makeUnsafe("wake");
      for (const [i, item] of ["a", "b"].entries()) {
        const taskId = RuntimeTaskId.makeUnsafe(item);
        yield* work.recordProviderEvent({
          ...base(i * 2),
          type: "task.started",
          payload: { taskId, taskType: "shell", resultHandling: "native" },
        });
        yield* work.recordProviderEvent({
          ...base(i * 2 + 1),
          type: "task.completed",
          payload: { taskId, status: "completed", disposition: "unobserved" },
        });
      }
      yield* work.recordProviderEvent({
        ...base(4),
        turnId: explicit,
        type: "turn.started",
        payload: {},
      });
      yield* work.recordProviderEvent({
        ...base(5),
        turnId: explicit,
        type: "turn.completed",
        payload: { state: "completed", resultTurn: "explicit", backgroundResults: ["a"] },
      });
      yield* work.recordProviderEvent({
        ...base(6),
        turnId: native,
        type: "turn.started",
        payload: { backgroundResults: ["b"] },
      });
      const read = work.readWorkflowWork(id, [turnId]);
      const [a, b] = (yield* read).launches;
      assert.equal(a?.consumer, explicit);
      assert.equal(a?.handling, "workflow");
      assert.isBelow(a!.consumerOrder!, b!.consumerOrder!);
      yield* work.recordProviderEvent({
        ...base(7),
        turnId: native,
        type: "turn.completed",
        payload: { state: "completed", resultTurn: "superseded" },
      });
      const closed = (yield* read).launches[1]!;
      assert.equal(closed.consumer, null);
      assert.equal(closed.outcome, "interrupted");
    }),
  );

  it.effect("keeps terminal-only launches visible to a later verified repair", () =>
    Effect.gen(function* () {
      yield* migrateBackgroundWork;
      const sql = yield* SqlClient.SqlClient;
      const work = yield* ThreadBackgroundWork;
      const id = ThreadId.makeUnsafe("missing-start");
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT INTO projection_threads (thread_id) VALUES (${id})`;
      const workflow = JSON.stringify({ implementation: { threadId: id, status: "implementing" } });
      yield* sql`INSERT INTO projection_planning_workflows VALUES (${workflow},${workflow},NULL)`;
      yield* work.recordProviderEvent({
        ...eventBase(1),
        threadId: id,
        type: "task.completed",
        payload: { taskId: RuntimeTaskId.makeUnsafe("unknown"), status: "completed" },
      });
      const launch = (yield* work.readWorkflowWork(id, [turnId])).launches[0]!;
      assert.equal(launch.started, 0);
      assert.equal(launch.needsResult, 1);
      yield* work.recordProviderEvent({
        ...eventBase(2),
        threadId: id,
        type: "turn.started",
        turnId: TurnId.makeUnsafe("inspect"),
        payload: {},
      });
      const [snapshot] =
        yield* sql`SELECT available_results FROM workflow_background_turns WHERE thread_id=${id}`;
      assert.equal(snapshot?.available_results, JSON.stringify([launch.id]));
    }),
  );

  it.effect("records completion without an earlier start as inactive and unprotected", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;
      const work = yield* ThreadBackgroundWork;
      yield* work.recordProviderEvent({
        ...eventBase(1),
        provider: "codex",
        type: "subagent.activity",
        payload: { kind: "completed", agentThreadId: "agent-1", agentPath: "/root/reviewer" },
      });
      const snapshot = yield* work.getSnapshot;
      assert.equal(snapshot.entries.length, 1);
      assert.equal(snapshot.entries[0]?.status, "completed");
      assert.equal(snapshot.entries[0]?.active, false);
      assert.equal(snapshot.entries[0]?.completedAt, eventBase(1).createdAt);
      const protectedThreads = yield* work.listProtectedThreadIds({
        freshSince: "2026-01-01T00:00:00.000Z",
      });
      assert.equal(protectedThreads.has(threadId), false);
    }),
  );

  it.effect("marks all active work terminal when its provider session exits", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;

      const work = yield* ThreadBackgroundWork;
      yield* work.recordProviderEvent({
        ...eventBase(1),
        type: "subagent.activity",
        payload: { kind: "started", agentThreadId: "agent-1", agentPath: "root/agent-1" },
      });
      yield* work.recordProviderEvent({
        ...eventBase(2),
        type: "session.exited",
        payload: { reason: "provider stopped" },
      });

      const snapshot = yield* work.getSnapshot;
      assert.equal(snapshot.entries[0]?.active, false);
      assert.equal(snapshot.entries[0]?.status, "stopped");
    }),
  );

  it.effect("ignores progress when its task start was never stored", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;
      const work = yield* ThreadBackgroundWork;
      yield* work.recordProviderEvent({
        ...eventBase(1),
        type: "task.progress",
        payload: {
          taskId: RuntimeTaskId.makeUnsafe("never-started"),
          description: "Late heartbeat",
        },
      });
      assert.equal((yield* work.getSnapshot).entries.length, 0);
    }),
  );

  it.effect("keeps inert work inactive when a progress event follows its start", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;

      const work = yield* ThreadBackgroundWork;
      const taskId = RuntimeTaskId.makeUnsafe("plan-1");
      yield* work.recordProviderEvent({
        ...eventBase(1),
        type: "task.started",
        payload: { taskId, taskType: "plan" },
      });
      yield* work.recordProviderEvent({
        ...eventBase(2),
        type: "task.progress",
        payload: { taskId, description: "Drafting a plan" },
      });

      const snapshot = yield* work.getSnapshot;
      assert.equal(snapshot.entries[0]?.classification, "inert");
      assert.equal(snapshot.entries[0]?.active, false);
      assert.equal(snapshot.entries[0]?.status, "idle");
    }),
  );

  it.effect("does not let delayed progress reactivate completed work", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;

      const work = yield* ThreadBackgroundWork;
      const taskId = RuntimeTaskId.makeUnsafe("out-of-order-task");
      yield* work.recordProviderEvent({
        ...eventBase(1),
        type: "task.started",
        payload: { taskId, taskType: "agent" },
      });
      yield* work.recordProviderEvent({
        ...eventBase(3),
        type: "task.completed",
        payload: { taskId, status: "completed", summary: "Done" },
      });
      for (const timestamp of [2, 4]) {
        yield* work.recordProviderEvent({
          ...eventBase(timestamp),
          type: "task.progress",
          payload: { taskId, description: "Delayed progress" },
        });
      }

      const entry = (yield* work.getSnapshot).entries[0];
      assert.equal(entry?.status, "completed");
      assert.equal(entry?.active, false);
      assert.equal(entry?.latestOutput, "Done");
      assert.equal(entry?.updatedAt, eventBase(3).createdAt);
    }),
  );

  it.effect("bounds snapshots and periodically prunes ordinary chat history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;

      const work = yield* ThreadBackgroundWork;
      for (let index = 0; index < 300; index += 1) {
        yield* work.recordProviderEvent({
          ...eventBase(index),
          type: "task.started",
          payload: { taskId: RuntimeTaskId.makeUnsafe(`task-${index}`), taskType: "agent" },
        });
      }

      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM projection_thread_background_work
        WHERE thread_id = ${threadId}
      `;
      assert.ok((rows[0]?.count ?? Number.POSITIVE_INFINITY) <= 299);
      assert.equal((yield* work.getSnapshot).entries.length, 200);
    }),
  );

  it.effect("keeps title, kind and type stable while progress reports the last tool", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;

      const work = yield* ThreadBackgroundWork;
      const shellId = RuntimeTaskId.makeUnsafe("shell-1");
      const agentId = RuntimeTaskId.makeUnsafe("agent-1");
      yield* work.recordProviderEvent({
        ...eventBase(1),
        type: "task.started",
        payload: { taskId: shellId, taskType: "local_bash", description: "Run browser suite" },
      });
      yield* work.recordProviderEvent({
        ...eventBase(2),
        type: "task.started",
        payload: { taskId: agentId, taskType: "local_agent", description: "Review the diff" },
      });
      yield* work.recordProviderEvent({
        ...eventBase(3),
        type: "task.progress",
        payload: { taskId: agentId, description: "Reading files", lastToolName: "Read" },
      });

      const entries = (yield* work.getSnapshot).entries;
      const shell = entries.find((entry) => entry.workItemId === shellId);
      const agent = entries.find((entry) => entry.workItemId === agentId);
      assert.equal(shell?.kind, "shell");
      assert.equal(shell?.title, "Run browser suite");
      assert.equal(agent?.kind, "agent");
      assert.equal(agent?.title, "Review the diff");
      assert.equal(agent?.phase, "local_agent");
      assert.equal(agent?.lastTool, "Read");
      assert.equal(agent?.latestOutput, "Reading files");
    }),
  );

  it.effect("records title and prompt from collaboration tool calls", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;

      const work = yield* ThreadBackgroundWork;
      const itemId = RuntimeItemId.makeUnsafe("tool-use-1");
      yield* work.recordProviderEvent({
        ...eventBase(1),
        itemId,
        type: "item.started",
        payload: {
          itemType: "collab_agent_tool_call",
          data: {
            input: {
              description: "Explore the agents panel",
              prompt: "Find every consumer of the agents snapshot.",
              subagent_type: "Explore",
            },
          },
        },
      });
      yield* work.recordProviderEvent({
        ...eventBase(2),
        itemId,
        type: "item.updated",
        payload: {
          itemType: "collab_agent_tool_call",
          data: { input: { description: "A later description" } },
        },
      });

      const entry = (yield* work.getThreadSnapshot(threadId)).entries[0];
      assert.equal(entry?.kind, "agent");
      assert.equal(entry?.title, "Explore the agents panel");
      assert.equal(entry?.prompt, "Find every consumer of the agents snapshot.");
      assert.equal(entry?.phase, "Explore");

      // Global snapshots are pushed to every client and leave the prompt out.
      const global = (yield* work.getSnapshot).entries[0];
      assert.equal(global?.title, "Explore the agents panel");
      assert.equal(global?.prompt, null);
    }),
  );

  it.effect("only stores real descriptions as titles", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;

      const work = yield* ThreadBackgroundWork;
      const itemId = RuntimeItemId.makeUnsafe("tool-use-typed");
      // The first event knows the type but not the description yet.
      yield* work.recordProviderEvent({
        ...eventBase(1),
        itemId,
        type: "item.started",
        payload: {
          itemType: "collab_agent_tool_call",
          data: { input: { subagent_type: "Explore" } },
        },
      });
      yield* work.recordProviderEvent({
        ...eventBase(2),
        itemId,
        type: "item.updated",
        payload: {
          itemType: "collab_agent_tool_call",
          data: { input: { description: "Map the agents panel" } },
        },
      });
      yield* work.recordProviderEvent({
        ...eventBase(3),
        type: "subagent.activity",
        payload: { kind: "started", agentThreadId: "agent-thread-1", agentPath: "/root/explorer" },
      });

      const entries = (yield* work.getSnapshot).entries;
      const collab = entries.find((entry) => entry.workItemId === itemId);
      const subagent = entries.find((entry) => entry.workItemId === "subagent:agent-thread-1");
      assert.equal(collab?.title, "Map the agents panel");
      assert.equal(collab?.phase, "Explore");
      // The path stays the type; the client derives a fallback name from it.
      assert.equal(subagent?.title, null);
      assert.equal(subagent?.phase, "/root/explorer");
    }),
  );

  it.effect("dismisses only settled work and restores it when it becomes active", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const otherThreadId = ThreadId.makeUnsafe("background-thread-other");
      yield* sql`CREATE TABLE IF NOT EXISTS projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${otherThreadId})`;
      yield* migrateBackgroundWork;
      yield* sql`DELETE FROM projection_thread_background_work`;

      const work = yield* ThreadBackgroundWork;
      const start = (index: number, taskId: string, thread = threadId) =>
        work.recordProviderEvent({
          ...eventBase(index),
          threadId: thread,
          type: "task.started",
          payload: { taskId: RuntimeTaskId.makeUnsafe(taskId), taskType: "local_agent" },
        });
      const complete = (index: number, taskId: string, thread = threadId) =>
        work.recordProviderEvent({
          ...eventBase(index),
          threadId: thread,
          type: "task.completed",
          payload: { taskId: RuntimeTaskId.makeUnsafe(taskId), status: "completed" },
        });
      const ids = (entries: ReadonlyArray<{ readonly workItemId: string }>) =>
        entries.map((entry) => entry.workItemId).toSorted();

      yield* start(1, "live");
      yield* start(2, "done-a");
      yield* complete(3, "done-a");
      yield* start(4, "done-b");
      yield* complete(5, "done-b");
      yield* start(6, "other-done", otherThreadId);
      yield* complete(7, "other-done", otherThreadId);

      assert.deepStrictEqual(ids((yield* work.getThreadSnapshot(threadId)).entries), [
        "done-a",
        "done-b",
        "live",
      ]);

      // Specific ids: the active one is ignored.
      const specific = yield* work.dismiss({ threadId, workItemIds: ["done-a", "live"] });
      assert.equal(specific.dismissedCount, 1);
      assert.deepStrictEqual(ids((yield* work.getThreadSnapshot(threadId)).entries), [
        "done-b",
        "live",
      ]);

      // Thread scope: other threads stay visible.
      const thread = yield* work.dismiss({ threadId });
      assert.equal(thread.dismissedCount, 1);
      assert.deepStrictEqual(ids((yield* work.getThreadSnapshot(threadId)).entries), ["live"]);
      assert.deepStrictEqual(ids((yield* work.getSnapshot).entries), ["live", "other-done"]);

      // Global scope.
      const global = yield* work.dismiss({});
      assert.equal(global.dismissedCount, 1);
      assert.deepStrictEqual(ids((yield* work.getSnapshot).entries), ["live"]);

      // A dismissed task that becomes active again reappears.
      yield* start(8, "done-a");
      assert.deepStrictEqual(ids((yield* work.getThreadSnapshot(threadId)).entries), [
        "done-a",
        "live",
      ]);
    }),
  );
});

it("persists distinct work identities for successive native task runs", () => {
  const first = transitionFromProviderEvent({
    ...eventBase(1),
    type: "task.started",
    payload: { taskId: RuntimeTaskId.makeUnsafe("task-1"), runId: "run-1", taskType: "local_bash" },
  });
  const second = transitionFromProviderEvent({
    ...eventBase(2),
    type: "task.started",
    payload: { taskId: RuntimeTaskId.makeUnsafe("task-1"), runId: "run-2", taskType: "local_bash" },
  });
  assert.equal(first?.workItemId, "task-1::run:run-1");
  assert.equal(second?.workItemId, "task-1::run:run-2");
});

it.effect(
  "persists each agent's effort through heartbeats and clears an unsupported model's effort",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrateBackgroundWork;
      yield* sql`INSERT OR REPLACE INTO projection_threads (thread_id) VALUES (${threadId})`;
      const work = yield* ThreadBackgroundWork;
      const taskId = RuntimeTaskId.make("own-effort");
      yield* work.recordProviderEvent({
        ...eventBase(1),
        type: "task.started",
        payload: { taskId, taskType: "local_agent", model: "claude-sonnet-4-6", effort: "low" },
      });
      yield* work.recordProviderEvent({
        ...eventBase(2),
        type: "task.progress",
        payload: { taskId, description: "Still reviewing" },
      });
      const retained = (yield* work.getSnapshot).entries.find(
        (entry) => entry.workItemId === taskId,
      )!;
      assert.equal(retained.model, "claude-sonnet-4-6");
      assert.equal(retained.effort, "low");
      yield* work.recordProviderEvent({
        ...eventBase(3),
        type: "task.progress",
        payload: {
          taskId,
          description: "Actual model reported",
          model: "claude-haiku-4-5",
          effort: null,
        },
      });
      const updated = (yield* work.getSnapshot).entries.find(
        (entry) => entry.workItemId === taskId,
      )!;
      assert.equal(updated.model, "claude-haiku-4-5");
      assert.equal(updated.effort, null);
      const rows = yield* sql<{
        effort: string | null;
      }>`SELECT effort FROM projection_thread_background_work WHERE provider_work_item_id=${taskId}`;
      assert.deepStrictEqual(rows, [{ effort: null }]);
    }).pipe(Effect.provide(testLayer)),
);
