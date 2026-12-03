import { useCallback } from "react";

import { isElectron } from "../../env";
import type { UnifiedWebSettings } from "../../hooks/useSettings";
import { useServerCapability } from "../../protocolState";
import type { SettingsItemDescriptor } from "./settingsSearch";

/**
 * Whether an item's row renders on this server. Shared by Settings search and the command
 * palette, so the palette never lists (or toggles) a setting Settings hides.
 */
export function useSettingsItemVisibility(): (
  item: Pick<SettingsItemDescriptor, "id" | "category">,
) => boolean {
  const composerRedesign = useServerCapability("composer-redesign");
  const resourceUsage = useServerCapability("resource-usage");
  const resourceControls = useServerCapability("resource-controls");
  const remoteEnvironments = useServerCapability("remote-environments");
  return useCallback(
    (item) => {
      if (item.id === "conversation.composer-collapse") return composerRedesign;
      if (item.category === "environments") return remoteEnvironments;
      if (item.id === "performance.controls") return resourceUsage && resourceControls;
      // Performance items keep their ids after moving to System status and Agents.
      if (item.id.startsWith("performance.") && item.id !== "performance.server-health")
        return resourceUsage;
      return true;
    },
    [composerRedesign, remoteEnvironments, resourceUsage, resourceControls],
  );
}

/**
 * Switches Settings renders disabled until a prerequisite holds. The palette opens these
 * in Settings instead of toggling them while the prerequisite is unmet.
 */
const TOGGLE_PREREQUISITES: Readonly<Record<string, (settings: UnifiedWebSettings) => boolean>> = {
  "conversation.command-expand": (settings) => settings.showAgentCommandTranscripts,
  "conversation.mcp-expand": (settings) => settings.expandMcpToolCalls,
  "conversation.running-thread-sync": () => isElectron,
};

export function settingToggleAvailable(itemId: string, settings: UnifiedWebSettings): boolean {
  return TOGGLE_PREREQUISITES[itemId]?.(settings) ?? true;
}
