import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import type { ServerConfig } from "@t3tools/contracts";

import { serverConfigQueryOptions } from "../lib/serverReactQuery";

function selectRetentionDays(config: ServerConfig): number | null | undefined {
  return config.settings?.storageCleanup.previewArtifactRetentionDays;
}

/**
 * Pushes `storageCleanup.previewArtifactRetentionDays` to the desktop preview
 * artifact store. Waits for the server settings to load: sending the default
 * first would expire artifacts a longer configured retention still keeps.
 */
export function usePreviewArtifactRetentionSync(): void {
  const { data: days } = useQuery({ ...serverConfigQueryOptions(), select: selectRetentionDays });
  const sentRef = useRef<number | null | undefined>(undefined);

  useEffect(() => {
    if (days === undefined || sentRef.current === days) return;
    const setRetention = window.desktopBridge?.preview?.setArtifactRetention;
    if (!setRetention) return;
    sentRef.current = days;
    void setRetention(days).catch((error: unknown) => {
      sentRef.current = undefined;
      console.warn("Could not apply preview artifact retention", error);
    });
  }, [days]);
}
