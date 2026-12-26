import { defineConfig } from "tsdown";
import { isDesktopRuntimeExternal } from "../../scripts/lib/desktop-external-packages.ts";

const isElectronExternal = (id: string) =>
  id === "electron" || id.startsWith("electron/") || isDesktopRuntimeExternal(id);

const bundledRuntime = {
  external: isElectronExternal,
  noExternal: (id: string) => !id.startsWith("node:") && !isElectronExternal(id),
  inlineOnly: false as const,
};

const shared = {
  format: "cjs" as const,
  outDir: "dist-electron",
  sourcemap: true,
  outExtensions: () => ({ js: ".js" }),
};

export default defineConfig([
  {
    ...shared,
    entry: ["src/main.ts"],
    clean: true,
    ...bundledRuntime,
  },
  {
    ...shared,
    entry: ["src/boot.ts", "src/compileCache.ts"],
    clean: false,
    external: ["./main.js", "./compileCache.js"],
  },
  {
    ...shared,
    entry: ["src/preload.ts", "src/preview/guestPreload.ts"],
  },
  {
    ...shared,
    entry: ["src/vm/vmSupervisorEntry.ts"],
    clean: false,
    ...bundledRuntime,
  },
]);
