import { nativeApplicationVersion } from "expo-application";
import * as Clipboard from "expo-clipboard";
import type { ErrorBoundaryProps } from "expo-router";
import { useEffect, useRef } from "react";
import { ScrollView, View } from "react-native";
import {
  crashReportFrom,
  formatCrashReport,
  recordCrash,
  type CrashReport,
} from "../../core/crashReports";
import { useMobileModel } from "../../core/model";
import { Button, Screen, Text } from "../../design/primitives";
import { space } from "../../design/tokens";
import { showToast } from "../../design/toast";
import { Icon } from "../../design/icons";
import { useTheme } from "../../design/theme";

let currentRoute = "/";

/** Root layout reports the visible route so crash reports say where they happened. */
export function setCrashRoute(route: string) {
  currentRoute = route;
}

function reportFor(error: unknown, fatal: boolean) {
  return crashReportFrom(error, {
    fatal,
    route: currentRoute,
    appVersion: nativeApplicationVersion ?? "0.1.0",
    hostVersion: useMobileModel.getState().info?.serverVersion ?? null,
    serverId: useMobileModel.getState().server?.serverId ?? null,
  });
}

let installed = false;
const FATAL_WRITE_MS = 1000;

/** Records uncaught JavaScript errors before React Native's own handler runs. */
export function installCrashCapture() {
  if (installed || typeof ErrorUtils === "undefined") return;
  installed = true;
  const previous = ErrorUtils.getGlobalHandler();
  ErrorUtils.setGlobalHandler((error, isFatal) => {
    const write = recordCrash(reportFor(error, Boolean(isFatal))).catch(() => {});
    if (!isFatal) {
      previous(error, isFatal);
      return;
    }
    // React Native's handler ends the app on a fatal error; give the report a moment to land.
    void Promise.race([write, new Promise((resolve) => setTimeout(resolve, FATAL_WRITE_MS))]).then(
      () => previous(error, isFatal),
    );
  });
}

/** Shown in place of a route that threw while rendering. The rest of the app keeps working. */
export function RouteErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const palette = useTheme();
  const report = useRef<CrashReport | null>(null);
  report.current ??= reportFor(error, false);
  useEffect(() => {
    if (report.current) void recordCrash(report.current).catch(() => {});
  }, []);
  return (
    <Screen>
      <ScrollView
        contentContainerStyle={{
          padding: space.xl,
          gap: space.lg,
          flexGrow: 1,
          justifyContent: "center",
        }}
      >
        <View style={{ alignItems: "center", gap: space.sm }}>
          <Icon name="exclamationmark.triangle" size={34} color={palette.status.warning.fill} />
          <Text variant="title3" style={{ textAlign: "center" }}>
            Something went wrong on this screen
          </Text>
          <Text tone="muted" style={{ textAlign: "center" }}>
            F5 saved a crash report you can find in Settings → Diagnostics. Your conversations keep
            running on the host.
          </Text>
        </View>
        <Button label="Try again" variant="primary" onPress={() => void retry()} />
        <Button
          label="Copy details"
          onPress={() => {
            if (!report.current) return;
            void Clipboard.setStringAsync(formatCrashReport(report.current)).then(() =>
              showToast("Crash details copied"),
            );
          }}
        />
      </ScrollView>
    </Screen>
  );
}
