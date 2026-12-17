import { Stack } from "expo-router";
import { useLargeTitleOptions, useStackOptions } from "../../../src/design/navigation";
import { RouteErrorBoundary } from "../../../src/features/shared/ErrorBoundary";

export { RouteErrorBoundary as ErrorBoundary };

export default function SettingsLayout() {
  const options = useStackOptions();
  const root = useLargeTitleOptions(true);
  return (
    <Stack screenOptions={options}>
      <Stack.Screen name="index" options={{ ...root, title: "Settings" }} />
      <Stack.Screen name="diagnostics" options={{ title: "Connection checks" }} />
      <Stack.Screen name="crash-reports" options={{ title: "Crash reports" }} />
    </Stack>
  );
}
