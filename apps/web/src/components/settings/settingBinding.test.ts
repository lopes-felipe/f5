import { describe, expect, it } from "vitest";

import { DEFAULT_UNIFIED_WEB_SETTINGS } from "../../hooks/settingsSelection";
import type { SettingsItemDescriptor } from "./settingsSearch";
import { isSettingModified, isSettingValueModified, modifiedSettingIds } from "./settingBinding";

function descriptor(id: string, key?: keyof typeof DEFAULT_UNIFIED_WEB_SETTINGS) {
  return {
    id,
    category: "general",
    label: id,
    description: "",
    keywords: [],
    targetSelector: "",
    ...(key ? { binding: { key } } : {}),
  } satisfies SettingsItemDescriptor;
}

describe("setting bindings", () => {
  it("compares values structurally against their default", () => {
    expect(isSettingValueModified(true, true)).toBe(false);
    expect(isSettingValueModified(false, true)).toBe(true);
    expect(isSettingValueModified({ a: [1, 2] }, { a: [1, 2] })).toBe(false);
    expect(isSettingValueModified({ a: [1, 3] }, { a: [1, 2] })).toBe(true);
    expect(isSettingValueModified(null, null)).toBe(false);
  });

  it("reports client and server settings changed from their defaults", () => {
    const settings = {
      ...DEFAULT_UNIFIED_WEB_SETTINGS,
      // A local (client) setting and a server setting.
      confirmThreadDelete: !DEFAULT_UNIFIED_WEB_SETTINGS.confirmThreadDelete,
      keepAwakeWhileAgentsWork: !DEFAULT_UNIFIED_WEB_SETTINGS.keepAwakeWhileAgentsWork,
    };
    const descriptors = [
      descriptor("client", "confirmThreadDelete"),
      descriptor("unchanged", "timestampFormat"),
      descriptor("server", "keepAwakeWhileAgentsWork"),
      descriptor("unbound"),
    ];
    expect(modifiedSettingIds(settings, descriptors)).toEqual(["client", "server"]);
    expect(isSettingModified(DEFAULT_UNIFIED_WEB_SETTINGS, descriptors[0]!)).toBe(false);
  });
});
