import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type ThreadTurnStartCommand,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vitest";
import { readSubmissionSource } from "../../provider/submissionProvenance.ts";
import type { OrchestrationThread } from "@t3tools/contracts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { scheduleUsageLimitResumeFor } from "../usageLimitResume.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import fs from "node:fs";
import path from "node:path";

import ensureUsageLimitResumeSchema from "../../persistence/Migrations/103_UsageLimitResume.ts";
import { ServerConfig } from "../../config.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  NextTurnQueueStore,
  type NextTurnQueueStoreShape,
} from "../Services/NextTurnQueueStore.ts";
import { NextTurnQueueStoreLive } from "./NextTurnQueueStore.ts";
import { holdKindForReason } from "../holdReasons.ts";
import { makeQueueHoldReconciler } from "../holds/HoldReconciler.ts";
import { isCurrentQueueHoldPlacement, makeHoldPlacementReader } from "../holds/holdPlacements.ts";

const testLayer = NextTurnQueueStoreLive.pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "f5-next-turn-queue-" })),
  Layer.provideMerge(NodeServices.layer),
);
const layer = it.layer(testLayer);

function command(index: number, threadId = ThreadId.makeUnsafe("queue-thread")) {
  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
  return {
    type: "thread.turn.start",
    commandId: CommandId.makeUnsafe(`queue-command-${index}`),
    threadId,
    message: {
      messageId: MessageId.makeUnsafe(`queue-message-${index}`),
      role: "user",
      text: `Turn ${index}`,
      attachments: [],
    },
    provider: "codex",
    model: "gpt-5.1-codex",
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdAt,
  } satisfies ThreadTurnStartCommand;
}

const seedThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    yield* sql`
      INSERT OR IGNORE INTO projection_projects (
        project_id, title, workspace_root, default_model, scripts_json,
        created_at, updated_at, deleted_at
      ) VALUES (${ProjectId.makeUnsafe("queue-project")}, 'Queue project', '/tmp', NULL, '[]', ${now}, ${now}, NULL)
    `;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model, branch, worktree_path, latest_turn_id,
        archived_at, created_at, last_interaction_at, updated_at, deleted_at
      ) VALUES (
        ${threadId}, ${ProjectId.makeUnsafe("queue-project")}, 'Queue thread', 'gpt-5.1-codex',
        NULL, NULL, NULL, NULL, ${now}, ${now}, ${now}, NULL
      )
    `;
  });

const insert = (store: NextTurnQueueStoreShape, index: number, threadId: ThreadId) =>
  store.insertSubmission({
    submissionId: CommandId.makeUnsafe(`submission-${index}`),
    requestHash: `hash-${index}`,
    itemId: CommandId.makeUnsafe(`item-${index}`),
    command: command(index, threadId),
    atHead: false,
  });

layer("NextTurnQueueStore", (it) => {
  it.effect(
    "refuses duplicate and steer on a coordinator recovery successor with a generic ID",
    () =>
      Effect.gen(function* () {
        const store = yield* NextTurnQueueStore;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.makeUnsafe("owned");
        yield* seedThread(threadId);
        yield* insert(store, 898, threadId);
        const itemId = CommandId.makeUnsafe("item-898");
        yield* sql`INSERT INTO thread_orchestrator_runs VALUES('owned',${threadId},'/owned',1,'op','hash',1,1,'waiting','{}')`;
        yield* sql`INSERT INTO thread_orchestrator_submissions(command_id,run_id,generation,thread_id,message_id,command_json,predecessor) VALUES('queue-command-898','owned',1,${threadId},'queue-message-898','{}','initial')`;
        assert.isTrue(yield* Effect.isFailure(store.duplicate({ itemId })));
        const snapshot = yield* store.listByThread(threadId);
        assert.lengthOf(snapshot.items, 1);
        assert.isTrue(
          yield* Effect.isFailure(
            store.setSteer(itemId, snapshot.state.revision, TurnId.makeUnsafe("turn")),
          ),
        );
      }),
  );
  it.effect("keeps expired receipts for live queue entries and purges them after removal", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.makeUnsafe("receipt-retention");
      yield* seedThread(threadId);
      yield* insert(store, 367, threadId);
      const submissionId = CommandId.makeUnsafe("submission-367");
      const itemId = CommandId.makeUnsafe("item-367");
      const ageReceipt = sql`UPDATE turn_submissions
        SET settled_at = '2000-01-01T00:00:00.000Z' WHERE submission_id = ${submissionId}`;
      yield* ageReceipt;
      yield* store.purgeSettledSubmissions;
      assert.equal((yield* store.getBySubmissionId(submissionId))?.itemId, itemId);
      yield* store.softDelete({ itemId });
      yield* ageReceipt;
      yield* store.purgeSettledSubmissions;
      assert.isNull(yield* store.getBySubmissionId(submissionId));
    }),
  );
  it.effect(
    "a new human message releases a hold, while automation, steering and replays do not",
    () =>
      Effect.gen(function* () {
        const store = yield* NextTurnQueueStore;
        const threadId = ThreadId.makeUnsafe("queue-human-resume");
        yield* seedThread(threadId);
        yield* insert(store, 8900, threadId);
        yield* store.placeHold({
          threadId,
          kind: "turn",
          actor: "test",
          reasonCode: "turn_interrupted",
        });
        const submission = (index: number) => ({
          submissionId: CommandId.makeUnsafe("resume-submission-" + index),
          requestHash: "resume-" + index,
          itemId: CommandId.makeUnsafe("resume-item-" + index),
          command: command(index, threadId),
          atHead: false,
          resumeQueue: true,
        });
        yield* store.insertSubmission({ ...submission(8901), submissionSource: "automation" });
        assert.isTrue((yield* store.listByThread(threadId)).state.paused);
        yield* store.insertSubmission({
          ...submission(8902),
          submissionSource: "human",
          command: { ...command(8902, threadId), expectedTurnId: TurnId.makeUnsafe("active") },
        });
        assert.isTrue((yield* store.listByThread(threadId)).state.paused);
        yield* store.insertSubmission({ ...submission(8903), submissionSource: "human" });
        const resumed = yield* store.listByThread(threadId);
        assert.isFalse(resumed.state.paused);
        assert.equal(resumed.state.pauseReasonCode, null);
        assert.isNull(resumed.state.acknowledgedFailedTurnId);
        assert.deepEqual(
          resumed.items.map((item) => item.command.message.text),
          ["Turn 8900", "Turn 8901", "Turn 8902", "Turn 8903"],
        );
        yield* store.placeHold({
          threadId,
          kind: "user",
          actor: "test",
          reasonCode: "manual_pause",
        });
        yield* store.insertSubmission({ ...submission(8903), submissionSource: "human" });
        assert.isTrue((yield* store.listByThread(threadId)).state.paused);
        yield* store.insertSubmission({ ...submission(8904), submissionSource: "human" });
        assert.isFalse((yield* store.listByThread(threadId)).state.paused);
      }),
  );

  it.effect("resumes only resumable kinds and keeps the last 50 hold events", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-hold-history");
      yield* seedThread(threadId);
      yield* store.placeHold({
        threadId,
        kind: "workspace",
        reasonCode: "worktree_missing",
        actor: "workspace",
      });
      yield* store.placeHold({
        threadId,
        kind: "delivery",
        reasonCode: "delivery_rejected",
        actor: "dispatcher",
      });
      yield* store.placeHold({ threadId, kind: "user", reasonCode: "manual_pause", actor: "user" });
      const old = (yield* store.listByThread(threadId)).state.revision;
      yield* store.placeHold({
        threadId,
        kind: "turn",
        reasonCode: "turn_interrupted",
        actor: "stop",
      });
      const stale = yield* store
        .resume({ threadId, actor: "user", expectedRevision: old })
        .pipe(Effect.flip);
      assert.equal(stale._tag, "NextTurnQueueConflictError");
      const revision = (yield* store.listByThread(threadId)).state.revision;
      const remaining = yield* store.resume({
        threadId,
        actor: "user",
        expectedRevision: revision,
      });
      assert.sameMembers(
        remaining.map((hold) => hold.kind),
        ["workspace", "delivery"],
      );
      for (let index = 0; index < 60; index++) {
        yield* store.placeHold({
          threadId,
          kind: "delivery",
          reasonCode: "delivery_rejected",
          actor: "dispatcher",
          detail: String(index),
        });
      }
      yield* store.purgeSettledSubmissions;
      const events = yield* store.listHoldEvents(threadId, 50);
      assert.lengthOf(events, 50);
      assert.equal(events[0]?.detail, "59");
      assert.equal(events[0]?.action, "updated");
      assert.equal(events[49]?.detail, "10");
    }),
  );

  it.effect("reconciles finished causes while preserving the user's pause", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-hold-reconciliation");
      yield* seedThread(threadId);
      yield* insert(store, 8960, threadId);
      for (const reasonCode of [
        "worktree_missing",
        "delivery_ambiguous",
        "turn_never_started",
        "manual_pause",
        "usage_limit_context_changed",
      ] as const) {
        yield* store.placeHold({
          threadId,
          kind: holdKindForReason[reasonCode],
          reasonCode,
          actor: "test",
        });
      }
      const reconciler = makeQueueHoldReconciler({
        store,
        deliveryState: () => Effect.succeed(undefined),
        hasBlockingDelivery: () => Effect.succeed(false),
        hasPendingStart: () => Effect.succeed(false),
        previousTurnSucceeded: () => Effect.succeed(false),
        workspaceReady: () => Effect.succeed(true),
      });
      const recovered = yield* reconciler.reconcile(threadId);
      assert.sameMembers(
        recovered.state.holds.map((hold) => hold.kind),
        ["user", "usage"],
      );
      yield* store.softDelete({ itemId: CommandId.makeUnsafe("item-8960") });
      const empty = yield* reconciler.reconcile(threadId);
      assert.deepEqual(
        empty.state.holds.map((hold) => hold.kind),
        ["user"],
      );
    }),
  );

  it.effect("keeps a rewind hold separate from the pause it obscured", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("independent-rewind-hold");
      yield* seedThread(threadId);
      yield* insert(store, 8963, threadId);
      yield* store.placeHold({
        threadId,
        kind: "lifecycle",
        reasonCode: "thread_compacted",
        actor: "test",
      });
      yield* store.placeHold({
        threadId,
        kind: "rewind",
        reasonCode: "reconciliation_required",
        actor: "rewind",
        token: "op",
      });
      const remaining = yield* store.resume({
        threadId,
        actor: "user",
        expectedRevision: (yield* store.listByThread(threadId)).state.revision,
      });
      assert.deepEqual(
        remaining.map((hold) => hold.reasonCode),
        ["reconciliation_required"],
      );
      yield* store.placeHold({
        threadId,
        kind: "lifecycle",
        reasonCode: "thread_reverted",
        actor: "test",
      });
      assert.isTrue(
        yield* store.releaseHold({ threadId, kind: "rewind", actor: "rewind", onlyIfToken: "op" }),
      );
      assert.deepEqual(
        (yield* store.listHolds(threadId)).map((hold) => hold.reasonCode),
        ["thread_reverted"],
      );
    }),
  );

  it.effect("resolves a delivery hold while an unrelated failed item remains", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("delivery-with-unrelated-failure");
      yield* seedThread(threadId);
      const itemId = CommandId.makeUnsafe("item-8964");
      yield* insert(store, 8964, threadId);
      yield* insert(store, 8965, threadId);
      yield* store.markFailed({
        itemId,
        leaseOwner: null,
        errorCode: "rejected",
        errorDetail: "Unrelated",
      });
      yield* store.placeHold({
        threadId,
        kind: "delivery",
        reasonCode: "delivery_ambiguous",
        actor: "test",
      });
      const reconciler = makeQueueHoldReconciler({
        store,
        deliveryState: () => Effect.succeed(undefined),
        hasBlockingDelivery: () => Effect.succeed(false),
        hasPendingStart: () => Effect.succeed(false),
        previousTurnSucceeded: () => Effect.succeed(false),
        workspaceReady: () => Effect.succeed(false),
      });
      const queue = yield* reconciler.reconcile(threadId);
      assert.isFalse(queue.state.paused);
      assert.equal(queue.items.find((item) => item.itemId === itemId)?.status, "failed");
    }),
  );

  it.effect("promotes a row without arming an interrupt while a workspace hold remains", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("promote-held-queue");
      yield* seedThread(threadId);
      yield* insert(store, 8966, threadId);
      yield* insert(store, 8967, threadId);
      const itemId = CommandId.makeUnsafe("item-8967");
      yield* store.placeHold({
        threadId,
        kind: "workspace",
        reasonCode: "worktree_missing",
        actor: "test",
      });
      yield* store.placeHold({ threadId, kind: "user", reasonCode: "manual_pause", actor: "user" });
      const queue = yield* store.listByThread(threadId);
      const input = {
        itemId,
        expectedRevision: queue.state.revision,
        interruptCommandId: CommandId.makeUnsafe("interrupt"),
      };
      yield* Effect.flip(store.promote({ ...input, expectedRevision: input.expectedRevision - 1 }));
      assert.deepEqual((yield* store.listByThread(threadId)).items, queue.items);
      assert.isNull((yield* store.promote(input)).interruptCommandId);
      const promoted = yield* store.listByThread(threadId);
      assert.equal(promoted.items[0]?.itemId, itemId);
      assert.isNull(promoted.state.interruptSuppressionCommandId);
      assert.deepEqual(
        promoted.state.holds.map((hold) => hold.kind),
        ["workspace"],
      );
    }),
  );

  it.effect("rejects steering and running now for each send condition", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("conditioned-action");
      yield* seedThread(threadId);
      yield* insert(store, 8972, threadId);
      const itemId = CommandId.makeUnsafe("item-8972");
      for (const condition of [
        { kind: "at", at: "2099-01-01T00:00:00.000Z" },
        { kind: "manual_release" },
        { kind: "if_previous_succeeded" },
      ] as const) {
        const item = (yield* store.getItem(itemId))!;
        yield* store.setSendCondition({
          threadId,
          itemId,
          expectedUpdatedAt: item.updatedAt,
          condition,
        });
        const before = yield* store.listByThread(threadId);
        const expectedRevision = before.state.revision;
        const steer = yield* Effect.flip(
          store.setSteer(itemId, expectedRevision, TurnId.makeUnsafe("active")),
        );
        const promote = yield* Effect.flip(
          store.promote({
            itemId,
            expectedRevision,
            interruptCommandId: CommandId.makeUnsafe("interrupt"),
          }),
        );
        assert.include(steer.message, "Remove the send condition");
        assert.include(promote.message, "Remove the send condition");
        assert.deepEqual((yield* store.listByThread(threadId)).state, before.state);
      }
    }),
  );

  it.effect("acknowledges turnless session failures on resume and human send", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.makeUnsafe("acknowledge-session-failure");
      yield* seedThread(threadId);
      const at = new Date().toISOString();
      yield* sql`INSERT INTO projection_thread_sessions
        (thread_id, status, last_error, last_error_id, updated_at)
        VALUES (${threadId}, 'error', 'Could not start', 'first-error', ${at})`;
      yield* store.placeHold({
        threadId,
        kind: "turn",
        reasonCode: "turn_failed",
        actor: "dispatcher",
      });
      const before = yield* store.listByThread(threadId);
      yield* store.resume({ threadId, actor: "user", expectedRevision: before.state.revision });
      const resumed = yield* store.listByThread(threadId);
      assert.equal(resumed.state.acknowledgedSessionFailureKey, "event:first-error");
      assert.isNull(resumed.state.acknowledgedFailedTurnId);
      yield* sql`UPDATE projection_thread_sessions SET last_error_id = 'second-error' WHERE thread_id = ${threadId}`;
      yield* store.insertSubmission({
        submissionId: CommandId.makeUnsafe("human-after-session-failure"),
        requestHash: "human-after-session-failure",
        itemId: CommandId.makeUnsafe("human-after-session-failure"),
        command: command(8974, threadId),
        atHead: false,
        submissionSource: "human",
        resumeQueue: true,
      });
      assert.equal(
        (yield* store.listByThread(threadId)).state.acknowledgedSessionFailureKey,
        "event:second-error",
      );
    }),
  );

  it.effect("keeps an empty queue stopped for a later automatic submission", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("empty-queue-stop");
      yield* seedThread(threadId);
      yield* store.placeHold({
        threadId,
        kind: "turn",
        reasonCode: "turn_interrupted",
        actor: "user",
      });
      const reconciler = makeQueueHoldReconciler({
        store,
        deliveryState: () => Effect.succeed(undefined),
        hasBlockingDelivery: () => Effect.succeed(false),
        hasPendingStart: () => Effect.succeed(false),
        previousTurnSucceeded: () => Effect.succeed(false),
        workspaceReady: () => Effect.succeed(false),
      });
      assert.equal(
        (yield* reconciler.reconcile(threadId)).state.pauseReasonCode,
        "turn_interrupted",
      );
      yield* store.insertSubmission({
        submissionId: CommandId.makeUnsafe("automatic-after-stop"),
        requestHash: "automatic-after-stop",
        itemId: CommandId.makeUnsafe("automatic-after-stop"),
        command: command(8973, threadId),
        atHead: false,
        submissionSource: "automation",
        resumeQueue: true,
      });
      const queue = yield* reconciler.reconcile(threadId);
      assert.equal(queue.state.pauseReasonCode, "turn_interrupted");
      assert.equal(queue.items[0]?.status, "queued");
    }),
  );

  it.effect("quarantines a corrupt send condition without blocking other queued items", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.makeUnsafe("corrupt-send-condition");
      yield* seedThread(threadId);
      yield* insert(store, 8968, threadId);
      yield* insert(store, 8969, threadId);
      yield* sql`UPDATE next_turn_queue SET send_condition_json = '{"kind":"unknown"}' WHERE item_id = 'item-8968'`;
      const queue = yield* store.listByThread(threadId);
      assert.equal(queue.quarantinedCount, 1);
      assert.deepEqual(
        queue.items.map((item) => item.itemId),
        ["item-8969"],
      );
    }),
  );

  it.effect("rechecks a conditional hold after a later turn succeeds", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("condition-after-success");
      yield* seedThread(threadId);
      yield* insert(store, 8970, threadId);
      const itemId = CommandId.makeUnsafe("item-8970");
      const item = (yield* store.getItem(itemId))!;
      yield* store.setSendCondition({
        threadId,
        itemId,
        expectedUpdatedAt: item.updatedAt,
        condition: { kind: "if_previous_succeeded" },
      });
      yield* store.placeHold({
        threadId,
        kind: "item",
        reasonCode: "condition_unmet",
        actor: "dispatcher",
        token: itemId,
      });
      let completed = false;
      const reconciler = makeQueueHoldReconciler({
        store,
        deliveryState: () => Effect.succeed(undefined),
        hasBlockingDelivery: () => Effect.succeed(false),
        hasPendingStart: () => Effect.succeed(false),
        previousTurnSucceeded: () => Effect.succeed(completed),
        workspaceReady: () => Effect.succeed(false),
      });
      assert.isTrue((yield* reconciler.reconcile(threadId)).state.paused);
      completed = true;
      const queue = yield* reconciler.reconcile(threadId);
      assert.isFalse(queue.state.paused);
      assert.deepEqual(queue.items[0]?.sendCondition, { kind: "if_previous_succeeded" });
    }),
  );

  it.effect("reads new hold placements once and suppresses released notifications", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.makeUnsafe("hold-placement-reader");
      yield* seedThread(threadId);
      yield* insert(store, 8971, threadId);
      const input = {
        threadId,
        kind: "workspace",
        reasonCode: "worktree_missing",
        actor: "test",
      } as const;
      yield* store.placeHold(input);
      const readPlacements = yield* makeHoldPlacementReader(sql);
      assert.deepEqual(yield* readPlacements, []);
      yield* store.placeHold({ ...input, detail: "Updated" });
      assert.deepEqual(yield* readPlacements, []);
      yield* store.releaseHold({ threadId, kind: "workspace", actor: "test" });
      yield* store.placeHold(input);
      const [placement] = yield* readPlacements;
      assert.exists(placement);
      assert.isTrue(yield* isCurrentQueueHoldPlacement(sql, placement!));
      assert.deepEqual(yield* readPlacements, []);
      yield* store.releaseHold({ threadId, kind: "workspace", actor: "test" });
      assert.isFalse(yield* isCurrentQueueHoldPlacement(sql, placement!));
    }),
  );

  it.effect("mutates only the matching queued item and releases only its item hold", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-send-condition-mutation");
      yield* seedThread(threadId);
      yield* insert(store, 8961, threadId);
      const itemId = CommandId.makeUnsafe("item-8961");
      const pending = yield* store.getItem(itemId);
      assert.exists(pending);
      if (!pending) return;
      yield* store.placeHold({ threadId, kind: "user", reasonCode: "manual_pause", actor: "user" });
      yield* store.setSendCondition({
        threadId,
        itemId,
        expectedUpdatedAt: pending.updatedAt,
        condition: { kind: "manual_release" },
      });
      const changed = (yield* store.getItem(itemId))!;
      assert.deepEqual(changed.sendCondition, { kind: "manual_release" });
      const rejected = yield* store
        .setSendCondition({
          threadId,
          itemId,
          expectedUpdatedAt: pending.updatedAt,
          condition: null,
        })
        .pipe(Effect.flip);
      assert.equal(rejected._tag, "NextTurnQueueConflictError");
      yield* store.setSendCondition({
        threadId,
        itemId,
        expectedUpdatedAt: changed.updatedAt,
        condition: null,
      });
      assert.isNull((yield* store.getItem(itemId))?.sendCondition);
      assert.deepEqual(
        (yield* store.listHolds(threadId)).map((hold) => hold.kind),
        ["user"],
      );
    }),
  );
  it.effect(
    "ignores a delayed Stop after a human send, preserving newer holds and later Stops",
    () =>
      Effect.gen(function* () {
        const store = yield* NextTurnQueueStore;
        const threadId = ThreadId.makeUnsafe("delayed-stop");
        yield* seedThread(threadId);
        const sql = yield* SqlClient.SqlClient;
        const addStop = (version: number) => sql<{ sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json
          ) VALUES (${"delayed-stop-" + version}, 'thread', ${threadId}, ${version},
            'thread.turn-interrupt-requested', '2026-01-01T00:00:00.000Z', 'user', '{}', '{}')
          RETURNING sequence
        `;
        const priorStop = (yield* addStop(1))[0]!.sequence;
        const input = {
          submissionId: CommandId.makeUnsafe("delayed-stop-send"),
          requestHash: "send",
          itemId: CommandId.makeUnsafe("delayed-stop-item"),
          command: command(8930, threadId),
          submissionSource: "human" as const,
          resumeQueue: true,
          atHead: false,
        };
        const sent = yield* store.insertSubmission(input);
        assert.equal(sent.kind, "created");
        if (sent.kind !== "created") return;
        const stop = (interruptRequestedSequence: number) =>
          store.placeHold({
            threadId,
            kind: "turn",
            actor: "test",
            reasonCode: "turn_interrupted",
            interruptRequestedSequence,
          });
        yield* stop(priorStop);
        assert.isFalse((yield* store.listByThread(threadId)).state.paused);
        yield* store.placeHold({
          threadId,
          kind: "user",
          actor: "test",
          reasonCode: "manual_pause",
        });
        yield* stop(priorStop);
        assert.equal((yield* store.listByThread(threadId)).state.pauseReasonCode, "manual_pause");
        yield* store.insertSubmission(input);
        const laterStop = (yield* addStop(2))[0]!.sequence;
        yield* stop(laterStop);
        assert.sameMembers(
          (yield* store.listHolds(threadId)).map((hold) => hold.reasonCode),
          ["manual_pause", "turn_interrupted"],
        );
        assert.isNull((yield* store.listByThread(threadId)).state.acknowledgedFailedTurnId);
      }),
  );

  for (const reasonCode of [
    "worktree_setup_failed",
    "worktree_setup_cancelled",
    "worktree_missing",
    "delivery_ambiguous",
    "turn_never_started",
    "reconciliation_required",
  ] as const) {
    it.effect("sending preserves the recovery gate for " + reasonCode, () =>
      Effect.gen(function* () {
        const store = yield* NextTurnQueueStore;
        const threadId = ThreadId.makeUnsafe("resume-gate-" + reasonCode);
        yield* seedThread(threadId);
        yield* store.placeHold({
          threadId,
          kind: holdKindForReason[reasonCode],
          reasonCode,
          actor: "test",
        });
        yield* store.insertSubmission({
          submissionId: CommandId.makeUnsafe("resume-" + reasonCode),
          requestHash: reasonCode,
          itemId: CommandId.makeUnsafe("item-" + reasonCode),
          command: {
            ...command(8910, threadId),
            commandId: CommandId.makeUnsafe("resume-command-" + reasonCode),
          },
          submissionSource: "human",
          resumeQueue: true,
          atHead: false,
        });
        assert.equal((yield* store.listByThread(threadId)).state.pauseReasonCode, reasonCode);
        assert.isTrue((yield* store.listByThread(threadId)).state.paused);
      }),
    );
  }

  it.effect("persists trusted queue provenance and preserves it on duplication", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-provenance");
      yield* seedThread(threadId);
      const human = yield* store.insertSubmission({
        submissionId: CommandId.makeUnsafe("human-submission"),
        requestHash: "human",
        itemId: CommandId.makeUnsafe("human-item"),
        command: command(8801, threadId),
        atHead: false,
        submissionSource: "human",
        sendCondition: { kind: "manual_release" },
      });
      assert.equal(
        yield* readSubmissionSource(command(8801, threadId).commandId, threadId),
        "human",
      );
      assert.equal(
        yield* readSubmissionSource(
          command(8801, threadId).commandId,
          ThreadId.makeUnsafe("another"),
        ),
        undefined,
      );
      assert.equal(human.kind, "created");
      if (human.kind !== "created") return;
      const duplicate = yield* store.duplicate({ itemId: human.item.itemId });
      assert.deepEqual(duplicate.sendCondition, { kind: "manual_release" });
      assert.equal(yield* readSubmissionSource(duplicate.command.commandId, threadId), "human");
      const retried = yield* store.retry({ itemId: human.item.itemId });
      assert.equal(yield* readSubmissionSource(retried.command.commandId, threadId), "human");
      yield* insert(store, 8802, threadId);
      assert.equal(
        yield* readSubmissionSource(command(8802, threadId).commandId, threadId),
        undefined,
      );
    }),
  );

  it.effect("keeps migration reruns safe and concurrent recovery inserts unique", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("usage-resume-concurrent");
      yield* seedThread(threadId);
      yield* ensureUsageLimitResumeSchema;
      yield* ensureUsageLimitResumeSchema;
      const columns = yield* sql<{
        name: string;
      }>`SELECT name FROM pragma_table_info('next_turn_queue')`;
      assert.ok(columns.some((column) => column.name === "schedule_reason"));
      const indexes = yield* sql<{
        name: string;
      }>`SELECT name FROM sqlite_master WHERE type='index' AND name='next_turn_queue_one_usage_resume'`;
      assert.equal(indexes.length, 1);
      const input = {
        command: command(9980, threadId),
        itemId: CommandId.makeUnsafe("resume-concurrent"),
        submissionId: CommandId.makeUnsafe("resume-concurrent-submission"),
        requestHash: "concurrent",
        limitKey: "instance:codex:turn:concurrent",
        providerInstanceId: "codex",
        source: "manual" as const,
        notBefore: new Date(Date.now() + 60_000).toISOString(),
      };
      const results = yield* Effect.all(
        [store.scheduleUsageLimitResume(input), store.scheduleUsageLimitResume(input)],
        { concurrency: 2 },
      );
      assert.deepEqual([...results].sort(), ["already_scheduled", "created"]);
      assert.equal((yield* store.listByThread(threadId)).items.length, 1);
    }),
  );

  it.effect(
    "retains scheduled history across fresh failure rows and applies the five-minute backoff",
    () =>
      Effect.gen(function* () {
        const store = yield* NextTurnQueueStore;
        const threadId = ThreadId.makeUnsafe("usage-resume-real-backoff");
        yield* seedThread(threadId);
        let nowMs = Date.parse("2026-10-07T12:00:00.000Z");
        const resetsAt = new Date(nowMs + 2_000).toISOString();
        const clock = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
        yield* Effect.gen(function* () {
          for (let index = 0; index < 3; index++) {
            const key = `instance:codex:turn:backoff-${index}`;
            yield* store.recordUsageResumeFailure(threadId, key, true);
            const thread = {
              id: threadId,
              model: "gpt-5.1-codex",
              runtimeMode: "approval-required",
              interactionMode: "default",
              session: {
                status: "error",
                activeTurnId: null,
                usageLimit: {
                  providerInstanceId: "codex",
                  turnId: `backoff-${index}`,
                  deliveryId: null,
                  windows: [],
                  resetsAt,
                  resetSource: "provider",
                  evidence: "typed",
                },
              },
            } as unknown as OrchestrationThread;
            const result = yield* scheduleUsageLimitResumeFor({
              threadId,
              source: "auto",
              thread,
            }).pipe(Effect.provideService(OrchestrationEngineService, {} as never));
            assert.equal(result.kind, index === 0 ? "created" : "rebound");
            const target = (yield* store.listByThread(threadId)).items[0]!.notBefore!;
            assert.equal(
              Date.parse(target) - nowMs,
              index === 0 ? 62_000 : index === 1 ? 60_000 : 300_000,
            );
            nowMs = Date.parse(target);
          }
        }).pipe(Effect.ensuring(Effect.sync(() => clock.mockRestore())));
      }),
  );

  it.effect("revokes the requested SQL scope without touching other automatic queues", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const ids = ["usage-scope-one", "usage-scope-two", "usage-scope-other"].map(
        ThreadId.makeUnsafe,
      );
      for (const [index, threadId] of ids.entries()) {
        yield* seedThread(threadId);
        yield* store.scheduleUsageLimitResume({
          command: command(9985 + index, threadId),
          itemId: CommandId.makeUnsafe(`scope-item-${index}`),
          submissionId: CommandId.makeUnsafe(`scope-submission-${index}`),
          requestHash: `scope-${index}`,
          limitKey: `instance:codex:turn:scope-${index}`,
          providerInstanceId: "codex",
          source: "auto",
          notBefore: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      assert.deepEqual(yield* store.revokeAutoResumes(ids.slice(0, 2)), ids.slice(0, 2));
      assert.deepEqual(yield* store.revokeAutoResumes(ids.slice(0, 2)), []);
      assert.equal((yield* store.listByThread(ids[2]!)).items.length, 1);
    }),
  );

  it.effect("schedules once, survives cancellation, and only clears failure pauses", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("usage-resume-manual");
      yield* seedThread(threadId);
      const input = {
        command: { ...command(9901, threadId), presentation: "continuation" as const },
        itemId: CommandId.makeUnsafe("usage-resume-manual-item"),
        submissionId: CommandId.makeUnsafe("usage-resume-manual-submission"),
        requestHash: "resume-hash",
        limitKey: "instance:codex:turn:limited",
        providerInstanceId: "codex",
        source: "manual" as const,
        notBefore: new Date(Date.now() + 60_000).toISOString(),
      };
      yield* store.placeHold({ threadId, kind: "turn", actor: "test", reasonCode: "turn_failed" });
      assert.equal(yield* store.scheduleUsageLimitResume(input), "created");
      assert.equal(yield* store.scheduleUsageLimitResume(input), "already_scheduled");
      const queue = yield* store.listByThread(threadId);
      assert.equal(queue.state.paused, false);
      assert.equal(queue.items[0]?.scheduleReason, "usage_limit_reset");
      assert.equal(queue.items[0]?.notBefore, input.notBefore);
      yield* store.softDelete({ itemId: input.itemId });
      assert.equal((yield* store.getUsageResumeLedger(threadId))?.state, "cancelled");
      assert.equal(
        yield* store.scheduleUsageLimitResume({ ...input, source: "auto" }),
        "suppressed",
      );
      yield* store.placeHold({ threadId, kind: "user", actor: "test", reasonCode: "manual_pause" });
      assert.equal(yield* store.scheduleUsageLimitResume(input), "rebound");
      assert.equal((yield* store.listByThread(threadId)).state.paused, true);
      assert.equal((yield* store.listByThread(threadId)).items.length, 1);
    }),
  );

  it.effect("persists the three-attempt guard and rebinds identity for subsequent failures", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("usage-resume-streak");
      yield* seedThread(threadId);
      for (let index = 0; index < 4; index++) {
        const key = `instance:codex:turn:limited-${index}`;
        yield* store.recordUsageResumeFailure(threadId, key, true);
        const input = {
          command: command(9910 + index, threadId),
          itemId: CommandId.makeUnsafe(`resume-streak-${index}`),
          submissionId: CommandId.makeUnsafe(`resume-streak-submission-${index}`),
          requestHash: `resume-${index}`,
          limitKey: key,
          providerInstanceId: "codex",
          source: "auto" as const,
          notBefore: new Date(Date.now() + 60_000).toISOString(),
        };
        assert.equal(
          yield* store.scheduleUsageLimitResume(input),
          index === 0 ? "created" : index === 3 ? "gave_up" : "rebound",
        );
        if (index < 3)
          assert.equal(
            (yield* store.listByThread(threadId)).items[0]?.command.commandId,
            input.command.commandId,
          );
      }
      assert.equal((yield* store.getUsageResumeLedger(threadId))?.state, "gave_up");
      assert.equal(
        (yield* store.getBySubmissionId(CommandId.makeUnsafe("resume-streak-submission-0")))
          ?.disposition,
        "canceled",
      );
      yield* store.resetUsageResumeStreak(threadId);
      yield* store.completeUsageResume(threadId);
      const key = "instance:codex:turn:after-success";
      yield* store.recordUsageResumeFailure(threadId, key, true);
      assert.equal(
        yield* store.scheduleUsageLimitResume({
          command: command(9920, threadId),
          itemId: CommandId.makeUnsafe("after-success"),
          submissionId: CommandId.makeUnsafe("after-success-submission"),
          requestHash: "after-success",
          limitKey: key,
          providerInstanceId: "codex",
          source: "auto",
          notBefore: new Date(Date.now() + 60_000).toISOString(),
        }),
        "created",
      );
    }),
  );

  it.effect(
    "completed recovery removes a stale head, leaves follow-ups, and suppresses automation",
    () =>
      Effect.gen(function* () {
        const store = yield* NextTurnQueueStore;
        const threadId = ThreadId.makeUnsafe("usage-resume-completed");
        yield* seedThread(threadId);
        const input = {
          command: command(9860, threadId),
          itemId: CommandId.makeUnsafe("completed-recovery"),
          submissionId: CommandId.makeUnsafe("completed-submission"),
          requestHash: "completed",
          limitKey: "instance:codex:turn:completed",
          providerInstanceId: "codex",
          source: "auto" as const,
          notBefore: new Date(Date.now() + 60_000).toISOString(),
        };
        yield* store.scheduleUsageLimitResume(input);
        yield* insert(store, 9861, threadId);
        yield* store.completeUsageResume(threadId);
        assert.equal((yield* store.listByThread(threadId)).items.length, 1);
        assert.equal((yield* store.listByThread(threadId)).items[0]?.position, 0);
        assert.equal((yield* store.getUsageResumeLedger(threadId))?.state, "completed");
        assert.equal(yield* store.scheduleUsageLimitResume(input), "suppressed");
      }),
  );

  it.effect(
    "a replay after accepted removal does not create a phantom schedule or consume the guard",
    () =>
      Effect.gen(function* () {
        const store = yield* NextTurnQueueStore;
        const threadId = ThreadId.makeUnsafe("usage-resume-replay");
        yield* seedThread(threadId);
        const input = {
          command: command(9862, threadId),
          itemId: CommandId.makeUnsafe("replay-recovery"),
          submissionId: CommandId.makeUnsafe("replay-submission"),
          requestHash: "replay",
          limitKey: "instance:codex:turn:replay",
          providerInstanceId: "codex",
          source: "auto" as const,
          notBefore: new Date(Date.now() - 1_000).toISOString(),
        };
        yield* store.scheduleUsageLimitResume(input);
        yield* store.claim({
          itemId: input.itemId,
          leaseOwner: "test",
          now: new Date().toISOString(),
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        yield* store.complete({ itemId: input.itemId, leaseOwner: "test", sequence: 1 });
        const count = (yield* store.getUsageResumeLedger(threadId))?.autoCount;
        assert.equal(yield* store.scheduleUsageLimitResume(input), "already_scheduled");
        assert.equal((yield* store.listByThread(threadId)).items.length, 0);
        assert.equal((yield* store.getUsageResumeLedger(threadId))?.autoCount, count);
      }),
  );

  it.effect(
    "retargets an unadmitted failed recovery with fresh command and message identities",
    () =>
      Effect.gen(function* () {
        const store = yield* NextTurnQueueStore;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.makeUnsafe("usage-resume-failed-retarget");
        yield* seedThread(threadId);
        const input = {
          command: command(9863, threadId),
          itemId: CommandId.makeUnsafe("failed-retarget"),
          submissionId: CommandId.makeUnsafe("failed-retarget-submission"),
          requestHash: "retarget",
          limitKey: "instance:codex:turn:retarget",
          providerInstanceId: "codex",
          source: "manual" as const,
          notBefore: new Date(Date.now() + 60_000).toISOString(),
        };
        yield* store.scheduleUsageLimitResume(input);
        yield* sql`UPDATE next_turn_queue SET status='failed',attempt_count=1 WHERE item_id=${input.itemId}`;
        const target = new Date(Date.now() + 3_600_000).toISOString();
        assert.equal(
          yield* store.scheduleUsageLimitResume({ ...input, notBefore: target }),
          "rebound",
        );
        const item = (yield* store.listByThread(threadId)).items[0]!;
        assert.equal(item.status, "queued");
        assert.equal(item.notBefore, target);
        assert.notEqual(item.command.commandId, input.command.commandId);
        assert.notEqual(item.command.message.messageId, input.command.message.messageId);
        assert.equal((yield* store.getBySubmissionId(input.submissionId))?.disposition, "canceled");
      }),
  );

  it.effect("supersedes recovery on ordinary sends and preserves it for tail enqueues", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("usage-resume-supersede");
      yield* seedThread(threadId);
      const input = {
        command: command(9930, threadId),
        itemId: CommandId.makeUnsafe("resume-supersede"),
        submissionId: CommandId.makeUnsafe("resume-supersede-submission"),
        requestHash: "resume",
        limitKey: "instance:codex:turn:blocked",
        providerInstanceId: "codex",
        source: "manual" as const,
        notBefore: new Date(Date.now() + 60_000).toISOString(),
      };
      yield* store.scheduleUsageLimitResume(input);
      yield* insert(store, 9931, threadId);
      assert.equal((yield* store.listByThread(threadId)).items[0]?.itemId, input.itemId);
      yield* store.insertSubmission({
        command: command(9932, threadId),
        itemId: CommandId.makeUnsafe("supersede-send"),
        submissionId: CommandId.makeUnsafe("supersede-send-submission"),
        requestHash: "send",
        atHead: true,
        supersedeUsageResume: true,
      });
      assert.equal((yield* store.getUsageResumeLedger(threadId))?.state, "superseded");
      assert.equal(
        (yield* store.listByThread(threadId)).items.some(
          (item) => item.scheduleReason === "usage_limit_reset",
        ),
        false,
      );
    }),
  );

  it.effect("clears the other turns but keeps the items it was asked to keep", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("usage-resume-clear");
      yield* seedThread(threadId);
      const input = {
        command: command(9935, threadId),
        itemId: CommandId.makeUnsafe("resume-clear"),
        submissionId: CommandId.makeUnsafe("resume-clear-submission"),
        requestHash: "resume",
        limitKey: "instance:codex:turn:clear",
        providerInstanceId: "codex",
        source: "manual" as const,
        notBefore: new Date(Date.now() + 60_000).toISOString(),
      };
      yield* store.scheduleUsageLimitResume(input);
      yield* insert(store, 9936, threadId);
      const before = yield* store.listByThread(threadId);
      const removed = yield* store.clear({
        threadId,
        scope: "all",
        expectedRevision: before.state.revision,
        keepItemIds: [input.itemId],
      });
      assert.equal(removed.length, 1);
      assert.notEqual(removed[0]?.itemId, input.itemId);
      const after = yield* store.listByThread(threadId);
      assert.deepEqual(
        after.items.map((item) => item.itemId),
        [input.itemId],
      );
      assert.equal((yield* store.getUsageResumeLedger(threadId))?.state, "scheduled");
    }),
  );

  it.effect("reserves one recovery slot and atomically clears the schedule on promote", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("usage-resume-full");
      yield* seedThread(threadId);
      for (let index = 9940; index < 9960; index++) yield* insert(store, index, threadId);
      const input = {
        command: command(9960, threadId),
        itemId: CommandId.makeUnsafe("resume-full"),
        submissionId: CommandId.makeUnsafe("resume-full-submission"),
        requestHash: "full",
        limitKey: "instance:codex:turn:full",
        providerInstanceId: "codex",
        source: "manual" as const,
        notBefore: new Date(Date.now() + 60_000).toISOString(),
      };
      assert.equal(yield* store.scheduleUsageLimitResume(input), "created");
      const queue = yield* store.listByThread(threadId);
      assert.equal(queue.items.length, 21);
      const stale = yield* Effect.exit(
        store.replacePositions({
          threadId,
          orderedItemIds: queue.items.map((item) => item.itemId),
          expectedRevision: queue.state.revision - 1,
          clearScheduleItemId: input.itemId,
        }),
      );
      assert.equal(stale._tag, "Failure");
      assert.equal((yield* store.getItem(input.itemId))?.notBefore, input.notBefore);
      yield* store.replacePositions({
        threadId,
        orderedItemIds: queue.items.map((item) => item.itemId),
        expectedRevision: queue.state.revision,
        clearScheduleItemId: input.itemId,
      });
      assert.equal((yield* store.getItem(input.itemId))?.notBefore, null);
    }),
  );

  it.effect("revokes only automatic schedules and never moves an item already sending", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("usage-resume-revoke");
      yield* seedThread(threadId);
      const input = {
        command: command(9970, threadId),
        itemId: CommandId.makeUnsafe("resume-revoke"),
        submissionId: CommandId.makeUnsafe("resume-revoke-submission"),
        requestHash: "revoke",
        limitKey: "instance:codex:turn:revoke",
        providerInstanceId: "codex",
        source: "auto" as const,
        notBefore: new Date(Date.now() + 60_000).toISOString(),
      };
      yield* store.scheduleUsageLimitResume(input);
      const summary = yield* store.summary;
      assert.equal(
        summary.threads.find((row) => row.threadId === threadId)?.scheduledResumeAt,
        input.notBefore,
      );
      yield* store.revokeAutoResumes([threadId]);
      assert.equal((yield* store.getUsageResumeLedger(threadId))?.state, "revoked");
      assert.equal((yield* store.listByThread(threadId)).items.length, 0);
      yield* store.scheduleUsageLimitResume({ ...input, source: "manual" });
      yield* store.revokeAutoResumes([threadId]);
      assert.equal((yield* store.listByThread(threadId)).items.length, 1);
      yield* store.rescheduleByInstance("codex", new Date(Date.now() - 1000).toISOString());
      yield* store.claim({
        itemId: input.itemId,
        leaseOwner: "owner",
        now: new Date().toISOString(),
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      assert.equal(
        (yield* store.rescheduleByInstance("codex", input.notBefore)).includes(threadId),
        false,
      );
      assert.equal(
        yield* store.scheduleUsageLimitResume({ ...input, limitKey: "instance:codex:turn:next" }),
        "busy",
      );
    }),
  );

  it.effect("returns a rejected steer to the head with the same durable identifiers", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-steer-fallback");
      yield* seedThread(threadId);
      yield* insert(store, 801, threadId);
      const submitted = yield* insert(store, 802, threadId);
      if (submitted.kind !== "created") throw new Error("expected a new item");
      const original = submitted.item;
      const state = yield* store.listByThread(threadId);
      yield* store.setSteer(original.itemId, state.state.revision, TurnId.makeUnsafe("busy-turn"));
      yield* store.claim({
        itemId: original.itemId,
        leaseOwner: "steer-owner",
        now: new Date().toISOString(),
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      yield* store.fallbackSteer(original.command.commandId);
      const result = yield* store.listByThread(threadId);
      const item = result.items[0]!;
      assert.equal(item.itemId, original.itemId);
      assert.equal(item.submissionId, original.submissionId);
      assert.equal(item.command.commandId, original.command.commandId);
      assert.equal(item.command.message.messageId, original.command.message.messageId);
      assert.equal(item.command.expectedTurnId, undefined);
      assert.equal(item.status, "queued");
      assert.equal(item.lastErrorCode, "steer_queued");
    }),
  );

  it.effect("uses CAS claims and rejects edits or cancellation while dispatching", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-cas-thread");
      yield* seedThread(threadId);
      const created = yield* insert(store, 1, threadId);
      assert.equal(created.kind, "created");
      if (created.kind !== "created") return;

      const first = yield* store.claim({
        itemId: created.item.itemId,
        leaseOwner: "owner-1",
        now: "2026-01-01T00:01:00.000Z",
        leaseExpiresAt: "2026-01-01T00:11:00.000Z",
      });
      const second = yield* store.claim({
        itemId: created.item.itemId,
        leaseOwner: "owner-2",
        now: "2026-01-01T00:01:00.000Z",
        leaseExpiresAt: "2026-01-01T00:11:00.000Z",
      });
      assert.equal(first?.leaseOwner, "owner-1");
      assert.equal(second, null);

      const cancelError = yield* store
        .softDelete({ itemId: created.item.itemId })
        .pipe(Effect.flip);
      assert.equal(cancelError._tag, "NextTurnQueueItemDispatchingError");
      const updateError = yield* store
        .updateCommand({
          itemId: created.item.itemId,
          expectedUpdatedAt: first!.item.updatedAt,
          update: (value) => value,
        })
        .pipe(Effect.flip);
      assert.equal(updateError._tag, "NextTurnQueueItemDispatchingError");
    }),
  );

  it.effect("keeps workflow result submissions immutable but cancellable", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("workflow-result-thread");
      yield* seedThread(threadId);
      const submissionId = CommandId.makeUnsafe("workflow:results:cycle");
      const created = yield* store.insertSubmission({
        submissionId,
        itemId: submissionId,
        requestHash: "cycle",
        submissionSource: "automation",
        command: { ...command(1, threadId), commandId: submissionId },
        atHead: false,
      });
      if (created.kind !== "created") return assert.fail("expected a workflow item");
      const input = { itemId: submissionId, expectedUpdatedAt: created.item.updatedAt };
      assert.equal(
        (yield* store.updateCommand({ ...input, update: (value) => value }).pipe(Effect.flip))._tag,
        "NextTurnQueueConflictError",
      );
      assert.equal(
        (yield* store.retry(input).pipe(Effect.flip))._tag,
        "NextTurnQueueConflictError",
      );
      yield* store.softDelete(input);
      assert.isNull(yield* store.getItem(submissionId));
    }),
  );

  it.effect("rotates attempt identities and keeps the submission identity", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-retry-thread");
      yield* seedThread(threadId);
      const created = yield* insert(store, 2, threadId);
      if (created.kind !== "created") return;
      yield* store.markFailed({
        itemId: created.item.itemId,
        leaseOwner: null,
        errorCode: "rejected",
        errorDetail: "rejected",
      });
      const failed = yield* store.getItem(created.item.itemId);
      const retried = yield* store.retry({
        itemId: created.item.itemId,
        expectedUpdatedAt: failed!.updatedAt,
      });
      assert.notEqual(retried.command.commandId, created.item.command.commandId);
      assert.notEqual(retried.command.message.messageId, created.item.command.message.messageId);
      assert.equal(retried.submissionId, created.item.submissionId);
      assert.equal(retried.attemptCount, 0);
      assert.equal(retried.dispatchStartedAt, null);
    }),
  );

  it.effect("keeps a queued answer linked to its Q&A card across edit, retry and duplicate", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-answer-link-thread");
      yield* seedThread(threadId);
      const answer = command(7, threadId);
      const created = yield* store.insertSubmission({
        submissionId: CommandId.makeUnsafe("answer-delivery:respond"),
        requestHash: "answer-hash",
        itemId: CommandId.makeUnsafe("answer-delivery:respond"),
        command: {
          ...answer,
          commandId: CommandId.makeUnsafe("answer-delivery:respond"),
          message: { ...answer.message, messageId: MessageId.makeUnsafe("answer:respond") },
        },
        atHead: false,
      });
      if (created.kind !== "created") return assert.fail("expected a new queue item");
      const edited = yield* store.updateCommand({
        itemId: created.item.itemId,
        expectedUpdatedAt: created.item.updatedAt,
        update: (current) => ({ ...current, model: "gpt-5.2-codex" }),
      });
      yield* store.markFailed({
        itemId: edited.itemId,
        leaseOwner: null,
        errorCode: "rejected",
        errorDetail: "rejected",
      });
      const failed = yield* store.getItem(edited.itemId);
      const retried = yield* store.retry({
        itemId: edited.itemId,
        expectedUpdatedAt: failed!.updatedAt,
      });
      const duplicated = yield* store.duplicate({ itemId: retried.itemId });
      const ids = [edited, retried, duplicated].map((item) => item.command.message.messageId);
      for (const id of ids) assert.match(id, /^answer:respond#.+/);
      assert.equal(new Set(ids).size, 3);
      // An ordinary queued turn still gets a plain fresh id.
      const plain = yield* insert(store, 8, threadId);
      if (plain.kind !== "created") return assert.fail("expected a new queue item");
      const plainEdited = yield* store.updateCommand({
        itemId: plain.item.itemId,
        expectedUpdatedAt: plain.item.updatedAt,
        update: (current) => current,
      });
      assert.notMatch(plainEdited.command.message.messageId, /^answer:/);
    }),
  );

  it.effect(
    "replays identical submissions, rejects changed hashes, and keeps revisions monotonic",
    () =>
      Effect.gen(function* () {
        const store = yield* NextTurnQueueStore;
        const threadId = ThreadId.makeUnsafe("queue-ledger-thread");
        yield* seedThread(threadId);
        const created = yield* insert(store, 3, threadId);
        assert.equal(created.kind, "created");
        const replay = yield* insert(store, 3, threadId);
        assert.equal(replay.kind, "replay");
        const conflict = yield* store
          .insertSubmission({
            submissionId: CommandId.makeUnsafe("submission-3"),
            requestHash: "changed",
            itemId: CommandId.makeUnsafe("other-item"),
            command: command(4, threadId),
            atHead: false,
          })
          .pipe(Effect.flip);
        assert.equal(conflict._tag, "NextTurnQueueIdempotencyConflictError");

        const before = yield* store.listByThread(threadId);
        yield* store.clear({ threadId, scope: "all", expectedRevision: before.state.revision });
        const empty = yield* store.listByThread(threadId);
        yield* insert(store, 5, threadId);
        const refilled = yield* store.listByThread(threadId);
        assert.equal(empty.items.length, 0);
        assert.equal(refilled.state.revision > empty.state.revision, true);
      }),
  );

  it.effect("quarantines malformed JSON without re-reading the invalid payload in SQLite", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.makeUnsafe("queue-malformed-json-thread");
      yield* seedThread(threadId);
      const created = yield* insert(store, 6, threadId);
      if (created.kind !== "created") return;

      yield* sql`
        UPDATE next_turn_queue SET command_json = '{malformed'
        WHERE item_id = ${created.item.itemId}
      `;

      const first = yield* store.listByThread(threadId);
      assert.equal(first.items.length, 0);
      assert.equal(first.quarantinedCount, 1);
      const remaining = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM next_turn_queue WHERE thread_id = ${threadId}
      `;
      assert.equal(remaining[0]?.count ?? -1, 0);

      const second = yield* store.listByThread(threadId);
      assert.equal(second.items.length, 0);
      assert.equal(second.quarantinedCount, 1);
    }),
  );

  it.effect("never regresses a started submission when a timeout settles it as queued", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const threadId = ThreadId.makeUnsafe("queue-monotonic-ledger-thread");
      yield* seedThread(threadId);
      const created = yield* insert(store, 7, threadId);
      if (created.kind !== "created") return;

      yield* store.settleSubmission({
        submissionId: created.item.submissionId,
        result: {
          disposition: "started",
          submissionId: created.item.submissionId,
          sequence: 42,
        },
      });
      const data = yield* store.listByThread(threadId);
      yield* store.settleSubmission({
        submissionId: created.item.submissionId,
        result: {
          disposition: "queued",
          submissionId: created.item.submissionId,
          itemId: created.item.itemId,
          snapshot: {
            threadId,
            items: data.items,
            revision: data.state.revision,
            paused: data.state.paused,
            holds: [],
            wait: null,
            maxItems: 20,
            quarantinedCount: data.quarantinedCount,
          },
        },
      });

      const ledger = yield* store.getBySubmissionId(created.item.submissionId);
      assert.equal(ledger?.disposition, "started");
      assert.equal(ledger?.resultSequence, 42);
    }),
  );

  it.effect("rejects every mutation that could replace an accepted attempted item", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.makeUnsafe("queue-accepted-mutation-thread");
      yield* seedThread(threadId);
      const created = yield* insert(store, 8, threadId);
      if (created.kind !== "created") return;
      const claimed = yield* store.claim({
        itemId: created.item.itemId,
        leaseOwner: "accepted-owner",
        now: "2026-01-01T00:01:00.000Z",
        leaseExpiresAt: "2026-01-01T00:11:00.000Z",
      });
      assert.equal(claimed !== null, true);
      yield* store.markFailed({
        itemId: created.item.itemId,
        leaseOwner: "accepted-owner",
        errorCode: "dispatch_rejected",
        errorDetail: "recovered after commit",
      });
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at,
          result_sequence, status, error
        ) VALUES (
          ${created.item.command.commandId}, 'thread', ${threadId},
          ${new Date().toISOString()}, 9, 'accepted', NULL
        )
      `;
      const failed = yield* store.getItem(created.item.itemId);
      assert.equal(failed !== null, true);

      const updateError = yield* store
        .updateCommand({
          itemId: created.item.itemId,
          expectedUpdatedAt: failed!.updatedAt,
          update: (value) => ({ ...value, message: { ...value.message, text: "changed" } }),
        })
        .pipe(Effect.flip);
      assert.equal(updateError._tag, "NextTurnQueueItemAlreadyRanError");

      const retryError = yield* store
        .retry({ itemId: created.item.itemId, expectedUpdatedAt: failed!.updatedAt })
        .pipe(Effect.flip);
      assert.equal(retryError._tag, "NextTurnQueueItemAlreadyRanError");

      const cancelError = yield* store
        .softDelete({ itemId: created.item.itemId, expectedUpdatedAt: failed!.updatedAt })
        .pipe(Effect.flip);
      assert.equal(cancelError._tag, "NextTurnQueueItemAlreadyRanError");

      const queue = yield* store.listByThread(threadId);
      const clearError = yield* store
        .clear({ threadId, scope: "all", expectedRevision: queue.state.revision })
        .pipe(Effect.flip);
      assert.equal(clearError._tag, "NextTurnQueueItemAlreadyRanError");
      assert.equal((yield* store.getItem(created.item.itemId)) !== null, true);
    }),
  );

  it.effect("sweeps untracked staging files left before attachment metadata commits", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const config = yield* ServerConfig;
      const stagingDirectory = path.join(config.attachmentsDir, ".staging", "crashed-submission");
      const stagingFile = path.join(stagingDirectory, "private-image.png");
      fs.mkdirSync(stagingDirectory, { recursive: true });
      fs.writeFileSync(stagingFile, "private");
      assert.equal(fs.existsSync(stagingFile), true);

      yield* store.drainOrphanedAttachments;
      assert.equal(fs.existsSync(stagingFile), false);
    }),
  );

  it.effect("sweeps ingress files left after finalization but before queue admission", () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const config = yield* ServerConfig;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.makeUnsafe("queue-crashed-ingress-thread");
      yield* seedThread(threadId);
      const attachmentId = "queue-crashed-ingress-00000000-0000-4000-8000-000000000001";
      const finalPath = path.join(config.attachmentsDir, `${attachmentId}.png`);
      const now = new Date().toISOString();
      fs.mkdirSync(config.attachmentsDir, { recursive: true });
      fs.writeFileSync(finalPath, "private");
      yield* sql`
        INSERT INTO attachments (
          attachment_id, thread_id, type, name, mime_type, size_bytes, content_hash,
          staging_path, final_path, lifecycle, created_at, updated_at
        ) VALUES (
          ${attachmentId}, ${threadId}, 'image', 'private.png', 'image/png', 7,
          'private-hash', NULL, ${finalPath}, 'ready', ${now}, ${now}
        )
      `;
      yield* sql`
        INSERT INTO attachment_owners (attachment_id, owner_kind, owner_id, created_at)
        VALUES (${attachmentId}, 'ingress', 'crashed-command', ${now})
      `;

      yield* store.drainOrphanedAttachments;
      assert.equal(fs.existsSync(finalPath), false);
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM attachments WHERE attachment_id = ${attachmentId}
      `;
      assert.equal(rows[0]?.count ?? -1, 0);
    }),
  );
});

it.effect(
  "rotates bounded actionable scans through later pages without starving early threads",
  () =>
    Effect.gen(function* () {
      const store = yield* NextTurnQueueStore;
      const expected: ThreadId[] = [];
      for (let index = 0; index < 130; index++) {
        const threadId = ThreadId.makeUnsafe(`page-thread-${String(index).padStart(3, "0")}`);
        expected.push(threadId);
        yield* seedThread(threadId);
        yield* insert(store, 9000 + index, threadId);
      }
      const first = yield* store.listActionableThreadIds,
        second = yield* store.listActionableThreadIds,
        third = yield* store.listActionableThreadIds;
      assert.equal(first.length, 64);
      assert.equal(second.length, 64);
      assert.equal(third.length, 2);
      assert.deepStrictEqual([...first, ...second, ...third], expected);
      assert.deepStrictEqual(yield* store.listActionableThreadIds, first);
      const scanned: ThreadId[] = [];
      const sizes: number[] = [];
      yield* store.scanActionableThreads((page) =>
        Effect.sync(() => {
          sizes.push(page.length);
          scanned.push(...page);
        }),
      );
      assert.deepStrictEqual(sizes, [64, 64, 2]);
      assert.deepStrictEqual(scanned, expected);
      // A startup scan never moves the independent periodic rotation cursor.
      assert.deepStrictEqual(yield* store.listActionableThreadIds, second);
    }).pipe(Effect.provide(testLayer)),
);
