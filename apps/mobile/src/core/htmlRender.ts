import type { MobileThreadTail } from "@t3tools/contracts/mobile/v1";
import { htmlRenderDocument, type HtmlRenderTheme } from "@t3tools/shared/htmlRender";

type Activity = (typeof MobileThreadTail.Type)["activity"][number];
export type MobileHtmlRender = NonNullable<Activity["htmlRender"]> & {
  readonly id: string;
  readonly createdAt: string;
};

/**
 * The page as the phone's web view loads it: no bridge, no network (the document's CSP), and
 * laid out at the device width, in the app's current palette. Full screen, the page scrolls.
 */
export function mobileHtmlRenderDocument(
  html: string,
  theme: HtmlRenderTheme,
  options: { scrollable: boolean },
): string {
  return htmlRenderDocument(html, theme, "", {
    allowRemoteContent: false,
    viewport: true,
    scrollable: options.scrollable,
  });
}

/**
 * The web view loads only the page itself; links and scripted navigation go nowhere. The web
 * view must route every URL here (`originWhitelist` of `*`): a URL outside its whitelist is
 * handed to iOS to open instead.
 */
export function allowHtmlRenderNavigation(url: string): boolean {
  return url === "about:blank";
}

/** Whether the page calls `window.f5`, which only the desktop provides. */
export function usesDesktopBridge(html: string): boolean {
  return /\bf5\s*\.\s*(?:sendMessage|setState)\b|\bwindow\s*\.\s*f5\b/.test(html);
}
