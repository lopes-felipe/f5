import { WS_CHANNELS, WS_METHODS, type RemoteEnvironmentView } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { useServerCapability } from "./protocolState";
import { phoneAccessTransport } from "./wsNativeApi";
import { observeEnvironmentRows } from "./environmentConnections";

export async function remoteEnvironmentRequest<T>(method: string, input?: unknown) {
  return phoneAccessTransport().request<T>(method, input);
}

export function useRemoteEnvironments() {
  const enabled = useServerCapability("remote-environments");
  const [rows, setRows] = useState<readonly RemoteEnvironmentView[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let pushed = false;
    const transport = phoneAccessTransport();
    const unsubscribe = transport.subscribe(WS_CHANNELS.environmentsUpdated, (message) => {
      pushed = true;
      observeEnvironmentRows(message.data);
      setRows(message.data);
    });
    void transport.request<readonly RemoteEnvironmentView[]>(WS_METHODS.environmentsList).then(
      (result) => {
        if (active && !pushed) {
          observeEnvironmentRows(result);
          setRows(result);
        }
      },
      () => undefined,
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [enabled]);
  return { enabled, rows: enabled ? rows : [] };
}
