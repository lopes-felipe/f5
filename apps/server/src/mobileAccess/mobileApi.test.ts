import { describe, expect, it } from "vitest";
import { latestHtmlRenders, MOBILE_HTML_RENDER_CARDS } from "./mobileApi.ts";

const at = (minute: number) => `2026-11-29T10:${String(minute).padStart(2, "0")}:00.000Z`;
const page = (attachmentId: string, minute: number, replaces?: string) => ({
  id: "activity-" + attachmentId,
  createdAt: at(minute),
  payload: {
    htmlRender: { attachmentId, title: "Plan", height: 300, ...(replaces ? { replaces } : {}) },
  },
});
const ids = (rows: ReturnType<typeof latestHtmlRenders>) =>
  rows.map((row) => row.htmlRender.attachmentId);

describe("latestHtmlRenders", () => {
  it("keeps only the newest version of each page, through chains and branches", () => {
    expect(
      ids(
        latestHtmlRenders([
          page("v3", 3, "v2"),
          page("v1", 1),
          page("v2", 2, "v1"),
          page("other", 4),
          // Two updates to the same earlier version keep only the later one.
          page("branch", 5, "v1"),
        ]),
      ),
    ).toEqual(["other", "branch"]);
  });

  it("returns the latest pages oldest first, capped, and skips malformed rows", () => {
    const rows = Array.from({ length: MOBILE_HTML_RENDER_CARDS + 3 }, (_, index) =>
      page("p" + index, index),
    ).toReversed();
    const kept = latestHtmlRenders([
      ...rows,
      { id: "broken", createdAt: at(59), payload: { htmlRender: { title: "No id" } } },
      { id: "null", createdAt: at(58), payload: null },
    ]);
    expect(ids(kept)).toEqual(
      Array.from({ length: MOBILE_HTML_RENDER_CARDS }, (_, index) => "p" + (index + 3)),
    );
    expect(kept[0]).toEqual({
      id: "activity-p3",
      createdAt: at(3),
      kind: "htmlRender",
      summary: "Plan",
      htmlRender: { attachmentId: "p3", title: "Plan", height: 300 },
    });
  });

  it("survives a cycle of replaces", () => {
    expect(ids(latestHtmlRenders([page("a", 1, "b"), page("b", 2, "a")]))).toHaveLength(1);
  });
});
