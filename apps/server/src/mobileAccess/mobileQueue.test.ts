import {
  CommandId,
  ThreadId,
  type NextTurnQueueItem,
  type NextTurnQueueSnapshot,
  type OrchestrationThread,
} from "@t3tools/contracts";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { makeMobileQueue } from "./mobileQueue.ts";

const threadId = ThreadId.makeUnsafe("thread");
const thread = { id: threadId, archivedAt: null } as OrchestrationThread;
const itemId = CommandId.makeUnsafe("item");
const item = {
  itemId,
  status: "queued",
  updatedAt: "2026-12-01T10:00:00Z",
  notBefore: null,
  scheduleReason: null,
  command: { commandId: itemId, message: { messageId: "message", text: "Draft" } },
} as NextTurnQueueItem;

function fixture(scheduled = false, holds: NextTurnQueueSnapshot["holds"] = []) {
  const queue = {
    revision: 1,
    items: [item],
    paused: holds.length > 0,
    holds,
    wait: null,
    unresolvedDelivery: null,
  } as unknown as NextTurnQueueSnapshot;
  const store = {
    placeHold: vi.fn(() => Effect.void),
    releaseHold: vi.fn(() => Effect.succeed(true)),
    replacePositions: vi.fn(() => Effect.void),
    updateCommand: vi.fn(() => Effect.succeed(item)),
    softDelete: vi.fn(() => Effect.succeed(item)),
  };
  const call = makeMobileQueue(
    store,
    async () => ({
      getSnapshot: () => Effect.succeed(queue),
      notify: () => Effect.void,
    }),
    async () => new Set(scheduled ? [itemId] : []),
  );
  return { call, store };
}

it("keeps scheduler-owned turns visible but rejects edits and reordering", async () => {
  const { call, store } = fixture(true);
  expect(await call(thread, () => true)).toMatchObject({
    items: [{ editable: false, locked: true }],
  });
  await expect(
    call(thread, () => true, {
      threadId,
      revision: 1,
      change: { action: "edit", itemId, updatedAt: item.updatedAt, text: "New" },
    }),
  ).rejects.toMatchObject({ code: "host-only" });
  await expect(
    call(thread, () => true, {
      threadId,
      revision: 1,
      change: { action: "reorder", itemIds: [itemId] },
    }),
  ).rejects.toMatchObject({ code: "host-only" });
  expect(store.updateCommand).not.toHaveBeenCalled();
  expect(store.replacePositions).not.toHaveBeenCalled();
});

it("promotes with the observed revision without clearing a hold", async () => {
  const { call, store } = fixture();
  await call(thread, () => true, {
    threadId,
    revision: 1,
    change: { action: "promote", itemId, updatedAt: item.updatedAt },
  });
  expect(store.replacePositions).toHaveBeenCalledWith({
    threadId,
    orderedItemIds: [itemId],
    expectedRevision: 1,
  });
  expect(store.releaseHold).not.toHaveBeenCalled();
});
