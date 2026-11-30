import { describe, expect, it } from "vitest";
import {
  allowHtmlRenderNavigation,
  mobileHtmlRenderDocument,
  mobileTimeline,
  usesDesktopBridge,
} from "./htmlRender";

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
      false,
    );
    expect(items.map((item) => item.key)).toEqual([
      "message:m1",
      "page:p1",
      "message:m2",
      "page:p2",
    ]);
  });

  it("holds back pages from before the loaded messages while older ones are unloaded", () => {
    const messages = [message("m1", "2026-11-29T10:05:00.000Z")];
    const activity = [
      page("old", "2026-11-29T10:01:00.000Z"),
      page("new", "2026-11-29T10:06:00.000Z"),
    ];
    expect(mobileTimeline(messages, activity, true).map((item) => item.key)).toEqual([
      "message:m1",
      "page:new",
    ]);
    expect(mobileTimeline(messages, activity, false).map((item) => item.key)).toEqual([
      "page:old",
      "message:m1",
      "page:new",
    ]);
  });
});

describe("mobile page document", () => {
  it("has no bridge or network, and lays out at the device width", () => {
    const document = mobileHtmlRenderDocument("<p>Hi</p>", { scrollable: false });
    expect(document).toContain('<meta name="viewport" content="width=device-width');
    expect(document).toContain("default-src 'none'");
    expect(document).toContain('const __f5Bridge="";');
    expect(document).not.toContain("window,'f5'");
    expect(document).toContain("line-height:1.5;overflow:hidden}");
  });

  it("scrolls full screen, where no bridge turns scrolling on", () => {
    expect(mobileHtmlRenderDocument("<p>Hi</p>", { scrollable: true })).toContain(
      "line-height:1.5;overflow:auto}",
    );
  });

  it("notices pages that need the desktop bridge", () => {
    expect(usesDesktopBridge("<button onclick=\"window.f5.sendMessage('hi')\">Go</button>")).toBe(
      true,
    );
    expect(usesDesktopBridge("<script>f5.setState({a:1})</script>")).toBe(true);
    expect(usesDesktopBridge("<p>The f5 key refreshes</p>")).toBe(false);
  });

  it("allows only the page itself to load", () => {
    expect(allowHtmlRenderNavigation("about:blank")).toBe(true);
    expect(allowHtmlRenderNavigation("https://example.com/?leak=1")).toBe(false);
    expect(allowHtmlRenderNavigation("data:text/html,hi")).toBe(false);
    expect(allowHtmlRenderNavigation("about:srcdoc")).toBe(false);
    expect(allowHtmlRenderNavigation("tel:5551234")).toBe(false);
  });
});
