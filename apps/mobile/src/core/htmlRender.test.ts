import { describe, expect, it } from "vitest";
import { allowHtmlRenderNavigation, mobileHtmlRenderDocument, mobileTimeline } from "./htmlRender";

const message = (messageId: string, createdAt: string) => ({
  messageId,
  role: "assistant",
  text: messageId,
  streaming: false,
  createdAt,
});
const page = (id: string, createdAt: string) => ({
  id,
  createdAt,
  kind: "htmlRender",
  summary: "Chart",
  htmlRender: { attachmentId: "html-" + id, title: "Chart", height: 300 },
});

describe("mobileTimeline", () => {
  it("places pages between the messages around them and skips other activity", () => {
    const items = mobileTimeline(
      [message("m1", "2026-11-29T10:00:00.000Z"), message("m2", "2026-11-29T10:02:00.000Z")],
      [
        page("p1", "2026-11-29T10:01:00.000Z"),
        { id: "tool", createdAt: "2026-11-29T10:01:30.000Z", kind: "tool.completed", summary: "" },
        page("p2", "2026-11-29T10:03:00.000Z"),
      ],
    );
    expect(items.map((item) => item.key)).toEqual([
      "message:m1",
      "page:p1",
      "message:m2",
      "page:p2",
    ]);
  });
});

describe("mobile page document", () => {
  it("has no bridge or network, and lays out at the device width", () => {
    const document = mobileHtmlRenderDocument("<p>Hi</p>");
    expect(document).toContain('<meta name="viewport" content="width=device-width');
    expect(document).toContain("default-src 'none'");
    expect(document).toContain('const __f5Bridge="";');
    expect(document).not.toContain("window,'f5'");
  });

  it("allows only the page itself to load", () => {
    expect(allowHtmlRenderNavigation("about:blank")).toBe(true);
    expect(allowHtmlRenderNavigation("https://example.com/?leak=1")).toBe(false);
    expect(allowHtmlRenderNavigation("data:text/html,hi")).toBe(false);
  });
});
