import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runtimeLayerKey } from "../remoteEnvironments/runtimeLayers";
import {
  REMOTE_BOOTSTRAP_KEY,
  REMOTE_BOOTSTRAP_SCRIPT,
  remoteBootstrapInstallCommand,
} from "./remoteBootstrap";

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const LOCK = '{ "lockfileVersion": 1, "packages": {} }\n';

/**
 * Stands in for the runtime's installer: moves --archive-dir (or extracts --archive) into
 * versions/ like f5 does. A legacy installer predates --archive-dir and hides it from --help.
 */
const fakeInstaller = (legacy: boolean) =>
  [
    "#!/bin/sh",
    "set -eu",
    // The staged runtime's idle check: a `busy` file in the install directory means in use.
    'if [ "$1" = remote-host ] && [ "$2" = idle ]; then',
    '  [ ! -e "$(dirname "$0")/../../busy" ]',
    "  exit",
    "fi",
    'if [ "$2" = --help ]; then',
    legacy ? "  echo 'install --archive PATH'" : "  echo 'install --archive-dir PATH'",
    "  exit 0",
    "fi",
    "verb=$1; shift",
    "dir= staged= archive=",
    "while [ $# -gt 0 ]; do",
    '  case "$1" in',
    "    --install-dir) cli=$2 ;; --archive-dir) dir=$2 ;; --sha256) sha=$2 ;; --staged) staged=$2 ;;",
    "    --archive) archive=$2 ;; --size) ;;",
    "  esac",
    "  shift 2",
    "done",
    'if [ -n "$archive" ]; then',
    "  unpacked=$(mktemp -d)",
    '  tar -xzf "$archive" -C "$unpacked"',
    '  dir=$(ls -d "$unpacked"/*)',
    "fi",
    'mkdir -p "$cli/versions"',
    'if [ -n "$staged" ]; then',
    "  version=$staged",
    "else",
    '  version=$(sed -n \'s/.*"version":"\\([^"]*\\)".*/\\1/p\' "$dir/runtime.json")',
    '  mv "$dir" "$cli/versions/$version"',
    '  printf \'{"sha256":"%s"}\' "$sha" > "$cli/versions/$version/.install-complete"',
    "fi",
    'if [ "$verb" = stage ]; then',
    '  printf \'{"version":"%s"}\\n\' "$version" > "$cli/staged.json"',
    "else",
    '  printf \'{"version":"%s"}\\n\' "$version" > "$cli/current.json"',
    '  : > "$cli/launcher.json"',
    '  rm -f "$cli/staged.json"',
    "fi",
  ].join("\n");
const LEGACY_INSTALLER = fakeInstaller(true);
const FAKE_INSTALLER = fakeInstaller(false);

for (const shell of [["dash"], ["busybox", "sh"]] as const) {
  const [file, ...prefix] = shell;
  const available =
    process.platform === "linux" && spawnSync(file, [...prefix, "-c", "exit 0"]).status === 0;
  it.skipIf(!available)("installs layered runtimes under " + shell.join(" "), async () => {
    const root = await mkdtemp(join(tmpdir(), "f5-bootstrap-test-"));
    const home = join(root, "home");
    const remote = join(home, ".f5", "remote");
    try {
      await mkdir(home, { mode: 0o700 });
      const run = (args: readonly string[], input?: Buffer | string, path?: string) =>
        spawnSync(file, [...prefix, ...args], {
          input,
          env: { ...process.env, HOME: home, ...(path ? { PATH: path } : {}) },
          encoding: "utf8",
          timeout: 10_000,
        });
      const ok = (result: ReturnType<typeof run>) => {
        expect(result.status, result.stderr || String(result.error ?? "")).toBe(0);
        return result.stdout;
      };
      const script = join(remote, "bin", "f5-remote-" + REMOTE_BOOTSTRAP_KEY);
      ok(run(remoteBootstrapInstallCommand.slice(1), REMOTE_BOOTSTRAP_SCRIPT));
      expect(await readFile(script, "utf8")).toBe(REMOTE_BOOTSTRAP_SCRIPT);
      const status = () => JSON.parse(ok(run([script, "status"])));
      const initial = status();
      const platform = initial.platform as string;
      expect(initial).toMatchObject({ version: null, layers: [], staged: null });
      expect(initial.glibc).toMatch(/^\d+\.\d+$/);
      expect(initial.freeKb).toBeGreaterThan(0);

      const pack = async (
        version: string,
        options: { base: boolean; extra?: string; legacy?: boolean },
      ) => {
        const stem = `f5-${version}-${platform}`;
        const source = join(root, "src-" + version);
        const content = join(source, stem);
        await rm(source, { recursive: true, force: true });
        await mkdir(content, { recursive: true });
        await writeFile(join(content, "f5"), options.legacy ? LEGACY_INSTALLER : FAKE_INSTALLER, {
          mode: 0o700,
        });
        await writeFile(
          join(content, "runtime.json"),
          JSON.stringify({ version, target: platform, nodeVersion: "26.10.0" }),
        );
        await writeFile(join(content, "bun.lock"), LOCK);
        if (options.base) {
          await mkdir(join(content, "runtime"));
          await mkdir(join(content, "node_modules", "pad"), { recursive: true });
          await writeFile(join(content, "runtime", "node"), "node");
          await writeFile(join(content, "node_modules", "pad", "package.json"), "{}");
        }
        if (options.extra) await writeFile(join(content, options.extra), "x");
        const archive = join(root, `${stem}.tgz`);
        expect(spawnSync("tar", ["-czf", archive, "-C", source, stem]).status).toBe(0);
        const data = await readFile(archive);
        return { data, sha: digest(data), size: String(data.length) };
      };
      const upload = (blob: { data: Buffer; sha: string; size: string }) => {
        expect(ok(run([script, "chunks", blob.sha, blob.size])).trim()).toBe("");
        ok(run([script, "chunk", blob.sha, blob.size, "0", blob.sha], blob.data));
        expect(ok(run([script, "chunks", blob.sha, blob.size])).trim()).toBe("0");
      };

      // Malformed and unsafe uploads are refused before anything installs.
      const full = await pack("1.0.0", { base: true, legacy: true });
      const pin = ["1.0.0", full.sha, full.size, "install"];
      expect(run([script, "receive", ...pin], Buffer.alloc(0)).status).toBe(1);
      expect(
        run([script, "receive", ...pin], Buffer.concat([full.data, Buffer.of(0)])).status,
      ).toBe(1);
      expect(
        run([script, "receive", "1.0.0", full.sha, full.size, "replace"], full.data).stderr,
      ).toContain("Invalid install mode.");
      expect(
        run([script, "chunk", full.sha, full.size, "0", "0".repeat(64)], full.data).status,
      ).toBe(1);
      await symlink("f5", join(root, "src-1.0.0", `f5-1.0.0-${platform}`, "alias"));
      const linked = join(root, "linked.tgz");
      spawnSync("tar", ["-czf", linked, "-C", join(root, "src-1.0.0"), `f5-1.0.0-${platform}`]);
      const withLink = await readFile(linked);
      const linkResult = run(
        [script, "receive", "1.0.0", digest(withLink), String(withLink.length), "install"],
        withLink,
      );
      expect(linkResult.stderr).toContain(
        "Runtime archive entry type or expanded size is invalid.",
      );

      // A host without room is refused before extraction. Some BusyBox builds run their own
      // df applet ahead of PATH, so only dash can see the stub.
      if (file === "dash") {
        const fakeBin = join(root, "fake-bin");
        await mkdir(fakeBin);
        await writeFile(
          join(fakeBin, "df"),
          "#!/bin/sh\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted\\nfs 10 10 0 100% /\\n'\n",
          { mode: 0o755 },
        );
        const cramped = run(
          [script, "receive", ...pin],
          full.data,
          `${fakeBin}:${process.env.PATH ?? ""}`,
        );
        expect(cramped.stderr).toMatch(/needs about \d+ MB free/);
        // Its own exit code lets the workstation report a disk refusal.
        expect(cramped.status).toBe(5);
      }

      // A full install from resumable chunks seeds the base layer, even for a runtime that
      // installs only from the archive.
      upload(full);
      ok(run([script, "finish", ...pin]));
      const key = runtimeLayerKey(platform, "26.10.0", Buffer.from(LOCK));
      expect(status()).toMatchObject({ version: "1.0.0", layers: [key], staged: null });
      expect(await readdir(join(remote, "run"))).toEqual([]);

      // An app layer may not carry its base layer's directories.
      const unsafe = await pack("1.0.1", { base: true });
      upload(unsafe);
      const refusedApp = run([
        script,
        "app",
        "1.0.1",
        unsafe.sha,
        unsafe.size,
        key,
        full.sha,
        "stage",
      ]);
      expect(refusedApp.stderr).toContain("Unsafe archive path.");
      // A verified upload that can never install does not wait a week for the sweep.
      expect(await readdir(join(remote, "run"))).toEqual([]);
      const app = await pack("1.0.1", { base: false });
      expect(
        run([script, "app", "1.0.1", app.sha, app.size, "f".repeat(64), app.sha, "stage"]).stderr,
      ).toContain("The base layer is missing.");

      // Stale stages and week-old uploads go; older layers beyond two are collected.
      const old = new Date(Date.now() - 8 * 86_400_000);
      await mkdir(join(remote, "run", "stage.crashed"));
      for (const name of ["1", "2"].map((digit) => digit.repeat(64))) {
        await mkdir(join(remote, "layers", name));
        await utimes(join(remote, "layers", name), old, old);
      }
      upload(app);
      const staleUpload = join(remote, "run", "upload-" + "e".repeat(64));
      await mkdir(staleUpload);
      await utimes(staleUpload, old, old);
      ok(run([script, "app", "1.0.1", app.sha, app.size, key, full.sha, "stage"]));
      const layers = await readdir(join(remote, "layers"));
      expect(layers).toHaveLength(2);
      expect(layers).toContain(key);
      expect(await readdir(join(remote, "run"))).toEqual([]);
      expect(status()).toMatchObject({ version: "1.0.0", staged: "1.0.1" });
      // Another device's fresh upload survives this one's chunks.
      const fresh = join(remote, "run", "upload-" + "d".repeat(64));
      await mkdir(fresh);
      upload(app);
      expect((await readdir(join(remote, "run"))).sort()).toEqual(
        ["upload-" + "d".repeat(64), "upload-" + app.sha].sort(),
      );
      await rm(fresh, { recursive: true });
      await rm(join(remote, "run", "upload-" + app.sha), { recursive: true });
      // The staged runtime shares the layer's files instead of copying them.
      const [linkedNode, layerNode] = await Promise.all([
        stat(join(remote, "cli", "versions", "1.0.1", "runtime", "node")),
        stat(join(remote, "layers", key, "runtime", "node")),
      ]);
      expect(linkedNode.ino).toBe(layerNode.ino);
      expect(
        JSON.parse(
          await readFile(join(remote, "cli", "versions", "1.0.1", ".install-complete"), "utf8"),
        ),
      ).toEqual({ sha256: full.sha });

      expect(run([script, "apply", "9.9.9", "now"]).stderr).toContain(
        "No staged runtime update exists.",
      );
      expect(run([script, "apply", "1.0.1", "later"]).stderr).toContain("Invalid apply mode.");
      // An automatic apply leaves a host in use alone and says so with exit code 4.
      await writeFile(join(remote, "cli", "busy"), "");
      expect(run([script, "apply", "1.0.1", "auto"]).status).toBe(4);
      expect(status()).toMatchObject({ version: "1.0.0", staged: "1.0.1" });
      await rm(join(remote, "cli", "busy"));
      ok(run([script, "apply", "1.0.1", "auto"]));
      expect(status()).toMatchObject({ version: "1.0.1", staged: null, rolledBack: null });
      // A launcher rollback is reported so later connects skip that version.
      await writeFile(
        join(remote, "cli", "outcome.json"),
        JSON.stringify({ id: "x", outcome: "rolled-back", version: "1.0.2" }),
      );
      expect(status()).toMatchObject({ rolledBack: "1.0.2" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}
