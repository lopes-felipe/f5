import { describe, expect, it } from "vitest";
import { newestHtmlRenderVersions } from "./htmlRenderVersions";

describe("newestHtmlRenderVersions", () => {
  it("maps every superseded page to the end of its chain", () => {
    const newest = newestHtmlRenderVersions([
      { attachmentId: "v1" },
      { attachmentId: "v2", replaces: "v1" },
      { attachmentId: "v3", replaces: "v2" },
      { attachmentId: "other" },
    ]);
    expect([...newest]).toEqual([
      ["v1", "v3"],
      ["v2", "v3"],
    ]);
  });

  it("chains a second page that names an already replaced page, so one version stays current", () => {
    const newest = newestHtmlRenderVersions([
      { attachmentId: "v1" },
      { attachmentId: "v2", replaces: "v1" },
      { attachmentId: "v3", replaces: "v1" },
    ]);
    expect(newest.get("v1")).toBe("v3");
    expect(newest.get("v2")).toBe("v3");
    expect(newest.has("v3")).toBe(false);
  });

  it("ends a cycle instead of looping, and ignores a page replacing itself", () => {
    const newest = newestHtmlRenderVersions([
      { attachmentId: "a", replaces: "b" },
      { attachmentId: "b", replaces: "a" },
      { attachmentId: "c", replaces: "c" },
    ]);
    expect(newest.get("a")).toBe("a");
    expect(newest.get("b")).toBe("b");
    expect(newest.has("c")).toBe(false);
  });
});
