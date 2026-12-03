import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { useMobileModel } from "../../core/model";
import { mobileSync } from "../../core/sync";
import { Icon } from "../../design/icons";
import { Spinner, Text } from "../../design/primitives";
import { useTheme } from "../../design/theme";
import { radius, space } from "../../design/tokens";
import { useNow } from "../shared/useNow";
import { connectionNotice } from "./connection";

/**
 * The connection state in one pill. Ready shows nothing; connecting and syncing appear only when
 * they last, and failures offer a retry.
 */
export function ConnectionPill({ expanded = false }: { expanded?: boolean }) {
  const palette = useTheme();
  const status = useMobileModel((state) => state.status);
  const syncTimedOut = useMobileModel((state) => state.syncTimedOut);
  const cachedAt = useMobileModel((state) => state.cachedAt);
  const now = useNow(60_000);
  const notice = connectionNotice(status, syncTimedOut, cachedAt, now);
  const [visible, setVisible] = useState(notice !== null && !notice.transient);
  const transient = notice?.transient ?? false;
  useEffect(() => {
    if (!notice) {
      setVisible(false);
      return;
    }
    if (!transient) {
      setVisible(true);
      return;
    }
    const timer = setTimeout(() => setVisible(true), 700);
    return () => clearTimeout(timer);
  }, [notice === null, transient]);
  if (!notice || !visible) return null;
  const color = palette.status[notice.tone].text;
  return (
    <Pressable
      accessibilityRole={notice.retry ? "button" : "text"}
      accessibilityLabel={notice.label + ". " + notice.detail}
      accessibilityHint={notice.retry ? "Retries the connection" : undefined}
      accessibilityLiveRegion="polite"
      disabled={!notice.retry}
      onPress={mobileSync.retry}
      style={({ pressed }) => ({
        alignSelf: expanded ? "stretch" : "flex-start",
        flexDirection: "row",
        alignItems: expanded ? "flex-start" : "center",
        gap: space.sm,
        paddingHorizontal: space.md,
        paddingVertical: expanded ? space.md : space.xs + 2,
        borderRadius: expanded ? radius.row : radius.pill,
        backgroundColor: pressed ? palette.controlActive : palette.status[notice.tone].tint,
      })}
    >
      {notice.transient ? (
        <Spinner />
      ) : (
        <Icon
          name={notice.tone === "destructive" ? "exclamationmark.octagon" : "wifi.exclamationmark"}
          size={14}
          color={color}
        />
      )}
      <View style={{ flexShrink: 1, gap: 2 }}>
        <Text variant="subhead" style={{ color }}>
          {notice.label}
          {notice.retry && !expanded ? " · Retry" : ""}
        </Text>
        {expanded && (
          <Text variant="footnote" tone="muted">
            {notice.detail}
            {notice.retry ? " Tap to retry." : ""}
          </Text>
        )}
      </View>
    </Pressable>
  );
}
