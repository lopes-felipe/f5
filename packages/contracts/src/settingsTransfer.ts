import { Schema } from "effect";

/**
 * Settings export, import and copy from another profile. A transfer carries only values that
 * differ from the defaults, so applying it changes "my changes" and nothing else.
 */
export const SETTINGS_TRANSFER_FORMAT = "f5-settings";
export const SETTINGS_TRANSFER_VERSION = 1;

/**
 * Never transferred: secrets and machine-specific or per-project data, plus UI state. Keys
 * matching `SETTINGS_TRANSFER_SENSITIVE_KEY_PATTERN` are left out as well.
 */
export const SETTINGS_TRANSFER_DENIED_KEYS: ReadonlySet<string> = new Set([
  // Credentials, endpoints and machine-bound configuration.
  "providerInstances",
  "textGenerators",
  "observability",
  "mobileAccess",
  // Enabling autonomous execution is a per-profile choice.
  "experimentalThreadOrchestrator",
  "environmentThemes",
  "environmentThemeSelection",
  "projectsRoot",
  // Per-project data.
  "projectSettingsOverrides",
  "claudeProjectSettings",
  // UI state and bookkeeping.
  "clientSettingMigrations",
  "onboardingLiteStatus",
  "recentModels",
  "prHubLastMergeMethods",
  "dismissedSettingsRecommendations",
]);

/** Secrets and machine paths by name: API keys, passwords, tokens, headers, APNs, paths. */
export const SETTINGS_TRANSFER_SENSITIVE_KEY_PATTERN =
  /key|password|secret|token|header|apns|path|directory/i;

export function isSettingsTransferKeyAllowed(key: string): boolean {
  return (
    !SETTINGS_TRANSFER_DENIED_KEYS.has(key) && !SETTINGS_TRANSFER_SENSITIVE_KEY_PATTERN.test(key)
  );
}

/**
 * The only server settings a transfer carries, explicitly listed so a new server field (or a
 * nested secret inside one) never travels by accident. The web registry test asserts this list
 * matches the server keys its Settings rows bind.
 */
export const SETTINGS_TRANSFER_SERVER_KEYS: ReadonlyArray<string> = [
  "enableAssistantStreaming",
  "htmlRenderInteractivity",
  "enableProviderUpdateChecks",
  "keepAwakeWhileAgentsWork",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "textGenerationModelSelection",
  "resumeActiveTurnsAfterRestart",
  "autoResumeUsageLimitedThreads",
  "usageBackgroundSampling",
  "enableClaudePromptSuggestions",
  "enableAgentBrowserAccess",
  "autoLinkShellCreatedMergeRequests",
  "removeAgentCreditsOnMerge",
  "worktreeSubmodules",
  "autoPullDefaultBranch",
  "prHubDefaultMergeMethod",
];

const SettingsTransferValues = Schema.Record(Schema.String, Schema.Unknown);

export const SettingsTransferPayload = Schema.Struct({
  format: Schema.Literal(SETTINGS_TRANSFER_FORMAT),
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  exportedAt: Schema.String,
  appVersion: Schema.String,
  /** Interface settings, kept in each profile's browser storage. */
  client: SettingsTransferValues,
  /** Settings the F5 server stores. */
  server: SettingsTransferValues,
});
export type SettingsTransferPayload = typeof SettingsTransferPayload.Type;

/** Another profile's transferable server settings that differ from the defaults. */
export interface ProfileSettingsTransfer {
  readonly server: Readonly<Record<string, unknown>>;
}
