const desktopRuntimeExternals = {
  "dbus-next": "linux",
  "electron-webauthn": "mac",
} as const;

export function isDesktopRuntimeExternal(id: string): boolean {
  return Object.keys(desktopRuntimeExternals).some(
    (name) => id === name || id.startsWith(name + "/"),
  );
}

export function desktopRuntimeExternalNames(platform: "mac" | "linux" | "win"): string[] {
  return Object.entries(desktopRuntimeExternals)
    .filter(([, target]) => target === platform)
    .map(([name]) => name);
}
