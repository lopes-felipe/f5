import type { CompletedReply, ThreadId, TurnId, MessageId, ProjectId } from "@t3tools/contracts";
import { ASSISTANT_TEXT_WHITESPACE } from "@t3tools/shared/turnAssistantMessage";
import { Effect } from "effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { projectionTurnRequest } from "../persistence/projectionTurnRequest.ts";
import { HISTORY_STREAM_BYTES } from "./historyWindow.ts";

interface ReplyRow {
  turnId: TurnId | null;
  completedAt: string;
  messageId: MessageId;
  text: string | null;
  originalRequest: string | null;
  requestOmitted: number;
  hasAttachments: number;
  requestHasAttachments: number;
}

// A single SQLite snapshot. Walk turns in request order and probe the partial
// reply index for the last substantive message. Never fetch the full history.
export function completedReplySql(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  projectId: ProjectId,
  anchor?: MessageId | null,
) {
  const exact = anchor
    ? sql`AND t.turn_id=(SELECT turn_id FROM projection_thread_messages WHERE thread_id=${threadId} AND message_id=${anchor} AND role='assistant')`
    : sql``;
  return sql<ReplyRow>`
   WITH chosen AS MATERIALIZED (
    SELECT t.turn_id,t.completed_at,${projectionTurnRequest(sql)} AS request_id,
      (SELECT message_id FROM projection_thread_messages m
       WHERE m.thread_id=t.thread_id AND m.turn_id=t.turn_id AND role='assistant' AND is_streaming=0
         AND length(trim(text,${ASSISTANT_TEXT_WHITESPACE}))>0
       ORDER BY created_at DESC,message_id DESC LIMIT 1) AS reply_id
    FROM projection_turns t
    WHERE t.thread_id=${threadId} AND t.turn_id IS NOT NULL AND t.state='completed'
      AND t.completed_at IS NOT NULL ${exact} AND reply_id IS NOT NULL
      -- Session settlement can precede the last buffered message. A pending
      -- receipt also covers output that has not reached the message table yet.
      AND NOT EXISTS (SELECT 1 FROM provider_terminal_events e
        WHERE e.thread_id=t.thread_id AND e.turn_id=t.turn_id AND e.applied_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM provider_session_runtime r
        WHERE r.thread_id=t.thread_id
          AND json_extract(r.runtime_payload_json,'$.historyReconciliationRequired.eventId') IS NOT NULL
          AND COALESCE(json_extract(r.runtime_payload_json,'$.historyReconciliationRequired.turnId'),t.turn_id)=t.turn_id)
      AND t.turn_id NOT IN (SELECT turn_id FROM projection_thread_messages
        WHERE thread_id=${threadId} AND role='assistant' AND is_streaming=1 AND turn_id IS NOT NULL)
    ORDER BY t.requested_at DESC,t.turn_id DESC LIMIT 1
   )
   SELECT c.turn_id AS "turnId",c.completed_at AS "completedAt",m.message_id AS "messageId",
     CASE WHEN length(CAST(m.text AS BLOB))<=${HISTORY_STREAM_BYTES} THEN m.text END AS text,
     CASE WHEN length(CAST(u.text AS BLOB))<=${HISTORY_STREAM_BYTES} THEN u.text END AS "originalRequest",
     length(CAST(u.text AS BLOB))>${HISTORY_STREAM_BYTES} AS "requestOmitted",
     COALESCE(m.attachments_json,'[]')!='[]' AS "hasAttachments",
     COALESCE(u.attachments_json,'[]')!='[]' AS "requestHasAttachments"
   FROM projection_threads s JOIN projection_projects p ON p.project_id=s.project_id
   LEFT JOIN chosen c ON 1
   LEFT JOIN projection_thread_messages m ON m.thread_id=s.thread_id AND m.message_id=c.reply_id
   LEFT JOIN projection_thread_messages u ON u.thread_id=s.thread_id AND u.message_id=c.request_id
     AND u.role='user' AND (u.turn_id IS NULL OR u.turn_id=c.turn_id)
     AND EXISTS (SELECT 1 FROM thread_message_authorship a WHERE a.thread_id=u.thread_id AND a.message_id=u.message_id AND a.source='human')
   WHERE s.thread_id=${threadId} AND s.project_id=${projectId} AND p.deleted_at IS NULL
     AND s.archived_at IS NULL AND s.deleted_at IS NULL AND s.scheduled_origin_json IS NULL AND s.side_chat_of IS NULL`;
}

export function readCompletedReply(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  projectId: ProjectId,
  anchor?: MessageId | null,
) {
  return Effect.gen(function* () {
    const [row] = yield* completedReplySql(sql, threadId, projectId, anchor);
    if (!row) return { status: "unavailable" } as const;
    if (!row.turnId || (anchor && anchor !== row.messageId))
      return { status: anchor ? "incomplete" : "empty" } as const;
    if (row.text === null) return { status: "tooLarge" } as const;
    const found: CompletedReply = {
      status: "found",
      threadId,
      turnId: row.turnId,
      messageId: row.messageId,
      completedAt: row.completedAt,
      text: row.text,
      originalRequest: row.originalRequest,
      requestOmitted: !!row.requestOmitted,
      hasAttachments: !!row.hasAttachments,
      requestHasAttachments: !!row.requestHasAttachments,
    };
    if (Buffer.byteLength(JSON.stringify(found)) <= HISTORY_STREAM_BYTES) return found;
    const withoutRequest = { ...found, originalRequest: null, requestOmitted: true };
    return Buffer.byteLength(JSON.stringify(withoutRequest)) <= HISTORY_STREAM_BYTES
      ? withoutRequest
      : ({ status: "tooLarge" } as const);
  });
}
