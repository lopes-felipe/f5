import { MobileNotificationPrefs, mobileResults } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { nativeApplicationVersion, nativeBuildVersion } from "expo-application";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { useShallow } from "zustand/react/shallow";
import { setAppPreferences, useAppPreferences } from "../../../src/core/appPreferences";
import { useCrashReports } from "../../../src/core/crashReports";
import { MAX_HOSTS } from "../../../src/core/hosts";
import { useMobileModel } from "../../../src/core/model";
import { usePreviewsPreference } from "../../../src/core/previewsPreference";
import { mobileSync } from "../../../src/core/sync";
import {
  Button,
  Field,
  ListRow,
  Screen,
  Section,
  Segmented,
  Text,
} from "../../../src/design/primitives";
import { space } from "../../../src/design/tokens";
import { showToast } from "../../../src/design/toast";
import { connectionNotice } from "../../../src/features/connection/connection";
import { confirmWithDevice } from "../../../src/features/security/AppLock";
import { describeRpcError } from "../../../src/features/shared/hostAction";
import { liveActivitiesAvailable } from "../../../src/native/f5Native";
import { pushAvailable, registerPushToken } from "../../../src/notifications";

export { RouteErrorBoundary as ErrorBoundary } from "../../../src/features/shared/ErrorBoundary";

const notifyLabels: Partial<Record<keyof MobileNotificationPrefs, string>> = {
  approval: "Approvals",
  input: "Questions",
  failed: "Failed turns",
  "plan-ready": "Plans ready",
  completed: "Completed turns",
  queue: "Queued turns need attention",
};
const decodePrefs = Schema.decodeUnknownSync(mobileResults.getDevicePreferences);

function DevicePreferences({ deviceId, ready }: { deviceId: string; ready: boolean }) {
  const [saved, setSaved] = useState<ReturnType<typeof decodePrefs> | null>(null);
  const [name, setName] = useState("");
  const [problem, setProblem] = useState("");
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
        usePreviewsPreference.setState({ previews: prefs.notifications.previews });
        setProblem("");
        const priorName = savedName.current;
        savedName.current = prefs.name;
        setName((edited) => (edited === priorName ? prefs.name : edited));
      })
      .catch(() => {
        if (active) setProblem("Could not load this phone's preferences from the host.");
      });
    return () => {
      active = false;
    };
  }, [ready, refresh]);

  async function save(change: { name: string } | { notifications: MobileNotificationPrefs }) {
    if (!saved || !ready || busy.current) return;
    busy.current = true;
    setSaving(true);
    try {
      if ("notifications" in change) {
        await mobileSync.rpc("setNotificationPrefs", change.notifications, true);
        usePreviewsPreference.setState({ previews: change.notifications.previews });
      } else {
        const renamed = Schema.decodeUnknownSync(mobileResults.renameDevice)(
          await mobileSync.rpc("renameDevice", change, true),
        );
        setName(renamed.name);
        savedName.current = renamed.name;
        showToast("Name saved");
      }
      if (useMobileModel.getState().server?.deviceId === deviceId)
        setSaved({ ...saved, ...change });
    } catch (error) {
      showToast(describeRpcError(error, {}, "Could not confirm the change. Reload to check."), {
        tone: "warning",
      });
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  const disabled = saving || !ready;
  if (!saved)
    return problem ? (
      <Section title="This phone">
        <ListRow title={problem} />
        <ListRow title="Reload preferences" onPress={() => setRefresh((value) => value + 1)} />
      </Section>
    ) : null;
  const toggle = (kind: keyof MobileNotificationPrefs) => (value: boolean) =>
    void save({ notifications: { ...saved.notifications, [kind]: value } });
  return (
    <>
      <Section title="This phone" footer="The name the host shows for this phone in Phone access.">
        <View style={{ padding: space.md, gap: space.sm }}>
          <Field
            accessibilityLabel="Phone name"
            value={name}
            maxLength={128}
            editable={!disabled}
            onChangeText={setName}
            returnKeyType="done"
            onSubmitEditing={() => {
              if (name.trim() && name.trim() !== saved.name) void save({ name: name.trim() });
            }}
          />
          {name.trim() !== saved.name && (
            <Button
              label="Save name"
              size="sm"
              disabled={disabled || !name.trim()}
              onPress={() => void save({ name: name.trim() })}
            />
          )}
        </View>
      </Section>
      <Section title="Notify me about" footer="Push delivery pauses while the host sleeps.">
        {(Object.keys(notifyLabels) as (keyof MobileNotificationPrefs)[])
          .filter((kind) => saved.notifications[kind] !== undefined)
          .map((kind) => (
            <ListRow
              key={kind}
              title={notifyLabels[kind]!}
              switchValue={saved.notifications[kind]}
              onSwitch={toggle(kind)}
              disabled={disabled}
            />
          ))}
      </Section>
      <Section
        title="Privacy"
        footer="Generic text is the default. Names and request details travel through Apple Push Notification service when enabled."
      >
        <ListRow
          title="Show project and conversation names"
          switchValue={saved.notifications.previews}
          onSwitch={toggle("previews")}
          disabled={disabled}
        />
        {saved.notifications.requestDetails !== undefined ? (
          <ListRow
            title="Request details and actions on the lock screen"
            switchValue={saved.notifications.requestDetails}
            disabled={disabled}
            onSwitch={(value) =>
              value
                ? Alert.alert(
                    "Show request details on the lock screen?",
                    "Apple Push Notification service will carry supported request details. They may be visible on your lock screen.",
                    [
                      { text: "Cancel", style: "cancel" },
                      { text: "Enable", onPress: () => toggle("requestDetails")(true) },
                    ],
                  )
                : toggle("requestDetails")(false)
            }
          />
        ) : null}
      </Section>
    </>
  );
}

const LOCK_OPTIONS = [
  { value: "0", label: "Now" },
  { value: "1", label: "1 min" },
  { value: "5", label: "5 min" },
  { value: "15", label: "15 min" },
] as const;

export default function Settings() {
  const router = useRouter();
  const { server, servers, info, status, syncTimedOut } = useMobileModel(
    useShallow((state) => ({
      server: state.server,
      servers: state.servers,
      info: state.info,
      status: state.status,
      syncTimedOut: state.syncTimedOut,
    })),
  );
  const prefs = useAppPreferences(
    useShallow((state) => ({
      appearance: state.appearance,
      lockEnabled: state.lockEnabled,
      lockAfterMinutes: state.lockAfterMinutes,
      confirmApprovals: state.confirmApprovals,
      followTurns: state.followTurns,
      useHostTheme: state.useHostTheme,
    })),
  );
  const crashCount = useCrashReports((state) => state.reports.length);
  const notice = connectionNotice(status, syncTimedOut);
  const ready = status === "ready";
  return (
    <Screen grouped>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="interactive"
        contentContainerStyle={{ padding: space.lg, gap: space.xl, paddingBottom: space.xxl * 2 }}
      >
        <Section
          title={servers.length > 1 ? "Hosts" : "Host"}
          footer={
            servers.length > 1
              ? "Notifications arrive from every host. F5 connects to the selected one."
              : undefined
          }
        >
          {server ? null : <ListRow icon="desktopcomputer" title="No paired host" />}
          {servers.map((host) => {
            const selected = host.serverId === server?.serverId;
            return (
              <ListRow
                key={host.serverId}
                icon={selected ? "checkmark.circle.fill" : "desktopcomputer"}
                title={host.profileName}
                subtitle={selected ? host.origins.join("\n") : undefined}
                detail={selected && servers.length > 1 ? "Connected host" : undefined}
                onPress={
                  selected
                    ? undefined
                    : () =>
                        void mobileSync.switchServer(host.serverId).then(
                          () => router.navigate("/inbox"),
                          () => showToast("Could not switch hosts.", { tone: "warning" }),
                        )
                }
              />
            );
          })}
          {server ? (
            <ListRow
              icon="plus"
              title="Add host"
              subtitle={
                servers.length >= MAX_HOSTS
                  ? `Up to ${MAX_HOSTS} hosts. Forget one to add another.`
                  : undefined
              }
              disabled={servers.length >= MAX_HOSTS}
              onPress={servers.length >= MAX_HOSTS ? undefined : () => router.push("/pair")}
              chevron={servers.length < MAX_HOSTS}
            />
          ) : null}
          <ListRow
            icon={notice ? "wifi.exclamationmark" : "wifi"}
            title="Connection"
            detail={notice?.label ?? "Connected"}
            onPress={notice?.retry ? mobileSync.retry : undefined}
          />
          {server ? (
            <ListRow
              title="Forget this host"
              destructive
              onPress={() =>
                Alert.alert(
                  "Forget this host?",
                  "This phone deletes its credentials, drafts and cached conversations. Pair again to reconnect.",
                  [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Forget",
                      style: "destructive",
                      onPress: () =>
                        void mobileSync.forgetServer().then(
                          () =>
                            router.replace(
                              useMobileModel.getState().server ? "/inbox" : "/welcome",
                            ),
                          () => showToast("Could not forget the host.", { tone: "warning" }),
                        ),
                    },
                  ],
                )
              }
            />
          ) : null}
        </Section>
        {server && info?.devicePreferences ? (
          <DevicePreferences key={server.deviceId} deviceId={server.deviceId} ready={ready} />
        ) : null}
        <Section
          title="Notifications"
          footer={
            pushAvailable
              ? "If alerts don't arrive, check notification permission in iOS Settings and the host's APNs setup."
              : "Push notifications are unavailable in this build."
          }
        >
          {pushAvailable ? (
            <ListRow
              icon="bell.badge"
              title="Register for notifications"
              disabled={!ready}
              onPress={() =>
                void registerPushToken(true).then(
                  () => showToast("Registered. Check notification permission in iOS Settings."),
                  () =>
                    showToast("Registration failed. Check the host's APNs configuration.", {
                      tone: "warning",
                    }),
                )
              }
            />
          ) : (
            <ListRow icon="bell.slash" title="Unavailable" />
          )}
          {pushAvailable && liveActivitiesAvailable && info?.liveActivities ? (
            <ListRow
              icon="platter.filled.bottom.iphone"
              title="Follow turns I start on the Lock Screen"
              switchValue={prefs.followTurns}
              onSwitch={(value) => void setAppPreferences({ followTurns: value })}
            />
          ) : null}
        </Section>
        <Section title="Appearance">
          <View style={{ padding: space.md }}>
            <Segmented
              value={prefs.appearance}
              options={[
                { value: "system", label: "System" },
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
              ]}
              onChange={(appearance) => void setAppPreferences({ appearance })}
            />
          </View>
          {info?.appearance ? (
            <ListRow
              title="Use the host's theme"
              subtitle="Match the theme chosen in F5 on the host. The phone keeps the last copy for offline use."
              switchValue={prefs.useHostTheme}
              onSwitch={(value) => void setAppPreferences({ useHostTheme: value })}
            />
          ) : null}
        </Section>
        <Section
          title="Security"
          footer="Approvals from notifications always ask for Face ID or your passcode. Raising a conversation's access always asks too."
        >
          <ListRow
            icon="faceid"
            title="Lock F5 with Face ID"
            switchValue={prefs.lockEnabled}
            onSwitch={(value) =>
              void confirmWithDevice(value ? "Turn on the F5 lock" : "Turn off the F5 lock").then(
                (passed) => {
                  if (passed) void setAppPreferences({ lockEnabled: value });
                },
              )
            }
          />
          {prefs.lockEnabled ? (
            <View style={{ padding: space.md, gap: space.sm }}>
              <Text variant="footnote" tone="muted">
                Lock after leaving F5 for
              </Text>
              <Segmented
                value={String(prefs.lockAfterMinutes) as (typeof LOCK_OPTIONS)[number]["value"]}
                options={LOCK_OPTIONS}
                onChange={(value) =>
                  void setAppPreferences({ lockAfterMinutes: Number(value) as 0 | 1 | 5 | 15 })
                }
              />
            </View>
          ) : null}
          <ListRow
            icon="checkmark.shield"
            title="Confirm approvals with Face ID"
            switchValue={prefs.confirmApprovals}
            onSwitch={(value) => void setAppPreferences({ confirmApprovals: value })}
          />
        </Section>
        <Section title="Diagnostics">
          {server ? (
            <ListRow
              icon="stethoscope"
              title="Connection checks"
              chevron
              onPress={() => router.push("/settings/diagnostics")}
            />
          ) : null}
          <ListRow
            icon="ladybug"
            title="Crash reports"
            detail={crashCount ? String(crashCount) : "None"}
            chevron
            onPress={() => router.push("/settings/crash-reports")}
          />
        </Section>
        <Section title="About">
          <ListRow
            title="F5 for iPhone"
            detail={`${nativeApplicationVersion ?? "0.1.0"} (${nativeBuildVersion ?? "1"})`}
          />
          {info ? (
            <ListRow
              title="Host"
              detail={`${info.serverVersion} · API ${info.mobileApi.current}`}
            />
          ) : null}
        </Section>
      </ScrollView>
    </Screen>
  );
}
