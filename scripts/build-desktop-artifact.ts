#!/usr/bin/env node
import { APP_BUNDLE_ID } from "@t3tools/shared/appIdentity";
import {
  DESKTOP_MAC_EXTEND_INFO,
  DOCK_TILE_EXECUTABLE,
  DOCK_TILE_PLUGIN,
} from "./lib/desktop-mac-info.ts";
import { CODEX_WINDOWS_SIGNING_EXCLUSIONS } from "./lib/codex-signing.ts";
import { DESKTOP_PROTOCOLS } from "./lib/desktop-protocols.ts";
import { withoutSigningCredentials } from "./lib/signing-environment.ts";

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync as requireReadLock } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import rootPackageJson from "../package.json" with { type: "json" };
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };

import {
  seedStagedLockfile,
  selectStagedPatches,
  verifyAppliedPatches,
  verifyStagedLockfile,
  verifyWorkspaceBundlePatches,
} from "./verify-staged-lockfile.ts";
import { RELEASE_UPDATE_REPOSITORY, verifyAppUpdateConfig } from "./lib/app-update-config.ts";
import {
  APP_ICON_FILE_BY_PLATFORM,
  BRAND_ASSET_PATHS,
  PUBLISH_ICON_OVERRIDES,
} from "./lib/brand-assets.ts";
import { stagedDesktopDependencies } from "./lib/desktop-stage.ts";
import { parseVmBackendPin, VM_BACKEND_MANIFEST_NAME } from "@t3tools/shared/vmBackendPin";
import { parseRelease, REMOTE_RUNTIME_PINS_FILE, selectArtifact } from "@t3tools/shared/cliRelease";
import {
  readMacProvisioningProfile,
  renderWebAuthnSigningPlist,
} from "./lib/mac-webauthn-signing.ts";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Config, Data, Effect, FileSystem, Layer, Logger, Option, Path, Schema } from "effect";
import { Command, Flag } from "effect/unstable/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

const BuildPlatform = Schema.Literals(["mac", "linux", "win"]);
const BuildArch = Schema.Literals(["arm64", "x64", "universal"]);
export const DESKTOP_ASAR_UNPACK = [
  "node_modules/objc-js/**/*",
  "node_modules/@electron-webauthn/macos/**/*",
  "node_modules/@ff-labs/fff-bin-*/**/*",
  "node_modules/@anthropic-ai/claude-agent-sdk-*/**/*",
  "node_modules/@openai/codex-*/**/*",
] as const;

const MAC_WEB_ASAR_UNPACK = "apps/server/dist/client/assets/**/*.{otf,ttf,woff,woff2,glb}";
const BUILD_OUTPUT_EXCLUSIONS = ["!**/*.map", "!**/*.d.cts"];
const FOREIGN_UNIX_PTY_EXCLUSIONS = [
  "!**/node_modules/node-pty/prebuilds/win32-*/**/*",
  "!**/node_modules/node-pty/third_party/conpty/**/*",
];

/** Stage directory of the macOS Dock tile plug-in, copied to `Contents/PlugIns`. */
const DOCK_TILE_STAGE_DIR = "apps/desktop/dock-tile-bin";

/**
 * Stage directories copied into the app through `extraResources` or `extraFiles`. Without
 * these, the default `**\/*` would also pack them into app.asar: a second, unsigned copy of
 * the native helper, Lima and the Dock tile plug-in that only grows the download and the
 * asar integrity hash.
 */
export const EXTRA_RESOURCE_EXCLUSIONS = [
  "!apps/desktop/native-bin/**/*",
  "!apps/desktop/vm-bin/**/*",
  `!${DOCK_TILE_STAGE_DIR}/**/*`,
] as const;

export function resolveMacFileExclusions(arch?: typeof BuildArch.Type): string[] {
  if (!arch || arch === "universal") return [];
  const unusedArch = arch === "arm64" ? "x64" : "arm64";
  return [`!**/node_modules/**/prebuilds/darwin-${unusedArch}/**/*`];
}

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);
const ProductionMacIconSource = Effect.zipWith(
  RepoRoot,
  Effect.service(Path.Path),
  (repoRoot, path) => path.join(repoRoot, BRAND_ASSET_PATHS.productionMacIconPng),
);

/** Release artifacts must not inherit the local server build's development favicons. */
export const stageProductionWebIcons = Effect.fn("stageProductionWebIcons")(function* (
  repoRoot: string,
  stageServerDir: string,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  for (const override of PUBLISH_ICON_OVERRIDES) {
    yield* fs.copyFile(
      path.join(repoRoot, override.sourceRelativePath),
      path.join(stageServerDir, override.targetRelativePath),
    );
  }
});
/**
 * The staged resources start as a copy of the development ones, whose app icon choices
 * carry the development badge. Replace them with the production files this platform uses.
 */
export const stageProductionAppIcons = Effect.fn("stageProductionAppIcons")(function* (
  repoRoot: string,
  stageResourcesDir: string,
  platform: typeof BuildPlatform.Type,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const source = path.join(repoRoot, BRAND_ASSET_PATHS.productionAppIconsDir);
  const target = path.join(stageResourcesDir, "app-icons");
  const file = APP_ICON_FILE_BY_PLATFORM[platform];
  yield* fs.remove(target, { recursive: true, force: true });
  for (const id of yield* fs.readDirectory(source)) {
    if (!(yield* fs.exists(path.join(source, id, file)))) continue;
    yield* fs.makeDirectory(path.join(target, id), { recursive: true });
    yield* fs.copyFile(path.join(source, id, file), path.join(target, id, file));
  }
});
const ProductionLinuxIconSource = Effect.zipWith(
  RepoRoot,
  Effect.service(Path.Path),
  (repoRoot, path) => path.join(repoRoot, BRAND_ASSET_PATHS.productionLinuxIconPng),
);
const ProductionWindowsIconSource = Effect.zipWith(
  RepoRoot,
  Effect.service(Path.Path),
  (repoRoot, path) => path.join(repoRoot, BRAND_ASSET_PATHS.productionWindowsIconIco),
);
const encodeJsonString = Schema.encodeEffect(Schema.UnknownFromJsonString);

interface PlatformConfig {
  readonly cliFlag: "--mac" | "--linux" | "--win";
  readonly defaultTarget: string;
  readonly archChoices: ReadonlyArray<typeof BuildArch.Type>;
}

const PLATFORM_CONFIG: Record<typeof BuildPlatform.Type, PlatformConfig> = {
  mac: {
    cliFlag: "--mac",
    defaultTarget: "dmg",
    archChoices: ["arm64", "x64", "universal"],
  },
  linux: {
    cliFlag: "--linux",
    defaultTarget: "AppImage",
    archChoices: ["x64", "arm64"],
  },
  win: {
    cliFlag: "--win",
    defaultTarget: "nsis",
    archChoices: ["x64", "arm64"],
  },
};

interface BuildCliInput {
  readonly platform: Option.Option<typeof BuildPlatform.Type>;
  readonly target: Option.Option<string>;
  readonly arch: Option.Option<typeof BuildArch.Type>;
  readonly buildVersion: Option.Option<string>;
  readonly outputDir: Option.Option<string>;
  readonly skipBuild: Option.Option<boolean>;
  readonly keepStage: Option.Option<boolean>;
  readonly signed: Option.Option<boolean>;
  readonly verbose: Option.Option<boolean>;
  readonly vmBackendManifest: Option.Option<string>;
}

function detectHostBuildPlatform(hostPlatform: string): typeof BuildPlatform.Type | undefined {
  if (hostPlatform === "darwin") return "mac";
  if (hostPlatform === "linux") return "linux";
  if (hostPlatform === "win32") return "win";
  return undefined;
}

function getDefaultArch(platform: typeof BuildPlatform.Type): typeof BuildArch.Type {
  const config = PLATFORM_CONFIG[platform];
  if (!config) {
    return "x64";
  }

  if (process.arch === "arm64" && config.archChoices.includes("arm64")) {
    return "arm64";
  }
  if (process.arch === "x64" && config.archChoices.includes("x64")) {
    return "x64";
  }

  return config.archChoices[0] ?? "x64";
}

class BuildScriptError extends Data.TaggedError("BuildScriptError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

function resolveGitCommitHash(repoRoot: string): string {
  const result = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    return "unknown";
  }
  const hash = result.stdout.trim();
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) {
    return "unknown";
  }
  return hash.toLowerCase();
}

function resolvePythonForNodeGyp(): string | undefined {
  const configured = process.env.npm_config_python ?? process.env.PYTHON;
  if (configured && existsSync(configured)) {
    return configured;
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      for (const version of ["Python313", "Python312", "Python311", "Python310"]) {
        const candidate = join(localAppData, "Programs", "Python", version, "python.exe");
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  const probe = spawnSync("python", ["-c", "import sys;print(sys.executable)"], {
    encoding: "utf8",
  });
  if (probe.status !== 0) {
    return undefined;
  }

  const executable = probe.stdout.trim();
  if (!executable || !existsSync(executable)) {
    return undefined;
  }

  return executable;
}

interface ResolvedBuildOptions {
  readonly platform: typeof BuildPlatform.Type;
  readonly target: string;
  readonly arch: typeof BuildArch.Type;
  readonly version: string | undefined;
  readonly outputDir: string;
  readonly skipBuild: boolean;
  readonly keepStage: boolean;
  readonly signed: boolean;
  readonly verbose: boolean;
  /** The release run's linux-arm64 `dist:cli:archive` manifest, pinned into macOS arm64 apps. */
  readonly vmBackendManifest: string | undefined;
}

interface StagePackageJson {
  readonly name: string;
  readonly version: string;
  readonly buildVersion: string;
  readonly t3codeCommitHash: string;
  readonly private: true;
  readonly description: string;
  readonly homepage: string;
  readonly author: string;
  readonly main: string;
  readonly build: Record<string, unknown>;
  readonly dependencies: Record<string, unknown>;
  readonly devDependencies: {
    readonly electron: string;
  };
  readonly overrides?: Record<string, string>;
  readonly patchedDependencies?: Record<string, string>;
}

const AzureTrustedSigningOptionsConfig = Config.all({
  publisherName: Config.string("AZURE_TRUSTED_SIGNING_PUBLISHER_NAME"),
  endpoint: Config.string("AZURE_TRUSTED_SIGNING_ENDPOINT"),
  certificateProfileName: Config.string("AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME"),
  codeSigningAccountName: Config.string("AZURE_TRUSTED_SIGNING_ACCOUNT_NAME"),
  fileDigest: Config.string("AZURE_TRUSTED_SIGNING_FILE_DIGEST").pipe(Config.withDefault("SHA256")),
  timestampDigest: Config.string("AZURE_TRUSTED_SIGNING_TIMESTAMP_DIGEST").pipe(
    Config.withDefault("SHA256"),
  ),
  timestampRfc3161: Config.string("AZURE_TRUSTED_SIGNING_TIMESTAMP_RFC3161").pipe(
    Config.withDefault("http://timestamp.acs.microsoft.com"),
  ),
});

const BuildEnvConfig = Config.all({
  platform: Config.schema(BuildPlatform, "T3CODE_DESKTOP_PLATFORM").pipe(Config.option),
  target: Config.string("T3CODE_DESKTOP_TARGET").pipe(Config.option),
  arch: Config.schema(BuildArch, "T3CODE_DESKTOP_ARCH").pipe(Config.option),
  version: Config.string("T3CODE_DESKTOP_VERSION").pipe(Config.option),
  outputDir: Config.string("T3CODE_DESKTOP_OUTPUT_DIR").pipe(Config.option),
  skipBuild: Config.boolean("T3CODE_DESKTOP_SKIP_BUILD").pipe(Config.withDefault(false)),
  keepStage: Config.boolean("T3CODE_DESKTOP_KEEP_STAGE").pipe(Config.withDefault(false)),
  signed: Config.boolean("T3CODE_DESKTOP_SIGNED").pipe(Config.withDefault(false)),
  verbose: Config.boolean("T3CODE_DESKTOP_VERBOSE").pipe(Config.withDefault(false)),
  vmBackendManifest: Config.string("F5_VM_BACKEND_MANIFEST").pipe(Config.option),
});

const resolveBooleanFlag = (flag: Option.Option<boolean>, envValue: boolean) =>
  Option.getOrElse(Option.filter(flag, Boolean), () => envValue);
const mergeOptions = <A>(a: Option.Option<A>, b: Option.Option<A>, defaultValue: A) =>
  Option.getOrElse(a, () => Option.getOrElse(b, () => defaultValue));

const resolveBuildOptions = Effect.fn("resolveBuildOptions")(function* (input: BuildCliInput) {
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const env = yield* BuildEnvConfig.asEffect();

  const platform = mergeOptions(
    input.platform,
    env.platform,
    detectHostBuildPlatform(process.platform),
  );

  if (!platform) {
    return yield* new BuildScriptError({
      message: `Unsupported host platform '${process.platform}'.`,
    });
  }

  const target = mergeOptions(input.target, env.target, PLATFORM_CONFIG[platform].defaultTarget);
  const arch = mergeOptions(input.arch, env.arch, getDefaultArch(platform));
  const version = mergeOptions(input.buildVersion, env.version, undefined);
  const outputDir = path.resolve(repoRoot, mergeOptions(input.outputDir, env.outputDir, "release"));

  const skipBuild = resolveBooleanFlag(input.skipBuild, env.skipBuild);
  const keepStage = resolveBooleanFlag(input.keepStage, env.keepStage);
  const signed = resolveBooleanFlag(input.signed, env.signed);
  const verbose = resolveBooleanFlag(input.verbose, env.verbose);
  const vmBackendManifest = Option.getOrUndefined(
    Option.orElse(input.vmBackendManifest, () => env.vmBackendManifest),
  );

  return {
    platform,
    target,
    arch,
    version,
    outputDir,
    skipBuild,
    keepStage,
    signed,
    verbose,
    vmBackendManifest:
      vmBackendManifest === undefined ? undefined : path.resolve(repoRoot, vmBackendManifest),
  } satisfies ResolvedBuildOptions;
});

const commandOutputOptions = (verbose: boolean) =>
  ({
    stdout: verbose ? "inherit" : "ignore",
    stderr: "inherit",
  }) as const;

const runCommand = Effect.fn("runCommand")(function* (command: ChildProcess.Command) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* commandSpawner.spawn(command);
  const exitCode = yield* child.exitCode;

  if (exitCode !== 0) {
    return yield* new BuildScriptError({
      message: `Command exited with non-zero exit code (${exitCode})`,
    });
  }
});

function generateMacIconSet(
  sourcePng: string,
  targetIcns: string,
  tmpRoot: string,
  path: Path.Path,
  verbose: boolean,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const iconsetDir = path.join(tmpRoot, "icon.iconset");
    yield* fs.makeDirectory(iconsetDir, { recursive: true });

    const iconSizes = [16, 32, 128, 256, 512] as const;
    for (const size of iconSizes) {
      yield* runCommand(
        ChildProcess.make({
          ...commandOutputOptions(verbose),
        })`sips -z ${size} ${size} ${sourcePng} --out ${path.join(iconsetDir, `icon_${size}x${size}.png`)}`,
      );

      const retinaSize = size * 2;
      yield* runCommand(
        ChildProcess.make({
          ...commandOutputOptions(verbose),
        })`sips -z ${retinaSize} ${retinaSize} ${sourcePng} --out ${path.join(iconsetDir, `icon_${size}x${size}@2x.png`)}`,
      );
    }

    yield* runCommand(
      ChildProcess.make({
        ...commandOutputOptions(verbose),
      })`iconutil -c icns ${iconsetDir} -o ${targetIcns}`,
    );
  });
}

function stageMacIcons(stageResourcesDir: string, verbose: boolean) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const iconSource = yield* ProductionMacIconSource;
    if (!(yield* fs.exists(iconSource))) {
      return yield* new BuildScriptError({
        message: `Production icon source is missing at ${iconSource}`,
      });
    }

    const tmpRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "t3code-icon-build-",
    });

    const iconPngPath = path.join(stageResourcesDir, "icon.png");
    const iconIcnsPath = path.join(stageResourcesDir, "icon.icns");

    yield* runCommand(
      ChildProcess.make({
        ...commandOutputOptions(verbose),
      })`sips -z 512 512 ${iconSource} --out ${iconPngPath}`,
    );

    yield* generateMacIconSet(iconSource, iconIcnsPath, tmpRoot, path, verbose);
  });
}

function stageLinuxIcons(stageResourcesDir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const iconSource = yield* ProductionLinuxIconSource;
    if (!(yield* fs.exists(iconSource))) {
      return yield* new BuildScriptError({
        message: `Production icon source is missing at ${iconSource}`,
      });
    }

    const iconPath = path.join(stageResourcesDir, "icon.png");
    yield* fs.copyFile(iconSource, iconPath);
  });
}

function stageWindowsIcons(stageResourcesDir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const iconSource = yield* ProductionWindowsIconSource;
    if (!(yield* fs.exists(iconSource))) {
      return yield* new BuildScriptError({
        message: `Production Windows icon source is missing at ${iconSource}`,
      });
    }

    const iconPath = path.join(stageResourcesDir, "icon.ico");
    yield* fs.copyFile(iconSource, iconPath);
  });
}

function validateBundledClientAssets(clientDir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const indexPath = path.join(clientDir, "index.html");
    const indexHtml = yield* fs.readFileString(indexPath);
    const refs = [...indexHtml.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)]
      .map((match) => match[1])
      .filter((value): value is string => value !== undefined);
    const missing: string[] = [];

    for (const ref of refs) {
      const normalizedRef = ref.split("#")[0]?.split("?")[0] ?? "";
      if (!normalizedRef) continue;
      if (normalizedRef.startsWith("http://") || normalizedRef.startsWith("https://")) continue;
      if (normalizedRef.startsWith("data:") || normalizedRef.startsWith("mailto:")) continue;

      const ext = path.extname(normalizedRef);
      if (!ext) continue;

      const relativePath = normalizedRef.replace(/^\/+/, "");
      const assetPath = path.join(clientDir, relativePath);
      if (!(yield* fs.exists(assetPath))) {
        missing.push(normalizedRef);
      }
    }

    if (missing.length > 0) {
      const preview = missing.slice(0, 6).join(", ");
      const suffix = missing.length > 6 ? ` (+${missing.length - 6} more)` : "";
      return yield* new BuildScriptError({
        message: `Bundled client references missing files in ${indexPath}: ${preview}${suffix}. Rebuild web/server artifacts.`,
      });
    }
  });
}

function resolveGitHubPublishConfig(release: boolean):
  | {
      readonly provider: "github";
      readonly owner: string;
      readonly repo: string;
      readonly releaseType: "release";
      readonly channel: string;
    }
  | undefined {
  // Versioned builds always bake the production feed; the override only serves local builds.
  const rawRepo = release
    ? RELEASE_UPDATE_REPOSITORY
    : process.env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim() ||
      process.env.GITHUB_REPOSITORY?.trim() ||
      "";
  if (!rawRepo) return undefined;

  const [owner, repo, ...rest] = rawRepo.split("/");
  if (!owner || !repo || rest.length > 0) return undefined;

  return {
    provider: "github",
    owner,
    repo,
    releaseType: "release",
    channel: process.env.T3CODE_DESKTOP_UPDATE_CHANNEL || "latest",
  };
}

export const createBuildConfig = Effect.fn("createBuildConfig")(function* (
  platform: typeof BuildPlatform.Type,
  target: string,
  productName: string,
  signed: boolean,
  release: boolean,
  arch?: typeof BuildArch.Type,
  webAuthnSigning?: { readonly provisioningProfile: string; readonly entitlements: string },
  /** Set when the stage carries the linux-arm64 backend pin in `apps/desktop/vm-bin`. */
  vmBackendPin = false,
) {
  // Linux VM profiles: macOS arm64 apps carry Lima (staged in native-bin) and may carry the pin.
  const linuxVm = platform === "mac" && arch === "arm64";
  if (vmBackendPin && !linuxVm)
    return yield* new BuildScriptError({
      message: "Only macOS arm64 builds carry the Linux VM backend pin.",
    });
  const repositoryOverride = process.env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim();
  if (release && repositoryOverride && repositoryOverride !== RELEASE_UPDATE_REPOSITORY) {
    return yield* new BuildScriptError({
      message: `Versioned builds use the ${RELEASE_UPDATE_REPOSITORY} update feed; unset T3CODE_DESKTOP_UPDATE_REPOSITORY (${repositoryOverride}).`,
    });
  }
  const buildConfig: Record<string, unknown> = {
    appId: APP_BUNDLE_ID,
    electronFuses: {
      runAsNode: true, // Required by the sandboxed backend until it has a dedicated executable.
      // Encrypts cookie values with the OS key (DPAPI, macOS Keychain). Existing plain cookies stay
      // readable. One-way: once a build with it has run, turning it off leaves the store unreadable,
      // so build-desktop-artifact.test.ts pins it. Off where the key can be unavailable at launch,
      // which makes Chromium delete undecryptable cookies: unsigned macOS builds (Keychain access is
      // tied to a signature that changes per build) and Linux (the backend is picked per launch and
      // may be the fixed-key basic_text) until a Linux backend is pinned.
      enableCookieEncryption: platform === "win" || (platform === "mac" && signed),
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      resetAdHocDarwinSignature: platform === "mac" && !signed,
      enableEmbeddedAsarIntegrityValidation: platform !== "linux",
      onlyLoadAppFromAsar: true,
    },
    productName,
    protocols: DESKTOP_PROTOCOLS,
    artifactName: "F5-${version}-${arch}.${ext}",
    // Separate ZIP entries let macOS updates reuse assets across changes to app.asar.
    asarUnpack: [...DESKTOP_ASAR_UNPACK, ...(platform === "mac" ? [MAC_WEB_ASAR_UNPACK] : [])],
    ...(platform !== "mac"
      ? { afterPack: platform === "linux" ? "linux-after-pack.cjs" : "verify-claude-runtime.cjs" }
      : {}),
    ...(platform !== "linux"
      ? {
          extraResources: [
            { from: "apps/desktop/native-bin", to: "native" },
            ...(vmBackendPin ? [{ from: "apps/desktop/vm-bin", to: "vm" }] : []),
          ],
          ...(signed
            ? {
                afterSign: platform === "mac" ? "notarize-mac.cjs" : "verify-computer-helper.cjs",
              }
            : {}),
        }
      : {}),
    directories: {
      buildResources: "apps/desktop/resources",
    },
  };
  const publishConfig = resolveGitHubPublishConfig(release);
  if (publishConfig) {
    buildConfig.publish = [publishConfig];
  } else if (release) {
    return yield* new BuildScriptError({
      message: "Versioned builds require a resolved update feed.",
    });
  }

  if (platform === "mac") {
    if (
      signed &&
      [
        "CSC_LINK",
        "CSC_KEY_PASSWORD",
        "APPLE_API_KEY",
        "APPLE_API_KEY_ID",
        "APPLE_API_ISSUER",
      ].some((key) => !process.env[key])
    ) {
      return yield* new BuildScriptError({
        message: "Signed macOS builds require all Apple signing and notarization credentials.",
      });
    }
    buildConfig.mac = {
      files: [
        "**/*",
        ...BUILD_OUTPUT_EXCLUSIONS,
        ...EXTRA_RESOURCE_EXCLUSIONS,
        ...FOREIGN_UNIX_PTY_EXCLUSIONS,
        ...resolveMacFileExclusions(arch),
      ],
      target: target === "dmg" ? [target, "zip"] : [target],
      icon: "icon.icns",
      category: "public.app-category.developer-tools",
      extendInfo: DESKTOP_MAC_EXTEND_INFO,
      // The Dock reads the plug-in as files, so it sits beside app.asar, not inside it.
      // `to` is relative to the app's Contents folder.
      extraFiles: [{ from: DOCK_TILE_STAGE_DIR, to: "PlugIns" }],
      ...(signed
        ? {
            hardenedRuntime: true,
            gatekeeperAssess: false,
            // notarize-mac.cjs notarizes in afterSign with longer retries than electron-builder.
            notarize: false,
            entitlements:
              webAuthnSigning?.entitlements ?? "apps/desktop/resources/entitlements.mac.plist",
            ...(webAuthnSigning
              ? { provisioningProfile: webAuthnSigning.provisioningProfile }
              : {}),
            entitlementsInherit: "apps/desktop/resources/entitlements.electron-inherit.plist",
            sign: join(import.meta.dirname, "sign-mac.cjs"),
          }
        : {}),
      binaries: [
        "Contents/Resources/native/f5-computer-helper",
        // Signing a bundle's executable signs and seals the whole bundle.
        `Contents/PlugIns/${DOCK_TILE_PLUGIN}/Contents/MacOS/${DOCK_TILE_EXECUTABLE}`,
        ...(linuxVm ? ["Contents/Resources/native/lima/bin/limactl"] : []),
      ],
    };
  }

  if (platform === "linux") {
    // The static runtime also launches on distributions without libfuse2.
    buildConfig.toolsets = { appimage: "1.0.3" };
    buildConfig.linux = {
      files: [
        "**/*",
        ...BUILD_OUTPUT_EXCLUSIONS,
        ...FOREIGN_UNIX_PTY_EXCLUSIONS,
        "!**/node_modules/node-pty/prebuilds/darwin-*/**/*",
      ],
      target: target === "AppImage" ? [target, "deb"] : [target],
      icon: "icon.png",
      category: "Development",
      synopsis: "Desktop GUI for coding agents",
      maintainer: "Felipe Lopes",
    };
    buildConfig.deb = {
      depends: [
        "libasound2t64 | libasound2",
        "libatspi2.0-0t64 | libatspi2.0-0",
        "libgbm1",
        "libgtk-3-0t64 | libgtk-3-0",
        "libnotify4",
        "libnss3",
        "libsecret-1-0",
        "libuuid1",
        "libxss1",
        "libxtst6",
        "xdg-utils",
      ],
    };
  }

  if (platform === "win") {
    const winConfig: Record<string, unknown> = {
      files: ["**/*", ...BUILD_OUTPUT_EXCLUSIONS, ...EXTRA_RESOURCE_EXCLUSIONS],
      target: [target],
      icon: "icon.ico",
    };
    if (signed) {
      winConfig.azureSignOptions = yield* AzureTrustedSigningOptionsConfig;
      winConfig.signExts = CODEX_WINDOWS_SIGNING_EXCLUSIONS;
    } else {
      // `signAndEditExecutable: false` would also skip rcedit and drop the icon and
      // version metadata. Without a publisherName, updates skip signature checks;
      // the first signed release embeds one for all later updates.
      winConfig.signExecutable = false;
      winConfig.verifyUpdateCodeSignature = false;
    }
    buildConfig.win = winConfig;
    buildConfig.nsis = {
      oneClick: true,
      perMachine: false,
      allowElevation: false,
      createStartMenuShortcut: true,
      createDesktopShortcut: false,
    };
  }

  return buildConfig;
});

const assertPlatformBuildResources = Effect.fn("assertPlatformBuildResources")(function* (
  platform: typeof BuildPlatform.Type,
  stageResourcesDir: string,
  verbose: boolean,
) {
  if (platform === "mac") {
    yield* stageMacIcons(stageResourcesDir, verbose);
    return;
  }

  if (platform === "linux") {
    yield* stageLinuxIcons(stageResourcesDir);
    return;
  }

  if (platform === "win") {
    yield* stageWindowsIcons(stageResourcesDir);
  }
});

const buildDesktopArtifact = Effect.fn("buildDesktopArtifact")(function* (
  options: ResolvedBuildOptions,
) {
  const repoRoot = yield* RepoRoot;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  const platformConfig = PLATFORM_CONFIG[options.platform];
  if (!platformConfig) {
    return yield* new BuildScriptError({
      message: `Unsupported platform '${options.platform}'.`,
    });
  }

  const electronVersion = desktopPackageJson.dependencies.electron;

  const stagedDependencies = yield* Effect.try({
    try: () =>
      stagedDesktopDependencies({
        platform: options.platform,
        arch: options.arch,
        serverDependencies: serverPackageJson.dependencies ?? {},
        desktopDependencies: desktopPackageJson.dependencies,
        catalog: rootPackageJson.workspaces.catalog,
      }),
    catch: (cause) =>
      new BuildScriptError({
        message: `Could not resolve staged desktop dependencies: ${String(cause)}`,
        cause,
      }),
  });

  const appVersion = options.version ?? serverPackageJson.version;
  const commitHash = resolveGitCommitHash(repoRoot);
  const mkdir = options.keepStage ? fs.makeTempDirectory : fs.makeTempDirectoryScoped;
  const stageRoot = yield* mkdir({
    prefix: `t3code-desktop-${options.platform}-stage-`,
  });

  const stageAppDir = path.join(stageRoot, "app");
  const stageResourcesDir = path.join(stageAppDir, "apps/desktop/resources");
  const distDirs = {
    desktopDist: path.join(repoRoot, "apps/desktop/dist-electron"),
    desktopResources: path.join(repoRoot, "apps/desktop/resources"),
    serverDist: path.join(repoRoot, "apps/server/dist"),
  };
  const bundledClientEntry = path.join(distDirs.serverDist, "client/index.html");

  if (!options.skipBuild) {
    yield* Effect.log("[desktop-artifact] Building desktop/server/web artifacts...");
    yield* runCommand(
      ChildProcess.make({
        cwd: repoRoot,
        env: withoutSigningCredentials(process.env),
        extendEnv: false,
        ...commandOutputOptions(options.verbose),
        // Windows needs shell mode to resolve .cmd shims (e.g. bun.cmd).
        shell: process.platform === "win32",
      })`bun run build:desktop`,
    );
  } else {
    yield* Effect.try({
      try: () => verifyWorkspaceBundlePatches(repoRoot),
      catch: (error) =>
        new BuildScriptError({
          message: "Workspace dependency patch check failed: " + String(error),
        }),
    });
  }

  for (const [label, dir] of Object.entries(distDirs)) {
    if (!(yield* fs.exists(dir))) {
      return yield* new BuildScriptError({
        message: `Missing ${label} at ${dir}. Run 'bun run build:desktop' first.`,
      });
    }
  }

  if (!(yield* fs.exists(bundledClientEntry))) {
    return yield* new BuildScriptError({
      message: `Missing bundled server client at ${bundledClientEntry}. Run 'bun run build:desktop' first.`,
    });
  }

  yield* validateBundledClientAssets(path.dirname(bundledClientEntry));

  yield* fs.makeDirectory(path.join(stageAppDir, "apps/desktop"), { recursive: true });
  yield* fs.makeDirectory(path.join(stageAppDir, "apps/server"), { recursive: true });
  const runtimeManifest = process.env.F5_REMOTE_RUNTIME_MANIFEST;
  if (options.version !== undefined && options.platform !== "win" && !runtimeManifest) {
    return yield* new BuildScriptError({
      message: "Versioned macOS and Linux packages require remote runtime pins.",
    });
  }
  if (runtimeManifest && options.platform !== "win") {
    const raw = yield* fs.readFileString(runtimeManifest);
    const release = yield* Effect.try({
      try: () => {
        const pins = parseRelease(JSON.parse(raw));
        if (pins.version !== (options.version ?? serverPackageJson.version))
          throw new Error("Remote runtime pins must match the desktop build version.");
        return {
          ...pins,
          artifacts: [selectArtifact(pins, "linux-x64"), selectArtifact(pins, "linux-arm64")],
        };
      },
      catch: (cause) => new BuildScriptError({ message: String(cause) }),
    });
    yield* fs.writeFileString(
      path.join(stageAppDir, REMOTE_RUNTIME_PINS_FILE),
      JSON.stringify(release),
    );
  }

  yield* Effect.log("[desktop-artifact] Staging release app...");
  yield* fs.copy(distDirs.desktopDist, path.join(stageAppDir, "apps/desktop/dist-electron"));
  yield* fs.copy(distDirs.desktopResources, stageResourcesDir);
  yield* fs.copy(distDirs.serverDist, path.join(stageAppDir, "apps/server/dist"));
  // Local server builds carry development favicons. Always stage production
  // web assets, including when reusing those builds with --skip-build.
  yield* stageProductionWebIcons(repoRoot, path.join(stageAppDir, "apps/server"));
  if (options.platform !== "linux") {
    yield* runCommand(
      ChildProcess.make(
        process.execPath,
        [
          path.join(repoRoot, "scripts/build-computer-helper.ts"),
          "--platform",
          options.platform,
          "--arch",
          options.arch,
          "--required",
        ],
        { cwd: repoRoot, ...commandOutputOptions(options.verbose) },
      ),
    );
    const nativeDir = path.join(
      repoRoot,
      "apps/desktop/dist-native",
      `${options.platform}-${options.arch}`,
    );
    const binary = path.join(
      nativeDir,
      options.platform === "win" ? "f5-computer-helper.exe" : "f5-computer-helper",
    );
    if (!(yield* fs.exists(binary)))
      return yield* new BuildScriptError({ message: `Missing computer helper: ${binary}` });
    yield* fs.copy(nativeDir, path.join(stageAppDir, "apps/desktop/native-bin"));
    for (const hook of ["verify-computer-helper.cjs", "notarize-mac.cjs"])
      yield* fs.copyFile(path.join(repoRoot, "scripts", hook), path.join(stageAppDir, hook));
  }

  if (options.platform === "mac") {
    const dockTileDir = path.join(stageAppDir, DOCK_TILE_STAGE_DIR);
    yield* runCommand(
      ChildProcess.make(
        process.execPath,
        [
          path.join(repoRoot, "scripts/build-dock-tile.ts"),
          "--arch",
          options.arch,
          "--output",
          dockTileDir,
        ],
        { cwd: repoRoot, ...commandOutputOptions(options.verbose) },
      ),
    );
    const executable = path.join(
      dockTileDir,
      DOCK_TILE_PLUGIN,
      "Contents/MacOS",
      DOCK_TILE_EXECUTABLE,
    );
    if (!(yield* fs.exists(executable)))
      return yield* new BuildScriptError({ message: `Missing Dock tile plug-in: ${executable}` });
  }

  // Linux VM profiles (Apple silicon only): the pinned Lima, and the pin of the linux-arm64
  // backend archive the app downloads from this version's release when a VM profile needs it.
  const linuxVm = options.platform === "mac" && options.arch === "arm64";
  if (linuxVm)
    yield* runCommand(
      ChildProcess.make(
        process.execPath,
        [
          path.join(repoRoot, "scripts/stage-lima.ts"),
          "--output",
          path.join(stageAppDir, "apps/desktop/native-bin/lima"),
        ],
        { cwd: repoRoot, ...commandOutputOptions(options.verbose) },
      ),
    );
  if (options.vmBackendManifest !== undefined) {
    if (!linuxVm)
      return yield* new BuildScriptError({
        message: "--vm-backend-manifest applies only to macOS arm64 builds.",
      });
    const raw = yield* fs.readFileString(options.vmBackendManifest);
    yield* Effect.try({
      try: () => parseVmBackendPin(JSON.parse(raw), appVersion),
      catch: (error) =>
        new BuildScriptError({
          message: `The Linux VM backend manifest ${options.vmBackendManifest} is invalid: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });
    yield* fs.makeDirectory(path.join(stageAppDir, "apps/desktop/vm-bin"), { recursive: true });
    yield* fs.writeFileString(
      path.join(stageAppDir, "apps/desktop/vm-bin", VM_BACKEND_MANIFEST_NAME),
      raw,
    );
  } else if (linuxVm && options.version !== undefined) {
    return yield* new BuildScriptError({
      message:
        "Versioned macOS arm64 builds pin the Linux VM backend: pass --vm-backend-manifest with the release's linux-arm64 CLI archive manifest.",
    });
  }

  yield* fs.copyFile(
    path.join(repoRoot, "scripts", "verify-claude-runtime.cjs"),
    path.join(stageAppDir, "verify-claude-runtime.cjs"),
  );
  if (options.platform === "linux") {
    yield* fs.copyFile(
      path.join(repoRoot, "scripts", "linux-after-pack.cjs"),
      path.join(stageAppDir, "linux-after-pack.cjs"),
    );
  }
  yield* assertPlatformBuildResources(options.platform, stageResourcesDir, options.verbose);
  yield* stageProductionAppIcons(repoRoot, stageResourcesDir, options.platform);

  // electron-builder is filtering out stageResourcesDir directory in the AppImage for production
  yield* fs.copy(stageResourcesDir, path.join(stageAppDir, "apps/desktop/prod-resources"));

  const provisioningProfile = process.env.F5_MAC_PROVISIONING_PROFILE?.trim();
  let webAuthnSigning: { provisioningProfile: string; entitlements: string } | undefined;
  if (provisioningProfile) {
    if (options.platform !== "mac" || !options.signed)
      return yield* new BuildScriptError({
        message: "F5_MAC_PROVISIONING_PROFILE requires a signed macOS build.",
      });
    const resolvedProfile = path.resolve(provisioningProfile);
    const base = yield* fs.readFileString(
      path.join(repoRoot, "apps/desktop/resources/entitlements.mac.plist"),
    );
    const entitlements = yield* Effect.try({
      try: () =>
        renderWebAuthnSigningPlist(
          base,
          readMacProvisioningProfile(resolvedProfile),
          APP_BUNDLE_ID,
        ),
      catch: () =>
        new BuildScriptError({
          message: "Could not authorize passkey entitlements from the macOS provisioning profile.",
        }),
    });
    const relative = "apps/desktop/resources/entitlements.webauthn.plist";
    yield* fs.writeFileString(path.join(stageAppDir, relative), entitlements);
    webAuthnSigning = { provisioningProfile: resolvedProfile, entitlements: relative };
  }

  const stagePackageJson: StagePackageJson = {
    name: "f5-desktop",
    version: appVersion,
    buildVersion: appVersion,
    t3codeCommitHash: commitHash,
    private: true,
    description: "F5 desktop app",
    homepage: "https://github.com/lopes-felipe/f5",
    author: "Felipe Lopes",
    main: "apps/desktop/dist-electron/boot.js",
    build: yield* createBuildConfig(
      options.platform,
      options.target,
      desktopPackageJson.productName ?? "F5",
      options.signed,
      options.version !== undefined,
      options.arch,
      webAuthnSigning,
      options.vmBackendManifest !== undefined,
    ),
    dependencies: stagedDependencies,
    devDependencies: {
      electron: electronVersion,
    },
    ...(rootPackageJson.overrides ? { overrides: rootPackageJson.overrides } : {}),
    // Retain the root patches when resolving any dependencies left outside the bundles.
    ...(rootPackageJson.patchedDependencies
      ? { patchedDependencies: rootPackageJson.patchedDependencies }
      : {}),
  };

  const stagePackageJsonString = yield* encodeJsonString(stagePackageJson);
  yield* fs.writeFileString(path.join(stageAppDir, "package.json"), `${stagePackageJsonString}\n`);
  if (stagePackageJson.patchedDependencies)
    yield* fs.copy(path.join(repoRoot, "patches"), path.join(stageAppDir, "patches"));

  const stagedInstall = (args: string[]) =>
    runCommand(
      ChildProcess.make(
        process.execPath,
        [path.join(repoRoot, "scripts/retry-install.ts"), ...args],
        {
          cwd: stageAppDir,
          env: withoutSigningCredentials(process.env),
          extendEnv: false,
          ...commandOutputOptions(options.verbose),
        },
      ),
    );
  // `bun install --production` never saves a lockfile, so resolve one first and
  // audit it before anything is installed or any install script runs. Seeding the
  // stage with the root lock keeps every root-locked version, including nested
  // duplicates, instead of re-resolving the manifest's ranges against the registry.
  const rootLock = requireReadLock(path.join(repoRoot, "bun.lock"), "utf8");
  yield* fs.writeFileString(
    path.join(stageAppDir, "bun.lock"),
    seedStagedLockfile(rootLock, stagePackageJson),
  );
  yield* Effect.log("[desktop-artifact] Resolving staged dependencies...");
  yield* stagedInstall(["--lockfile-only", "--ignore-scripts"]);

  const stagedLock = requireReadLock(path.join(stageAppDir, "bun.lock"), "utf8");
  yield* Effect.try({
    try: () => verifyStagedLockfile(rootLock, stagedLock),
    catch: (error) =>
      new BuildScriptError({ message: `Staged dependency audit failed: ${String(error)}` }),
  });
  yield* Effect.log("[desktop-artifact] Installing staged production dependencies...");
  yield* stagedInstall(["--production", "--frozen-lockfile"]);
  const { patchedDependencies } = stagePackageJson;
  if (patchedDependencies)
    yield* Effect.try({
      try: () =>
        verifyAppliedPatches(stageAppDir, selectStagedPatches(stagedLock, patchedDependencies)),
      catch: (error) =>
        new BuildScriptError({ message: `Staged dependency patch check failed: ${String(error)}` }),
    });
  yield* fs.makeDirectory(options.outputDir, { recursive: true });
  yield* fs.copyFile(
    path.join(stageAppDir, "bun.lock"),
    path.join(options.outputDir, `staged-${options.platform}-${options.arch}.lock`),
  );

  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
  };
  for (const [key, value] of Object.entries(buildEnv)) {
    if (value === "") {
      delete buildEnv[key];
    }
  }
  if (options.platform === "linux") buildEnv.XZ_DEFAULTS = "-T0";
  if (!options.signed) {
    buildEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    delete buildEnv.CSC_LINK;
    delete buildEnv.CSC_KEY_PASSWORD;
    delete buildEnv.APPLE_API_KEY;
    delete buildEnv.APPLE_API_KEY_ID;
    delete buildEnv.APPLE_API_ISSUER;
    // A stray Windows certificate would otherwise sign and embed a publisherName.
    delete buildEnv.WIN_CSC_LINK;
    delete buildEnv.WIN_CSC_KEY_PASSWORD;
  }

  if (process.platform === "win32") {
    const python = resolvePythonForNodeGyp();
    if (python) {
      buildEnv.PYTHON = python;
      buildEnv.npm_config_python = python;
    }
    // Let node-gyp pick the newest supported Visual Studio: pinning a year rejects
    // every other install, and windows-latest now ships only VS 2026.
  }

  yield* Effect.log(
    `[desktop-artifact] Building ${options.platform}/${options.target} (arch=${options.arch}, version=${appVersion})...`,
  );
  // Run the pinned package's own entry point with this Node instead of a
  // node_modules/.bin shim: bun creates no .cmd shims on Windows, and this
  // avoids shell mode on every platform.
  const electronBuilderPackage = path.join(repoRoot, "node_modules", "electron-builder");
  const electronBuilderCli = path.join(electronBuilderPackage, "cli.js");
  const installedElectronBuilder = yield* fs
    .readFileString(path.join(electronBuilderPackage, "package.json"))
    .pipe(
      Effect.map((text) => (JSON.parse(text) as { version?: string }).version),
      Effect.catch(() => Effect.succeed(undefined)),
    );
  if (
    installedElectronBuilder !== rootPackageJson.devDependencies["electron-builder"] ||
    !(yield* fs.exists(electronBuilderCli))
  ) {
    return yield* new BuildScriptError({
      message: `Pinned electron-builder ${rootPackageJson.devDependencies["electron-builder"]} was not found at ${electronBuilderPackage} (found ${installedElectronBuilder ?? "none"}). Run bun install first.`,
    });
  }
  yield* runCommand(
    ChildProcess.make(
      process.execPath,
      [electronBuilderCli, platformConfig.cliFlag, `--${options.arch}`, "--publish", "never"],
      {
        cwd: stageAppDir,
        env: buildEnv,
        // electron-builder reports its errors on stdout, so never hide it.
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );

  const stageDistDir = path.join(stageAppDir, "dist");
  if (!(yield* fs.exists(stageDistDir))) {
    return yield* new BuildScriptError({
      message: `Build completed but dist directory was not found at ${stageDistDir}`,
    });
  }

  if (options.platform === "win" && options.version !== undefined) {
    const unpacked = options.arch === "x64" ? "win-unpacked" : `win-${options.arch}-unpacked`;
    const appUpdatePath = path.join(stageDistDir, unpacked, "resources", "app-update.yml");
    const appUpdate = yield* fs.readFileString(appUpdatePath).pipe(
      Effect.mapError(
        (cause) =>
          new BuildScriptError({
            message: `Packaged update feed missing at ${appUpdatePath}`,
            cause,
          }),
      ),
    );
    yield* Effect.try({
      try: () =>
        verifyAppUpdateConfig(appUpdate, {
          channel: process.env.T3CODE_DESKTOP_UPDATE_CHANNEL || "latest",
          publisherName: options.signed
            ? process.env.AZURE_TRUSTED_SIGNING_PUBLISHER_NAME
            : undefined,
        }),
      catch: (cause) =>
        new BuildScriptError({
          message: `Packaged update feed is invalid: ${String(cause)}`,
          cause,
        }),
    });
  }

  const stageEntries = yield* fs.readDirectory(stageDistDir);
  yield* fs.makeDirectory(options.outputDir, { recursive: true });

  const copiedArtifacts: string[] = [];
  for (const entry of stageEntries) {
    const from = path.join(stageDistDir, entry);
    const stat = yield* fs.stat(from).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!stat || stat.type !== "File") continue;

    const to = path.join(options.outputDir, entry);
    yield* fs.copyFile(from, to);
    copiedArtifacts.push(to);
  }

  if (copiedArtifacts.length === 0) {
    return yield* new BuildScriptError({
      message: `Build completed but no files were produced in ${stageDistDir}`,
    });
  }

  yield* Effect.log("[desktop-artifact] Done. Artifacts:").pipe(
    Effect.annotateLogs({ artifacts: copiedArtifacts }),
  );
});

const buildDesktopArtifactCli = Command.make("build-desktop-artifact", {
  platform: Flag.choice("platform", BuildPlatform.literals).pipe(
    Flag.withDescription("Build platform (env: T3CODE_DESKTOP_PLATFORM)."),
    Flag.optional,
  ),
  target: Flag.string("target").pipe(
    Flag.withDescription(
      "Artifact target, for example dmg/AppImage/nsis (env: T3CODE_DESKTOP_TARGET).",
    ),
    Flag.optional,
  ),
  arch: Flag.choice("arch", BuildArch.literals).pipe(
    Flag.withDescription("Build arch, for example arm64/x64/universal (env: T3CODE_DESKTOP_ARCH)."),
    Flag.optional,
  ),
  buildVersion: Flag.string("build-version").pipe(
    Flag.withDescription("Artifact version metadata (env: T3CODE_DESKTOP_VERSION)."),
    Flag.optional,
  ),
  outputDir: Flag.string("output-dir").pipe(
    Flag.withDescription("Output directory for artifacts (env: T3CODE_DESKTOP_OUTPUT_DIR)."),
    Flag.optional,
  ),
  skipBuild: Flag.boolean("skip-build").pipe(
    Flag.withDescription(
      "Skip `bun run build:desktop` and use existing dist artifacts (env: T3CODE_DESKTOP_SKIP_BUILD).",
    ),
    Flag.optional,
  ),
  keepStage: Flag.boolean("keep-stage").pipe(
    Flag.withDescription("Keep temporary staging files (env: T3CODE_DESKTOP_KEEP_STAGE)."),
    Flag.optional,
  ),
  signed: Flag.boolean("signed").pipe(
    Flag.withDescription(
      "Enable signing/notarization discovery; Windows uses Azure Trusted Signing (env: T3CODE_DESKTOP_SIGNED).",
    ),
    Flag.optional,
  ),
  verbose: Flag.boolean("verbose").pipe(
    Flag.withDescription("Stream subprocess stdout (env: T3CODE_DESKTOP_VERBOSE)."),
    Flag.optional,
  ),
  vmBackendManifest: Flag.string("vm-backend-manifest").pipe(
    Flag.withDescription(
      "macOS arm64: the linux-arm64 CLI archive manifest to pin for Linux VM profiles; required for versioned builds (env: F5_VM_BACKEND_MANIFEST).",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Build a desktop artifact for T3 Code."),
  Command.withHandler((input) => Effect.flatMap(resolveBuildOptions(input), buildDesktopArtifact)),
);

const cliRuntimeLayer = Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Command.run(buildDesktopArtifactCli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(cliRuntimeLayer),
    NodeRuntime.runMain,
  );
}
