import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  OrchestrationCommandExecutionId,
  type OrchestrationEvent,
  ProjectId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { createEmptyReadModel, projectEvent } from "../orchestration/projector.ts";
import { OrchestrationProjectionPipeline } from "../orchestration/Services/ProjectionPipeline.ts";
import {
  reportDatabaseCorruption,
  resetDatabaseHealthForTest,
} from "../persistence/databaseHealth.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../persistence/Services/OrchestrationEventStore.ts";
import {
  compactCommandOutputCopy,
  COMPACTED_COMMAND_OUTPUT_MAX_BYTES,
  compactThreadEvents,
  compactWorkflowEvents,
  foldMessagePayloads,
  MAX_EVENTS_PER_TRANSACTION,
  MAX_EVENTS_PER_GROUP,
  removableSessionUpdates,
} from "./eventCompaction.ts";

const layer = OrchestrationProjectionPipelineLive.pipe(
  Layer.provideMerge(OrchestrationEventStoreLive),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "f5-event-compaction-" })),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(NodeServices.layer),
);

const at = "2026-01-01T00:00:00.000Z";
const projectId = ProjectId.makeUnsafe("compaction-project");
const threadId = ThreadId.makeUnsafe("compaction-thread");
const turnId = TurnId.makeUnsafe("compaction-turn");
const commandExecutionId = OrchestrationCommandExecutionId.makeUnsafe("compaction-command");
const streamedMessageId = MessageId.makeUnsafe("streamed-message");
const openMessageId = MessageId.makeUnsafe("open-message");

let counter = 0;
const base = () => {
  counter += 1;
  return {
    eventId: EventId.makeUnsafe(`compaction-event-${counter}`),
    occurredAt: at,
    commandId: CommandId.makeUnsafe(`provider:compaction-${counter}`),
    causationEventId: null,
    correlationId: null,
    metadata: {},
  };
};

const threadEvent = (event: {
  readonly type: OrchestrationEvent["type"];
  readonly payload: unknown;
}) =>
  ({
    ...base(),
    // Output commands get random IDs in production, so their receipts can go.
    ...(event.type === "thread.command-execution-output-appended"
      ? { commandId: CommandId.makeUnsafe(`provider:cmd-output:${counter}`) }
      : {}),
    aggregateKind: "thread",
    aggregateId: threadId,
    ...event,
  }) as Omit<OrchestrationEvent, "sequence">;

const commandRecord = (completedAt: string | null) => ({
  id: commandExecutionId,
  turnId,
  providerItemId: null,
  command: "bun run test",
  title: null,
  status: completedAt === null ? "running" : "completed",
  detail: null,
  exitCode: completedAt === null ? null : 0,
  startedAt: at,
  completedAt,
  updatedAt: at,
});

const message = (input: {
  readonly messageId: MessageId;
  readonly text: string;
  readonly streaming: boolean;
  readonly createdAt?: string;
}) => ({
  threadId,
  messageId: input.messageId,
  role: "assistant",
  text: input.text,
  turnId,
  streaming: input.streaming,
  createdAt: input.createdAt ?? at,
  updatedAt: at,
});

const outputChunk = (letter: string) => letter.repeat(12 * 1024);

const seed = Effect.gen(function* () {
  const store = yield* OrchestrationEventStore;
  const sql = yield* SqlClient.SqlClient;
  const events: Array<Omit<OrchestrationEvent, "sequence">> = [
    {
      ...base(),
      aggregateKind: "project",
      aggregateId: projectId,
      type: "project.created",
      payload: {
        projectId,
        title: "Compaction",
        workspaceRoot: "/tmp/compaction",
        defaultModel: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    } as Omit<OrchestrationEvent, "sequence">,
    threadEvent({
      type: "thread.created",
      payload: {
        threadId,
        projectId,
        title: "Compaction",
        model: "gpt-5-codex",
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt: at,
        updatedAt: at,
      },
    }),
    threadEvent({
      type: "thread.command-execution-recorded",
      payload: { threadId, commandExecution: commandRecord(null) },
    }),
    ...["a", "b", "c"].map((letter) =>
      threadEvent({
        type: "thread.command-execution-output-appended",
        payload: { threadId, commandExecutionId, chunk: outputChunk(letter), updatedAt: at },
      }),
    ),
    threadEvent({
      type: "thread.command-execution-recorded",
      payload: { threadId, commandExecution: commandRecord(at) },
    }),
    ...["Hel", "lo ", "world"].map((text, index) =>
      threadEvent({
        type: "thread.message-sent",
        payload: message({
          messageId: streamedMessageId,
          text,
          streaming: true,
          createdAt: index === 0 ? at : "2026-01-01T00:00:01.000Z",
        }),
      }),
    ),
    threadEvent({
      type: "thread.message-sent",
      payload: message({ messageId: streamedMessageId, text: "", streaming: false }),
    }),
    ...["still ", "going"].map((text) =>
      threadEvent({
        type: "thread.message-sent",
        payload: message({ messageId: openMessageId, text, streaming: true }),
      }),
    ),
  ];
  for (const event of events) {
    const stored = yield* store.append(event);
    yield* sql`
      INSERT INTO orchestration_command_receipts (
        command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
      ) VALUES (
        ${stored.commandId}, ${stored.aggregateKind}, ${stored.aggregateId}, ${at},
        ${stored.sequence}, 'accepted', NULL
      )
    `;
  }
  yield* (yield* OrchestrationProjectionPipeline).bootstrap;
});

const eventCount = (type: OrchestrationEvent["type"]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events WHERE event_type = ${type}
    `;
    return rows[0]?.count ?? 0;
  });

const projectedState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const messages = yield* sql<{
    readonly messageId: string;
    readonly text: string;
    readonly isStreaming: number;
    readonly createdAt: string;
  }>`
    SELECT message_id AS "messageId", text, is_streaming AS "isStreaming", created_at AS "createdAt"
    FROM projection_thread_messages ORDER BY message_id
  `;
  const commands = yield* sql<{ readonly output: string; readonly outputTruncated: number }>`
    SELECT output, output_truncated AS "outputTruncated"
    FROM projection_thread_command_executions
  `;
  return { messages, commands };
});

describe("foldMessagePayloads", () => {
  it("folds streamed deltas into one final payload, as the projections do", () => {
    const payload = (text: string, streaming: boolean, reasoningText?: string) => ({
      text,
      streaming,
      createdAt: text.length > 0 ? `t-${text}` : "t-final",
      ...(reasoningText !== undefined ? { reasoningText } : {}),
    });
    assert.deepStrictEqual(
      foldMessagePayloads([
        payload("Hel", true, "th"),
        payload("lo", true, "ink"),
        payload("", false, ""),
      ]),
      { text: "Hello", reasoningText: "think", streaming: false, createdAt: "t-Hel" },
    );
    // A non-empty final payload replaces what streamed before it.
    assert.deepStrictEqual(foldMessagePayloads([payload("draft", true), payload("Final", false)]), {
      text: "Final",
      streaming: false,
      createdAt: "t-draft",
    });
  });

  it("keeps small command output whole and cuts large output to a head and tail", () => {
    assert.deepStrictEqual(compactCommandOutputCopy("ok\n"), { chunk: "ok\n", truncated: false });
    const large = compactCommandOutputCopy(`${"h".repeat(40_000)}${"t".repeat(40_000)}`);
    assert.isTrue(large.truncated);
    assert.isAtMost(Buffer.byteLength(large.chunk), COMPACTED_COMMAND_OUTPUT_MAX_BYTES);
    assert.include(large.chunk, "80000 bytes in total");
    assert.isTrue(large.chunk.startsWith("h") && large.chunk.endsWith("t"));
  });
});

it.layer(layer)("compactThreadEvents", (it) => {
  it.effect("compacts finished output and messages, and replays to the same projections", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seed;
      const before = yield* projectedState;
      const receiptsBefore = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_command_receipts
      `;

      const result = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.deepInclude(result, {
        threadsCompacted: 1,
        commandOutputsCompacted: 1,
        messagesCompacted: 1,
        eventsRemoved: 5,
        // Only the two removed output events' receipts: message receipts stay
        // to deduplicate redelivered deltas.
        receiptsRemoved: 2,
        complete: true,
      });
      assert.equal(yield* eventCount("thread.command-execution-output-appended"), 1);
      // The finished message collapses; the one still streaming is untouched.
      assert.equal(yield* eventCount("thread.message-sent"), 3);
      const receiptsAfter = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_command_receipts
      `;
      assert.equal(receiptsAfter[0]!.count, receiptsBefore[0]!.count - 2);

      const output = yield* sql<{ readonly payloadJson: string }>`
        SELECT payload_json AS "payloadJson" FROM orchestration_events
        WHERE event_type = 'thread.command-execution-output-appended'
      `;
      const compacted = JSON.parse(output[0]!.payloadJson) as {
        chunk: string;
        outputTruncated?: boolean;
      };
      assert.equal(compacted.chunk, compactCommandOutputCopy(before.commands[0]!.output).chunk);
      assert.isTrue(compacted.outputTruncated);

      // Projections are untouched, and a rebuild from the compacted log gives
      // the same messages and the compacted command output.
      assert.deepStrictEqual(yield* projectedState, before);
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_thread_command_executions`;
      yield* sql`
        DELETE FROM projection_state
        WHERE projector IN ('projection.thread-messages', 'projection.thread-command-executions')
      `;
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      const rebuilt = yield* projectedState;
      assert.deepStrictEqual(rebuilt.messages, before.messages);
      assert.deepStrictEqual(rebuilt.commands, [{ output: compacted.chunk, outputTruncated: 1 }]);
      assert.equal(
        before.messages.find((row) => row.messageId === streamedMessageId)?.text,
        "Hello world",
      );

      // Nothing new: the watermark skips the thread, and a forced revisit is a no-op.
      const again = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.equal(again.threadsCompacted, 0);
      yield* sql`DELETE FROM orchestration_event_compaction`;
      const revisit = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.deepInclude(revisit, { threadsCompacted: 1, eventsRemoved: 0 });
    }),
  );

  it.effect("leaves imported slot revisions intact for replay", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_events`;
      yield* sql`DELETE FROM orchestration_event_compaction`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_thread_command_executions`;
      yield* seed;
      const messageId = MessageId.makeUnsafe("import:thread:0");
      for (const [createdAt, role, text] of [
        [at, "user", "Original slot"],
        [new Date(Date.parse(at) + 60_000).toISOString(), "assistant", "Replacement slot"],
      ] as const) {
        yield* store.append({
          ...threadEvent({
            type: "thread.message-sent",
            payload: {
              ...message({ messageId, text, streaming: false, createdAt }),
              role,
              turnId: null,
            },
          }),
          metadata: { source: "agent-history-import" },
        });
      }
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      const rows = yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS payload FROM orchestration_events
        WHERE json_extract(payload_json, '$.messageId') = ${messageId}
        ORDER BY sequence
      `;
      assert.deepEqual(
        rows.map(({ payload }) => {
          const { role, createdAt } = JSON.parse(payload);
          return [role, createdAt];
        }),
        [
          ["user", at],
          ["assistant", new Date(Date.parse(at) + 60_000).toISOString()],
        ],
      );
    }),
  );

  it.effect("applies verified output repairs by sequence and replays them after compaction", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* OrchestrationEventStore;
      yield* sql`DELETE FROM orchestration_events`;
      yield* sql`DELETE FROM orchestration_event_compaction`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_thread_command_executions`;
      yield* seed;
      const [row] = yield* sql<{ readonly sequence: number }>`
        SELECT last_updated_sequence AS sequence FROM projection_thread_command_executions
      `;
      const reconcile = (input: {
        readonly commandExecutionId: OrchestrationCommandExecutionId;
        readonly expectedLastUpdatedSequence: number;
        readonly output: string;
      }) =>
        store.append(
          threadEvent({
            type: "thread.command-execution-output-reconciled",
            payload: { threadId, ...input, outputTruncated: false, updatedAt: at },
          }),
        );
      const verified = `${"v".repeat(300 * 1024)}end`;
      // A row that moved on, and an unknown command, are left alone.
      yield* reconcile({
        commandExecutionId,
        expectedLastUpdatedSequence: row!.sequence - 1,
        output: "stale",
      });
      yield* reconcile({
        commandExecutionId: OrchestrationCommandExecutionId.makeUnsafe("unknown-command"),
        expectedLastUpdatedSequence: row!.sequence,
        output: "unknown",
      });
      yield* reconcile({
        commandExecutionId,
        expectedLastUpdatedSequence: row!.sequence,
        output: verified,
      });
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      const repaired = yield* projectedState;
      assert.equal(repaired.commands.length, 1);
      // Output past the projection's cap keeps F5's head and tail.
      assert.equal(repaired.commands[0]!.outputTruncated, 1);
      assert.isTrue(repaired.commands[0]!.output.startsWith("vvv"));
      assert.isTrue(repaired.commands[0]!.output.endsWith("end"));

      const result = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.equal(result.commandOutputsCompacted, 1);
      yield* sql`DELETE FROM projection_thread_command_executions`;
      yield* sql`
        DELETE FROM projection_state WHERE projector = 'projection.thread-command-executions'
      `;
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      assert.deepStrictEqual((yield* projectedState).commands, repaired.commands);
    }),
  );

  it.effect("leaves threads alone until every projector has applied their events", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_events`;
      yield* sql`DELETE FROM orchestration_event_compaction`;
      yield* sql`DELETE FROM projection_threads`;
      yield* seed;
      yield* sql`
        UPDATE projection_state SET last_applied_sequence = 1
        WHERE projector = 'projection.thread-activities'
      `;
      const result = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.deepInclude(result, { threadsCompacted: 0, eventsRemoved: 0 });
    }),
  );

  it.effect("skips threads used within the last hour", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_events`;
      yield* sql`DELETE FROM orchestration_event_compaction`;
      yield* sql`DELETE FROM projection_threads`;
      yield* seed;
      const result = yield* compactThreadEvents({
        nowMs: Date.parse(at) + 30 * 60 * 1_000,
        maxDurationMs: 60_000,
      });
      assert.equal(result.threadsCompacted, 0);
    }),
  );

  it.effect("keeps a message's reasoning-token count after its folded message on replay", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* seed;
      const store = yield* OrchestrationEventStore;
      const repairedMessageId = MessageId.makeUnsafe("repaired-message");
      for (const event of [
        threadEvent({
          type: "thread.message-sent",
          payload: message({ messageId: repairedMessageId, text: "draft", streaming: true }),
        }),
        threadEvent({
          type: "thread.message-sent",
          payload: message({ messageId: repairedMessageId, text: "", streaming: false }),
        }),
        threadEvent({
          type: "thread.message-reasoning-tokens-added",
          payload: {
            threadId,
            messageId: repairedMessageId,
            turnId,
            tokens: 640,
            estimated: false,
            updatedAt: at,
          },
        }),
        // History repair rewrites the completed message after its count.
        threadEvent({
          type: "thread.message-sent",
          payload: message({ messageId: repairedMessageId, text: "final", streaming: false }),
        }),
      ])
        yield* store.append(event);
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;

      yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      const repaired = yield* sql<{ readonly sequence: number; readonly eventType: string }>`
        SELECT sequence, event_type AS "eventType" FROM orchestration_events
        WHERE json_extract(payload_json, '$.messageId') = ${repairedMessageId}
        ORDER BY sequence
      `;
      // Deltas before the count fold; the repair after it is left alone.
      assert.deepStrictEqual(
        repaired.map((row) => row.eventType),
        ["thread.message-sent", "thread.message-reasoning-tokens-added", "thread.message-sent"],
      );

      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_state WHERE projector = 'projection.thread-messages'`;
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      const rows = yield* sql<{ readonly text: string; readonly reasoningTokens: number | null }>`
        SELECT text, reasoning_tokens AS "reasoningTokens" FROM projection_thread_messages
        WHERE message_id = ${repairedMessageId}
      `;
      assert.deepStrictEqual(rows, [{ text: "final", reasoningTokens: 640 }]);
    }),
  );

  it.effect("commits a group larger than the transaction target as one unit", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* seed;
      const store = yield* OrchestrationEventStore;
      const extra = MAX_EVENTS_PER_TRANSACTION + 50;
      for (let index = 0; index < extra; index += 1) {
        yield* store.append(
          threadEvent({
            type: "thread.command-execution-output-appended",
            payload: { threadId, commandExecutionId, chunk: "x\n", updatedAt: at },
          }),
        );
      }
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;

      const result = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.deepInclude(result, {
        threadsCompacted: 1,
        commandOutputsCompacted: 1,
        eventsRemoved: 3 + extra - 1 + 3,
        // Only the seeded output events have receipts.
        receiptsRemoved: 3,
        complete: true,
      });
      assert.equal(yield* eventCount("thread.command-execution-output-appended"), 1);
    }),
  );

  it.effect("rolls back a whole large group and its counters when a later delete fails", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* appendRawMessages(MAX_EVENTS_PER_TRANSACTION + 50, "atomic-message");
      yield* markAllProjected;
      // Keep only this group eligible, so its first transaction is the one
      // interrupted after rewrite and multiple successful delete chunks.
      yield* sql`DELETE FROM orchestration_events WHERE json_extract(payload_json, '$.messageId') IS NOT 'atomic-message'`;
      const before =
        yield* sql`SELECT sequence, payload_json FROM orchestration_events ORDER BY sequence`;
      const target = before[1_800]!.sequence;
      yield* sql.unsafe(
        `CREATE TEMP TRIGGER compaction_fail BEFORE DELETE ON orchestration_events WHEN OLD.sequence = ${Number(target)} BEGIN SELECT RAISE(ABORT, 'injected interruption'); END`,
      );
      const failed = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      yield* sql.unsafe("DROP TRIGGER compaction_fail");
      assert.deepInclude(failed, {
        threadsFailed: 1,
        eventsRemoved: 0,
        receiptsRemoved: 0,
        bytesRemoved: 0,
        messagesCompacted: 0,
      });
      assert.deepStrictEqual(
        yield* sql`SELECT sequence, payload_json FROM orchestration_events ORDER BY sequence`,
        before,
      );
      yield* sql`DELETE FROM orchestration_event_compaction`;
      const complete = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.equal(complete.messagesCompacted, 1);
      assert.equal(complete.eventsRemoved, before.length - 1);
      const rows = yield* sql<{
        payloadJson: string;
      }>`SELECT payload_json AS "payloadJson" FROM orchestration_events`;
      assert.equal(JSON.parse(rows[0]!.payloadJson).text, "x".repeat(before.length - 1));
    }),
  );
  it.effect("interruption after rewrite rolls back before releasing the transaction", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const before =
        yield* sql`SELECT sequence, payload_json FROM orchestration_events ORDER BY sequence`;
      const rewritten = yield* Deferred.make<void>();
      const intercepted = new Proxy(sql, {
        apply(target, self, args) {
          const statement = Reflect.apply(target, self, args);
          if (String(args[0]).includes("UPDATE orchestration_events SET payload_json"))
            return statement.pipe(
              Effect.tap(() => Deferred.succeed(rewritten, undefined)),
              Effect.andThen(Effect.never),
            );
          return statement;
        },
      });
      const fiber = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 }).pipe(
        Effect.provideService(SqlClient.SqlClient, intercepted),
        Effect.forkChild,
      );
      yield* Deferred.await(rewritten);
      const attempted = yield* Deferred.make<void>();
      let writerFinished = false;
      const writer = yield* Deferred.succeed(attempted, undefined).pipe(
        Effect.andThen(
          sql`UPDATE projection_threads SET title = 'writer resumed' WHERE thread_id = ${threadId}`,
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            writerFinished = true;
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(attempted);
      yield* Effect.yieldNow;
      assert.isFalse(writerFinished);
      yield* Fiber.interrupt(fiber);
      yield* Fiber.join(writer);
      assert.isTrue(writerFinished);
      assert.deepStrictEqual(
        yield* sql`SELECT sequence, payload_json FROM orchestration_events ORDER BY sequence`,
        before,
      );
    }),
  );

  it.effect("skips groups over the safety ceiling without rewriting any payload", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* appendRawMessages(MAX_EVENTS_PER_GROUP + 1, "oversized-message");
      yield* markAllProjected;
      const result = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.equal(result.groupsSkipped, 1);
      const rows = yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_events WHERE json_extract(payload_json, '$.messageId') = 'oversized-message'`;
      assert.equal(rows[0]!.count, MAX_EVENTS_PER_GROUP + 1);
    }),
  );

  it.effect("makes no writes once database damage has been reported", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* seed;
      const before = yield* sql`SELECT COUNT(*) AS count FROM orchestration_events`;
      reportDatabaseCorruption(
        "/tmp/f5-compaction-damaged/state.sqlite",
        Object.assign(new Error("database disk image is malformed"), { errcode: 11 }),
      );
      try {
        const result = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
        assert.deepInclude(result, { threadsCompacted: 0, eventsRemoved: 0, complete: false });
        const after = yield* sql`SELECT COUNT(*) AS count FROM orchestration_events`;
        assert.deepEqual(after, before);
        const watermarks = yield* sql`SELECT * FROM orchestration_event_compaction`;
        assert.equal(watermarks.length, 0);
      } finally {
        resetDatabaseHealthForTest();
      }
    }),
  );

  it.effect("stops at the time budget without recording the thread as done", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* seed;
      const result = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: -1 });
      assert.deepInclude(result, { threadsCompacted: 0, eventsRemoved: 0, complete: false });
      const watermarks = yield* sql`SELECT * FROM orchestration_event_compaction`;
      assert.equal(watermarks.length, 0);
    }),
  );

  it.effect("skips a malformed group, and backs a thread with invalid JSON off for a day", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* seed;
      const badMessage = JSON.stringify({ threadId, messageId: "bad-message", streaming: false });
      yield* insertRawMessageEvent(badMessage);
      yield* insertRawMessageEvent(badMessage);
      yield* markAllProjected;

      const skipped = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.deepInclude(skipped, {
        threadsCompacted: 1,
        groupsSkipped: 1,
        messagesCompacted: 1,
        commandOutputsCompacted: 1,
        threadsFailed: 0,
      });

      yield* insertRawMessageEvent("not json");
      yield* markAllProjected;
      const failed = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.deepInclude(failed, { threadsCompacted: 0, threadsFailed: 1 });
      const rows = yield* sql<{ readonly retryAfter: string | null }>`
        SELECT retry_after AS "retryAfter" FROM orchestration_event_compaction
      `;
      assert.isAbove(Date.parse(rows[0]!.retryAfter!), Date.now() + 23 * 60 * 60 * 1_000);
      const waiting = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.deepInclude(waiting, { threadsCompacted: 0, threadsFailed: 0 });
    }),
  );

  it.effect("removes token-estimate session updates that a later update restates", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* OrchestrationEventStore;
      yield* reset;
      yield* seed;
      const running = { status: "running", activeTurnId: turnId };
      const ready = { status: "ready", activeTurnId: null };
      const context = (tokens: number) => ({
        estimatedContextTokens: tokens,
        tokenUsageSource: "provider",
      });
      const updates: ReadonlyArray<readonly [tag: string, session: Record<string, unknown>]> = [
        ["thread-session-set", running],
        ["thread-token-usage-set", { ...running, ...context(1_000) }],
        ["thread-thinking-tokens-set", { ...running, estimatedThinkingTokens: 500 }],
        ["thread-token-usage-set", { ...running, ...context(2_000) }],
        // Kept: the context window below is restated, this thinking count is not.
        ["thread-thinking-tokens-set", { ...running, estimatedThinkingTokens: 900 }],
        // Kept: nothing later restates the context window.
        [
          "thread-token-usage-set",
          { ...running, ...context(3_000), modelContextWindowTokens: 200_000 },
        ],
        ["thread-token-usage-set", { ...running, ...context(3_500) }],
        ["thread-session-set", ready],
        // Kept: a lifecycle update, even though it only moves an estimate.
        ["thread-session-set", { ...ready, ...context(4_000) }],
        ["thread-token-usage-set", { ...ready, ...context(4_100) }],
        ["thread-token-usage-set", { ...ready, ...context(4_200) }],
      ];
      const sequences: number[] = [];
      for (const [index, [tag, session]] of updates.entries()) {
        const stored = yield* store.append({
          ...threadEvent({
            type: "thread.session-set",
            payload: {
              threadId,
              session: {
                threadId,
                providerName: "codex",
                runtimeMode: "full-access",
                lastError: null,
                updatedAt: `2026-01-01T00:01:${String(index).padStart(2, "0")}.000Z`,
                ...session,
              },
            },
          }),
          commandId: CommandId.makeUnsafe(`provider:session-event-${index}:${tag}`),
        });
        sequences.push(stored.sequence);
        yield* sql`
          INSERT INTO orchestration_command_receipts (
            command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
          ) VALUES (
            ${stored.commandId}, 'thread', ${threadId}, ${at}, ${stored.sequence}, 'accepted', NULL
          )
        `;
        // A message after each update: with no provider usage recorded yet, a
        // message event recomputes the context estimate itself, so a replay
        // without the removed reports passes through different estimates.
        yield* store.append(
          threadEvent({
            type: "thread.message-sent",
            payload: message({
              messageId: MessageId.makeUnsafe(`between-session-updates-${index}`),
              text: "x".repeat(400 * (index + 1)),
              streaming: false,
            }),
          }),
        );
      }
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      const projectedSession = sql`
        SELECT * FROM projection_thread_sessions WHERE thread_id = ${threadId}
      `;
      const before = {
        projected: yield* projectedSession,
        replayed: yield* replayedEstimates,
      };
      assert.deepInclude(before.replayed[0]!.session, {
        status: "ready",
        estimatedContextTokens: 4_200,
        estimatedThinkingTokens: 900,
        modelContextWindowTokens: 200_000,
        tokenUsageSource: "provider",
      });
      assert.equal(before.replayed[0]!.estimatedContextTokens, 4_200);

      const result = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.deepInclude(result, {
        threadsCompacted: 1,
        sessionUpdatesCompacted: 4,
        // Five from the seeded output and message, four session updates.
        eventsRemoved: 9,
        // Receipts of removed session updates stay, to deduplicate a redelivery.
        receiptsRemoved: 2,
        complete: true,
      });
      const left = yield* sql<{ readonly sequence: number }>`
        SELECT sequence FROM orchestration_events
        WHERE event_type = 'thread.session-set' ORDER BY sequence
      `;
      assert.deepStrictEqual(
        left.map((row) => row.sequence),
        [0, 4, 5, 6, 7, 8, 10].map((index) => sequences[index]!),
      );

      // The log replays to the same session, in memory and in the projection.
      assert.deepStrictEqual(yield* replayedEstimates, before.replayed);
      yield* sql`DELETE FROM projection_thread_sessions`;
      yield* sql`DELETE FROM projection_state WHERE projector = 'projection.thread-sessions'`;
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      assert.deepStrictEqual(yield* projectedSession, before.projected);

      yield* sql`DELETE FROM orchestration_event_compaction`;
      const revisit = yield* compactThreadEvents({ nowMs: Date.now(), maxDurationMs: 60_000 });
      assert.deepInclude(revisit, { threadsCompacted: 1, eventsRemoved: 0 });
    }),
  );
});

describe("removableSessionUpdates", () => {
  const update = (sequence: number, estimates: number, tokenReport = true) => ({
    sequence,
    bytes: 1,
    estimates,
    tokenReport,
  });
  const removed = (run: ReadonlyArray<ReturnType<typeof update>>) =>
    removableSessionUpdates(run).map((entry) => entry.sequence);

  it("keeps the first and last update of a run and any estimate not restated later", () => {
    // Flags: 1 context estimate, 2 thinking estimate, 4 usage source, 8 context window.
    const context = 1 | 4;
    assert.deepStrictEqual(removed([]), []);
    assert.deepStrictEqual(removed([update(1, context)]), []);
    assert.deepStrictEqual(removed([update(1, context), update(2, context)]), []);
    assert.deepStrictEqual(
      removed([update(1, context), update(2, context), update(3, context)]),
      [2],
    );
    // 2 sets the thinking estimate, which nothing later restates.
    assert.deepStrictEqual(
      removed([update(1, 0), update(2, 2), update(3, context), update(4, context)]),
      [3],
    );
    // An update that is not a token report stays, and still restates for earlier ones.
    assert.deepStrictEqual(
      removed([update(1, 0), update(2, context), update(3, context, false), update(4, 0)]),
      [2],
    );
  });

  it("needs one later update to restate the context estimate together with its source", () => {
    // Message events between the two would recompute the estimate while the source is unsettled.
    assert.deepStrictEqual(
      removed([update(1, 0), update(2, 1 | 4), update(3, 1), update(4, 4)]),
      [],
    );
    assert.deepStrictEqual(removed([update(1, 0), update(2, 4), update(3, 1), update(4, 1)]), []);
    assert.deepStrictEqual(removed([update(1, 0), update(2, 1), update(3, 1), update(4, 1)]), []);
    assert.deepStrictEqual(
      removed([update(1, 0), update(2, 1), update(3, 4), update(4, 1 | 4), update(5, 2)]),
      [2, 3],
    );
    // The context window is independent of both: 4 restates it for 2, 3 restates the rest.
    assert.deepStrictEqual(
      removed([update(1, 0), update(2, 1 | 4 | 8), update(3, 1 | 4), update(4, 8)]),
      [2],
    );
    assert.deepStrictEqual(
      removed([update(1, 0), update(2, 1 | 4 | 8), update(3, 1 | 4), update(4, 2)]),
      [],
    );
    assert.deepStrictEqual(
      removed([update(1, 0), update(2, 1 | 4 | 8), update(3, 1 | 4), update(4, 1 | 4 | 8)]),
      [2, 3],
    );
  });
});

it.layer(layer)("compactWorkflowEvents", (it) => {
  it.effect("keeps a workflow's first event and newest update, in order and across passes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* OrchestrationEventStore;
      const pipeline = yield* OrchestrationProjectionPipeline;
      yield* reset;
      yield* seed;
      const append = (
        type: "project.workflow-created" | "project.workflow-upserted" | "project.workflow-deleted",
        id: string,
        title: string,
        occurredAt = at,
      ) =>
        store
          .append({
            ...base(),
            occurredAt,
            aggregateKind: "project",
            aggregateId: projectId,
            type,
            payload:
              type === "project.workflow-deleted"
                ? { projectId, workflowId: id, deletedAt: at }
                : { projectId, workflow: planningWorkflow(id, title) },
          } as Omit<OrchestrationEvent, "sequence">)
          .pipe(Effect.map((stored) => stored.sequence));
      const run = (nowMs = Date.now()) => compactWorkflowEvents({ nowMs, maxDurationMs: 60_000 });
      const workflowEvents = sql<{ readonly sequence: number }>`
        SELECT sequence FROM orchestration_events
        WHERE event_type LIKE 'project.workflow-%' ORDER BY sequence
      `.pipe(Effect.map((rows) => rows.map((row) => row.sequence)));
      const projected = sql`SELECT * FROM projection_planning_workflows ORDER BY workflow_id`;
      const replayed = replayedReadModel.pipe(Effect.map((model) => model.planningWorkflows));

      const created = yield* append("project.workflow-created", "workflow-a", "A1");
      yield* append("project.workflow-upserted", "workflow-a", "A2");
      // No creation event: the log starts mid-history, so this one counts as the first.
      const firstOfB = yield* append("project.workflow-upserted", "workflow-b", "B1");
      const beforeDeletion = yield* append("project.workflow-upserted", "workflow-a", "A3");
      yield* append("project.workflow-upserted", "workflow-b", "B2");
      const newestOfB = yield* append("project.workflow-upserted", "workflow-b", "B3");
      const deleted = yield* append("project.workflow-deleted", "workflow-a", "");
      // The first event after a deletion counts as the first again.
      const recreated = yield* append("project.workflow-upserted", "workflow-a", "A4");
      const newestOfA = yield* append("project.workflow-upserted", "workflow-a", "A5");
      yield* pipeline.bootstrap;
      const before = { projected: yield* projected, replayed: yield* replayed };
      assert.deepStrictEqual(before.replayed.map((workflow) => workflow.title).toSorted(), [
        "A5",
        "B3",
      ]);

      const first = yield* run();
      assert.deepInclude(first, { eventsRemoved: 2, complete: true, futureDatedEvent: null });
      assert.isAbove(first.bytesRemoved, 0);
      assert.deepStrictEqual(yield* workflowEvents, [
        created,
        firstOfB,
        beforeDeletion,
        newestOfB,
        deleted,
        recreated,
        newestOfA,
      ]);
      assert.deepStrictEqual(yield* replayed, before.replayed);
      yield* sql`DELETE FROM projection_planning_workflows`;
      yield* sql`DELETE FROM projection_state WHERE projector = 'projection.planning-workflows'`;
      yield* pipeline.bootstrap;
      assert.deepStrictEqual(yield* projected, before.projected);
      assert.deepInclude(yield* run(), { eventsRemoved: 0, complete: true });

      // An update no projector has applied yet is not read, so nothing it replaces goes.
      const unprojected = yield* append("project.workflow-upserted", "workflow-b", "B4");
      assert.deepInclude(yield* run(), { eventsRemoved: 0, complete: true });
      yield* pipeline.bootstrap;
      assert.deepInclude(yield* run(), { eventsRemoved: 1, complete: true });

      // Nor is one from the last hour, or anything after it.
      const recent = yield* append(
        "project.workflow-upserted",
        "workflow-b",
        "B5",
        new Date().toISOString(),
      );
      const afterRecent = yield* append("project.workflow-upserted", "workflow-a", "A6");
      yield* pipeline.bootstrap;
      assert.deepInclude(yield* run(), { eventsRemoved: 0, complete: true });
      assert.deepInclude(yield* run(Date.now() + 2 * 60 * 60 * 1_000), {
        eventsRemoved: 2,
        complete: true,
      });
      assert.deepStrictEqual(yield* workflowEvents, [
        created,
        firstOfB,
        beforeDeletion,
        deleted,
        recreated,
        recent,
        afterRecent,
      ]);
      assert.notInclude(yield* workflowEvents, unprojected);
      assert.deepStrictEqual((yield* replayed).map((workflow) => workflow.title).toSorted(), [
        "A6",
        "B5",
      ]);

      // Out of time or on a damaged database: no page is read.
      yield* append("project.workflow-upserted", "workflow-a", "A7");
      yield* pipeline.bootstrap;
      assert.deepInclude(yield* compactWorkflowEvents({ nowMs: Date.now(), maxDurationMs: -1 }), {
        eventsRemoved: 0,
        complete: false,
      });
    }),
  );

  it.effect("forgets a deleted workflow and reports a future-dated event holding the scan", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* OrchestrationEventStore;
      const pipeline = yield* OrchestrationProjectionPipeline;
      yield* reset;
      yield* seed;
      const append = (
        type: "project.workflow-upserted" | "project.workflow-deleted",
        id: string,
        occurredAt = at,
      ) =>
        store
          .append({
            ...base(),
            occurredAt,
            aggregateKind: "project",
            aggregateId: projectId,
            type,
            payload:
              type === "project.workflow-deleted"
                ? { projectId, workflowId: id, deletedAt: at }
                : { projectId, workflow: planningWorkflow(id, id) },
          } as Omit<OrchestrationEvent, "sequence">)
          .pipe(Effect.map((stored) => stored.sequence));
      const run = (nowMs: number) => compactWorkflowEvents({ nowMs, maxDurationMs: 60_000 });
      const workflowRows = sql<{ readonly groupKey: string }>`
        SELECT group_key AS "groupKey" FROM orchestration_event_keep_last
        WHERE group_key LIKE 'workflow:%' ORDER BY group_key
      `.pipe(Effect.map((rows) => rows.map((row) => row.groupKey)));
      const nowMs = Date.now();

      yield* append("project.workflow-upserted", "workflow-a");
      yield* append("project.workflow-upserted", "workflow-b");
      yield* append("project.workflow-upserted", "workflow-a");
      yield* pipeline.bootstrap;
      assert.deepInclude(yield* run(nowMs), { eventsRemoved: 0, futureDatedEvent: null });
      assert.deepStrictEqual(yield* workflowRows, ["workflow:workflow-a", "workflow:workflow-b"]);

      yield* append("project.workflow-deleted", "workflow-a");
      yield* pipeline.bootstrap;
      assert.deepInclude(yield* run(nowMs), { eventsRemoved: 0, futureDatedEvent: null });
      assert.deepStrictEqual(yield* workflowRows, ["workflow:workflow-b"]);

      // An event from the last hour holds the scan too, but that is not worth reporting.
      const recent = yield* append(
        "project.workflow-upserted",
        "workflow-b",
        new Date(nowMs - 60_000).toISOString(),
      );
      yield* pipeline.bootstrap;
      assert.deepInclude(yield* run(nowMs), { eventsRemoved: 0, futureDatedEvent: null });
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${recent}`;

      const occurredAt = new Date(nowMs + 3 * 60 * 60 * 1_000).toISOString();
      const future = yield* append("project.workflow-upserted", "workflow-b", occurredAt);
      yield* append("project.workflow-upserted", "workflow-b");
      yield* pipeline.bootstrap;
      const held = yield* run(nowMs);
      assert.deepInclude(held, { eventsRemoved: 0, complete: true });
      assert.deepStrictEqual(held.futureDatedEvent, { sequence: future, occurredAt });

      // Once its date is an hour past, the scan moves on (the update after it replaces it)
      // and stops reporting it.
      assert.deepInclude(yield* run(nowMs + 5 * 60 * 60 * 1_000), {
        eventsRemoved: 1,
        complete: true,
        futureDatedEvent: null,
      });
    }),
  );
});

const planningWorkflow = (id: string, title: string) => {
  const branch = (branchId: "a" | "b") => ({
    branchId,
    authorSlot: { provider: "codex", model: "gpt-5-codex" },
    authorThreadId: `${id}-thread-${branchId}`,
    planFilePath: null,
    planTurnId: null,
    revisionTurnId: null,
    reviews: [],
    status: "pending",
    error: null,
    updatedAt: at,
  });
  return {
    id,
    projectId,
    title,
    slug: id,
    requirementPrompt: "Ship it",
    plansDirectory: "plans",
    selfReviewEnabled: true,
    branchA: branch("a"),
    branchB: branch("b"),
    merge: {
      mergeSlot: { provider: "codex", model: "gpt-5-codex" },
      threadId: null,
      outputFilePath: null,
      turnId: null,
      status: "not_started",
      error: null,
      updatedAt: at,
    },
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    deletedAt: null,
  };
};

/** The read model the in-memory projector builds from the stored event log. */
const replayedReadModel = Effect.gen(function* () {
  const store = yield* OrchestrationEventStore;
  let model = createEmptyReadModel(at);
  for (const event of yield* Stream.runCollect(store.readAll())) {
    model = yield* projectEvent(model, event);
  }
  return model;
});

/** Each thread's session and thread-level token estimates after a replay. */
const replayedEstimates = replayedReadModel.pipe(
  Effect.map((model) =>
    model.threads.map((thread) => ({
      session: thread.session,
      estimatedContextTokens: thread.estimatedContextTokens,
      estimatedThinkingTokens: thread.estimatedThinkingTokens,
      modelContextWindowTokens: thread.modelContextWindowTokens,
    })),
  ),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const table of [
    "orchestration_events",
    "orchestration_command_receipts",
    "orchestration_event_compaction",
    "orchestration_event_keep_last",
    "projection_threads",
    "projection_thread_sessions",
    "projection_thread_messages",
    "projection_thread_command_executions",
    "projection_planning_workflows",
  ]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
});

/** Appends a message event the decoder would reject, bypassing the event store. */
const insertRawMessageEvent = (payloadJson: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    counter += 1;
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
      ) VALUES (
        ${`raw-event-${counter}`}, 'thread', ${threadId},
        (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
        'thread.message-sent', ${at}, NULL, NULL, NULL, 'server', ${payloadJson}, '{}'
      )
    `;
  });

/** Moves every projector past events it could not decode. */
const markAllProjected = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE projection_state
    SET last_applied_sequence = (SELECT MAX(sequence) FROM orchestration_events)
  `;
});

const appendRawMessages = (count: number, id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payload = JSON.stringify(
      message({ messageId: MessageId.makeUnsafe(id), text: "x", streaming: true }),
    );
    yield* sql`
    WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM numbers WHERE i < ${count})
    INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
      command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
    SELECT ${id} || i, 'thread', ${threadId},
      (SELECT MAX(stream_version) FROM orchestration_events WHERE stream_id = ${threadId}) + i,
      'thread.message-sent', ${at}, NULL, NULL, NULL, 'server',
      CASE WHEN i = ${count} THEN json_set(${payload}, '$.streaming', json('false'), '$.text', '') ELSE ${payload} END, '{}'
    FROM numbers
  `;
  });
