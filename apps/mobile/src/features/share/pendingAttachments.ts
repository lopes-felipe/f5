import { create } from "zustand";

/**
 * Photos shared from another app, waiting for their conversation's composer to upload them.
 * Uploads need the thread open and the host connected, so the composer takes them when it can.
 */
export const usePendingAttachments = create<{
  byThread: Readonly<Record<string, readonly string[]>>;
}>(() => ({ byThread: {} }));

export function queueSharedImages(threadId: string, uris: readonly string[]) {
  if (!uris.length) return;
  usePendingAttachments.setState(({ byThread }) => ({
    byThread: { ...byThread, [threadId]: [...(byThread[threadId] ?? []), ...uris] },
  }));
}

/** Removes and returns the next waiting photo for the thread. */
export function takeSharedImage(threadId: string): string | undefined {
  const waiting = usePendingAttachments.getState().byThread[threadId];
  if (!waiting?.length) return undefined;
  const [next, ...rest] = waiting;
  usePendingAttachments.setState(({ byThread }) => {
    const { [threadId]: _taken, ...others } = byThread;
    return { byThread: rest.length ? { ...others, [threadId]: rest } : others };
  });
  return next;
}
