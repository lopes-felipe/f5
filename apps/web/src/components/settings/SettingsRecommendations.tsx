import type { ServerConfig, StorageGetUsageResult } from "@t3tools/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { useMemo } from "react";

import { storageUsageKey } from "../../hooks/useStorageStatus";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { serverConfigQueryOptions } from "../../lib/serverReactQuery";
import { readNativeApi } from "../../nativeApi";
import { Button } from "../ui/button";
import { SettingsCard } from "./SettingsCard";
import { getSettingsItemRoute } from "./settingsRouting";
import {
  buildSettingsRecommendations,
  GITHUB_STATUS_RECOMMENDATION_QUERY_KEY,
} from "./SettingsRecommendations.logic";

const EMPTY_PROVIDERS: ServerConfig["providers"] = [];
const selectProviders = (config: ServerConfig) => config.providers;
const selectReclaimableBytes = (result: StorageGetUsageResult) =>
  result.report?.reclaimableBytes ?? null;

function useGithubConnected(): boolean | null {
  const api = readNativeApi()?.profiles;
  const status = useQuery({
    queryKey: GITHUB_STATUS_RECOMMENDATION_QUERY_KEY,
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
  const providersQuery = useQuery({ ...serverConfigQueryOptions(), select: selectProviders });
  const providers = providersQuery.data ?? EMPTY_PROVIDERS;
  // Until the server config arrives, server-backed values are only their defaults.
  const serverSettingsLoaded = providersQuery.data !== undefined;
  const githubConnected = useGithubConnected();
  // The Storage page's last usage scan, observed from the cache; never started from here.
  const reclaimableBytes =
    useQuery<StorageGetUsageResult, Error, number | null>({
      queryKey: storageUsageKey,
      enabled: false,
      select: selectReclaimableBytes,
    }).data ?? null;
  const recommendations = useMemo(
    () =>
      buildSettingsRecommendations({
        providers,
        githubConnected,
        serverSettingsLoaded,
        scheduledBackupsEnabled,
        automaticCleanupEnabled,
        reclaimableBytes,
        dismissed,
      }),
    [
      providers,
      serverSettingsLoaded,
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
