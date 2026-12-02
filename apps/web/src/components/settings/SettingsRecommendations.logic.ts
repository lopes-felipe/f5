import type { ServerProvider } from "@t3tools/contracts";

/** Reclaimable bytes above which "automatic cleanup is off" becomes a recommendation. */
export const CLEANUP_RECOMMENDATION_THRESHOLD_BYTES = 5 * 1024 ** 3;

export interface SettingsRecommendation {
  /** Stable id stored when the user dismisses it; one per provider instance where relevant. */
  readonly id: string;
  readonly title: string;
  readonly description: string;
  /** The settings item the recommendation links to. */
  readonly item: string;
  readonly action: string;
}

export interface SettingsRecommendationInput {
  readonly providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "displayName" | "enabled" | "installed" | "auth">
  >;
  /** null while unknown (still checking, or no desktop API). */
  readonly githubConnected: boolean | null;
  readonly scheduledBackupsEnabled: boolean;
  readonly automaticCleanupEnabled: boolean;
  /** From a storage scan that already ran; null when none is cached. */
  readonly reclaimableBytes: number | null;
  readonly dismissed: ReadonlyArray<string>;
}

/**
 * Only actionable items: each one links to the setting that resolves it and disappears
 * once that is done or the user dismisses it.
 */
export function buildSettingsRecommendations(
  input: SettingsRecommendationInput,
): SettingsRecommendation[] {
  const recommendations: SettingsRecommendation[] = [];
  for (const provider of input.providers) {
    if (!provider.enabled || !provider.installed || provider.auth.status !== "unauthenticated") {
      continue;
    }
    const name = provider.displayName ?? provider.instanceId;
    recommendations.push({
      id: `provider-sign-in:${provider.instanceId}`,
      title: `Sign in to ${name}`,
      description: `${name} is installed but not signed in, so threads on it cannot start.`,
      item: "providers.instances",
      action: "Open providers",
    });
  }
  if (input.githubConnected === false) {
    recommendations.push({
      id: "github-account",
      title: "Connect GitHub",
      description: "PR Hub, pull request links and review guides need a GitHub account.",
      item: "accounts.github",
      action: "Connect",
    });
  }
  if (!input.scheduledBackupsEnabled) {
    recommendations.push({
      id: "scheduled-backups",
      title: "Turn on scheduled backups",
      description: "F5 backs up conversations, attachments and settings on a schedule.",
      item: "storage.automation",
      action: "Set up backups",
    });
  }
  if (
    !input.automaticCleanupEnabled &&
    input.reclaimableBytes !== null &&
    input.reclaimableBytes > CLEANUP_RECOMMENDATION_THRESHOLD_BYTES
  ) {
    const gigabytes = Math.floor(input.reclaimableBytes / 1024 ** 3);
    recommendations.push({
      id: "automatic-cleanup",
      title: "Turn on automatic cleanup",
      description: `About ${gigabytes} GB could be freed. Automatic cleanup removes idle worktrees, old logs and previews on a schedule.`,
      item: "storage.automation",
      action: "Review cleanup",
    });
  }
  const dismissed = new Set(input.dismissed);
  return recommendations.filter((recommendation) => !dismissed.has(recommendation.id));
}
