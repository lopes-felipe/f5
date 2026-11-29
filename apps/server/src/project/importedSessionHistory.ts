import {
  EventId,
  MessageId,
  type ImportedSessionMessage,
  type OrchestrationThread,
  type ThreadId,
} from "@t3tools/contracts";

export function planImportedSessionHistory(
  threadId: ThreadId,
  existing: OrchestrationThread | undefined,
  messages: ReadonlyArray<ImportedSessionMessage>,
  truncated: boolean,
) {
  const remaining = new Map(existing?.messages.map((message) => [message.id, message]));
  const changed = messages.flatMap((message, index) => {
    const messageId = MessageId.make("import:" + threadId + ":" + index);
    const previous = remaining.get(messageId);
    remaining.delete(messageId);
    return previous?.role === message.role && previous.text === message.text
      ? []
      : [{ messageId, message, replace: previous !== undefined }];
  });
  const noticeId = EventId.make("import:history-truncated:" + threadId);
  return {
    changed,
    hasExtraMessages: remaining.size > 0,
    noticeId,
    needsNotice: truncated && !existing?.activities.some((activity) => activity.id === noticeId),
  };
}
