import type { ThreadId } from "@t3tools/contracts";

const pendingWorkspaceChoices = new Set<ThreadId>();

export function isDraftWorkspaceChoicePending(threadId: ThreadId): boolean {
  return pendingWorkspaceChoices.has(threadId);
}

export async function resolveDraftWorkspaceChoice(
  threadId: ThreadId,
  applyChoice: () => Promise<void>,
): Promise<void> {
  if (pendingWorkspaceChoices.has(threadId)) return;
  pendingWorkspaceChoices.add(threadId);
  try {
    await applyChoice();
  } finally {
    pendingWorkspaceChoices.delete(threadId);
  }
}
