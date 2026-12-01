import { expect, it } from "vitest";
import { buildTimeline, dedupeActivity, workSummary, type Activity } from "./timeline";

const message = (messageId: string, createdAt: string, role = "assistant") => ({
  messageId,
  role,
  text: messageId,
  streaming: false,
  createdAt,
});
const tool = (id: string, createdAt: string, change: Partial<Activity> = {}): Activity => ({
  id,
  createdAt,
  kind: "tool.completed",
  summary: id,
  ...change,
});
const page = (id: string, createdAt: string): Activity => ({
  id,
  createdAt,
  kind: "htmlRender",
  summary: "Chart",
  htmlRender: { attachmentId: "html-" + id, title: "Chart", height: 300 },
});

const keys = (items: ReturnType<typeof buildTimeline>) => items.map((item) => item.key);

it("interleaves messages, grouped tool work, pages and turn summaries", () => {
  const items = buildTimeline({
    messages: [
      message("m1", "2026-11-29T10:00:00.000Z", "user"),
      message("m2", "2026-11-29T10:05:00.000Z"),
    ],
    activity: [
      tool("t1", "2026-11-29T10:01:00.000Z"),
      tool("t2", "2026-11-29T10:02:00.000Z"),
      page("p1", "2026-11-29T10:03:00.000Z"),
      tool("t3", "2026-11-29T10:04:00.000Z"),
    ],
    turns: [
      {
        turnId: "turn-1",
        state: "completed",
        startedAt: "2026-11-29T10:00:00.000Z",
        completedAt: "2026-11-29T10:05:00.000Z",
        diffStats: { files: 2, additions: 10, deletions: 1 },
      },
      {
        turnId: "turn-0",
        state: "completed",
        startedAt: null,
        completedAt: "2026-11-29T09:00:00.000Z",
      },
    ],
    plan: "Do it",
    hasOlderMessages: false,
    running: false,
  });
  expect(keys(items)).toEqual([
    "message:m1",
    "work:t1",
    "page:p1",
    "work:t3",
    "message:m2",
    "turn:turn-1",
    "plan",
  ]);
  const work = items[1];
  expect(work?.kind === "work" && work.entries.map((entry) => entry.id)).toEqual(["t1", "t2"]);
});

it("marks the trailing work group live while the thread runs", () => {
  const items = buildTimeline({
    messages: [message("m1", "2026-11-29T10:00:00.000Z", "user")],
    activity: [tool("t1", "2026-11-29T10:01:00.000Z", { kind: "tool.started" })],
    hasOlderMessages: false,
    running: true,
  });
  expect(items.at(-1)).toMatchObject({ kind: "work", live: true });
});

it("holds back entries older than the first loaded message", () => {
  const items = buildTimeline({
    messages: [message("m1", "2026-11-29T10:05:00.000Z")],
    activity: [page("old", "2026-11-29T10:01:00.000Z"), page("new", "2026-11-29T10:06:00.000Z")],
    hasOlderMessages: true,
    running: false,
  });
  expect(keys(items)).toEqual(["message:m1", "page:new"]);
});

it("keeps one row per command execution at its latest state", () => {
  const rows = dedupeActivity([
    tool("a", "1", { kind: "tool.started", executionId: "x" }),
    tool("b", "2"),
    tool("c", "3", { executionId: "x", status: "failed" }),
  ]);
  expect(rows.map((row) => row.id)).toEqual(["c", "b"]);
  expect(workSummary(rows)).toBe("2 tools · 1 failed");
});
