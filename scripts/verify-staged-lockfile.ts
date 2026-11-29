// @effect-diagnostics nodeBuiltinImport:off
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import rootPackageJson from "../package.json" with { type: "json" };
import ts from "typescript";
type BunLock = { packages: Record<string, unknown[]> } & Record<string, unknown>;
function parseBunLock(text: string): BunLock {
  const parsed = ts.parseConfigFileTextToJson("bun.lock", text);
  if (parsed.error || !parsed.config?.packages) throw new Error("Invalid Bun lockfile");
  return parsed.config as BunLock;
}
const isLocalPackage = (entry: unknown[]) =>
  typeof entry[0] === "string" && /@(workspace:|file:)/.test(entry[0]);

/**
 * Turns the root lockfile into a lockfile for a single staged package. Bun keeps
 * every locked resolution that still satisfies the staged ranges, including nested
 * duplicate versions, so the stage resolves to root-locked packages instead of the
 * newest registry versions. Workspace packages cannot exist in the stage.
 */
export function seedStagedLockfile(
  rootText: string,
  manifest: {
    readonly name: string;
    readonly dependencies: Record<string, unknown>;
    readonly devDependencies?: Record<string, unknown>;
    readonly overrides?: Record<string, string>;
    readonly patchedDependencies?: Record<string, string>;
  },
): string {
  const root = parseBunLock(rootText);
  return `${JSON.stringify(
    {
      lockfileVersion: root.lockfileVersion,
      ...(root.configVersion === undefined ? {} : { configVersion: root.configVersion }),
      workspaces: {
        "": {
          name: manifest.name,
          dependencies: manifest.dependencies,
          ...(manifest.devDependencies ? { devDependencies: manifest.devDependencies } : {}),
        },
      },
      ...(manifest.patchedDependencies
        ? { patchedDependencies: manifest.patchedDependencies }
        : {}),
      ...(manifest.overrides ? { overrides: manifest.overrides } : {}),
      packages: Object.fromEntries(
        Object.entries(root.packages).filter(([, entry]) => !isLocalPackage(entry)),
      ),
    },
    null,
    2,
  )}\n`;
}

export function verifyStagedLockfile(rootText: string, stagedText: string): void {
  const entries = (text: string) => Object.values(parseBunLock(text).packages);
  const key = (entry: unknown[]) =>
    JSON.stringify([
      entry[0],
      entry.find((value) => typeof value === "string" && /^sha(256|512)-/.test(value)) ?? null,
    ]);
  const allowed = new Set(entries(rootText).map(key));
  for (const entry of entries(stagedText)) {
    if (isLocalPackage(entry)) continue;
    if (!allowed.has(key(entry)))
      throw new Error(`Staged dependency is absent from root lockfile: ${entry[0]}`);
  }
}
/** `@scope/name@<version or URL>` → `@scope/name`. */
const patchedPackageName = (specifier: string) =>
  specifier.slice(0, specifier.indexOf("@", specifier.startsWith("@") ? 1 : 0));

export function selectStagedPatches(
  lockText: string,
  patchedDependencies: Record<string, string>,
): Record<string, string> {
  const resolutions = new Set(Object.values(parseBunLock(lockText).packages).map(([spec]) => spec));
  return Object.fromEntries(
    Object.entries(patchedDependencies).filter(([spec]) => resolutions.has(spec)),
  );
}

/**
 * Fails unless every line a patch adds is present in the installed package. Bun
 * applies `patchedDependencies` silently, and a missing key or patch file leaves
 * the stock package in place with identical lockfile integrity.
 */
export function verifyAppliedPatches(
  installRoot: string,
  patchedDependencies: Record<string, string>,
  readText: (path: string) => string = (path) => readFileSync(path, "utf8"),
  packageDirectory = (name: string) => join(installRoot, "node_modules", name),
): void {
  for (const [specifier, patchFile] of Object.entries(patchedDependencies)) {
    const packageDir = packageDirectory(patchedPackageName(specifier));
    let target: string | undefined;
    const added = new Map<string, string[]>();
    for (const line of readText(join(installRoot, patchFile)).split("\n")) {
      const header = /^\+\+\+ b\/(.+)$/.exec(line);
      if (header) {
        target = header[1]!;
        added.set(target, []);
      } else if (target && line.startsWith("+") && line.slice(1).trim())
        added.get(target)!.push(line.slice(1));
    }
    if (!added.size) throw new Error(`Patch ${patchFile} changes no files`);
    for (const [file, lines] of added) {
      const installed = readText(join(packageDir, file));
      const missing = lines.find((line) => !installed.includes(line));
      if (missing !== undefined)
        throw new Error(
          `Patch ${patchFile} is not applied to ${specifier} ${file}: ${missing.trim()}`,
        );
    }
  }
}

export function verifyWorkspaceBundlePatches(repoRoot: string): void {
  // Bun's isolated linker exposes packages through the dependency edges used by each bundle.
  const webRequire = createRequire(join(repoRoot, "apps/web/package.json"));
  const serverRequire = createRequire(join(repoRoot, "apps/server/package.json"));
  const platformRequire = createRequire(
    serverRequire.resolve("@effect/platform-node/NodeServices"),
  );
  const audit = (name: string, from: NodeJS.Require) => {
    const patches = Object.fromEntries(
      Object.entries(rootPackageJson.patchedDependencies).filter(
        ([specifier]) => patchedPackageName(specifier) === name,
      ),
    );
    if (Object.keys(patches).length === 0) return;
    const manifest = from.resolve
      .paths(name)
      ?.map((directory) => join(directory, name, "package.json"))
      .find(existsSync);
    if (!manifest) throw new Error("Missing workspace bundle dependency: " + name);
    verifyAppliedPatches(
      repoRoot,
      patches,
      (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n"),
      () => dirname(manifest),
    );
  };
  audit("@pierre/diffs", webRequire);
  audit("@pierre/diffs", serverRequire);
  audit("@effect/platform-node-shared", platformRequire);
}

if (process.argv[1]?.endsWith("verify-staged-lockfile.ts")) {
  const [root, staged] = process.argv.slice(2);
  if (root === "--workspace-patches") {
    verifyWorkspaceBundlePatches(join(import.meta.dirname, ".."));
  } else {
    if (!root || !staged) throw new Error("Usage: verify-staged-lockfile.ts ROOT STAGED");
    verifyStagedLockfile(readFileSync(root, "utf8"), readFileSync(staged, "utf8"));
  }
}
