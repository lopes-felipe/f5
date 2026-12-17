import type { ProjectId, UpstreamPortsSettings } from "@t3tools/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { projectSettingsQueryOptions } from "../../lib/projectSettingsQuery";
import { invalidateUpstreamPorts } from "../../lib/upstreamPortsReactQuery";
import { useUpdateSettings } from "../../hooks/useSettings";
import { upstreamSettingsOverrides } from "./upstreamPage.logic";

export function useSaveUpstreamSettings(projectId: ProjectId | null) {
  const queryClient = useQueryClient();
  const { updateSettings } = useUpdateSettings();
  const projectSettings = useQuery({ ...projectSettingsQueryOptions(projectId ?? ("" as ProjectId)), enabled: projectId !== null });
  const [saving, setSaving] = useState(false);
  const save = async (patch: Partial<UpstreamPortsSettings>) => {
    const loaded = projectSettings.data;
    if (!loaded || !projectId) return;
    setSaving(true);
    try {
      // Rejects on failure, so callers keep reporting errors themselves. The hook already
      // refetches project settings, which is where this popover reads the saved ports.
      await updateSettings(
        { projectSettingsOverrides: { [projectId]: upstreamSettingsOverrides(loaded.overrides, loaded.settings.upstreamPorts, patch) } },
        { reportErrors: false },
      );
      await invalidateUpstreamPorts(queryClient);
    } finally { setSaving(false); }
  };
  return { save, saving, projectSettings };
}
