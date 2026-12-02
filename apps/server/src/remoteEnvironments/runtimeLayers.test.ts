import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { sha256File } from "@t3tools/shared/cliRelease";
import { SKIP_ON_MANAGED_WORKSTATION } from "../testing/workstationSecurity";
import { prepareAppLayer, runtimeLayerKey } from "./runtimeLayers";

// The layer tests build runtime archives holding executables, which endpoint security on
// managed Macs flags (it terminated F5 once). CI's macOS and Linux runners still run them.
const itArchives = it.skipIf(SKIP_ON_MANAGED_WORKSTATION);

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

it("matches the key the remote bootstrap computes with sha256sum", async () => {
  const shell = spawnSync(
    "sh",
    [
      "-c",
      `{ printf '%s\\n%s\\n' "$1" "$2"; printf '%s' "$3"; } | (sha256sum 2>/dev/null || shasum -a 256) | cut -d ' ' -f 1`,
      "key",
      TARGET,
      "26.10.0",
      LOCK,
    ],
    { encoding: "utf8" },
  );
  expect(runtimeLayerKey(TARGET, "26.10.0", Buffer.from(LOCK))).toBe(shell.stdout.trim());
  expect(() => runtimeLayerKey(TARGET, "26.10", Buffer.from(LOCK))).toThrow();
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
    expect(await readdir(cacheRoot)).toEqual([`${second.sha256}.app`]);
  },
);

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
