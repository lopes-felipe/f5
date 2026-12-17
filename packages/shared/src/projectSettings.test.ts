import legacySettings from "./fixtures/server-settings-290d261c9.json";
import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProjectSettingsOverrides,
  ProjectSettingsResult,
  ServerSettings,
  ProviderInstanceId,
  ProviderDriverKind,
  WorktreeSubmodules,
} from "@t3tools/contracts";
import { parseCheckedInProjectFile } from "./checkedInProjectFile";
import {
  agentBrowserPolicyFromSettings,
  resolveProjectSettings,
  resolveWorktreeCleanupRules,
} from "./projectSettings";
import { applyServerSettingsPatch } from "./serverSettings";
import { RUNTIME_MODES_BY_AUTONOMY } from "./runtimeMode";
const id = ProjectId.makeUnsafe("project-test");
describe("agent browser policy", () => {
  it("drops saved host patterns that fail validation", () => {
    const policy = agentBrowserPolicyFromSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        enableAgentBrowserAccess: true,
        previewExternalHosts: ["example.com", "https://evil.test:8443/path", "*.docs.test", "a*b"],
      },
      undefined,
    );
    expect(policy.externalHosts).toEqual(["example.com", "*.docs.test"]);
  });
});

describe("project settings", () => {
  it("uses the narrower runtime mode and submodule policy for every pair of values", () => {
    for (const [rank, defaultRuntimeMode] of RUNTIME_MODES_BY_AUTONOMY.entries()) {
      for (const [requestedRank, requested] of RUNTIME_MODES_BY_AUTONOMY.entries()) {
        const result = resolveProjectSettings({
          projectId: id,
          global: { ...DEFAULT_SERVER_SETTINGS, defaultRuntimeMode },
          checkedIn: { defaultRuntimeMode: requested },
        });
        expect(result.settings.defaultRuntimeMode).toBe(
          requestedRank <= rank ? requested : defaultRuntimeMode,
        );
        expect(result.ignoredCheckedIn?.defaultRuntimeMode).toEqual(
          requestedRank > rank ? { requested, sourceFile: "f5.json" } : undefined,
        );
      }
    }
    for (const [rank, worktreeSubmodules] of WorktreeSubmodules.literals.entries()) {
      for (const [requestedRank, requested] of WorktreeSubmodules.literals.entries()) {
        const result = resolveProjectSettings({
          projectId: id,
          global: { ...DEFAULT_SERVER_SETTINGS, worktreeSubmodules },
          checkedIn: { worktreeSubmodules: requested },
          sourceFile: "t3.json",
        });
        expect(result.settings.worktreeSubmodules).toBe(
          requestedRank <= rank ? requested : worktreeSubmodules,
        );
        expect(result.ignoredCheckedIn?.worktreeSubmodules).toEqual(
          requestedRank > rank ? { requested, sourceFile: "t3.json" } : undefined,
        );
      }
    }
  });

  it("reports ignored capability settings through the wire schema and honors user overrides", () => {
    const checkedIn = {
      defaultRuntimeMode: "full-access",
      worktreeSubmodules: "none",
      enableAgentBrowserAccess: false,
      resumeActiveTurnsAfterRestart: true,
      autoResumeUsageLimitedThreads: true,
      textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
    } as const;
    for (const sourceFile of ["f5.json", "t3.json"] as const) {
      const result = resolveProjectSettings({
        projectId: id,
        global: {
          ...DEFAULT_SERVER_SETTINGS,
          defaultRuntimeMode: "approval-required",
          projectSettingsOverrides: {
            [id]: { defaultRuntimeMode: "auto", worktreeSubmodules: "recursive" },
          },
        },
        checkedIn,
        sourceFile,
      });
      expect(result.settings).toMatchObject({
        defaultRuntimeMode: "auto",
        worktreeSubmodules: "recursive",
      });
      const roundTrip = Schema.decodeUnknownSync(ProjectSettingsResult)(
        JSON.parse(JSON.stringify(result)),
      );
      expect(roundTrip.ignoredCheckedIn).toEqual({
        enableAgentBrowserAccess: { requested: false, sourceFile },
        resumeActiveTurnsAfterRestart: { requested: true, sourceFile },
        autoResumeUsageLimitedThreads: { requested: true, sourceFile },
        textGenerationModelSelection: {
          requested: checkedIn.textGenerationModelSelection,
          sourceFile,
        },
      });
    }
  });
  it("uses background computer control by default and honors project disablement", () => {
    const policy = agentBrowserPolicyFromSettings(DEFAULT_SERVER_SETTINGS, id);
    expect(policy.computerUse).toBe(true);
    expect(policy.computerUseExecutionMode).toBe("background");
    expect(
      agentBrowserPolicyFromSettings(
        applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          projectSettingsOverrides: { [id]: { enableAgentComputerUse: false } },
        }),
        id,
      ).computerUse,
    ).toBe(false);
  });
  it("persists global password masking without allowing project or checked-in overrides", () => {
    const global = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      computerUsePasswordMasking: "conservative",
    });
    expect(global.computerUsePasswordMasking).toBe("conservative");
    expect(agentBrowserPolicyFromSettings(global, id).computerUsePasswordMasking).toBe(
      "conservative",
    );
    expect(
      agentBrowserPolicyFromSettings(DEFAULT_SERVER_SETTINGS, id).computerUsePasswordMasking,
    ).toBe(DEFAULT_SERVER_SETTINGS.computerUsePasswordMasking);
    expect(
      resolveProjectSettings({
        projectId: id,
        global,
        checkedIn: Schema.decodeUnknownSync(ProjectSettingsOverrides)({
          computerUsePasswordMasking: "fast",
        }),
      }).settings.computerUsePasswordMasking,
    ).toBe("conservative");
  });
  it("ignores checked-in values for storage automation keys", () => {
    const result = resolveProjectSettings({
      projectId: id,
      checkedIn: {
        autoPullDefaultBranch: true,
        worktreeCleanup: {
          mode: "custom",
          rules: { afterDays: 1, onMerge: true, onDelete: true, unchanged: true, minIdleHours: 1 },
        },
      },
      sourceFile: "f5.json",
    });
    expect(result.settings.autoPullDefaultBranch).toBe(false);
    expect(result.settings.worktreeCleanup).toBeNull();
    expect(result.sources.autoPullDefaultBranch).toBe("default");
  });
  it("keeps settlement opt-in under user-owned global and project settings", () => {
    const checkedIn = {
      autoSettleOnPullRequestMerge: true,
      autoSettleAfterDays: 1,
      autoSettleKeepPullRequests: false,
    };
    const result = resolveProjectSettings({ projectId: id, checkedIn, sourceFile: "f5.json" });
    expect(result.settings.autoSettleOnPullRequestMerge).toBe(false);
    expect(result.settings.autoSettleAfterDays).toBeNull();
    expect(result.settings.autoSettleKeepPullRequests).toBe(true);
    const global = { ...DEFAULT_SERVER_SETTINGS, projectSettingsOverrides: { [id]: checkedIn } };
    const override = resolveProjectSettings({ projectId: id, checkedIn: {}, global });
    expect(override.settings.autoSettleAfterDays).toBe(1);
    expect(override.sources.autoSettleAfterDays).toBe("project");
  });
  it("recognizes an on-settle-only cleanup rule and honors the master opt-in", () => {
    const worktree = {
      afterDays: null,
      onMerge: false,
      onDelete: false,
      unchanged: false,
      minIdleHours: 24,
      onSettle: true,
    };
    expect(
      resolveWorktreeCleanupRules({
        ...DEFAULT_SERVER_SETTINGS,
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, enabled: true, worktree },
      }),
    ).toEqual(worktree);
    expect(
      resolveWorktreeCleanupRules({
        ...DEFAULT_SERVER_SETTINGS,
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, enabled: false, worktree },
      }),
    ).toBeNull();
  });

  it("never lets a checked-in file widen agent browser or computer reach", () => {
    const result = resolveProjectSettings({
      projectId: id,
      global: { ...DEFAULT_SERVER_SETTINGS, enableAgentComputerUse: false },
      checkedIn: {
        previewExternalHosts: ["*"],
        enableClaudeInChrome: true,
        enableAgentComputerUse: true,
      },
      sourceFile: "f5.json",
    });
    expect(result.settings.previewExternalHosts).toEqual([]);
    expect(result.settings.enableClaudeInChrome).toBe(false);
    expect(result.settings.enableAgentComputerUse).toBe(false);
    expect(result.sources.previewExternalHosts).toBe("global");
  });
  it("ignores checked-in computer disablement and execution mode under the new defaults", () => {
    const result = resolveProjectSettings({
      projectId: id,
      global: DEFAULT_SERVER_SETTINGS,
      checkedIn: Schema.decodeUnknownSync(ProjectSettingsOverrides)({
        enableAgentComputerUse: false,
        computerUseExecutionMode: "foreground",
      }),
      sourceFile: "f5.json",
    });
    expect(result.settings.enableAgentComputerUse).toBe(true);
    expect(result.settings.computerUseExecutionMode).toBe("background");
    expect(result.sources.enableAgentComputerUse).toBe("global");
  });
  it("resolves override, legacy, file, global and built-in defaults in order", () => {
    const global = { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" as const };
    expect(resolveProjectSettings({ projectId: id }).sources.defaultThreadEnvMode).toBe("default");
    expect(resolveProjectSettings({ projectId: id, global }).settings.defaultThreadEnvMode).toBe(
      "worktree",
    );
    const input = {
      global,
      projectId: id,
      checkedIn: { defaultThreadEnvMode: "local" as const },
      sourceFile: "t3.json" as const,
    };
    expect(resolveProjectSettings(input).sources.defaultThreadEnvMode).toBe("t3.json");
    expect(
      resolveProjectSettings({ ...input, legacyEnvMode: "worktree" }).settings.defaultThreadEnvMode,
    ).toBe("worktree");
    const scoped = applyServerSettingsPatch(global, {
      projectSettingsOverrides: {
        [id]: {
          defaultThreadEnvMode: "local",
          enableAssistantStreaming: false,
          prHubDefaultMergeMethod: null,
        },
      },
    });
    const result = resolveProjectSettings({ ...input, global: scoped, legacyEnvMode: "worktree" });
    expect(result.settings.defaultThreadEnvMode).toBe("local");
    expect(result.sources.defaultThreadEnvMode).toBe("project");
    expect(result.settings.prHubDefaultMergeMethod).toBeNull();
    expect(result.settings.enableAssistantStreaming).toBe(false);
    expect(result.sources.defaultRuntimeMode).toBe("global");
  });
  it("inherits unspecified writing fields across file and project patches", () => {
    const global = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWriting: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWriting,
        customInstructions: "Keep my instructions",
        branchNamePrefix: "team/",
        generatePrContent: false,
      },
    };
    const file = parseCheckedInProjectFile(
      JSON.stringify({ sourceControlWriting: { commitMessageStyle: "conventional" } }),
    );
    const settings = applyServerSettingsPatch(global, {
      projectSettingsOverrides: {
        [id]: { sourceControlWriting: { commitMessageIncludeBody: false } },
      },
    });
    expect(
      resolveProjectSettings({
        projectId: id,
        global: settings,
        checkedIn: file.settings ?? {},
        sourceFile: "f5.json",
      }).settings.sourceControlWriting,
    ).toMatchObject({
      customInstructions: "Keep my instructions",
      branchNamePrefix: "team/",
      generatePrContent: false,
      commitMessageStyle: "conventional",
      commitMessageIncludeBody: false,
    });
  });
  it("falls back from a disabled project text-generation account without changing its stored choice", () => {
    const global = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providers: { claudeAgent: { enabled: false } },
      projectSettingsOverrides: {
        [id]: {
          textGenerationModelSelection: {
            instanceId: "claudeAgent" as never,
            model: "claude-haiku-4-5",
          },
        },
      },
    });
    const resolved = resolveProjectSettings({ global, projectId: id });
    expect(resolved.settings.textGenerationModelSelection.instanceId).toBe("codex");
    expect(resolved.overrides.textGenerationModelSelection?.instanceId).toBe("claudeAgent");
  });
  it("replaces one project entry and resets without altering other projects", () => {
    const other = ProjectId.makeUnsafe("other");
    const initial = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [id]: { worktreeSubmodules: "none", defaultRuntimeMode: "approval-required" },
        [other]: { enableAssistantStreaming: true },
      },
    });
    const next = applyServerSettingsPatch(initial, {
      projectSettingsOverrides: { [id]: { defaultRuntimeMode: "full-access" } },
    });
    expect(next.projectSettingsOverrides[id]).toEqual({ defaultRuntimeMode: "full-access" });
    const reset = applyServerSettingsPatch(next, { projectSettingsOverrides: { [id]: null } });
    expect(reset.projectSettingsOverrides).toEqual({ [other]: { enableAssistantStreaming: true } });
  });
  it("decodes a synthetic settings document using the 290d261c9 schema", () => {
    const decoded = Schema.decodeUnknownSync(ServerSettings)(legacySettings);
    expect(decoded).toMatchObject({
      gitAuthorName: "Legacy User",
      defaultThreadEnvMode: "worktree",
      defaultRuntimeMode: "full-access",
      worktreeSubmodules: "recursive",
      projectSettingsOverrides: {},
      clientSettingMigrations: {},
      sourceControlWriting: legacySettings.sourceControlWriting,
      textGenerationModelSelection: legacySettings.textGenerationModelSelection,
    });
  });
});

it("keeps instance configuration while falling back to a project-enabled custom text generator", () => {
  const custom = ProviderInstanceId.make("custom-codex");
  const providerInstances = Object.fromEntries(
    Object.keys(DEFAULT_SERVER_SETTINGS.providers).map((driver) => [driver, { enabled: false }]),
  );
  const global = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [custom]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: false,
        config: { binaryPath: "/custom/codex", homePath: "/private/home" },
      },
    },
    projectSettingsOverrides: {
      [id]: { providerInstances: { ...providerInstances, [custom]: { enabled: true } } },
    },
  };
  const resolved = resolveProjectSettings({
    global,
    projectId: id,
    checkedIn: { providerInstances: { [custom]: { enabled: false } } },
  });
  expect(resolved.settings.textGenerationModelSelection.instanceId).toBe(custom);
  expect(resolved.settings.providerInstances[custom]?.config).toEqual(
    global.providerInstances[custom]?.config,
  );
  expect(resolved.settings.providerInstances[custom]?.enabled).toBe(true);
  expect(resolved.settings.providers.codex.enabled).toBe(false);
  expect(global.providerInstances[custom]?.enabled).toBe(false);
  expect(resolved.sources.providerInstances).toBe("project");
});
