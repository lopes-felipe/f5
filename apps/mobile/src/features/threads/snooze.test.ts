import { afterEach, beforeEach, expect, it } from "vitest";
import { snoozePresets } from "./snooze";

let previousZone: string | undefined;
beforeEach(() => {
  previousZone = process.env.TZ;
});
afterEach(() => {
  process.env.TZ = previousZone;
});

const local = (date: Date) =>
  [
    date.getFullYear(),
    date.getMonth() + 1,
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
  ].join("-");

it("offers the evening only before 17:00 and next week on Monday", () => {
  // Wednesday 2026-12-02 10:30 local.
  const morning = new Date(2026, 11, 2, 10, 30);
  expect(snoozePresets(morning).map(({ label }) => label)).toEqual([
    "1 hour",
    "This evening",
    "Tomorrow morning",
    "Next week",
  ]);
  const [, evening, tomorrow, nextWeek] = snoozePresets(morning);
  expect(local(evening!.until)).toBe("2026-12-2-18-0");
  expect(local(tomorrow!.until)).toBe("2026-12-3-8-0");
  expect(local(nextWeek!.until)).toBe("2026-12-7-8-0");
  const late = new Date(2026, 11, 2, 19, 0);
  expect(snoozePresets(late).map(({ label }) => label)).not.toContain("This evening");
  // On a Monday, next week is the following Monday.
  expect(local(snoozePresets(new Date(2026, 11, 7, 9, 0)).at(-1)!.until)).toBe("2026-12-14-8-0");
});

it("keeps wall-clock times across a DST change", () => {
  process.env.TZ = "America/New_York";
  // Saturday 2026-03-07; clocks spring forward early on Sunday 2026-03-08.
  const before = new Date(2026, 2, 7, 21, 0);
  const tomorrow = snoozePresets(before).find(({ label }) => label === "Tomorrow morning")!;
  expect(tomorrow.until.getHours()).toBe(8);
  expect(tomorrow.until.getDate()).toBe(8);
  const nextWeek = snoozePresets(before).find(({ label }) => label === "Next week")!;
  expect(local(nextWeek.until)).toBe("2026-3-9-8-0");
});
