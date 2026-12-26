import { cachedGlobalDraftSettings } from "./draftSettingsDefaults";
import { useStore } from "../store";
import type {
  ProjectCheckedInConfig,
  ProjectId,
  ProjectSettingsResult,
  ThreadEnvMode,
} from "@t3tools/contracts";
import { type QueryClient, queryOptions, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { nonDefaultThreadEnvMode } from "@t3tools/shared/threadEnvMode";

import { projectSettingsQueryOptions } from "./projectSettingsQuery";
import {
  migrateLegacyClientSetting,
  pendingLegacyThreadEnvMode,
  readLegacyClientSetting,
} from "../hooks/useMigrateClientSettings";
import { ensureNativeApi } from "../nativeApi";
import { getWsConnectionState } from "../wsConnectionState";

const CHECKED_IN_PROJECT_CONFIG_STALE_TIME_MS = 5_000;

export const projectCheckedInConfigQueryOptions = (projectId: ProjectId) =>
  queryOptions({
    queryKey: ["projects", projectId, "checked-in-config"] as const,
    queryFn: () => ensureNativeApi().projects.getCheckedInConfig({ projectId }),
    staleTime: CHECKED_IN_PROJECT_CONFIG_STALE_TIME_MS,
  });

export interface ResolveProjectThreadEnvModeOptions {
  readonly requested?: ThreadEnvMode;
  readonly forceNonDefault?: boolean;
}

export function resolveCachedProjectThreadEnvMode(projectId: ProjectId): ThreadEnvMode {
  const global = cachedGlobalDraftSettings();
  const project = useStore.getState().projects.find((p) => p.id === projectId);
  return (
    global.projectSettingsOverrides[projectId]?.defaultThreadEnvMode ??
    project?.defaultEnvMode ??
    global.defaultThreadEnvMode
  );
}

type ThreadEnvModeSource = ProjectSettingsResult["sources"]["defaultThreadEnvMode"];

/**
 * Where the workspace default comes from without the server, in the server's
 * precedence order, or `null` when a checked-in file may set it but is not cached.
 */
export function cachedProjectThreadEnvModeSource(
  projectId: ProjectId,
  checkedIn: ProjectCheckedInConfig | undefined,
): ThreadEnvModeSource | null {
  const global = cachedGlobalDraftSettings();
  if (global.projectSettingsOverrides[projectId]?.defaultThreadEnvMode !== undefined)
    return "project";
  const project = useStore.getState().projects.find((p) => p.id === projectId);
  if (project?.defaultEnvMode) return "legacy-project";
  if (!checkedIn) return null;
  if (checkedIn.settings?.defaultThreadEnvMode !== undefined || checkedIn.defaultThreadEnvMode)
    return checkedIn.sourceFile ?? "f5.json";
  return "global";
}

export function prepareProjectThreadSettings(
  queryClient: QueryClient,
  projectId: ProjectId,
  options?: ResolveProjectThreadEnvModeOptions,
) {
  const query = projectSettingsQueryOptions(projectId);
  const cached = queryClient.getQueryData(query.queryKey);
  const checkedIn = queryClient.getQueryData(
    projectCheckedInConfigQueryOptions(projectId).queryKey,
  );
  const source =
    cached?.sources.defaultThreadEnvMode ?? cachedProjectThreadEnvModeSource(projectId, checkedIn);
  const fallbackMode =
    source === "f5.json" || source === "t3.json"
      ? (checkedIn?.settings?.defaultThreadEnvMode ?? checkedIn?.defaultThreadEnvMode)
      : undefined;
  const resolveMode = (result?: ProjectSettingsResult) => {
    const settings = result?.settings ?? cached?.settings ?? cachedGlobalDraftSettings();
    const envMode =
      options?.requested ??
      pendingLegacyThreadEnvMode(settings, result?.sources.defaultThreadEnvMode ?? source) ??
      result?.settings.defaultThreadEnvMode ??
      cached?.settings.defaultThreadEnvMode ??
      fallbackMode ??
      resolveCachedProjectThreadEnvMode(projectId);
    return options?.forceNonDefault ? nonDefaultThreadEnvMode(envMode) : envMode;
  };
  const readSettings = async () => {
    const migrating = readLegacyClientSetting() !== undefined;
    if (migrating) {
      await migrateLegacyClientSetting().catch(() => undefined);
      // A request started before migration can still hold the old default.
      await queryClient.cancelQueries({ queryKey: query.queryKey });
    }
    return queryClient
      .fetchQuery(migrating ? { ...query, staleTime: 0 } : query)
      .catch(() => undefined);
  };
  return {
    cached,
    resolveMode,
    readSettings: () => (getWsConnectionState().phase === "connected" ? readSettings() : null),
  };
}

export async function resolveProjectThreadEnvMode(
  queryClient: QueryClient,
  projectId: ProjectId,
  options?: ResolveProjectThreadEnvModeOptions,
): Promise<ThreadEnvMode> {
  const settings = prepareProjectThreadSettings(queryClient, projectId, options);
  return settings.resolveMode(
    options?.requested ? undefined : ((await settings.readSettings()) ?? undefined),
  );
}

export function useProjectThreadEnvModeResolver() {
  const queryClient = useQueryClient();
  return useCallback(
    (projectId: ProjectId, options?: ResolveProjectThreadEnvModeOptions) =>
      resolveProjectThreadEnvMode(queryClient, projectId, options),
    [queryClient],
  );
}
