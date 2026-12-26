import {
  isAdmittedDeliveryQueueItem,
  type NextTurnQueueItem,
  type ThreadId,
} from "@t3tools/contracts";
import { Effect } from "effect";
import type { NextTurnQueueError } from "../Errors.ts";
import type { NextTurnQueueStoreShape, QueueHold } from "../Services/NextTurnQueueStore.ts";

type Check<E, A> = (threadId: ThreadId) => Effect.Effect<A, E>;

export function makeQueueHoldReconciler(input: {
  readonly store: NextTurnQueueStoreShape;
  readonly deliveryState: (
    item: NextTurnQueueItem,
  ) => Effect.Effect<string | undefined, NextTurnQueueError>;
  readonly hasBlockingDelivery: (
    threadId: ThreadId,
    items: ReadonlyArray<NextTurnQueueItem>,
  ) => Effect.Effect<boolean, NextTurnQueueError>;
  readonly hasPendingStart: Check<NextTurnQueueError, boolean>;
  readonly previousTurnSucceeded: Check<NextTurnQueueError, boolean>;
  readonly workspaceReady: (
    threadId: ThreadId,
    hold: QueueHold,
  ) => Effect.Effect<boolean, NextTurnQueueError>;
}) {
  const { store } = input;
  const delivery = (threadId: ThreadId) =>
    Effect.gen(function* () {
      let queue = yield* store.listByThread(threadId);
      let changed = false;
      for (const item of queue.items) {
        if (!isAdmittedDeliveryQueueItem(item)) continue;
        const state = yield* input.deliveryState(item);
        if (state === "accepted") {
          yield* store.completeDelivery({ commandId: item.command.commandId });
          changed = true;
        } else if (state === "abandoned") {
          yield* store.discardDelivery({ commandId: item.command.commandId });
          changed = true;
        }
      }
      if (changed) queue = yield* store.listByThread(threadId);
      const hold = queue.state.holds.find((hold) => hold.kind === "delivery");
      if (!hold) return changed;
      if (
        queue.items.some(
          (item) =>
            item.status === "failed" &&
            (hold.reasonCode === "dispatch_rejected"
              ? hold.token === null || item.itemId === hold.token
              : item.command.commandId === hold.token),
        )
      )
        return changed;
      if (yield* input.hasBlockingDelivery(threadId, queue.items)) return changed;
      const released = yield* store
        .releaseHold({
          threadId,
          kind: "delivery",
          actor: "reconciler",
          expectedRevision: queue.state.revision,
        })
        .pipe(Effect.catchTag("NextTurnQueueConflictError", () => Effect.succeed(false)));
      return changed || released;
    });

  const reconcile = (threadId: ThreadId) =>
    Effect.gen(function* () {
      let queue = yield* store.listByThread(threadId);
      if (
        queue.state.holds.some((hold) => hold.kind === "delivery") ||
        queue.items.some(isAdmittedDeliveryQueueItem)
      ) {
        if (yield* delivery(threadId)) queue = yield* store.listByThread(threadId);
      }
      for (const hold of queue.state.holds) {
        const head = queue.items.find((item) => item.status !== "failed");
        const emptyQueueHold =
          queue.items.length === 0 &&
          queue.quarantinedCount === 0 &&
          (hold.reasonCode === "turn_failed" ||
            hold.reasonCode === "turn_never_started" ||
            hold.kind === "usage");
        const release =
          emptyQueueHold ||
          (hold.kind === "item" &&
            (head?.itemId !== hold.token ||
              head?.sendCondition?.kind !== "if_previous_succeeded" ||
              (yield* input.previousTurnSucceeded(threadId)))) ||
          (hold.reasonCode === "turn_never_started" && !(yield* input.hasPendingStart(threadId))) ||
          (hold.kind === "workspace" && (yield* input.workspaceReady(threadId, hold)));
        if (!release) continue;
        const released = yield* store
          .releaseHold({
            threadId,
            kind: hold.kind,
            actor: "reconciler",
            onlyIfReason: hold.reasonCode,
            onlyIfToken: hold.token,
            expectedRevision: queue.state.revision,
          })
          .pipe(Effect.catchTag("NextTurnQueueConflictError", () => Effect.succeed(false)));
        if (!released) return yield* store.listByThread(threadId);
        queue = yield* store.listByThread(threadId);
      }
      return queue;
    });
  return { reconcile, delivery };
}
