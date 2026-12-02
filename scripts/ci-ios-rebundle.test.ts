import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareBundles, rebundleEnv, resolveInputs } from "./ci-ios-rebundle.ts";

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

  it("compares the Metro bundle and assets, and only notes bytecode differences", () => {
    const write = (root: string, path: string, content: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    };
    const expected = scratch();
    const actual = scratch();
    for (const root of [expected, actual]) {
      write(root, "main.jsbundle", "metro");
      write(root, "F5.app/assets/icon.png", "png");
    }
    write(expected, "F5.app/main.jsbundle", "bytecode-1");
    write(actual, "F5.app/main.jsbundle", "bytecode-2");
    expect(compareBundles(expected, actual)).toEqual({
      errors: [],
      notes: ["The Hermes bytecode differs (hermesc output is not reproducible)."],
    });
    write(actual, "main.jsbundle", "changed");
    write(actual, "F5.app/assets/extra.png", "png");
    expect(compareBundles(expected, actual).errors).toEqual([
      "The Metro bundle differs from the one Xcode built.",
      "The bundled assets differ (missing: none; extra: extra.png).",
    ]);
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
