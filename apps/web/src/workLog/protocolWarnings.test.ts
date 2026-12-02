import { describe, expect, it } from "vitest";

import { coalesceProtocolWarnings } from "./protocolWarnings";
import { makeEntry, turn } from "../test/workLogFixtures";

const warning = (id: string, detail = "unknown item") =>
  makeEntry({
    id,
    turnId: turn("t1"),
    tone: "info",
    label: "Unsupported protocol item",
    activityKind: "runtime.warning",
    warningCategory: "protocol",
    detail,
  });

describe("coalesceProtocolWarnings", () => {
  it("counts repeats of the same warning on its first row", () => {
    const rows = coalesceProtocolWarnings([warning("a"), warning("b"), warning("c", "other")]);
    expect(rows.map((row) => [row.id, row.warningCount])).toEqual([
      ["a", 2],
      ["c", undefined],
    ]);
  });

  it("keeps the counted row while the count is unchanged", () => {
    const entries = [warning("a"), warning("b")];
    const first = coalesceProtocolWarnings(entries)[0];
    expect(coalesceProtocolWarnings(entries)[0]).toBe(first);
    expect(coalesceProtocolWarnings([...entries, warning("c")])[0]).not.toBe(first);
  });
});
