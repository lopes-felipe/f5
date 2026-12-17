import type { LegendListRef, ViewToken } from "@legendapp/list/react-native";
import { KeyboardAwareLegendList, useKeyboardChatComposerInset } from "@legendapp/list/keyboard";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { ActionSheetIOS, Pressable, ScrollView, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppPreferences } from "../../../../src/core/appPreferences";
import { useMobileModel } from "../../../../src/core/model";
import { showToast } from "../../../../src/design/toast";
import {
  canFollowThreads,
  followThread,
  stopFollowing,
  useFollowedThreads,
} from "../../../../src/native/liveActivities";
import { mobileSync } from "../../../../src/core/sync";
import { Icon } from "../../../../src/design/icons";
import {
  Button,
  Chip,
  EmptyState,
  IconButton,
  Screen,
  Spinner,
  Text,
} from "../../../../src/design/primitives";
import { useTheme } from "../../../../src/design/theme";
import { radius, space } from "../../../../src/design/tokens";
import { Composer, type ComposerHandle } from "../../../../src/features/composer/Composer";
import { ConnectionPill } from "../../../../src/features/connection/ConnectionPill";
import { useDismissThreadNotifications } from "../../../../src/features/notifications/useNotifications";
import { PageCard } from "../../../../src/features/thread/PageCard";
import { ActionDock } from "../../../../src/features/thread/requests";
import { useThreadSelection } from "../../../../src/features/thread/selection";
import {
  editThreadControl,
  runtimeModeLabel,
  type ControlField,
} from "../../../../src/features/thread/threadControls";
import { buildTimeline, type TimelineItem } from "../../../../src/features/thread/timeline";
import { describeRpcError } from "../../../../src/features/shared/hostAction";
import {
  MessageItem,
  PlanCard,
  TurnChip,
  WorkLog,
} from "../../../../src/features/thread/TimelineItems";
import { threadActionEntries } from "../../../../src/features/threads/threadActions";

export { RouteErrorBoundary as ErrorBoundary } from "../../../../src/features/shared/ErrorBoundary";

function HeaderTitle({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <View style={{ alignItems: "center", maxWidth: 240 }} accessibilityRole="header">
      <Text variant="headline" numberOfLines={1}>
        {title}
      </Text>
      {subtitle ? (
        <Text variant="caption" tone="muted" numberOfLines={1}>
          {subtitle}
        </Text>
      ) : null}
    </View>
  );
}

/** Model · mode · access. Editable when the host offers thread controls. */
function ContextBar({
  threadId,
  model,
  interactionMode,
  runtimeMode,
  editable,
}: {
  threadId: string;
  model: string | undefined;
  interactionMode: string;
  runtimeMode: string;
  editable: boolean;
}) {
  const edit = (field: ControlField) =>
    editable ? () => void editThreadControl(threadId, field) : undefined;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{
        gap: space.sm,
        paddingHorizontal: space.lg,
        paddingVertical: space.sm,
      }}
    >
      {model ? (
        <Chip
          label={model}
          icon="cpu"
          onPress={edit("model")}
          accessibilityLabel={`Model: ${model}`}
        />
      ) : null}
      <Chip
        label={interactionMode === "plan" ? "Plan" : "Build"}
        icon={interactionMode === "plan" ? "list.bullet.clipboard" : "hammer"}
        onPress={edit("interactionMode")}
        accessibilityLabel={`Mode: ${interactionMode === "plan" ? "Plan" : "Build"}`}
      />
      <Chip
        label={runtimeModeLabel(runtimeMode)}
        icon="lock.shield"
        onPress={edit("runtimeMode")}
        accessibilityLabel={`Access: ${runtimeModeLabel(runtimeMode)}`}
      />
    </ScrollView>
  );
}

export default function ThreadScreen() {
  const { serverId, threadId } = useLocalSearchParams<{ serverId: string; threadId: string }>();
  const router = useRouter();
  const palette = useTheme();
  const insets = useSafeAreaInsets();
  const server = useMobileModel((state) => state.server);
  const info = useMobileModel((state) => state.info);
  const shell = useMobileModel((state) =>
    state.shell?.threads.find((thread) => thread.id === threadId),
  );
  const projectName = useMobileModel((state) =>
    shell?.projectId
      ? state.shell?.projects.find((project) => project.id === shell.projectId)?.name
      : undefined,
  );
  const detail = useMobileModel((state) => (threadId ? state.details.get(threadId) : undefined));
  const refreshing = useMobileModel((state) => state.refreshing);
  const status = useMobileModel((state) => state.status);
  const syncTimedOut = useMobileModel((state) => state.syncTimedOut);
  const paired = server?.serverId === serverId && !!threadId;
  const following = useFollowedThreads((state) => !!(threadId && state.byThread[threadId]));
  const followTurns = useAppPreferences((state) => state.followTurns);

  useThreadSelection(threadId, paired);
  useDismissThreadNotifications(serverId, threadId);
  const completedAt = shell?.latestTurn?.completedAt;
  useEffect(() => {
    if (threadId && status === "ready" && !refreshing && detail) mobileSync.visit(threadId);
  }, [threadId, status, refreshing, completedAt, detail !== undefined]);

  const running = shell?.sessionStatus === "running" || !!shell?.activeTurnId;
  const items = useMemo(
    () =>
      buildTimeline({
        messages: detail?.messages ?? [],
        activity: detail?.activity ?? [],
        turns: detail?.turns,
        plan: detail?.plan,
        hasOlderMessages: !!detail?.cursor,
        running,
      }),
    [detail?.messages, detail?.activity, detail?.turns, detail?.plan, detail?.cursor, running],
  );

  const list = useRef<LegendListRef>(null);
  const dock = useRef<ComponentRef<typeof View>>(null);
  const composer = useRef<ComposerHandle>(null);
  const { contentInsetEndAdjustment, onComposerLayout } = useKeyboardChatComposerInset(list, dock);
  const [visiblePages, setVisiblePages] = useState<ReadonlySet<string>>(new Set());
  const [atEnd, setAtEnd] = useState(true);
  const [history, setHistory] = useState<"idle" | "loading" | "failed">("idle");

  const loadOlder = useCallback(() => {
    if (!threadId || !detail?.cursor || history === "loading" || status !== "ready") return;
    setHistory("loading");
    mobileSync.history(threadId).then(
      () => setHistory("idle"),
      () => setHistory("failed"),
    );
  }, [detail?.cursor, history, status, threadId]);

  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<TimelineItem>[] }) => {
      const pages = new Set(
        viewableItems.flatMap(({ item }) => (item?.kind === "page" ? [item.key] : [])),
      );
      setVisiblePages((previous) =>
        previous.size === pages.size && [...pages].every((key) => previous.has(key))
          ? previous
          : pages,
      );
    },
    [],
  );

  const disabled = status !== "ready";
  const ready = Boolean(shell && detail && !disabled);
  const activeTurn = shell?.activeTurnId ?? null;
  const runningTurn =
    shell?.steerTurnId !== undefined && detail?.replyRevision
      ? (activeTurn ?? (shell.sessionStatus === "running" ? "starting" : null))
      : null;
  const reviewable = !!detail?.reviewCheckpoint;
  const canReviewTurn = !!detail?.reviewCheckpoint?.canReviewTurn;
  const latestTurnId = detail?.turns?.at(-1)?.turnId;
  /**
   * Opens a turn's own checkpoint when the host names it, else the latest checkpoint; an older turn
   * on a host without per-turn checkpoints opens the whole conversation.
   */
  const openReview = useCallback(
    (turn?: { turnId: string; review?: { turnCount: number; canReviewTurn: boolean } }) =>
      router.push({
        pathname: "/thread/[serverId]/[threadId]/review",
        params: turn?.review
          ? {
              serverId,
              threadId,
              turnCount: String(turn.review.turnCount),
              canReviewTurn: turn.review.canReviewTurn ? "1" : "0",
              scope: turn.review.canReviewTurn ? "turn" : "conversation",
            }
          : {
              serverId,
              threadId,
              scope:
                canReviewTurn && (!turn || turn.turnId === latestTurnId) ? "turn" : "conversation",
            },
      }),
    [canReviewTurn, latestTurnId, router, serverId, threadId],
  );

  const renderItem = useCallback(
    ({ item }: { item: TimelineItem }) => {
      let content;
      switch (item.kind) {
        case "message":
          content = <MessageItem message={item.message} />;
          break;
        case "work":
          content = <WorkLog threadId={threadId} entries={item.entries} live={item.live} />;
          break;
        case "page":
          content = (
            <PageCard
              page={item.page}
              visible={visiblePages.has(item.key)}
              onOpen={() =>
                router.push({
                  pathname: "/thread/[serverId]/[threadId]/page/[attachmentId]",
                  params: { serverId, threadId, attachmentId: item.page.attachmentId },
                })
              }
            />
          );
          break;
        case "turn":
          content = (
            <TurnChip
              turn={item.turn}
              onReview={reviewable || item.turn.review ? () => openReview(item.turn) : undefined}
            />
          );
          break;
        case "plan":
          content = (
            <PlanCard
              plan={item.plan}
              canImplement={ready && !!detail?.implementationRevision}
              onImplement={() => composer.current?.implementPlan()}
              onRefine={() => composer.current?.focus()}
            />
          );
          break;
      }
      return (
        <View style={{ paddingHorizontal: space.lg, paddingVertical: space.sm }}>{content}</View>
      );
    },
    [
      detail?.implementationRevision,
      openReview,
      ready,
      reviewable,
      router,
      serverId,
      threadId,
      visiblePages,
    ],
  );

  const showMenu = useCallback(() => {
    if (!shell) return;
    const entries: { label: string; run: () => void; destructive?: boolean }[] = [
      // The composer's Stop gives way to a pending send; the menu always offers it.
      ...(shell.activeTurnId
        ? [
            {
              label: "Stop the turn",
              run: () =>
                void mobileSync
                  .rpc("interrupt", { threadId: shell.id, turnId: shell.activeTurnId! }, true)
                  .catch((error: unknown) =>
                    showToast(describeRpcError(error), { tone: "warning" }),
                  ),
            },
          ]
        : []),
      {
        label: "Turn queue",
        run: () =>
          router.push({
            pathname: "/thread/[serverId]/[threadId]/queue",
            params: { serverId, threadId },
          }),
      },
      ...(reviewable ? [{ label: "Review changes", run: () => openReview() }] : []),
      ...(canFollowThreads()
        ? [
            following
              ? { label: "Stop following", run: () => void stopFollowing(shell.id) }
              : {
                  label: "Follow on Lock Screen",
                  run: () =>
                    void followThread(shell.id).then((started) => {
                      if (!started)
                        showToast("Live Activities are off for F5 in iOS Settings.", {
                          tone: "warning",
                        });
                    }),
                },
          ]
        : []),
      ...threadActionEntries(shell, {
        canUnarchive: info?.archive === true,
        onDone: (method) => {
          if (method === "archive") router.back();
        },
      }),
    ];
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: shell.title,
        options: [...entries.map(({ label }) => label), "Cancel"],
        cancelButtonIndex: entries.length,
        destructiveButtonIndex: entries.findIndex((entry) => entry.destructive),
      },
      (index) => entries[index]?.run(),
    );
  }, [following, info?.archive, openReview, reviewable, router, serverId, shell, threadId]);

  const subtitle = [projectName, shell?.branch].filter(Boolean).join(" · ");
  const header = (
    <Stack.Screen
      options={{
        title: shell?.title ?? "Conversation",
        headerTitle: () => (
          <HeaderTitle title={shell?.title ?? "Conversation"} subtitle={subtitle} />
        ),
        headerRight: () =>
          shell ? (
            <IconButton
              icon="ellipsis"
              label="Conversation actions"
              variant="ghost"
              onPress={showMenu}
            />
          ) : null,
      }}
    />
  );

  if (!paired)
    return (
      <Screen>
        {header}
        <EmptyState
          icon="iphone.slash"
          title="Not paired with this host"
          message="Pair with this host to open the conversation."
          action={<Button label="Go to Inbox" onPress={() => router.replace("/inbox")} />}
        />
      </Screen>
    );
  if (!detail && !syncTimedOut && (status === "syncing" || status === "connecting"))
    return (
      <Screen>
        {header}
        <Spinner label="Loading conversation" size="large" />
      </Screen>
    );
  if (!detail && !shell && status === "ready")
    return (
      <Screen>
        {header}
        <EmptyState
          icon="bubble.left.and.exclamationmark.bubble.right"
          title="Conversation unavailable"
          message="It may have been deleted on the host."
          action={<Button label="Go to Inbox" onPress={() => router.replace("/inbox")} />}
        />
      </Screen>
    );

  return (
    <Screen>
      {header}
      {shell ? (
        <ContextBar
          threadId={threadId}
          model={detail?.replyModel}
          interactionMode={shell.interactionMode}
          runtimeMode={shell.runtimeMode}
          editable={!!info?.threadControls && ready}
        />
      ) : null}
      {disabled || syncTimedOut ? (
        <View style={{ paddingHorizontal: space.lg, paddingBottom: space.sm }}>
          <ConnectionPill expanded />
        </View>
      ) : null}
      <KeyboardAwareLegendList
        ref={list}
        data={items}
        keyExtractor={(item) => item.key}
        getItemType={(item) => item.kind}
        renderItem={renderItem}
        estimatedItemSize={120}
        recycleItems={false}
        alignItemsAtEnd
        maintainScrollAtEnd
        maintainVisibleContentPosition
        initialScrollAtEnd
        contentInsetEndAdjustment={contentInsetEndAdjustment}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        onStartReached={loadOlder}
        onStartReachedThreshold={0.5}
        onViewableItemsChanged={onViewableItemsChanged}
        scrollEventThrottle={64}
        onScroll={({ nativeEvent }) => {
          const remaining =
            nativeEvent.contentSize.height -
            nativeEvent.contentOffset.y -
            nativeEvent.layoutMeasurement.height;
          const next = remaining < 120;
          setAtEnd((previous) => (previous === next ? previous : next));
        }}
        ListHeaderComponent={
          detail?.cursor ? (
            <View style={{ alignItems: "center", padding: space.md }}>
              {history === "failed" ? (
                <Button
                  label="Couldn't load earlier messages · Retry"
                  variant="ghost"
                  size="sm"
                  onPress={loadOlder}
                />
              ) : (
                <Spinner label="Loading earlier messages" />
              )}
            </View>
          ) : (
            <View style={{ height: space.md }} />
          )
        }
        ListEmptyComponent={
          detail ? (
            <EmptyState
              icon="bubble.left"
              title="No messages yet"
              message="Send a message to start."
            />
          ) : null
        }
      />
      <KeyboardStickyView
        offset={{ closed: 0, opened: insets.bottom }}
        style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}
      >
        <View ref={dock} onLayout={onComposerLayout} style={{ paddingBottom: insets.bottom }}>
          {!atEnd && items.length ? (
            <Animated.View
              entering={FadeIn.duration(120).reduceMotion(ReduceMotion.System)}
              exiting={FadeOut.duration(120).reduceMotion(ReduceMotion.System)}
              style={{ alignItems: "center", paddingBottom: space.sm }}
              pointerEvents="box-none"
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Jump to latest"
                onPress={() => void list.current?.scrollToEnd({ animated: true })}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.xs,
                  minHeight: 36,
                  paddingHorizontal: space.md,
                  borderRadius: radius.pill,
                  borderWidth: 1,
                  borderColor: palette.border,
                  backgroundColor: pressed ? palette.controlActive : palette.glass,
                })}
              >
                <Icon name="arrow.down" size={13} color={palette.foreground} />
                <Text variant="footnote">Jump to latest</Text>
              </Pressable>
            </Animated.View>
          ) : null}
          {detail ? (
            <ActionDock
              approvals={detail.approvals}
              inputs={detail.pendingInputs}
              threadId={threadId}
              disabled={disabled}
              onOpenRequest={(requestId) =>
                router.push({
                  pathname: "/thread/[serverId]/[threadId]/request/[requestId]",
                  params: { serverId, threadId, requestId },
                })
              }
            />
          ) : null}
          {server && !shell?.archivedAt ? (
            <Composer
              key={server.deviceId + ":" + threadId}
              ref={composer}
              deviceId={server.deviceId}
              threadId={threadId}
              replyRevision={detail?.replyRevision}
              imageLimits={detail?.replyImageLimits}
              implementationRevision={detail?.implementationRevision}
              runningTurn={runningTurn}
              steerTurnId={shell?.steerTurnId === activeTurn ? activeTurn : null}
              activeTurnId={activeTurn}
              ready={ready}
              onSent={() => {
                void list.current?.scrollToEnd({ animated: true });
                // Settings → "Follow turns I start": a Live Activity for each send from here.
                if (followTurns && canFollowThreads()) void followThread(threadId);
              }}
            />
          ) : shell?.archivedAt ? (
            <View style={{ padding: space.lg, alignItems: "center" }}>
              <Text variant="footnote" tone="muted">
                Archived. Unarchive it to reply.
              </Text>
            </View>
          ) : null}
        </View>
      </KeyboardStickyView>
    </Screen>
  );
}
