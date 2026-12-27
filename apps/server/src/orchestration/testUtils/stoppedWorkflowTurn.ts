import { MessageId, TurnId, type ThreadId } from "@t3tools/contracts";

/** Stop leaves visible text and a ready provider, but no consumable output. */
export function stoppedWorkflowTurn(threadId: ThreadId, at: string) {
  const turnId = TurnId.makeUnsafe("stopped");
  const id = MessageId.makeUnsafe("partial");
  const session = {
    threadId,
    status: "ready",
    activeTurnId: null,
    runtimeMode: "full-access",
    providerName: "codex",
    updatedAt: at,
    lastError: null,
  } as const;
  return {
    thread: {
      id: threadId,
      session,
      latestTurn: {
        turnId,
        state: "interrupted",
        startedAt: at,
        requestedAt: at,
        completedAt: at,
        assistantMessageId: id,
      },
      messages: [
        {
          id,
          turnId,
          role: "assistant",
          text: "Partial output",
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      ],
    },
    payload: { threadId, session, settledTurnId: turnId, settledTurnOutcome: "interrupted" },
  } as const;
}
