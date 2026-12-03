import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { sha256File } from "@t3tools/shared/cliRelease";
import { SKIP_ON_MANAGED_WORKSTATION } from "../testing/workstationSecurity";
import { REMOTE_BOOTSTRAP_SCRIPT, REMOTE_LAYER_RECIPE } from "../distribution/remoteBootstrap";
import { prepareAppLayer, runtimeLayerKey } from "./runtimeLayers";

// The layer tests build runtime archives holding executables, which endpoint security on
// managed Macs flags (it terminated F5 once). CI's macOS and Linux runners still run them.
// Windows never builds app layers (prepareAppLayer falls back to a full upload) and has no sh.
const itArchives = it.skipIf(SKIP_ON_MANAGED_WORKSTATION || process.platform === "win32");
const itShell = it.skipIf(process.platform === "win32");

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const TARGET = "linux-x64";
const LOCK = '{\n  "lockfileVersion": 1,\n  "packages": { "left-pad": ["left-pad@1.3.0"] },\n}\n';

async function release(version: string, options: { lock?: boolean; mtime?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "f5-layers-"));
  roots.push(root);
  const stem = `f5-${version}-${TARGET}`;
  const content = join(root, "src", stem);
  await mkdir(join(content, "runtime"), { recursive: true });
  await mkdir(join(content, "node_modules", "left-pad"), { recursive: true });
  await mkdir(join(content, "client"), { recursive: true });
  await writeFile(join(content, "f5"), "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(join(content, "client", "index.html"), "<html></html>");
  await writeFile(join(content, "runtime", "node"), "node-binary");
  await writeFile(join(content, "node_modules", "left-pad", "package.json"), "{}");
  await writeFile(
    join(content, "runtime.json"),
    JSON.stringify({ schemaVersion: 1, version, target: TARGET, nodeVersion: "26.10.0" }),
  );
  if (options.lock !== false) await writeFile(join(content, "bun.lock"), LOCK);
  if (options.mtime) await utimes(join(content, "f5"), options.mtime, options.mtime);
  const archive = join(root, `${stem}.tar.gz`);
  execFileSync("tar", ["-czf", archive, "-C", join(root, "src"), stem], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return { root, archive, sha256: await sha256File(archive), version };
}

/** Runs the bootstrap's own key computation over a release tree. */
function bootstrapKey(content: string): string {
  const start = REMOTE_BOOTSTRAP_SCRIPT.indexOf("  node_version=$(sed");
  const end = REMOTE_BOOTSTRAP_SCRIPT.indexOf("| sha256sum | cut -d ' ' -f 1)", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const snippet =
    REMOTE_BOOTSTRAP_SCRIPT.slice(start, end) +
    "| (sha256sum 2>/dev/null || shasum -a 256) | cut -d ' ' -f 1)\n" +
    'printf "%s\\n" "$key"\n';
  const shell = spawnSync("sh", ["-c", snippet], {
    encoding: "utf8",
    env: { ...process.env, content, target: TARGET },
  });
  expect(shell.status, shell.stderr).toBe(0);
  return shell.stdout.trim();
}

itShell("matches the key the remote bootstrap computes for a real release lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "f5-layer-key-"));
  roots.push(root);
  // The repository lock and a release-shaped runtime.json, as build-cli-archive writes them.
  const lock = await readFile(resolve(import.meta.dirname, "../../../../bun.lock"));
  await writeFile(join(root, "bun.lock"), lock);
  await writeFile(
    join(root, "runtime.json"),
    JSON.stringify({ schemaVersion: 1, version: "1.0.0", target: TARGET, nodeVersion: "26.10.0" }),
  );
  expect(bootstrapKey(root)).toBe(runtimeLayerKey(TARGET, "26.10.0", lock));
  // The recipe version is part of the key, so a recipe change stops reusing old layers.
  expect(runtimeLayerKey(TARGET, "26.10.0", lock, REMOTE_LAYER_RECIPE + 1)).not.toBe(
    runtimeLayerKey(TARGET, "26.10.0", lock),
  );
  expect(() => runtimeLayerKey(TARGET, "26.10", lock)).toThrow();
});

itArchives(
  "builds an app layer without runtime/ and node_modules/ and caches it per release",
  async () => {
    const first = await release("1.0.0");
    const cacheRoot = join(first.root, "cache");
    const layer = await prepareAppLayer({
      cacheRoot,
      archive: first.archive,
      version: "1.0.0",
      sha256: first.sha256,
      target: TARGET,
    });
    expect(layer).toBeDefined();
    expect(layer!.key).toBe(runtimeLayerKey(TARGET, "26.10.0", Buffer.from(LOCK)));
    expect(layer!.sha256).toBe(await sha256File(layer!.file));
    const entries = execFileSync("tar", ["-tzf", layer!.file], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map((entry) => entry.replace(/\/$/u, ""));
    expect(entries).toContain("f5-1.0.0-linux-x64/f5");
    expect(entries).toContain("f5-1.0.0-linux-x64/bun.lock");
    expect(entries.some((entry) => /\/(runtime|node_modules)(\/|$)/u.test(entry))).toBe(false);
    // GNU tar reads this on the host: no AppleDouble or pax extension entries.
    expect(entries.some((entry) => entry.includes("._"))).toBe(false);
    expect(layer!.expanded).toBeGreaterThan(0);

    const again = await prepareAppLayer({
      cacheRoot,
      archive: first.archive,
      version: "1.0.0",
      sha256: first.sha256,
      target: TARGET,
    });
    expect(again).toEqual(layer);

    // A newer release with the same lock shares the key and replaces the cached layer.
    const second = await release("1.0.1", { mtime: 1_000_000 });
    const next = await prepareAppLayer({
      cacheRoot,
      archive: second.archive,
      version: "1.0.1",
      sha256: second.sha256,
      target: TARGET,
    });
    expect(next!.key).toBe(layer!.key);
    expect(await readdir(cacheRoot)).toEqual([`${TARGET}.${second.sha256}.app`]);
  },
);

itArchives("keeps one layer per target and rebuilds a damaged cache entry", async () => {
  const x64 = await release("1.0.0");
  const cacheRoot = join(x64.root, "cache");
  const input = (target: string) => ({
    cacheRoot,
    archive: x64.archive,
    version: "1.0.0",
    sha256: x64.sha256,
    target,
  });
  // Another target's layer survives a fresh build for this one, and a legacy entry does not.
  const arm64 = `linux-arm64.${"a".repeat(64)}.app`;
  await mkdir(join(cacheRoot, arm64), { recursive: true });
  await mkdir(join(cacheRoot, `${"b".repeat(64)}.app`));
  // Concurrent connects for one archive share a single preparation.
  const [layer, same] = await Promise.all([
    prepareAppLayer(input(TARGET)),
    prepareAppLayer(input(TARGET)),
  ]);
  expect(same).toBe(layer);
  expect((await readdir(cacheRoot)).sort()).toEqual([`${TARGET}.${x64.sha256}.app`, arm64].sort());
  // Same size, different bytes: the cache hit is verified and rebuilt.
  const original = await readFile(layer!.file);
  await writeFile(layer!.file, Buffer.alloc(original.length));
  const rebuilt = await prepareAppLayer(input(TARGET));
  expect(rebuilt!.sha256).toBe(await sha256File(rebuilt!.file));
});

itArchives("leaves archives without a runtime lock to full installs", async () => {
  const bare = await release("1.0.0", { lock: false });
  await expect(
    prepareAppLayer({
      cacheRoot: join(bare.root, "cache"),
      archive: bare.archive,
      version: "1.0.0",
      sha256: bare.sha256,
      target: TARGET,
    }),
  ).resolves.toBeUndefined();
  await expect(
    prepareAppLayer({
      cacheRoot: join(bare.root, "cache"),
      archive: bare.archive,
      version: "2.0.0",
      sha256: bare.sha256,
      target: TARGET,
    }),
  ).rejects.toThrow("Unsafe archive path");
});
