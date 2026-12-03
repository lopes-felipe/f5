import {
  isAdmittedDeliveryQueueItem,
  type NextTurnQueueItem,
  type ThreadId,
} from "@t3tools/contracts";
import { Effect } from "effect";
import type {
  ProviderTurnDelivery,
  ProviderTurnDeliveryRepositoryShape,
} from "../orchestration/Services/ProviderTurnDeliveryRepository.ts";
import type { NextTurnQueueError } from "./Errors.ts";
import type { QueueHold } from "./Services/NextTurnQueueStore.ts";

export function makeDeliveryRecovery(
  deliveries: ProviderTurnDeliveryRepositoryShape,
  storageError: (cause: unknown) => NextTurnQueueError,
) {
  // The delivery that Recheck, Retry and Discard act on: a failed queue item's
  // own delivery first (it may be superseded by a newer delivery on the
  // thread), then the thread's unresolved delivery from a direct send.
  const findBlockingDelivery = (
    threadId: ThreadId,
    items: ReadonlyArray<NextTurnQueueItem>,
  ): Effect.Effect<ProviderTurnDelivery | null, NextTurnQueueError> =>
    Effect.gen(function* () {
      for (const item of items) {
        if (!isAdmittedDeliveryQueueItem(item)) continue;
        const delivery = yield* deliveries
          .getByCommandId(item.command.commandId)
          .pipe(Effect.mapError(storageError));
        if (delivery?.state === "rejected" || delivery?.state === "ambiguous") return delivery;
      }
      const unresolved = yield* deliveries
        .getUnresolvedByThread(threadId)
        .pipe(Effect.mapError(storageError));
      return unresolved?.state === "rejected" || unresolved?.state === "ambiguous"
        ? unresolved
        : null;
    });

  // Only threads paused for a delivery failure, or holding a failed delivery
  // item, can have a blocking delivery. Skip the lookups for everything else.
  const readBlockingDelivery = (
    data: {
      readonly state: {
        readonly holds: ReadonlyArray<QueueHold>;
      };
      readonly items: ReadonlyArray<NextTurnQueueItem>;
    },
    threadId: ThreadId,
  ) =>
    data.state.holds.some((hold) => hold.kind === "delivery") ||
    data.items.some(isAdmittedDeliveryQueueItem)
      ? findBlockingDelivery(threadId, data.items)
      : Effect.succeed(null);
  return { findBlockingDelivery, readBlockingDelivery };
}
