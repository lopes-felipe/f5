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
  const slotPrefix = "import:" + threadId + ":";
  const removed = truncated
    ? [...remaining.values()]
        .filter(
          (message) =>
            message.turnId === null &&
            message.id.startsWith(slotPrefix) &&
            /^(0|[1-9][0-9]*)$/.test(message.id.slice(slotPrefix.length)),
        )
        .map((message) => message.id)
    : [];
  return {
    changed,
    removed,
    hasExtraMessages: remaining.size > removed.length,
    noticeId,
    needsNotice: truncated && !existing?.activities.some((activity) => activity.id === noticeId),
  };
}
