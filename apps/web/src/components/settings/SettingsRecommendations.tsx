import type { ServerConfig, StorageUsageReport } from "@t3tools/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { useMemo } from "react";

import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { serverConfigQueryOptions } from "../../lib/serverReactQuery";
import { readNativeApi } from "../../nativeApi";
import { Button } from "../ui/button";
import { SettingsCard } from "./SettingsCard";
import { getSettingsItemRoute } from "./settingsRouting";
import { buildSettingsRecommendations } from "./SettingsRecommendations.logic";

const EMPTY_PROVIDERS: ServerConfig["providers"] = [];
const selectProviders = (config: ServerConfig) => config.providers;
/** The Storage page's usage scan; read from the cache only, never started from here. */
const STORAGE_USAGE_QUERY_KEY = ["storage", "usage"] as const;

function useGithubConnected(): boolean | null {
  const api = readNativeApi()?.profiles;
  const status = useQuery({
    queryKey: ["settings", "recommendations", "github-status"],
    queryFn: () => api!.githubStatus({ host: "github.com" }),
    enabled: api !== undefined,
    staleTime: 5 * 60_000,
    retry: false,
  });
  if (!api || status.data === undefined) return null;
  return status.data.login !== null;
}

/** Actionable, dismissible suggestions at the top of General. Hidden when there are none. */
export function SettingsRecommendations() {
  const dismissed = useSettings((settings) => settings.dismissedSettingsRecommendations);
  const scheduledBackupsEnabled = useSettings((settings) => settings.scheduledBackupsEnabled);
  const automaticCleanupEnabled = useSettings((settings) => settings.storageCleanup.enabled);
  const { updateSettings } = useUpdateSettings();
  const providers =
    useQuery({ ...serverConfigQueryOptions(), select: selectProviders }).data ?? EMPTY_PROVIDERS;
  const githubConnected = useGithubConnected();
  const queryClient = useQueryClient();
  const reclaimableBytes =
    queryClient.getQueryData<StorageUsageReport>(STORAGE_USAGE_QUERY_KEY)?.reclaimableBytes ?? null;
  const recommendations = useMemo(
    () =>
      buildSettingsRecommendations({
        providers,
        githubConnected,
        scheduledBackupsEnabled,
        automaticCleanupEnabled,
        reclaimableBytes,
        dismissed,
      }),
    [
      providers,
      githubConnected,
      scheduledBackupsEnabled,
      automaticCleanupEnabled,
      reclaimableBytes,
      dismissed,
    ],
  );
  if (recommendations.length === 0) return null;
  return (
    <SettingsCard title="Recommended" description="Suggestions for this computer and profile.">
      <ul className="divide-y divide-border" aria-label="Recommended settings">
        {recommendations.map((recommendation) => {
          const route = getSettingsItemRoute(recommendation.item);
          return (
            <li
              key={recommendation.id}
              data-settings-recommendation={recommendation.id}
              className="flex flex-wrap items-center justify-between gap-3 py-2 first:pt-0 last:pb-0"
            >
              <div className="min-w-0 flex-[1_1_14rem]">
                <p className="text-sm font-medium text-foreground">{recommendation.title}</p>
                <p className="text-ui text-muted-foreground">{recommendation.description}</p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {route ? (
                  <Button
                    size="xs"
                    variant="outline"
                    render={
                      <Link
                        to="/settings"
                        search={{ category: route.category, item: recommendation.item }}
                      />
                    }
                  >
                    {recommendation.action}
                  </Button>
                ) : null}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Dismiss: ${recommendation.title}`}
                  onClick={() =>
                    void updateSettings({
                      dismissedSettingsRecommendations: [...dismissed, recommendation.id],
                    })
                  }
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </SettingsCard>
  );
}
