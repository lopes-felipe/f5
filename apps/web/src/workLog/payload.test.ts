import { describe, expect, it } from "vitest";

import { compareActivitiesByOrder, inferWorkLogStatus } from "./payload";
import { makeActivity } from "../test/workLogFixtures";

describe("compareActivitiesByOrder", () => {
  it("orders by sequence, puts unsequenced activities first, then falls back to time and id", () => {
    const late = makeActivity({ id: "a", createdAt: "2026-01-01T00:00:09.000Z", sequence: 1 });
    const early = makeActivity({ id: "b", createdAt: "2026-01-01T00:00:01.000Z", sequence: 2 });
    const legacy = makeActivity({ id: "c", createdAt: "2026-01-01T00:00:05.000Z" });
    const legacyTie = makeActivity({ id: "d", createdAt: "2026-01-01T00:00:05.000Z" });
    expect(
      [early, legacyTie, late, legacy].toSorted(compareActivitiesByOrder).map((a) => a.id),
    ).toEqual(["c", "d", "a", "b"]);
  });
});

describe("inferWorkLogStatus", () => {
  it("prefers the explicit status and infers one from the tool lifecycle kind", () => {
    expect(inferWorkLogStatus(makeActivity({ kind: "tool.updated" }), "failed")).toBe("failed");
    expect(inferWorkLogStatus(makeActivity({ kind: "tool.completed" }), undefined)).toBe(
      "completed",
    );
    expect(inferWorkLogStatus(makeActivity({ kind: "tool.updated" }), undefined)).toBe(
      "inProgress",
    );
    expect(inferWorkLogStatus(makeActivity({ kind: "tool.started" }), undefined)).toBeUndefined();
  });
});
