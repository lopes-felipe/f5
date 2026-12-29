import { DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import {
  AppSettingsSchema,
  CLAUDE_SUBAGENT_MODEL_INHERIT,
  DEFAULT_TIMESTAMP_FORMAT,
  DISPLAY_PROFILE_KEYS,
  DISPLAY_PROFILE_NAMES,
  DISPLAY_PROFILE_PRESETS,
  GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_DEFAULT,
  GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_ENABLED_MIN,
  WORKSPACE_FILE_TREE_ENTRY_LIMIT_DEFAULT,
  WORKSPACE_FILE_TREE_ENTRY_LIMIT_MAX,
  WORKSPACE_FILE_TREE_ENTRY_LIMIT_MIN,
  displayProfilePatchFor,
  getDisplayProfile,
  getClaudeProjectSettings,
  getAppModelOptions,
  getSlashModelOptions,
  MAX_CUSTOM_MODEL_LENGTH,
  normalizeFavoriteModels,
  normalizeCustomModelSlugs,
  parsePersistedAppSettings,
  type AppSettings,
  type DisplayProfileKey,
  resolveAuxiliaryAppModelSelection,
  resolveAppModelSelection,
  resolveThreadTitleModel,
} from "./appSettings";

const _displayProfileKeyTypecheck: Pick<AppSettings, DisplayProfileKey> =
  parsePersistedAppSettings(null);
void _displayProfileKeyTypecheck;

it("keeps proactive panels off for old profiles and persists an opt-in", () => {
  expect(parsePersistedAppSettings(null).proactivePanelsEnabled).toBe(false);
  expect(
    parsePersistedAppSettings(JSON.stringify({ proactivePanelsEnabled: true }))
      .proactivePanelsEnabled,
  ).toBe(true);
});

it("keeps background running-thread sync off until opted in", () => {
  expect(parsePersistedAppSettings(null).keepRunningThreadsSynced).toBe(false);
  expect(
    parsePersistedAppSettings(JSON.stringify({ keepRunningThreadsSynced: true }))
      .keepRunningThreadsSynced,
  ).toBe(true);
});

function toggledProfileValue(
  settings: AppSettings,
  key: DisplayProfileKey,
): AppSettings[DisplayProfileKey] {
  if (key === "runtimeWarningVisibility") {
    return settings.runtimeWarningVisibility === "hidden" ? "full" : "hidden";
  }
  return !settings[key];
}

describe("parsePersistedAppSettings", () => {
  it("keeps favorite presets with and without a pinned effort", () => {
    const favorites = [
      { provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" },
      { provider: "claudeAgent", model: "claude-opus-5-5", effort: "xhigh" },
      { provider: "codex", model: "gpt-5.5" },
    ];
    const parsed = parsePersistedAppSettings(JSON.stringify({ favorites }));
    expect(parsed.favorites).toEqual(favorites);
    expect(parsePersistedAppSettings(JSON.stringify(parsed)).favorites).toEqual(favorites);
  });

  it("defaults recent models to empty and keeps stored ones", () => {
    expect(parsePersistedAppSettings(null).recentModels).toEqual([]);
    expect(parsePersistedAppSettings(JSON.stringify({ themeId: "f5-black" })).recentModels).toEqual(
      [],
    );
    const recentModels = [
      { provider: "codex", model: "gpt-5.5" },
      { provider: "claudeAgent", model: "claude-opus-5-5" },
    ];
    expect(parsePersistedAppSettings(JSON.stringify({ recentModels })).recentModels).toEqual(
      recentModels,
    );
  });

  it("defaults the browser's app icon to Lines and keeps a known choice", () => {
    expect(parsePersistedAppSettings(null).appIcon).toBe("lines");
    expect(parsePersistedAppSettings(JSON.stringify({ appIcon: "classic" })).appIcon).toBe(
      "classic",
    );
    expect(parsePersistedAppSettings(JSON.stringify({ appIcon: "retired" })).appIcon).toBe("lines");
  });

  it("defaults timeline following to smooth and keeps an instant choice", () => {
    expect(parsePersistedAppSettings(null).timelineFollowMotion).toBe("smooth");
    expect(
      parsePersistedAppSettings(JSON.stringify({ themeId: "f5-black" })).timelineFollowMotion,
    ).toBe("smooth");
    expect(
      parsePersistedAppSettings(JSON.stringify({ timelineFollowMotion: "instant" }))
        .timelineFollowMotion,
    ).toBe("instant");
    // An unknown value falls back on its own and keeps every other setting.
    const unknown = parsePersistedAppSettings(
      JSON.stringify({ timelineFollowMotion: "future", toastPosition: "bottom-right" }),
    );
    expect(unknown.timelineFollowMotion).toBe("smooth");
    expect(unknown.toastPosition).toBe("bottom-right");
  });

  it("defaults and preserves local palette selections and opaque invalid theme sources", () => {
    expect(parsePersistedAppSettings(null).themeId).toBe("f5-black");
    const customThemes = [{ version: 99, raw: "keep me" }];
    const parsed = parsePersistedAppSettings(
      JSON.stringify({ themeId: "custom-local", customThemes }),
    );
    expect(parsed.themeId).toBe("custom-local");
    expect(parsed.customThemes).toEqual(customThemes);
  });

  it("falls back to the default idle-fold age without resetting other settings", () => {
    for (const stored of [5, "7", null]) {
      const parsed = parsePersistedAppSettings(
        JSON.stringify({ themeId: "custom-local", sidebarOlderThreadDays: stored }),
      );
      expect(parsed.sidebarOlderThreadDays).toBe(7);
      expect(parsed.themeId).toBe("custom-local");
    }
    expect(
      parsePersistedAppSettings(JSON.stringify({ sidebarOlderThreadDays: 0 }))
        .sidebarOlderThreadDays,
    ).toBe(0);
  });

  it("migrates the former implicit blue default to black only once", () => {
    expect(parsePersistedAppSettings(JSON.stringify({ themeId: "f5-default" })).themeId).toBe(
      "f5-black",
    );
    expect(
      parsePersistedAppSettings(JSON.stringify({ themeId: "f5-default", themePaletteVersion: 2 }))
        .themeId,
    ).toBe("f5-default");
  });

  it("defaults and normalizes client-local appearance settings", () => {
    const defaults = parsePersistedAppSettings(null);
    expect(defaults).toMatchObject({
      uiFontFamily: "",
      uiFontSize: 16,
      chatFontFamily: "",
      chatFontSize: 14,
      monoFontFamily: "",
      terminalFontSize: 12,
    });

    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        uiFontFamily: " Inter ",
        uiFontSize: "19",
        chatFontFamily: "Arial; color: red",
        chatFontSize: 100,
        monoFontFamily: " JetBrains Mono, Consolas ",
        terminalFontSize: 2,
      }),
    );
    expect(parsed).toMatchObject({
      uiFontFamily: "Inter",
      uiFontSize: 19,
      chatFontFamily: "",
      chatFontSize: 20,
      monoFontFamily: "JetBrains Mono, Consolas",
      terminalFontSize: 8,
    });
  });

  it("defaults git status auto-refresh to the default interval", () => {
    const parsed = parsePersistedAppSettings(null);
    expect(parsed.gitStatusAutoRefreshIntervalSeconds).toBe(
      GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_DEFAULT,
    );
  });

  it("defaults thread status notifications to true", () => {
    expect(parsePersistedAppSettings(null).enableThreadStatusNotifications).toBe(true);
  });

  it("defaults PR attention notifications to true", () => {
    expect(parsePersistedAppSettings(null).enablePrAttentionNotifications).toBe(true);
  });

  it("leaves assistant streaming to server settings", () => {
    expect(parsePersistedAppSettings(null)).not.toHaveProperty("enableAssistantStreaming");
  });

  it("defaults workflow threads to collapsed in the sidebar", () => {
    expect(parsePersistedAppSettings(null).expandWorkflowThreadsByDefault).toBe(false);
  });

  it("defaults agent command transcripts to true", () => {
    expect(parsePersistedAppSettings(null).showAgentCommandTranscripts).toBe(true);
  });

  it("defaults always-expanded command transcripts to false", () => {
    expect(parsePersistedAppSettings(null).alwaysExpandAgentCommandTranscripts).toBe(false);
  });

  it("defaults MCP tool call expansion to true", () => {
    expect(parsePersistedAppSettings(null).expandMcpToolCalls).toBe(true);
  });

  it("defaults MCP tool call cards to collapsed", () => {
    expect(parsePersistedAppSettings(null).expandMcpToolCallCardsByDefault).toBe(false);
  });

  it("defaults reasoning expansion to false", () => {
    expect(parsePersistedAppSettings(null).showReasoningExpanded).toBe(false);
  });

  it("defaults inline file-change diffs to on", () => {
    expect(parsePersistedAppSettings(null).showFileChangeDiffsInline).toBe(true);
  });

  it("defaults diff workflow settings", () => {
    const parsed = parsePersistedAppSettings(null);
    expect(parsed.diffIgnoreWhitespace).toBe(false);
    expect(parsed.diffWordWrap).toBe(false);
    expect(parsed.mathRenderingEnabled).toBe(false);
  });

  it("clamps persisted sidebar thread preview count", () => {
    expect(
      parsePersistedAppSettings(JSON.stringify({ sidebarThreadPreviewCount: 99 }))
        .sidebarThreadPreviewCount,
    ).toBe(15);
    expect(
      parsePersistedAppSettings(JSON.stringify({ sidebarThreadPreviewCount: 0 }))
        .sidebarThreadPreviewCount,
    ).toBe(1);
    expect(
      parsePersistedAppSettings(JSON.stringify({ sidebarThreadPreviewCount: "6" }))
        .sidebarThreadPreviewCount,
    ).toBe(6);
    expect(
      parsePersistedAppSettings(JSON.stringify({ sidebarThreadPreviewCount: "nope" }))
        .sidebarThreadPreviewCount,
    ).toBe(6);
  });

  it("defaults runtime warning visibility to summarized", () => {
    expect(parsePersistedAppSettings(null).runtimeWarningVisibility).toBe("summarized");
  });

  it("defaults work logs to essential activity", () => {
    expect(parsePersistedAppSettings(null).workLogMode).toBe("essential");
  });

  it("restores persisted work log preferences and drops removed settings", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        workLogMode: "diagnostics",
        // Removed: each thread picks its own work log filter, and the composer always
        // collapses while scrolling.
        workLogFilter: "hooks",
        composerCollapseOnScroll: false,
      }),
    );
    expect(parsed.workLogMode).toBe("diagnostics");
    expect(parsed).not.toHaveProperty("workLogFilter");
    expect(parsed).not.toHaveProperty("composerCollapseOnScroll");
  });

  it("defaults provider runtime metadata visibility to false", () => {
    expect(parsePersistedAppSettings(null).showProviderRuntimeMetadata).toBe(false);
  });

  it("defaults the compact chat layout to on, including for settings saved before it", () => {
    expect(parsePersistedAppSettings(null).compactChatLayout).toBe(true);
    expect(
      parsePersistedAppSettings(JSON.stringify({ showProviderRuntimeMetadata: true }))
        .compactChatLayout,
    ).toBe(true);
    expect(
      parsePersistedAppSettings(JSON.stringify({ compactChatLayout: false })).compactChatLayout,
    ).toBe(false);
  });

  it("defaults onboarding lite status to eligible", () => {
    expect(parsePersistedAppSettings(null).onboardingLiteStatus).toBe("eligible");
  });

  it("defaults file-link panel navigation to true", () => {
    expect(parsePersistedAppSettings(null).openFileLinksInPanel).toBe(true);
  });

  it("defaults the workspace file tree entry limit", () => {
    expect(parsePersistedAppSettings(null).workspaceFileTreeEntryLimit).toBe(
      WORKSPACE_FILE_TREE_ENTRY_LIMIT_DEFAULT,
    );
  });

  it("clamps persisted workspace file tree entry limits", () => {
    expect(
      parsePersistedAppSettings(JSON.stringify({ workspaceFileTreeEntryLimit: 99 }))
        .workspaceFileTreeEntryLimit,
    ).toBe(WORKSPACE_FILE_TREE_ENTRY_LIMIT_MIN);
    expect(
      parsePersistedAppSettings(JSON.stringify({ workspaceFileTreeEntryLimit: 999_999 }))
        .workspaceFileTreeEntryLimit,
    ).toBe(WORKSPACE_FILE_TREE_ENTRY_LIMIT_MAX);
    expect(
      parsePersistedAppSettings(JSON.stringify({ workspaceFileTreeEntryLimit: "10000" }))
        .workspaceFileTreeEntryLimit,
    ).toBe(10_000);
    expect(
      parsePersistedAppSettings(JSON.stringify({ workspaceFileTreeEntryLimit: "nope" }))
        .workspaceFileTreeEntryLimit,
    ).toBe(WORKSPACE_FILE_TREE_ENTRY_LIMIT_DEFAULT);
  });

  it("defaults task sidebar auto-open to false", () => {
    expect(parsePersistedAppSettings(null).tasksPanelAutoOpen).toBe(false);
  });

  it("defaults favorite models to an empty list", () => {
    expect(parsePersistedAppSettings(null).favoriteModels).toEqual([]);
  });

  it("defaults provider update advisory dismissals to an empty record", () => {
    expect(parsePersistedAppSettings(null).dismissedProviderUpdateAdvisories).toEqual({});
  });

  it("restores persisted provider update advisory dismissals", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        dismissedProviderUpdateAdvisories: {
          codex: "1.2.3",
          codex_work: "2.0.0",
        },
      }),
    );

    expect(parsed.dismissedProviderUpdateAdvisories).toEqual({
      codex: "1.2.3",
      codex_work: "2.0.0",
    });
  });

  it("decodes stored settings that predate favorite models without losing other settings", () => {
    const persisted: Record<string, unknown> = {
      ...parsePersistedAppSettings(null),
      codexBinaryPath: "/opt/t3/bin/codex",
      showAgentCommandTranscripts: false,
    };
    delete persisted.favoriteModels;
    delete persisted.workLogMode;
    delete persisted.workLogFilter;

    const decoded = Schema.decodeSync(Schema.fromJsonString(AppSettingsSchema))(
      JSON.stringify(persisted),
    );

    expect(decoded.favoriteModels).toEqual([]);
    expect(decoded.workLogMode).toBe("essential");
    expect(decoded.codexBinaryPath).toBe("/opt/t3/bin/codex");
    expect(decoded.showAgentCommandTranscripts).toBe(false);
  });

  it("normalizes persisted favorite models by provider and slug", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        favoriteModels: [
          { providerKind: "codex", modelId: " gpt-5.3 " },
          { providerKind: "codex", modelId: "gpt-5.3-codex" },
          { providerKind: "claudeAgent", modelId: " sonnet-4.6 " },
          { providerKind: "claudeAgent", modelId: "" },
          { providerKind: "cursor", modelId: "gpt-5.3-codex" },
          null,
        ],
      }),
    );

    expect(parsed.favoriteModels).toEqual([
      { providerKind: "codex", modelId: "gpt-5.3-codex" },
      { providerKind: "claudeAgent", modelId: "claude-sonnet-4-6" },
      { providerKind: "cursor", modelId: "gpt-5.3-codex" },
    ]);
  });

  it("normalizes favorite model values without decoding the full settings payload", () => {
    expect(
      normalizeFavoriteModels([
        { providerKind: "codex", modelId: "gpt-5.3" },
        { providerKind: "codex", modelId: "gpt-5.3-codex" },
        { providerKind: "claudeAgent", modelId: "sonnet-4.6" },
      ]),
    ).toEqual([
      { providerKind: "codex", modelId: "gpt-5.3-codex" },
      { providerKind: "claudeAgent", modelId: "claude-sonnet-4-6" },
    ]);
  });

  it("keeps favorites for every known provider kind and drops unknown ones", () => {
    expect(
      normalizeFavoriteModels([
        { providerKind: "antigravity", modelId: "gemini-4-neon" },
        { providerKind: "pi", modelId: "pi-model" },
        { providerKind: "muse", modelId: "muse-model" },
        { providerKind: "not-a-provider", modelId: "model" },
      ]),
    ).toEqual([
      { providerKind: "antigravity", modelId: "gemini-4-neon" },
      { providerKind: "pi", modelId: "pi-model" },
      { providerKind: "muse", modelId: "muse-model" },
    ]);
  });

  it("drops favorite model ids that exceed the maximum stored model length", () => {
    expect(
      normalizeFavoriteModels([
        { providerKind: "codex", modelId: "x".repeat(MAX_CUSTOM_MODEL_LENGTH + 1) },
        { providerKind: "codex", modelId: "gpt-5.3" },
      ]),
    ).toEqual([{ providerKind: "codex", modelId: "gpt-5.3-codex" }]);
  });

  it("defaults Claude project subagent settings to enabled + inherit", () => {
    const parsed = parsePersistedAppSettings(null);
    expect(getClaudeProjectSettings(parsed, "project-1")).toEqual({
      subagentsEnabled: true,
      subagentModel: CLAUDE_SUBAGENT_MODEL_INHERIT,
    });
  });

  it("decodes older persisted settings payloads with git status auto-refresh enabled", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        codexBinaryPath: "",
        codexHomePath: "",
        confirmThreadDelete: true,
        enableAssistantStreaming: false,
        customCodexModels: [],
      }),
    );
    expect(parsed.gitStatusAutoRefreshIntervalSeconds).toBe(
      GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_DEFAULT,
    );
    expect(parsed.enableThreadStatusNotifications).toBe(true);
    expect(parsed.expandWorkflowThreadsByDefault).toBe(false);
    expect(parsed.showAgentCommandTranscripts).toBe(true);
    expect(parsed.alwaysExpandAgentCommandTranscripts).toBe(false);
    expect(parsed.expandMcpToolCalls).toBe(true);
    expect(parsed.expandMcpToolCallCardsByDefault).toBe(false);
    expect(parsed.showReasoningExpanded).toBe(false);
    expect(parsed.showFileChangeDiffsInline).toBe(true);
    expect(parsed.runtimeWarningVisibility).toBe("summarized");
    expect(parsed.showProviderRuntimeMetadata).toBe(false);
    expect(parsed.onboardingLiteStatus).toBe("eligible");
    expect(parsed.openFileLinksInPanel).toBe(true);
    expect(parsed.tasksPanelAutoOpen).toBe(false);
    expect(parsed.codexThreadTitleModel).toBe(DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex);
  });

  it("migrates the legacy git status auto-refresh boolean to the interval setting", () => {
    const disabled = parsePersistedAppSettings(
      JSON.stringify({
        enableGitStatusAutoRefresh: false,
      }),
    );
    expect(disabled.gitStatusAutoRefreshIntervalSeconds).toBe(0);
    // The interval is the only setting now; "Off" is 0.
    expect(disabled).not.toHaveProperty("enableGitStatusAutoRefresh");

    const enabled = parsePersistedAppSettings(
      JSON.stringify({
        enableGitStatusAutoRefresh: true,
      }),
    );
    expect(enabled.gitStatusAutoRefreshIntervalSeconds).toBe(
      GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_DEFAULT,
    );
  });

  it("lets the numeric git status auto-refresh interval override the legacy boolean", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        enableGitStatusAutoRefresh: false,
        gitStatusAutoRefreshIntervalSeconds: "120",
      }),
    );
    expect(parsed.gitStatusAutoRefreshIntervalSeconds).toBe(120);
  });

  it("clamps enabled git status auto-refresh intervals to the enabled floor", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        gitStatusAutoRefreshIntervalSeconds: "1",
      }),
    );
    expect(parsed.gitStatusAutoRefreshIntervalSeconds).toBe(
      GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_ENABLED_MIN,
    );
  });

  it("falls back to eligible when persisted onboarding lite status is invalid", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        onboardingLiteStatus: "later",
      }),
    );

    expect(parsed.onboardingLiteStatus).toBe("eligible");
  });

  it("preserves the explicit reopened onboarding lite status", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        onboardingLiteStatus: "reopened",
      }),
    );

    expect(parsed.onboardingLiteStatus).toBe("reopened");
  });

  it("restores an explicit persisted file-link panel preference", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        openFileLinksInPanel: false,
      }),
    );

    expect(parsed.openFileLinksInPanel).toBe(false);
  });

  it("restores a persisted inline file-change diff preference", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        showFileChangeDiffsInline: true,
      }),
    );

    expect(parsed.showFileChangeDiffsInline).toBe(true);
  });

  it("restores the persisted diff render mode and defaults old settings to stacked", () => {
    expect(
      parsePersistedAppSettings(JSON.stringify({ diffRenderMode: "split" })).diffRenderMode,
    ).toBe("split");
    expect(parsePersistedAppSettings(JSON.stringify({})).diffRenderMode).toBe("stacked");
  });

  it("restores a persisted thread title model selection", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        codexBinaryPath: "",
        codexHomePath: "",
        defaultThreadEnvMode: "local",
        expandWorkflowThreadsByDefault: true,
        confirmThreadDelete: true,
        enableAssistantStreaming: false,
        enableGitStatusAutoRefresh: true,
        enableThreadStatusNotifications: true,
        showAgentCommandTranscripts: false,
        alwaysExpandAgentCommandTranscripts: false,
        expandMcpToolCalls: false,
        expandMcpToolCallCardsByDefault: false,
        showReasoningExpanded: true,
        runtimeWarningVisibility: "full",
        showProviderRuntimeMetadata: false,
        timestampFormat: DEFAULT_TIMESTAMP_FORMAT,
        customCodexModels: ["custom/thread-title-model"],
        customClaudeModels: [],
        codexThreadTitleModel: "custom/thread-title-model",
      }),
    );

    expect(parsed.codexThreadTitleModel).toBe("custom/thread-title-model");
    expect(parsed.expandWorkflowThreadsByDefault).toBe(true);
    expect(parsed.expandMcpToolCallCardsByDefault).toBe(false);
    expect(parsed.showReasoningExpanded).toBe(true);
    expect(parsed.runtimeWarningVisibility).toBe("full");
  });

  it("migrates the legacy Claude runtime metadata key", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        showClaudeRuntimeMetadata: true,
      }),
    );

    expect(parsed.showProviderRuntimeMetadata).toBe(true);
  });

  it("restores persisted Claude project subagent settings", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        claudeProjectSettings: {
          "project-1": {
            subagentsEnabled: false,
            subagentModel: "claude-haiku-4-5",
          },
        },
      }),
    );

    expect(getClaudeProjectSettings(parsed, "project-1")).toEqual({
      subagentsEnabled: false,
      subagentModel: "claude-haiku-4-5",
    });
  });

  it("falls back to the global sub-agent defaults for projects without an override", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        claudeSubagentDefaults: { subagentsEnabled: false, subagentModel: "claude-sonnet-5-5" },
        claudeProjectSettings: {
          "project-1": { subagentsEnabled: true, subagentModel: "inherit" },
        },
      }),
    );

    expect(getClaudeProjectSettings(parsed, "project-2")).toEqual({
      subagentsEnabled: false,
      subagentModel: "claude-sonnet-5-5",
    });
    expect(getClaudeProjectSettings(parsed, "project-1")).toEqual({
      subagentsEnabled: true,
      subagentModel: "inherit",
    });
    expect(getClaudeProjectSettings(parsePersistedAppSettings(null), "project-3")).toEqual({
      subagentsEnabled: true,
      subagentModel: "inherit",
    });
  });

  it("restores persisted runtime warning visibility values", () => {
    expect(
      parsePersistedAppSettings(
        JSON.stringify({
          runtimeWarningVisibility: "hidden",
        }),
      ).runtimeWarningVisibility,
    ).toBe("hidden");

    expect(
      parsePersistedAppSettings(
        JSON.stringify({
          runtimeWarningVisibility: "summarized",
        }),
      ).runtimeWarningVisibility,
    ).toBe("summarized");

    expect(
      parsePersistedAppSettings(
        JSON.stringify({
          runtimeWarningVisibility: "full",
        }),
      ).runtimeWarningVisibility,
    ).toBe("full");
  });

  it("falls back to summarized when the persisted runtime warning visibility is invalid", () => {
    const parsed = parsePersistedAppSettings(
      JSON.stringify({
        runtimeWarningVisibility: "verbose",
        showReasoningExpanded: true,
      }),
    );

    expect(parsed.runtimeWarningVisibility).toBe("summarized");
    expect(parsed.showReasoningExpanded).toBe(true);
  });
});
describe("normalizeCustomModelSlugs", () => {
  it("normalizes aliases, removes built-ins, and deduplicates values", () => {
    expect(
      normalizeCustomModelSlugs([
        " custom/internal-model ",
        "gpt-5.3-codex",
        "5.3",
        "custom/internal-model",
        "",
        null,
      ]),
    ).toEqual(["custom/internal-model"]);
  });

  it("removes built-in Claude aliases and slugs from saved custom models", () => {
    expect(
      normalizeCustomModelSlugs(
        [
          "fable",
          "claude-fable-5",
          "opus",
          "opus-5.6",
          "claude-sonnet-5-6",
          "claude-opus-4-8",
          "claude-opus-4-7",
          "claude-opus-4-6",
          "custom/claude-model",
        ],
        "claudeAgent",
      ),
    ).toEqual(["custom/claude-model"]);
  });
});

describe("displayProfile", () => {
  it.each(DISPLAY_PROFILE_KEYS)("keeps the balanced preset aligned with defaults for %s", (key) => {
    expect(DISPLAY_PROFILE_PRESETS.balanced[key]).toBe(parsePersistedAppSettings(null)[key]);
  });

  it("derives the default settings as balanced", () => {
    expect(getDisplayProfile(parsePersistedAppSettings(null))).toBe("balanced");
  });

  it.each(DISPLAY_PROFILE_NAMES)("detects the %s preset", (name) => {
    expect(getDisplayProfile({ ...DISPLAY_PROFILE_PRESETS[name] })).toBe(name);
  });

  it.each(
    DISPLAY_PROFILE_NAMES.flatMap((name) =>
      DISPLAY_PROFILE_KEYS.map((key) => [name, key] as const),
    ),
  )("returns custom when %s deviates on %s", (name, key) => {
    const preset = DISPLAY_PROFILE_PRESETS[name];
    const candidate = {
      ...preset,
      [key]: toggledProfileValue(preset as AppSettings, key),
    };

    const expectedProfile =
      name === "minimal" &&
      ((key === "alwaysExpandAgentCommandTranscripts" &&
        preset.showAgentCommandTranscripts === false) ||
        (key === "expandMcpToolCallCardsByDefault" && preset.expandMcpToolCalls === false))
        ? "minimal"
        : "custom";

    expect(getDisplayProfile(candidate)).toBe(expectedProfile);
  });

  it("canonicalizes latent transcript and MCP child flags before comparing presets", () => {
    expect(
      getDisplayProfile({
        ...DISPLAY_PROFILE_PRESETS.minimal,
        alwaysExpandAgentCommandTranscripts: true,
      }),
    ).toBe("minimal");

    expect(
      getDisplayProfile({
        ...DISPLAY_PROFILE_PRESETS.minimal,
        expandMcpToolCallCardsByDefault: true,
      }),
    ).toBe("minimal");
  });

  it("returns only the governed keys when building a preset patch", () => {
    expect(Object.keys(displayProfilePatchFor("detailed")).toSorted()).toEqual(
      [...DISPLAY_PROFILE_KEYS].toSorted(),
    );
  });

  it("round-trips to minimal after applying the minimal patch to a detailed state", () => {
    const candidate = {
      ...DISPLAY_PROFILE_PRESETS.detailed,
      ...displayProfilePatchFor("minimal"),
    };

    expect(getDisplayProfile(candidate)).toBe("minimal");
  });

  it.each(DISPLAY_PROFILE_NAMES)("ignores non-governed keys when deriving %s", (name) => {
    const candidate = {
      ...DISPLAY_PROFILE_PRESETS[name],
      enableAssistantStreaming: true,
      openFileLinksInPanel: !parsePersistedAppSettings(null).openFileLinksInPanel,
    };

    expect(getDisplayProfile(candidate)).toBe(name);
  });

  it("treats persisted mixed states as custom without mutating them", () => {
    const persisted = JSON.stringify({
      ...DISPLAY_PROFILE_PRESETS.balanced,
      showAgentCommandTranscripts: false,
      alwaysExpandAgentCommandTranscripts: true,
      showProviderRuntimeMetadata: true,
    });

    expect(getDisplayProfile(parsePersistedAppSettings(persisted))).toBe("custom");
    expect(JSON.parse(persisted)).toMatchObject({
      showAgentCommandTranscripts: false,
      alwaysExpandAgentCommandTranscripts: true,
      showProviderRuntimeMetadata: true,
    });
  });

  it("lands on a named preset when manual edits exactly match it", () => {
    const candidate = {
      ...DISPLAY_PROFILE_PRESETS.detailed,
      ...DISPLAY_PROFILE_PRESETS.balanced,
    };

    expect(getDisplayProfile(candidate)).toBe("balanced");
  });

  it("keeps the owned key list unique", () => {
    expect(DISPLAY_PROFILE_KEYS).toHaveLength(new Set(DISPLAY_PROFILE_KEYS).size);
  });
});

describe("getAppModelOptions", () => {
  it("deduplicates a previously custom GPT-6.1 Sol as a built-in option", () => {
    const options = getAppModelOptions("codex", ["gpt-6.1-sol"]);
    expect(options.filter((option) => option.slug === "gpt-6.1-sol")).toHaveLength(1);
    expect(options[0]).toMatchObject({
      slug: "gpt-6.1-sol",
      name: "GPT-6.1 Sol",
      shortName: "6.1 Sol",
      isCustom: false,
    });
  });
  it("appends saved custom models after the built-in options", () => {
    const options = getAppModelOptions("codex", ["custom/internal-model"]);

    expect(options.map((option) => option.slug)).toEqual([
      "gpt-6.1-sol",
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.5",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.3-codex",
      "gpt-5.3-codex-spark",
      "gpt-5.2-codex",
      "gpt-5.2",
      "custom/internal-model",
    ]);
  });

  it("keeps the currently selected custom model available even if it is no longer saved", () => {
    const options = getAppModelOptions("codex", [], "custom/selected-model");

    expect(options.at(-1)).toEqual({
      slug: "custom/selected-model",
      name: "custom/selected-model",
      isCustom: true,
    });
  });

  it("adds picker display metadata for built-in and known provider-prefixed custom models", () => {
    const claudeOptions = getAppModelOptions("claudeAgent", []);
    const codexOptions = getAppModelOptions("codex", ["openai/gpt-oss-120b"]);

    expect(claudeOptions.find((option) => option.slug === "claude-sonnet-4-6")).toMatchObject({
      name: "Claude Sonnet 4.6",
      shortName: "Sonnet 4.6",
    });
    expect(codexOptions.find((option) => option.slug === "gpt-5.3-codex")).toMatchObject({
      name: "GPT-5.3 Codex",
      shortName: "5.3 Codex",
    });
    expect(codexOptions.find((option) => option.slug === "gpt-5.6-sol")).toMatchObject({
      name: "GPT-5.6 Sol",
      shortName: "5.6 Sol",
    });
    expect(codexOptions.find((option) => option.slug === "gpt-6-astra")).toMatchObject({
      name: "GPT-6 Astra",
      shortName: "6 Astra",
    });
    expect(codexOptions.at(-1)).toMatchObject({
      slug: "openai/gpt-oss-120b",
      name: "gpt-oss-120b",
      subProvider: "OpenAI",
      isCustom: true,
    });
  });

  it("preserves Claude built-in ordering and deduplicates custom aliases", () => {
    const options = getAppModelOptions("claudeAgent", ["fable", "fable-5.1", "claude-fable-5-1"]);
    expect(options.find((option) => option.slug === "claude-fable-5-2")).toMatchObject({
      slug: "claude-fable-5-2",
      name: "Claude Fable 5.2",
      isCustom: false,
    });
    expect(options.filter((option) => option.slug === "claude-fable-5-1")).toHaveLength(1);

    expect(options.map((option) => option.slug)).toEqual([
      "claude-opus-5-5",
      "claude-opus-5-6",
      "claude-opus-5",
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-sonnet-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-opus-4-5",
      "claude-sonnet-4-6",
      "claude-haiku-5-5",
      "claude-haiku-4-5",
    ]);
  });
});

describe("resolveAppModelSelection", () => {
  it("preserves saved custom model slugs instead of falling back to the default", () => {
    expect(resolveAppModelSelection("codex", ["galapagos-alpha"], "galapagos-alpha")).toBe(
      "galapagos-alpha",
    );
  });

  it("falls back to the provider default when no model is selected", () => {
    expect(resolveAppModelSelection("codex", [], "")).toBe("gpt-6.1-sol");
  });

  it("normalizes the GPT-5.6 Sol short alias to the runnable Codex slug", () => {
    expect(resolveAppModelSelection("codex", [], "gpt-5.6")).toBe("gpt-5.6-sol");
  });
});

describe("resolveAuxiliaryAppModelSelection", () => {
  it("preserves saved auxiliary custom model slugs", () => {
    expect(
      resolveAuxiliaryAppModelSelection(
        "codex",
        ["galapagos-alpha"],
        "galapagos-alpha",
        DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
      ),
    ).toBe("galapagos-alpha");
  });

  it("falls back to the auxiliary default when the selection is empty", () => {
    expect(
      resolveAuxiliaryAppModelSelection(
        "codex",
        [],
        "",
        DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
      ),
    ).toBe(DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex);
  });

  it("falls back to the auxiliary default when a custom model slug was removed", () => {
    expect(
      resolveAuxiliaryAppModelSelection(
        "codex",
        [],
        "removed-custom-model",
        DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
      ),
    ).toBe(DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex);
  });

  it("matches built-in model names case-insensitively", () => {
    expect(
      resolveAuxiliaryAppModelSelection(
        "codex",
        [],
        "gpt-5.3 codex",
        DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
      ),
    ).toBe("gpt-5.3-codex");
  });
});

describe("resolveThreadTitleModel", () => {
  it("resolves the saved codex thread title model", () => {
    expect(
      resolveThreadTitleModel({
        customCodexModels: ["galapagos-alpha"],
        codexThreadTitleModel: "galapagos-alpha",
      }),
    ).toBe("galapagos-alpha");
  });

  it("falls back to the default codex thread title model", () => {
    expect(
      resolveThreadTitleModel({
        customCodexModels: [],
        codexThreadTitleModel: "",
      }),
    ).toBe(DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex);
  });
});

describe("getSlashModelOptions", () => {
  it("includes saved custom model slugs for model option sources", () => {
    const options = getSlashModelOptions("codex", ["custom/internal-model"], "", "gpt-5.3-codex");

    expect(options.some((option) => option.slug === "custom/internal-model")).toBe(true);
  });

  it("filters model options across built-in and custom model names", () => {
    const options = getSlashModelOptions("codex", ["openai/gpt-oss-120b"], "oss", "gpt-5.3-codex");

    expect(options.map((option) => option.slug)).toEqual(["openai/gpt-oss-120b"]);
  });
});

describe("timestamp format defaults", () => {
  it("defaults timestamp format to locale", () => {
    expect(DEFAULT_TIMESTAMP_FORMAT).toBe("locale");
  });
});

it("keeps the existing editor mode and enables rich text only for new settings", () => {
  expect(parsePersistedAppSettings(null).composerRichTextEnabled).toBe(true);
  expect(
    parsePersistedAppSettings(JSON.stringify({ themeId: "f5-black" })).composerRichTextEnabled,
  ).toBe(false);
  expect(
    parsePersistedAppSettings(JSON.stringify({ composerRichTextEnabled: true }))
      .composerRichTextEnabled,
  ).toBe(true);
  expect(
    parsePersistedAppSettings(JSON.stringify({ composerRichTextEnabled: false }))
      .composerRichTextEnabled,
  ).toBe(false);
});

it("migrates legacy notification choices without enabling sounds or badges", () => {
  expect(
    parsePersistedAppSettings(JSON.stringify({ enableThreadStatusNotifications: true })),
  ).toMatchObject({
    notificationMode: "system",
    showAttentionBadge: false,
    inAppThreadNotifications: false,
  });
  expect(
    parsePersistedAppSettings(JSON.stringify({ enableThreadStatusNotifications: false }))
      .notificationMode,
  ).toBe("off");
  expect(
    parsePersistedAppSettings(
      JSON.stringify({ enableThreadStatusNotifications: true, notificationMode: "off" }),
    ).notificationMode,
  ).toBe("off");
  expect(parsePersistedAppSettings(null).quitShortcutMode).toBe("hold");
});

describe("collapseCompletedWorkLogs", () => {
  it("defaults on and follows the display presets", () => {
    expect(parsePersistedAppSettings(null).collapseCompletedWorkLogs).toBe(true);
    expect(DISPLAY_PROFILE_PRESETS.minimal.collapseCompletedWorkLogs).toBe(true);
    expect(DISPLAY_PROFILE_PRESETS.balanced.collapseCompletedWorkLogs).toBe(true);
    expect(DISPLAY_PROFILE_PRESETS.detailed.collapseCompletedWorkLogs).toBe(false);
  });

  it("keeps pre-upgrade Detailed users on Detailed", () => {
    const { collapseCompletedWorkLogs: _omitted, ...legacyDetailed } =
      DISPLAY_PROFILE_PRESETS.detailed;
    const migrated = parsePersistedAppSettings(JSON.stringify(legacyDetailed));
    expect(migrated.collapseCompletedWorkLogs).toBe(false);
    expect(getDisplayProfile(migrated)).toBe("detailed");
  });

  it("resets a pre-upgrade DM Sans font choice to the default once", () => {
    const legacy = parsePersistedAppSettings(
      JSON.stringify({ uiFontFamily: "DM Sans", chatFontFamily: "DM Sans Variable" }),
    );
    expect(legacy.uiFontFamily).toBe("");
    expect(legacy.chatFontFamily).toBe("");

    const current = parsePersistedAppSettings(
      JSON.stringify({ uiFontFamily: "DM Sans", collapseCompletedWorkLogs: true }),
    );
    expect(current.uiFontFamily).toBe("DM Sans");
  });

  it("keeps sparse pre-upgrade Detailed payloads on Detailed", () => {
    // Older payloads omit keys added later; the decoder fills them with defaults.
    const defaults = parsePersistedAppSettings(null);
    const sparse: Record<string, unknown> = { ...DISPLAY_PROFILE_PRESETS.detailed };
    delete sparse.collapseCompletedWorkLogs;
    const omitted = DISPLAY_PROFILE_KEYS.filter(
      (key) =>
        key !== "collapseCompletedWorkLogs" &&
        defaults[key] === DISPLAY_PROFILE_PRESETS.detailed[key],
    );
    expect(omitted.length).toBeGreaterThan(0);
    for (const key of omitted) delete sparse[key];

    const migrated = parsePersistedAppSettings(JSON.stringify(sparse));
    expect(migrated.collapseCompletedWorkLogs).toBe(false);
    expect(getDisplayProfile(migrated)).toBe("detailed");
  });

  it("leaves other pre-upgrade users on the new default", () => {
    const { collapseCompletedWorkLogs: _omitted, ...legacyMinimal } =
      DISPLAY_PROFILE_PRESETS.minimal;
    const migrated = parsePersistedAppSettings(JSON.stringify(legacyMinimal));
    expect(migrated.collapseCompletedWorkLogs).toBe(true);
    expect(getDisplayProfile(migrated)).toBe("minimal");
  });

  it("respects an explicit stored value", () => {
    expect(
      parsePersistedAppSettings(
        JSON.stringify({ ...DISPLAY_PROFILE_PRESETS.detailed, collapseCompletedWorkLogs: true }),
      ).collapseCompletedWorkLogs,
    ).toBe(true);
  });
});

describe("chatContentWidth", () => {
  it("defaults to auto and rejects unknown values without resetting other settings", () => {
    expect(parsePersistedAppSettings(null).chatContentWidth).toBe("auto");
    expect(
      parsePersistedAppSettings(JSON.stringify({ chatContentWidth: "wide" })).chatContentWidth,
    ).toBe("wide");
    const unknown = parsePersistedAppSettings(
      JSON.stringify({ chatContentWidth: "huge", chatFontSize: 17 }),
    );
    expect(unknown.chatContentWidth).toBe("auto");
    expect(unknown.chatFontSize).toBe(17);
  });

  it("moves the old Comfortable default to Auto exactly once", () => {
    const migrated = parsePersistedAppSettings(JSON.stringify({ chatContentWidth: "comfortable" }));
    expect(migrated.chatContentWidth).toBe("auto");
    expect(migrated.chatContentWidthAutoMigrated).toBe(true);
    expect(parsePersistedAppSettings(JSON.stringify({})).chatContentWidth).toBe("auto");

    // After the migration is persisted, an explicit Comfortable choice sticks.
    expect(
      parsePersistedAppSettings(
        JSON.stringify({ chatContentWidth: "comfortable", chatContentWidthAutoMigrated: true }),
      ).chatContentWidth,
    ).toBe("comfortable");
    // Other explicit presets are never migrated.
    expect(
      parsePersistedAppSettings(JSON.stringify({ chatContentWidth: "narrow" })).chatContentWidth,
    ).toBe("narrow");
  });
});
