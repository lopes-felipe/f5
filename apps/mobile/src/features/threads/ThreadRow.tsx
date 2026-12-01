import { memo, useRef } from "react";
import { Pressable, View } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { Icon, type SFSymbol } from "../../design/icons";
import { Text } from "../../design/primitives";
import { useTheme } from "../../design/theme";
import { radius, space, TOUCH_TARGET } from "../../design/tokens";
import { shortAge } from "../connection/connection";
import { StatusGlyph } from "./StatusGlyph";
import {
  confirmArchive,
  runThreadAction,
  showSnoozeSheet,
  showThreadActions,
} from "./threadActions";
import { threadStateDisplay, type Thread, type ThreadState } from "./status";

function SwipeAction({
  icon,
  label,
  color,
  onPress,
}: {
  icon: SFSymbol;
  label: string;
  color: string;
  onPress: () => void;
}) {
  const palette = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        width: 76,
        alignItems: "center",
        justifyContent: "center",
        gap: space.xs,
        backgroundColor: color,
      }}
    >
      <Icon name={icon} size={18} color={palette.primaryForeground} />
      <Text variant="caption" style={{ color: palette.primaryForeground }}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * A conversation in a list: status glyph and title, then project · branch · age. Swipe left to
 * settle, snooze or archive; long-press or the VoiceOver actions rotor for the same choices.
 */
export const ThreadRow = memo(function ThreadRow({
  thread,
  state,
  projectName,
  now,
  onOpen,
  actionsEnabled,
}: {
  thread: Thread;
  state: ThreadState;
  projectName: string | undefined;
  now: number;
  onOpen: (thread: Thread) => void;
  actionsEnabled: boolean;
}) {
  const palette = useTheme();
  const swipe = useRef<SwipeableMethods>(null);
  const display = threadStateDisplay[state];
  const meta = [projectName, thread.branch, shortAge(thread.latestActivityAt, now)]
    .filter(Boolean)
    .join(" · ");
  const close = () => swipe.current?.close();
  const row = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${thread.title}. ${display.label === "Idle" ? "" : display.label + ". "}${meta}`}
      accessibilityActions={
        actionsEnabled
          ? [
              { name: "settle", label: "Settle" },
              { name: "snooze", label: "Snooze" },
              { name: "archive", label: "Archive" },
            ]
          : []
      }
      onAccessibilityAction={({ nativeEvent }) => {
        if (!actionsEnabled) return;
        if (nativeEvent.actionName === "settle") void runThreadAction("settle", thread.id);
        if (nativeEvent.actionName === "snooze") showSnoozeSheet(thread);
        if (nativeEvent.actionName === "archive") confirmArchive(thread);
      }}
      onPress={() => onOpen(thread)}
      onLongPress={actionsEnabled ? () => showThreadActions(thread) : undefined}
      style={({ pressed }) => ({
        minHeight: TOUCH_TARGET + 16,
        flexDirection: "row",
        alignItems: "flex-start",
        gap: space.md,
        paddingHorizontal: space.lg,
        paddingVertical: space.md,
        backgroundColor: pressed ? palette.controlHover : palette.card,
      })}
    >
      <View style={{ paddingTop: 2 }}>
        <StatusGlyph state={state} />
      </View>
      <View style={{ flex: 1, gap: 3 }}>
        <Text variant="headline" numberOfLines={2} style={{ fontWeight: "500" }}>
          {thread.title}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          {display.status && state !== "working" && state !== "unread" ? (
            <Text variant="footnote" tone={display.status}>
              {display.label}
            </Text>
          ) : null}
          <Text variant="footnote" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
            {meta}
          </Text>
        </View>
      </View>
      {state === "unread" && (
        <View
          accessibilityElementsHidden
          style={{
            marginTop: 7,
            width: 9,
            height: 9,
            borderRadius: radius.pill,
            backgroundColor: palette.primary,
          }}
        />
      )}
    </Pressable>
  );
  if (!actionsEnabled) return row;
  return (
    <ReanimatedSwipeable
      ref={swipe}
      friction={1.6}
      rightThreshold={40}
      overshootRight={false}
      renderRightActions={() => (
        <View style={{ flexDirection: "row" }}>
          <SwipeAction
            icon="checkmark"
            label="Settle"
            color={palette.status.success.fill}
            onPress={() => {
              close();
              void runThreadAction("settle", thread.id);
            }}
          />
          <SwipeAction
            icon="moon.zzz"
            label="Snooze"
            color={palette.status.attention.fill}
            onPress={() => {
              close();
              showSnoozeSheet(thread);
            }}
          />
          <SwipeAction
            icon="archivebox"
            label="Archive"
            color={palette.status.destructive.fill}
            onPress={() => {
              close();
              confirmArchive(thread);
            }}
          />
        </View>
      )}
    >
      {row}
    </ReanimatedSwipeable>
  );
});
