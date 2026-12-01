import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { sha256File, versionToken } from "@t3tools/shared/cliRelease";
import { validateArchiveListing } from "../distribution/installation";

const exec = promisify(execFile);

/** An archive's runtime minus `runtime/` and `node_modules/`, which the host keeps as a layer. */
export interface RuntimeAppLayer {
  /** The base layer this app layer needs; see runtimeLayerKey. */
  readonly key: string;
  readonly file: string;
  readonly sha256: string;
  readonly size: number;
  /** Bytes the layer occupies once extracted. */
  readonly expanded: number;
}

/**
 * Identifies `runtime/` plus `node_modules/`: the lock pins every package and its integrity, and
 * the Node version and target fix the binary. The remote bootstrap computes the same digest when
 * it seeds a layer from a full install, so both sides must hash exactly these bytes.
 */
export function runtimeLayerKey(target: string, nodeVersion: string, lock: Uint8Array): string {
  if (!/^\d+\.\d+\.\d+$/u.test(nodeVersion)) throw new Error("Invalid runtime Node version.");
  return createHash("sha256").update(`${target}\n${nodeVersion}\n`).update(lock).digest("hex");
}

const tarEnvironment: NodeJS.ProcessEnv = {
  ...process.env,
  LANG: "C",
  LC_ALL: "C",
  COPYFILE_DISABLE: "1",
  TAR_OPTIONS: undefined,
};

let tarFlavor: Promise<"bsd" | "gnu"> | undefined;
const detectTar = () =>
  (tarFlavor ??= exec("tar", ["--version"], { env: tarEnvironment, timeout: 10_000 }).then(
    (result) => (/bsdtar/u.test(result.stdout) ? "bsd" : "gnu"),
  ));

async function expandedBytes(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) total += (await fs.stat(path.join(entry.parentPath, entry.name))).size;
  }
  return total;
}

function parseLayer(value: unknown, directory: string): RuntimeAppLayer | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { key, sha256, size, expanded } = value as Record<string, unknown>;
  if (
    typeof key !== "string" ||
    !/^[0-9a-f]{64}$/u.test(key) ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(sha256) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    typeof expanded !== "number" ||
    !Number.isSafeInteger(expanded)
  )
    return undefined;
  return { key, sha256, size, expanded, file: path.join(directory, "app.tar.gz") };
}

/**
 * Derive and cache the app layer of a verified release archive. Returns undefined for archives
 * without a runtime lock, which the host can only install whole.
 */
export async function prepareAppLayer(input: {
  readonly cacheRoot: string;
  readonly archive: string;
  readonly version: string;
  readonly sha256: string;
  readonly target: string;
}): Promise<RuntimeAppLayer | undefined> {
  if (!/^[0-9a-f]{64}$/u.test(input.sha256)) throw new Error("Invalid runtime digest.");
  const stem = `f5-${versionToken(input.version)}-${input.target}`;
  const directory = path.join(input.cacheRoot, `${input.sha256}.app`);
  const cached = await fs
    .readFile(path.join(directory, "layer.json"), "utf8")
    .then((text) => parseLayer(JSON.parse(text), directory))
    .catch(() => undefined);
  if (cached) {
    const stat = await fs.stat(cached.file).catch(() => null);
    if (stat?.isFile() && stat.size === cached.size) return cached;
  }
  await fs.mkdir(input.cacheRoot, { recursive: true, mode: 0o700 });
  const staging = `${directory}.${randomUUID()}`;
  const tree = path.join(staging, "tree");
  await fs.mkdir(tree, { recursive: true, mode: 0o700 });
  try {
    const options = { env: tarEnvironment, maxBuffer: 32 * 1024 * 1024, timeout: 120_000 };
    const listing = await exec("tar", ["-tzf", input.archive], options);
    const verbose = await exec("tar", ["-tvzf", input.archive], options);
    validateArchiveListing(listing.stdout, verbose.stdout, stem);
    const entries = listing.stdout.split(/\r?\n/u);
    if (!entries.includes(`${stem}/bun.lock`)) return undefined;
    await exec(
      "tar",
      [
        "-xzf",
        input.archive,
        "-C",
        tree,
        "--exclude",
        `${stem}/runtime`,
        "--exclude",
        `${stem}/node_modules`,
      ],
      { ...options, timeout: 300_000 },
    );
    const content = path.join(tree, stem);
    const metadata = JSON.parse(await fs.readFile(path.join(content, "runtime.json"), "utf8")) as {
      version?: unknown;
      target?: unknown;
      nodeVersion?: unknown;
    };
    if (
      metadata.version !== input.version ||
      metadata.target !== input.target ||
      typeof metadata.nodeVersion !== "string"
    )
      throw new Error("The runtime archive metadata does not match its pin.");
    const key = runtimeLayerKey(
      input.target,
      metadata.nodeVersion,
      await fs.readFile(path.join(content, "bun.lock")),
    );
    await Promise.all(
      ["runtime", "node_modules"].map((name) =>
        fs.rm(path.join(content, name), { recursive: true, force: true }),
      ),
    );
    const expanded = await expandedBytes(tree);
    const file = path.join(staging, "app.tar.gz");
    // GNU tar on the host reads this; keep macOS metadata and extended attributes out of it.
    const flags =
      (await detectTar()) === "bsd"
        ? ["--format", "gnutar", "--no-mac-metadata", "--no-xattrs", "--no-acls", "--no-fflags"]
        : [];
    await exec("tar", [...flags, "-czf", file, "-C", tree, stem], {
      ...options,
      timeout: 300_000,
    });
    await fs.rm(tree, { recursive: true, force: true });
    const size = (await fs.stat(file)).size;
    const layer = { key, sha256: await sha256File(file), size, expanded };
    await fs.writeFile(path.join(staging, "layer.json"), JSON.stringify(layer), { mode: 0o600 });
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rename(staging, directory);
    // Keep only this release's layer; the full archives have their own cache.
    for (const name of await fs.readdir(input.cacheRoot))
      if (name.endsWith(".app") && name !== path.basename(directory))
        await fs.rm(path.join(input.cacheRoot, name), { recursive: true, force: true });
    return { ...layer, file: path.join(directory, "app.tar.gz") };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
