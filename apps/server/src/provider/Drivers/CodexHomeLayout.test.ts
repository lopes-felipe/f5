import * as NodeServices from "@effect/platform-node/NodeServices";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";

import { CodexSettings } from "@t3tools/contracts";
import {
  CODEX_SHADOW_MANAGED_FILES_MANIFEST,
  CodexShadowHomeError,
  materializeCodexShadowHome,
  normalizeWindowsLinkPath,
  hasKnownFileIdentity,
  resolveCodexHomeLayout,
  codexResetCreditIdentity,
  resolveCodexInstanceHomePaths,
} from "./CodexHomeLayout.ts";

const decodeCodexSettings = (input: {
  readonly enabled?: boolean;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly customModels?: readonly string[];
  readonly binaryPath?: string;
}): CodexSettings => Schema.decodeSync(CodexSettings)(input);

const makeTempDir = Effect.fn("CodexHomeLayout.test.makeTempDir")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTextFile = Effect.fn("CodexHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

it.layer(NodeServices.layer)("CodexHomeLayout", (it) => {
  it("never treats unknown Windows inode identities as proof of a hard link", () => {
    for (const ino of [
      undefined,
      null,
      0,
      0n,
      -1,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      "123",
    ]) {
      expect(hasKnownFileIdentity(ino)).toBe(false);
    }
    expect(hasKnownFileIdentity(42)).toBe(true);
    expect(hasKnownFileIdentity(42n)).toBe(true);
  });
  it("normalizes Windows junction targets for stable drift checks", () => {
    expect(normalizeWindowsLinkPath("\\\\?\\C:\\Users\\Test\\Codex\\")).toBe(
      "c:\\users\\test\\codex",
    );
    expect(normalizeWindowsLinkPath("c:/users/test/codex")).toBe("c:\\users\\test\\codex");
    expect(normalizeWindowsLinkPath("\\\\?\\UNC\\Server\\Share\\Codex\\")).toBe(
      "\\\\server\\share\\codex",
    );
  });

  describe("resolveCodexHomeLayout", () => {
    it.effect("preserves existing reset-credit identities without conflating missing homes", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = yield* makeTempDir("f5-codex-reset-identity-");
        const legacyIdentity = `codex-home:${createHash("sha256").update(realpathSync(home)).digest("hex")}`;
        expect(codexResetCreditIdentity(home)).toBe(legacyIdentity);
        const missingHome = path.join(home, "missing", "work");
        expect(codexResetCreditIdentity(missingHome)).not.toBe(
          codexResetCreditIdentity(missingHome + " "),
        );
        expect(codexResetCreditIdentity(missingHome + " ")).toBe(
          `codex-home:${createHash("sha256")
            .update(missingHome + " ")
            .digest("hex")}`,
        );
      }),
    );

    it.effect("preserves configured home names through decoding and runtime resolution", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const rawHome = path.join("accounts", " shared ");
        const rawShadow = path.join("accounts", " private ");
        const config = decodeCodexSettings({ homePath: rawHome, shadowHomePath: rawShadow });
        expect(config.homePath).toBe(rawHome);
        expect(config.shadowHomePath).toBe(rawShadow);
        const layout = yield* resolveCodexHomeLayout(config);
        expect(layout.sharedHomePath).toBe(path.resolve(rawHome));
        expect(layout.effectiveHomePath).toBe(path.resolve(rawShadow));
        expect(
          resolveCodexInstanceHomePaths({ config, managed: false, inheritedCodexHome: "/ignored" }),
        ).toEqual([path.resolve(rawHome), path.resolve(rawShadow)]);
      }),
    );

    it.effect("keeps integration home paths aligned with runtime paths containing whitespace", () =>
      Effect.gen(function* () {
        for (const fixture of [
          { config: {}, inherited: "/accounts/environment " },
          { config: {}, inherited: " /accounts/environment" },
          { config: { homePath: "/accounts/explicit " }, inherited: "/ignored" },
          { config: { homePath: " /accounts/explicit" }, inherited: "/ignored" },
          { config: { homePath: "   " }, inherited: "/accounts/environment " },
          { config: {}, inherited: "   " },
          { config: { homePath: "/shared ", shadowHomePath: " /shadow " }, inherited: "/ignored" },
        ]) {
          const config = decodeCodexSettings(fixture.config);
          for (const managed of [false, true]) {
            const homes = resolveCodexInstanceHomePaths({
              config,
              managed,
              inheritedCodexHome: fixture.inherited,
            });
            if (managed && !config.homePath.trim()) {
              expect(homes).toEqual([]);
              continue;
            }
            const layout = yield* resolveCodexHomeLayout(config, managed, fixture.inherited);
            expect(homes).toEqual(
              layout.mode === "authOverlay"
                ? [layout.sharedHomePath, layout.effectiveHomePath]
                : [layout.sharedHomePath],
            );
          }
        }
      }),
    );

    it.effect("uses the instance environment home for runtime and continuation", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        for (const home of ["/accounts/work", "/accounts/personal", "/accounts/work "]) {
          const layout = yield* resolveCodexHomeLayout(decodeCodexSettings({}), false, home);
          expect(layout.effectiveHomePath).toBe(path.resolve(home));
          expect(layout.continuationKey).toBe(`codex:home:${path.resolve(home)}`);
        }
        const explicit = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: "/explicit" }),
          false,
          "/environment",
        );
        expect(explicit.continuationKey).toBe(`codex:home:${path.resolve("/explicit")}`);
        const overlay = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: "/shared", shadowHomePath: "/shadow" }),
          false,
          "/environment",
        );
        expect(overlay.continuationKey).toBe(`codex:home:${path.resolve("/shared")}`);
        expect(overlay.effectiveHomePath).toBe(path.resolve("/shadow"));
      }),
    );

    it.effect("uses direct CODEX_HOME when no shadow home is configured", () =>
      Effect.gen(function* () {
        const homePath = yield* makeTempDir("t3code-codex-home-");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath,
          }),
        );

        expect(layout).toMatchObject({
          mode: "direct",
          sharedHomePath: homePath,
          effectiveHomePath: homePath,
          continuationKey: `codex:home:${homePath}`,
        });
      }),
    );

    it.effect("uses the shared home for continuation and the shadow home for runtime", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        expect(layout).toMatchObject({
          mode: "authOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: shadowHome,
          continuationKey: `codex:home:${sharedHome}`,
        });
      }),
    );
  });

  describe("materializeCodexShadowHome", () => {
    it.effect("materializes a shadow home with shared state links and private auth", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"));
        yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
        yield* writeTextFile(path.join(sharedHome, "models_cache.json"), '{"models":["shared"]}\n');
        const localCache = "models_cache.codex_work_desktop.json";
        const linkedCache = "models_cache.codex_work_cca.json";
        const sharedOnlyCache = "models_cache.orbit_cca_desktop.json";
        yield* writeTextFile(path.join(sharedHome, localCache), "shared");
        yield* writeTextFile(path.join(sharedHome, linkedCache), "shared");
        yield* writeTextFile(path.join(sharedHome, sharedOnlyCache), "shared");
        yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');
        yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
        yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
        yield* writeTextFile(path.join(shadowHome, localCache), "shadow");
        if (process.platform !== "win32") {
          yield* fileSystem.symlink(
            path.join(sharedHome, "models_cache.json"),
            path.join(shadowHome, "models_cache.json"),
          );
          yield* fileSystem.symlink(
            path.join(sharedHome, linkedCache),
            path.join(shadowHome, linkedCache),
          );
        }

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* materializeCodexShadowHome(layout);
        yield* materializeCodexShadowHome(layout);

        expect(yield* fileSystem.readFileString(path.join(shadowHome, localCache))).toBe("shadow");
        expect(yield* fileSystem.readFileString(path.join(sharedHome, localCache))).toBe("shared");
        expect(yield* fileSystem.readFileString(path.join(sharedHome, linkedCache))).toBe("shared");
        expect(yield* fileSystem.exists(path.join(shadowHome, linkedCache))).toBe(false);
        expect(yield* fileSystem.exists(path.join(shadowHome, sharedOnlyCache))).toBe(false);

        const sessionsTarget = yield* fileSystem.readLink(path.join(shadowHome, "sessions"));
        const configPath = path.join(shadowHome, "config.toml");
        const sharedConfigPath = path.join(sharedHome, "config.toml");
        const modelsCacheExists = yield* fileSystem.exists(
          path.join(shadowHome, "models_cache.json"),
        );
        const authLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "auth.json"))
          .pipe(Effect.result);
        const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));

        if (process.platform === "win32") {
          expect(normalizeWindowsLinkPath(sessionsTarget)).toBe(
            normalizeWindowsLinkPath(path.join(sharedHome, "sessions")),
          );
          const [configStat, sharedConfigStat] = yield* Effect.all([
            fileSystem.stat(configPath),
            fileSystem.stat(sharedConfigPath),
          ]);
          expect(configStat.ino).toBe(sharedConfigStat.ino);
          yield* fileSystem.writeFileString(sharedConfigPath, 'model = "gpt-5.1-codex"\n');
          expect(yield* fileSystem.readFileString(configPath)).toContain("gpt-5.1-codex");
        } else {
          expect(sessionsTarget).toBe(path.join(sharedHome, "sessions"));
          expect(yield* fileSystem.readLink(configPath)).toBe(sharedConfigPath);
        }
        expect(modelsCacheExists).toBe(false);
        expect(authLinkResult._tag).toBe("Failure");
        expect(authContents).toContain("shadow");
      }),
    );

    it.effect("accepts Codex-created shadow-local runtime directories", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        yield* fileSystem.makeDirectory(path.join(sharedHome, "log"));
        yield* fileSystem.makeDirectory(path.join(sharedHome, "memories"));
        yield* fileSystem.makeDirectory(path.join(sharedHome, "tmp"));
        yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
        yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
        yield* fileSystem.makeDirectory(path.join(shadowHome, "log"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(shadowHome, "memories"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(shadowHome, "tmp"), { recursive: true });

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* materializeCodexShadowHome(layout);

        const configPath = path.join(shadowHome, "config.toml");
        const logLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "log"))
          .pipe(Effect.result);
        const memoriesLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "memories"))
          .pipe(Effect.result);
        const tmpLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "tmp"))
          .pipe(Effect.result);

        if (process.platform === "win32") {
          const [configStat, sharedConfigStat] = yield* Effect.all([
            fileSystem.stat(configPath),
            fileSystem.stat(path.join(sharedHome, "config.toml")),
          ]);
          expect(configStat.ino).toBe(sharedConfigStat.ino);
        } else {
          expect(yield* fileSystem.readLink(configPath)).toBe(path.join(sharedHome, "config.toml"));
        }
        expect(logLinkResult._tag).toBe("Failure");
        expect(memoriesLinkResult._tag).toBe("Failure");
        expect(tmpLinkResult._tag).toBe("Failure");
      }),
    );

    it.effect.skipIf(process.platform === "win32")(
      "replaces Codex-created local runtime locks with the shared ones",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, ".sqlite-maintenance.lock"), "");
          yield* fileSystem.makeDirectory(path.join(sharedHome, "mcp-oauth-locks"));
          yield* writeTextFile(path.join(shadowHome, ".sqlite-maintenance.lock"), "");
          yield* writeTextFile(path.join(shadowHome, "mcp-oauth-locks", "server.lock"), "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          expect(
            yield* fileSystem.readLink(path.join(shadowHome, ".sqlite-maintenance.lock")),
          ).toBe(path.join(sharedHome, ".sqlite-maintenance.lock"));
          expect(yield* fileSystem.readLink(path.join(shadowHome, "mcp-oauth-locks"))).toBe(
            path.join(sharedHome, "mcp-oauth-locks"),
          );
        }),
    );

    it.effect.skipIf(process.platform === "win32")(
      "keeps the shadow auth.lock private instead of rejecting it as a conflict",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "auth.lock"), "");
          yield* writeTextFile(path.join(shadowHome, "auth.lock"), "");
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          const authLockLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.lock"))
            .pipe(Effect.result);
          expect(authLockLinkResult._tag).toBe("Failure");
          expect(yield* fileSystem.exists(path.join(shadowHome, "auth.lock"))).toBe(true);
        }),
    );

    it.effect.skipIf(process.platform === "win32")(
      "detaches an auth.lock symlink left by an earlier shared setup",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "auth.lock"), "");
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* fileSystem.symlink(
            path.join(sharedHome, "auth.lock"),
            path.join(shadowHome, "auth.lock"),
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.exists(path.join(shadowHome, "auth.lock"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(sharedHome, "auth.lock"))).toBe(true);
        }),
    );

    for (const [kind, entryName] of [
      ["copy", "auth.lock"],
      ["hardLink", "models_cache.codex_work_desktop.json"],
    ] as const) {
      it.effect("detaches and untracks an F5-managed Windows " + kind + " for " + entryName, () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedFile = path.join(sharedHome, entryName);
          const shadowFile = path.join(shadowHome, entryName);
          const manifestPath = path.join(shadowHome, CODEX_SHADOW_MANAGED_FILES_MANIFEST);
          yield* writeTextFile(sharedFile, "");
          yield* fileSystem.makeDirectory(shadowHome);
          if (kind === "hardLink") {
            yield* fileSystem.link(sharedFile, shadowFile);
          } else {
            yield* fileSystem.copyFile(sharedFile, shadowFile);
          }
          const info = yield* fileSystem.stat(shadowFile);
          yield* fileSystem.writeFileString(
            manifestPath,
            JSON.stringify({
              version: 1,
              files: {
                [entryName]: {
                  target: normalizeWindowsLinkPath(sharedFile),
                  kind,
                  fingerprint: {
                    dev: String(info.dev),
                    ino: info.ino === undefined ? null : String(info.ino),
                    size: String(info.size),
                    mtimeMs: info.mtime?.getTime() ?? null,
                  },
                },
              },
            }),
          );
          const contents = kind === "hardLink" ? "Cache updated after linking" : "";
          if (kind === "hardLink") yield* fileSystem.writeFileString(sharedFile, contents);

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout, {
            platform: "win32",
            forceWindowsFileCopy: true,
          });

          expect(yield* fileSystem.exists(shadowFile)).toBe(false);
          expect(yield* fileSystem.readFileString(sharedFile)).toBe(contents);
          const manifest = JSON.parse(yield* fileSystem.readFileString(manifestPath)) as {
            files: Record<string, unknown>;
          };
          expect(manifest.files[entryName]).toBeUndefined();
        }),
      );
    }

    it.effect.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "keeps local thread writer locks when a live writer blocks their replacement",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const shadowLocks = path.join(shadowHome, "thread-writer-locks");
          const blocked = path.join(shadowLocks, "blocked");
          yield* writeTextFile(path.join(blocked, "entry"), "");
          yield* fileSystem.chmod(blocked, 0o500);
          yield* Effect.addFinalizer(() => fileSystem.chmod(blocked, 0o700).pipe(Effect.ignore));

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          expect((yield* fileSystem.readLink(shadowLocks).pipe(Effect.result))._tag).toBe(
            "Failure",
          );
          expect(yield* fileSystem.exists(path.join(blocked, "entry"))).toBe(true);
          expect(yield* fileSystem.readLink(path.join(shadowHome, "sessions"))).toBe(
            path.join(sharedHome, "sessions"),
          );
        }),
    );

    it.effect.skipIf(process.platform === "win32")(
      "shares local thread writer locks once no writer still holds one",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const shadowLocks = path.join(shadowHome, "thread-writer-locks");
          const threadLock = path.join(shadowLocks, "019a0000-0000-7000-8000-000000000000.lock");

          yield* writeTextFile(path.join(shadowLocks, ".coordination.lock"), "");
          yield* writeTextFile(path.join(shadowLocks, ".DS_Store"), "");
          yield* writeTextFile(threadLock, "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.exists(threadLock)).toBe(true);

          yield* fileSystem.remove(threadLock);
          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.readLink(shadowLocks)).toBe(
            path.join(sharedHome, "thread-writer-locks"),
          );
        }),
    );

    it.effect.skipIf(process.platform === "win32")(
      "keeps Finder metadata local across repeated shadow home setup",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowHome = yield* makeTempDir("t3code-codex-shadow-");
          const sharedMetadata = path.join(sharedHome, ".DS_Store");
          const shadowMetadata = path.join(shadowHome, ".DS_Store");

          yield* writeTextFile(sharedMetadata, "shared Finder metadata");
          yield* writeTextFile(shadowMetadata, "shadow Finder metadata");
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.readFileString(shadowMetadata)).toBe("shadow Finder metadata");
          yield* fileSystem.remove(shadowMetadata);
          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.exists(shadowMetadata)).toBe(false);

          yield* writeTextFile(shadowMetadata, "shadow Finder metadata");
          yield* materializeCodexShadowHome(layout);
          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.readFileString(sharedMetadata)).toBe("shared Finder metadata");
          expect(yield* fileSystem.readFileString(shadowMetadata)).toBe("shadow Finder metadata");
          expect(yield* fileSystem.readLink(path.join(shadowHome, "sessions"))).toBe(
            path.join(sharedHome, "sessions"),
          );
        }),
    );

    it.effect("refreshes an F5-managed cross-volume copy on later materializations", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        const sharedConfig = path.join(sharedHome, "config.toml");
        const shadowConfig = path.join(shadowHome, "config.toml");
        yield* writeTextFile(sharedConfig, 'model = "first"\n');

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );
        const copyOptions = { platform: "win32", forceWindowsFileCopy: true } as const;

        yield* materializeCodexShadowHome(layout, copyOptions);
        expect(yield* fileSystem.readFileString(shadowConfig)).toContain("first");
        expect(
          yield* fileSystem.exists(path.join(shadowHome, CODEX_SHADOW_MANAGED_FILES_MANIFEST)),
        ).toBe(true);

        yield* fileSystem.writeFileString(sharedConfig, 'model = "second"\n');
        yield* materializeCodexShadowHome(layout, copyOptions);
        expect(yield* fileSystem.readFileString(shadowConfig)).toContain("second");
      }),
    );

    it.effect("relinks an owned Windows hard link when the shared file inode changes", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        const sharedConfig = path.join(sharedHome, "config.toml");
        const shadowConfig = path.join(shadowHome, "config.toml");
        yield* writeTextFile(sharedConfig, 'model = "first"\n');

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );
        const windowsOptions = { platform: "win32" } as const;
        yield* materializeCodexShadowHome(layout, windowsOptions);

        yield* fileSystem.remove(sharedConfig);
        yield* fileSystem.writeFileString(sharedConfig, 'model = "replacement"\n');
        yield* materializeCodexShadowHome(layout, windowsOptions);

        const [sharedStat, shadowStat] = yield* Effect.all([
          fileSystem.stat(sharedConfig),
          fileSystem.stat(shadowConfig),
        ]);
        expect(shadowStat.ino).toBe(sharedStat.ino);
        expect(yield* fileSystem.readFileString(shadowConfig)).toContain("replacement");
      }),
    );

    it.effect("rejects shadow homes that point at the shared home", () =>
      Effect.gen(function* () {
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: sharedHome,
          }),
        );

        const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

        expect(error).toBeInstanceOf(CodexShadowHomeError);
      }),
    );

    it.effect("rejects shared entries that already exist in the shadow home as real files", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
        yield* writeTextFile(path.join(shadowHome, "config.toml"), 'model = "local"\n');

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

        expect(error.detail).toContain("already exists and is not an F5-managed link or copy");
      }),
    );
  });
});
