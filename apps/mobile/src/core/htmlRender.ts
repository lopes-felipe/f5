import type { MobileMessage, MobileThreadTail } from "@t3tools/contracts/mobile/v1";
import { htmlRenderDocument, type HtmlRenderTheme } from "@t3tools/shared/htmlRender";

type Message = typeof MobileMessage.Type;
type Activity = (typeof MobileThreadTail.Type)["activity"][number];
export type MobileHtmlRender = NonNullable<Activity["htmlRender"]> & {
  readonly id: string;
  readonly createdAt: string;
};
export type TimelineItem =
  | { readonly kind: "message"; readonly key: string; readonly message: Message }
  | { readonly kind: "page"; readonly key: string; readonly page: MobileHtmlRender };

/** The app's own dark palette, so a page matches the conversation around it. */
export const MOBILE_HTML_RENDER_THEME: HtmlRenderTheme = {
  appearance: "dark",
  variables: {
    "--background": "#1a2130",
    "--foreground": "#f2f5fc",
    "--card": "#10141c",
    "--card-foreground": "#f2f5fc",
    "--popover": "#10141c",
    "--popover-foreground": "#f2f5fc",
    "--primary": "#a9caff",
    "--primary-foreground": "#09182c",
    "--secondary": "#253045",
    "--secondary-foreground": "#f2f5fc",
    "--muted": "#253045",
    "--muted-foreground": "#aab8ce",
    "--accent": "#253045",
    "--accent-foreground": "#f2f5fc",
    "--destructive": "#ffb5b8",
    "--destructive-foreground": "#2c0a0c",
    "--border": "#344057",
    "--input": "#344057",
    "--ring": "#a9caff",
    "--info": "#a9caff",
    "--info-foreground": "#09182c",
    "--success": "#9be3b4",
    "--success-foreground": "#082a15",
    "--warning": "#f5d38a",
    "--warning-foreground": "#2c2006",
    "--chart-1": "#a9caff",
    "--chart-2": "#9be3b4",
    "--chart-3": "#f5d38a",
    "--chart-4": "#f2a9d9",
    "--chart-5": "#c5b3ff",
    "--chart-6": "#8fdcdc",
    "--radius": "10px",
  },
};

/**
 * The page as the phone's web view loads it: no bridge, no network (the document's CSP), and
 * laid out at the device width. Full screen, the page scrolls itself.
 */
export function mobileHtmlRenderDocument(html: string, options: { scrollable: boolean }): string {
  return htmlRenderDocument(html, MOBILE_HTML_RENDER_THEME, "", {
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

/**
 * Messages and pages in the order they happened; a tie keeps the message first. While older
 * messages are still unloaded, pages from before the loaded ones wait for them, rather than
 * sitting above the first loaded message.
 */
export function mobileTimeline(
  messages: readonly Message[],
  activity: readonly Activity[],
  hasOlderMessages: boolean,
): TimelineItem[] {
  const oldest = messages[0]?.createdAt;
  const pages = activity.flatMap((entry) =>
    entry.htmlRender && !(hasOlderMessages && oldest !== undefined && entry.createdAt < oldest)
      ? [{ ...entry.htmlRender, id: entry.id, createdAt: entry.createdAt } as MobileHtmlRender]
      : [],
  );
  const items: TimelineItem[] = messages.map((message) => ({
    kind: "message",
    key: "message:" + message.messageId,
    message,
  }));
  for (const page of pages) {
    const index = items.findIndex(
      (item) => item.kind === "message" && item.message.createdAt > page.createdAt,
    );
    const item: TimelineItem = { kind: "page", key: "page:" + page.id, page };
    if (index === -1) items.push(item);
    else items.splice(index, 0, item);
  }
  return items;
}
