import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Modal, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import {
  allowHtmlRenderNavigation,
  mobileHtmlRenderDocument,
  type MobileHtmlRender,
} from "./core/htmlRender";
import { mobileSync } from "./core/sync";
import { MobileRpcError } from "./core/wsClient";
import { Action, Card, colors, styles } from "./ui";

const INLINE_MAX_HEIGHT = 480;

function PageView({ document, interactive }: { document: string; interactive: boolean }) {
  return (
    <WebView
      // Each load starts clean: no cookies, storage or cache shared between pages.
      incognito
      cacheEnabled={false}
      source={{ html: document, baseUrl: "about:blank" }}
      originWhitelist={["about:*"]}
      onShouldStartLoadWithRequest={(request) => allowHtmlRenderNavigation(request.url)}
      setSupportMultipleWindows={false}
      javaScriptCanOpenWindowsAutomatically={false}
      allowFileAccess={false}
      allowsLinkPreview={false}
      dataDetectorTypes="none"
      allowsInlineMediaPlayback
      scrollEnabled={interactive}
      style={{ flex: 1, backgroundColor: colors.surface }}
    />
  );
}

/**
 * A page an agent showed. Inline it is a still preview that opens full screen on tap, where the
 * page scrolls and its scripts respond to touch. Pages never reach the network.
 */
export function HtmlRenderCard({ page }: { page: MobileHtmlRender }) {
  const insets = useSafeAreaInsets();
  const [html, setHtml] = useState<string | null>(null);
  const [failure, setFailure] = useState<"too-large" | "failed" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setHtml(null);
    setFailure(null);
    mobileSync.htmlRender(page.attachmentId, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setHtml(value);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setFailure(
          error instanceof MobileRpcError && error.code === "too-large" ? "too-large" : "failed",
        );
      },
    );
    return () => controller.abort();
  }, [page.attachmentId, attempt]);
  const document = useMemo(() => (html === null ? null : mobileHtmlRenderDocument(html)), [html]);
  const height = Math.min(INLINE_MAX_HEIGHT, Math.max(120, page.height));
  return (
    <Card title={page.title}>
      {failure === "too-large" ? (
        <Text style={styles.muted}>This page is too large for iPhone. Open it on the desktop.</Text>
      ) : failure ? (
        <View style={{ gap: 8 }}>
          <Text style={styles.alert}>Could not load this page.</Text>
          <Action label="Retry" quiet onPress={() => setAttempt((value) => value + 1)} />
        </View>
      ) : document === null ? (
        <View
          accessibilityLabel="Loading page"
          style={{ height, alignItems: "center", justifyContent: "center" }}
        >
          <ActivityIndicator color={colors.accent} />
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"Open " + page.title + " full screen"}
          onPress={() => setOpen(true)}
        >
          {/* Taps open full screen, so the thread keeps scrolling over the preview. */}
          <View pointerEvents="none" style={{ height, borderRadius: 10, overflow: "hidden" }}>
            <PageView document={document} interactive={false} />
          </View>
          <Text style={[styles.muted, { marginTop: 6 }]}>Tap to open full screen</Text>
        </Pressable>
      )}
      {document !== null && (
        <Modal
          visible={open}
          animationType="slide"
          presentationStyle="fullScreen"
          onRequestClose={() => setOpen(false)}
        >
          <View style={[styles.screen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
            <View style={[styles.between, { paddingHorizontal: 16, paddingVertical: 8 }]}>
              <Text
                accessibilityRole="header"
                numberOfLines={1}
                style={[styles.heading, { flex: 1 }]}
              >
                {page.title}
              </Text>
              <Action label="Done" quiet onPress={() => setOpen(false)} />
            </View>
            <PageView document={document} interactive />
          </View>
        </Modal>
      )}
    </Card>
  );
}
