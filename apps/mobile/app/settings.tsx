import { MobileNotificationPrefs, mobileResults } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { nativeApplicationVersion } from "expo-application";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, Switch, Text, View } from "react-native";
import { useMobileModel } from "../src/core/model";
import { mobileSync } from "../src/core/sync";
import { pushAvailable, registerPushToken } from "../src/notifications";
import { Action, Card, Field, styles } from "../src/ui";

const notificationLabels: Record<keyof MobileNotificationPrefs, string> = {
  approval: "Approvals",
  input: "Questions",
  failed: "Failed turns",
  "plan-ready": "Plans ready",
  completed: "Completed turns",
  queue: "Queued turns need attention",
  previews: "Show project and conversation names",
  requestDetails: "Show request details and actions on the lock screen",
};
const decodePrefs = Schema.decodeUnknownSync(mobileResults.getDevicePreferences);

function DevicePreferences({ deviceId, ready }: { deviceId: string; ready: boolean }) {
  const [saved, setSaved] = useState<ReturnType<typeof decodePrefs> | null>(null);
  const [name, setName] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const busy = useRef(false);
  const savedName = useRef("");
  useEffect(() => {
    if (!ready) return;
    let active = true;
    void mobileSync
      .rpc("getDevicePreferences", {}, true)
      .then((raw) => {
        const prefs = decodePrefs(raw);
        if (!active) return;
        setSaved(prefs);
        const priorName = savedName.current;
        savedName.current = prefs.name;
        setName((edited) => (edited === priorName ? prefs.name : edited));
      })
      .catch(() => {
        if (active) setNotice("Could not load phone preferences.");
      });
    return () => {
      active = false;
    };
  }, [ready, refresh]);
  async function save(change: { name: string } | { notifications: MobileNotificationPrefs }) {
    if (!saved || !ready || busy.current) return;
    busy.current = true;
    setSaving(true);
    setNotice("");
    try {
      if ("notifications" in change) {
        await mobileSync.rpc("setNotificationPrefs", change.notifications, true);
      } else {
        const renamed = Schema.decodeUnknownSync(mobileResults.renameDevice)(
          await mobileSync.rpc("renameDevice", change, true),
        );
        setName(renamed.name);
        savedName.current = renamed.name;
      }
      if (useMobileModel.getState().server?.deviceId === deviceId)
        setSaved({ ...saved, ...change });
    } catch {
      setNotice("Could not confirm the change. Reload the preferences to check.");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  const disabled = saving || !ready;
  return (
    <Card title="This phone">
      {saved ? (
        <>
          <Field
            accessibilityLabel="Phone name"
            value={name}
            maxLength={128}
            editable={!disabled}
            onChangeText={setName}
          />
          <Action
            label="Save name"
            quiet
            disabled={disabled || !name.trim() || name.trim() === saved.name}
            onPress={() => void save({ name: name.trim() })}
          />
          {(Object.keys(notificationLabels) as Array<keyof MobileNotificationPrefs>)
            .filter(
              (kind) =>
                kind !== "requestDetails" || saved.notifications.requestDetails !== undefined,
            )
            .map((kind) => (
              <View key={kind} style={styles.between}>
                <Text style={[styles.text, { flexShrink: 1 }]}>{notificationLabels[kind]}</Text>
                <Switch
                  accessibilityLabel={notificationLabels[kind]}
                  value={saved.notifications[kind]}
                  disabled={disabled}
                  onValueChange={(value) =>
                    kind === "requestDetails" && value
                      ? Alert.alert(
                          "Show request details on the lock screen?",
                          "Apple Push Notification service will carry supported request details. They may be visible on your lock screen.",
                          [
                            { text: "Cancel", style: "cancel" },
                            {
                              text: "Enable",
                              onPress: () =>
                                void save({
                                  notifications: { ...saved.notifications, requestDetails: true },
                                }),
                            },
                          ],
                        )
                      : void save({ notifications: { ...saved.notifications, [kind]: value } })
                  }
                />
              </View>
            ))}
        </>
      ) : null}
      {notice && (
        <>
          <Text style={styles.alert} accessibilityLiveRegion="polite">
            {notice}
          </Text>
          <Action
            label="Reload preferences"
            quiet
            disabled={disabled}
            onPress={() => {
              setNotice("");
              setRefresh((value) => value + 1);
            }}
          />
        </>
      )}
    </Card>
  );
}

export default function Settings() {
  const router = useRouter();
  const { server, info, status, stale } = useMobileModel();
  const [notice, setNotice] = useState("");
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Card title="Paired host">
        <Text style={styles.text}>{server?.profileName ?? "No paired host"}</Text>
        {server && (
          <Text selectable style={styles.muted}>
            {server.origins[0]}
          </Text>
        )}
        {server && (
          <Action
            label="Forget server"
            quiet
            onPress={() =>
              Alert.alert(
                "Forget this server?",
                "Pair this phone again to reconnect to the host.",
                [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Forget",
                    style: "destructive",
                    onPress: () => {
                      void mobileSync.forgetServer().then(
                        () => router.replace("/"),
                        () => setNotice("Could not forget the server."),
                      );
                    },
                  },
                ],
              )
            }
          />
        )}
      </Card>
      {server && info?.devicePreferences && (
        <DevicePreferences
          key={server.deviceId}
          deviceId={server.deviceId}
          ready={status === "ready" && !stale}
        />
      )}
      <Card title="Notifications">
        <Text style={styles.muted}>
          {pushAvailable
            ? "Get alerts for approvals, questions, failed turns and plans ready to implement. Push delivery pauses while the host sleeps."
            : "Push notifications are unavailable in this build."}
        </Text>
        {pushAvailable && (
          <Action
            label="Register for notifications"
            quiet
            disabled={status !== "ready"}
            onPress={() =>
              void registerPushToken(true).then(
                () => setNotice("Check notification permission in iOS Settings."),
                () => setNotice("Registration failed. Check the host’s APNs configuration."),
              )
            }
          />
        )}
      </Card>
      {server && (
        <Card title="Diagnostics">
          <Action label="Connection checks" quiet onPress={() => router.push("/diagnostics")} />
        </Card>
      )}
      <Card title="About">
        <Text selectable style={styles.muted}>
          App {nativeApplicationVersion ?? "0.1.0"}
        </Text>
        {info && (
          <Text selectable style={styles.muted}>
            Host {info.serverVersion} · Mobile API {info.mobileApi.current}
          </Text>
        )}
        <Text selectable style={styles.muted}>
          Connection {status}
        </Text>
      </Card>
      {notice && (
        <Text accessibilityLiveRegion="polite" style={styles.muted}>
          {notice}
        </Text>
      )}
    </ScrollView>
  );
}
