import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  REMOTE_BOOTSTRAP_KEY,
  REMOTE_BOOTSTRAP_SCRIPT,
  remoteBootstrapInstallCommand,
} from "./remoteBootstrap";

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

for (const shell of [["dash"], ["busybox", "sh"]] as const) {
  const [file, ...prefix] = shell;
  const available =
    process.platform === "linux" && spawnSync(file, [...prefix, "-c", "exit 0"]).status === 0;
  it.skipIf(!available)("validates bootstrap uploads under " + shell.join(" "), async () => {
    const root = await mkdtemp(join(tmpdir(), "f5-bootstrap-test-"));
    const home = join(root, "home");
    try {
      await mkdir(home, { mode: 0o700 });
      const run = (args: readonly string[], input?: Buffer | string) =>
        spawnSync(file, [...prefix, ...args], {
          input,
          env: { ...process.env, HOME: home },
          encoding: "utf8",
          timeout: 5000,
        });
      const script = join(home, ".f5", "remote", "bin", "f5-remote-" + REMOTE_BOOTSTRAP_KEY);
      expect(run(remoteBootstrapInstallCommand.slice(1), REMOTE_BOOTSTRAP_SCRIPT).status).toBe(0);
      expect(await readFile(script, "utf8")).toBe(REMOTE_BOOTSTRAP_SCRIPT);
      const status = run([script, "status"]);
      expect(status.status).toBe(0);
      const { platform } = JSON.parse(status.stdout) as { platform: string };
      expect(JSON.parse(status.stdout).version).toBeNull();
      const stem = "f5-1.0.0-" + platform;
      const content = join(root, stem);
      const archive = join(root, "archive.tgz");
      await mkdir(content);
      await writeFile(
        join(content, "f5"),
        [
          "#!/bin/sh",
          "set -eu",
          '[ "$1" = install ]',
          'mkdir -p "$3"',
          'printf \'%s\\n\' \'{"version":"1.0.0"}\' > "$3/current.json"',
        ].join("\n"),
        { mode: 0o700 },
      );
      const pack = async () => {
        expect(spawnSync("tar", ["-czf", archive, "-C", root, stem]).status).toBe(0);
        return readFile(archive);
      };
      const data = await pack();
      const pin = ["1.0.0", digest(data), String(data.length)];
      expect(run([script, "receive", ...pin], Buffer.alloc(0)).status).toBe(1);
      expect(run([script, "receive", ...pin], Buffer.concat([data, Buffer.of(0)])).status).toBe(1);
      expect(run([script, "chunk", ...pin, "0", "0".repeat(64)], data).status).toBe(1);
      await symlink("f5", join(content, "alias"));
      const withLink = await pack();
      const linkResult = run(
        [script, "receive", "1.0.0", digest(withLink), String(withLink.length)],
        withLink,
      );
      expect(linkResult.stderr).toContain(
        "Runtime archive entry type or expanded size is invalid.",
      );
      expect(linkResult.status).toBe(1);
      expect(run([script, "chunk", ...pin, "0", digest(data)], data).status).toBe(0);
      expect(run([script, "chunk", ...pin, "0", digest(data)], data).status).toBe(0);
      const finish = run([script, "finish", ...pin]);
      expect(finish.status, finish.stderr || String(finish.error ?? "")).toBe(0);
      expect(JSON.parse(run([script, "status"]).stdout).version).toBe("1.0.0");
      expect(await readdir(join(home, ".f5", "remote", "run"))).toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}
