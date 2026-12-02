// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { exists, atomicJson, readJson, renameWithRetry } from "./files";
import {
  cliTarget,
  compareCliReleaseVersions,
  parseRelease,
  selectArtifact,
  tarExecutable,
  versionToken,
  type CliRelease,
} from "@t3tools/shared/cliRelease";
const exec = promisify(execFile);
export interface InstalledRuntime {
  schemaVersion: 1;
  version: string;
  target: string;
}
export function runtimePaths(root: string, version: string) {
  const directory = path.join(root, "versions", versionToken(version));
  return {
    directory,
    executable: path.join(directory, process.platform === "win32" ? "f5.exe" : "f5"),
    node: path.join(directory, "runtime", process.platform === "win32" ? "node.exe" : "node"),
  };
}
export async function readInstalled(root: string): Promise<InstalledRuntime> {
  const value = await readJson(path.join(root, "current.json"));
  if (
    !value ||
    typeof value !== "object" ||
    !("schemaVersion" in value) ||
    value.schemaVersion !== 1 ||
    !("version" in value) ||
    !("target" in value) ||
    value.target !== cliTarget()
  )
    throw new Error("Installation belongs to another architecture or is corrupt.");
  return { schemaVersion: 1, version: versionToken(value.version), target: cliTarget() };
}
export async function acquireInstallLock(root: string): Promise<() => Promise<void>> {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, ".install-lock");
  const handle = await fs.open(file, "wx", 0o600).catch(() => {
    throw new Error(
      "Another installation is active. If interrupted, remove .install-lock after confirming no installer is running.",
    );
  });
  await handle.writeFile(String(process.pid));
  await handle.close();
  return () => fs.unlink(file);
}
export async function fetchRelease(url: string): Promise<CliRelease> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password)
    throw new Error("Release manifests require HTTPS.");
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) throw new Error("Could not fetch F5 release manifest.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > 1024 * 1024) throw new Error("Release manifest is too large.");
    chunks.push(chunk);
  }
  return parseRelease(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
/** Reject links and traversal before the tar process can write anything. */
export function validateArchiveListing(listing: string, verbose: string, stem: string): void {
  // Windows bsdtar may end lines with CRLF.
  const entries = listing.trimEnd().split(/\r?\n/);
  if (!entries.length || entries.length > 100_000) throw new Error("Invalid archive size.");
  for (const entry of entries) {
    if (
      !entry ||
      entry.includes("\\") ||
      entry.includes(":") ||
      [...entry].some((character) => character.charCodeAt(0) < 32) ||
      entry.split("/").some((part) => part.endsWith(".") || part.endsWith(" ")) ||
      entry.startsWith("/") ||
      entry.split("/").some((part) => part === ".." || part === ".") ||
      !(entry === stem || entry === stem + "/" || entry.startsWith(stem + "/"))
    )
      throw new Error("Unsafe archive path.");
  }
  const rows = verbose.trimEnd().split(/\r?\n/);
  if (rows.length !== entries.length || rows.some((row) => row[0] !== "-" && row[0] !== "d"))
    throw new Error("Archives may contain only regular files and directories.");
  let expanded = 0;
  for (const row of rows) {
    // bsdtar has separate owner/group columns; GNU tar uses owner/group.
    const match =
      /^[d-]\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s/.exec(row) ?? /^[d-]\S+\s+\S+\/\S+\s+(\d+)\s/.exec(row);
    if (!match) throw new Error("Unsupported archive listing format.");
    const size = Number(match[1]);
    expanded += size;
    if (
      !Number.isSafeInteger(size) ||
      size > 768 * 1024 * 1024 ||
      expanded > 2 * 1024 * 1024 * 1024
    )
      throw new Error("Expanded archive exceeds its size limit.");
  }
}
export async function preflightRuntime(root: string, version: string): Promise<void> {
  const paths = runtimePaths(root, version);
  await discoverNode([paths.node]);
  const result = await exec(paths.executable, ["runtime-preflight"], {
    cwd: paths.directory,
    timeout: 30_000,
    maxBuffer: 64 * 1024,
  });
  const info: unknown = JSON.parse(result.stdout.trim());
  if (
    !info ||
    typeof info !== "object" ||
    !("version" in info) ||
    info.version !== version ||
    !("target" in info) ||
    info.target !== cliTarget() ||
    !("launcherProtocol" in info) ||
    info.launcherProtocol !== 1
  )
    throw new Error("Runtime failed launcher/architecture preflight.");
}
export async function stageRelease(
  root: string,
  release: CliRelease,
  progress: (message: string) => void = () => {},
): Promise<string> {
  const artifact = selectArtifact(release);
  if (await reuseRuntime(root, release.version, artifact.sha256)) return release.version;
  return stageRuntime(root, { ...artifact, version: release.version }, progress);
}

async function reuseRuntime(root: string, version: string, digest: string): Promise<boolean> {
  const { directory } = runtimePaths(root, version);
  if (!(await exists(directory))) return false;
  const sentinel = await readJson(path.join(directory, ".install-complete"));
  if (
    !sentinel ||
    typeof sentinel !== "object" ||
    !("sha256" in sentinel) ||
    sentinel.sha256 !== digest
  )
    throw new Error("An existing version has different immutable contents.");
  await preflightRuntime(root, version);
  return true;
}

interface LocalArchive {
  readonly file: string;
  readonly sha256: string;
  readonly size: number;
}

export async function stageLocalRelease(
  root: string,
  archive: LocalArchive,
  progress: (message: string) => void = () => {},
  installedVersion?: string,
): Promise<string> {
  if (
    !path.isAbsolute(archive.file) ||
    !/^[a-fA-F0-9]{64}$/u.test(archive.sha256) ||
    !Number.isSafeInteger(archive.size) ||
    archive.size <= 0 ||
    archive.size > 1024 ** 3
  )
    throw new Error("--archive requires an absolute path, a SHA-256 digest and a valid byte size.");
  return stageRuntime(
    root,
    { ...archive, sha256: archive.sha256.toLowerCase(), target: cliTarget() },
    progress,
    installedVersion,
  );
}

async function* readLocalArchive(file: string, size: number): AsyncGenerator<Uint8Array> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== size)
      throw new Error("Release integrity verification failed: archive size or file type differs.");
    yield* handle.createReadStream({ autoClose: false });
  } finally {
    await handle.close();
  }
}

async function downloadArchive(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok || !response.body) throw new Error("Release download failed.");
  return response.body;
}

async function stageRuntime(
  root: string,
  artifact: { readonly target: string; readonly size: number; readonly sha256: string } & (
    | { readonly file: string }
    | { readonly url: string; readonly version: string }
  ),
  progress: (message: string) => void,
  installedVersion?: string,
): Promise<string> {
  const staging = path.join(root, `.stage-${randomUUID()}`);
  await fs.mkdir(staging, { recursive: true, mode: 0o700 });
  const archive = path.join(staging, "archive.tar.gz");
  try {
    const source =
      "file" in artifact
        ? readLocalArchive(artifact.file, artifact.size)
        : await downloadArchive(artifact.url);
    const handle = await fs.open(archive, "wx", 0o600);
    const hash = createHash("sha256");
    let received = 0;
    let lastPercent = -1;
    try {
      for await (const chunk of source) {
        received += chunk.length;
        if (received > artifact.size) throw new Error("Release archive exceeds its declared size.");
        hash.update(chunk);
        await handle.writeFile(chunk);
        const percent = Math.floor((received / artifact.size) * 100);
        if (percent !== lastPercent) {
          lastPercent = percent;
          progress(("file" in artifact ? "Copying " : "Downloading ") + percent + "%");
        }
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (received !== artifact.size || hash.digest("hex") !== artifact.sha256)
      throw new Error("Release integrity verification failed.");
    const tar = tarExecutable();
    const tarOptions = { env: { ...process.env, LANG: "C", LC_ALL: "C", TAR_OPTIONS: undefined } };
    const listing = await exec(tar, ["-tzf", archive], {
      ...tarOptions,
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const rootEntry = listing.stdout.split(/[/\r\n]/u, 1)[0]!;
    const suffix = "-" + artifact.target;
    if (!("version" in artifact) && (!rootEntry.startsWith("f5-") || !rootEntry.endsWith(suffix)))
      throw new Error("Archive architecture/version mismatch.");
    const version =
      "version" in artifact ? artifact.version : versionToken(rootEntry.slice(3, -suffix.length));
    if (installedVersion !== undefined && compareCliReleaseVersions(version, installedVersion) <= 0)
      return installedVersion;
    if ("file" in artifact && (await reuseRuntime(root, version, artifact.sha256))) return version;
    const stem = "f5-" + version + suffix;
    const verbose = await exec(tar, ["-tvzf", archive], {
      ...tarOptions,
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    validateArchiveListing(listing.stdout, verbose.stdout, stem);
    await exec(tar, ["--no-same-owner", "--no-same-permissions", "-xzf", archive, "-C", staging], {
      ...tarOptions,
      timeout: 120_000,
      maxBuffer: 64 * 1024,
    });
    const content = path.join(staging, stem);
    if ((await readRuntimeMetadata(content)) !== version)
      throw new Error("Archive architecture/version mismatch.");
    await commitRuntime(root, content, { version, sha256: artifact.sha256 }, progress);
    return version;
  } finally {
    // Antivirus can briefly hold extracted files on Windows; retry so the real error surfaces.
    await fs.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** The version in an extracted runtime's runtime.json, or undefined for another target. */
async function readRuntimeMetadata(content: string): Promise<string | undefined> {
  const metadata = await readJson(path.join(content, "runtime.json"));
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("version" in metadata) ||
    !("target" in metadata) ||
    metadata.target !== cliTarget()
  )
    return undefined;
  return versionToken(metadata.version);
}

/** Seal an extracted runtime, move it into versions/ and keep it only if it preflights. */
async function commitRuntime(
  root: string,
  content: string,
  identity: { readonly version: string; readonly sha256: string },
  progress: (message: string) => void,
): Promise<void> {
  const paths = runtimePaths(root, identity.version);
  await atomicJson(path.join(content, ".install-complete"), {
    sha256: identity.sha256,
    version: identity.version,
    target: cliTarget(),
  });
  await fs.mkdir(path.dirname(paths.directory), { recursive: true });
  const onRetry = (error: NodeJS.ErrnoException) =>
    progress(`Waiting for another program to release the runtime folder (${error.code})...`);
  await renameWithRetry(content, paths.directory, { onRetry });
  try {
    await preflightRuntime(root, identity.version);
  } catch (error) {
    // Lead with why the runtime was rejected, not a cleanup failure that followed it.
    try {
      await renameWithRetry(paths.directory, path.join(root, `.rejected-${randomUUID()}`), {
        onRetry,
      });
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        `${error instanceof Error ? error.message : String(error)} (the rejected runtime ` +
          `could not be moved aside: ${cleanup instanceof Error ? cleanup.message : String(cleanup)})`,
      );
    }
    throw error;
  }
  progress("Verified and prepared immutable runtime.");
}

async function assertPlainTree(directory: string): Promise<void> {
  let entries = 0;
  const visit = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      if (++entries > 100_000) throw new Error("Invalid runtime directory size.");
      if (entry.isDirectory()) await visit(path.join(current, entry.name));
      else if (!entry.isFile())
        throw new Error("Runtime directories may contain only regular files and directories.");
    }
  };
  await visit(directory);
}

/**
 * Install a runtime the caller already verified and extracted, such as a remote bootstrap that
 * assembled it from layers. The directory moves into place, so it must be on the install volume.
 * `sha256` names the release archive the contents came from and seals the version directory.
 */
export async function stageLocalDirectory(
  root: string,
  input: { readonly directory: string; readonly sha256: string },
  progress: (message: string) => void = () => {},
  installedVersion?: string,
): Promise<string> {
  if (!path.isAbsolute(input.directory) || !/^[a-fA-F0-9]{64}$/u.test(input.sha256))
    throw new Error("--archive-dir requires an absolute path and a SHA-256 digest.");
  const stat = await fs.lstat(input.directory);
  if (!stat.isDirectory()) throw new Error("--archive-dir must be a directory.");
  // Refuse symbolic links before reading anything from the tree, runtime.json included.
  await assertPlainTree(input.directory);
  const version = await readRuntimeMetadata(input.directory);
  if (version === undefined) throw new Error("Runtime directory architecture/version mismatch.");
  if (installedVersion !== undefined && compareCliReleaseVersions(version, installedVersion) <= 0)
    return installedVersion;
  const sha256 = input.sha256.toLowerCase();
  if (await reuseRuntime(root, version, sha256)) return version;
  await commitRuntime(root, input.directory, { version, sha256 }, progress);
  return version;
}

/** A version that `f5 stage` prepared and `f5 update --staged` can activate. */
export const STAGED_RUNTIME_FILE = "staged.json";
/** Prefer the bundled Node, then validate an explicitly supplied/PATH runtime. */
export async function discoverNode(candidates: readonly string[]): Promise<string> {
  for (const candidate of candidates) {
    try {
      const result = await exec(
        candidate,
        [
          "-p",
          "JSON.stringify({node:process.versions.node,arch:process.arch,platform:process.platform})",
        ],
        { timeout: 5000, maxBuffer: 1024 },
      );
      const value = JSON.parse(result.stdout) as { node: string; arch: string; platform: string };
      if (
        Number(value.node.split(".")[0]) >= 26 &&
        `${value.platform}-${value.arch}` === cliTarget()
      )
        return candidate;
    } catch {
      /* Try the next candidate. */
    }
  }
  throw new Error("No compatible Node 26 runtime was found.");
}
export function spawnRuntime(root: string, version: string, args: readonly string[]) {
  const paths = runtimePaths(root, version);
  return spawn(paths.executable, [...args], { cwd: process.cwd(), stdio: "inherit" });
}
