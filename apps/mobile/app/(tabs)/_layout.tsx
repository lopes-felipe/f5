import { Redirect } from "expo-router";
import { NativeTabs } from "expo-router/native-tabs";
import { useMobileModel } from "../../src/core/model";
import { useTheme } from "../../src/design/theme";
import { RouteErrorBoundary } from "../../src/features/shared/ErrorBoundary";
import { threadDecision } from "../../src/features/threads/status";

export { RouteErrorBoundary as ErrorBoundary };

function useNeedsYouCount() {
  return useMobileModel(
    (state) =>
      state.shell?.threads.filter(
        (thread) =>
          !thread.archivedAt &&
          !thread.settledAt &&
          !thread.isSideChat &&
          threadDecision(thread) !== null,
      ).length ?? 0,
  );
}

export default function TabsLayout() {
  const palette = useTheme();
  const loaded = useMobileModel((state) => state.loaded);
  const paired = useMobileModel((state) => state.server !== null);
  const workflows = useMobileModel((state) => state.info?.workflows === true);
  const needsYou = useNeedsYouCount();
  if (loaded && !paired) return <Redirect href="/welcome" />;
  return (
    <NativeTabs
      tintColor={palette.primary}
      iconColor={{ default: palette.mutedForeground, selected: palette.primary }}
      badgeBackgroundColor={palette.status.destructive.fill}
      minimizeBehavior="onScrollDown"
    >
      <NativeTabs.Trigger name="inbox">
        <NativeTabs.Trigger.Label>Inbox</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf={{ default: "tray", selected: "tray.fill" }} />
        {needsYou > 0 && (
          <NativeTabs.Trigger.Badge>
            {needsYou > 99 ? "99+" : String(needsYou)}
          </NativeTabs.Trigger.Badge>
        )}
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="conversations">
        <NativeTabs.Trigger.Label>Conversations</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          sf={{
            default: "bubble.left.and.bubble.right",
            selected: "bubble.left.and.bubble.right.fill",
          }}
        />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="workflows" hidden={!workflows}>
        <NativeTabs.Trigger.Label>Workflows</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          sf={{ default: "square.stack.3d.up", selected: "square.stack.3d.up.fill" }}
        />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="settings">
        <NativeTabs.Trigger.Label>Settings</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf={{ default: "gearshape", selected: "gearshape.fill" }} />
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
