import { mutationOptions, queryOptions } from "@tanstack/react-query";
import {
  WS_METHODS,
  type ProviderStartOptions,
  type ResourceUsage,
  type ResourceUsageInput,
  type ServerConfig,
} from "@t3tools/contracts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ensureNativeApi } from "~/nativeApi";
import { useWsConnectionState } from "../wsConnectionState";

export const serverQueryKeys = {
  all: ["server"] as const,
  config: () => ["server", "config"] as const,
  health: () => ["server", "health"] as const,
  doctorReport: () => ["server", "doctorReport"] as const,
};

/**
 * Read on demand when the Performance panel opens and
 * when Refresh is pressed. Never on a timer or on window focus.
 */
export function serverHealthQueryOptions() {
  return queryOptions({
    queryKey: serverQueryKeys.health(),
    queryFn: () => ensureNativeApi().server.getHealth(),
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}

const subscribeVisibility = (notify: () => void) => {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
};
export const useDocumentVisible = () =>
  useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState === "visible",
    () => false,
  );

export function serverResourceSummaryQueryOptions(enabled: boolean) {
  return queryOptions({
    queryKey: ["server", "resources", "summary"],
    queryFn: ({ signal }) =>
      ensureNativeApi().server.getResourceUsage?.(
        { view: "summary" },
        { signal, priority: "background" },
      ) ?? null,
    enabled,
    refetchInterval: 30_000,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

const resourceIntervals = { live: 2_000, processes: 5_000, history: 15_000 };
type WatchedView = keyof typeof resourceIntervals;
type ViewState = {
  readonly usage: ResourceUsage;
  readonly connection: string | null;
  readonly receivedAt: number;
};

export function useResourceView(view: WatchedView, enabled: boolean) {
  const [state, setState] = useState<ViewState>();
  const [failed, setFailed] = useState(false);
  const previous = useRef<ViewState>(undefined);
  const { phase, connectedAt } = useWsConnectionState();

  useEffect(() => {
    if (!enabled || phase !== "connected") return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lastBeforeResume = previous.current?.usage.recent?.at(-1)?.at;
    let breakPending = previous.current !== undefined;
    const poll = async () => {
      const request = ensureNativeApi().server.getResourceUsage;
      if (!request || controller.signal.aborted) return;
      const cached = previous.current;
      const prior = cached?.connection === connectedAt ? cached.usage : undefined;
      const lastSample = prior?.recent?.at(-1)?.at;
      const input: ResourceUsageInput =
        view === "live"
          ? { view, watch: true, ...(lastSample ? { sinceAt: lastSample } : {}) }
          : { view };
      try {
        const next = await request(input, { signal: controller.signal, priority: "background" });
        if (controller.signal.aborted) return;
        if (view === "live") {
          const sameBackend = cached?.usage.backendIncarnation === next.backendIncarnation;
          const samples = new Map<string, NonNullable<ResourceUsage["recent"]>[number]>();
          const latest = next.recent?.at(-1)?.at ?? next.sampledAt ?? lastSample;
          const cutoff = latest ? Date.parse(latest) - 600_000 : -Infinity;
          for (const point of sameBackend ? (cached?.usage.recent ?? []) : []) {
            if (Date.parse(point.at) >= cutoff) samples.set(point.at, point);
          }
          for (const point of next.recent ?? []) {
            if (Date.parse(point.at) < cutoff || samples.has(point.at)) continue;
            if (breakPending && sameBackend && lastBeforeResume && point.at <= lastBeforeResume)
              continue;
            samples.set(point.at, breakPending ? { ...point, breakBefore: true } : point);
            breakPending = false;
          }
          if (prior?.sampleId === next.sampleId && !next.recent?.length) {
            setFailed(false);
            return;
          }
          const merged = [...samples.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-300);
          const entry = {
            usage: { ...next, recent: merged },
            connection: connectedAt,
            receivedAt: cached?.usage.sampleId === next.sampleId ? cached.receivedAt : Date.now(),
          };
          previous.current = entry;
          setState(entry);
        } else {
          const entry = { usage: next, connection: connectedAt, receivedAt: Date.now() };
          previous.current = entry;
          setState(entry);
        }
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => void poll(), resourceIntervals[view]);
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [view, enabled, phase, connectedAt]);
  return {
    data: state?.usage,
    failed,
    receivedAt: state?.receivedAt,
    connected: phase === "connected",
  };
}

/**
 * Runs only on explicit user action ("Run check") so opening Settings > General
 * never triggers database or filesystem diagnostics automatically.
 */
export function serverDoctorReportQueryOptions() {
  return queryOptions({
    queryKey: serverQueryKeys.doctorReport(),
    queryFn: () => ensureNativeApi().server.getDoctorReport(),
    enabled: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}

export function serverConfigQueryOptions(environmentId?: string) {
  const remote = environmentId && environmentId !== "local" ? environmentId : undefined;
  return queryOptions({
    queryKey: remote ? ([...serverQueryKeys.config(), remote] as const) : serverQueryKeys.config(),
    queryFn: async () => {
      if (remote) {
        const { phoneAccessTransport } = await import("../wsNativeApi");
        return phoneAccessTransport().request<ServerConfig>(WS_METHODS.serverGetConfig, {
          environmentId: remote,
        });
      }
      const api = ensureNativeApi();
      return api.server.getConfig();
    },
    staleTime: Infinity,
  });
}

// Selectors for `useQuery({ ...serverConfigQueryOptions(), select })`. Provider status
// pushes rewrite the whole config entry, so reading only the fields a component uses
// keeps it from re-rendering on unrelated updates.
const EMPTY_PROVIDERS: ServerConfig["providers"] = [];

export function selectServerProviders(config: ServerConfig): ServerConfig["providers"] {
  return config.providers ?? EMPTY_PROVIDERS;
}

/** Providers and settings: what model pickers and composer dispatch read. */
export function selectServerProvidersAndSettings(
  config: ServerConfig,
): Pick<ServerConfig, "providers" | "settings"> {
  return { providers: config.providers, settings: config.settings };
}

/** What file views read: the editors to open in and the keybindings. */
export function selectEditorsAndKeybindings(
  config: ServerConfig,
): Pick<ServerConfig, "availableEditors" | "keybindings"> {
  return { availableEditors: config.availableEditors, keybindings: config.keybindings };
}

export function selectServerConfigSettings(config: ServerConfig): ServerConfig["settings"] {
  return config.settings;
}

export function selectServerDiagnostics(config: ServerConfig): ServerConfig["diagnostics"] {
  return config.diagnostics;
}

export function selectServerKeybindings(config: ServerConfig): ServerConfig["keybindings"] {
  return config.keybindings;
}

export function validateHarnessesMutationOptions() {
  return mutationOptions({
    mutationKey: ["server", "validateHarnesses"] as const,
    mutationFn: async (input?: { providerOptions?: ProviderStartOptions }) => {
      const api = ensureNativeApi();
      const { results } = await api.server.validateHarnesses(input);
      return results;
    },
    retry: false,
  });
}
