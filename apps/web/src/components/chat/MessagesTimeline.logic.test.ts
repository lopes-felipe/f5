import { describe, expect, it } from "vitest";
import {
  describeDynamicToolEntry,
  humanizeToolName,
  mcpServerMonogram,
  parseJsonObject,
  summarizeToolInputPairs,
  timelineIsAtEnd,
  followGlideStep,
  isFollowRequestSuperseded,
  nextFollowTailRequest,
  advanceFreshTailRows,
  collectLiveTurnRowIds,
  FRESH_ROW_LIVE_MS,
  hasFreshTailRow,
  isFreshTailRow,
} from "./MessagesTimeline.logic";

describe("collectLiveTurnRowIds", () => {
  type Row = { id: string; kind: string; turnId?: string | null; user?: boolean };
  const collect = (
    rows: Row[],
    input: { isWorking?: boolean; activeTurnId?: string | null | undefined },
  ) =>
    [
      ...collectLiveTurnRowIds(rows, {
        isWorking: input.isWorking ?? true,
        activeTurnId: input.activeTurnId,
        turnIdOf: (row) => row.turnId,
        isUserMessage: (row) => row.user === true,
      }),
    ].toSorted();

  it("is empty while idle", () => {
    expect(collect([{ id: "a", kind: "message", turnId: "t1" }], { isWorking: false })).toEqual([]);
  });

  it("matches the running turn by id, across a steering message and without a user row", () => {
    const rows: Row[] = [
      { id: "old-user", kind: "message", turnId: "t1", user: true },
      { id: "old-reply", kind: "message", turnId: "t1" },
      { id: "work", kind: "work", turnId: "t2" },
      { id: "steer", kind: "message", turnId: null, user: true },
      { id: "reply", kind: "message", turnId: "t2" },
      { id: "working", kind: "working" },
    ];
    expect(collect(rows, { activeTurnId: "t2" })).toEqual(["reply", "work", "working"]);
  });

  it("keeps a continuation turn's previous reply settled", () => {
    const rows: Row[] = [
      { id: "user", kind: "message", turnId: "t1", user: true },
      { id: "previous-reply", kind: "message", turnId: "t1" },
      { id: "continuation", kind: "message", turnId: "t2" },
    ];
    expect(collect(rows, { activeTurnId: "t2" })).toEqual(["continuation"]);
  });

  it("marks only the working row before any turn is running", () => {
    const rows: Row[] = [
      { id: "reply", kind: "message", turnId: "t1" },
      { id: "working", kind: "working" },
    ];
    expect(collect(rows, { activeTurnId: null })).toEqual(["working"]);
  });

  it("falls back to rows after the newest user message, never the whole list", () => {
    const rows: Row[] = [
      { id: "a", kind: "message" },
      { id: "user", kind: "message", user: true },
      { id: "b", kind: "work" },
      { id: "working", kind: "working" },
    ];
    expect(collect(rows, {})).toEqual(["b", "working"]);
    expect(
      collect(
        rows.filter((row) => row.id !== "user"),
        {},
      ),
    ).toEqual(["working"]);
  });
});

describe("advanceFreshTailRows", () => {
  const rows = (...ids: string[]) =>
    ids.map((id) => ({ id, kind: id === "working" ? "working" : "message" }));

  it("treats the first rows and an unchanged list as nothing new", () => {
    const first = advanceFreshTailRows(null, rows("a", "b"), 0);
    expect(hasFreshTailRow(first, 0)).toBe(false);
    expect(advanceFreshTailRows(first, rows("a", "b"), 10)).toBe(first);
  });

  it("marks rows appended at the tail, also above a trailing working row, until they expire", () => {
    const first = advanceFreshTailRows(null, rows("a", "b", "working"), 0);
    const next = advanceFreshTailRows(first, rows("a", "b", "c", "working"), 100);
    expect(isFreshTailRow(next, "c", 100)).toBe(true);
    expect(isFreshTailRow(next, "working", 100)).toBe(false);
    expect(hasFreshTailRow(next, 100 + FRESH_ROW_LIVE_MS)).toBe(false);
    const expired = advanceFreshTailRows(
      next,
      rows("a", "b", "c", "working"),
      200 + FRESH_ROW_LIVE_MS,
    );
    expect(expired.fresh.size).toBe(0);
  });

  it("ignores prepended history and rows inserted above the last known row", () => {
    const first = advanceFreshTailRows(null, rows("b", "c"), 0);
    const next = advanceFreshTailRows(first, rows("a", "b", "x", "c"), 10);
    expect(hasFreshTailRow(next, 10)).toBe(false);
  });

  it("drops a fresh row as soon as it leaves the list", () => {
    const first = advanceFreshTailRows(null, rows("a"), 0);
    const added = advanceFreshTailRows(first, rows("a", "optimistic"), 10);
    expect(hasFreshTailRow(added, 10)).toBe(true);
    const removed = advanceFreshTailRows(added, rows("a"), 20);
    expect(hasFreshTailRow(removed, 20)).toBe(false);
  });
});

describe("follow tail requests", () => {
  it("stamps each request with its time and keeps them strictly increasing", () => {
    expect(nextFollowTailRequest(0, 1_250)).toBe(1_250);
    // Two requests in the same clock tick still differ.
    expect(nextFollowTailRequest(1_250, 1_250)).toBeGreaterThan(1_250);
    expect(nextFollowTailRequest(1_300, 1_250)).toBeGreaterThan(1_300);
  });

  it("drops a request the reader scrolled away from after it was made", () => {
    // Jump to latest asked to follow at 1000; a wheel left the end at 1010, before the
    // timeline acted on the request.
    expect(isFollowRequestSuperseded(1_000, 1_010)).toBe(true);
    // A scroll away before the request (scrolled up, then sent) does not cancel it.
    expect(isFollowRequestSuperseded(1_000, 990)).toBe(false);
    expect(isFollowRequestSuperseded(1_000, Number.NEGATIVE_INFINITY)).toBe(false);
  });
});

describe("followGlideStep", () => {
  it("eases toward the end and stops within half a pixel", () => {
    let delta = 200;
    let frames = 0;
    while (delta > 0.5 && frames < 100) {
      const move = followGlideStep(delta, 16, 700);
      expect(move).toBeGreaterThan(0);
      expect(move).toBeLessThanOrEqual(delta);
      delta -= move;
      frames += 1;
    }
    expect(frames).toBeGreaterThan(3);
    expect(frames).toBeLessThan(60);
    expect(followGlideStep(0.4, 16, 700)).toBe(0);
  });

  it("converges in the same wall time on slow frames", () => {
    const remainingAfter = (frameMs: number, totalMs: number) => {
      let delta = 200;
      for (let elapsed = 0; elapsed < totalMs; elapsed += frameMs) {
        delta -= followGlideStep(delta, frameMs, 700);
      }
      return delta;
    };
    expect(remainingAfter(100, 400)).toBeLessThan(8);
    expect(remainingAfter(16, 400)).toBeLessThan(8);
  });

  it("jumps to half a viewport short of a far end first", () => {
    expect(followGlideStep(2_000, 16, 400)).toBe(2_000 - 200);
    expect(followGlideStep(500, 16, 400)).toBeLessThan(500);
  });
});

describe("describeDynamicToolEntry", () => {
  const tool = (detail: string, overrides: { itemType?: string; toolTitle?: string } = {}) =>
    describeDynamicToolEntry({
      itemType: (overrides.itemType ?? "dynamic_tool_call") as "dynamic_tool_call",
      label: "Tool call",
      toolTitle: overrides.toolTitle ?? "Tool call",
      detail,
    });

  it("names the tool and previews its telling input field", () => {
    expect(tool('ToolSearch: {"query":"select:ExitPlanMode","max_results":1}')).toEqual({
      heading: "Tool search",
      preview: "select:ExitPlanMode",
      icon: "search",
    });
    expect(tool('WebFetch: {"url":"https://docs.example.com/api","prompt":"Summarize"}')).toEqual({
      heading: "Web fetch",
      preview: "docs.example.com/api",
      icon: "web",
    });
    expect(tool('TaskCreate: {"subject":"Add Q&A card","description":"Long text"}')).toEqual({
      heading: "Task create",
      preview: "Add Q&A card",
      icon: "tasks",
    });
  });

  it("keeps plain-text details and falls back to key: value pairs", () => {
    expect(tool("TodoWrite: 3 tasks")).toEqual({
      heading: "Todo write",
      preview: "3 tasks",
      icon: "tasks",
    });
    expect(tool('Frobnicate: {"level":3,"dry":true,"mode":"fast","extra":"x"}')?.preview).toBe(
      "level: 3 · dry: true · mode: fast",
    );
  });

  it("reads the telling field out of cut-off JSON", () => {
    expect(tool('Skill: {"skill":"run","args":"--very long \\"quoted\\"...')?.preview).toBe("run");
    expect(tool('WebSearchTool: {"query":"effect schema unions and')?.preview).toBe(
      "effect schema unions and",
    );
  });

  it("previews what an AskUserQuestion call asked", () => {
    expect(
      tool('AskUserQuestion: {"questions":[{"question":"Layout?"},{"question":"History?"}]}')
        ?.preview,
    ).toBe("Layout? · History?");
    expect(tool('AskUserQuestion: {"questions":[{"question":"How should tile...')?.preview).toBe(
      "How should tile...",
    );
  });

  it("requires a space after the tool name's colon", () => {
    expect(tool("https://example.com/path")).toBeNull();
    expect(tool("C:\\Users\\me\\file.txt")).toBeNull();
  });

  it("leaves named and non-generic rows alone", () => {
    expect(tool('Read: {"file_path":"a.ts"}', { toolTitle: "Read file" })).toBeNull();
    expect(tool("ToolSearch: x", { itemType: "mcp_tool_call" })).toBeNull();
    expect(tool("no separator here")).toBeNull();
  });
});

describe("tool naming helpers", () => {
  it("humanizes tool names", () => {
    expect(humanizeToolName("ToolSearch")).toBe("Tool search");
    expect(humanizeToolName("mcp__f5_thread__html_render")).toBe("Html render");
    expect(humanizeToolName("readMCPResource")).toBe("Read mcp resource");
  });

  it("refuses to parse JSON whose numbers would be rounded", () => {
    expect(parseJsonObject('{"id":9007199254740993}')).toBeNull();
    expect(parseJsonObject('{"id":-12345678901234567890}')).toBeNull();
    expect(parseJsonObject('{"id":9.007199254740993e15}')).toBeNull();
    expect(parseJsonObject('{"ratio":0.12345678901234567890123}')).toBeNull();
    expect(parseJsonObject('{"big":1e400}')).toBeNull();
    // Exact numbers in other spellings, and digits inside strings, still parse.
    expect(
      parseJsonObject(
        '{"id":"9007199254740993","n":42,"half":5e-1,"one":1.0,"neg":-0.25,"e":"x1e999"}',
      ),
    ).toEqual({ id: "9007199254740993", n: 42, half: 0.5, one: 1, neg: -0.25, e: "x1e999" });
    expect(parseJsonObject('{"q":"say \\"12345678901234567890\\""}')).toEqual({
      q: 'say "12345678901234567890"',
    });
    expect(parseJsonObject('["not","an","object"]')).toBeNull();
  });

  it("builds MCP server monograms from up to two name segments", () => {
    expect(mcpServerMonogram("f5_thread")).toBe("FT");
    expect(mcpServerMonogram("github")).toBe("G");
    expect(mcpServerMonogram("claudeAiDocs")).toBe("CA");
  });

  it("summarizes MCP input as quoted key: value pairs", () => {
    expect(
      summarizeToolInputPairs(
        { title: "Card options", height: 780, nested: { a: 1 }, flag: false, more: "x" },
        { quoteStrings: true },
      ),
    ).toBe('title: "Card options" · height: 780 · flag: false');
    expect(summarizeToolInputPairs({ text: "a".repeat(80) })).toBe(`text: ${"a".repeat(59)}…`);
    expect(summarizeToolInputPairs({ nested: {} })).toBeNull();
  });
});

it("rearms following only in the last forty pixels, independently of viewport height", () => {
  expect(timelineIsAtEnd({ contentLength: 5_000, scrollLength: 2_000, scroll: 2_970 })).toBe(true);
  expect(timelineIsAtEnd({ contentLength: 5_000, scrollLength: 2_000, scroll: 2_900 })).toBe(false);
  expect(timelineIsAtEnd({ contentLength: 500, scrollLength: 1_000, scroll: 0 })).toBe(true);
});
import {
  buildTimelineEntryRowIndexMap,
  computeMessageDurationStart,
  deriveTimelineTurnRailItems,
  deriveTimelineAssistantRailItems,
  deriveCodexCollaborationResponseRows,
  findLastUserMessageRowIndex,
  findNearestMinimapMarkerIndex,
  formatWorkingLabel,
  isThoughtOnlyAssistantMessage,
  summarizeWorkGroup,
  summarizeWorkGroupIssues,
  workEntryHasIssue,
  applyWorkLogFilterToEntry,
  workEntryHasHook,
  isWorkEntryDetailExpandable,
  formatWorkGroupMarkdown,
  hasWorkGroupMarkdownContent,
  resolveIssueJumpTarget,
  shouldShowWorkEntryDuration,
  workEntryDurationMs,
  workGroupDurationMs,
  type WorkEntryClassificationSource,
  normalizeCompactToolLabel,
  resolveActiveTurnRailIndex,
  resolveCodexCollaborationHeading,
  resolveCodexCollaborationStatusLabel,
  pairTurnRailAnswers,
  resolveGutterFeature,
  resolveTimelineTurnRailHasPersistentGutter,
  resolveTimelineTurnRailHeightStyle,
  resolveTimelineTurnRailHitStripWidth,
  resolveTimelineTurnRailIndexFromPointer,
  resolveTimelineTurnRailInteractiveWidth,
  resolveTimelineTurnRailTopPercent,
  sampleTimelineMinimapRowIndices,
  TURN_RAIL_PREVIEW_DISPLAY_CHARS,
} from "./MessagesTimeline.logic";
import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerSendText";
import { appendAttachedFilesToPrompt } from "../../lib/attachedFiles";
import { appendTerminalContextsToPrompt } from "../../lib/terminalContext";

describe("formatWorkingLabel", () => {
  const startedAt = "2026-03-04T12:00:00.000Z";

  it("shows an ellipsis before the turn has a start time", () => {
    expect(formatWorkingLabel(null, startedAt)).toBe("Working…");
  });

  it("shows the elapsed time", () => {
    expect(formatWorkingLabel(startedAt, startedAt)).toBe("Working · 0s");
    expect(formatWorkingLabel(startedAt, "2026-03-04T12:01:12.000Z")).toBe("Working · 1m 12s");
  });
});

describe("computeMessageDurationStart", () => {
  it("returns message createdAt when there is no preceding user message", () => {
    const result = computeMessageDurationStart([
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:05Z",
        completedAt: "2026-01-01T00:00:10Z",
      },
    ]);
    expect(result).toEqual(new Map([["a1", "2026-01-01T00:00:05Z"]]));
  });

  it("uses the user message createdAt for the first assistant response", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        completedAt: "2026-01-01T00:00:30Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("uses the previous assistant completedAt for subsequent assistant responses", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        completedAt: "2026-01-01T00:00:30Z",
      },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:00:55Z",
        completedAt: "2026-01-01T00:00:55Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["a2", "2026-01-01T00:00:30Z"],
      ]),
    );
  });

  it("does not advance the boundary for a streaming message without completedAt", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      { id: "a1", role: "assistant", createdAt: "2026-01-01T00:00:30Z" },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:00:55Z",
        completedAt: "2026-01-01T00:00:55Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["a2", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("resets the boundary on a new user message", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        completedAt: "2026-01-01T00:00:30Z",
      },
      { id: "u2", role: "user", createdAt: "2026-01-01T00:01:00Z" },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:01:20Z",
        completedAt: "2026-01-01T00:01:20Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["u2", "2026-01-01T00:01:00Z"],
        ["a2", "2026-01-01T00:01:00Z"],
      ]),
    );
  });

  it("handles system messages without affecting the boundary", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      { id: "s1", role: "system", createdAt: "2026-01-01T00:00:01Z" },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        completedAt: "2026-01-01T00:00:30Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["s1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("returns empty map for empty input", () => {
    expect(computeMessageDurationStart([])).toEqual(new Map());
  });
});

describe("normalizeCompactToolLabel", () => {
  it("removes trailing completion wording from command labels", () => {
    expect(normalizeCompactToolLabel("Ran command complete")).toBe("Ran command");
  });

  it("removes trailing completion wording from other labels", () => {
    expect(normalizeCompactToolLabel("Read file completed")).toBe("Read file");
  });
});

describe("timeline row navigation mapping", () => {
  it("maps grouped entry ids onto their rendered row", () => {
    expect(
      buildTimelineEntryRowIndexMap([
        { id: "message-1" },
        { id: "work-group", groupedEntryIds: ["tool-1", "tool-2"] },
        { id: "message-2" },
      ]),
    ).toEqual(
      new Map([
        ["message-1", 0],
        ["work-group", 1],
        ["tool-1", 1],
        ["tool-2", 1],
        ["message-2", 2],
      ]),
    );
  });

  it("caps large timelines while preserving the ends and active row", () => {
    const markers = sampleTimelineMinimapRowIndices({
      rowCount: 1_000,
      boundaryIndices: Array.from({ length: 300 }, (_, index) => index * 3),
      activeRowIndex: 777,
    });
    expect(markers.length).toBeLessThanOrEqual(200);
    expect(markers[0]).toBe(0);
    expect(markers.at(-1)).toBe(999);
    expect(markers).toContain(777);
  });

  it("binary-searches the nearest marker", () => {
    expect(findNearestMinimapMarkerIndex([0, 20, 40, 90], 34)).toBe(2);
    expect(findNearestMinimapMarkerIndex([0, 20, 40, 90], 25)).toBe(1);
  });

  it("keeps minimap markers bounded for a 1,000-turn grouped timeline fixture", () => {
    const rows = Array.from({ length: 1_000 }, (_, turnIndex) => ({
      id: `turn-${turnIndex}`,
      groupedEntryIds: Array.from(
        { length: 5 },
        (_, entryIndex) => `turn-${turnIndex}-entry-${entryIndex}`,
      ),
    }));
    const entryRowIndices = buildTimelineEntryRowIndexMap(rows);
    const markers = sampleTimelineMinimapRowIndices({
      rowCount: rows.length,
      boundaryIndices: rows.map((_, index) => index),
      activeRowIndex: 843,
    });

    expect(entryRowIndices.size).toBe(6_000);
    expect(entryRowIndices.get("turn-843-entry-4")).toBe(843);
    expect(markers).toHaveLength(200);
    expect(markers[0]).toBe(0);
    expect(markers.at(-1)).toBe(999);
    expect(markers).toContain(843);
  });
});

describe("timeline turn rail", () => {
  it("anchors the answer rail at completed replies, excluding commentary and tools", () => {
    expect(
      deriveTimelineAssistantRailItems([
        { id: "u1", kind: "message", message: { role: "user", text: "Question" } },
        { id: "thought", kind: "message", message: { role: "assistant", text: "Checking…" } },
        { id: "tool", kind: "work" },
        {
          id: "answer",
          kind: "message",
          createdAt: "2026-03-17T19:12:00.000Z",
          showCompletionDivider: true,
          message: { role: "assistant", text: "Final answer" },
        },
        { id: "u2", kind: "message", message: { role: "user", text: "Follow-up" } },
        { id: "streaming", kind: "message", message: { role: "assistant", text: "In progress" } },
      ]),
    ).toEqual([
      {
        id: "answer",
        rowIndex: 3,
        createdAt: "2026-03-17T19:12:00.000Z",
        userText: "Question",
        assistantText: "Final answer",
      },
    ]);
  });

  it("points both rails at the reply when a turn replied and then ended on a thought", () => {
    const thought = {
      role: "assistant" as const,
      text: "",
      reasoningText: "Checking the queue",
      streaming: false,
    };
    const rows = [
      { id: "u1", kind: "message", message: { role: "user" as const, text: "Question" } },
      {
        id: "a1",
        kind: "message",
        message: { role: "assistant" as const, text: "Partial answer" },
      },
      { id: "tool", kind: "work" },
      { id: "t1", kind: "message", showCompletionDivider: true, message: thought },
    ];
    expect(deriveTimelineTurnRailItems(rows).map((item) => item.assistantText)).toEqual([
      "Partial answer",
    ]);
    expect(
      deriveTimelineAssistantRailItems(rows).map(({ id, rowIndex, assistantText }) => ({
        id,
        rowIndex,
        assistantText,
      })),
    ).toEqual([{ id: "a1", rowIndex: 1, assistantText: "Partial answer" }]);
  });

  it("labels the answer of a turn that never replied", () => {
    const thought = { role: "assistant" as const, text: "", reasoningTokens: 40, streaming: false };
    expect(
      deriveTimelineAssistantRailItems([
        { id: "u1", kind: "message", message: { role: "user", text: "Question" } },
        {
          id: "a0",
          kind: "message",
          showCompletionDivider: true,
          message: { role: "assistant", text: "Earlier turn" },
        },
        { id: "t1", kind: "message", showCompletionDivider: true, message: thought },
      ]).map(({ id, assistantText }) => ({ id, assistantText })),
    ).toEqual([
      { id: "a0", assistantText: "Earlier turn" },
      { id: "t1", assistantText: "Finished without a reply" },
    ]);
  });

  it("shows gutter features with hysteresis so a resize across the threshold cannot flicker", () => {
    // Off: needs the full threshold.
    expect(resolveGutterFeature(279, false, 280)).toBe(false);
    expect(resolveGutterFeature(280, false, 280)).toBe(true);
    // On: stays until 24px below it.
    expect(resolveGutterFeature(260, true, 280)).toBe(true);
    expect(resolveGutterFeature(256, true, 280)).toBe(true);
    expect(resolveGutterFeature(255, true, 280)).toBe(false);
    expect(resolveGutterFeature(Number.NaN, true, 280)).toBe(false);
    expect(resolveGutterFeature(Number.POSITIVE_INFINITY, false, 280)).toBe(false);
  });

  it("pairs each outline turn with its answer, or none while it has not answered", () => {
    const item = (id: string, rowIndex: number) => ({
      id,
      rowIndex,
      createdAt: null,
      userText: null,
      assistantText: id,
    });
    const turns = [item("u0", 0), item("u1", 4), item("u2", 9)];
    // u0 answered twice (the later one wins), u1 never, u2 once.
    const answers = [item("a0", 2), item("a0b", 3), item("a2", 11)];
    expect(pairTurnRailAnswers(turns, answers).map((answer) => answer?.id ?? null)).toEqual([
      "a0b",
      null,
      "a2",
    ]);
    // An answer from before the first loaded prompt belongs to no turn.
    expect(pairTurnRailAnswers([item("u5", 5)], [item("a-old", 1)])).toEqual([null]);
    expect(pairTurnRailAnswers([], answers)).toEqual([]);
  });

  it("resolves measured gutter geometry", () => {
    expect([47, 48, 0, Number.NaN].map(resolveTimelineTurnRailHasPersistentGutter)).toEqual([
      false,
      true,
      false,
      false,
    ]);
    expect([12, 26, 52, 1_000, 0, Number.NaN].map(resolveTimelineTurnRailHitStripWidth)).toEqual([
      8, 22, 40, 40, 0, 0,
    ]);
    expect(resolveTimelineTurnRailHeightStyle(5)).toBe("min(32px, 100%)");
    expect(resolveTimelineTurnRailTopPercent(0, 5)).toBe(0);
    expect(resolveTimelineTurnRailTopPercent(2, 5)).toBe(50);
    expect(resolveTimelineTurnRailTopPercent(4, 5)).toBe(100);
    expect(resolveTimelineTurnRailInteractiveWidth(14, false)).toBe(14);
    expect(resolveTimelineTurnRailInteractiveWidth(14, true)).toBe("22rem");
  });

  it("maps and clamps pointer positions", () => {
    const input = { itemCount: 5, railTop: 100, railHeight: 80, pointerY: 100 };
    expect(resolveTimelineTurnRailIndexFromPointer(input)).toBe(0);
    expect(resolveTimelineTurnRailIndexFromPointer({ ...input, pointerY: 140 })).toBe(2);
    expect(resolveTimelineTurnRailIndexFromPointer({ ...input, pointerY: 1_000 })).toBe(4);
    expect(resolveTimelineTurnRailIndexFromPointer({ ...input, pointerY: -1_000 })).toBe(0);
    expect(resolveTimelineTurnRailIndexFromPointer({ ...input, itemCount: 0 })).toBeNull();
  });

  it("selects the containing turn rather than the nearest following turn", () => {
    expect(resolveActiveTurnRailIndex([], 3)).toBe(-1);
    expect(resolveActiveTurnRailIndex([2, 10, 20], 10)).toBe(1);
    expect(resolveActiveTurnRailIndex([2, 10, 20], 17)).toBe(1);
    expect(resolveActiveTurnRailIndex([2, 10, 20], 0)).toBe(0);
    expect(resolveActiveTurnRailIndex([2, 10, 20], 99)).toBe(2);
  });

  it("derives user turns and their final assistant previews", () => {
    const items = deriveTimelineTurnRailItems([
      { id: "u1", kind: "message", message: { role: "user", text: "  First\n question " } },
      { id: "w1", kind: "work" },
      { id: "a1", kind: "message", message: { role: "assistant", text: "draft" } },
      { id: "a2", kind: "message", message: { role: "assistant", text: " Final\n answer " } },
      { id: "u2", kind: "message", message: { role: "user", text: "Second" } },
    ]);
    expect(items).toEqual([
      {
        id: "u1",
        rowIndex: 0,
        createdAt: null,
        userText: "First question",
        assistantText: "Final answer",
      },
      { id: "u2", rowIndex: 4, createdAt: null, userText: "Second", assistantText: null },
    ]);
  });

  it("previews an image-only turn by its images, not the prompt sent in their place", () => {
    const [item] = deriveTimelineTurnRailItems([
      {
        id: "u1",
        kind: "message",
        message: {
          role: "user",
          text: IMAGE_ONLY_BOOTSTRAP_PROMPT,
          attachments: [{ name: "login.png" }, { name: "error.png" }],
        },
      },
    ]);
    expect(item?.userText).toBe("login.png, error.png");
  });

  it("bounds previews and carries each turn's creation time", () => {
    const longAnswer = `${"word ".repeat(2_000)}TAIL_BEYOND_THE_SOURCE_LIMIT`;
    const [item] = deriveTimelineTurnRailItems([
      {
        id: "u1",
        kind: "message",
        createdAt: "2026-03-04T12:00:00.000Z",
        message: { role: "user", text: "Question" },
      },
      { id: "a1", kind: "message", message: { role: "assistant", text: longAnswer } },
    ]);
    expect(item?.createdAt).toBe("2026-03-04T12:00:00.000Z");
    expect(item?.assistantText?.length).toBe(TURN_RAIL_PREVIEW_DISPLAY_CHARS);
    expect(item?.assistantText?.endsWith("…")).toBe(true);
    expect(item?.assistantText).not.toContain("TAIL_BEYOND");
  });

  it("reuses previews for unchanged messages", () => {
    let reads = 0;
    const message = {
      role: "assistant" as const,
      get text() {
        reads += 1;
        return "Cached answer";
      },
    };
    const rows = [
      { id: "u1", kind: "message", message: { role: "user" as const, text: "Q" } },
      { id: "a1", kind: "message", message },
    ];
    deriveTimelineTurnRailItems(rows);
    const afterFirst = reads;
    expect(deriveTimelineTurnRailItems(rows)[0]?.assistantText).toBe("Cached answer");
    expect(reads).toBe(afterFirst);
  });

  it("strips terminal dumps and falls back through file and attachment names", () => {
    const terminalOnly = appendTerminalContextsToPrompt("Investigate this", [
      {
        terminalId: "terminal-1",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "bun test\nlots of output",
      },
    ]);
    const fileOnly = appendAttachedFilesToPrompt("", [
      "C:/a/one.ts",
      "/b/two.ts",
      "three.ts",
      "four.ts",
    ]);
    const items = deriveTimelineTurnRailItems([
      { id: "context", kind: "message", message: { role: "user", text: terminalOnly } },
      { id: "files", kind: "message", message: { role: "user", text: fileOnly } },
      {
        id: "image",
        kind: "message",
        message: { role: "user", text: " ", attachments: [{ name: "screenshot.png" }] },
      },
      { id: "blank", kind: "message", message: { role: "user", text: " \n " } },
    ]);
    expect(items[0]?.userText).toBe("Investigate this");
    expect(items[1]?.userText).toBe("one.ts, two.ts, three.ts +1 more");
    expect(items[2]?.userText).toBe("screenshot.png");
    expect(items[3]?.userText).toBeNull();
  });
});

describe("Codex collaboration presentation", () => {
  it.each([
    ["spawnAgent", "Spawning agent", "Spawned agent", "Agent spawn failed"],
    [
      "sendInput",
      "Sending message to 2 agents",
      "Sent message to 2 agents",
      "Message delivery failed",
    ],
    ["resumeAgent", "Resuming agent", "Resumed agent", "Agent resume failed"],
    ["wait", "Waiting for 2 agents", "Finished waiting", "Agent wait failed"],
    ["closeAgent", "Closing agent", "Closed agent", "Agent close failed"],
  ] as const)("maps %s lifecycle headings", (tool, active, completed, failed) => {
    expect(resolveCodexCollaborationHeading(tool, "inProgress", 2)).toBe(active);
    expect(resolveCodexCollaborationHeading(tool, "completed", 2)).toBe(completed);
    expect(resolveCodexCollaborationHeading(tool, "failed", 2)).toBe(failed);
    expect(resolveCodexCollaborationHeading(tool, "declined", 2)).toBe(failed);
  });

  it("uses singular, plural, and receiver-free wording", () => {
    expect(resolveCodexCollaborationHeading("sendInput", "inProgress", 1)).toBe(
      "Sending message to 1 agent",
    );
    expect(resolveCodexCollaborationHeading("sendInput", "inProgress", 0)).toBe("Sending message");
    expect(resolveCodexCollaborationHeading("sendInput", "completed", 0)).toBe("Sent message");
    expect(resolveCodexCollaborationHeading("wait", "inProgress", 0)).toBe("Waiting for agents");
  });

  it("maps every agent status and retains receiver order", () => {
    expect(
      ["pendingInit", "running", "interrupted", "completed", "errored", "shutdown", "notFound"].map(
        (status) => resolveCodexCollaborationStatusLabel(status as never),
      ),
    ).toEqual([
      "Pending",
      "Running",
      "Interrupted",
      "Completed",
      "Errored",
      "Shut down",
      "Not found",
    ]);
    expect(
      deriveCodexCollaborationResponseRows(
        ["b", "a"],
        [
          { threadId: "a", status: "running" },
          { threadId: "b", status: "completed", message: "Done" },
          { threadId: "extra", status: "completed" },
        ],
      ).map((state) => state.threadId),
    ).toEqual(["b", "a"]);
  });
});

function workEntry(
  overrides: Partial<WorkEntryClassificationSource> = {},
): WorkEntryClassificationSource {
  return { label: "Tool call", tone: "tool", ...overrides } as WorkEntryClassificationSource;
}

describe("summarizeWorkGroup", () => {
  it("counts edited and read files and commands in a fixed order", () => {
    expect(
      summarizeWorkGroup([
        workEntry({ command: "bun run lint", itemType: "command_execution" }),
        workEntry({ requestKind: "file-read", readPaths: ["a.ts", "b.ts"] }),
        workEntry({ fileChangeId: "fc-1" as never, changedFiles: ["a.ts", "b.ts"] }),
        workEntry({ requestKind: "file-read" }),
        workEntry({ command: "bun fmt", itemType: "command_execution" }),
      ]),
    ).toBe("Edited 2 files · Read 3 files · Ran 2 commands");
  });

  it("uses singular nouns for single counts", () => {
    expect(
      summarizeWorkGroup([
        workEntry({ requestKind: "file-change" }),
        workEntry({ subagentType: "explore" }),
        workEntry({ tone: "error", label: "Failed" }),
      ]),
    ).toBe("Edited 1 file · 1 agent");
  });

  it("counts a file edited or read several times once", () => {
    expect(
      summarizeWorkGroup([
        workEntry({ requestKind: "file-change", changedFiles: ["a.ts"] }),
        workEntry({ requestKind: "file-change", changedFiles: ["a.ts"] }),
        workEntry({ requestKind: "file-change", changedFiles: ["a.ts", "b.ts"] }),
        workEntry({ requestKind: "file-read", readPaths: ["a.ts"] }),
        workEntry({ requestKind: "file-read", readPaths: ["a.ts"] }),
      ]),
    ).toBe("Edited 2 files · Read 1 file");
  });

  it("counts the paths of reads detected from shell commands", () => {
    // Shaped like commandTimelineEntry's file-read rows, which keep paths in `changedFiles`.
    const shellRead = (changedFiles: string[]) =>
      workEntry({ requestKind: "file-read", label: "Read file", changedFiles });
    expect(
      summarizeWorkGroup([
        shellRead(["src/a.ts"]),
        shellRead(["src/a.ts"]),
        workEntry({ requestKind: "file-read", readPaths: ["src/a.ts"] }),
      ]),
    ).toBe("Read 1 file");
    expect(summarizeWorkGroup([shellRead(["a.ts", "b.ts"])])).toBe("Read 2 files");
  });

  it("counts each pathless edit once alongside distinct paths", () => {
    expect(
      summarizeWorkGroup([
        workEntry({ requestKind: "file-change" }),
        workEntry({ requestKind: "file-change" }),
        workEntry({ requestKind: "file-change", changedFiles: ["a.ts"] }),
      ]),
    ).toBe("Edited 3 files");
  });

  it("leaves errors out of the buckets, so they never fold into the remainder", () => {
    expect(
      summarizeWorkGroup([
        workEntry({ requestKind: "file-change" }),
        workEntry({ requestKind: "file-read" }),
        workEntry({ searchSummary: "foo in src" }),
        workEntry({ command: "ls", itemType: "command_execution" }),
        workEntry({ tone: "error", label: "Failed" }),
      ]),
    ).toBe("Edited 1 file · Read 1 file · 1 search · Ran 1 command");
  });

  it("falls back to a step count when every entry is an error", () => {
    expect(
      summarizeWorkGroup([
        workEntry({ tone: "error", label: "Failed" }),
        workEntry({ tone: "error", label: "Failed again" }),
      ]),
    ).toBe("2 steps");
  });

  it("names at most four buckets and counts the rest as more", () => {
    expect(
      summarizeWorkGroup([
        workEntry({ requestKind: "file-change" }),
        workEntry({ requestKind: "file-read" }),
        workEntry({ searchSummary: "foo in src" }),
        workEntry({ command: "ls", itemType: "command_execution" }),
        workEntry({ subagentType: "explore" }),
        workEntry({ label: "Fetch" }),
      ]),
    ).toBe("Edited 1 file · Read 1 file · 1 search · Ran 1 command · 2 more");
  });

  it("falls back to a step count when nothing is classifiable", () => {
    expect(summarizeWorkGroup([workEntry({ tone: "info" }), workEntry({ tone: "thinking" })])).toBe(
      "2 steps",
    );
  });
});

describe("summarizeWorkGroupIssues", () => {
  it("counts errors and failed calls apart from declined calls and other issues", () => {
    expect(
      summarizeWorkGroupIssues([
        { tone: "error" },
        { tone: "tool", status: "failed", isIssue: true },
        { tone: "tool", status: "declined", isIssue: true },
        { tone: "info", isIssue: true },
        { tone: "tool", status: "completed" },
      ]),
    ).toEqual({ errorCount: 2, warningCount: 2 });
  });

  it("counts hooks nested under a call and each occurrence of a merged warning", () => {
    expect(
      summarizeWorkGroupIssues([
        {
          tone: "tool",
          status: "completed",
          nestedDiagnostics: [
            { tone: "info", isIssue: true },
            { tone: "error", isIssue: true },
            { tone: "info", isIssue: false },
          ],
        },
        { tone: "info", isIssue: true, warningCount: 3 },
      ]),
    ).toEqual({ errorCount: 1, warningCount: 4 });
  });

  it("returns one shared empty result for a group without issues", () => {
    const first = summarizeWorkGroupIssues([{ tone: "tool", status: "completed" }]);
    expect(first).toEqual({ errorCount: 0, warningCount: 0 });
    expect(summarizeWorkGroupIssues([])).toBe(first);
  });
});

describe("workEntryDurationMs", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 2, 4, 12, 0, seconds)).toISOString();

  it("measures a completion snapshot from its recorded start", () => {
    expect(workEntryDurationMs({ createdAt: at(5), startedAt: at(2), status: "completed" })).toBe(
      3_000,
    );
  });

  it("measures a coalesced call from its first snapshot to its finish", () => {
    expect(workEntryDurationMs({ createdAt: at(1), completedAt: at(4), status: "failed" })).toBe(
      3_000,
    );
  });

  it("is unknown without a start, while running, or when the clock went backwards", () => {
    expect(workEntryDurationMs({ createdAt: at(5), status: "completed" })).toBeUndefined();
    expect(
      workEntryDurationMs({ createdAt: at(5), startedAt: at(2), status: "inProgress" }),
    ).toBeUndefined();
    expect(
      workEntryDurationMs({ createdAt: at(2), startedAt: at(5), status: "completed" }),
    ).toBeUndefined();
  });

  it("shows durations of a second or more, and any failed call's", () => {
    expect(shouldShowWorkEntryDuration({ status: "completed" }, 999)).toBe(false);
    expect(shouldShowWorkEntryDuration({ status: "completed" }, 1_000)).toBe(true);
    expect(shouldShowWorkEntryDuration({ status: "failed" }, 200)).toBe(true);
    expect(shouldShowWorkEntryDuration({ status: "failed" }, undefined)).toBe(false);
  });
});

describe("workGroupDurationMs", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 2, 4, 12, 0, seconds)).toISOString();

  it("spans from the earliest start to the latest finish", () => {
    expect(
      workGroupDurationMs([
        { createdAt: at(10), startedAt: at(4) },
        { createdAt: at(6), completedAt: at(20) },
        { createdAt: at(12) },
      ]),
    ).toBe(16_000);
  });

  it("is unknown for an empty group", () => {
    expect(workGroupDurationMs([])).toBeUndefined();
  });
});

describe("formatWorkGroupMarkdown", () => {
  const entries = [
    { label: "Thinking", tone: "thinking" as const },
    { label: "Read file", tone: "tool" as const, readPaths: ["src/a.ts", "src/b.ts"] },
    {
      label: "Ran command",
      tone: "tool" as const,
      command: "bun run typecheck",
      status: "failed" as const,
      isIssue: true,
    },
    { label: "Edited file", tone: "tool" as const, changedFiles: ["src/a.ts"] },
    { label: "Searched", tone: "tool" as const, searchSummary: "workLogFilter in src" },
    { label: "Write file", tone: "tool" as const, status: "declined" as const, isIssue: true },
    { label: "Hook warning", tone: "info" as const, isIssue: true, detail: "slow hook\nmore" },
  ];

  it("lists each step with its command or paths in code spans and marks failures", () => {
    expect(formatWorkGroupMarkdown(entries, { durationMs: 221_000 })).toBe(
      [
        "## Work log (3m 41s)",
        "",
        "- Read file - `src/a.ts`, `src/b.ts`",
        "- Ran command - `bun run typecheck`: failed",
        "- Edited file - `src/a.ts`",
        "- Searched - workLogFilter in src",
        "- Write file: declined",
        "- Hook warning - slow hook",
      ].join("\n"),
    );
  });

  it("keeps only issues when asked, and drops a sub-second duration", () => {
    expect(formatWorkGroupMarkdown(entries, { issuesOnly: true, durationMs: 400 })).toBe(
      [
        "## Work log",
        "",
        "- Ran command - `bun run typecheck`: failed",
        "- Write file: declined",
        "- Hook warning - slow hook",
      ].join("\n"),
    );
  });

  it("keeps a call whose nested hook failed, and lists the hook under it", () => {
    const call = {
      label: "Ran command",
      tone: "tool" as const,
      status: "completed" as const,
      command: "bun run lint",
      nestedDiagnostics: [
        { label: "preToolUse hook", tone: "info" as const, isIssue: false },
        { label: "postToolUse hook (failed)", tone: "error" as const, isIssue: true },
      ],
    };
    const read = { label: "Read file", tone: "tool" as const, readPaths: ["a.ts"] };
    expect(workEntryHasIssue(call)).toBe(true);
    expect(workEntryHasIssue(read)).toBe(false);
    expect(formatWorkGroupMarkdown([read, call], { issuesOnly: true })).toBe(
      ["## Work log", "", "- Ran command - `bun run lint`", "  - postToolUse hook (failed)"].join(
        "\n",
      ),
    );
  });

  it("uses the row heading it is given and guards code spans that contain backticks", () => {
    expect(
      formatWorkGroupMarkdown([{ label: "x", tone: "tool" as const, command: "echo `date`" }], {
        headingOf: () => "Shell",
      }),
    ).toBe(["## Work log", "", "- Shell - `` echo `date` ``"].join("\n"));
    // A longer run of backticks gets a longer fence.
    expect(
      formatWorkGroupMarkdown([{ label: "x", tone: "tool" as const, command: "printf '``'" }], {
        headingOf: () => "Shell",
      }),
    ).toBe(["## Work log", "", "- Shell - ``` printf '``' ```"].join("\n"));
  });

  it("keeps multi-line headings and searches on their list line", () => {
    expect(
      formatWorkGroupMarkdown([
        { label: "Searched\n# not a heading", tone: "tool" as const, searchSummary: "a\nb" },
      ]),
    ).toBe(["## Work log", "", "- Searched # not a heading - a b"].join("\n"));
  });

  it("has nothing to copy for thinking rows alone", () => {
    expect(hasWorkGroupMarkdownContent([{ tone: "thinking" }])).toBe(false);
    expect(hasWorkGroupMarkdownContent([{ tone: "thinking" }, { tone: "tool" }])).toBe(true);
  });

  it("says a command once when the row heading is the command", () => {
    expect(
      formatWorkGroupMarkdown(
        [{ label: "x", tone: "tool" as const, command: "bun run lint", status: "failed" as const }],
        { headingOf: () => "Bun run lint" },
      ),
    ).toBe(["## Work log", "", "- `bun run lint`: failed"].join("\n"));
  });

  it("caps long path lists", () => {
    const paths = Array.from({ length: 7 }, (_, index) => `f${index}.ts`);
    expect(
      formatWorkGroupMarkdown([{ label: "Read file", tone: "tool" as const, readPaths: paths }]),
    ).toContain("`f4.ts` +2 more");
  });
});

describe("resolveIssueJumpTarget", () => {
  const base = { issueRowIndices: [2, 8, 15], firstVisibleIndex: 5, lastVisibleIndex: 12 };

  it("reaches an issue already in view first, either way", () => {
    expect(resolveIssueJumpTarget({ ...base, direction: 1, lastJumpIndex: -1 })).toBe(8);
    expect(resolveIssueJumpTarget({ ...base, direction: -1, lastJumpIndex: -1 })).toBe(8);
  });

  it("works in a thread that fits on screen, including its first row", () => {
    const short = { issueRowIndices: [0, 3], firstVisibleIndex: 0, lastVisibleIndex: 5 };
    expect(resolveIssueJumpTarget({ ...short, direction: -1, lastJumpIndex: -1 })).toBe(3);
    expect(resolveIssueJumpTarget({ ...short, direction: 1, lastJumpIndex: -1 })).toBe(0);
    expect(resolveIssueJumpTarget({ ...short, direction: -1, lastJumpIndex: 3 })).toBe(0);
  });

  it("continues from the last jump while it is still in view", () => {
    expect(resolveIssueJumpTarget({ ...base, direction: 1, lastJumpIndex: 8 })).toBe(15);
    expect(resolveIssueJumpTarget({ ...base, direction: -1, lastJumpIndex: 8 })).toBe(2);
  });

  it("ignores a last jump the reader scrolled away from", () => {
    expect(resolveIssueJumpTarget({ ...base, direction: 1, lastJumpIndex: 15 })).toBe(8);
  });

  it("does nothing at either end", () => {
    expect(
      resolveIssueJumpTarget({
        ...base,
        direction: 1,
        firstVisibleIndex: 15,
        lastJumpIndex: 15,
        lastVisibleIndex: 20,
      }),
    ).toBeUndefined();
    expect(
      resolveIssueJumpTarget({
        issueRowIndices: [8, 15],
        direction: -1,
        firstVisibleIndex: 0,
        lastVisibleIndex: 5,
        lastJumpIndex: -1,
      }),
    ).toBeUndefined();
    expect(
      resolveIssueJumpTarget({ ...base, issueRowIndices: [], direction: 1, lastJumpIndex: -1 }),
    ).toBeUndefined();
  });
});

describe("applyWorkLogFilterToEntry", () => {
  const hook = {
    id: "hook",
    createdAt: "2026-03-04T12:00:00.000Z",
    label: "postToolUse hook (failed)",
    tone: "error" as const,
    category: "hook" as const,
    isIssue: true,
  };
  const review = {
    id: "review",
    createdAt: "2026-03-04T12:00:00.000Z",
    label: "Approval review",
    tone: "info" as const,
    category: "review" as const,
  };
  const tool = {
    id: "tool",
    createdAt: "2026-03-04T12:00:00.000Z",
    label: "bun run lint",
    tone: "tool" as const,
    category: "tool" as const,
    nestedDiagnostics: [hook, review],
  };

  it("keeps a row whose attached results match and narrows them to the matches", () => {
    expect(applyWorkLogFilterToEntry(tool, "all")).toBe(tool);
    expect(applyWorkLogFilterToEntry(tool, "hooks")).toMatchObject({
      id: "tool",
      nestedDiagnostics: [hook],
    });
    expect(applyWorkLogFilterToEntry(tool, "issues")?.nestedDiagnostics).toEqual([hook]);
    const tools = applyWorkLogFilterToEntry(tool, "tools");
    expect(tools?.id).toBe("tool");
    expect(tools && "nestedDiagnostics" in tools).toBe(false);
    // The same row and filter give the same copy back.
    expect(applyWorkLogFilterToEntry(tool, "hooks")).toBe(applyWorkLogFilterToEntry(tool, "hooks"));
  });

  it("drops rows with no match and always keeps pending approvals", () => {
    const read = { ...tool, id: "read", nestedDiagnostics: [] };
    expect(applyWorkLogFilterToEntry(read, "hooks")).toBeNull();
    const approval = {
      id: "approval",
      createdAt: "2026-03-04T12:00:00.000Z",
      label: "Approve command",
      tone: "info" as const,
      pendingApproval: {
        requestId: "request-1",
        requestKind: "command",
        createdAt: "2026-03-04T12:00:00.000Z",
      },
    } as unknown as Parameters<typeof applyWorkLogFilterToEntry>[0];
    for (const filter of ["tools", "hooks", "issues"] as const) {
      expect(applyWorkLogFilterToEntry(approval, filter)).toBe(approval);
    }
  });

  it("finds hooks attached to a call", () => {
    expect(workEntryHasHook(tool)).toBe(true);
    expect(workEntryHasHook({ ...tool, nestedDiagnostics: [review] })).toBe(false);
  });
});

describe("isWorkEntryDetailExpandable", () => {
  it("opens failed rows, multi-line or long details, and asides", () => {
    expect(isWorkEntryDetailExpandable({ tone: "tool", status: "failed", detail: "exit 2" })).toBe(
      true,
    );
    expect(isWorkEntryDetailExpandable({ tone: "tool", detail: "line one\nline two" })).toBe(true);
    expect(isWorkEntryDetailExpandable({ tone: "tool", detail: "x".repeat(121) })).toBe(true);
    expect(
      isWorkEntryDetailExpandable({ tone: "info", activityKind: "native.aside", detail: "Yes." }),
    ).toBe(true);
  });

  it("keeps short single-line details and detail-less rows inline", () => {
    expect(isWorkEntryDetailExpandable({ tone: "tool", detail: "src/a.ts" })).toBe(false);
    expect(isWorkEntryDetailExpandable({ tone: "tool", status: "failed" })).toBe(false);
    expect(isWorkEntryDetailExpandable({ tone: "error", detail: "   " })).toBe(false);
  });
});

describe("findLastUserMessageRowIndex", () => {
  it("returns the newest user message row", () => {
    expect(
      findLastUserMessageRowIndex([
        { kind: "message", message: { role: "user" } },
        { kind: "work" },
        { kind: "message", message: { role: "assistant" } },
        { kind: "message", message: { role: "user" } },
        { kind: "work" },
      ]),
    ).toBe(3);
  });

  it("returns -1 without a user message", () => {
    expect(
      findLastUserMessageRowIndex([
        { kind: "work" },
        { kind: "message", message: { role: "assistant" } },
      ]),
    ).toBe(-1);
  });
});

describe("isThoughtOnlyAssistantMessage", () => {
  const base = { role: "assistant" as const, text: "", streaming: false };

  it("matches finished assistant messages that carry only reasoning", () => {
    expect(isThoughtOnlyAssistantMessage({ ...base, reasoningText: "Thinking" })).toBe(true);
    expect(isThoughtOnlyAssistantMessage({ ...base, text: " \n", reasoningText: "Thinking" })).toBe(
      true,
    );
    expect(isThoughtOnlyAssistantMessage({ ...base, reasoningTokens: 120 })).toBe(true);
  });

  it("leaves streaming, replying, empty and non-assistant messages alone", () => {
    expect(
      isThoughtOnlyAssistantMessage({ ...base, streaming: true, reasoningText: "Thinking" }),
    ).toBe(false);
    expect(
      isThoughtOnlyAssistantMessage({ ...base, text: "Done", reasoningText: "Thinking" }),
    ).toBe(false);
    expect(isThoughtOnlyAssistantMessage({ ...base, reasoningText: "  " })).toBe(false);
    expect(isThoughtOnlyAssistantMessage(base)).toBe(false);
    expect(
      isThoughtOnlyAssistantMessage({ ...base, role: "user", reasoningText: "Thinking" }),
    ).toBe(false);
  });
});
