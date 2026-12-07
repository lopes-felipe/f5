import { describe, expect, it } from "vitest";
import {
  inspectChromeNativeHosts,
  type ChromeNativeHostLocation,
  type ChromeRegistryDefault,
} from "./chromeNativeHostInspection";
const manifest = (name = "host", path = "/profile/target") =>
  JSON.stringify({
    name,
    type: "stdio",
    path,
    allowed_origins: ["chrome-extension://recorded"],
  });
const registrySlots: ChromeNativeHostLocation[] = ["HKCU", "HKLM"].flatMap((root) =>
  (["32", "64"] as const).map((view) => ({
    browser: "chrome",
    hostName: "host",
    kind: "registry" as const,
    key: `${root}\\Software\\Recorded\\host`,
    view,
  })),
);
const defaultValue = (
  path = "C:\\Com Espaço\\ação.json",
  valueType = 1,
  rawPath = path,
): ChromeRegistryDefault => ({
  state: "value",
  valueType,
  rawBase64: Buffer.from(rawPath + "\0", "utf16le").toString("base64"),
  path,
});

describe("native-host inspection across roots and registry views", () => {
  it("reports shadowed registrations independently for each host name", async () => {
    const locations: ChromeNativeHostLocation[] = [
      { browser: "chrome", hostName: "host", kind: "file", path: "/user/host.json" },
      { browser: "chrome", hostName: "other", kind: "file", path: "/user/other.json" },
      { browser: "chrome", hostName: "host", kind: "file", path: "/system/host.json" },
    ];
    const entries = await inspectChromeNativeHosts(locations, {
      readManifest: async (path) => manifest(path.includes("other") ? "other" : "host"),
    });
    expect(entries.map((entry) => entry.shadowed)).toEqual([false, false, true]);
  });
  it("preserves the original type and bytes, and resolves a relative Windows executable", async () => {
    const readManifest = async () => manifest("host", "bin\\chrome host.exe");
    const queryRegistry = async (_key: string, view: string) =>
      view === "32"
        ? defaultValue()
        : defaultValue("C:\\Com Espaço\\ação.json", 2, "%F5_TEST_ROOT%\\ação.json");
    const entries = await inspectChromeNativeHosts(registrySlots, { readManifest, queryRegistry });
    expect(entries).toHaveLength(4);
    expect(entries.map((entry) => entry.shadowed)).toEqual([false, true, true, true]);
    expect(entries[0]!.sha256).not.toBe(entries[1]!.sha256);
    expect(entries[0]?.targetPath).toBe("C:\\Com Espaço\\bin\\chrome host.exe");
    expect(JSON.parse(entries[1]!.bytes!)).toMatchObject({
      valueType: 2,
      rawBase64: Buffer.from("%F5_TEST_ROOT%\\ação.json\0", "utf16le").toString("base64"),
      manifestPath: "C:\\Com Espaço\\ação.json",
    });
  });
  it("allows fallthrough only when the key or its default value is absent", async () => {
    const queryRegistry = async (key: string, view: string): Promise<ChromeRegistryDefault> => {
      if (key.startsWith("HKCU")) return { state: view === "32" ? "key-absent" : "default-absent" };
      return defaultValue();
    };
    const entries = await inspectChromeNativeHosts(registrySlots, {
      readManifest: async () => manifest("host", "chrome-host.exe"),
      queryRegistry,
    });
    expect(entries.map(({ state, shadowed }) => [state, shadowed])).toEqual([
      ["absent", false],
      ["absent", false],
      ["ok", false],
      ["ok", true],
    ]);
  });

  it.each([
    [{ state: "error", operation: "open", code: 5 }, "unreadable"],
    [{ state: "too-large" }, "unreadable"],
    [
      { state: "invalid-value", reason: "unsupported-type", valueType: 3, rawBase64: "AQ==" },
      "malformed",
    ],
    [defaultValue("\\\\server\\share\\manifest.json"), "malformed"],
    [defaultValue("C:relative.json"), "malformed"],
    [defaultValue("C:\\gone.json"), "malformed"],
  ] as const)("blocks fallback after a failed selected registration %#", async (value, state) => {
    const entries = await inspectChromeNativeHosts(registrySlots.slice(0, 2), {
      readManifest: async (path) =>
        path === "C:\\gone.json" ? null : manifest("host", "host.exe"),
      queryRegistry: async (_key, view) => (view === "32" ? value : defaultValue()),
    });
    expect(entries.map((entry) => [entry.state, entry.shadowed])).toEqual([
      [state, false],
      ["ok", true],
    ]);
  });

  it("refuses registry inspection without a typed reader and rejects a mismatched host", async () => {
    const slots = [registrySlots[0]!];
    expect(
      (await inspectChromeNativeHosts(slots, { readManifest: async () => null }))[0]?.state,
    ).toBe("unreadable");
    expect(
      (
        await inspectChromeNativeHosts(slots, {
          queryRegistry: async () => defaultValue(),
          readManifest: async () => manifest("wrong", "host.exe"),
        })
      )[0]?.state,
    ).toBe("malformed");
  });
});
