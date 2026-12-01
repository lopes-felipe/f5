import { describe, expect, it } from "vitest";
import { Schema } from "effect";

import { ProjectId } from "./baseSchemas";
import { ProviderInstanceId } from "./providerInstance";
import {
  AntigravitySettings,
  ClientSettingsSchema,
  DEFAULT_SERVER_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ProjectSettingsResult,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeProjectSettingsResult = Schema.decodeUnknownSync(ProjectSettingsResult);

it("reads Antigravity limits by default and keeps AI credit spending opt-in", () => {
  const decode = Schema.decodeUnknownSync(AntigravitySettings);
  expect(decode({})).toMatchObject({ readLimitsWithCli: true, useAiCredits: false });
  expect(decode({ readLimitsWithCli: false, useAiCredits: true })).toMatchObject({
    readLimitsWithCli: false,
    useAiCredits: true,
  });
  expect(decodeServerSettings({}).providers.antigravity.readLimitsWithCli).toBe(true);
});

it("rejects text generators that shadow native or configured provider ids on settings load", () => {
  const generator = {
    kind: "openaiCompatible",
    label: "Test",
    baseUrl: "https://example.test/v1",
    apiKey: "",
    enabled: true,
    models: ["model"],
  };
  expect(() => decodeServerSettings({ textGenerators: { codex: generator } })).toThrow();
  expect(() =>
    decodeServerSettings({
      textGenerators: { textgen_custom: generator },
      providerInstances: { textgen_custom: { driver: "codex", config: {} } },
    }),
  ).toThrow();
  expect(
    decodeServerSettings({ textGenerators: { textgen_unique: generator } }).textGenerators,
  ).toHaveProperty("textgen_unique");
});

describe("endpointSafeCommands", () => {
  it("is off unless a user turns it on, including for settings saved before it existed", () => {
    expect(DEFAULT_SERVER_SETTINGS.endpointSafeCommands).toBe(false);
    expect(decodeServerSettings({}).endpointSafeCommands).toBe(false);
    expect(decodeServerSettings({ endpointSafeCommands: true }).endpointSafeCommands).toBe(true);
  });
});

describe("usageMonthlyBudget", () => {
  it("defaults to no budget and accepts a cost, token, or cleared budget", () => {
    expect(decodeServerSettings({}).usageMonthlyBudget).toBeNull();
    expect(DEFAULT_SERVER_SETTINGS.usageMonthlyBudget).toBeNull();
    expect(
      decodeServerSettings({ usageMonthlyBudget: { costUsd: 100, tokens: null } })
        .usageMonthlyBudget,
    ).toEqual({ costUsd: 100, tokens: null });
    expect(decodeServerSettingsPatch({ usageMonthlyBudget: null })).toEqual({
      usageMonthlyBudget: null,
    });
    expect(() =>
      decodeServerSettingsPatch({ usageMonthlyBudget: { costUsd: -1, tokens: null } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ usageMonthlyBudget: { costUsd: null, tokens: 1.5 } }),
    ).toThrow();
  });
});

describe("ServerSettings project overrides across versions", () => {
  const projectId = ProjectId.make("project-a");

  it("sends back an override key from a newer server when an older client edits the entry", () => {
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { autoPullDefaultBranch: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, autoPullDefaultBranch: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      autoPullDefaultBranch: false,
      addedByNewerServer: { mode: "kept" },
    });
  });

  it("keeps unknown keys in the project settings overrides an editor starts from", () => {
    const result = decodeProjectSettingsResult({
      settings: {},
      sources: Object.fromEntries(PROJECT_SCOPED_SERVER_SETTING_KEYS.map((key) => [key, "global"])),
      overrides: { autoPullDefaultBranch: true, addedByNewerServer: 3 },
    });
    expect(result.overrides).toEqual({ autoPullDefaultBranch: true, addedByNewerServer: 3 });
  });

  it("keeps a known key's transformed value next to an unknown key", () => {
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: {
          textGenerationModelSelection: { provider: "codex", model: "gpt-5.4" },
          addedByNewerServer: 3,
        },
      },
    }).projectSettingsOverrides[projectId];
    expect(entry).toEqual({
      textGenerationModelSelection: { instanceId: "codex", model: "gpt-5.4" },
      addedByNewerServer: 3,
    });
    expect(
      decodeServerSettingsPatch(
        encodeServerSettingsPatch({ projectSettingsOverrides: { [projectId]: entry! } }),
      ).projectSettingsOverrides?.[projectId],
    ).toEqual(entry);
  });

  it("still rejects an invalid known override key", () => {
    expect(() =>
      decodeServerSettings({
        projectSettingsOverrides: { [projectId]: { autoPullDefaultBranch: "yes" } },
      }),
    ).toThrow();
  });
});

describe("ServerSettings legacy Antigravity block", () => {
  it("drops a Gemini key written into the legacy block, keeping the other fields", () => {
    const settings = decodeServerSettings({
      providers: {
        antigravity: {
          enabled: true,
          authMethod: "gemini-api-key",
          apiKey: "AIzaSyLegacyPlaintext00000",
          apiKeyRedacted: true,
        },
      },
    });
    expect(settings.providers.antigravity).toMatchObject({
      enabled: true,
      authMethod: "gemini-api-key",
    });
    expect(settings.providers.antigravity).not.toHaveProperty("apiKey");
    expect(settings.providers.antigravity).not.toHaveProperty("apiKeyRedacted");
    expect(JSON.stringify(Schema.encodeSync(ServerSettings)(settings))).not.toContain(
      "AIzaSyLegacyPlaintext",
    );
  });
});

describe("ServerSettings computer defaults", () => {
  it("enables background computer use for new and unset settings", () => {
    for (const settings of [DEFAULT_SERVER_SETTINGS, decodeServerSettings({})]) {
      expect(settings.enableAgentComputerUse).toBe(true);
      expect(settings.computerUseExecutionMode).toBe("background");
    }
  });

  it("preserves saved disablement, foreground selection and project overrides", () => {
    const settings = decodeServerSettings({
      enableAgentComputerUse: false,
      computerUseExecutionMode: "foreground",
      projectSettingsOverrides: { "project-a": { enableAgentComputerUse: false } },
    });
    expect(settings.enableAgentComputerUse).toBe(false);
    expect(settings.computerUseExecutionMode).toBe("foreground");
    expect(
      settings.projectSettingsOverrides[ProjectId.make("project-a")]?.enableAgentComputerUse,
    ).toBe(false);
    expect(decodeServerSettingsPatch({ enableAgentComputerUse: false })).toEqual({
      enableAgentComputerUse: false,
    });
    expect(decodeServerSettingsPatch({ computerUseExecutionMode: "foreground" })).toEqual({
      computerUseExecutionMode: "foreground",
    });
  });
});

describe("ServerSettings.computerUsePasswordMasking", () => {
  it("defaults new and legacy settings to fast and preserves conservative settings", () => {
    expect(DEFAULT_SERVER_SETTINGS.computerUsePasswordMasking).toBe("fast");
    expect(decodeServerSettings({}).computerUsePasswordMasking).toBe("fast");
    expect(
      decodeServerSettings({ computerUsePasswordMasking: "conservative" })
        .computerUsePasswordMasking,
    ).toBe("conservative");
    expect(decodeServerSettingsPatch({ computerUsePasswordMasking: "conservative" })).toEqual({
      computerUsePasswordMasking: "conservative",
    });
    for (const computerUsePasswordMasking of ["off", "", null, true]) {
      expect(() => decodeServerSettings({ computerUsePasswordMasking })).toThrow();
      expect(() => decodeServerSettingsPatch({ computerUsePasswordMasking })).toThrow();
    }
  });
});

describe("ServerSettings.sourceControlWriting", () => {
  it("decodes legacy settings with safe defaults", () => {
    expect(decodeServerSettings({}).sourceControlWriting).toEqual({
      commitMessageStyle: "plain",
      commitMessageIncludeBody: true,
      prBodyTemplate: "## Summary\n\n{{summary}}\n\n## Testing\n\n{{testing}}",
      branchNamePrefix: "",
      customInstructions: "",
      generateCommitMessages: true,
      generatePrContent: true,
    });
  });

  it("keeps repository writing guidance opt-in and accepts explicit enable/disable patches", () => {
    expect(decodeServerSettings({}).sourceControlWriting.useRepositoryInstructions ?? false).toBe(
      false,
    );
    for (const enabled of [true, false]) {
      expect(
        decodeServerSettingsPatch({ sourceControlWriting: { useRepositoryInstructions: enabled } })
          .sourceControlWriting?.useRepositoryInstructions,
      ).toBe(enabled);
      expect(
        decodeServerSettings({ sourceControlWriting: { useRepositoryInstructions: enabled } })
          .sourceControlWriting.useRepositoryInstructions,
      ).toBe(enabled);
    }
  });

  it("accepts partial writing preference patches", () => {
    expect(
      decodeServerSettingsPatch({
        sourceControlWriting: {
          commitMessageStyle: "conventional",
          generatePrContent: false,
        },
      }),
    ).toEqual({
      sourceControlWriting: {
        commitMessageStyle: "conventional",
        generatePrContent: false,
      },
    });
  });
});

describe("ServerSettings.storageCleanup.worktree.minIdleHours", () => {
  it("defaults existing global and project rules to a 24-hour wait", () => {
    const settings = decodeServerSettings({
      storageCleanup: { worktree: { unchanged: true } },
      projectSettingsOverrides: {
        "project-1": { worktreeCleanup: { mode: "custom", rules: { onMerge: true } } },
      },
    });
    expect(settings.storageCleanup.worktree.minIdleHours).toBe(24);
    const override =
      settings.projectSettingsOverrides[ProjectId.makeUnsafe("project-1")]?.worktreeCleanup;
    expect(override?.mode === "custom" ? override.rules.minIdleHours : null).toBe(24);
  });

  it("accepts whole hours from 1 to 720 in patches", () => {
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktree: { minIdleHours: 6 } } }),
    ).toEqual({ storageCleanup: { worktree: { minIdleHours: 6 } } });
    for (const minIdleHours of [0, 721, 1.5]) {
      expect(() =>
        decodeServerSettingsPatch({ storageCleanup: { worktree: { minIdleHours } } }),
      ).toThrow();
      expect(() =>
        decodeServerSettings({ storageCleanup: { worktree: { minIdleHours } } }),
      ).toThrow();
    }
  });
});
const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);

describe("ServerSettings.providerInstances (slice-2 invariant)", () => {
  it("defaults to an empty record so legacy configs without the key still decode", () => {
    expect(DEFAULT_SERVER_SETTINGS.providerInstances).toEqual({});
  });

  it("decodes a fully empty config (legacy on-disk shape) without complaint", () => {
    const decoded = decodeServerSettings({});
    expect(decoded.providerInstances).toEqual({});
    // Legacy `providers` struct is still hydrated with its per-driver defaults
    // so existing call sites keep working through the migration.
    expect(decoded.providers.codex.enabled).toBe(true);
  });

  it("decodes a multi-instance map mixing first-party and fork drivers", () => {
    const decoded = decodeServerSettings({
      providerInstances: {
        codex_personal: {
          driver: "codex",
          displayName: "Codex (personal)",
          config: { homePath: "~/.codex_personal" },
        },
        codex_work: {
          driver: "codex",
          config: { homePath: "~/.codex_work" },
        },
        ollama_local: {
          driver: "ollama",
          displayName: "Ollama (local)",
          config: { endpoint: "http://localhost:11434" },
        },
      },
    });
    const personalId = ProviderInstanceId.make("codex_personal");
    const workId = ProviderInstanceId.make("codex_work");
    const ollamaId = ProviderInstanceId.make("ollama_local");

    expect(decoded.providerInstances[personalId]?.driver).toBe("codex");
    expect(decoded.providerInstances[workId]?.config).toEqual({ homePath: "~/.codex_work" });
    // Critical: a config naming a driver this build does not know about
    // (`ollama` is not in `ProviderDriverKind`) must round-trip without loss.
    // The runtime handles "driver not installed" — the schema must not.
    expect(decoded.providerInstances[ollamaId]?.driver).toBe("ollama");
    expect(decoded.providerInstances[ollamaId]?.config).toEqual({
      endpoint: "http://localhost:11434",
    });
  });

  it("rejects instance keys that violate the slug pattern", () => {
    expect(() =>
      decodeServerSettings({
        providerInstances: { "1bad": { driver: "codex" } },
      }),
    ).toThrow();
  });
});

describe("ServerSettingsPatch.providerInstances", () => {
  it("treats providerInstances as an optional whole-map replacement", () => {
    const patch = decodeServerSettingsPatch({});
    expect(patch.providerInstances).toBeUndefined();

    const replacement = decodeServerSettingsPatch({
      providerInstances: {
        codex_personal: { driver: "codex", config: { homePath: "~/.codex" } },
      },
    });
    expect(replacement.providerInstances).toBeDefined();
    expect(replacement.providerInstances?.[ProviderInstanceId.make("codex_personal")]?.driver).toBe(
      "codex",
    );
  });

  it("preserves a fork-defined driver entry through patch decoding", () => {
    const patch = decodeServerSettingsPatch({
      providerInstances: {
        ollama_local: {
          driver: "ollama",
          config: { endpoint: "http://localhost:11434" },
        },
      },
    });
    const ollamaId = ProviderInstanceId.make("ollama_local");
    expect(patch.providerInstances?.[ollamaId]?.driver).toBe("ollama");
  });
});

describe("ClientSettings.dismissedProviderUpdateAdvisories", () => {
  it("defaults advisory dismissals to an empty record for older settings payloads", () => {
    const decoded = decodeClientSettings({});
    expect(decoded.dismissedProviderUpdateAdvisories).toEqual({});
  });

  it("decodes advisory dismissals keyed by provider instance id", () => {
    const decoded = decodeClientSettings({
      dismissedProviderUpdateAdvisories: {
        codex: "1.2.3",
        codex_work: "2.0.0",
      },
    });

    expect(decoded.dismissedProviderUpdateAdvisories[ProviderInstanceId.make("codex")]).toBe(
      "1.2.3",
    );
    expect(decoded.dismissedProviderUpdateAdvisories[ProviderInstanceId.make("codex_work")]).toBe(
      "2.0.0",
    );
  });
});

describe("ClientSettings.favorites", () => {
  it("decodes legacy model-only favorites and pinned-effort presets", () => {
    const favorites = [
      { provider: "codex", model: "gpt-5.5" },
      { provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" },
      { provider: "claudeAgent", model: "claude-opus-5-5", effort: "xhigh" },
    ];
    expect(decodeClientSettings({ favorites }).favorites).toEqual(favorites);
  });
});

describe("thread settlement opt-ins", () => {
  it("decodes legacy settings with automatic settlement and cleanup disabled", () => {
    const settings = decodeServerSettings({});
    expect(settings.autoSettleOnPullRequestMerge).toBe(false);
    expect(settings.autoSettleAfterDays).toBeNull();
    expect(settings.autoSettleKeepPullRequests).toBe(true);
    expect(settings.storageCleanup.worktree.onSettle).toBe(false);
  });
  it("preserves on-settle cleanup in a partial settings patch", () => {
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktree: { onSettle: true } } }).storageCleanup
        ?.worktree?.onSettle,
    ).toBe(true);
  });
  it("bounds inactivity settlement days", () => {
    for (const days of [0, 366, 1.5])
      expect(() => decodeServerSettingsPatch({ autoSettleAfterDays: days })).toThrow();
    for (const days of [1, 365, null])
      expect(decodeServerSettingsPatch({ autoSettleAfterDays: days }).autoSettleAfterDays).toBe(
        days,
      );
  });
});

it("keeps merge-message attribution changes off by default and accepts explicit patches", () => {
  expect(decodeServerSettings({}).removeAgentCreditsOnMerge).toBe(false);
  expect(
    decodeServerSettingsPatch({ removeAgentCreditsOnMerge: true }).removeAgentCreditsOnMerge,
  ).toBe(true);
  expect(
    decodeServerSettingsPatch({ removeAgentCreditsOnMerge: false }).removeAgentCreditsOnMerge,
  ).toBe(false);
});
