import type { EventId } from "@t3tools/contracts";

// The manager emits asynchronously through the adapter. Only ingestion knows
// when both the usage fact and activity have committed. Never store the text here.
export function createAsidePersistence() {
  const pending = new Map<EventId, (saved: boolean) => void>();
  let activations = 0;
  function settle(id: EventId, saved: boolean) {
    pending.get(id)?.(saved);
  }
  return {
    settle,
    isActive: () => activations > 0,
    activate() {
      activations++;
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        if (--activations > 0) return;
        for (const finish of pending.values()) finish(false);
      };
    },
    async publish(id: EventId, publish: () => void, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (!activations) {
        publish();
        throw new Error("Aside persistence is unavailable.");
      }
      if (pending.has(id)) throw new Error("Duplicate aside event.");
      return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          pending.delete(id);
          clearTimeout(timer);
        };
        const timer = setTimeout(() => settle(id, false), 30_000);
        timer.unref();
        pending.set(id, (saved) => {
          cleanup();
          if (saved) resolve();
          else reject(new Error("Could not confirm that the aside and its usage were saved."));
        });
        // Publication is irrevocable. A late cancellation cannot undo it.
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
