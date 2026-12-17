import { useEffect, useMemo, useState } from "react";
import { WebView } from "react-native-webview";
import { allowHtmlRenderNavigation, mobileHtmlRenderDocument } from "../../core/htmlRender";
import { useMobileModel } from "../../core/model";
import { mobileSync } from "../../core/sync";
import { MobileRpcError } from "../../core/wsClient";
import { htmlThemeFromPalette } from "../../design/htmlTheme";
import { useTheme } from "../../design/theme";

/** Loads a page an agent showed once the connection is ready; a loaded page stays across drops. */
export function useHtmlRender(attachmentId: string) {
  const ready = useMobileModel((state) => state.status === "ready");
  const [html, setHtml] = useState<string | null>(null);
  const [failure, setFailure] = useState<"too-large" | "failed" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const loaded = html !== null;
  useEffect(() => {
    if (!ready || loaded) return;
    setFailure(null);
    const controller = new AbortController();
    mobileSync.htmlRender(attachmentId, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setHtml(value);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        // The connection dropped; the page loads again when it is back.
        if (
          error instanceof MobileRpcError &&
          (error.code === "offline" || error.code === "starting")
        )
          return;
        setFailure(
          error instanceof MobileRpcError && error.code === "too-large" ? "too-large" : "failed",
        );
      },
    );
    return () => controller.abort();
  }, [attachmentId, attempt, ready, loaded]);
  return { html, failure, retry: () => setAttempt((value) => value + 1) };
}

/** The sandboxed web view for agent pages. Each load is clean and never leaves the page. */
export function PageView({ html, interactive }: { html: string; interactive: boolean }) {
  const palette = useTheme();
  const document = useMemo(
    () =>
      mobileHtmlRenderDocument(html, htmlThemeFromPalette(palette), { scrollable: interactive }),
    [html, interactive, palette],
  );
  return (
    <WebView
      // Each load starts clean: no cookies, storage or cache shared between pages.
      incognito
      cacheEnabled={false}
      source={{ html: document, baseUrl: "about:blank" }}
      // Every URL reaches the handler below, which refuses all but the page itself. A URL outside
      // this whitelist would skip the handler and be opened by iOS in another app.
      originWhitelist={["*"]}
      onShouldStartLoadWithRequest={(request) => allowHtmlRenderNavigation(request.url)}
      // Handling new windows here keeps them from opening anywhere.
      onOpenWindow={() => {}}
      setSupportMultipleWindows={false}
      javaScriptCanOpenWindowsAutomatically={false}
      allowFileAccess={false}
      allowsLinkPreview={false}
      dataDetectorTypes="none"
      allowsInlineMediaPlayback
      scrollEnabled={interactive}
      style={{ flex: 1, backgroundColor: palette.card }}
    />
  );
}
