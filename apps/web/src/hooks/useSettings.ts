import { projectSettingsQueryOptions } from "../lib/projectSettingsQuery";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { hashKey, replaceEqualDeep, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectSettingsResult,
  type ServerSettingsPatch,
  type ThreadEnvMode,
  type UnifiedSettings,
  type ProjectId,
} from "@t3tools/contracts";
import {
  pendingLegacyThreadEnvMode,
  readLegacyClientSetting,
  subscribePendingClientSettings,
} from "./useMigrateClientSettings";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";

import {
  AppSettingsSchema,
  type AppSettings,
  readAppSettingsSnapshot,
  subscribeAppSettings,
  updateAppSettings,
} from "../appSettings";
import { toastManager } from "../components/ui/toast";
import { serverConfigQueryOptions, serverQueryKeys } from "../lib/serverReactQuery";
import { ensureNativeApi } from "../nativeApi";
import {
  addPendingServerSettings,
  applyPendingServerSettings,
  type PendingServerSettingsPatch,
  readPendingServerSettings,
  removePendingServerSettings,
  subscribePendingServerSettings,
} from "./pendingServerSettings";

const APP_SETTINGS_KEYS = new Set(Object.keys(AppSettingsSchema.fields));
const SERVER_SETTINGS_KEYS = new Set(
  Object.keys(ServerSettings.fields).filter((key) => !APP_SETTINGS_KEYS.has(key)),
);
export type UnifiedWebSettings = UnifiedSettings & AppSettings;

const SERVER_SETTINGS_FIELD_KEYS = Object.keys(ServerSettings.fields) as ReadonlyArray<
  keyof ServerSettings
>;

/**
 * The merged settings restricted to server-schema keys. Pass it to `useSettings` when a
 * component needs `ServerSettings`: a write to a web-only setting keeps its identity.
 */
export function selectServerSettings(settings: UnifiedWebSettings): ServerSettings {
  const selected: Partial<Record<keyof ServerSettings, unknown>> = {};
  for (const key of SERVER_SETTINGS_FIELD_KEYS) selected[key] = settings[key];
  return selected as ServerSettings;
}

export function mergeSettings(
  appSettings: AppSettings,
  serverSettings?: ServerSettings,
): UnifiedWebSettings {
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    ...serverSettings,
    ...appSettings,
  } as UnifiedWebSettings;
}

export function splitSettingsPatch(patch: Partial<UnifiedWebSettings>): {
  serverPatch: ServerSettingsPatch;
  appPatch: Partial<AppSettings>;
} {
  const serverPatch: Record<string, unknown> = {};
  const appPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (APP_SETTINGS_KEYS.has(key)) {
      appPatch[key] = value;
    } else if (SERVER_SETTINGS_KEYS.has(key)) {
      serverPatch[key] = value;
    }
  }
  return {
    serverPatch: serverPatch as ServerSettingsPatch,
    appPatch: appPatch as Partial<AppSettings>,
  };
}

interface SettingsSources {
  readonly appSettings: AppSettings;
  readonly serverSettings: ServerSettings | undefined;
  readonly projectSettings: ProjectSettingsResult | undefined;
  readonly pendingThreadEnvMode: ThreadEnvMode | undefined;
  readonly pendingServerPatches: ReadonlyArray<PendingServerSettingsPatch>;
}

export function mergeSettingsSources(sources: SettingsSources): UnifiedWebSettings {
  const serverSettings =
    sources.pendingServerPatches.length > 0
      ? applyPendingServerSettings(
          sources.serverSettings ?? DEFAULT_SERVER_SETTINGS,
          sources.pendingServerPatches,
        )
      : sources.serverSettings;
  const merged = mergeSettings(sources.appSettings, serverSettings);
  if (sources.projectSettings) {
    for (const key of PROJECT_SCOPED_SERVER_SETTING_KEYS) {
      Object.assign(merged, { [key]: sources.projectSettings.settings[key] });
    }
  }
  // Show the default new threads actually get while its migration is pending.
  const pending =
    sources.serverSettings &&
    pendingLegacyThreadEnvMode(
      sources.projectSettings?.settings ?? sources.serverSettings,
      sources.projectSettings?.sources.defaultThreadEnvMode ?? "global",
      sources.pendingThreadEnvMode,
    );
  if (pending) Object.assign(merged, { defaultThreadEnvMode: pending });
  return merged;
}

/**
 * Merged web-local, server and project settings, narrowed by `selector`.
 * The selector runs against store snapshots before React decides to render,
 * so a component re-renders only when its selected value changes (compared
 * structurally, so object selections stay stable across unrelated writes).
 */
export function useSettings<T = UnifiedWebSettings>(
  selector?: (settings: UnifiedWebSettings) => T,
  projectId?: ProjectId,
): T {
  const queryClient = useQueryClient();
  // Observe both queries for fetching and garbage collection only; results
  // are read from the cache below so they do not re-render this component.
  useQuery({ ...serverConfigQueryOptions(), notifyOnChangeProps: [] });
  useQuery({
    ...projectSettingsQueryOptions(projectId ?? ("" as ProjectId)),
    enabled: !!projectId,
    notifyOnChangeProps: [],
  });
  const projectQueryHash = projectId
    ? hashKey(projectSettingsQueryOptions(projectId).queryKey)
    : null;

  const subscribe = useCallback(
    (listener: () => void) => {
      const configQueryHash = hashKey(serverQueryKeys.config());
      const unsubscribeAppSettings = subscribeAppSettings(listener);
      const unsubscribePending = subscribePendingClientSettings(listener);
      const unsubscribePendingServer = subscribePendingServerSettings(listener);
      const unsubscribeQueries = queryClient.getQueryCache().subscribe((event) => {
        const queryHash = event.query.queryHash;
        if (queryHash === configQueryHash || queryHash === projectQueryHash) listener();
      });
      return () => {
        unsubscribeAppSettings();
        unsubscribePending();
        unsubscribePendingServer();
        unsubscribeQueries();
      };
    },
    [projectQueryHash, queryClient],
  );

  // Memoizes on the source snapshots and the selector identity; inline
  // selectors re-run each render and structural sharing keeps the result.
  // The cache may also be written by a render React discards. That is
  // harmless: a value is only reused for the identical (merged, selector)
  // pair, and anything else is recomputed against it with `replaceEqualDeep`.
  const getSnapshot = useMemo(() => {
    let previous: { sources: SettingsSources; merged: UnifiedWebSettings } | null = null;
    let selected: { merged: UnifiedWebSettings; selector: unknown; value: T } | null = null;
    return (activeSelector: ((settings: UnifiedWebSettings) => T) | undefined): T => {
      const sources: SettingsSources = {
        appSettings: readAppSettingsSnapshot(),
        serverSettings: queryClient.getQueryData(serverConfigQueryOptions().queryKey)?.settings,
        projectSettings: projectId
          ? queryClient.getQueryData(projectSettingsQueryOptions(projectId).queryKey)
          : undefined,
        pendingThreadEnvMode: readLegacyClientSetting(),
        pendingServerPatches: readPendingServerSettings(),
      };
      if (
        !previous ||
        previous.sources.appSettings !== sources.appSettings ||
        previous.sources.serverSettings !== sources.serverSettings ||
        previous.sources.projectSettings !== sources.projectSettings ||
        previous.sources.pendingThreadEnvMode !== sources.pendingThreadEnvMode ||
        previous.sources.pendingServerPatches !== sources.pendingServerPatches
      ) {
        previous = { sources, merged: mergeSettingsSources(sources) };
      }
      const { merged } = previous;
      if (selected && selected.merged === merged && selected.selector === activeSelector) {
        return selected.value;
      }
      const next = activeSelector ? activeSelector(merged) : (merged as T);
      const value = selected ? replaceEqualDeep(selected.value, next) : next;
      selected = { merged, selector: activeSelector, value };
      return value;
    };
  }, [projectId, queryClient]);
  const getSelectedSnapshot = () => getSnapshot(selector);

  return useSyncExternalStore(subscribe, getSelectedSnapshot, getSelectedSnapshot);
}

export interface UpdateSettingsOptions {
  /**
   * Who reports a rejected server write. By default the hook shows an error toast and
   * the returned promise resolves, so fire-and-forget writes are safe. Pass false when
   * the caller reports the failure itself: the promise then rejects with the error.
   */
  readonly reportErrors?: boolean;
}

/**
 * Builds a server patch from the settings it applies to. `useUpdateSettings().updateServerSettingsWith`
 * calls it twice: once on the shown settings (pending writes included) for the immediate
 * value, and again when the write is sent, on the settings the server has acknowledged.
 * Full-replacement fields (maps such as `textGenerators`) built this way never carry an
 * earlier write that later failed.
 */
export type ServerSettingsEdit = (settings: ServerSettings) => ServerSettingsPatch;

function settingsErrorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Unknown error.";
}

/**
 * One write queue per query client, shared by every `useUpdateSettings` caller. Replies
 * replace the whole cached config, so they must land in the order the writes were sent:
 * separate queues let an older reply overwrite a newer one.
 */
const serverWriteQueues = new WeakMap<object, Promise<void>>();

function enqueueServerWrite(queryClient: object, run: () => Promise<void>): Promise<void> {
  const previous = serverWriteQueues.get(queryClient) ?? Promise.resolve();
  const write = previous.then(run);
  serverWriteQueues.set(
    queryClient,
    write.catch(() => undefined),
  );
  return write;
}

export function useUpdateSettings() {
  // Writes go straight to storage, so updating settings does not subscribe the caller.
  const queryClient = useQueryClient();

  const sendServerPatch = useCallback(
    async (
      shownPatch: ServerSettingsPatch,
      patchAtSend: () => ServerSettingsPatch,
      options: UpdateSettingsOptions,
    ) => {
      // Shown immediately; dropped once the reply is in the cache or the write fails.
      const pendingId = addPendingServerSettings(shownPatch);
      const update = enqueueServerWrite(queryClient, async () => {
        try {
          const settings = await ensureNativeApi().server.updateSettings(patchAtSend());
          let cached = false;
          queryClient.setQueryData(serverQueryKeys.config(), (existing) => {
            cached = existing !== undefined;
            return existing ? { ...existing, settings } : existing;
          });
          // Without a cached config the reply has nowhere to go; fetch it so the saved
          // value does not fall back to the default when the pending patch is dropped.
          if (!cached) void queryClient.invalidateQueries({ queryKey: serverQueryKeys.config() });
          void queryClient.invalidateQueries({ queryKey: ["server", "project-settings"] });
        } finally {
          removePendingServerSettings(pendingId);
        }
      });
      try {
        await update;
      } catch (error) {
        if (options.reportErrors === false) throw error;
        toastManager.add({
          type: "error",
          title: "Couldn't save setting",
          description: settingsErrorMessage(error),
        });
      }
    },
    [queryClient],
  );

  const updateSettings = useCallback(
    async (patch: Partial<UnifiedWebSettings>, options: UpdateSettingsOptions = {}) => {
      const { serverPatch, appPatch } = splitSettingsPatch(patch);
      if (Object.keys(appPatch).length > 0) {
        updateAppSettings(appPatch);
      }
      if (Object.keys(serverPatch).length > 0) {
        await sendServerPatch(serverPatch, () => serverPatch, options);
      }
    },
    [sendServerPatch],
  );

  /** For full-replacement fields: see `ServerSettingsEdit`. */
  const updateServerSettingsWith = useCallback(
    async (edit: ServerSettingsEdit, options: UpdateSettingsOptions = {}) => {
      const acknowledged = () =>
        queryClient.getQueryData<{ settings: ServerSettings }>(serverQueryKeys.config())
          ?.settings ?? DEFAULT_SERVER_SETTINGS;
      const shown = applyPendingServerSettings(acknowledged(), readPendingServerSettings());
      await sendServerPatch(edit(shown), () => edit(acknowledged()), options);
    },
    [queryClient, sendServerPatch],
  );

  return { updateSettings, updateServerSettingsWith } as const;
}
