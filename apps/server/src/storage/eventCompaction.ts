import { Data, Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { getDatabaseDamage } from "../persistence/databaseHealth.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "../orchestration/Layers/ProjectionPipeline.ts";
import { truncateMiddleByBytes } from "../orchestration/outputTruncation.ts";

/**
 * Event compaction: shrinks the orchestration event log once projections hold
 * the state the UI reads.
 *
 * - Command output. Output streams in as many `command-execution-output-appended`
 *   events, and the command-execution projection already keeps the durable,
 *   capped copy. Once a command has completed, its output events are replaced
 *   by one event holding a head-and-tail copy of the projected output (with the
 *   total byte count), so the projection is the one full store.
 * - Streamed messages. A message streams as many `message-sent` deltas. Once
 *   the message is final, its deltas collapse into one non-streaming event
 *   with the folded text, which replays to the same message. Only events
 *   before the message's first reasoning-tokens event fold, so the count
 *   still replays after its message.
 * - Command receipts of removed output events. Output commands get a random
 *   ID each (`provider:cmd-output:<uuid>`), so no redelivery can reuse one.
 *   Message receipts are kept: delta command IDs derive from provider event
 *   IDs, some of them stable, and the receipt is what stops a redelivered
 *   delta from being appended twice.
 * - Token-estimate session updates. Providers report context and thinking
 *   tokens many times per turn, each as a `session-set` that changes nothing
 *   but those estimates. Among consecutive session updates that carry the same
 *   state otherwise, one written for a token report is removed when the update
 *   before it carries that same state and a later one in the run restates every
 *   estimate it set. The first and the last update of a run always stay, so a
 *   replay passes through the same session states and ends on the same
 *   estimates. The context estimate and its source count as one value that a
 *   single later update must restate: between session updates, message events
 *   recompute the context estimate whenever the source is not the provider, so
 *   restating the two in separate updates could leave a different estimate.
 *   Their receipts are kept, for the same reason as message receipts.
 * - Superseded planning workflow updates ({@link compactWorkflowEvents}). Each
 *   `project.workflow-upserted` stores the whole workflow, and both projections
 *   replace the stored workflow with it, so only the newest matters. Older
 *   updates are removed once a newer one for the same workflow is an hour old
 *   and projected. A workflow's first event and the update before a deletion
 *   stay.
 *
 * A thread is compacted once it has been idle for an hour and has no active
 * turn, and only when every projector has applied all of its events, so the
 * rewritten events are never applied again in normal operation. Replaying the
 * log from the start (a projector rebuild) still yields every message and
 * command, with command output reduced to the compacted copy.
 *
 * The SQLite connection is shared and synchronous, so the scan is paged, every
 * write transaction packs whole groups toward {@link MAX_EVENTS_PER_TRANSACTION}
 * events (larger groups run alone), and the time
 * budget is checked between pages and transactions. Work stopped by the
 * budget resumes on the next pass: compacted groups are no longer eligible. A
 * group whose payloads cannot be parsed is skipped; a thread that fails is
 * retried after {@link FAILED_THREAD_RETRY_MS}.
 *
 * Each visit scans the thread from the start, not from its watermark: a group
 * left alone earlier (a command or message still open then) can continue past
 * the watermark, and must be compacted as a whole. Events before the watermark
 * are already compacted, so the rescan reads small payloads.
 */

export const EVENT_COMPACTION_IDLE_MS = 60 * 60 * 1_000;
/** Size of the copy of a command's output kept in the event log. */
export const COMPACTED_COMMAND_OUTPUT_MAX_BYTES = 16 * 1_024;
export const MAX_EVENTS_PER_TRANSACTION = 2_000;
export const MAX_EVENTS_PER_GROUP = 50_000;
export const FAILED_THREAD_RETRY_MS = 24 * 60 * 60 * 1_000;
const COMPACTED_COMMAND_OUTPUT_HEAD_BYTES = 8 * 1_024;
const SCAN_PAGE_SIZE = 1_000;
const SEQUENCES_PER_STATEMENT = 500;
const OUTPUT_COMMAND_ID_PREFIX = "provider:cmd-output:";

const OUTPUT_EVENT = "thread.command-execution-output-appended";
const MESSAGE_EVENT = "thread.message-sent";
const REASONING_TOKENS_EVENT = "thread.message-reasoning-tokens-added";
const SESSION_EVENT = "thread.session-set";
/** Session fields a token report changes, as bit flags in scan order. */
const SESSION_ESTIMATE_PATHS = [
  "$.session.estimatedContextTokens",
  "$.session.estimatedThinkingTokens",
  "$.session.tokenUsageSource",
  "$.session.modelContextWindowTokens",
] as const;
/** Flags of the context estimate and its source, which message events read and rewrite together. */
const CONTEXT_ESTIMATE_FLAGS = 1 | 4;
/** Commands `ProviderRuntimeIngestion` dispatches for a token report and nothing else. */
const TOKEN_REPORT_COMMAND_ID = /^provider:.*:thread-(?:token-usage|thinking-tokens)-set$/u;
const SESSION_UPDATES_PER_GROUP = 1_000;
const WORKFLOW_CREATED_EVENT = "project.workflow-created";
const WORKFLOW_UPSERTED_EVENT = "project.workflow-upserted";
const WORKFLOW_DELETED_EVENT = "project.workflow-deleted";
const WORKFLOW_SCAN_KEY = "@workflow-scan";
/** Workflow payloads run to tens of kilobytes, so pages stay small. */
const WORKFLOW_SCAN_PAGE_SIZE = 25;

export interface EventCompactionResult {
  readonly threadsCompacted: number;
  readonly commandOutputsCompacted: number;
  readonly messagesCompacted: number;
  /** Token-estimate session updates removed. */
  readonly sessionUpdatesCompacted: number;
  readonly eventsRemoved: number;
  readonly receiptsRemoved: number;
  /** Approximate payload bytes removed from the event log. */
  readonly bytesRemoved: number;
  /** Groups left alone because a payload could not be parsed. */
  readonly groupsSkipped: number;
  /** Threads that failed; each is retried after a day. */
  readonly threadsFailed: number;
  /** False when the time budget ran out before every candidate thread was finished. */
  readonly complete: boolean;
}

export function compactCommandOutputCopy(output: string): {
  readonly chunk: string;
  readonly truncated: boolean;
} {
  const totalBytes = Buffer.byteLength(output, "utf8");
  const result = truncateMiddleByBytes(output, {
    maxBytes: COMPACTED_COMMAND_OUTPUT_MAX_BYTES,
    headBytes: COMPACTED_COMMAND_OUTPUT_HEAD_BYTES,
    marker: `\n\n[... output compacted; ${totalBytes} bytes in total ...]\n\n`,
  });
  return { chunk: result.output, truncated: result.truncated };
}

interface MessagePayload {
  readonly text: string;
  readonly reasoningText?: string;
  readonly skillCall?: unknown;
  readonly attachments?: unknown;
  readonly streaming: boolean;
  readonly createdAt: string;
  readonly [key: string]: unknown;
}

/**
 * Folds a message's `message-sent` payloads, oldest first, the way the
 * projections do: a streaming delta appends, a final payload replaces unless
 * its text is empty. Returns one final payload that replays to the same message.
 */
export function foldMessagePayloads(payloads: ReadonlyArray<MessagePayload>): MessagePayload {
  const first = payloads[0]!;
  let text = first.text;
  let reasoningText = first.reasoningText;
  let skillCall = first.skillCall;
  let attachments = first.attachments;
  for (const payload of payloads.slice(1)) {
    text = payload.streaming
      ? `${text}${payload.text}`
      : payload.text.length === 0
        ? text
        : payload.text;
    if (payload.reasoningText !== undefined) {
      reasoningText = payload.streaming
        ? `${reasoningText ?? ""}${payload.reasoningText}`
        : payload.reasoningText.length === 0
          ? reasoningText
          : payload.reasoningText;
    }
    skillCall = payload.skillCall ?? skillCall;
    attachments = payload.attachments ?? attachments;
  }
  const folded: Record<string, unknown> = {
    ...payloads[payloads.length - 1]!,
    text,
    reasoningText,
    skillCall,
    attachments,
    streaming: false,
    createdAt: first.createdAt,
  };
  for (const key of ["reasoningText", "skillCall", "attachments"]) {
    if (folded[key] === undefined) delete folded[key];
  }
  return folded as MessagePayload;
}

class MalformedEventPayload extends Data.TaggedError("MalformedEventPayload")<{
  readonly sequence: number;
  readonly cause: unknown;
}> {}

const parsePayload = <T>(
  sequence: number,
  payloadJson: string,
  isValid: (value: Record<string, unknown>) => boolean,
) =>
  Effect.try({
    try: () => {
      const value: unknown = JSON.parse(payloadJson);
      if (
        typeof value !== "object" ||
        value === null ||
        !isValid(value as Record<string, unknown>)
      ) {
        throw new Error("unexpected payload shape");
      }
      return value as T;
    },
    catch: (cause) => new MalformedEventPayload({ sequence, cause }),
  });

const isOutputPayload = (value: Record<string, unknown>) => typeof value.chunk === "string";
const isMessagePayload = (value: Record<string, unknown>) =>
  typeof value.text === "string" &&
  typeof value.streaming === "boolean" &&
  typeof value.createdAt === "string" &&
  (value.reasoningText === undefined || typeof value.reasoningText === "string");

interface SessionUpdate {
  readonly sequence: number;
  readonly bytes: number;
  /** Bit flags of the estimates this update sets (see SESSION_ESTIMATE_PATHS). */
  readonly estimates: number;
  readonly tokenReport: boolean;
}

/**
 * Which updates of one run (consecutive session updates with the same state
 * apart from the estimates) can go: token reports that are neither first nor
 * last and whose every estimate a later update restates. An update that sets
 * the context estimate or its source needs one later update that sets both.
 */
export function removableSessionUpdates(
  run: ReadonlyArray<SessionUpdate>,
): ReadonlyArray<SessionUpdate> {
  const removable: SessionUpdate[] = [];
  let restatedLater = 0;
  let contextRestatedLater = false;
  for (let index = run.length - 1; index > 0; index -= 1) {
    const update = run[index]!;
    const setsContext = (update.estimates & CONTEXT_ESTIMATE_FLAGS) !== 0;
    if (
      index < run.length - 1 &&
      update.tokenReport &&
      (update.estimates & ~CONTEXT_ESTIMATE_FLAGS & ~restatedLater) === 0 &&
      (!setsContext || contextRestatedLater)
    ) {
      removable.push(update);
    }
    restatedLater |= update.estimates;
    contextRestatedLater ||= (update.estimates & CONTEXT_ESTIMATE_FLAGS) === CONTEXT_ESTIMATE_FLAGS;
  }
  return removable.toReversed();
}

interface EventGroup {
  readonly kind: "output" | "message" | "session";
  readonly id: string;
  readonly sequences: number[];
  /** Payload bytes of every event in the group, from the scan. */
  bytes: number;
  lastStreaming: boolean;
  lastPayloadBytes: number;
  /**
   * A message group closes at its first reasoning-tokens event: the fold
   * lands on the group's last sequence, which must stay ahead of the count
   * or a replay would apply the count before its message exists.
   */
  sealed?: boolean;
}

/**
 * One write of a group's compaction. A group's rewrite always precedes its
 * deletes, so a pass stopped between transactions leaves a log that the next
 * pass finishes and that still replays every message.
 */
type WriteOp =
  | { readonly kind: "rewrite"; readonly sequence: number; readonly payloadJson: string }
  | {
      readonly kind: "delete";
      readonly sequences: ReadonlyArray<number>;
      /** Also delete the receipts of output commands among these events. */
      readonly outputReceipts: boolean;
    };

interface PreparedGroup {
  readonly ops: ReadonlyArray<WriteOp>;
  readonly bytesRemoved: number;
}

function chunks<T>(items: ReadonlyArray<T>, size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

const deleteOps = (sequences: ReadonlyArray<number>, outputReceipts: boolean): WriteOp[] =>
  chunks(sequences, SEQUENCES_PER_STATEMENT).map((batch) => ({
    kind: "delete",
    sequences: batch,
    outputReceipts,
  }));

const opCost = (op: WriteOp) => (op.kind === "rewrite" ? 1 : op.sequences.length);

/** Events above the slowest projector's cursor are still to be projected. */
const readProjectedThrough = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cursors = yield* sql<{ readonly projector: string; readonly sequence: number }>`
    SELECT projector, last_applied_sequence AS "sequence" FROM projection_state
  `;
  const cursorByProjector = new Map(cursors.map((row) => [row.projector, row.sequence]));
  return Math.min(
    ...Object.values(ORCHESTRATION_PROJECTOR_NAMES).map((name) => cursorByProjector.get(name) ?? 0),
  );
});

export const compactThreadEvents = (input: {
  readonly nowMs: number;
  /** Stop starting new work after this long. */
  readonly maxDurationMs: number;
  readonly maxThreads?: number;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const deadlineMs = Date.now() + input.maxDurationMs;
    // Rewriting events after corruption was detected shrinks what recovery
    // can still read, so damage stops compaction like an exhausted budget.
    const damaged = () => getDatabaseDamage() !== null;
    const outOfTime = () => damaged() || Date.now() > deadlineMs;
    const totals = {
      threadsCompacted: 0,
      commandOutputsCompacted: 0,
      messagesCompacted: 0,
      sessionUpdatesCompacted: 0,
      eventsRemoved: 0,
      receiptsRemoved: 0,
      bytesRemoved: 0,
      groupsSkipped: 0,
      threadsFailed: 0,
    };

    const projectedThrough = yield* readProjectedThrough;

    const nowIso = new Date(input.nowMs).toISOString();
    const idleCutoff = new Date(input.nowMs - EVENT_COMPACTION_IDLE_MS).toISOString();
    const candidates = yield* sql<{ readonly threadId: string }>`
      SELECT thread.thread_id AS "threadId"
      FROM projection_threads AS thread
      LEFT JOIN orchestration_event_compaction AS compaction
        ON compaction.thread_id = thread.thread_id
      LEFT JOIN projection_thread_sessions AS session
        ON session.thread_id = thread.thread_id
      WHERE thread.deleted_at IS NULL
        AND thread.last_interaction_at < ${idleCutoff}
        AND (compaction.retry_after IS NULL OR compaction.retry_after <= ${nowIso})
        AND (
          session.thread_id IS NULL
          OR (session.active_turn_id IS NULL AND session.status NOT IN ('starting', 'running'))
        )
        AND EXISTS (
          SELECT 1 FROM orchestration_events AS event
          WHERE event.aggregate_kind = 'thread'
            AND event.stream_id = thread.thread_id
            AND event.sequence > COALESCE(compaction.compacted_through_sequence, 0)
        )
      ORDER BY thread.last_interaction_at ASC
      LIMIT ${input.maxThreads ?? 1_000}
    `;

    const applyOp = (op: WriteOp) =>
      Effect.gen(function* () {
        if (op.kind === "rewrite") {
          yield* sql`
            UPDATE orchestration_events SET payload_json = ${op.payloadJson}
            WHERE sequence = ${op.sequence}
          `;
          return { receiptsRemoved: 0, eventsRemoved: 0 };
        }
        let receiptsRemoved = 0;
        if (op.outputReceipts) {
          const receipts = yield* sql<{ readonly commandId: string }>`
            DELETE FROM orchestration_command_receipts
            WHERE command_id IN (
              SELECT command_id FROM orchestration_events
              WHERE sequence IN ${sql.in(op.sequences)}
                AND command_id LIKE ${`${OUTPUT_COMMAND_ID_PREFIX}%`}
            )
            RETURNING command_id AS "commandId"
          `;
          receiptsRemoved = receipts.length;
        }
        const removed = yield* sql<{ readonly sequence: number }>`
          DELETE FROM orchestration_events
          WHERE sequence IN ${sql.in(op.sequences)}
          RETURNING sequence
        `;
        return { receiptsRemoved, eventsRemoved: removed.length };
      });

    const prepareOutputGroup = (group: EventGroup) =>
      Effect.gen(function* () {
        const rows = yield* sql<{
          readonly output: string;
          readonly outputTruncated: number;
          readonly completedAt: string | null;
          readonly lastUpdatedSequence: number;
        }>`
          SELECT
            output,
            output_truncated AS "outputTruncated",
            completed_at AS "completedAt",
            last_updated_sequence AS "lastUpdatedSequence"
          FROM projection_thread_command_executions
          WHERE command_execution_id = ${group.id}
        `;
        const row = rows[0];
        const lastSequence = group.sequences[group.sequences.length - 1]!;
        if (row === undefined) {
          // No projected command (reverted away, or never recorded): its output
          // events change nothing, during replay included.
          return {
            ops: deleteOps(group.sequences, true),
            bytesRemoved: group.bytes,
          } satisfies PreparedGroup;
        }
        if (row.completedAt === null || row.lastUpdatedSequence < lastSequence) return null;
        const lastRows = yield* sql<{ readonly payloadJson: string }>`
          SELECT payload_json AS "payloadJson" FROM orchestration_events
          WHERE sequence = ${lastSequence}
        `;
        const last = lastRows[0];
        if (last === undefined) return null;
        const payload = yield* parsePayload<Record<string, unknown>>(
          lastSequence,
          last.payloadJson,
          isOutputPayload,
        );
        const copy = compactCommandOutputCopy(row.output);
        payload.chunk = copy.chunk;
        delete payload.outputTruncated;
        if (row.outputTruncated !== 0 || copy.truncated) payload.outputTruncated = true;
        const payloadJson = JSON.stringify(payload);
        return {
          ops: [
            { kind: "rewrite", sequence: lastSequence, payloadJson },
            ...deleteOps(group.sequences.slice(0, -1), true),
          ],
          bytesRemoved: group.bytes - Buffer.byteLength(payloadJson, "utf8"),
        } satisfies PreparedGroup;
      });

    const prepareMessageGroup = (group: EventGroup) =>
      Effect.gen(function* () {
        const parsed: MessagePayload[] = [];
        for (const batch of chunks(group.sequences, SEQUENCES_PER_STATEMENT)) {
          const rows = yield* sql<{
            readonly sequence: number;
            readonly payloadJson: string;
            readonly imported: number | null;
          }>`
            SELECT sequence, payload_json AS "payloadJson",
              CASE WHEN json_valid(metadata_json)
                THEN json_extract(metadata_json, '$.source') = 'agent-history-import'
              END AS imported
            FROM orchestration_events
            WHERE sequence IN ${sql.in(batch)}
            ORDER BY sequence ASC
          `;
          for (const row of rows) {
            // Import slots can be removed and reinserted with a new role and timestamp.
            if (row.imported) return null;
            parsed.push(
              yield* parsePayload<MessagePayload>(row.sequence, row.payloadJson, isMessagePayload),
            );
          }
        }
        if (parsed.length !== group.sequences.length) return null;
        if (parsed[parsed.length - 1]!.streaming) return null;
        const payloadJson = JSON.stringify(foldMessagePayloads(parsed));
        return {
          ops: [
            {
              kind: "rewrite",
              sequence: group.sequences[group.sequences.length - 1]!,
              payloadJson,
            },
            ...deleteOps(group.sequences.slice(0, -1), false),
          ],
          bytesRemoved: group.bytes - Buffer.byteLength(payloadJson, "utf8"),
        } satisfies PreparedGroup;
      });

    /** Returns false when the time budget stopped the thread before it was finished. */
    const compactThread = (threadId: string) =>
      Effect.gen(function* () {
        const heads = yield* sql<{ readonly head: number | null }>`
          SELECT MAX(sequence) AS head FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        `;
        const head = heads[0]?.head ?? null;
        if (head === null || head > projectedThrough) return true;

        const groups = new Map<string, EventGroup>();
        // The current run of session updates with one state; only its removable
        // updates are kept once it ends.
        let sessionRun: { state: string; updates: SessionUpdate[] } | undefined;
        const removableSessions: SessionUpdate[] = [];
        let cursor = 0;
        while (true) {
          if (outOfTime()) return false;
          const page = yield* sql<{
            readonly sequence: number;
            readonly eventType: string;
            readonly groupId: string | null;
            readonly streaming: number | null;
            readonly payloadBytes: number;
            readonly valid: number;
            readonly sessionState: string | null;
            readonly sessionEstimates: number | null;
            readonly commandId: string | null;
          }>`
            SELECT
              sequence,
              event_type AS "eventType",
              command_id AS "commandId",
              CASE WHEN event_type = ${SESSION_EVENT} AND json_valid(payload_json)
                THEN json_remove(
                  payload_json,
                  ${SESSION_ESTIMATE_PATHS[0]},
                  ${SESSION_ESTIMATE_PATHS[1]},
                  ${SESSION_ESTIMATE_PATHS[2]},
                  ${SESSION_ESTIMATE_PATHS[3]},
                  '$.session.updatedAt'
                )
              END AS "sessionState",
              CASE WHEN event_type = ${SESSION_EVENT} AND json_valid(payload_json)
                THEN (json_type(payload_json, ${SESSION_ESTIMATE_PATHS[0]}) IS NOT NULL)
                  + 2 * (json_type(payload_json, ${SESSION_ESTIMATE_PATHS[1]}) IS NOT NULL)
                  + 4 * (json_type(payload_json, ${SESSION_ESTIMATE_PATHS[2]}) IS NOT NULL)
                  + 8 * (json_type(payload_json, ${SESSION_ESTIMATE_PATHS[3]}) IS NOT NULL)
              END AS "sessionEstimates",
              CASE
                WHEN NOT json_valid(payload_json) THEN NULL
                WHEN event_type = ${OUTPUT_EVENT}
                  THEN json_extract(payload_json, '$.commandExecutionId')
                ELSE json_extract(payload_json, '$.messageId')
              END AS "groupId",
              CASE WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.streaming')
              END AS streaming,
              LENGTH(CAST(payload_json AS BLOB)) AS "payloadBytes",
              json_valid(payload_json) AS valid
            FROM orchestration_events
            WHERE aggregate_kind = 'thread'
              AND stream_id = ${threadId}
              AND sequence > ${cursor}
              AND sequence <= ${head}
              AND event_type IN (
                ${OUTPUT_EVENT}, ${MESSAGE_EVENT}, ${REASONING_TOKENS_EVENT}, ${SESSION_EVENT}
              )
            ORDER BY sequence ASC
            LIMIT ${SCAN_PAGE_SIZE}
          `;
          for (const row of page) {
            // An event that is not JSON cannot be attributed to a group, so no
            // group around it can be compacted safely: back the thread off.
            if (row.valid !== 1) {
              return yield* new MalformedEventPayload({
                sequence: row.sequence,
                cause: "payload is not valid JSON",
              });
            }
            if (row.eventType === SESSION_EVENT) {
              if (row.sessionState === null) continue;
              if (sessionRun?.state !== row.sessionState) {
                if (sessionRun) {
                  removableSessions.push(...removableSessionUpdates(sessionRun.updates));
                }
                sessionRun = { state: row.sessionState, updates: [] };
              }
              sessionRun.updates.push({
                sequence: row.sequence,
                bytes: row.payloadBytes,
                estimates: row.sessionEstimates ?? 0,
                tokenReport: row.commandId !== null && TOKEN_REPORT_COMMAND_ID.test(row.commandId),
              });
              continue;
            }
            if (row.groupId === null) continue;
            if (row.eventType === REASONING_TOKENS_EVENT) {
              const message = groups.get(`message:${row.groupId}`);
              if (message) message.sealed = true;
              continue;
            }
            const kind = row.eventType === OUTPUT_EVENT ? "output" : "message";
            const key = `${kind}:${row.groupId}`;
            let group = groups.get(key);
            // Later events (history repair) stay as they are, after the count.
            if (group?.sealed) continue;
            if (group === undefined) {
              group = {
                kind,
                id: row.groupId,
                sequences: [],
                bytes: 0,
                lastStreaming: false,
                lastPayloadBytes: 0,
              };
              groups.set(key, group);
            }
            group.sequences.push(row.sequence);
            group.bytes += row.payloadBytes;
            group.lastStreaming = row.streaming === 1;
            group.lastPayloadBytes = row.payloadBytes;
          }
          if (page.length < SCAN_PAGE_SIZE) break;
          cursor = page[page.length - 1]!.sequence;
          yield* Effect.yieldNow;
        }

        if (sessionRun) removableSessions.push(...removableSessionUpdates(sessionRun.updates));
        // Each removal stands alone, so a long thread's updates go in several groups.
        chunks(removableSessions, SESSION_UPDATES_PER_GROUP).forEach((updates, index) =>
          groups.set(`session:${index}`, {
            kind: "session",
            id: `session:${index}`,
            sequences: updates.map((update) => update.sequence),
            bytes: updates.reduce((sum, update) => sum + update.bytes, 0),
            lastStreaming: false,
            lastPayloadBytes: 0,
          }),
        );

        const eligible = [...groups.values()].filter((group) =>
          group.kind === "session"
            ? true
            : group.kind === "output"
              ? group.sequences.length > 1 ||
                group.lastPayloadBytes > COMPACTED_COMMAND_OUTPUT_MAX_BYTES + 1_024
              : group.sequences.length > 1 && !group.lastStreaming,
        );

        let pending: Array<{ group: EventGroup; prepared: PreparedGroup }> = [];
        let pendingCost = 0;
        const flush = Effect.gen(function* () {
          if (pending.length === 0) return;
          if (damaged()) {
            pending = [];
            pendingCost = 0;
            return;
          }
          const batch = pending;
          pending = [];
          pendingCost = 0;
          yield* Effect.uninterruptibleMask((restore) =>
            restore(
              sql.withTransaction(
                Effect.forEach(
                  batch.flatMap(({ prepared }) => prepared.ops),
                  (op) => applyOp(op).pipe(Effect.tap(() => Effect.yieldNow)),
                ),
              ),
            ).pipe(
              Effect.tap((counts) =>
                Effect.sync(() => {
                  for (const count of counts) {
                    totals.eventsRemoved += count.eventsRemoved;
                    totals.receiptsRemoved += count.receiptsRemoved;
                  }
                  for (const { group, prepared } of batch) {
                    totals.bytesRemoved += prepared.bytesRemoved;
                    if (group.kind === "output") totals.commandOutputsCompacted++;
                    else if (group.kind === "message") totals.messagesCompacted++;
                    else totals.sessionUpdatesCompacted += group.sequences.length;
                  }
                }),
              ),
            ),
          );
          yield* Effect.yieldNow;
        });

        for (const group of eligible) {
          if (outOfTime()) {
            yield* flush;
            return false;
          }
          if (group.sequences.length > MAX_EVENTS_PER_GROUP) {
            totals.groupsSkipped++;
            yield* Effect.logWarning("event compaction skipped an oversized group", {
              threadId,
              groupId: group.id,
              events: group.sequences.length,
            });
            continue;
          }
          const prepared = yield* (
            group.kind === "session"
              ? Effect.succeed({
                  ops: deleteOps(group.sequences, false),
                  bytesRemoved: group.bytes,
                } satisfies PreparedGroup)
              : group.kind === "output"
                ? prepareOutputGroup(group)
                : prepareMessageGroup(group)
          ).pipe(
            Effect.catchTag("MalformedEventPayload", (error) =>
              Effect.logWarning("event compaction skipped a group with a malformed payload", {
                threadId,
                groupId: group.id,
                sequence: error.sequence,
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    totals.groupsSkipped += 1;
                  }),
                ),
                Effect.as(null),
              ),
            ),
          );
          if (prepared === null) continue;
          const cost = prepared.ops.reduce((sum, op) => sum + opCost(op), 0);
          if (pendingCost > 0 && pendingCost + cost > MAX_EVENTS_PER_TRANSACTION) {
            yield* flush;
            if (outOfTime()) return false;
          }
          pending.push({ group, prepared });
          pendingCost += cost;
          if (pendingCost >= MAX_EVENTS_PER_TRANSACTION) yield* flush;
        }
        yield* flush;
        if (damaged()) return false;

        yield* sql`
          INSERT INTO orchestration_event_compaction (
            thread_id, compacted_through_sequence, compacted_at, retry_after
          ) VALUES (${threadId}, ${head}, ${new Date().toISOString()}, NULL)
          ON CONFLICT (thread_id) DO UPDATE SET
            compacted_through_sequence = excluded.compacted_through_sequence,
            compacted_at = excluded.compacted_at,
            retry_after = NULL
        `;
        totals.threadsCompacted += 1;
        return true;
      });

    // Backs a failing thread off so it cannot take the budget every pass.
    const recordFailure = (threadId: string) =>
      sql`
        INSERT INTO orchestration_event_compaction (
          thread_id, compacted_through_sequence, compacted_at, retry_after
        ) VALUES (
          ${threadId}, 0, ${new Date().toISOString()},
          ${new Date(Date.now() + FAILED_THREAD_RETRY_MS).toISOString()}
        )
        ON CONFLICT (thread_id) DO UPDATE SET retry_after = excluded.retry_after
      `.pipe(Effect.ignore);

    let complete = true;
    for (const candidate of candidates) {
      if (outOfTime()) {
        complete = false;
        break;
      }
      const finished = yield* compactThread(candidate.threadId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("event compaction failed for a thread", {
            threadId: candidate.threadId,
            cause,
          }).pipe(
            Effect.andThen(
              Effect.suspend(() => (damaged() ? Effect.void : recordFailure(candidate.threadId))),
            ),
            Effect.tap(() =>
              Effect.sync(() => {
                totals.threadsFailed += 1;
              }),
            ),
            Effect.as(true),
          ),
        ),
      );
      if (!finished) {
        complete = false;
        break;
      }
    }
    return { ...totals, complete } satisfies EventCompactionResult;
  });

export interface WorkflowEventCompactionResult {
  readonly eventsRemoved: number;
  /** Approximate payload bytes removed from the event log. */
  readonly bytesRemoved: number;
  /** False when the time budget ran out before the scan reached the newest eligible event. */
  readonly complete: boolean;
  /**
   * The event the scan stopped at because it is dated after `nowMs` (clock skew, restored
   * data); null otherwise. Updates after it are not compacted until an hour past that date.
   */
  readonly futureDatedEvent: { readonly sequence: number; readonly occurredAt: string } | null;
}

/**
 * Removes planning workflow updates that a newer update of the same workflow
 * has replaced.
 *
 * The scan reads workflow events in sequence order from where the last pass
 * stopped, and `orchestration_event_keep_last` holds, per workflow, the newest
 * update read so far that may still be removed. Reading another update of that
 * workflow removes the remembered one and remembers the new one. Creation and
 * deletion forget it, so a workflow's first event and its last update before a
 * deletion stay, and an update with no earlier event of its workflow (a log
 * that starts mid-history) is treated as the first. A deletion also drops the
 * workflow's row, so the table holds one row per workflow that still exists.
 * Workflow events are never removed any other way: a thread purge deletes only
 * that thread's own events.
 *
 * Only events every projector has applied and that are an hour old are read;
 * the scan stops at the first that is not, so events are always handled in
 * order. An event dated in the future therefore holds the scan until its date
 * has passed, which the result reports. Each page commits its removals
 * together with the scan position.
 */
export const compactWorkflowEvents = (input: {
  readonly nowMs: number;
  /** Stop starting new pages after this long. */
  readonly maxDurationMs: number;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const deadlineMs = Date.now() + input.maxDurationMs;
    const totals = { eventsRemoved: 0, bytesRemoved: 0 };
    const stopped = () => getDatabaseDamage() !== null || Date.now() > deadlineMs;
    const projectedThrough = yield* readProjectedThrough;
    const cutoff = new Date(input.nowMs - EVENT_COMPACTION_IDLE_MS).toISOString();
    const nowIso = new Date(input.nowMs).toISOString();
    let futureDatedEvent: WorkflowEventCompactionResult["futureDatedEvent"] = null;
    const keptKey = (workflowId: string) => `workflow:${workflowId}`;
    const position = yield* sql<{ readonly sequence: number | null }>`
      SELECT kept_sequence AS "sequence" FROM orchestration_event_keep_last
      WHERE group_key = ${WORKFLOW_SCAN_KEY}
    `;
    let cursor = position[0]?.sequence ?? 0;

    while (true) {
      if (stopped())
        return {
          ...totals,
          complete: false,
          futureDatedEvent,
        } satisfies WorkflowEventCompactionResult;
      // No payload columns here: the type index answers this without touching a payload.
      const page = yield* sql<{ readonly sequence: number; readonly occurredAt: string }>`
        SELECT sequence, occurred_at AS "occurredAt"
        FROM orchestration_events
        WHERE event_type IN (
            ${WORKFLOW_CREATED_EVENT}, ${WORKFLOW_UPSERTED_EVENT}, ${WORKFLOW_DELETED_EVENT}
          )
          AND sequence > ${cursor}
          AND sequence <= ${projectedThrough}
        ORDER BY sequence ASC
        LIMIT ${WORKFLOW_SCAN_PAGE_SIZE}
      `;
      const tooRecent = page.findIndex((row) => row.occurredAt >= cutoff);
      const ready = tooRecent === -1 ? page : page.slice(0, tooRecent);
      const blocking = tooRecent === -1 ? undefined : page[tooRecent];
      if (blocking && blocking.occurredAt > nowIso) futureDatedEvent = blocking;
      if (ready.length === 0) break;
      const rows = yield* sql<{
        readonly sequence: number;
        readonly eventType: string;
        readonly workflowId: string | null;
      }>`
        SELECT
          sequence,
          event_type AS "eventType",
          CASE WHEN json_valid(payload_json) THEN COALESCE(
            json_extract(payload_json, '$.workflow.id'),
            json_extract(payload_json, '$.workflowId')
          ) END AS "workflowId"
        FROM orchestration_events
        WHERE sequence IN ${sql.in(ready.map((row) => row.sequence))}
        ORDER BY sequence ASC
      `;
      const last = ready[ready.length - 1]!.sequence;
      const removed = yield* sql.withTransaction(
        Effect.gen(function* () {
          const counts = { events: 0, bytes: 0 };
          for (const row of rows) {
            // An event without a workflow ID belongs to no group and stays as it is.
            if (typeof row.workflowId !== "string") continue;
            const key = keptKey(row.workflowId);
            const known = yield* sql<{ readonly sequence: number | null }>`
              SELECT kept_sequence AS "sequence" FROM orchestration_event_keep_last
              WHERE group_key = ${key}
            `;
            const kept = known[0]?.sequence ?? null;
            const next =
              row.eventType === WORKFLOW_UPSERTED_EVENT && known.length > 0 ? row.sequence : null;
            if (next !== null && kept !== null) {
              const gone = yield* sql<{ readonly payloadBytes: number }>`
                DELETE FROM orchestration_events
                WHERE sequence = ${kept} AND event_type = ${WORKFLOW_UPSERTED_EVENT}
                RETURNING LENGTH(CAST(payload_json AS BLOB)) AS "payloadBytes"
              `;
              counts.events += gone.length;
              counts.bytes += gone[0]?.payloadBytes ?? 0;
            }
            if (row.eventType === WORKFLOW_DELETED_EVENT) {
              // Nothing more is expected for a deleted workflow, so its row goes too.
              yield* sql`DELETE FROM orchestration_event_keep_last WHERE group_key = ${key}`;
              continue;
            }
            yield* sql`
              INSERT INTO orchestration_event_keep_last (group_key, kept_sequence)
              VALUES (${key}, ${next})
              ON CONFLICT (group_key) DO UPDATE SET kept_sequence = excluded.kept_sequence
            `;
          }
          yield* sql`
            INSERT INTO orchestration_event_keep_last (group_key, kept_sequence)
            VALUES (${WORKFLOW_SCAN_KEY}, ${last})
            ON CONFLICT (group_key) DO UPDATE SET kept_sequence = excluded.kept_sequence
          `;
          return counts;
        }),
      );
      totals.eventsRemoved += removed.events;
      totals.bytesRemoved += removed.bytes;
      cursor = last;
      if (tooRecent !== -1) break;
      yield* Effect.yieldNow;
    }
    return {
      ...totals,
      complete: true,
      futureDatedEvent,
    } satisfies WorkflowEventCompactionResult;
  });
