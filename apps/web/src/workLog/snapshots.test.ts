import { describe, expect, it } from "vitest";

import {
  coalesceProviderItemSnapshots,
  dedupeProviderItemWorkLogEntries,
  stripDeliveredDraft,
} from "./snapshots";
import { item, makeEntry, turn } from "../test/workLogFixtures";

describe("dedupeProviderItemWorkLogEntries", () => {
  it("keeps the latest of identical snapshots and every snapshot that looks different", () => {
    const first = makeEntry({
      id: "a",
      providerItemId: item("call-1"),
      turnId: turn("t1"),
      label: "Read",
      detail: "src/a.ts",
    });
    const repeat = { ...first, id: "b", createdAt: "2026-02-23T00:00:01.000Z" };
    const changed = { ...first, id: "c", createdAt: "2026-02-23T00:00:02.000Z", detail: "x" };
    expect(dedupeProviderItemWorkLogEntries([first, repeat]).map((e) => e.id)).toEqual(["b"]);
    expect(dedupeProviderItemWorkLogEntries([first, changed]).map((e) => e.id)).toEqual(["a", "c"]);
  });

  it("drops a non-terminal snapshot that ties with its call's completion", () => {
    const done = makeEntry({
      id: "done",
      providerItemId: item("call-1"),
      status: "completed",
      detail: "a",
    });
    const tie = { ...done, id: "tie", status: "inProgress" as const, detail: "b" };
    expect(dedupeProviderItemWorkLogEntries([done, tie]).map((e) => e.id)).toEqual(["done"]);
  });
});

describe("coalesceProviderItemSnapshots", () => {
  const snapshot = (id: string, second: number, status: "inProgress" | "completed") =>
    makeEntry({
      id,
      createdAt: `2026-02-23T00:00:0${second}.000Z`,
      providerItemId: item("mcp-1"),
      itemType: "mcp_tool_call",
      status,
      activityKind: status === "completed" ? "tool.completed" : "tool.updated",
    });

  it("folds an MCP call into its first snapshot and records when it finished", () => {
    const started = snapshot("start", 1, "inProgress");
    const finished = snapshot("end", 3, "completed");
    const [merged, ...rest] = coalesceProviderItemSnapshots([started, finished]);
    expect(rest).toEqual([]);
    expect(merged).toMatchObject({
      id: "start",
      createdAt: "2026-02-23T00:00:01.000Z",
      status: "completed",
      completedAt: "2026-02-23T00:00:03.000Z",
    });
    expect(coalesceProviderItemSnapshots([started, finished])[0]).toBe(merged);
  });

  it("passes through entries that are not collaboration, automation or MCP calls", () => {
    const read = makeEntry({ id: "read", providerItemId: item("mcp-1") });
    expect(coalesceProviderItemSnapshots([read, read])).toEqual([read, read]);
  });
});

describe("stripDeliveredDraft", () => {
  it("drops the draft of a delivered send_to_user message only", () => {
    const sent = makeEntry({
      id: "send",
      status: "completed",
      mcpServerName: "f5_thread",
      mcpToolName: "send_to_user",
      mcpInput: "draft",
    });
    const stripped = stripDeliveredDraft(sent);
    expect(stripped.mcpInput).toBeUndefined();
    expect(stripDeliveredDraft(sent)).toBe(stripped);
    const running = { ...sent, status: "inProgress" as const };
    expect(stripDeliveredDraft(running)).toBe(running);
  });
});
