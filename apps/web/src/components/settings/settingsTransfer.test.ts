import {
  isSettingsTransferKeyAllowed,
  ServerSettings,
  SETTINGS_TRANSFER_SENSITIVE_KEY_PATTERN,
  SETTINGS_TRANSFER_SERVER_KEYS,
  SETTINGS_TRANSFER_VERSION,
} from "@t3tools/contracts";
import { describe, expect, it } from "vitest";

import { DEFAULT_UNIFIED_WEB_SETTINGS } from "../../hooks/settingsSelection";
import type { UnifiedWebSettings } from "../../hooks/useSettings";
import {
  buildSettingsExport,
  formatSettingsTransferValue,
  guardedSettingsUndoPatch,
  parseSettingsTransfer,
  planSettingsImport,
  SETTINGS_TRANSFER_KEYS,
  settingsExportFilename,
  settingsImportPatches,
} from "./settingsTransfer";
import { SETTINGS_ITEM_DESCRIPTORS } from "./settingsCategories";

const META = { appVersion: "0.1.20", now: new Date("2026-12-02T10:00:00.000Z") };
const CHANGED: UnifiedWebSettings = {
  ...DEFAULT_UNIFIED_WEB_SETTINGS,
  composerRichTextEnabled: false,
  keepAwakeWhileAgentsWork: true,
  themeId: "solarized",
};

describe("settings transfer keys", () => {
  it("never carries secrets, machine paths, provider instances or per-project data", () => {
    for (const key of SETTINGS_TRANSFER_KEYS) {
      expect(SETTINGS_TRANSFER_SENSITIVE_KEY_PATTERN.test(key), key).toBe(false);
    }
    for (const key of [
      "providerInstances",
      "textGenerators",
      "observability",
      "mobileAccess",
      "experimentalThreadOrchestrator",
      "projectSettingsOverrides",
      "claudeProjectSettings",
      "worktreesDirectory",
      "codexBinaryPath",
      "addProjectBaseDirectory",
      "projectsRoot",
      "dismissedSettingsRecommendations",
    ]) {
      expect(SETTINGS_TRANSFER_KEYS, key).not.toContain(key);
    }
  });

  it("carries exactly the server keys the server allowlist sends", () => {
    const isServerKey = (key: string) => Object.hasOwn(ServerSettings.fields, key);
    const clientSideServerKeys = SETTINGS_TRANSFER_KEYS.filter(isServerKey);
    expect(new Set(clientSideServerKeys)).toEqual(new Set(SETTINGS_TRANSFER_SERVER_KEYS));
    // A new server setting bound to a Settings row must be added to the allowlist (or denied).
    const boundServerKeys = SETTINGS_ITEM_DESCRIPTORS.flatMap((descriptor) =>
      descriptor.binding && isServerKey(descriptor.binding.key) ? [descriptor.binding.key] : [],
    ).filter(isSettingsTransferKeyAllowed);
    for (const key of boundServerKeys) {
      expect(SETTINGS_TRANSFER_SERVER_KEYS, key).toContain(key);
    }
  });

  it("includes the theme, snooze presets and favorites", () => {
    for (const key of ["themeId", "customThemes", "snoozePresets", "favorites"]) {
      expect(SETTINGS_TRANSFER_KEYS).toContain(key);
    }
  });
});

describe("buildSettingsExport", () => {
  it("writes nothing for default settings", () => {
    const payload = buildSettingsExport(DEFAULT_UNIFIED_WEB_SETTINGS, META);
    expect(payload).toMatchObject({ format: "f5-settings", version: SETTINGS_TRANSFER_VERSION });
    expect(payload.client).toEqual({});
    expect(payload.server).toEqual({});
  });

  it("writes only changed values, split by where they are stored", () => {
    const payload = buildSettingsExport(CHANGED, META);
    expect(payload.client).toEqual({ composerRichTextEnabled: false, themeId: "solarized" });
    expect(payload.server).toEqual({ keepAwakeWhileAgentsWork: true });
    expect(payload.exportedAt).toBe("2026-12-02T10:00:00.000Z");
  });

  it("names the file after the profile and date", () => {
    expect(settingsExportFilename("Work Mac", META.now)).toBe(
      "f5-settings-work-mac-2026-12-02.json",
    );
    expect(settingsExportFilename(null, META.now)).toBe("f5-settings-2026-12-02.json");
  });
});

describe("importing", () => {
  it("reproduces the exported values in a default profile", () => {
    const parsed = parseSettingsTransfer(JSON.stringify(buildSettingsExport(CHANGED, META)));
    if (!parsed.ok) throw new Error(parsed.error);
    const plan = planSettingsImport(parsed.payload, DEFAULT_UNIFIED_WEB_SETTINGS);
    expect(plan.skipped).toEqual([]);
    const { apply, undo } = settingsImportPatches(plan.groups.flatMap((group) => group.changes));
    expect({ ...DEFAULT_UNIFIED_WEB_SETTINGS, ...apply }).toMatchObject({
      composerRichTextEnabled: false,
      keepAwakeWhileAgentsWork: true,
      themeId: "solarized",
    });
    expect(undo).toEqual({
      composerRichTextEnabled: true,
      keepAwakeWhileAgentsWork: false,
      themeId: DEFAULT_UNIFIED_WEB_SETTINGS.themeId,
    });
  });

  it("groups changes by settings page and hides values that already match", () => {
    const plan = planSettingsImport(
      { client: { composerRichTextEnabled: false, themeId: "solarized" }, server: {} },
      { ...DEFAULT_UNIFIED_WEB_SETTINGS, themeId: "solarized" },
    );
    expect(plan.groups).toEqual([
      {
        group: "Chat",
        changes: [expect.objectContaining({ key: "composerRichTextEnabled", next: false })],
      },
    ]);
  });

  it("skips unknown, untransferable and invalid values with a reason", () => {
    const plan = planSettingsImport(
      {
        client: { composerRichTextEnabled: "yes", madeUp: 1 },
        server: { providerInstances: {}, keepAwakeWhileAgentsWork: true },
      },
      DEFAULT_UNIFIED_WEB_SETTINGS,
    );
    expect(plan.skipped.map(({ scope, key }) => `${scope}:${key}`)).toEqual([
      "client:composerRichTextEnabled",
      "client:madeUp",
      "server:providerInstances",
    ]);
    expect(plan.groups.flatMap((group) => group.changes).map(({ key }) => key)).toEqual([
      "keepAwakeWhileAgentsWork",
    ]);
  });

  it("skips model selections and trims favorites that use a provider this profile lacks", () => {
    const helper = {
      ...DEFAULT_UNIFIED_WEB_SETTINGS.textGenerationModelSelection,
      instanceId: "codex-work",
    };
    const values = {
      client: {
        favorites: [
          { provider: "codex", model: "gpt-5" },
          { provider: "codex-work", model: "gpt-5" },
        ],
      },
      server: { textGenerationModelSelection: helper },
    };
    const plan = planSettingsImport(values, DEFAULT_UNIFIED_WEB_SETTINGS, {
      availableInstanceIds: new Set(["codex", "claudeAgent"]),
    });
    expect(plan.skipped).toEqual([
      {
        scope: "server",
        key: "textGenerationModelSelection",
        reason: "Uses a provider this profile doesn't have",
      },
    ]);
    expect(plan.groups.flatMap((group) => group.changes)).toEqual([
      expect.objectContaining({ key: "favorites", next: [{ provider: "codex", model: "gpt-5" }] }),
    ]);
    // Without knowing this profile's providers, values are kept as they are.
    const unknown = planSettingsImport(values, DEFAULT_UNIFIED_WEB_SETTINGS);
    expect(unknown.skipped).toEqual([]);
  });

  it("undoes only settings that still hold the imported value", () => {
    const plan = planSettingsImport(
      { client: { composerRichTextEnabled: false, themeId: "solarized" }, server: {} },
      DEFAULT_UNIFIED_WEB_SETTINGS,
    );
    const changes = plan.groups.flatMap((group) => group.changes);
    // After the import, the theme was changed again by hand.
    const afterImport = {
      ...DEFAULT_UNIFIED_WEB_SETTINGS,
      composerRichTextEnabled: false,
      themeId: "midnight",
    };
    expect(guardedSettingsUndoPatch(changes, afterImport)).toEqual({
      composerRichTextEnabled: true,
    });
  });

  it("rejects exports with a version below 1", () => {
    for (const version of [0, -1]) {
      expect(
        parseSettingsTransfer(JSON.stringify({ ...buildSettingsExport(CHANGED, META), version })),
      ).toMatchObject({ ok: false });
    }
  });

  it("rejects newer exports, other JSON and oversized files", () => {
    expect(
      parseSettingsTransfer(
        JSON.stringify({
          ...buildSettingsExport(CHANGED, META),
          version: SETTINGS_TRANSFER_VERSION + 1,
        }),
      ),
    ).toEqual({ ok: false, error: "Exported by a newer F5; update to import." });
    expect(parseSettingsTransfer('{"hello":1}')).toMatchObject({ ok: false });
    expect(parseSettingsTransfer("not json")).toMatchObject({ ok: false });
    expect(parseSettingsTransfer(" ".repeat(1024 * 1024 + 1))).toMatchObject({ ok: false });
  });

  it("formats values for the preview", () => {
    expect(formatSettingsTransferValue(true)).toBe("On");
    expect(formatSettingsTransferValue(false)).toBe("Off");
    expect(formatSettingsTransferValue("mod-enter")).toBe("mod-enter");
    expect(formatSettingsTransferValue([1, 2])).toBe("2 items");
  });
});
