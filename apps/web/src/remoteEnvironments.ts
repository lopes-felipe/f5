import { WS_METHODS, type RemoteEnvironmentView } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";
import { useServerCapability } from "./protocolState";
import { phoneAccessTransport } from "./wsNativeApi";
import {
  getObservedEnvironmentRows,
  observeEnvironmentRows,
  subscribeEnvironmentRows,
} from "./environmentConnections";

let loading: Promise<void> | undefined;

export async function remoteEnvironmentRequest<T>(method: string, input?: unknown) {
  return phoneAccessTransport().request<T>(method, input);
}

export function useRemoteEnvironments() {
  const enabled = useServerCapability("remote-environments");
  const rows = useSyncExternalStore(subscribeEnvironmentRows, getObservedEnvironmentRows);
  useEffect(() => {
    if (!enabled || loading) return;
    const before = getObservedEnvironmentRows();
    loading = phoneAccessTransport()
      .request<readonly RemoteEnvironmentView[]>(WS_METHODS.environmentsList)
      .then(
        (result) => {
          if (getObservedEnvironmentRows() === before) observeEnvironmentRows(result);
        },
        () => undefined,
      )
      .finally(() => {
        loading = undefined;
      });
  }, [enabled]);
  return { enabled, rows: enabled ? rows : [] };
}
