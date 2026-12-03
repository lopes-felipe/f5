import { useRouter } from "expo-router";
import { useState } from "react";
import { Alert, RefreshControl, Text, View } from "react-native";
import { ThreadList } from "../src/ThreadList";
import { useMobileModel } from "../src/core/model";
import { mobileSync } from "../src/core/sync";
import { Action, colors, styles, Waiting } from "../src/ui";

const connectionLabels = {
  connecting: "Connecting to F5…",
  syncing: "Syncing with F5…",
  ready: "",
  offline: "Host offline. Check Tailscale and make sure your host is awake.",
  revoked: "Access revoked. Pair again to connect.",
  "access-off": "Phone access is off on the host.",
  "update-required": "Update F5 on the host or your phone to connect.",
  "rate-limited": "Too many attempts. F5 will retry when the limit expires.",
  "identity-changed": "The server identity changed. Pair again from the host.",
} as const;

export default function Home() {
  const router = useRouter();
  const { loaded, server, shell, status, stale, syncTimedOut, info, visits } = useMobileModel();
  const [notice, setNotice] = useState("");

  if (!loaded) return <Waiting />;
  if (!server)
    return (
      <View style={[styles.screen, styles.content, { justifyContent: "center" }]}>
        <Text style={styles.title}>Connect to F5</Text>
        <Text style={styles.muted}>
          On your F5 host, open Settings → Phone access to pair over Tailscale.
        </Text>
        {status === "revoked" && <Text style={styles.alert}>{connectionLabels.revoked}</Text>}
        <Action
          label={status === "revoked" ? "Pair again" : "Pair a phone"}
          onPress={() => router.push("/pair")}
        />
      </View>
    );
  const banner = syncTimedOut ? "Still syncing" : connectionLabels[status];
  function action(method: "settle" | "snooze" | "archive", threadId: string) {
    setNotice("");
    const request =
      method === "snooze"
        ? mobileSync.rpc(
            method,
            { threadId, until: new Date(Date.now() + 3600_000).toISOString() },
            true,
          )
        : mobileSync.rpc(method, { threadId }, true);
    void request.catch(() =>
      setNotice("Could not confirm the conversation action. Refresh and try again."),
    );
  }
  return (
    <ThreadList
      shell={shell}
      visits={visits}
      ready={status === "ready" && !stale}
      refresh={
        <RefreshControl
          refreshing={status === "syncing" && !syncTimedOut}
          onRefresh={mobileSync.retry}
          tintColor={colors.accent}
        />
      }
      header={
        <View style={{ gap: 12 }}>
          <View style={styles.between}>
            <Text style={[styles.title, { flexShrink: 1 }]}>{server.profileName}</Text>
            <Action label="Settings" quiet onPress={() => router.push("/settings")} />
          </View>
          {info?.newConversations &&
          shell?.projects.some((project) => project.canStartConversation) ? (
            <Action
              label="New conversation"
              disabled={status !== "ready"}
              onPress={() => router.push("/new-conversation")}
            />
          ) : null}
          {info?.workflows && (
            <Action label="Workflows" quiet onPress={() => router.push("/workflows")} />
          )}
          {banner && (
            <View style={styles.card}>
              <Text accessibilityLiveRegion="polite" style={styles.muted}>
                {banner}
              </Text>
              {status !== "connecting" && (status !== "syncing" || syncTimedOut) && (
                <Action label="Retry" quiet onPress={mobileSync.retry} />
              )}
            </View>
          )}
          {notice && (
            <Text style={styles.alert} accessibilityLiveRegion="polite">
              {notice}
            </Text>
          )}
        </View>
      }
      onOpen={(threadId) =>
        router.push({
          pathname: "/thread/[serverId]/[threadId]",
          params: { serverId: server.serverId, threadId },
        })
      }
      onActions={(thread) =>
        Alert.alert(thread.title, undefined, [
          { text: "Settle", onPress: () => action("settle", thread.id) },
          { text: "Snooze 1 hour", onPress: () => action("snooze", thread.id) },
          {
            text: "Archive",
            style: "destructive",
            onPress: () =>
              Alert.alert("Archive conversation?", undefined, [
                { text: "Cancel", style: "cancel" },
                {
                  text: "Archive",
                  style: "destructive",
                  onPress: () => action("archive", thread.id),
                },
              ]),
          },
          { text: "Cancel", style: "cancel" },
        ])
      }
    />
  );
}
