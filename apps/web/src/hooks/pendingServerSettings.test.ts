import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";

import { AppSettingsSchema } from "../appSettings";
import {
  addPendingServerSettings,
  readPendingServerSettings,
  removePendingServerSettings,
  resetPendingServerSettingsForTests,
  subscribePendingServerSettings,
} from "./pendingServerSettings";
import { pickSettings } from "./settingsSelection";
import { mergeSettingsSources } from "./useSettings";

function sources(pendingServerPatches = readPendingServerSettings()) {
  return {
    appSettings: AppSettingsSchema.makeUnsafe({}),
    serverSettings: DEFAULT_SERVER_SETTINGS,
    projectSettings: undefined,
    pendingThreadEnvMode: undefined,
    pendingServerPatches,
  };
}

describe("pending server settings", () => {
  afterEach(() => {
    resetPendingServerSettingsForTests();
  });

  it("shows a sent patch before the server answers and drops it on removal", () => {
    const listener = vi.fn();
    const unsubscribe = subscribePendingServerSettings(listener);
    const id = addPendingServerSettings({
      keepAwakeWhileAgentsWork: !DEFAULT_SERVER_SETTINGS.keepAwakeWhileAgentsWork,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(mergeSettingsSources(sources()).keepAwakeWhileAgentsWork).toBe(
      !DEFAULT_SERVER_SETTINGS.keepAwakeWhileAgentsWork,
    );

    removePendingServerSettings(id);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(readPendingServerSettings()).toHaveLength(0);
    expect(mergeSettingsSources(sources()).keepAwakeWhileAgentsWork).toBe(
      DEFAULT_SERVER_SETTINGS.keepAwakeWhileAgentsWork,
    );
    unsubscribe();
  });

  it("applies patches in order and merges nested values like the server does", () => {
    addPendingServerSettings({ sourceControlWriting: { branchNamePrefix: "first/" } });
    addPendingServerSettings({ sourceControlWriting: { customInstructions: "Be brief." } });
    const merged = mergeSettingsSources(sources());
    expect(merged.sourceControlWriting.branchNamePrefix).toBe("first/");
    expect(merged.sourceControlWriting.customInstructions).toBe("Be brief.");
    expect(merged.sourceControlWriting.commitMessageStyle).toBe(
      DEFAULT_SERVER_SETTINGS.sourceControlWriting.commitMessageStyle,
    );
  });

  it("ignores removing an id that is no longer pending", () => {
    const listener = vi.fn();
    const unsubscribe = subscribePendingServerSettings(listener);
    removePendingServerSettings(999);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
});

describe("pickSettings", () => {
  it("returns only the requested keys", () => {
    const select = pickSettings(["timestampFormat", "keepAwakeWhileAgentsWork"]);
    const picked = select(mergeSettingsSources(sources([])));
    expect(Object.keys(picked).sort()).toEqual(["keepAwakeWhileAgentsWork", "timestampFormat"]);
  });
});
