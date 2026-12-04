import type { ProjectId, ShipPolicyReviewPreset } from "@t3tools/contracts";
import type { QueryClient } from "@tanstack/react-query";

import { ensureNativeApi } from "../nativeApi";
import { projectSettingsQueryOptions } from "./projectSettingsQuery";

/**
 * Store a Code Review setup as the project's auto-review preset. A project override replaces the
 * whole ship policy, so the current effective policy is read first and only the preset changes.
 */
export async function saveAutoReviewPreset(
  client: QueryClient,
  projectId: ProjectId,
  reviewPreset: ShipPolicyReviewPreset,
): Promise<void> {
  const current = await client.fetchQuery({
    ...projectSettingsQueryOptions(projectId),
    staleTime: 0,
  });
  await ensureNativeApi().server.updateSettings({
    projectSettingsOverrides: {
      [projectId]: { shipPolicy: { ...current.settings.shipPolicy, reviewPreset } },
    },
  });
  await client.invalidateQueries({ queryKey: ["server"] });
}
