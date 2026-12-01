import {
  CommandId,
  type NextTurnQueueItem,
  type NextTurnQueueSnapshot,
  type OrchestrationThread,
} from "@t3tools/contracts";
import type { mobileMethods, mobileResults } from "@t3tools/contracts/mobile/v1";
import { Effect } from "effect";
import type { NextTurnQueueDispatcherShape } from "../nextTurnQueue/Services/NextTurnQueueDispatcher.ts";
import type { NextTurnQueueStoreShape } from "../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { MobileRouteError } from "./listener.ts";
import { isDesktopInvocation } from "./replies.ts";

type Snapshot = typeof mobileResults.getQueue.Type;
type Update = typeof mobileMethods.updateQueue.Type;

function editable(item: NextTurnQueueItem) {
  return (
    item.status === "queued" &&
    !item.command.message.skillCall &&
    item.command.sourceProposedPlan == null &&
    item.command.message.text.length <= 8000
  );
}

function project(queue: NextTurnQueueSnapshot): Snapshot {
  return {
    revision: queue.revision,
    paused: queue.paused,
    reason: queue.reasonCode,
    canResume: queue.reasonCode === "manual_pause",
    items: queue.items.map((item) => ({
      itemId: item.itemId,
      updatedAt: item.updatedAt,
      text: item.command.message.text.slice(0, 8000),
      status: item.status,
      editable: editable(item),
      scheduledAt: item.notBefore,
    })),
  };
}

export function makeMobileQueue(
  store: Pick<
    NextTurnQueueStoreShape,
    "setPaused" | "replacePositions" | "updateCommand" | "softDelete"
  >,
  dispatcher: () => Promise<
    Pick<NextTurnQueueDispatcherShape, "getSnapshot" | "notify" | "promote">
  >,
) {
  return async (thread: OrchestrationThread, authorized: () => boolean, update?: Update) => {
    const queue = await dispatcher();
    const snapshot = await Effect.runPromise(queue.getSnapshot(thread.id));
    if (!authorized()) throw new MobileRouteError("forbidden");
    if (!update) return project(snapshot);
    if (thread.archivedAt || snapshot.revision !== update.revision)
      throw new MobileRouteError("stale-action");
    const { change } = update;
    await Effect.runPromise(
      Effect.gen(function* () {
        if (!authorized()) return yield* Effect.fail(new MobileRouteError("forbidden"));
        if (change.action === "pause") {
          if (change.paused && snapshot.paused)
            return yield* Effect.fail(new MobileRouteError("stale-action"));
          if (!change.paused && snapshot.reasonCode !== "manual_pause")
            return yield* Effect.fail(new MobileRouteError("host-only"));
          yield* store.setPaused({
            threadId: thread.id,
            paused: change.paused,
            expectedRevision: update.revision,
            reasonCode: change.paused ? "manual_pause" : null,
          });
        } else if (change.action === "reorder") {
          yield* store.replacePositions({
            threadId: thread.id,
            orderedItemIds: change.itemIds.map(CommandId.makeUnsafe),
            expectedRevision: update.revision,
          });
        } else {
          const item = snapshot.items.find((entry) => entry.itemId === change.itemId);
          if (!item || item.updatedAt !== change.updatedAt || item.status === "dispatching")
            return yield* Effect.fail(new MobileRouteError("stale-action"));
          const { itemId, updatedAt: expectedUpdatedAt } = item;
          if (change.action === "cancel") yield* store.softDelete({ itemId, expectedUpdatedAt });
          else if (change.action === "promote") {
            if (snapshot.paused) return yield* Effect.fail(new MobileRouteError("rejected"));
            yield* queue.promote({
              itemId,
              interruptActive: false,
              expectedRevision: update.revision,
            });
          } else {
            if (!editable(item) || !change.text.trim() || isDesktopInvocation(thread, change.text))
              return yield* Effect.fail(new MobileRouteError("invalid-request"));
            yield* store.updateCommand({
              itemId,
              expectedUpdatedAt,
              update: (command) => ({
                ...command,
                message: { ...command.message, text: change.text },
              }),
            });
          }
        }
        yield* queue.notify(thread.id);
      }),
    ).catch((error: unknown) => {
      if (error instanceof MobileRouteError) throw error;
      throw new MobileRouteError("stale-action");
    });
    if (!authorized()) throw new MobileRouteError("forbidden");
    return project(await Effect.runPromise(queue.getSnapshot(thread.id)));
  };
}
