import { CheckpointRef, EventId, MessageId, ThreadId, TurnId, ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { completedReplySql } from "../completedReply.ts";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import {
  MAX_THREAD_ACTIVITIES,
  MAX_THREAD_CHECKPOINTS,
  MAX_THREAD_MESSAGES,
  MAX_THREAD_PROPOSED_PLANS,
} from "../readModelRetention.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";

const asTurnId = (value: string): TurnId => TurnId.makeUnsafe(value);
const asMessageId = (value: string): MessageId => MessageId.makeUnsafe(value);
const asEventId = (value: string): EventId => EventId.makeUnsafe(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.makeUnsafe(value);
const asThreadId = (value: string): ThreadId => ThreadId.makeUnsafe(value);

const projectionSnapshotLayer = it.layer(
  OrchestrationProjectionSnapshotQueryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
);

const resetProjectionTables = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM projection_thread_messages`;
    yield* sql`DELETE FROM projection_thread_proposed_plans`;
    yield* sql`DELETE FROM projection_thread_sessions`;
    yield* sql`DELETE FROM projection_thread_activities`;
    yield* sql`DELETE FROM projection_turns`;
    yield* sql`DELETE FROM projection_threads`;
    yield* sql`DELETE FROM projection_planning_workflows`;
    yield* sql`DELETE FROM projection_code_review_workflows`;
    yield* sql`DELETE FROM projection_project_skills`;
    yield* sql`DELETE FROM projection_project_memories`;
    yield* sql`DELETE FROM projection_projects`;
    yield* sql`DELETE FROM projection_state`;
  });

const expectReadTransactions = <A, E, R>(
  sql: SqlClient.SqlClient,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const client = sql as { withTransaction: SqlClient.SqlClient["withTransaction"] };
  let calls = 0;
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const original = client.withTransaction;
      client.withTransaction = (effect) => {
        calls++;
        return original(effect);
      };
      return original;
    }),
    () => effect.pipe(Effect.tap(() => Effect.sync(() => assert.equal(calls, 3)))),
    (original) =>
      Effect.sync(() => {
        client.withTransaction = original;
      }),
  );
};

const seedProjectionFixture = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* resetProjectionTables(sql);

    yield* sql`
      INSERT INTO projection_projects (
        project_id,
        title,
        workspace_root,
        default_model,
        scripts_json,
        created_at,
        updated_at,
        deleted_at
      )
      VALUES (
        'project-1',
        'Project 1',
        '/tmp/project-1',
        'gpt-5-codex',
        '[]',
        '2026-04-01T09:00:00.000Z',
        '2026-04-01T09:00:01.000Z',
        NULL
      )
    `;

    yield* sql`
      INSERT INTO projection_threads (
        thread_id,
        project_id,
        title,
        model,
        runtime_mode,
        interaction_mode,
        branch,
        worktree_path,
        latest_turn_id,
        tasks_json,
        tasks_turn_id,
        tasks_updated_at,
        compaction_json,
        session_notes_json,
        thread_references_json,
        archived_at,
        created_at,
        last_interaction_at,
        updated_at,
        deleted_at,
        estimated_context_tokens
      )
      VALUES (
        'thread-1',
        'project-1',
        'Thread 1',
        'gpt-5-codex',
        'full-access',
        'default',
        'feature/lazy-startup',
        '/tmp/project-1/worktrees/thread-1',
        'turn-1',
        ${JSON.stringify([
          {
            id: "task-1",
            content: "Implement lazy thread details",
            activeForm: "Implementing lazy thread details",
            status: "in_progress",
          },
        ])},
        'turn-1',
        '2026-04-01T09:00:06.500Z',
        ${JSON.stringify({
          summary: "Compacted earlier context",
          trigger: "manual",
          estimatedTokens: 1200,
          modelContextWindowTokens: 1000000,
          createdAt: "2026-04-01T09:00:05.000Z",
          direction: "up_to",
          pivotMessageId: "message-1",
          fromTurnCount: 1,
          toTurnCount: 1,
        })},
        ${JSON.stringify({
          title: "Thread notes",
          currentState: "Implementing startup snapshot",
          taskSpecification: "Split startup snapshot from thread details",
          filesAndFunctions: "store.ts, ProjectionSnapshotQuery.ts",
          workflow: "default",
          errorsAndCorrections: "none",
          codebaseAndSystemDocumentation: "Projection DB read model",
          learnings: "Activities are cheap enough to keep in summary",
          keyResults: "Sidebar can render before messages load",
          worklog: "Introduced getStartupSnapshot and getThreadDetails",
          updatedAt: "2026-04-01T09:00:06.000Z",
          sourceLastInteractionAt: "2026-04-01T09:00:08.500Z",
        })},
        ${JSON.stringify([
          {
            threadId: "thread-2",
            relation: "research",
            createdAt: "2026-04-01T09:00:07.000Z",
          },
        ])},
        NULL,
        '2026-04-01T09:00:02.000Z',
        '2026-04-01T09:00:08.500Z',
        '2026-04-01T09:00:03.000Z',
        NULL,
        1200
      )
    `;

    yield* sql`
      INSERT INTO projection_thread_messages (
        message_id,
        thread_id,
        turn_id,
        role,
        text,
        reasoning_text,
        attachments_json,
        is_streaming,
        created_at,
        updated_at
      )
      VALUES (
        'message-1',
        'thread-1',
        'turn-1',
        'assistant',
        'Loaded on demand',
        'Thinking about startup performance',
        NULL,
        0,
        '2026-04-01T09:00:04.000Z',
        '2026-04-01T09:00:05.000Z'
      )
    `;

    yield* sql`
      INSERT INTO projection_thread_proposed_plans (
        plan_id,
        thread_id,
        turn_id,
        plan_markdown,
        implemented_at,
        implementation_thread_id,
        created_at,
        updated_at
      )
      VALUES (
        'plan-1',
        'thread-1',
        'turn-1',
        '# Lazy details',
        NULL,
        NULL,
        '2026-04-01T09:00:05.000Z',
        '2026-04-01T09:00:05.500Z'
      )
    `;

    yield* sql`
      INSERT INTO projection_thread_activities (
        activity_id,
        thread_id,
        turn_id,
        tone,
        kind,
        summary,
        payload_json,
        sequence,
        created_at
      )
      VALUES (
        'activity-1',
        'thread-1',
        'turn-1',
        'info',
        'runtime.note',
        'sidebar-safe activity',
        '{"stage":"start"}',
        11,
        '2026-04-01T09:00:06.000Z'
      )
    `;

    yield* sql`
      INSERT INTO projection_thread_sessions (
        thread_id,
        status,
        provider_name,
        provider_session_id,
        provider_thread_id,
        runtime_mode,
        active_turn_id,
        last_error,
        estimated_context_tokens,
        token_usage_source,
        updated_at
      )
      VALUES (
        'thread-1',
        'running',
        'codex',
        'provider-session-1',
        'provider-thread-1',
        'full-access',
        'turn-1',
        NULL,
        1200,
        'estimated',
        '2026-04-01T09:00:07.000Z'
      )
    `;

    yield* sql`
      INSERT INTO projection_turns (
        thread_id,
        turn_id,
        pending_message_id,
        assistant_message_id,
        state,
        requested_at,
        started_at,
        completed_at,
        processing_quiesced_at,
        checkpoint_turn_count,
        checkpoint_ref,
        checkpoint_status,
        checkpoint_files_json
      )
      VALUES (
        'thread-1',
        'turn-1',
        NULL,
        'message-1',
        'completed',
        '2026-04-01T09:00:08.000Z',
        '2026-04-01T09:00:08.000Z',
        '2026-04-01T09:00:08.000Z',
        '2026-04-01T09:00:08.500Z',
        1,
        'checkpoint-1',
        'ready',
        '[{"path":"README.md","kind":"modified","additions":2,"deletions":1}]'
      )
    `;

    const sequence = 7;
    for (const projector of Object.values(ORCHESTRATION_PROJECTOR_NAMES)) {
      yield* sql`
        INSERT INTO projection_state (
          projector,
          last_applied_sequence,
          updated_at
        )
        VALUES (
          ${projector},
          ${sequence},
          '2026-04-01T09:00:09.000Z'
        )
      `;
    }
  });

projectionSnapshotLayer("ProjectionSnapshotQuery lazy loading", (it) => {
  it.effect("looks up replies by indexed turn and thread even after a long history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedProjectionFixture(sql);
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000)
    INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,checkpoint_files_json)
    SELECT 'thread-1','empty-'||i,'running','2026-11-01','[]' FROM n`;
      for (const anchor of [null, asMessageId("message-1")]) {
        const statement = completedReplySql(
          sql,
          asThreadId("thread-1"),
          ProjectId.make("project-1"),
          anchor,
        );
        const [query, params] = statement.compile();
        const plan = yield* sql.unsafe<{ detail: string }>("EXPLAIN QUERY PLAN " + query, params);
        assert.isTrue(plan.some((row) => row.detail.includes("projection_messages_turn_reply")));
        assert.isTrue(plan.some((row) => row.detail.startsWith("SEARCH t USING")));
        assert.equal((yield* statement)[0]?.messageId, "message-1");
      }
    }),
  );
  it.effect("selects a completed final response and only its verified initiating request", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      yield* seedProjectionFixture(sql);
      const read = (anchor?: string, project = "project-1") =>
        query.getThreadHistoryPage({
          threadId: asThreadId("thread-1"),
          completedReplyForProjectId: ProjectId.make(project),
          anchorMessageId: anchor ? asMessageId(anchor) : null,
          beforeCheckpointTurnCount: null,
          beforeCommandExecutionCursor: null,
          beforeMessageCursor: null,
          activityCursor: null,
        });
      yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at) VALUES
     ('question','thread-1',NULL,'user','Initial request',0,'1','1'),
     ('early','thread-1','turn-1','assistant','intermediate',0,'1','1'),
     ('thought','thread-1','turn-1','assistant','  ',0,'3','3'),
     ('later','thread-1','turn-2','assistant','partial',0,'4','4')`;
      yield* sql`INSERT INTO thread_message_authorship VALUES('question','thread-1','human')`;
      yield* sql`INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,completed_at,checkpoint_files_json) VALUES('thread-1','turn-2','interrupted','2026-12-01','2026-12-01','[]')`;
      yield* sql`INSERT INTO provider_turn_deliveries(delivery_id,thread_id,command_id,message_id,state,provider_turn_id,event_json,created_at,updated_at) VALUES
    ('steer','thread-1','st','wrong','accepted','turn-1','{"type":"thread.turn-steer-requested"}','1','1'),
    ('start','thread-1','go','question','accepted','turn-1','{}','2','2')`;
      const page = yield* read();
      assert.deepEqual(page.messages, []);
      const history = yield* query.getThreadHistoryPage({
        threadId: asThreadId("thread-1"),
        anchorMessageId: asMessageId("later"),
        beforeCheckpointTurnCount: null,
        beforeCommandExecutionCursor: null,
        beforeMessageCursor: null,
        activityCursor: null,
      });
      assert.isTrue(history.messages.find((message) => message.id === "later")?.unsuccessfulTurn);
      assert.deepEqual(
        history.messages.filter((message) => message.unsuccessfulTurn).map((message) => message.id),
        ["later"],
      );
      assert.deepEqual(page.completedReply, {
        status: "found",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        messageId: asMessageId("message-1"),
        text: "Loaded on demand",
        completedAt: "2026-04-01T09:00:08.000Z",
        originalRequest: "Initial request",
        requestOmitted: false,
        hasAttachments: false,
        requestHasAttachments: false,
      });
      assert.deepEqual((yield* read("message-1")).completedReply, page.completedReply);
      for (const id of ["early", "later", "thought", "missing"])
        assert.equal((yield* read(id)).completedReply?.status, "incomplete");
      assert.equal((yield* read(undefined, "other")).completedReply?.status, "unavailable");
      yield* sql`UPDATE projection_thread_messages SET is_streaming=1 WHERE message_id='message-1'`;
      assert.equal((yield* read("early")).completedReply?.status, "incomplete");
      assert.equal((yield* read()).completedReply?.status, "empty");
      yield* sql`UPDATE projection_thread_messages SET is_streaming=0 WHERE message_id='message-1'`;
      yield* sql`INSERT INTO provider_session_runtime(thread_id,provider_name,adapter_key,status,last_seen_at,runtime_payload_json)
        VALUES ('thread-1','codex','codex','ready','now','{"historyReconciliationRequired":{"eventId":"lost","turnId":"turn-1"}}')`;
      assert.equal((yield* read()).completedReply?.status, "empty");
      assert.equal((yield* read("message-1")).completedReply?.status, "incomplete");
      yield* sql`UPDATE provider_session_runtime SET runtime_payload_json='{"historyReconciliationRequired":{"eventId":"other","turnId":"turn-2"}}'`;
      yield* sql`UPDATE projection_thread_messages SET attachments_json='[{}]' WHERE message_id='question'`;
      const withUpload = (yield* read()).completedReply;
      assert.isTrue(
        withUpload?.status === "found" &&
          withUpload.requestHasAttachments &&
          !withUpload.hasAttachments,
      );
      yield* sql`UPDATE projection_turns SET pending_message_id='question' WHERE turn_id='turn-1'`;
      yield* sql`DELETE FROM provider_turn_deliveries WHERE delivery_id IN ('steer','start')`;
      yield* sql`UPDATE projection_thread_messages SET text=${"x".repeat(260000)} WHERE message_id='question'`;
      const large = (yield* read()).completedReply;
      assert.isTrue(
        large?.status === "found" && large.requestOmitted && large.originalRequest === null,
      );
      yield* sql`UPDATE thread_message_authorship SET source='automation'`;
      const auto = (yield* read()).completedReply;
      assert.isTrue(
        auto?.status === "found" && !auto.requestOmitted && auto.originalRequest === null,
      );
      yield* sql`UPDATE projection_thread_messages SET text=${"\n".repeat(140000) + "end"} WHERE message_id='message-1'`;
      assert.equal((yield* read()).completedReply?.status, "tooLarge");
      yield* sql`UPDATE projection_turns SET state='error'`;
      assert.equal((yield* read()).completedReply?.status, "empty");
      yield* sql`UPDATE projection_threads SET archived_at='2026-04-02T00:00:00Z'`;
      assert.equal((yield* read()).completedReply?.status, "unavailable");
    }),
  );
  it.effect("can page older work when alignment leaves an empty activity stream", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      yield* seedProjectionFixture(sql);
      yield* sql`UPDATE projection_thread_activities
        SET turn_id = 'older-turn', created_at = '2026-04-01T08:00:00.000Z'`;
      const tail = yield* query.getThreadTailDetails({
        threadId: asThreadId("thread-1"),
        messageLimit: 1,
      });
      assert.deepEqual(tail.activities, []);
      assert.isTrue(tail.hasOlderActivities);
      assert.isNotNull(tail.oldestLoadedActivityCursor);
      const page = yield* query.getThreadHistoryPage({
        threadId: asThreadId("thread-1"),
        beforeMessageCursor: null,
        beforeCheckpointTurnCount: null,
        beforeCommandExecutionCursor: null,
        activityCursor: tail.oldestLoadedActivityCursor,
      });
      assert.isAbove(page.activities.length, 0);
      assert.equal(page.activities.at(-1)?.id, asEventId("activity-1"));
    }),
  );
  it.effect("bounds a long single turn and pages every message without gaps", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      yield* seedProjectionFixture(sql);
      yield* sql`DELETE FROM projection_thread_messages`;
      const ids = Array.from({ length: 900 }, (_, index) => String(index).padStart(4, "0"));
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
        )
        SELECT value, 'thread-1', 'turn-1', 'assistant', ${"x".repeat(8000)}, 0,
          '2026-04-01T09:00:04.000Z', '2026-04-01T09:00:05.000Z'
        FROM json_each(${JSON.stringify(ids)})
      `;
      const tail = yield* query.getThreadTailDetails({ threadId: asThreadId("thread-1") });
      assert.isBelow(Buffer.byteLength(JSON.stringify(tail)), 1_048_576);
      assert.isBelow(tail.messages.length, 120);
      const loaded = tail.messages.map((message) => String(message.id));
      let cursor = tail.oldestLoadedMessageCursor;
      let hasOlder = tail.hasOlderMessages;
      while (hasOlder) {
        const page = yield* query.getThreadHistoryPage({
          threadId: asThreadId("thread-1"),
          beforeMessageCursor: cursor,
          beforeCheckpointTurnCount: null,
          activityCursor: null,
          beforeCommandExecutionCursor: null,
        });
        assert.isAbove(page.messages.length, 0);
        assert.isBelow(Buffer.byteLength(JSON.stringify(page)), 1_048_576);
        loaded.push(...page.messages.map((message) => String(message.id)));
        cursor = page.oldestLoadedMessageCursor;
        hasOlder = page.hasOlderMessages;
      }
      assert.deepEqual(loaded.sort(), ids);
    }),
  );
  it.effect(
    "searches unloaded older messages and plans, counts occurrences and hydrates the selected plan",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        yield* seedProjectionFixture(sql);
        yield* sql`UPDATE projection_thread_messages SET text='unrelated'`;
        yield* sql`UPDATE projection_thread_proposed_plans SET plan_markdown='unrelated plan'`;
        yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at) VALUES('old-find','thread-1',NULL,'assistant','needle **Needle**',0,'2025-01-01T00:00:00Z','2025-01-01T00:00:00Z')`;
        for (let i = 0; i < MAX_THREAD_MESSAGES + 1; i++)
          yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at) VALUES(${`new-find-${i}`},'thread-1',NULL,'assistant','other',0,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`;
        yield* sql`INSERT INTO projection_thread_proposed_plans(plan_id,thread_id,turn_id,plan_markdown,created_at,updated_at) VALUES('old-plan-find','thread-1',NULL,'# Needle\n\nneedLE','2025-02-01T00:00:00Z','2025-02-01T00:00:00Z')`;
        const tail = yield* query.getThreadTailDetails({ threadId: asThreadId("thread-1") });
        assert.isFalse(tail.messages.some((message) => message.id === "old-find"));
        const first = yield* query.searchThread({
          threadId: asThreadId("thread-1"),
          query: "needle",
        });
        assert.equal(first.totalMatches, 4);
        assert.equal(first.match?.entryId, "old-find");
        assert.equal(first.match?.occurrence, 0);
        const second = yield* query.searchThread({
          threadId: asThreadId("thread-1"),
          query: "needle",
          index: 1,
        });
        assert.equal(second.match?.occurrence, 1);
        const plan = yield* query.searchThread({
          threadId: asThreadId("thread-1"),
          query: "needle",
          index: 2,
        });
        assert.equal(plan.match?.kind, "plan");
        assert.equal(plan.match?.plan?.planMarkdown, "# Needle\n\nneedLE");
        assert.equal(
          (yield* query.searchThread({
            threadId: asThreadId("thread-1"),
            query: "needle",
            index: 4,
          })).activeIndex,
          0,
        );
      }),
  );
  it.effect("invalidates search counts after a projection change and rejects deleted threads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      yield* seedProjectionFixture(sql);
      yield* sql`UPDATE projection_thread_messages SET text='freshneedle'`;
      const leading = Object.values(ORCHESTRATION_PROJECTOR_NAMES)[0]!;
      yield* sql`UPDATE projection_state SET last_applied_sequence=1000 WHERE projector=${leading}`;
      const input = { threadId: asThreadId("thread-1"), query: "freshneedle" };
      assert.isAbove((yield* query.searchThread(input)).totalMatches, 0);
      yield* sql`UPDATE projection_thread_messages SET text='changed'`;
      yield* sql`UPDATE projection_state SET last_applied_sequence=last_applied_sequence+1 WHERE projector != ${leading}`;
      assert.equal((yield* query.searchThread(input)).totalMatches, 0);
      yield* sql`UPDATE projection_threads SET deleted_at='2026-10-19T00:00:00Z'`;
      assert.equal((yield* query.searchThread(input).pipe(Effect.result))._tag, "Failure");
    }),
  );
  it.effect(
    "searches literal Unicode text without matching hidden link targets or interpreting SQL",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        yield* seedProjectionFixture(sql);
        yield* sql`UPDATE projection_thread_messages SET text='İ ΟΣ 100%_ [visible](https://hidden-find.invalid/needle)'`;
        yield* sql`UPDATE projection_thread_proposed_plans SET plan_markdown='other'`;
        const input = { threadId: asThreadId("thread-1") };
        assert.isAbove((yield* query.searchThread({ ...input, query: "σ" })).totalMatches, 0);
        assert.isAbove((yield* query.searchThread({ ...input, query: "100%_" })).totalMatches, 0);
        assert.equal(
          (yield* query.searchThread({ ...input, query: "hidden-find" })).totalMatches,
          0,
        );
        assert.equal(
          (yield* query.searchThread({ ...input, query: "' OR 1=1 --" })).totalMatches,
          0,
        );
      }),
  );
  it.effect(
    "refuses an oversized body without silently omitting it and releases the connection",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        yield* seedProjectionFixture(sql);
        yield* sql`UPDATE projection_thread_messages SET text=${"x".repeat(2 * 1024 * 1024 + 1)}`;
        const input = { threadId: asThreadId("thread-1"), query: "oversizedneedle" };
        assert.equal((yield* query.searchThread(input).pipe(Effect.result))._tag, "Failure");
        yield* sql`UPDATE projection_thread_messages SET text='oversizedneedle'`;
        yield* sql`UPDATE projection_state SET last_applied_sequence=last_applied_sequence+1`;
        assert.isAbove((yield* query.searchThread(input)).totalMatches, 0);
      }),
  );
  it.effect("getStartupSnapshot omits heavyweight detail fields but preserves summary data", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* seedProjectionFixture(sql);

      const fullSnapshot = yield* snapshotQuery.getSnapshot();
      const startupResult = yield* snapshotQuery.getStartupSnapshot();
      const startupSnapshot = startupResult.snapshot;

      assert.equal(startupSnapshot.snapshotSequence, fullSnapshot.snapshotSequence);
      assert.equal(startupSnapshot.updatedAt, fullSnapshot.updatedAt);
      assert.equal(startupSnapshot.threads.length, 1);
      assert.equal(startupResult.threadTailDetails, null);

      const thread = startupSnapshot.threads[0];
      assert.isDefined(thread);
      assert.equal(thread.id, asThreadId("thread-1"));
      assert.equal(thread.branch, "feature/lazy-startup");
      assert.equal(thread.worktreePath, "/tmp/project-1/worktrees/thread-1");
      assert.equal(thread.messages.length, 0);
      assert.equal(thread.checkpoints.length, 0);
      assert.deepEqual(thread.tasks, []);
      assert.equal(thread.tasksTurnId, null);
      assert.equal(thread.tasksUpdatedAt, null);
      assert.equal(thread.compaction, null);
      assert.equal(thread.estimatedContextTokens, 1200);
      assert.equal(thread.sessionNotes, null);
      assert.deepEqual(thread.threadReferences, []);
      assert.deepEqual(thread.session, {
        threadId: asThreadId("thread-1"),
        status: "running",
        providerName: "codex",
        providerInstanceId: null,
        runtimeMode: "full-access",
        activeTurnId: asTurnId("turn-1"),
        lastError: null,
        lastErrorId: null,
        usageLimit: null,
        lastErrorOccurredAt: null,
        lastErrorRetryability: null,
        estimatedContextTokens: 1200,
        tokenUsageSource: "estimated",
        updatedAt: "2026-04-01T09:00:07.000Z",
      });
      assert.deepEqual(thread.latestTurn, {
        turnId: asTurnId("turn-1"),
        state: "completed",
        requestedAt: "2026-04-01T09:00:08.000Z",
        startedAt: "2026-04-01T09:00:08.000Z",
        completedAt: "2026-04-01T09:00:08.000Z",
        processingQuiescedAt: "2026-04-01T09:00:08.500Z",
        assistantMessageId: asMessageId("message-1"),
      });
      assert.deepEqual(thread.proposedPlans, [
        {
          id: "plan-1",
          turnId: asTurnId("turn-1"),
          planMarkdown: "# Lazy details",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-04-01T09:00:05.000Z",
          updatedAt: "2026-04-01T09:00:05.500Z",
        },
      ]);
      assert.deepEqual(thread.activities, []);
    }),
  );

  it.effect(
    "leaves archived plans out of the startup snapshot and returns them with tail details",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;
        yield* seedProjectionFixture(sql);
        yield* sql`UPDATE projection_threads SET archived_at = '2026-04-02T00:00:00.000Z' WHERE thread_id = 'thread-1'`;

        const startup = yield* snapshotQuery.getStartupSnapshot();
        const archived = startup.snapshot.threads.find((thread) => thread.id === "thread-1")!;
        assert.deepEqual(archived.proposedPlans, []);
        assert.strictEqual(archived.proposedPlansOmitted, true);
        for (const thread of startup.snapshot.threads.filter(
          (thread) => thread.archivedAt === null,
        ))
          assert.strictEqual(thread.proposedPlansOmitted, undefined);

        const bundled = yield* snapshotQuery.getStartupSnapshot({
          detailThreadId: asThreadId("thread-1"),
        });
        assert.deepEqual(
          bundled.threadTailDetails?.proposedPlans.map((plan) => plan.id),
          ["plan-1"],
        );
        const tail = yield* snapshotQuery.getThreadTailDetails({
          threadId: asThreadId("thread-1"),
        });
        assert.deepEqual(
          tail.proposedPlans.map((plan) => plan.planMarkdown),
          ["# Lazy details"],
        );
        // Other snapshots still carry archived plans.
        const bootstrap = yield* snapshotQuery.getBootstrapSnapshot();
        const hydrated = bootstrap.threads.find((thread) => thread.id === "thread-1")!;
        assert.strictEqual(hydrated.proposedPlans.length, 1);
        assert.strictEqual(hydrated.proposedPlansOmitted, undefined);
      }),
  );

  it.effect("returns every plan with tail details, beyond the live retention cap", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProjectionFixture(sql);
      for (let index = 0; index < 201; index++) {
        const createdAt = new Date(Date.UTC(2025, 0, 1, 0, 0, index)).toISOString();
        yield* sql`INSERT INTO projection_thread_proposed_plans(plan_id,thread_id,turn_id,plan_markdown,created_at,updated_at) VALUES(${`extra-plan-${index}`},'thread-1',NULL,'# Extra',${createdAt},${createdAt})`;
      }
      const expected = 202;
      const tail = yield* snapshotQuery.getThreadTailDetails({ threadId: asThreadId("thread-1") });
      assert.strictEqual(tail.proposedPlans.length, expected);
      // The oldest plan, which an older approval may reference, is still there.
      assert.strictEqual(tail.proposedPlans[0]?.id, "extra-plan-0");
      const bundled = yield* snapshotQuery.getStartupSnapshot({
        detailThreadId: asThreadId("thread-1"),
      });
      assert.strictEqual(bundled.threadTailDetails?.proposedPlans.length, expected);
    }),
  );

  it.effect("preserves scheduled origin in startup summaries before thread details load", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      yield* seedProjectionFixture(sql);
      const origin = { taskId: "scheduled-task", runId: "scheduled-run" };
      yield* sql`UPDATE projection_threads SET scheduled_origin_json = ${JSON.stringify(origin)} WHERE thread_id = 'thread-1'`;
      const startup = yield* snapshotQuery.getStartupSnapshot();
      assert.deepStrictEqual(startup.snapshot.threads[0]?.scheduledOrigin, origin);
      assert.deepStrictEqual(startup.snapshot.threads[0]?.messages, []);
      const full = yield* snapshotQuery.getSnapshot();
      assert.deepStrictEqual(full.threads[0]?.scheduledOrigin, origin);
    }),
  );

  it.effect("getStartupSnapshot skips decoding thread detail JSON columns", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* seedProjectionFixture(sql);
      yield* sql`
        UPDATE projection_threads
        SET
          tasks_json = ${"not-json"},
          compaction_json = ${"not-json"},
          session_notes_json = ${"not-json"},
          thread_references_json = ${"not-json"}
        WHERE thread_id = 'thread-1'
      `;

      const startupResult = yield* snapshotQuery.getStartupSnapshot();
      const startupSnapshot = startupResult.snapshot;
      const thread = startupSnapshot.threads[0];

      assert.isDefined(thread);
      assert.equal(thread.id, asThreadId("thread-1"));
      assert.deepEqual(thread.tasks, []);
      assert.equal(thread.compaction, null);
      assert.equal(thread.sessionNotes, null);
      assert.deepEqual(thread.threadReferences, []);
      assert.equal(startupResult.threadTailDetails, null);
    }),
  );

  it.effect("getStartupSnapshot can bundle one thread's detail payload", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* seedProjectionFixture(sql);

      const startupResult = yield* snapshotQuery.getStartupSnapshot({
        detailThreadId: asThreadId("thread-1"),
      });

      assert.equal(startupResult.snapshot.threads.length, 1);
      assert.deepEqual(startupResult.threadTailDetails, {
        threadId: asThreadId("thread-1"),
        messages: [
          {
            id: asMessageId("message-1"),
            role: "assistant",
            text: "Loaded on demand",
            reasoningText: "Thinking about startup performance",
            turnId: asTurnId("turn-1"),
            streaming: false,
            createdAt: "2026-04-01T09:00:04.000Z",
            updatedAt: "2026-04-01T09:00:05.000Z",
          },
        ],
        checkpoints: [
          {
            turnId: asTurnId("turn-1"),
            checkpointTurnCount: 1,
            checkpointRef: asCheckpointRef("checkpoint-1"),
            status: "ready",
            files: [{ path: "README.md", kind: "modified", additions: 2, deletions: 1 }],
            assistantMessageId: asMessageId("message-1"),
            completedAt: "2026-04-01T09:00:08.000Z",
          },
        ],
        activities: [
          {
            id: asEventId("activity-1"),
            tone: "info",
            kind: "runtime.note",
            summary: "sidebar-safe activity",
            payload: { stage: "start" },
            turnId: asTurnId("turn-1"),
            sequence: 11,
            createdAt: "2026-04-01T09:00:06.000Z",
          },
        ],
        commandExecutions: [],
        proposedPlans: [
          {
            id: "plan-1",
            turnId: asTurnId("turn-1"),
            planMarkdown: "# Lazy details",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: "2026-04-01T09:00:05.000Z",
            updatedAt: "2026-04-01T09:00:05.500Z",
          },
        ],
        tasks: [
          {
            id: "task-1",
            content: "Implement lazy thread details",
            activeForm: "Implementing lazy thread details",
            status: "in_progress",
          },
        ],
        tasksTracking: null,
        tasksTurnId: asTurnId("turn-1"),
        tasksUpdatedAt: "2026-04-01T09:00:06.500Z",
        sessionNotes: {
          title: "Thread notes",
          currentState: "Implementing startup snapshot",
          taskSpecification: "Split startup snapshot from thread details",
          filesAndFunctions: "store.ts, ProjectionSnapshotQuery.ts",
          workflow: "default",
          errorsAndCorrections: "none",
          codebaseAndSystemDocumentation: "Projection DB read model",
          learnings: "Activities are cheap enough to keep in summary",
          keyResults: "Sidebar can render before messages load",
          worklog: "Introduced getStartupSnapshot and getThreadDetails",
          updatedAt: "2026-04-01T09:00:06.000Z",
          sourceLastInteractionAt: "2026-04-01T09:00:08.500Z",
        },
        threadReferences: [
          {
            threadId: asThreadId("thread-2"),
            relation: "research",
            createdAt: "2026-04-01T09:00:07.000Z",
          },
        ],
        hasOlderMessages: false,
        hasOlderCheckpoints: false,
        hasOlderActivities: false,
        hasOlderCommandExecutions: false,
        oldestLoadedMessageCursor: {
          createdAt: "2026-04-01T09:00:04.000Z",
          messageId: asMessageId("message-1"),
        },
        oldestLoadedCheckpointTurnCount: 1,
        oldestLoadedActivityCursor: {
          sequenceIsNull: false,
          sequence: 11,
          createdAt: "2026-04-01T09:00:06.000Z",
          activityId: asEventId("activity-1"),
        },
        oldestLoadedCommandExecutionCursor: null,
        detailSequence: startupResult.snapshot.snapshotSequence,
      });
    }),
  );

  it.effect(
    "bootstrap snapshots retain only the newest per-thread history within projector limits",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;

        yield* seedProjectionFixture(sql);

        const baseTimeMs = Date.parse("2026-04-01T10:00:00.000Z");

        for (let index = 2; index <= MAX_THREAD_MESSAGES + 3; index += 1) {
          const timestamp = new Date(baseTimeMs + index * 1_000).toISOString();
          yield* sql`
            INSERT INTO projection_thread_messages (
              message_id,
              thread_id,
              turn_id,
              role,
              text,
              reasoning_text,
              attachments_json,
              is_streaming,
              created_at,
              updated_at
            )
            VALUES (
              ${`message-${index}`},
              'thread-1',
              ${`turn-${index}`},
              'assistant',
              ${`Message ${index}`},
              NULL,
              NULL,
              0,
              ${timestamp},
              ${timestamp}
            )
          `;
        }

        for (let index = 2; index <= MAX_THREAD_PROPOSED_PLANS + 3; index += 1) {
          const timestamp = new Date(baseTimeMs + index * 2_000).toISOString();
          yield* sql`
            INSERT INTO projection_thread_proposed_plans (
              plan_id,
              thread_id,
              turn_id,
              plan_markdown,
              implemented_at,
              implementation_thread_id,
              created_at,
              updated_at
            )
            VALUES (
              ${`plan-${index}`},
              'thread-1',
              ${`turn-${index}`},
              ${`# Plan ${index}`},
              NULL,
              NULL,
              ${timestamp},
              ${timestamp}
            )
          `;
        }

        for (let index = 2; index <= MAX_THREAD_ACTIVITIES + 3; index += 1) {
          const timestamp = new Date(baseTimeMs + index * 3_000).toISOString();
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id,
              thread_id,
              turn_id,
              tone,
              kind,
              summary,
              payload_json,
              sequence,
              created_at
            )
            VALUES (
              ${`activity-${index}`},
              'thread-1',
              ${`turn-${index}`},
              'info',
              'tool.completed',
              ${`Activity ${index}`},
              ${JSON.stringify({ index })},
              ${index},
              ${timestamp}
            )
          `;
        }

        for (let index = 2; index <= MAX_THREAD_CHECKPOINTS + 3; index += 1) {
          const timestamp = new Date(baseTimeMs + index * 4_000).toISOString();
          yield* sql`
            INSERT INTO projection_turns (
              thread_id,
              turn_id,
              pending_message_id,
              assistant_message_id,
              state,
              requested_at,
              started_at,
              completed_at,
              checkpoint_turn_count,
              checkpoint_ref,
              checkpoint_status,
              checkpoint_files_json
            )
            VALUES (
              'thread-1',
              ${`turn-${index}`},
              NULL,
              ${`message-${Math.min(index, MAX_THREAD_MESSAGES + 3)}`},
              'completed',
              ${timestamp},
              ${timestamp},
              ${timestamp},
              ${index},
              ${`checkpoint-${index}`},
              'ready',
              '[]'
            )
          `;
        }

        const bootstrapSnapshot = yield* snapshotQuery.getBootstrapSnapshot();
        const bootstrapThread = bootstrapSnapshot.threads[0];
        const tail = yield* snapshotQuery.getThreadTailDetails({
          threadId: asThreadId("thread-1"),
        });

        assert.isDefined(bootstrapThread);

        assert.deepEqual(bootstrapThread.tasks, [
          {
            id: "task-1",
            content: "Implement lazy thread details",
            activeForm: "Implementing lazy thread details",
            status: "in_progress",
          },
        ]);
        assert.equal(bootstrapThread.compaction?.summary, "Compacted earlier context");
        assert.equal(bootstrapThread.sessionNotes?.title, "Thread notes");
        assert.deepEqual(bootstrapThread.threadReferences, [
          {
            threadId: asThreadId("thread-2"),
            relation: "research",
            createdAt: "2026-04-01T09:00:07.000Z",
          },
        ]);
        assert.equal(bootstrapThread.messages.length, MAX_THREAD_MESSAGES);
        assert.equal(bootstrapThread.messages[0]?.id, asMessageId("message-4"));
        assert.equal(
          bootstrapThread.messages.at(-1)?.id,
          asMessageId(`message-${MAX_THREAD_MESSAGES + 3}`),
        );
        assert.equal(bootstrapThread.proposedPlans.length, MAX_THREAD_PROPOSED_PLANS);
        assert.equal(bootstrapThread.proposedPlans[0]?.id, "plan-4");
        assert.equal(bootstrapThread.activities.length, MAX_THREAD_ACTIVITIES);
        assert.equal(bootstrapThread.activities[0]?.id, asEventId("activity-5"));
        // These synthetic activities predate every message in the bounded tail.
        assert.equal(tail.activities.length, 0);
        assert.isNotNull(tail.oldestLoadedActivityCursor);
        assert.equal(tail.hasOlderActivities, true);
        assert.equal(bootstrapThread.checkpoints.length, MAX_THREAD_CHECKPOINTS);
        assert.equal(bootstrapThread.checkpoints[0]?.turnId, asTurnId("turn-4"));
        assert.equal(
          bootstrapThread.checkpoints.at(-1)?.turnId,
          asTurnId(`turn-${MAX_THREAD_CHECKPOINTS + 3}`),
        );
      }),
  );

  it.effect("pins each snapshot response to one read transaction", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* seedProjectionFixture(sql);

      const [snapshot, bootstrapSnapshot, startupResult] = yield* expectReadTransactions(
        sql,
        Effect.all(
          [
            snapshotQuery.getSnapshot(),
            snapshotQuery.getBootstrapSnapshot(),
            snapshotQuery.getStartupSnapshot({
              detailThreadId: asThreadId("thread-1"),
            }),
          ],
          { concurrency: 1 },
        ),
      );

      assert.equal(snapshot.threads.length, 1);
      assert.equal(snapshot.threads[0]?.id, asThreadId("thread-1"));
      assert.equal(bootstrapSnapshot.threads.length, 1);
      assert.equal(bootstrapSnapshot.threads[0]?.id, asThreadId("thread-1"));
      assert.isNotNull(startupResult.threadTailDetails);
      assert.equal(startupResult.threadTailDetails.threadId, asThreadId("thread-1"));
    }),
  );

  it.effect("getThreadTailDetails and getThreadHistoryPage page thread history from the tail", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* seedProjectionFixture(sql);
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          reasoning_text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES (
          'message-0',
          'thread-1',
          'turn-0',
          'assistant',
          'Older history',
          NULL,
          NULL,
          0,
          '2026-04-01T09:00:03.000Z',
          '2026-04-01T09:00:03.500Z'
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES (
          'thread-1',
          'turn-0',
          NULL,
          'message-0',
          'completed',
          '2026-04-01T09:00:03.000Z',
          '2026-04-01T09:00:03.000Z',
          '2026-04-01T09:00:03.500Z',
          0,
          'checkpoint-0',
          'ready',
          '[]'
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        )
        VALUES
          (
            'activity-legacy',
            'thread-1',
            'turn-0',
            'info',
            'runtime.note',
            'Legacy activity',
            '{}',
            NULL,
            '2026-04-01T09:00:02.000Z'
          ),
          (
            'activity-0',
            'thread-1',
            'turn-0',
            'info',
            'runtime.note',
            'Older sequenced activity',
            '{}',
            10,
            '2026-04-01T09:00:03.000Z'
          )
      `;

      const tail = yield* snapshotQuery.getThreadTailDetails({
        threadId: asThreadId("thread-1"),
        messageLimit: 1,
        checkpointLimit: 1,
        activityLimit: 1,
      });
      const missing = yield* snapshotQuery.getThreadTailDetails({
        threadId: asThreadId("not-created-yet"),
      });
      assert.isAbove(tail.detailSequence, 0);
      assert.strictEqual(missing.detailSequence, 0);

      assert.deepEqual(
        tail.messages.map((message) => message.id),
        [asMessageId("message-1")],
      );
      assert.deepEqual(
        tail.checkpoints.map((checkpoint) => checkpoint.turnId),
        [asTurnId("turn-1")],
      );
      assert.deepEqual(
        tail.activities.map((activity) => activity.id),
        [asEventId("activity-1")],
      );
      assert.equal(tail.hasOlderMessages, true);
      assert.equal(tail.hasOlderCheckpoints, true);
      assert.equal(tail.hasOlderActivities, true);
      assert.equal(tail.hasOlderCommandExecutions, false);
      assert.deepEqual(tail.oldestLoadedMessageCursor, {
        createdAt: "2026-04-01T09:00:04.000Z",
        messageId: asMessageId("message-1"),
      });
      assert.equal(tail.oldestLoadedCheckpointTurnCount, 1);
      assert.deepEqual(tail.oldestLoadedActivityCursor, {
        sequenceIsNull: false,
        sequence: 11,
        createdAt: "2026-04-01T09:00:06.000Z",
        activityId: asEventId("activity-1"),
      });
      assert.equal(tail.oldestLoadedCommandExecutionCursor, null);

      const page = yield* snapshotQuery.getThreadHistoryPage({
        threadId: asThreadId("thread-1"),
        beforeMessageCursor: tail.oldestLoadedMessageCursor,
        beforeCheckpointTurnCount: tail.oldestLoadedCheckpointTurnCount,
        activityCursor: tail.oldestLoadedActivityCursor,
        beforeCommandExecutionCursor: null,
        messageLimit: 1,
        checkpointLimit: 1,
        activityLimit: 1,
      });

      assert.deepEqual(
        page.messages.map((message) => message.id),
        [asMessageId("message-0")],
      );
      assert.deepEqual(
        page.checkpoints.map((checkpoint) => checkpoint.turnId),
        [asTurnId("turn-0")],
      );
      assert.deepEqual(
        page.activities.map((activity) => activity.id),
        [asEventId("activity-0")],
      );
      assert.equal(page.hasOlderMessages, false);
      assert.equal(page.hasOlderCheckpoints, false);
      assert.equal(page.hasOlderActivities, true);
      assert.equal(page.hasOlderCommandExecutions, false);
      assert.deepEqual(page.oldestLoadedMessageCursor, {
        createdAt: "2026-04-01T09:00:03.000Z",
        messageId: asMessageId("message-0"),
      });
      assert.equal(page.oldestLoadedCheckpointTurnCount, 0);
      assert.deepEqual(page.oldestLoadedActivityCursor, {
        sequenceIsNull: false,
        sequence: 10,
        createdAt: "2026-04-01T09:00:03.000Z",
        activityId: asEventId("activity-0"),
      });
      assert.equal(page.oldestLoadedCommandExecutionCursor, null);

      const anchoredPage = yield* snapshotQuery.getThreadHistoryPage({
        threadId: asThreadId("thread-1"),
        anchorMessageId: asMessageId("message-0"),
        beforeMessageCursor: null,
        afterMessageCursor: null,
        beforeCheckpointTurnCount: null,
        activityCursor: null,
        beforeCommandExecutionCursor: null,
        messageLimit: 1,
      });
      assert.deepEqual(
        anchoredPage.messages.map((message) => message.id),
        [asMessageId("message-0")],
      );
      assert.deepEqual(
        anchoredPage.checkpoints.map((checkpoint) => checkpoint.turnId),
        [asTurnId("turn-0")],
      );
      assert.deepEqual(
        anchoredPage.activities.map((activity) => activity.id),
        [asEventId("activity-legacy"), asEventId("activity-0")],
      );
      assert.equal(anchoredPage.hasOlderMessages, false);
      assert.equal(anchoredPage.hasNewerMessages, true);
      assert.equal(anchoredPage.hasNewerActivities, true);
      assert.deepEqual(anchoredPage.newestLoadedMessageCursor, {
        createdAt: "2026-04-01T09:00:03.000Z",
        messageId: asMessageId("message-0"),
      });

      const forwardPage = yield* snapshotQuery.getThreadHistoryPage({
        threadId: asThreadId("thread-1"),
        beforeMessageCursor: null,
        afterMessageCursor: anchoredPage.newestLoadedMessageCursor ?? null,
        beforeCheckpointTurnCount: null,
        activityCursor: null,
        beforeCommandExecutionCursor: null,
        messageLimit: 1,
      });
      assert.deepEqual(
        forwardPage.messages.map((message) => message.id),
        [asMessageId("message-1")],
      );
      assert.equal(forwardPage.hasNewerMessages, false);

      const legacyPage = yield* snapshotQuery.getThreadHistoryPage({
        threadId: asThreadId("thread-1"),
        beforeMessageCursor: null,
        beforeCheckpointTurnCount: null,
        activityCursor: page.oldestLoadedActivityCursor,
        beforeCommandExecutionCursor: null,
        activityLimit: 1,
      });
      assert.deepEqual(
        legacyPage.activities.map((activity) => activity.id),
        [asEventId("activity-legacy")],
      );
      assert.equal(legacyPage.hasOlderActivities, false);
      assert.deepEqual(legacyPage.oldestLoadedActivityCursor, {
        sequenceIsNull: true,
        sequence: null,
        createdAt: "2026-04-01T09:00:02.000Z",
        activityId: asEventId("activity-legacy"),
      });

      yield* sql`
        WITH RECURSIVE generated(value) AS (
          SELECT 1
          UNION ALL
          SELECT value + 1 FROM generated WHERE value < 600
        )
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        )
        SELECT
          printf('activity-later-%03d', value),
          'thread-1',
          'turn-0',
          'info',
          'runtime.note',
          'Later activity',
          '{}',
          100 + value,
          '2026-04-01T10:00:00.000Z'
        FROM generated
      `;
      const activityAnchoredPage = yield* snapshotQuery.getThreadHistoryPage({
        threadId: asThreadId("thread-1"),
        anchorActivityId: asEventId("activity-0"),
        beforeMessageCursor: null,
        afterMessageCursor: null,
        afterActivityCursor: null,
        beforeCheckpointTurnCount: null,
        activityCursor: null,
        beforeCommandExecutionCursor: null,
        activityLimit: 10,
      });
      assert.equal(
        activityAnchoredPage.activities.some((activity) => activity.id === asEventId("activity-0")),
        true,
      );
      assert.equal(activityAnchoredPage.hasNewerActivities, true);
    }),
  );

  it.effect("pins each tail, history and full detail response to one read transaction", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* seedProjectionFixture(sql);
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          reasoning_text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES (
          'message-0',
          'thread-1',
          'turn-0',
          'assistant',
          'Older history',
          NULL,
          NULL,
          0,
          '2026-04-01T09:00:03.000Z',
          '2026-04-01T09:00:03.500Z'
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES (
          'thread-1',
          'turn-0',
          NULL,
          'message-0',
          'completed',
          '2026-04-01T09:00:03.000Z',
          '2026-04-01T09:00:03.000Z',
          '2026-04-01T09:00:03.500Z',
          0,
          'checkpoint-0',
          'ready',
          '[]'
        )
      `;

      const [tail, page, details] = yield* expectReadTransactions(
        sql,
        Effect.gen(function* () {
          const tail = yield* snapshotQuery.getThreadTailDetails({
            threadId: asThreadId("thread-1"),
            messageLimit: 1,
            checkpointLimit: 1,
          });
          const page = yield* snapshotQuery.getThreadHistoryPage({
            threadId: asThreadId("thread-1"),
            beforeMessageCursor: tail.oldestLoadedMessageCursor,
            beforeCheckpointTurnCount: tail.oldestLoadedCheckpointTurnCount,
            activityCursor: null,
            beforeCommandExecutionCursor: null,
            messageLimit: 1,
            checkpointLimit: 1,
          });
          const details = yield* snapshotQuery.getThreadDetails({
            threadId: asThreadId("thread-1"),
          });

          return [tail, page, details] as const;
        }),
      );

      assert.deepEqual(
        tail.messages.map((message) => message.id),
        [asMessageId("message-1")],
      );
      assert.deepEqual(
        page.messages.map((message) => message.id),
        [asMessageId("message-0")],
      );
      assert.equal(details.threadId, asThreadId("thread-1"));
      assert.equal(details.messages.length, 2);
    }),
  );

  it.effect(
    "getStartupSnapshot returns null threadTailDetails for a missing requested thread",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;

        yield* seedProjectionFixture(sql);

        const startupResult = yield* snapshotQuery.getStartupSnapshot({
          detailThreadId: asThreadId("thread-missing"),
        });

        assert.equal(startupResult.threadTailDetails, null);
        assert.equal(startupResult.snapshot.threads.length, 1);
      }),
  );

  it.effect(
    "getStartupSnapshot marks bundled thread tail details provisional with sequence 0",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;

        yield* seedProjectionFixture(sql);
        yield* sql`
        DELETE FROM projection_state
        WHERE projector = ${ORCHESTRATION_PROJECTOR_NAMES.threadMessages}
      `;

        const startupResult = yield* snapshotQuery.getStartupSnapshot({
          detailThreadId: asThreadId("thread-1"),
        });

        assert.equal(startupResult.snapshot.snapshotSequence, 0);
        assert.isNotNull(startupResult.threadTailDetails);
        assert.equal(startupResult.threadTailDetails.detailSequence, 0);
      }),
  );

  it.effect(
    "getThreadDetails returns the omitted thread detail fields with a detail sequence",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;

        yield* seedProjectionFixture(sql);

        const details = yield* snapshotQuery.getThreadDetails({
          threadId: asThreadId("thread-1"),
        });

        assert.deepEqual(details, {
          threadId: asThreadId("thread-1"),
          messages: [
            {
              id: asMessageId("message-1"),
              role: "assistant",
              text: "Loaded on demand",
              reasoningText: "Thinking about startup performance",
              turnId: asTurnId("turn-1"),
              streaming: false,
              createdAt: "2026-04-01T09:00:04.000Z",
              updatedAt: "2026-04-01T09:00:05.000Z",
            },
          ],
          checkpoints: [
            {
              turnId: asTurnId("turn-1"),
              checkpointTurnCount: 1,
              checkpointRef: asCheckpointRef("checkpoint-1"),
              status: "ready",
              files: [{ path: "README.md", kind: "modified", additions: 2, deletions: 1 }],
              assistantMessageId: asMessageId("message-1"),
              completedAt: "2026-04-01T09:00:08.000Z",
            },
          ],
          tasks: [
            {
              id: "task-1",
              content: "Implement lazy thread details",
              activeForm: "Implementing lazy thread details",
              status: "in_progress",
            },
          ],
          tasksTracking: null,
          tasksTurnId: asTurnId("turn-1"),
          tasksUpdatedAt: "2026-04-01T09:00:06.500Z",
          sessionNotes: {
            title: "Thread notes",
            currentState: "Implementing startup snapshot",
            taskSpecification: "Split startup snapshot from thread details",
            filesAndFunctions: "store.ts, ProjectionSnapshotQuery.ts",
            workflow: "default",
            errorsAndCorrections: "none",
            codebaseAndSystemDocumentation: "Projection DB read model",
            learnings: "Activities are cheap enough to keep in summary",
            keyResults: "Sidebar can render before messages load",
            worklog: "Introduced getStartupSnapshot and getThreadDetails",
            updatedAt: "2026-04-01T09:00:06.000Z",
            sourceLastInteractionAt: "2026-04-01T09:00:08.500Z",
          },
          threadReferences: [
            {
              threadId: asThreadId("thread-2"),
              relation: "research",
              createdAt: "2026-04-01T09:00:07.000Z",
            },
          ],
          detailSequence: 7,
        });
      }),
  );

  it.effect("getThreadDetails marks divergent projector state as provisional", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* seedProjectionFixture(sql);

      let sequence = 7;
      for (const projector of Object.values(ORCHESTRATION_PROJECTOR_NAMES)) {
        yield* sql`
          UPDATE projection_state
          SET
            last_applied_sequence = ${sequence},
            updated_at = '2026-04-01T09:00:09.000Z'
          WHERE projector = ${projector}
        `;
        sequence += 1;
      }

      const details = yield* snapshotQuery.getThreadDetails({
        threadId: asThreadId("thread-1"),
      });

      assert.equal(details.detailSequence, 7);
    }),
  );
});
