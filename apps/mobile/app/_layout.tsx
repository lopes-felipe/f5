import { Stack, usePathname } from "expo-router";
import * as Network from "expo-network";
import { useEffect } from "react";
import { AppState, StyleSheet, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { loadAppPreferences } from "../src/core/appPreferences";
import { loadCrashReports } from "../src/core/crashReports";
import { useMobileModel } from "../src/core/model";
import { installSnapshotCache, restoreSnapshot } from "../src/core/snapshotCache";
import { mobileSync } from "../src/core/sync";
import { useStackOptions } from "../src/design/navigation";
import { ToastHost } from "../src/design/primitives";
import { ThemeProvider, useTheme } from "../src/design/theme";
import { useNotifications } from "../src/features/notifications/useNotifications";
import { AppLock } from "../src/features/security/AppLock";
import {
  installCrashCapture,
  RouteErrorBoundary,
  setCrashRoute,
} from "../src/features/shared/ErrorBoundary";
import { useHostThemeSync } from "../src/features/settings/useHostThemeSync";
import { useNativeBridge } from "../src/native/useNativeBridge";

export { RouteErrorBoundary as ErrorBoundary };

installCrashCapture();

function useLifecycle() {
  const status = useMobileModel((state) => state.status);
  const active = useMobileModel((state) => state.active);
  const selected = useMobileModel((state) => state.selected);
  useEffect(() => {
    const app = AppState.addEventListener("change", (state) =>
      mobileSync.active(state === "active"),
    );
    if (AppState.currentState) mobileSync.active(AppState.currentState === "active");
    void loadAppPreferences();
    void loadCrashReports();
    installSnapshotCache();
    void mobileSync.load().then(() => {
      const serverId = useMobileModel.getState().server?.serverId;
      if (serverId) void restoreSnapshot(serverId);
    });
    const network = Network.addNetworkStateListener((state) => {
      if (state.isConnected) mobileSync.networkChanged();
    });
    return () => {
      app.remove();
      network.remove();
    };
  }, []);
  useEffect(() => {
    if (status !== "ready" || !active) return;
    void mobileSync.presence();
    const timer = setInterval(() => void mobileSync.presence(), 10_000);
    return () => clearInterval(timer);
  }, [active, selected, status]);
}

function Navigator() {
  const palette = useTheme();
  const options = useStackOptions();
  const active = useMobileModel((state) => state.active);
  const pathname = usePathname();
  useEffect(() => setCrashRoute(pathname), [pathname]);
  useLifecycle();
  useNotifications();
  useHostThemeSync();
  useNativeBridge();
  return (
    <>
      <Stack screenOptions={options}>
        <Stack.Screen name="index" options={{ headerShown: false, animation: "none" }} />
        <Stack.Screen name="(tabs)" options={{ headerShown: false, animation: "none" }} />
        <Stack.Screen name="welcome" options={{ headerShown: false, animation: "fade" }} />
        <Stack.Screen
          name="pair"
          options={{ presentation: "modal", title: "Pair with your host", headerLargeTitle: false }}
        />
        <Stack.Screen
          name="new-conversation"
          options={{
            presentation: "formSheet",
            sheetAllowedDetents: [0.65, 1],
            sheetGrabberVisible: true,
            sheetCornerRadius: 16,
            title: "New conversation",
          }}
        />
        <Stack.Screen name="thread/[serverId]/[threadId]/index" options={{ title: "" }} />
        <Stack.Screen
          name="thread/[serverId]/[threadId]/queue"
          options={{
            presentation: "formSheet",
            sheetAllowedDetents: [0.55, 1],
            sheetGrabberVisible: true,
            sheetCornerRadius: 16,
            title: "Turn queue",
          }}
        />
        <Stack.Screen
          name="thread/[serverId]/[threadId]/review"
          options={{ presentation: "modal", title: "Changes" }}
        />
        <Stack.Screen
          name="thread/[serverId]/[threadId]/request/[requestId]"
          options={{
            presentation: "formSheet",
            sheetAllowedDetents: [0.6, 1],
            sheetGrabberVisible: true,
            sheetCornerRadius: 16,
            title: "",
          }}
        />
        <Stack.Screen
          name="thread/[serverId]/[threadId]/page/[attachmentId]"
          options={{ presentation: "fullScreenModal", title: "" }}
        />
        <Stack.Screen
          name="share/[id]"
          options={{ presentation: "formSheet", sheetAllowedDetents: [0.6], title: "Shared to F5" }}
        />
      </Stack>
      <ToastHost />
      {!active && (
        // Hides conversations from the app switcher snapshot.
        <View
          accessibilityElementsHidden
          style={[StyleSheet.absoluteFill, { backgroundColor: palette.background }]}
        />
      )}
      <AppLock />
    </>
  );
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <KeyboardProvider>
          <ThemeProvider>
            <Navigator />
          </ThemeProvider>
        </KeyboardProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
