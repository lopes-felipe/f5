import { type ServerSettings } from "@t3tools/contracts";
import { useSettings, useUpdateSettings } from "../../../hooks/useSettings";
import { SettingsRow } from "../SettingsCard";
import { Switch } from "../../ui/switch";

function selectPrHubDiscoverNotifications(settings: ServerSettings): boolean {
  return settings.prHub.discoverNotifications ?? false;
}

/** Whether PR Hub reads GitHub notifications; shown on the Notifications page. */
export function PrDiscoveryRow() {
  const discoverNotifications = useSettings(selectPrHubDiscoverNotifications);
  const { updateServerSettingsWith } = useUpdateSettings();
  return (
    <SettingsRow
      title="Discover PRs from GitHub notifications"
      description="Include notification subjects, including mentions, in PR Hub. Never marks GitHub notifications as read."
      control={
        <Switch
          aria-label="Discover PRs from GitHub notifications"
          checked={discoverNotifications}
          onCheckedChange={(checked) =>
            // A typed nested patch: the server and the optimistic layer deep-merge it.
            void updateServerSettingsWith(() => ({ prHub: { discoverNotifications: checked } }))
          }
        />
      }
    />
  );
}
