import { QueueResumableHoldReason, type NextTurnQueueHold } from "@t3tools/contracts";
import type { QueueHold } from "./Services/NextTurnQueueStore.ts";

export function presentQueueHolds(
  holds: ReadonlyArray<QueueHold>,
  hasBlockingDelivery: boolean,
): Array<NextTurnQueueHold> {
  return holds.map(({ kind, reasonCode, detail, actor, placedAt }) => ({
    kind,
    reasonCode,
    detail,
    actor,
    since: placedAt,
    actions:
      kind === "item"
        ? ["send_anyway"]
        : kind === "workspace"
          ? ["workspace"]
          : kind === "delivery"
            ? hasBlockingDelivery
              ? ["recheck_delivery", "retry_delivery", "discard_delivery"]
              : reasonCode === "dispatch_rejected"
                ? []
                : ["recheck_delivery"]
            : QueueResumableHoldReason.literals.some((reason) => reason === reasonCode)
              ? ["resume"]
              : [],
  }));
}
