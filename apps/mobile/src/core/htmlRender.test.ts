import { describe, expect, it } from "vitest";
import { htmlThemeFromPalette } from "../design/htmlTheme";
import { graphite, paletteFromTokens } from "../design/tokens";
import {
  allowHtmlRenderNavigation,
  mobileHtmlRenderDocument,
  usesDesktopBridge,
} from "./htmlRender";

const theme = htmlThemeFromPalette(paletteFromTokens(graphite.dark, "dark"));

describe("mobile page document", () => {
  it("has no bridge or network, and lays out at the device width", () => {
    const document = mobileHtmlRenderDocument("<p>Hi</p>", theme, { scrollable: false });
    expect(document).toContain('<meta name="viewport" content="width=device-width');
    expect(document).toContain("default-src 'none'");
    expect(document).toContain('const __f5Bridge="";');
    expect(document).not.toContain("window,'f5'");
    expect(document).toContain("line-height:1.5;overflow:hidden}");
  });

  it("scrolls full screen, where no bridge turns scrolling on", () => {
    expect(mobileHtmlRenderDocument("<p>Hi</p>", theme, { scrollable: true })).toContain(
      "line-height:1.5;overflow:auto}",
    );
  });

  it("uses the app's palette", () => {
    const light = htmlThemeFromPalette(paletteFromTokens(graphite.light, "light"));
    const document = mobileHtmlRenderDocument("<p>Hi</p>", light, { scrollable: false });
    expect(light.appearance).toBe("light");
    expect(document).toContain(graphite.light.primary);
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
