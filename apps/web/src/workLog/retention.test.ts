import { describe, expect, it } from "vitest";

import { providerCallKey } from "./callKeys";
import { settleEarlierTurnEntry, shouldKeepHistoricalWorkEntry } from "./retention";
import { makeActivity, makeEntry, turn } from "../test/workLogFixtures";

describe("shouldKeepHistoricalWorkEntry", () => {
  const latest = turn("t2");
  const none = new Set<string>();
  const earlier = (payload: Record<string, unknown>, kind = "tool.completed") =>
    makeActivity({ kind, turnId: "t1", payload });

  it("keeps the latest turn's work and everything when no turn is known", () => {
    const read = makeActivity({ turnId: "t2", payload: { itemType: "file_read" } });
    expect(shouldKeepHistoricalWorkEntry(read, latest, none)).toBe(true);
    expect(shouldKeepHistoricalWorkEntry(earlier({ itemType: "file_read" }), undefined, none)).toBe(
      true,
    );
  });

  it("drops an earlier turn's reads and commands but keeps its finished edits", () => {
    expect(shouldKeepHistoricalWorkEntry(earlier({ itemType: "file_read" }), latest, none)).toBe(
      false,
    );
    expect(
      shouldKeepHistoricalWorkEntry(earlier({ itemType: "command_execution" }), latest, none),
    ).toBe(false);
    expect(
      shouldKeepHistoricalWorkEntry(
        earlier({ itemType: "file_change", status: "completed" }),
        latest,
        none,
      ),
    ).toBe(true);
    expect(
      shouldKeepHistoricalWorkEntry(
        earlier({ itemType: "file_change", status: "inProgress" }, "tool.updated"),
        latest,
        none,
      ),
    ).toBe(false);
  });

  it("keeps finished MCP calls and every snapshot of a call that finished", () => {
    const running = earlier(
      { itemType: "mcp_tool_call", providerItemId: "mcp-1", status: "inProgress" },
      "tool.updated",
    );
    expect(shouldKeepHistoricalWorkEntry(running, latest, none)).toBe(false);
    expect(
      shouldKeepHistoricalWorkEntry(
        running,
        latest,
        new Set([providerCallKey(turn("t1"), "mcp-1")]),
      ),
    ).toBe(true);
    expect(
      shouldKeepHistoricalWorkEntry(
        earlier({ itemType: "mcp_tool_call", providerItemId: "mcp-1", status: "completed" }),
        latest,
        none,
      ),
    ).toBe(true);
  });
});

describe("settleEarlierTurnEntry", () => {
  it("drops a stale running status from earlier turns and keeps the copy's identity", () => {
    const stale = makeEntry({ id: "read", turnId: turn("t1"), status: "inProgress" });
    const settled = settleEarlierTurnEntry(stale, turn("t2"));
    expect(settled).not.toBe(stale);
    expect(settled.status).toBeUndefined();
    expect(settleEarlierTurnEntry(stale, turn("t2"))).toBe(settled);
  });

  it("leaves the latest turn, finished calls and running subagents alone", () => {
    const current = makeEntry({ id: "a", turnId: turn("t2"), status: "inProgress" });
    const done = makeEntry({ id: "b", turnId: turn("t1"), status: "completed" });
    const agent = makeEntry({
      id: "c",
      turnId: turn("t1"),
      status: "inProgress",
      subagentType: "Explore",
    });
    for (const entry of [current, done, agent]) {
      expect(settleEarlierTurnEntry(entry, turn("t2"))).toBe(entry);
    }
  });
});
