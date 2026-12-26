import { defineConfig } from "tsdown";
import { isRuntimeExternalCliDependency } from "../../scripts/lib/cli-external-packages.ts";

const isServerExternal = (id: string) => id === "bun:sqlite" || isRuntimeExternalCliDependency(id);

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "claude-runtime-smoke": "scripts/claude-runtime-smoke.ts",
  },
  format: ["esm", "cjs"],
  checks: {
    legacyCjs: false,
  },
  outDir: "dist",
  sourcemap: true,
  clean: true,
  external: isServerExternal,
  noExternal: (id) => !id.startsWith("node:") && !isServerExternal(id),
  inlineOnly: false,
  // Keep generated helpers out of the server entry's import cycle. Shared chunks
  // can execute before that entry initializes its own top-level variables.
  outputOptions: {
    codeSplitting: {
      groups: [{ name: "runtime-helpers", test: (id) => id === "\0rolldown/runtime.js" }],
    },
  },
  banner: {
    js: "#!/usr/bin/env node\n",
  },
});
