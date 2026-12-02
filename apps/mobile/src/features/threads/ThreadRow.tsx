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
import { type Method, showThreadActions, threadActionEntries } from "./threadActions";
import { threadStateDisplay, type Thread, type ThreadState } from "./status";

const swipeLook: Record<
  Method,
  { icon: SFSymbol; label: string; tone: "success" | "attention" | "destructive" | "info" }
> = {
  settle: { icon: "checkmark", label: "Settle", tone: "success" },
  unsettle: { icon: "arrow.uturn.backward", label: "Active", tone: "info" },
  snooze: { icon: "moon.zzz", label: "Snooze", tone: "attention" },
  unsnooze: { icon: "sun.max", label: "Unsnooze", tone: "attention" },
  archive: { icon: "archivebox", label: "Archive", tone: "destructive" },
  unarchive: { icon: "tray.and.arrow.up", label: "Unarchive", tone: "info" },
};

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
 * A conversation in a list: status glyph and title, then project · branch · age. Swipe left for
 * the actions its state allows; long-press or the VoiceOver actions rotor for the same choices.
 */
export const ThreadRow = memo(function ThreadRow({
  thread,
  state,
  projectName,
  now,
  onOpen,
  actionsEnabled,
  canUnarchive = false,
  onActionDone,
}: {
  thread: Thread;
  state: ThreadState;
  projectName: string | undefined;
  now: number;
  onOpen: (thread: Thread) => void;
  actionsEnabled: boolean;
  /** The host supports `unarchive`. */
  canUnarchive?: boolean;
  /** A change the host confirmed, for lists the shell doesn't update (the archive). */
  onActionDone?: (thread: Thread, method: Method) => void;
}) {
  const palette = useTheme();
  const swipe = useRef<SwipeableMethods>(null);
  const display = threadStateDisplay[state];
  const meta = [projectName, thread.branch, shortAge(thread.latestActivityAt, now)]
    .filter(Boolean)
    .join(" · ");
  const close = () => swipe.current?.close();
  const entries = actionsEnabled
    ? threadActionEntries(thread, {
        canUnarchive,
        onDone: (method) => onActionDone?.(thread, method),
      })
    : [];
  const row = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${thread.title}. ${display.label === "Idle" ? "" : display.label + ". "}${meta}`}
      accessibilityActions={entries.map(({ key, label }) => ({ name: key, label }))}
      onAccessibilityAction={({ nativeEvent }) =>
        entries.find((entry) => entry.key === nativeEvent.actionName)?.run()
      }
      onPress={() => onOpen(thread)}
      onLongPress={entries.length ? () => showThreadActions(thread, entries) : undefined}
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
  if (!entries.length) return row;
  return (
    <ReanimatedSwipeable
      ref={swipe}
      friction={1.6}
      rightThreshold={40}
      overshootRight={false}
      renderRightActions={() => (
        <View style={{ flexDirection: "row" }}>
          {entries.map((entry) => (
            <SwipeAction
              key={entry.key}
              icon={swipeLook[entry.key].icon}
              label={swipeLook[entry.key].label}
              color={palette.status[swipeLook[entry.key].tone].fill}
              onPress={() => {
                close();
                entry.run();
              }}
            />
          ))}
        </View>
      )}
    >
      {row}
    </ReanimatedSwipeable>
  );
});
