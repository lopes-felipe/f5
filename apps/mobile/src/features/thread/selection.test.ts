import { expect, it, vi } from "vitest";

const select = vi.hoisted(() => vi.fn());
vi.mock("../../core/sync", () => ({ mobileSync: { select } }));
const { pushSelection, selectionStack } = await import("./selection");

it("follows the newest open thread and returns to the one beneath", () => {
  const closeA = pushSelection("a");
  const closeB = pushSelection("b");
  expect(select).toHaveBeenLastCalledWith("b");
  closeB();
  expect(select).toHaveBeenLastCalledWith("a");
  const closeA2 = pushSelection("a");
  closeA();
  expect(selectionStack()).toEqual(["a"]);
  expect(select).toHaveBeenLastCalledWith("a");
  closeA2();
  expect(select).toHaveBeenLastCalledWith(null);
});
