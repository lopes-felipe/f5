import { expect, it } from "vitest";
import { canReorder, reorderedIds } from "./queue";

const items = [{ itemId: "a" }, { itemId: "b" }, { itemId: "c" }];

it("moves an item to the top, up or down", () => {
  expect(reorderedIds(items, 2, 0)).toEqual(["c", "a", "b"]);
  expect(reorderedIds(items, 1, 0)).toEqual(["b", "a", "c"]);
  expect(reorderedIds(items, 1, 2)).toEqual(["a", "c", "b"]);
});

it("ignores moves past the ends", () => {
  expect(reorderedIds(items, 0, -1)).toBeNull();
  expect(reorderedIds(items, 2, 3)).toBeNull();
  expect(reorderedIds(items, 5, 0)).toBeNull();
});

it("blocks reordering while an item dispatches or is held", () => {
  expect(canReorder({ items: [{ status: "queued", locked: false }] as never })).toBe(true);
  expect(canReorder({ items: [{ status: "dispatching", locked: false }] as never })).toBe(false);
  expect(canReorder({ items: [{ status: "queued", locked: true }] as never })).toBe(false);
});
