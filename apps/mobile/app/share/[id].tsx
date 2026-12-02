import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useShallow } from "zustand/react/shallow";
import { useMobileModel } from "../../src/core/model";
import { haptic } from "../../src/design/haptics";
import { Icon } from "../../src/design/icons";
import { InsetItem } from "../../src/design/InsetGroup";
import { Button, Card, EmptyState, Screen, Text } from "../../src/design/primitives";
import { useTheme } from "../../src/design/theme";
import { space } from "../../src/design/tokens";
import { showToast } from "../../src/design/toast";
import { copyPhotoFile } from "../../src/core/photoFiles";
import { queueSharedImages } from "../../src/features/share/pendingAttachments";
import { addSharedText, newConversationDraftKey } from "../../src/features/share/shareDraft";
import { isActive } from "../../src/features/threads/status";
import { f5Native, readShareOutbox, type ShareItem } from "../../src/native/f5Native";

export { RouteErrorBoundary as ErrorBoundary } from "../../src/features/shared/ErrorBoundary";

type Target = NonNullable<ShareItem["target"]>;

/**
 * Something shared from another app. It becomes a draft in the chosen conversation, or the first
 * message of a new one; F5 never sends it on its own.
 */
export default function ShareSheet() {
  const router = useRouter();
  const palette = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const item = useMemo(() => readShareOutbox().find((entry) => entry.id === id), [id]);
  const { server, shell, startPhotos } = useMobileModel(
    useShallow((state) => ({
      server: state.server,
      shell: state.shell,
      startPhotos: state.info ? state.info.startAttachments === true : null,
    })),
  );
  const [target, setTarget] = useState<Target | null>(item?.target ?? null);
  const [working, setWorking] = useState(false);
  const recent = useMemo(
    () =>
      (shell?.threads ?? [])
        .filter((thread) => isActive(thread, Date.now()))
        .toSorted((a, b) => b.latestActivityAt.localeCompare(a.latestActivityAt))
        .slice(0, 8),
    [shell],
  );
  const title = (choice: Target) =>
    choice.kind === "thread"
      ? (shell?.threads.find((thread) => thread.id === choice.id)?.title ?? "Conversation")
      : "New conversation in " +
        (shell?.projects.find((project) => project.id === choice.id)?.name ?? "project");

  function discard() {
    if (item) f5Native?.removeShareItem(item.id);
    router.back();
  }

  async function continueWith(choice: Target) {
    if (!item || !server || working) return;
    setWorking(true);
    try {
      const key = choice.kind === "thread" ? choice.id : newConversationDraftKey(choice.id);
      if (!(await addSharedText(server.deviceId, key, item.text))) {
        showToast("That draft is being sent. Try again when it finishes.", { tone: "warning" });
        return;
      }
      // Before the host's welcome (a cold start from the share sheet) its support is unknown; the
      // photos wait, and the composer uploads them only once the host takes photos.
      if (item.imagePaths.length && (choice.kind === "thread" || startPhotos !== false)) {
        // The composer that opens next uploads the photos once the host can take them. Copy
        // them first: the outbox item's files go with it.
        const limit =
          useMobileModel.getState().info?.attachmentLimits.maxCount ?? item.imagePaths.length;
        const kept = item.imagePaths.slice(0, limit);
        queueSharedImages(key, await Promise.all(kept.map(copyPhotoFile)));
        if (kept.length < item.imagePaths.length)
          showToast(
            `Only ${limit} ${limit === 1 ? "photo fits" : "photos fit"} in one message; the rest were left out.`,
            { tone: "warning" },
          );
      } else if (item.imagePaths.length)
        showToast("Update F5 on the host to start a conversation with photos.", {
          tone: "warning",
        });
      f5Native?.removeShareItem(item.id);
      haptic.success();
      router.replace(
        choice.kind === "thread"
          ? {
              pathname: "/thread/[serverId]/[threadId]",
              params: { serverId: server.serverId, threadId: choice.id },
            }
          : { pathname: "/new-conversation", params: { projectId: choice.id } },
      );
    } catch {
      showToast("Couldn't save the draft on this phone.", { tone: "warning" });
    } finally {
      setWorking(false);
    }
  }

  const header = (
    <Stack.Screen
      options={{
        title: "Shared to F5",
        headerLeft: () => <Button label="Discard" variant="ghost" size="sm" onPress={discard} />,
      }}
    />
  );
  if (!item)
    return (
      <Screen grouped>
        {header}
        <EmptyState
          icon="tray"
          title="Nothing to add"
          message="This shared item was already used or expired."
        />
      </Screen>
    );

  return (
    <Screen grouped>
      {header}
      <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.lg }}>
        <Card>
          {item.text ? (
            <Text variant="callout" numberOfLines={8} selectable>
              {item.text}
            </Text>
          ) : null}
          {item.imagePaths.length ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Icon name="photo.on.rectangle" size={14} color={palette.mutedForeground} />
              <Text variant="footnote" tone="muted">
                {item.imagePaths.length === 1 ? "1 photo" : `${item.imagePaths.length} photos`}
              </Text>
            </View>
          ) : null}
        </Card>
        {target ? (
          <View style={{ gap: space.sm }}>
            <Text variant="footnote" tone="muted">
              Add to
            </Text>
            <Text variant="headline">{title(target)}</Text>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button
                label="Add to draft"
                variant="primary"
                loading={working}
                disabled={!server}
                onPress={() => void continueWith(target)}
              />
              <Button label="Choose another" variant="ghost" onPress={() => setTarget(null)} />
            </View>
          </View>
        ) : (
          <View style={{ gap: space.sm, marginHorizontal: -space.lg }}>
            <Text variant="footnote" tone="muted" style={{ paddingHorizontal: space.lg }}>
              Choose a conversation
            </Text>
            {recent.map((thread, index) => (
              <InsetItem key={thread.id} index={index} count={recent.length}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setTarget({ kind: "thread", id: thread.id })}
                  style={({ pressed }) => ({
                    padding: space.lg,
                    backgroundColor: pressed ? palette.controlHover : undefined,
                  })}
                >
                  <Text variant="callout" numberOfLines={1}>
                    {thread.title}
                  </Text>
                </Pressable>
              </InsetItem>
            ))}
            {!recent.length ? (
              <Text variant="footnote" tone="muted" style={{ paddingHorizontal: space.lg }}>
                No recent conversations. Start one from New conversation.
              </Text>
            ) : null}
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}
