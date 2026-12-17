import { parsePreviewHostPattern } from "./preview";
import { RUNTIME_MODES_BY_AUTONOMY } from "./runtimeMode";
import {
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationProvider,
} from "./serverSettings";
import {
  type WorktreeCleanupRules,
  DEFAULT_SERVER_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectId,
  type ProjectSettingsOverrides,
  type ProjectSettingsResult,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type ThreadEnvMode,
  WorktreeSubmodules,
} from "@t3tools/contracts";

const USER_ONLY_CAPABILITY_KEYS: ReadonlySet<ProjectScopedServerSettingKey> = new Set([
  "enableAgentBrowserAccess",
  "resumeActiveTurnsAfterRestart",
  "autoResumeUsageLimitedThreads",
  "textGenerationModelSelection",
]);

/**
 * Project-scoped keys that only the user can set (global or per-project
 * override). A checked-in `f5.json` must not opt a machine into automation
 * that removes worktrees or pulls branches.
 */
const USER_ONLY_PROJECT_SETTING_KEYS: ReadonlySet<ProjectScopedServerSettingKey> = new Set([
  ...USER_ONLY_CAPABILITY_KEYS,
  "providerInstances",
  "autoSettleOnPullRequestMerge",
  "autoSettleAfterDays",
  "autoSettleKeepPullRequests",
  "worktreeCleanup",
  "worktreeDisposablePaths",
  "autoPullDefaultBranch",
  // Capabilities that widen what an agent can reach must never come from a checked-in file.
  "previewExternalHosts",
  "enableClaudeInChrome",
  "enableCodexChrome",
  "enableAgentComputerUse",
  // A checked-in file must never enable scheduled upstream runs.
  "upstreamPorts",
  // Nor let agents push, open, review or merge PRs on the user's behalf.
  "shipPolicy",
]);

/** Resolve only the approved project-scoped keys. Explicit false and null are values. */
export function resolveProjectSettings(input: {
  global?: ServerSettings | undefined;
  projectId: ProjectId;
  legacyEnvMode?: ThreadEnvMode | null;
  checkedIn?: ProjectSettingsOverrides;
  sourceFile?: "f5.json" | "t3.json" | null;
}): ProjectSettingsResult {
  const global = input.global ?? DEFAULT_SERVER_SETTINGS;
  const overrides = Object.hasOwn(global.projectSettingsOverrides, input.projectId)
    ? global.projectSettingsOverrides[input.projectId]!
    : {};
  const settings = { ...global };
  const sources = {} as ProjectSettingsResult["sources"];
  const ignoredCheckedIn: NonNullable<ProjectSettingsResult["ignoredCheckedIn"]> = {};
  const sourceFile = input.sourceFile ?? "f5.json";
  for (const key of PROJECT_SCOPED_SERVER_SETTING_KEYS) {
    let value: unknown = global[key];
    let source: ProjectSettingsResult["sources"][typeof key] = input.global ? "global" : "default";
    const requested = input.checkedIn?.[key];
    if (requested !== undefined) {
      const widerRuntime =
        key === "defaultRuntimeMode" &&
        input.checkedIn?.defaultRuntimeMode !== undefined &&
        RUNTIME_MODES_BY_AUTONOMY.indexOf(input.checkedIn.defaultRuntimeMode) >
          RUNTIME_MODES_BY_AUTONOMY.indexOf(global.defaultRuntimeMode);
      const widerSubmodules =
        key === "worktreeSubmodules" &&
        input.checkedIn?.worktreeSubmodules !== undefined &&
        WorktreeSubmodules.literals.indexOf(input.checkedIn.worktreeSubmodules) >
          WorktreeSubmodules.literals.indexOf(global.worktreeSubmodules);
      if (widerRuntime || widerSubmodules || USER_ONLY_CAPABILITY_KEYS.has(key)) {
        if (overrides[key] === undefined)
          Object.assign(ignoredCheckedIn, { [key]: { requested, sourceFile } });
      } else if (!USER_ONLY_PROJECT_SETTING_KEYS.has(key)) {
        value =
          key === "sourceControlWriting"
            ? { ...global.sourceControlWriting, ...input.checkedIn?.sourceControlWriting }
            : requested;
        source = sourceFile;
      }
    }
    if (key === "defaultThreadEnvMode" && input.legacyEnvMode != null) {
      value = input.legacyEnvMode;
      source = "legacy-project";
    }
    if (overrides[key] !== undefined) {
      value =
        key === "sourceControlWriting"
          ? {
              ...(value as ServerSettings["sourceControlWriting"]),
              ...overrides.sourceControlWriting,
            }
          : key === "shipPolicy"
            ? { ...(value as ServerSettings["shipPolicy"]), ...overrides.shipPolicy }
            : overrides[key];
      source = "project";
    }
    if (key === "providerInstances") {
      // Never replace driver configuration with the narrow project policy map.
      const providerInstances = Object.fromEntries(
        Object.entries(global.providerInstances).map(([id, config]) => [
          id,
          {
            ...config,
            enabled: resolveProjectProviderInstanceEnabled(
              global,
              input.projectId,
              id as keyof typeof global.providerInstances,
            ),
          },
        ]),
      );
      const providers = Object.fromEntries(
        Object.entries(global.providers).map(([id, config]) => [
          id,
          {
            ...config,
            enabled: resolveProjectProviderInstanceEnabled(
              global,
              input.projectId,
              id as keyof typeof global.providerInstances,
            ),
          },
        ]),
      );
      Object.assign(settings, { providerInstances, providers });
    } else Object.assign(settings, { [key]: value });
    Object.assign(sources, { [key]: source });
  }
  return {
    settings: resolveTextGenerationProvider(settings),
    sources,
    overrides,
    ...(Object.keys(ignoredCheckedIn).length > 0 ? { ignoredCheckedIn } : {}),
  };
}

/**
 * Live agent browser/computer policy for one project. Every flag is already ANDed
 * with `enableAgentBrowserAccess`, so callers never re-check the master switch.
 */
export interface AgentBrowserPolicy {
  readonly previewAutomation: boolean;
  readonly externalHosts: ReadonlyArray<string>;
  readonly claudeInChrome: boolean;
  /** Codex Chrome through F5's integration proxy. */
  readonly codexChrome: boolean;
  readonly computerUse: boolean;
  /**
   * Global preference; missing means foreground. Background still needs every peer's
   * capability at invocation.
   */
  readonly computerUseExecutionMode?: "foreground" | "background";
  readonly computerUsePasswordMasking?: "fast" | "conservative";
}

export const DISABLED_AGENT_BROWSER_POLICY: AgentBrowserPolicy = {
  previewAutomation: false,
  externalHosts: [],
  claudeInChrome: false,
  codexChrome: false,
  computerUse: false,
  computerUseExecutionMode: "foreground",
  computerUsePasswordMasking: DEFAULT_SERVER_SETTINGS.computerUsePasswordMasking,
};

/** User overrides for the project win over global settings; checked-in files never apply. */
export function agentBrowserPolicyFromSettings(
  settings: ServerSettings,
  projectId: string | undefined,
): AgentBrowserPolicy {
  const overrides =
    projectId !== undefined ? settings.projectSettingsOverrides[projectId as ProjectId] : undefined;
  const enabled = overrides?.enableAgentBrowserAccess ?? settings.enableAgentBrowserAccess;
  if (!enabled) return DISABLED_AGENT_BROWSER_POLICY;
  return {
    previewAutomation: true,
    // Saved values bypass the editor's validation (files, older builds); a malformed entry
    // is dropped so it can never widen reach.
    externalHosts: (overrides?.previewExternalHosts ?? settings.previewExternalHosts).filter(
      (pattern) => parsePreviewHostPattern(pattern).ok,
    ),
    claudeInChrome: overrides?.enableClaudeInChrome ?? settings.enableClaudeInChrome,
    codexChrome: overrides?.enableCodexChrome ?? settings.enableCodexChrome,
    computerUse: overrides?.enableAgentComputerUse ?? settings.enableAgentComputerUse,
    // No project override: the execution mode is a machine-wide choice.
    computerUseExecutionMode:
      settings.computerUseExecutionMode ?? DEFAULT_SERVER_SETTINGS.computerUseExecutionMode,
    computerUsePasswordMasking:
      settings.computerUsePasswordMasking ?? DEFAULT_SERVER_SETTINGS.computerUsePasswordMasking,
  };
}

/**
 * The worktree cleanup rules in effect for already project-resolved settings,
 * or null when automatic cleanup is off for that project.
 */
export function resolveWorktreeCleanupRules(settings: ServerSettings): WorktreeCleanupRules | null {
  if (!settings.storageCleanup.enabled) return null;
  const policy = settings.worktreeCleanup;
  const rules =
    policy?.mode === "off"
      ? null
      : policy?.mode === "custom"
        ? policy.rules
        : settings.storageCleanup.worktree;
  if (!rules) return null;
  return rules.afterDays !== null ||
    rules.onMerge ||
    rules.onDelete ||
    rules.unchanged ||
    rules.onSettle
    ? rules
    : null;
}
