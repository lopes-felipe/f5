import { Stack, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { Pressable, RefreshControl, ScrollView, SectionList, View } from "react-native";
import { useShallow } from "zustand/react/shallow";
import { useMobileModel } from "../../../src/core/model";
import { mobileSync } from "../../../src/core/sync";
import { Icon } from "../../../src/design/icons";
import { InsetItem } from "../../../src/design/InsetGroup";
import {
  Button,
  Chip,
  EmptyState,
  IconButton,
  Screen,
  Spinner,
  Text,
} from "../../../src/design/primitives";
import { useTheme } from "../../../src/design/theme";
import { space } from "../../../src/design/tokens";
import { ConnectionPill } from "../../../src/features/connection/ConnectionPill";
import {
  groupConversations,
  type BrowseItem,
  type ConversationFilter,
  type ProjectGroup,
} from "../../../src/features/conversations/browse";
import { useArchivedThreads } from "../../../src/features/conversations/useArchivedThreads";
import { useNow } from "../../../src/features/shared/useNow";
import type { Thread } from "../../../src/features/threads/status";
import type { Method } from "../../../src/features/threads/threadActions";
import { ThreadRow } from "../../../src/features/threads/ThreadRow";

export { RouteErrorBoundary as ErrorBoundary } from "../../../src/features/shared/ErrorBoundary";

const FILTERS: { value: ConversationFilter; label: string }[] = [
  { value: "active", label: "Active" },
  { value: "snoozed", label: "Snoozed" },
  { value: "settled", label: "Settled" },
  { value: "archived", label: "Archived" },
];

export default function Conversations() {
  const router = useRouter();
  const palette = useTheme();
  const now = useNow(60_000);
  const { shell, visits, serverId, status, syncing, archiveSupported, canStart } = useMobileModel(
    useShallow((state) => ({
      shell: state.shell,
      visits: state.visits,
      serverId: state.server?.serverId,
      status: state.status,
      syncing: state.status === "syncing" && !state.syncTimedOut,
      archiveSupported: state.info?.archive === true,
      canStart:
        state.info?.newConversations === true &&
        (state.shell?.projects.some((project) => project.canStartConversation) ?? false),
    })),
  );
  const [filter, setFilter] = useState<ConversationFilter>("active");
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const archived = useArchivedThreads(filter === "archived" && archiveSupported);
  const removeArchived = archived.remove;
  const actionDone = useCallback(
    (thread: Thread, method: Method) => {
      if (method === "unarchive") removeArchived(thread.id);
    },
    [removeArchived],
  );
  const groups = useMemo(
    () =>
      groupConversations(shell, filter === "archived" ? archived.threads : (shell?.threads ?? []), {
        filter,
        query,
        visits,
        now,
        collapsed,
      }),
    [archived.threads, collapsed, filter, now, query, shell, visits],
  );
  const open = useCallback(
    (thread: Thread) => {
      if (serverId)
        router.push({
          pathname: "/thread/[serverId]/[threadId]",
          params: { serverId, threadId: thread.id },
        });
    },
    [router, serverId],
  );
  const toggle = (key: string) =>
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const filters = FILTERS.filter((entry) => entry.value !== "archived" || archiveSupported);
  return (
    <Screen grouped>
      <Stack.Screen
        options={{
          headerSearchBarOptions: {
            placeholder: "Search conversations",
            hideWhenScrolling: true,
            onChangeText: (event) => setQuery(event.nativeEvent.text),
            onCancelButtonPress: () => setQuery(""),
          },
          headerRight: () =>
            canStart ? (
              <IconButton
                icon="square.and.pencil"
                label="New conversation"
                variant="ghost"
                disabled={status !== "ready"}
                onPress={() => router.push("/new-conversation")}
              />
            ) : null,
        }}
      />
      <SectionList<BrowseItem, ProjectGroup>
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingBottom: space.xxl, flexGrow: 1 }}
        stickySectionHeadersEnabled={false}
        sections={groups}
        keyExtractor={(item) => item.thread.id}
        refreshControl={
          <RefreshControl
            refreshing={filter === "archived" ? archived.loading : syncing}
            onRefresh={filter === "archived" ? archived.refresh : mobileSync.retry}
            tintColor={palette.mutedForeground}
          />
        }
        onEndReached={filter === "archived" ? archived.loadMore : undefined}
        ListHeaderComponent={
          <View style={{ gap: space.sm, paddingTop: space.sm }}>
            <View style={{ paddingHorizontal: space.lg }}>
              <ConnectionPill expanded />
            </View>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ paddingHorizontal: space.lg, gap: space.sm }}
            >
              {filters.map((entry) => (
                <Chip
                  key={entry.value}
                  label={entry.label}
                  selected={filter === entry.value}
                  onPress={() => setFilter(entry.value)}
                />
              ))}
            </ScrollView>
            {filter === "archived" && archived.error ? (
              <View style={{ paddingHorizontal: space.lg, gap: space.sm }}>
                <Text tone="destructive">{archived.error}</Text>
                <Button label="Retry" size="sm" onPress={archived.refresh} />
              </View>
            ) : null}
          </View>
        }
        ListFooterComponent={
          filter === "archived" && archived.loading && archived.threads.length > 0 ? (
            <View style={{ padding: space.lg }}>
              <Spinner label="Loading more" />
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          shell && !(filter === "archived" && archived.loading) ? (
            <EmptyState
              icon={query ? "magnifyingglass" : "bubble.left.and.bubble.right"}
              title={query ? "No matches" : "No conversations"}
              message={
                query
                  ? "Try another title, project or branch."
                  : filter === "active"
                    ? "Start one from the host or with New conversation."
                    : `Nothing is ${filter} right now.`
              }
            />
          ) : undefined
        }
        renderSectionHeader={({ section }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: !collapsed.has(section.key) }}
            accessibilityLabel={`${section.title}, ${section.total} conversations`}
            onPress={() => toggle(section.key)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              paddingHorizontal: space.lg + space.lg,
              paddingTop: space.xl,
              paddingBottom: space.sm,
            }}
          >
            <Text variant="footnote" tone="muted" style={{ flex: 1, textTransform: "uppercase" }}>
              {section.title}
            </Text>
            <Text variant="footnote" tone="faint">
              {section.total}
            </Text>
            <Icon
              name={collapsed.has(section.key) && !query ? "chevron.right" : "chevron.down"}
              size={12}
              color={palette.faintForeground}
            />
          </Pressable>
        )}
        renderItem={({ item, index, section }) => (
          <InsetItem index={index} count={section.data.length}>
            <ThreadRow
              thread={item.thread}
              state={item.state}
              projectName={undefined}
              now={now}
              onOpen={open}
              actionsEnabled={status === "ready"}
              canUnarchive={archiveSupported}
              onActionDone={actionDone}
            />
          </InsetItem>
        )}
      />
    </Screen>
  );
}
