// Rebundles the JavaScript of a cached iOS simulator app, for
// `.github/workflows/mobile-ios.yml`:
//
//   node scripts/ci-ios-rebundle.ts <products-dir>
//       Refresh <products-dir>/F5.app (a cache hit).
//   node scripts/ci-ios-rebundle.ts --verify <xcode-products-dir> <target-dir>
//       Copy Xcode's fresh app to <target-dir>, rebundle it as a cache hit would, and
//       compare the result with Xcode's (a cache miss). CI then tests and caches the
//       rebundled copy, so the fast path is what every run launches.
//
// The native app depends only on native inputs (the workflow keys its cache on Expo's
// fingerprint), so when those are unchanged CI skips `pod install` and `xcodebuild` and
// only reruns React Native's bundle phase with the environment Xcode gives it. The
// bundler and `hermesc` both come from node_modules, exactly as in the Xcode build.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const APP_NAME = "F5.app";
const repoRoot = resolve(import.meta.dirname, "..");
/** Hermes bytecode starts with an 8-byte magic number and a 4-byte bytecode version. */
export const HERMES_HEADER_BYTES = 12;

export interface RebundleInputs {
  mobileDir: string;
  productsDir: string;
  node: string;
  reactNativeDir: string;
  expoCli: string;
  hermesc: string;
  entryFile: string;
}

/** The variables React Native's `react-native-xcode.sh` reads in the Xcode bundle phase. */
export function rebundleEnv(inputs: RebundleInputs, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    CONFIGURATION: "Release",
    PLATFORM_NAME: "iphonesimulator",
    // metro.config.js allows the smoke-test storage only for simulator SDKs (Xcode
    // passes a versioned name such as iphonesimulator27.1).
    SDK_NAME: "iphonesimulator",
    CONFIGURATION_BUILD_DIR: inputs.productsDir,
    UNLOCALIZED_RESOURCES_FOLDER_PATH: APP_NAME,
    PROJECT_ROOT: inputs.mobileDir,
    NODE_BINARY: inputs.node,
    CLI_PATH: inputs.expoCli,
    BUNDLE_COMMAND: "export:embed",
    ENTRY_FILE: inputs.entryFile,
    HERMES_CLI_PATH: inputs.hermesc,
    F5_IOS_SMOKE_STORAGE: "1",
  };
  // No CocoaPods tree on a cache hit; HERMES_CLI_PATH names the compiler instead.
  delete env.PODS_ROOT;
  // Without an Info.plist the asset catalog stays off, as in the Xcode build.
  delete env.PRODUCT_SETTINGS_PATH;
  return env;
}

/** Resolves the bundler, the Hermes compiler and the entry file from the repository. */
export function resolveInputs(
  productsDir: string,
  options: { root?: string; node?: string } = {},
): RebundleInputs {
  const mobileDir = join(options.root ?? repoRoot, "apps", "mobile");
  const node = options.node ?? process.execPath;
  const fromMobile = createRequire(join(mobileDir, "package.json"));
  const reactNativeDir = dirname(fromMobile.resolve("react-native/package.json"));
  const expoPackage = fromMobile.resolve("expo/package.json");
  const expoCli = createRequire(expoPackage).resolve("@expo/cli");
  const hermesCompiler = dirname(
    createRequire(join(reactNativeDir, "package.json")).resolve("hermes-compiler/package.json"),
  );
  const entry = spawnSync(
    node,
    ["-e", "require('expo/scripts/resolveAppEntry')", mobileDir, "ios", "absolute"],
    { cwd: mobileDir, encoding: "utf8" },
  );
  const entryFile = entry.stdout.trim().split("\n").at(-1) ?? "";
  if (entry.status !== 0 || !entryFile)
    throw new Error(`Could not resolve the app entry: ${entry.stderr.trim()}`);
  return {
    mobileDir,
    productsDir: resolve(productsDir),
    node,
    reactNativeDir,
    expoCli,
    hermesc: join(hermesCompiler, "hermesc", "osx-bin", "hermesc"),
    entryFile,
  };
}

/** Replaces the app's bundle and assets with ones built from the current sources. */
export function rebundle(productsDir: string, options: { root?: string } = {}): void {
  const app = join(productsDir, APP_NAME);
  if (!existsSync(app) || !statSync(app).isDirectory())
    throw new Error(`${app} does not exist; restore or build the app first.`);
  rmSync(join(app, "main.jsbundle"), { force: true });
  rmSync(join(app, "assets"), { recursive: true, force: true });
  const inputs = resolveInputs(productsDir, options);
  const result = spawnSync(
    "bash",
    [join(inputs.reactNativeDir, "scripts", "react-native-xcode.sh")],
    { cwd: inputs.mobileDir, env: rebundleEnv(inputs, process.env), stdio: "inherit" },
  );
  if (result.status !== 0)
    throw new Error(`The bundle phase failed with exit code ${result.status ?? result.signal}.`);
}

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .toSorted();
}

const read = (path: string) => (existsSync(path) ? readFileSync(path) : undefined);
const same = (a: string, b: string) => {
  const left = read(a);
  const right = read(b);
  return left !== undefined && right !== undefined && left.equals(right);
};

/** Differences between Xcode's products (`expected`) and a rebundled copy (`actual`). */
export function compareBundles(
  expected: string,
  actual: string,
): { errors: string[]; notes: string[] } {
  const errors: string[] = [];
  const notes: string[] = [];
  if (!same(join(expected, "main.jsbundle"), join(actual, "main.jsbundle")))
    errors.push("The Metro bundle differs from the one Xcode built.");
  const expectedAssets = files(join(expected, APP_NAME, "assets"));
  const actualAssets = files(join(actual, APP_NAME, "assets"));
  const missing = expectedAssets.filter((file) => !actualAssets.includes(file));
  const extra = actualAssets.filter((file) => !expectedAssets.includes(file));
  const changed = expectedAssets.filter(
    (file) =>
      actualAssets.includes(file) &&
      !same(join(expected, APP_NAME, "assets", file), join(actual, APP_NAME, "assets", file)),
  );
  if (missing.length || extra.length || changed.length)
    errors.push(
      `The bundled assets differ (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"}; changed: ${changed.join(", ") || "none"}).`,
    );
  // `hermesc -O` is not byte-for-byte reproducible even for identical input, so only the
  // header must match: a different magic number or bytecode version would crash the VM.
  const expectedCode = read(join(expected, APP_NAME, "main.jsbundle"));
  const actualCode = read(join(actual, APP_NAME, "main.jsbundle"));
  if (!actualCode?.length) errors.push("The rebundled app has no Hermes bytecode.");
  else if (
    !expectedCode ||
    !actualCode
      .subarray(0, HERMES_HEADER_BYTES)
      .equals(expectedCode.subarray(0, HERMES_HEADER_BYTES))
  )
    errors.push("The rebundled Hermes bytecode has a different magic number or version.");
  else if (!actualCode.equals(expectedCode))
    notes.push("The Hermes bytecode differs past its header (hermesc output is not reproducible).");
  return { errors, notes };
}

/**
 * Copies a freshly built app to `targetDir`, rebundles it as a cache hit would (with the
 * generated `ios/` project hidden) and compares the result with Xcode's products. The
 * rebundled copy stays in `targetDir` for CI to test and cache.
 */
export const HIDDEN_IOS_DIR = ".ios-hidden-for-verify";

export function verify(
  productsDir: string,
  targetDir: string,
  options: { root?: string; rebundle?: typeof rebundle } = {},
): boolean {
  const mobileDir = join(options.root ?? repoRoot, "apps", "mobile");
  const ios = join(mobileDir, "ios");
  const hidden = join(mobileDir, HIDDEN_IOS_DIR);
  // A killed earlier run can leave the project hidden; restoring it blindly could
  // overwrite a newer one, so stop and let a person decide.
  if (existsSync(hidden))
    throw new Error(`${hidden} exists from an interrupted run; move it back to ios/ or delete it.`);
  rmSync(join(targetDir, APP_NAME), { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  cpSync(join(productsDir, APP_NAME), join(targetDir, APP_NAME), {
    recursive: true,
    verbatimSymlinks: true,
  });
  // A cache hit has no generated project; bundle without it.
  const hid = existsSync(ios);
  if (hid) renameSync(ios, hidden);
  try {
    (options.rebundle ?? rebundle)(targetDir, options.root ? { root: options.root } : {});
  } finally {
    if (hid) renameSync(hidden, ios);
  }
  const { errors, notes } = compareBundles(productsDir, targetDir);
  for (const note of notes) console.log(note);
  for (const error of errors) console.log(`::error title=iOS rebundle::${error}`);
  return errors.length === 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === "--verify") {
      if (!args[1] || !args[2])
        throw new Error("Usage: ci-ios-rebundle.ts --verify <xcode-products-dir> <target-dir>");
      process.exitCode = verify(resolve(args[1]), resolve(args[2])) ? 0 : 1;
    } else {
      if (!args[0]) throw new Error("Usage: ci-ios-rebundle.ts <products-dir>");
      rebundle(resolve(args[0]));
    }
  } catch (error) {
    console.log(`::error title=iOS rebundle::${(error as Error).message}`);
    process.exitCode = 1;
  }
}
