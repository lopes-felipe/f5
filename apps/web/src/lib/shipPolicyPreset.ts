import type {
  ProjectId,
  ProjectSettingsOverrides,
  ServerSettingsPatch,
  ShipPolicyReviewPreset,
} from "@t3tools/contracts";
import { withShipPolicyOverride } from "@t3tools/shared/shipPolicy";
import type { QueryClient } from "@tanstack/react-query";

import { ensureNativeApi } from "../nativeApi";
import { projectSettingsQueryOptions } from "./projectSettingsQuery";

/**
 * The settings patch that stores `reviewPreset` as the project's auto-review preset. A project
 * patch replaces every known key of that project's entry, so the project's other overrides are
 * sent back unchanged, and only the preset field of its ship policy is set: mode, rounds and
 * exclusions keep following whatever they followed before.
 */
export function autoReviewPresetPatch(
  projectId: ProjectId,
  overrides: ProjectSettingsOverrides,
  reviewPreset: ShipPolicyReviewPreset,
): ServerSettingsPatch {
  return {
    projectSettingsOverrides: {
      [projectId]: withShipPolicyOverride(overrides, { reviewPreset }),
    },
  };
}

/** Store a Code Review setup as the project's auto-review preset. */
export async function saveAutoReviewPreset(
  client: QueryClient,
  projectId: ProjectId,
  reviewPreset: ShipPolicyReviewPreset,
): Promise<void> {
  // Read the overrides right before writing so a concurrent Settings save is not undone.
  const current = await client.fetchQuery({
    ...projectSettingsQueryOptions(projectId),
    staleTime: 0,
  });
  await ensureNativeApi().server.updateSettings(
    autoReviewPresetPatch(projectId, current.overrides, reviewPreset),
  );
  await client.invalidateQueries({ queryKey: ["server"] });
}
