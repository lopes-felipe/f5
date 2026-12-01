import { describe, expect, it } from "vitest";

import { preserveAutomationRunBoundaries } from "./automationRuns";
import { item, makeEntry, turn } from "../test/workLogFixtures";

const computer = (id: string) =>
  makeEntry({
    id,
    turnId: turn("t1"),
    providerItemId: item(id),
    itemType: "mcp_tool_call",
    computerTool: true,
    mcpToolName: "computer_click",
  });

describe("preserveAutomationRunBoundaries", () => {
  it("starts a new run after ordinary work but not after thinking", () => {
    const entries = preserveAutomationRunBoundaries([
      computer("a"),
      makeEntry({ id: "thought", tone: "thinking" }),
      computer("b"),
      makeEntry({ id: "read", turnId: turn("t1") }),
      computer("c"),
    ]);
    expect(entries.map((entry) => entry.automationRunId)).toEqual([
      "a",
      undefined,
      "a",
      undefined,
      "c",
    ]);
  });

  it("returns the same annotated copy while the run is unchanged", () => {
    const a = computer("a");
    const b = computer("b");
    const first = preserveAutomationRunBoundaries([a, b]);
    const second = preserveAutomationRunBoundaries([a, b]);
    expect(second[1]).toBe(first[1]);
    expect(a.automationRunId).toBeUndefined();
  });
});
