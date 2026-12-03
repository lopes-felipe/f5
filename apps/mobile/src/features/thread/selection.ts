import { useEffect } from "react";
import { mobileSync } from "../../core/sync";

/**
 * Open conversation screens, oldest first. The newest one is the thread the phone follows live.
 * Sheets over a thread (queue, review, a request) don't deselect it, and closing a thread pushed
 * over another goes back to following the one beneath.
 */
const stack: { token: symbol; threadId: string }[] = [];

function sync() {
  mobileSync.select(stack.at(-1)?.threadId ?? null);
}

export function pushSelection(threadId: string) {
  const token = Symbol(threadId);
  stack.push({ token, threadId });
  sync();
  return () => {
    const index = stack.findIndex((entry) => entry.token === token);
    if (index !== -1) stack.splice(index, 1);
    sync();
  };
}

export function selectionStack() {
  return stack.map((entry) => entry.threadId);
}

export function useThreadSelection(threadId: string | undefined, enabled: boolean) {
  useEffect(() => {
    if (!threadId || !enabled) return;
    return pushSelection(threadId);
  }, [enabled, threadId]);
}
