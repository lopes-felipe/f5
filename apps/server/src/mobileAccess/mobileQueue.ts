import {
  CommandId,
  isAdmittedDeliveryQueueItem,
  type NextTurnQueueItem,
  type NextTurnQueueSnapshot,
  type OrchestrationThread,
} from "@t3tools/contracts";
import type { mobileMethods, mobileResults } from "@t3tools/contracts/mobile/v1";
import { Effect } from "effect";
import { isImageOnlyBootstrapPrompt } from "@t3tools/shared/composerSendText";
import { isAnswerMessageId } from "@t3tools/shared/answerDelivery";
import type { NextTurnQueueDispatcherShape } from "../nextTurnQueue/Services/NextTurnQueueDispatcher.ts";
import type { NextTurnQueueStoreShape } from "../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { MobileRouteError } from "./listener.ts";
import { isDesktopInvocation } from "./replies.ts";

type Snapshot = typeof mobileResults.getQueue.Type;
type Update = typeof mobileMethods.updateQueue.Type;

function hostOwned(item: NextTurnQueueItem, scheduled: ReadonlySet<string>) {
  return (
    item.command.presentation === "continuation" ||
    item.notBefore !== null ||
    item.scheduleReason != null ||
    isAdmittedDeliveryQueueItem(item) ||
    scheduled.has(item.command.commandId)
  );
}
function visibleText(item: NextTurnQueueItem) {
  const text = item.command.message.text;
  const marker = text.search(/\n*<terminal_context>|\n*<attached_files>/u);
  if (isImageOnlyBootstrapPrompt(text)) return "";
  if (isAnswerMessageId(item.command.message.messageId)) return "Answer to an earlier question";
  return marker < 0 ? text : text.slice(0, marker);
}
function editable(item: NextTurnQueueItem, scheduled: ReadonlySet<string>) {
  return (
    item.status === "queued" &&
    !hostOwned(item, scheduled) &&
    visibleText(item) === item.command.message.text &&
    !item.command.message.skillCall &&
    item.command.sourceProposedPlan == null &&
    item.command.message.text.length <= 8000
  );
}

function project(queue: NextTurnQueueSnapshot, scheduled: ReadonlySet<string>): Snapshot {
  return {
    revision: queue.revision,
    paused: queue.paused,
    reason: queue.holds[0]?.reasonCode ?? queue.wait?.reasonCode ?? null,
    canResume: queue.holds.some(
      (hold) => hold.kind === "user" && hold.reasonCode === "manual_pause",
    ),
    canPromote: !queue.paused && !queue.unresolvedDelivery,
    items: queue.items.map((item) => ({
      itemId: item.itemId,
      updatedAt: item.updatedAt,
      text: visibleText(item).slice(0, 8000),
      status: item.status,
      editable: editable(item, scheduled),
      locked: hostOwned(item, scheduled),
      scheduledAt: item.notBefore,
    })),
  };
}

export function makeMobileQueue(
  store: Pick<
    NextTurnQueueStoreShape,
    "placeHold" | "releaseHold" | "replacePositions" | "updateCommand" | "softDelete"
  >,
  dispatcher: () => Promise<Pick<NextTurnQueueDispatcherShape, "getSnapshot" | "notify">>,
  scheduledCommands: (threadId: string) => Promise<ReadonlySet<string>>,
) {
  return async (thread: OrchestrationThread, authorized: () => boolean, update?: Update) => {
    const queue = await dispatcher();
    const snapshot = await Effect.runPromise(queue.getSnapshot(thread.id));
    const scheduled = await scheduledCommands(thread.id);
    if (!authorized()) throw new MobileRouteError("forbidden");
    if (!update) return project(snapshot, scheduled);
    if (thread.archivedAt || snapshot.revision !== update.revision)
      throw new MobileRouteError("stale-action");
    const { change } = update;
    await Effect.runPromise(
      Effect.gen(function* () {
        if (!authorized()) return yield* Effect.fail(new MobileRouteError("forbidden"));
        if (change.action === "pause") {
          if (change.paused && snapshot.paused)
            return yield* Effect.fail(new MobileRouteError("stale-action"));
          if (!change.paused && !project(snapshot, scheduled).canResume)
            return yield* Effect.fail(new MobileRouteError("host-only"));
          const mutation = {
            threadId: thread.id,
            expectedRevision: update.revision,
            actor: "user",
            kind: "user" as const,
          };
          if (change.paused) yield* store.placeHold({ ...mutation, reasonCode: "manual_pause" });
          else yield* store.releaseHold(mutation);
        } else if (change.action === "reorder") {
          if (snapshot.items.some((item) => hostOwned(item, scheduled)))
            return yield* Effect.fail(new MobileRouteError("host-only"));
          yield* store.replacePositions({
            threadId: thread.id,
            orderedItemIds: change.itemIds.map(CommandId.makeUnsafe),
            expectedRevision: update.revision,
          });
        } else {
          const item = snapshot.items.find((entry) => entry.itemId === change.itemId);
          if (!item || item.updatedAt !== change.updatedAt || item.status === "dispatching")
            return yield* Effect.fail(new MobileRouteError("stale-action"));
          if (hostOwned(item, scheduled))
            return yield* Effect.fail(new MobileRouteError("host-only"));
          const { itemId, updatedAt: expectedUpdatedAt } = item;
          if (change.action === "cancel")
            yield* store.softDelete({
              itemId,
              expectedUpdatedAt,
              expectedRevision: update.revision,
            });
          else if (change.action === "promote") {
            if (
              snapshot.paused ||
              snapshot.unresolvedDelivery ||
              item.status !== "queued" ||
              snapshot.items.some((entry) => hostOwned(entry, scheduled))
            )
              return yield* Effect.fail(new MobileRouteError("host-only"));
            yield* store.replacePositions({
              threadId: thread.id,
              orderedItemIds: [
                itemId,
                ...snapshot.items
                  .filter((entry) => entry.itemId !== itemId)
                  .map((entry) => entry.itemId),
              ],
              expectedRevision: update.revision,
            });
          } else {
            if (
              !editable(item, scheduled) ||
              !change.text.trim() ||
              isDesktopInvocation(thread, change.text)
            )
              return yield* Effect.fail(new MobileRouteError("invalid-request"));
            yield* store.updateCommand({
              itemId,
              expectedUpdatedAt,
              expectedRevision: update.revision,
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
      const tag = (error as { _tag?: unknown } | null)?._tag;
      if (tag === "NextTurnQueueItemAlreadyRanError") throw new MobileRouteError("host-only");
      throw new MobileRouteError(
        tag === "NextTurnQueueConflictError" ||
          tag === "NextTurnQueueItemDispatchingError" ||
          tag === "NextTurnQueueReorderMismatchError" ||
          tag === "NextTurnQueueItemNotFoundError"
          ? "stale-action"
          : "rejected",
      );
    });
    if (!authorized()) throw new MobileRouteError("forbidden");
    return project(
      await Effect.runPromise(queue.getSnapshot(thread.id)),
      await scheduledCommands(thread.id),
    );
  };
}
