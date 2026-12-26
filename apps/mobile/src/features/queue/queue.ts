import type { mobileResults } from "@t3tools/contracts/mobile/v1";

export type QueueSnapshot = typeof mobileResults.getQueue.Type;
export type QueueItem = QueueSnapshot["items"][number];

/** The queue order after moving one item, or null when the move does nothing. */
export function reorderedIds(
  items: readonly Pick<QueueItem, "itemId">[],
  index: number,
  target: number,
): string[] | null {
  if (index < 0 || index >= items.length) return null;
  const to = Math.max(0, Math.min(items.length - 1, target));
  if (to === index) return null;
  const ids = items.map((item) => item.itemId);
  const [moved] = ids.splice(index, 1);
  ids.splice(to, 0, moved!);
  return ids;
}

/** Items can't move while one is dispatching or held by the host. */
export function canReorder(queue: Pick<QueueSnapshot, "items">) {
  return !queue.items.some((item) => item.status === "dispatching" || item.locked);
}

export function queueStatusLabel(item: Pick<QueueItem, "status" | "scheduledAt">) {
  const status =
    item.status === "dispatching"
      ? "Sending"
      : item.status === "queued"
        ? "Queued"
        : item.status.charAt(0).toUpperCase() + item.status.slice(1);
  if (!item.scheduledAt) return status;
  const when = new Date(item.scheduledAt);
  return `${status} · ${when.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
}
