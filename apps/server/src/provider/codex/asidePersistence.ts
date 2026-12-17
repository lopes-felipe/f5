import type { EventId } from "@t3tools/contracts";

// The manager emits asynchronously through the adapter. Only ingestion knows
// when both the usage fact and activity have committed. Never store the text here.
export function createAsidePersistence() {
  const pending = new Map<EventId, (saved: boolean) => void>();
  let active = false;
  function settle(id: EventId, saved: boolean) {
    pending.get(id)?.(saved);
  }
  return {
    settle,
    activate() {
      active = true;
      return () => {
        active = false;
        for (const finish of pending.values()) finish(false);
      };
    },
    async publish(id: EventId, publish: () => void, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (!active) throw new Error("Aside persistence is unavailable.");
      if (pending.has(id)) throw new Error("Duplicate aside event.");
      return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          pending.delete(id);
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        };
        const abort = () => {
          cleanup();
          reject(signal?.reason);
        };
        const timer = setTimeout(() => settle(id, false), 30_000);
        timer.unref();
        pending.set(id, (saved) => {
          cleanup();
          if (saved) resolve();
          else reject(new Error("Could not confirm that the aside and its usage were saved."));
        });
        signal?.addEventListener("abort", abort, { once: true });
        try {
          publish();
        } catch (cause) {
          cleanup();
          reject(cause);
        }
      });
    },
  };
}
export type AsidePersistence = ReturnType<typeof createAsidePersistence>;
