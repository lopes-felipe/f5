import { it, expect } from "vitest";
import { EventId } from "@t3tools/contracts";
import { createAsidePersistence } from "./asidePersistence.ts";
const id = EventId.makeUnsafe("answer");

it("scopes waiters to ingestion and releases skipped events and shutdowns", async () => {
  const first = createAsidePersistence(),
    second = createAsidePersistence();
  await expect(first.publish(id, () => {})).rejects.toThrow("unavailable");
  const stop = first.activate();
  second.activate();
  const other = first.activate();
  other();
  other();
  expect(first.isActive()).toBe(true);
  const pending = first.publish(id, () => {});
  await expect(second.publish(id, () => second.settle(id, false))).rejects.toThrow("saved");
  first.settle(id, true);
  await expect(pending).resolves.toBeUndefined();
  const waiting = first.publish(id, () => {});
  stop();
  await expect(waiting).rejects.toThrow("saved");
});
it("ignores late cancellation and cleans up synchronous publication failures", async () => {
  const store = createAsidePersistence();
  store.activate();
  const controller = new AbortController();
  const waiting = store.publish(id, () => {}, controller.signal);
  controller.abort(new Error("cancelled"));
  store.settle(id, true);
  await expect(waiting).resolves.toBeUndefined();
  await expect(
    store.publish(id, () => {
      throw new Error("failed");
    }),
  ).rejects.toThrow("failed");
  await expect(store.publish(id, () => store.settle(id, true))).resolves.toBeUndefined();
});
