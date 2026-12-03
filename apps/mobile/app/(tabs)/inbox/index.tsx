import { Stack, useRouter } from "expo-router";
import { useCallback, useMemo } from "react";
import { RefreshControl, View } from "react-native";
import { useShallow } from "zustand/react/shallow";
import { useMobileModel } from "../../../src/core/model";
import { mobileSync } from "../../../src/core/sync";
import { Chip, IconButton, Screen } from "../../../src/design/primitives";
import { useTheme } from "../../../src/design/theme";
import { space } from "../../../src/design/tokens";
import { ConnectionPill } from "../../../src/features/connection/ConnectionPill";
import { triage } from "../../../src/features/inbox/triage";
import { TriageList } from "../../../src/features/inbox/TriageList";
import type { Thread } from "../../../src/features/threads/status";

function StatusStrip() {
  const { shell, visits } = useMobileModel(
    useShallow((state) => ({ shell: state.shell, visits: state.visits })),
  );
  const counts = useMemo(() => triage(shell, visits, Date.now()).counts, [shell, visits]);
  return (
    <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.sm }}>
      <ConnectionPill expanded />
      {shell && (counts.needsYou > 0 || counts.running > 0 || counts.review > 0) ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          {counts.needsYou > 0 && (
            <Chip
              label={`${counts.needsYou} need you`}
              icon="exclamationmark.circle.fill"
              tone="warning"
            />
          )}
          {counts.running > 0 && (
            <Chip label={`${counts.running} running`} icon="circle.dotted" tone="info" />
          )}
          {counts.review > 0 && (
            <Chip
              label={`${counts.review} to review`}
              icon="checkmark.circle.fill"
              tone="success"
            />
          )}
        </View>
      ) : null}
    </View>
  );
}

export default function Inbox() {
  const router = useRouter();
  const palette = useTheme();
  const { shell, visits, serverId, status, syncing, canStart } = useMobileModel(
    useShallow((state) => ({
      shell: state.shell,
      visits: state.visits,
      serverId: state.server?.serverId,
      status: state.status,
      syncing: state.status === "syncing" && !state.syncTimedOut,
      canStart:
        state.info?.newConversations === true &&
        (state.shell?.projects.some((project) => project.canStartConversation) ?? false),
    })),
  );
  const open = useCallback(
    (thread: Thread) => {
      if (!serverId) return;
      router.push({
        pathname: "/thread/[serverId]/[threadId]",
        params: { serverId, threadId: thread.id },
      });
    },
    [router, serverId],
  );
  return (
    <Screen grouped>
      <Stack.Screen
        options={{
          title: shell ? "Inbox" : "F5",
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
      <TriageList
        shell={shell}
        visits={visits}
        actionsEnabled={status === "ready"}
        onOpen={open}
        header={<StatusStrip />}
        refreshControl={
          <RefreshControl
            refreshing={syncing}
            onRefresh={mobileSync.retry}
            tintColor={palette.mutedForeground}
          />
        }
      />
    </Screen>
  );
}
