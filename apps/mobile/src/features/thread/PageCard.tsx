import { useMemo } from "react";
import { Pressable, View } from "react-native";
import type { MobileHtmlRender } from "../../core/htmlRender";
import { usesDesktopBridge } from "../../core/htmlRender";
import { Icon } from "../../design/icons";
import { Button, Card, Spinner, Text } from "../../design/primitives";
import { useTheme } from "../../design/theme";
import { radius, space } from "../../design/tokens";
import { PageView, useHtmlRender } from "./PageView";

const INLINE_MAX_HEIGHT = 420;

/**
 * A page an agent showed: a still preview that opens full screen. The web view mounts only while
 * the card is on screen, so long threads keep a bounded number of them.
 */
export function PageCard({
  page,
  visible,
  onOpen,
}: {
  page: MobileHtmlRender;
  visible: boolean;
  onOpen: () => void;
}) {
  const palette = useTheme();
  const { html, failure, retry } = useHtmlRender(page.attachmentId);
  const desktopOnly = useMemo(() => html !== null && usesDesktopBridge(html), [html]);
  const height = Math.min(INLINE_MAX_HEIGHT, Math.max(120, page.height));
  return (
    <Card style={{ padding: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Icon name="chart.bar.doc.horizontal" size={15} color={palette.mutedForeground} />
        <Text variant="headline" numberOfLines={1} style={{ flex: 1 }}>
          {page.title}
        </Text>
        {html !== null && !failure ? (
          <Icon
            name="arrow.up.left.and.arrow.down.right"
            size={13}
            color={palette.faintForeground}
          />
        ) : null}
      </View>
      {failure === "too-large" ? (
        <Text variant="callout" tone="muted">
          This page is too large for iPhone. Open it on the desktop.
        </Text>
      ) : failure ? (
        <View style={{ gap: space.sm }}>
          <Text variant="callout" tone="destructive">
            Could not load this page.
          </Text>
          <Button label="Retry" size="sm" onPress={retry} style={{ alignSelf: "flex-start" }} />
        </View>
      ) : html === null ? (
        <View
          accessibilityLabel="Loading page"
          style={{ height, alignItems: "center", justifyContent: "center" }}
        >
          <Spinner />
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"Open " + page.title + " full screen"}
          onPress={onOpen}
        >
          {/* Taps open full screen, so the thread keeps scrolling over the preview. */}
          <View
            pointerEvents="none"
            style={{
              height,
              borderRadius: radius.control,
              overflow: "hidden",
              backgroundColor: palette.secondary,
            }}
          >
            {visible ? <PageView html={html} interactive={false} /> : null}
          </View>
          {desktopOnly ? (
            <Text variant="footnote" tone="muted" style={{ marginTop: space.sm }}>
              Buttons that message the agent work only on the desktop.
            </Text>
          ) : null}
        </Pressable>
      )}
    </Card>
  );
}
