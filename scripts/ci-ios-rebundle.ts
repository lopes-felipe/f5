// Rebundles the JavaScript of a cached iOS simulator app, for
// `.github/workflows/mobile-ios.yml`:
//
//   node scripts/ci-ios-rebundle.ts <products-dir>           # refresh <products-dir>/F5.app
//   node scripts/ci-ios-rebundle.ts --verify <products-dir>  # compare with Xcode's bundle
//
// The native app depends only on native inputs (the workflow keys its cache on Expo's
// fingerprint), so when those are unchanged CI skips `pod install` and `xcodebuild` and
// only reruns React Native's bundle phase with the environment Xcode gives it. The
// bundler and `hermesc` both come from node_modules, exactly as in the Xcode build.
//
// `--verify` runs after a full build: it rebundles a copy of the fresh app with the
// generated `ios/` project hidden (as on a cache hit) and fails when the Metro output or
// the bundled assets differ from Xcode's, so the fast path stays honest.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const APP_NAME = "F5.app";
const repoRoot = resolve(import.meta.dirname, "..");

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

const same = (a: string, b: string) =>
  existsSync(a) && existsSync(b) && readFileSync(a).equals(readFileSync(b));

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
  if (missing.length || extra.length)
    errors.push(
      `The bundled assets differ (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"}).`,
    );
  if (!same(join(expected, APP_NAME, "main.jsbundle"), join(actual, APP_NAME, "main.jsbundle")))
    // `hermesc -O` is not byte-for-byte reproducible even for identical input, so the
    // Metro bundle above is the real comparison.
    notes.push("The Hermes bytecode differs (hermesc output is not reproducible).");
  return { errors, notes };
}

/** Rebundles a copy of a freshly built app as a cache hit would, and compares the two. */
export function verify(productsDir: string, options: { root?: string } = {}): boolean {
  const mobileDir = join(options.root ?? repoRoot, "apps", "mobile");
  const scratch = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "f5-ios-verify-"));
  const ios = join(mobileDir, "ios");
  const hidden = join(mobileDir, ".ios-hidden-for-verify");
  try {
    cpSync(join(productsDir, APP_NAME), join(scratch, APP_NAME), {
      recursive: true,
      verbatimSymlinks: true,
    });
    // A cache hit has no generated project; bundle without it.
    if (existsSync(ios)) renameSync(ios, hidden);
    try {
      rebundle(scratch, options);
    } finally {
      if (existsSync(hidden)) renameSync(hidden, ios);
    }
    const { errors, notes } = compareBundles(productsDir, scratch);
    for (const note of notes) console.log(note);
    for (const error of errors) console.log(`::error title=iOS rebundle::${error}`);
    return errors.length === 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const verifying = args[0] === "--verify";
  const productsDir = verifying ? args[1] : args[0];
  try {
    if (!productsDir) throw new Error("Usage: ci-ios-rebundle.ts [--verify] <products-dir>");
    if (verifying) process.exitCode = verify(resolve(productsDir)) ? 0 : 1;
    else rebundle(resolve(productsDir));
  } catch (error) {
    console.log(`::error title=iOS rebundle::${(error as Error).message}`);
    process.exitCode = 1;
  }
}
