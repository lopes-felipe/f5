import { useRouter } from "expo-router";
import { RefreshControl, Text, View } from "react-native";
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
  const { loaded, server, shell, status, syncTimedOut } = useMobileModel();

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
  return (
    <ThreadList
      shell={shell}
      ready={status === "ready"}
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
        </View>
      }
      onOpen={(threadId) =>
        router.push({
          pathname: "/thread/[serverId]/[threadId]",
          params: { serverId: server.serverId, threadId },
        })
      }
    />
  );
}
