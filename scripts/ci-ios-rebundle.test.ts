import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  compareBundles,
  HIDDEN_IOS_DIR,
  rebundleEnv,
  resolveInputs,
  verify,
} from "./ci-ios-rebundle.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const scratch = () => {
  const directory = mkdtempSync(join(tmpdir(), "f5-ios-rebundle-"));
  directories.push(directory);
  return directory;
};

const inputs = {
  mobileDir: "/repo/apps/mobile",
  productsDir: "/tmp/products",
  node: "/usr/bin/node",
  reactNativeDir: "/repo/node_modules/react-native",
  expoCli: "/repo/node_modules/@expo/cli/build/src/index.js",
  hermesc: "/repo/node_modules/hermes-compiler/hermesc/osx-bin/hermesc",
  entryFile: "/repo/apps/mobile/index.ts",
};

describe("iOS rebundle", () => {
  it("gives React Native's bundle phase the environment Xcode gives it", () => {
    const env = rebundleEnv(inputs, {
      PATH: "/bin",
      CI: "1",
      PODS_ROOT: "/stale/Pods",
      PRODUCT_SETTINGS_PATH: "/stale/Info.plist",
    });
    expect(env).toEqual({
      PATH: "/bin",
      CI: "1",
      CONFIGURATION: "Release",
      PLATFORM_NAME: "iphonesimulator",
      SDK_NAME: "iphonesimulator",
      CONFIGURATION_BUILD_DIR: "/tmp/products",
      UNLOCALIZED_RESOURCES_FOLDER_PATH: "F5.app",
      PROJECT_ROOT: "/repo/apps/mobile",
      NODE_BINARY: "/usr/bin/node",
      CLI_PATH: inputs.expoCli,
      BUNDLE_COMMAND: "export:embed",
      ENTRY_FILE: "/repo/apps/mobile/index.ts",
      HERMES_CLI_PATH: inputs.hermesc,
      F5_IOS_SMOKE_STORAGE: "1",
    });
  });

  it("resolves the bundler, hermesc and the entry file from the repository", () => {
    const resolved = resolveInputs("products");
    // The script only runs on macOS, but the suite also runs on Windows.
    const posix = (path: string) => path.replaceAll("\\", "/");
    expect(resolved.productsDir).toBe(resolve("products"));
    expect(resolved.mobileDir).toBe(resolve(import.meta.dirname, "../apps/mobile"));
    expect(posix(resolved.expoCli)).toMatch(/@expo\/cli\/build\/src\/index\.js$/);
    expect(posix(resolved.hermesc)).toMatch(/hermes-compiler\/hermesc\/osx-bin\/hermesc$/);
    expect(existsSync(resolved.hermesc)).toBe(true);
    expect(existsSync(join(resolved.reactNativeDir, "scripts", "react-native-xcode.sh"))).toBe(
      true,
    );
    expect(posix(resolved.entryFile)).toBe(posix(join(resolved.mobileDir, "index.ts")));
  });

  describe("comparison with Xcode's products", () => {
    const write = (root: string, path: string, content: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    };
    // The first 12 bytes stand in for the Hermes magic number and bytecode version.
    const header = "HERMES-v0099";
    const products = () => {
      const expected = scratch();
      const actual = scratch();
      for (const root of [expected, actual]) {
        write(root, "main.jsbundle", "metro");
        write(root, "F5.app/assets/icon.png", "png");
      }
      write(expected, "F5.app/main.jsbundle", `${header}-body-1`);
      write(actual, "F5.app/main.jsbundle", `${header}-body-2`);
      return { expected, actual };
    };

    it("passes matching bundles and only notes bytecode differences past the header", () => {
      const { expected, actual } = products();
      expect(compareBundles(expected, actual)).toEqual({
        errors: [],
        notes: [
          "The Hermes bytecode differs past its header (hermesc output is not reproducible).",
        ],
      });
    });

    it("fails on a different Metro bundle or different, missing or extra assets", () => {
      const { expected, actual } = products();
      write(actual, "main.jsbundle", "changed");
      write(actual, "F5.app/assets/icon.png", "other bytes");
      write(actual, "F5.app/assets/extra.png", "png");
      write(expected, "F5.app/assets/gone.png", "png");
      expect(compareBundles(expected, actual).errors).toEqual([
        "The Metro bundle differs from the one Xcode built.",
        "The bundled assets differ (missing: gone.png; extra: extra.png; changed: icon.png).",
      ]);
    });

    it("fails when the bytecode is missing, empty or has another header", () => {
      const { expected, actual } = products();
      write(actual, "F5.app/main.jsbundle", "HERMES-v0098-body-1");
      expect(compareBundles(expected, actual).errors).toEqual([
        "The rebundled Hermes bytecode has a different magic number or version.",
      ]);
      write(actual, "F5.app/main.jsbundle", "");
      expect(compareBundles(expected, actual).errors).toEqual([
        "The rebundled app has no Hermes bytecode.",
      ]);
      rmSync(join(actual, "F5.app", "main.jsbundle"));
      expect(compareBundles(expected, actual).errors).toEqual([
        "The rebundled app has no Hermes bytecode.",
      ]);
    });
  });

  describe("verify", () => {
    const put = (path: string, content: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    };
    /** A repository with a generated ios/ project and Xcode products to verify. */
    const setup = () => {
      const root = scratch();
      const products = join(root, "products");
      const target = join(root, "native");
      const ios = join(root, "apps", "mobile", "ios");
      put(join(ios, "Podfile"), "pods");
      put(join(products, "main.jsbundle"), "metro");
      put(join(products, "F5.app", "main.jsbundle"), "HERMES-v0099-body");
      put(join(products, "F5.app", "assets", "icon.png"), "png");
      return { root, products, target, ios, hidden: join(root, "apps", "mobile", HIDDEN_IOS_DIR) };
    };
    // Stands in for the bundle phase: writes what Xcode wrote, and checks that the
    // generated project is hidden while it runs.
    const fakeRebundle = (ios: string) => (dir: string) => {
      expect(existsSync(ios)).toBe(false);
      put(join(dir, "main.jsbundle"), "metro");
      put(join(dir, "F5.app", "main.jsbundle"), "HERMES-v0099-body");
    };

    it("rebundles a copy with ios/ hidden, restores it and keeps the copy", () => {
      const { root, products, target, ios, hidden } = setup();
      expect(verify(products, target, { root, rebundle: fakeRebundle(ios) })).toBe(true);
      expect(existsSync(join(ios, "Podfile"))).toBe(true);
      expect(existsSync(hidden)).toBe(false);
      expect(existsSync(join(target, "F5.app", "assets", "icon.png"))).toBe(true);
    });

    it("restores ios/ when the bundle phase throws", () => {
      const { root, products, target, ios, hidden } = setup();
      const failing = () => {
        throw new Error("bundle phase failed");
      };
      expect(() => verify(products, target, { root, rebundle: failing })).toThrow(
        "bundle phase failed",
      );
      expect(existsSync(join(ios, "Podfile"))).toBe(true);
      expect(existsSync(hidden)).toBe(false);
    });

    it("refuses to run over a project hidden by an interrupted run", () => {
      const { root, products, target, ios, hidden } = setup();
      put(join(hidden, "Podfile"), "older pods");
      expect(() => verify(products, target, { root, rebundle: fakeRebundle(ios) })).toThrow(
        /interrupted run/,
      );
      expect(existsSync(join(ios, "Podfile"))).toBe(true);
      expect(existsSync(join(hidden, "Podfile"))).toBe(true);
    });

    it("leaves a missing ios/ missing", () => {
      const { root, products, target, ios } = setup();
      rmSync(ios, { recursive: true });
      expect(verify(products, target, { root, rebundle: fakeRebundle(ios) })).toBe(true);
      expect(existsSync(ios)).toBe(false);
    });
  });

  it("refuses a products directory without the app", () => {
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "ci-ios-rebundle.ts"), scratch()],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/::error title=iOS rebundle::.*F5\.app does not exist/);
  });
});
