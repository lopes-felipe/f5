import { mobileResults, type mobileMethods } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { Stack, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionSheetIOS, Alert, FlatList, Pressable, RefreshControl, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useMobileModel } from "../../../../src/core/model";
import { mobileSync } from "../../../../src/core/sync";
import { haptic } from "../../../../src/design/haptics";
import { Icon } from "../../../../src/design/icons";
import { InsetItem } from "../../../../src/design/InsetGroup";
import {
  Button,
  Card,
  EmptyState,
  Field,
  Screen,
  Spinner,
  Text,
} from "../../../../src/design/primitives";
import { useTheme } from "../../../../src/design/theme";
import { space } from "../../../../src/design/tokens";
import {
  canReorder,
  queueStatusLabel,
  reorderedIds,
  type QueueItem,
  type QueueSnapshot,
} from "../../../../src/features/queue/queue";
import { describeRpcError, rpcErrorCode } from "../../../../src/features/shared/hostAction";

import { onActiveHost } from "../../../../src/features/thread/HostGuard";
export { RouteErrorBoundary as ErrorBoundary } from "../../../../src/features/shared/ErrorBoundary";

type Change = typeof mobileMethods.updateQueue.Type.change;
type Draft = { itemId: string; updatedAt: string; text: string };
const decodeQueue = Schema.decodeUnknownSync(mobileResults.getQueue);
const QUEUE_ERRORS = {
  "invalid-request": "This text isn't supported in a queued turn.",
  "host-only": "Manage this turn or hold on the host.",
  forbidden: "The host denied access to the queue.",
  "stale-action": "The queue changed. It has been refreshed.",
};

/** The turns waiting to run after the current one. Edits always apply to the revision on screen. */
function QueueSheet() {
  const palette = useTheme();
  const { threadId } = useLocalSearchParams<{ threadId: string }>();
  const ready = useMobileModel((state) => state.status === "ready");
  const archived = useMobileModel(
    (state) => !!state.shell?.threads.find((thread) => thread.id === threadId)?.archivedAt,
  );
  const [queue, setQueue] = useState<QueueSnapshot | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const busy = useRef(false);
  const latest = useRef<QueueSnapshot | null>(null);
  latest.current = queue;
  const disabled = !ready || archived;

  const run = useCallback(
    async (change?: Change) => {
      const current = latest.current;
      if (busy.current || (change && (!current || disabled))) return;
      busy.current = true;
      setLoading(true);
      setNotice("");
      let refresh = false;
      try {
        const result =
          change && current
            ? await mobileSync.rpc(
                "updateQueue",
                { threadId, revision: current.revision, change },
                true,
              )
            : await mobileSync.rpc("getQueue", { threadId });
        setQueue(decodeQueue(result));
        if (change) {
          setDraft(null);
          haptic.success();
        }
      } catch (error) {
        const code = rpcErrorCode(error);
        if (change) haptic.error();
        setNotice(
          describeRpcError(
            error,
            QUEUE_ERRORS,
            "Couldn't confirm the queue. Refresh before making another change.",
          ),
        );
        if (code === "stale-action") refresh = true;
        else if (code !== "invalid-request" && code !== "host-only") setQueue(null);
      } finally {
        busy.current = false;
        setLoading(false);
      }
      if (refresh) {
        await run();
        setNotice((current) => current || QUEUE_ERRORS["stale-action"]);
      }
    },
    [disabled, threadId],
  );

  useEffect(() => {
    if (ready) void run();
  }, [ready, run]);

  function showItemMenu(item: QueueItem, index: number) {
    if (!queue) return;
    const identity = { itemId: item.itemId, updatedAt: item.updatedAt };
    const locked = disabled || item.status === "dispatching" || item.locked;
    const movable = !locked && canReorder(queue);
    const move = (target: number) => {
      const itemIds = reorderedIds(queue.items, index, target);
      if (itemIds) void run({ action: "reorder", itemIds });
    };
    const entries: { label: string; run: () => void; destructive?: boolean }[] = [
      ...(!locked && item.editable
        ? [{ label: "Edit", run: () => setDraft({ ...identity, text: item.text }) }]
        : []),
      ...(movable && index > 0
        ? [
            { label: "Move to top", run: () => move(0) },
            { label: "Move up", run: () => move(index - 1) },
          ]
        : []),
      ...(movable && index < queue.items.length - 1
        ? [{ label: "Move down", run: () => move(index + 1) }]
        : []),
      ...(movable && queue.canPromote && item.status === "queued"
        ? [{ label: "Send now", run: () => void run({ action: "promote", ...identity }) }]
        : []),
      ...(!locked
        ? [
            {
              label: "Cancel turn",
              destructive: true,
              run: () =>
                Alert.alert("Cancel queued turn?", "The message will be removed from the queue.", [
                  { text: "Keep", style: "cancel" },
                  {
                    text: "Cancel turn",
                    style: "destructive",
                    onPress: () => void run({ action: "cancel", ...identity }),
                  },
                ]),
            },
          ]
        : []),
    ];
    if (!entries.length) {
      setNotice(item.locked ? "The host is holding this turn." : "This turn is being sent.");
      return;
    }
    haptic.light();
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: item.text.slice(0, 120) || "Queued attachment",
        options: [...entries.map(({ label }) => label), "Close"],
        cancelButtonIndex: entries.length,
        destructiveButtonIndex: entries.findIndex((entry) => entry.destructive),
      },
      (choice) => entries[choice]?.run(),
    );
  }

  const header = (
    <Stack.Screen
      options={{
        title: "Turn queue",
        headerRight: () =>
          queue ? (
            <Button
              label={queue.paused ? "Resume" : "Pause"}
              icon={queue.paused ? "play.fill" : "pause.fill"}
              variant="ghost"
              size="sm"
              disabled={loading || disabled || (queue.paused && !queue.canResume)}
              onPress={() => void run({ action: "pause", paused: !queue.paused })}
            />
          ) : null,
      }}
    />
  );

  if (draft)
    return (
      <Screen grouped>
        {header}
        <KeyboardAwareScrollView
          bottomOffset={space.xl}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ padding: space.lg, gap: space.md }}
        >
          <Text variant="subhead" tone="muted">
            Edit queued turn
          </Text>
          <Field
            autoFocus
            value={draft.text}
            onChangeText={(text) => setDraft({ ...draft, text })}
            accessibilityLabel="Queued message"
            maxLength={8000}
            multiline
            style={{ minHeight: 120, maxHeight: 280 }}
            editable={!loading}
          />
          {notice ? (
            <Text variant="footnote" tone="warning" accessibilityLiveRegion="polite">
              {notice}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button
              label="Save"
              variant="primary"
              loading={loading}
              disabled={
                disabled ||
                !draft.text.trim() ||
                !queue?.items.some(
                  (item) => item.itemId === draft.itemId && item.updatedAt === draft.updatedAt,
                )
              }
              onPress={() => void run({ action: "edit", ...draft })}
            />
            <Button
              label="Discard"
              variant="ghost"
              disabled={loading}
              onPress={() => setDraft(null)}
            />
          </View>
        </KeyboardAwareScrollView>
      </Screen>
    );

  return (
    <Screen grouped>
      {header}
      <FlatList
        data={queue?.items ?? []}
        keyExtractor={(item) => item.itemId}
        contentContainerStyle={{ paddingVertical: space.lg }}
        refreshControl={
          <RefreshControl
            refreshing={loading && !!queue}
            onRefresh={() => void run()}
            tintColor={palette.mutedForeground}
          />
        }
        ListHeaderComponent={
          <View style={{ paddingHorizontal: space.lg, paddingBottom: space.md, gap: space.sm }}>
            {queue?.paused ? (
              <Card tone="warning">
                <Text variant="footnote">
                  {queue.canResume
                    ? "The queue is paused. Resume it to send the next turn."
                    : "The host is holding this queue. See the host for recovery options."}
                </Text>
              </Card>
            ) : null}
            {notice ? (
              <Text variant="footnote" tone="warning" accessibilityLiveRegion="polite">
                {notice}
              </Text>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          !queue && loading ? (
            <Spinner label="Loading queue" size="large" />
          ) : queue ? (
            <EmptyState
              icon="tray"
              title="Nothing queued"
              message="Replies sent while a turn runs wait here."
            />
          ) : (
            <EmptyState
              icon="exclamationmark.triangle"
              title="Queue unavailable"
              action={<Button label="Try again" disabled={!ready} onPress={() => void run()} />}
            />
          )
        }
        renderItem={({ item, index }) => (
          <InsetItem index={index} count={queue?.items.length ?? 0}>
            <Pressable
              accessibilityRole="button"
              accessibilityHint="Shows actions for this queued turn"
              onPress={() => showItemMenu(item, index)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: space.md,
                paddingHorizontal: space.lg,
                paddingVertical: space.md,
                minHeight: 56,
                backgroundColor: pressed ? palette.controlHover : undefined,
              })}
            >
              <Text variant="footnote" tone="faint" style={{ width: 16, textAlign: "center" }}>
                {index + 1}
              </Text>
              <View style={{ flex: 1, gap: 2 }}>
                <Text variant="callout" numberOfLines={3}>
                  {item.text || "Queued attachment"}
                </Text>
                <Text variant="caption" tone={item.status === "dispatching" ? "info" : "muted"}>
                  {queueStatusLabel(item)}
                  {item.locked ? " · Held by host" : ""}
                </Text>
              </View>
              <Icon name="ellipsis" size={14} color={palette.faintForeground} />
            </Pressable>
          </InsetItem>
        )}
      />
    </Screen>
  );
}

export default onActiveHost(QueueSheet);
