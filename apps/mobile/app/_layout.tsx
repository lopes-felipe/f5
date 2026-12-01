import { Stack, useRouter } from "expo-router";
import * as Network from "expo-network";
import * as Notifications from "expo-notifications";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, StatusBar, StyleSheet, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { useMobileModel } from "../src/core/model";
import { mobileSync } from "../src/core/sync";
import {
  pushAvailable,
  registerNotificationActions,
  registerPushToken,
} from "../src/notifications";
import {
  answerNotification,
  saveNotificationDraft,
  targetFromNotification,
} from "../src/core/notificationActions";
import { colors } from "../src/ui";

export default function RootLayout() {
  const router = useRouter();
  const loaded = useMobileModel((state) => state.loaded);
  const active = useMobileModel((state) => state.active);
  const status = useMobileModel((state) => state.status);
  const serverId = useMobileModel((state) => state.server?.serverId);
  const info = useMobileModel((state) => state.info);
  const selected = useMobileModel((state) => state.selected);
  const recentResponses = useRef(new Set<string>());
  const answering = useRef(false);
  const [sendingAction, setSendingAction] = useState(false);

  useEffect(() => {
    const app = AppState.addEventListener("change", (state) =>
      mobileSync.active(state === "active"),
    );
    if (AppState.currentState) mobileSync.active(AppState.currentState === "active");
    void mobileSync.load();
    void registerNotificationActions().catch(() => {});
    const network = Network.addNetworkStateListener((state) => {
      if (state.isConnected) mobileSync.networkChanged();
    });
    return () => {
      app.remove();
      network.remove();
    };
  }, []);

  useEffect(() => {
    if (!loaded || !pushAvailable) return;
    function open(response: Notifications.NotificationResponse) {
      const request = response.notification.request;
      const data = targetFromNotification(request);
      const server = useMobileModel.getState().server;
      if (!server || data?.serverId !== server.serverId) return;
      const key = request.identifier + ":" + response.actionIdentifier;
      if (recentResponses.current.has(key)) return;
      if (recentResponses.current.size >= 32)
        recentResponses.current.delete(recentResponses.current.values().next().value!);
      recentResponses.current.add(key);
      Notifications.clearLastNotificationResponse();
      const showThread = () =>
        router.navigate({
          pathname: "/thread/[serverId]/[threadId]",
          params: { serverId: server.serverId, threadId: data.threadId },
        });
      if (response.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) {
        showThread();
        return;
      }
      const isCurrent = () => {
        const paired = useMobileModel.getState().server;
        return paired?.serverId === server.serverId && paired.deviceId === server.deviceId;
      };
      const preserveDraft = () => {
        const answer = response.userText?.trim();
        if (
          response.actionIdentifier === "F5_ANSWER" &&
          data.kind === "input" &&
          data.requestId &&
          answer &&
          answer.length <= 8000
        ) {
          const saved = saveNotificationDraft(
            server.deviceId,
            data.threadId,
            data.requestId,
            answer,
          );
          if (!saved) {
            Alert.alert(
              "Answer was not saved",
              "Your lock-screen reply drafts are full. Enter this answer in the conversation.",
            );
          }
          return saved;
        }
        return true;
      };
      if (answering.current) {
        preserveDraft();
        showThread();
        if (response.actionIdentifier === "F5_DENY")
          Alert.alert(
            "Deny was not sent",
            "Another response is sending. Deny this request in the conversation.",
          );
        return;
      }
      answering.current = true;
      setSendingAction(true);
      void answerNotification(
        server,
        data,
        response.actionIdentifier,
        request.content.body,
        response.userText,
        isCurrent,
      )
        .then((result) => {
          if (!isCurrent()) return;
          const saved = result !== "open" || preserveDraft();
          showThread();
          if (result === "open" && saved)
            Alert.alert("Open to answer", "Check the current request before answering again.");
          if (result === "stale")
            Alert.alert("Request unavailable", "It may have been answered on another device.");
        })
        .finally(() => {
          answering.current = false;
          setSendingAction(false);
        });
    }
    const subscription = Notifications.addNotificationResponseReceivedListener(open);
    const previous = Notifications.getLastNotificationResponse();
    if (previous) open(previous);
    return () => subscription.remove();
  }, [loaded, router, serverId]);

  useEffect(() => {
    if (active && info && status === "ready" && pushAvailable)
      void registerPushToken().catch(() => {});
  }, [active, info, status]);

  useEffect(() => {
    if (status !== "ready" || !active) return;
    void mobileSync.presence();
    const timer = setInterval(() => void mobileSync.presence(), 10_000);
    return () => clearInterval(timer);
  }, [active, selected, status]);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <StatusBar barStyle="light-content" />
        <Stack
          screenOptions={{
            headerStyle: { backgroundColor: colors.background },
            headerTintColor: colors.accent,
            contentStyle: { backgroundColor: colors.background },
          }}
        >
          <Stack.Screen name="index" options={{ title: "F5" }} />
          <Stack.Screen name="pair" options={{ title: "Pair a phone" }} />
          <Stack.Screen name="settings" options={{ title: "Settings" }} />
          <Stack.Screen name="diagnostics" options={{ title: "Connection checks" }} />
          <Stack.Screen name="new-conversation" options={{ title: "New conversation" }} />
          <Stack.Screen name="thread/[serverId]/[threadId]" options={{ title: "Conversation" }} />
        </Stack>
        {sendingAction && active && (
          <View
            style={[
              StyleSheet.absoluteFill,
              { justifyContent: "center", backgroundColor: colors.background },
            ]}
          >
            <ActivityIndicator
              accessibilityLabel="Sending notification response"
              color={colors.accent}
            />
          </View>
        )}
        {!active && (
          <View
            accessibilityElementsHidden
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]}
          />
        )}
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
