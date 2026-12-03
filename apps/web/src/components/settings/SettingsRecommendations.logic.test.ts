import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";

import {
  buildSettingsRecommendations,
  CLEANUP_RECOMMENDATION_THRESHOLD_BYTES,
  type SettingsRecommendationInput,
} from "./SettingsRecommendations.logic";

const BASE: SettingsRecommendationInput = {
  providers: [],
  githubConnected: true,
  scheduledBackupsEnabled: true,
  automaticCleanupEnabled: true,
  reclaimableBytes: null,
  dismissed: [],
};

function provider(
  id: string,
  overrides: Partial<SettingsRecommendationInput["providers"][number]> = {},
): SettingsRecommendationInput["providers"][number] {
  return {
    instanceId: ProviderInstanceId.make(id),
    displayName: id === "codex" ? "Codex" : undefined,
    enabled: true,
    installed: true,
    auth: { status: "unauthenticated" },
    ...overrides,
  };
}

describe("buildSettingsRecommendations", () => {
  it("recommends nothing when everything is set up", () => {
    expect(buildSettingsRecommendations(BASE)).toEqual([]);
  });

  it("holds server-backed recommendations until the server config loads", () => {
    const input = {
      ...BASE,
      scheduledBackupsEnabled: false,
      automaticCleanupEnabled: false,
      reclaimableBytes: CLEANUP_RECOMMENDATION_THRESHOLD_BYTES + 1,
    };
    expect(buildSettingsRecommendations({ ...input, serverSettingsLoaded: false })).toEqual([]);
    expect(
      buildSettingsRecommendations({ ...input, serverSettingsLoaded: true }).map(({ id }) => id),
    ).toEqual(["scheduled-backups", "automatic-cleanup"]);
  });

  it("asks to sign in only to enabled, installed, signed-out instances", () => {
    const ids = buildSettingsRecommendations({
      ...BASE,
      providers: [
        provider("codex"),
        provider("claude_work", { auth: { status: "authenticated" } }),
        provider("cursor", { installed: false }),
        provider("grok", { enabled: false }),
        provider("opencode", { auth: { status: "unknown" } }),
      ],
    }).map((recommendation) => recommendation.id);
    expect(ids).toEqual(["provider-sign-in:codex"]);
  });

  it("suggests GitHub only once the account is known to be missing", () => {
    expect(buildSettingsRecommendations({ ...BASE, githubConnected: null })).toEqual([]);
    expect(
      buildSettingsRecommendations({ ...BASE, githubConnected: false }).map(({ item }) => item),
    ).toEqual(["accounts.github"]);
  });

  it("suggests backups while scheduled backups are off", () => {
    expect(buildSettingsRecommendations({ ...BASE, scheduledBackupsEnabled: false })[0]?.id).toBe(
      "scheduled-backups",
    );
  });

  it("suggests cleanup only above 5 GB reclaimable from a scan that already ran", () => {
    const off = { ...BASE, automaticCleanupEnabled: false };
    expect(buildSettingsRecommendations({ ...off, reclaimableBytes: null })).toEqual([]);
    expect(
      buildSettingsRecommendations({
        ...off,
        reclaimableBytes: CLEANUP_RECOMMENDATION_THRESHOLD_BYTES,
      }),
    ).toEqual([]);
    const [cleanup] = buildSettingsRecommendations({
      ...off,
      reclaimableBytes: 7 * 1024 ** 3,
    });
    expect(cleanup?.id).toBe("automatic-cleanup");
    expect(cleanup?.description).toContain("About 7 GB");
  });

  it("leaves out dismissed recommendations", () => {
    expect(
      buildSettingsRecommendations({
        ...BASE,
        scheduledBackupsEnabled: false,
        githubConnected: false,
        dismissed: ["scheduled-backups"],
      }).map(({ id }) => id),
    ).toEqual(["github-account"]);
  });
});
