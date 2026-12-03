import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { cliTarget, sha256File } from "@t3tools/shared/cliRelease";
import { describe, expect, it, vi } from "vitest";
import { SKIP_ON_MANAGED_WORKSTATION } from "../testing/workstationSecurity";
import { stageLocalDirectory, stageLocalRelease, validateArchiveListing } from "./installation";
import { serviceDefinition } from "./services";

// These install fixture runtimes with a `#!/bin/sh` launcher that they archive and run. Endpoint
// security on managed Macs flags that, so only CI runners and non-macOS hosts run them.
const itInstalls = it.skipIf(process.platform === "win32" || SKIP_ON_MANAGED_WORKSTATION);
describe("runtime installation boundaries", () => {
  itInstalls(
    "stages a verified local archive without fetching and rejects a bad digest",
    async () => {
      const scratch = await mkdtemp(join(tmpdir(), "f5-archive-"));
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled"));
      try {
        const version = "1.2.3-beta.1";
        const target = cliTarget();
        const stem = "f5-" + version + "-" + target;
        const fixture = join(scratch, stem);
        await mkdir(join(fixture, "runtime"), { recursive: true });
        const writeExecutable = (file: string, stdout: object) =>
          writeFile(file, "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify(stdout) + "'\n", {
            mode: 0o700,
          });
        await writeExecutable(join(fixture, "runtime", "node"), {
          node: "26.0.0",
          arch: process.arch,
          platform: process.platform,
        });
        await writeExecutable(join(fixture, "f5"), { version, target, launcherProtocol: 1 });
        await writeFile(join(fixture, "runtime.json"), JSON.stringify({ version, target }));
        const archive = join(scratch, "fixture.tar.gz");
        await promisify(execFile)("tar", ["-czf", archive, "-C", scratch, stem]);
        const root = join(scratch, "installation");
        const local = {
          file: archive,
          size: (await stat(archive)).size,
          sha256: await sha256File(archive),
        };
        await expect(stageLocalRelease(root, { ...local, sha256: "0".repeat(64) })).rejects.toThrow(
          "integrity",
        );
        expect(await readdir(root)).toEqual([]);
        expect(await stageLocalRelease(root, local)).toBe(version);
        expect(await stageLocalRelease(root, local, undefined, "1.2.4")).toBe("1.2.4");
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        fetch.mockRestore();
        await rm(scratch, { recursive: true, force: true });
      }
    },
  );
  itInstalls(
    "installs an assembled runtime directory by moving it and seals it with the archive digest",
    async () => {
      const scratch = await mkdtemp(join(tmpdir(), "f5-archive-dir-"));
      try {
        const version = "1.2.3";
        const target = cliTarget();
        const root = join(scratch, "installation");
        const assemble = async (name: string) => {
          const directory = join(scratch, name);
          await mkdir(join(directory, "runtime"), { recursive: true });
          const writeExecutable = (file: string, stdout: object) =>
            writeFile(file, "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify(stdout) + "'\n", {
              mode: 0o700,
            });
          await writeExecutable(join(directory, "runtime", "node"), {
            node: "26.0.0",
            arch: process.arch,
            platform: process.platform,
          });
          await writeExecutable(join(directory, "f5"), { version, target, launcherProtocol: 1 });
          await writeFile(join(directory, "runtime.json"), JSON.stringify({ version, target }));
          return directory;
        };
        const sha256 = "a".repeat(64);
        const linked = await assemble("linked");
        await symlink("f5", join(linked, "alias"));
        await expect(stageLocalDirectory(root, { directory: linked, sha256 })).rejects.toThrow(
          "only regular files",
        );
        await expect(stageLocalDirectory(root, { directory: "relative", sha256 })).rejects.toThrow(
          "absolute path",
        );
        const directory = await assemble("assembled");
        expect(await stageLocalDirectory(root, { directory, sha256 }, undefined, "1.2.4")).toBe(
          "1.2.4",
        );
        expect(await stageLocalDirectory(root, { directory, sha256 })).toBe(version);
        await expect(stat(directory)).rejects.toThrow();
        const sentinel = JSON.parse(
          await readFile(join(root, "versions", version, ".install-complete"), "utf8"),
        );
        expect(sentinel).toMatchObject({ sha256, version });
        // The same version from other contents is refused instead of silently reused.
        await expect(
          stageLocalDirectory(root, { directory: await assemble("other"), sha256: "b".repeat(64) }),
        ).rejects.toThrow("different immutable contents");
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  );

  it("rejects tar traversal, absolute paths, symlinks and hard links", () => {
    expect(() =>
      validateArchiveListing(
        "f5/\nf5/client/index.html\n",
        "drwxr-xr-x 0 user group 0 Oct 2 f5/\n-rw-r--r-- 0 user group 100 Oct 2 f5/client/index.html\n",
        "f5",
      ),
    ).not.toThrow();
    // Windows bsdtar listing with CRLF line endings.
    expect(() =>
      validateArchiveListing(
        "f5/\r\nf5/f5.exe\r\n",
        "drwxr-xr-x  0 0      0           0 Oct  2 10:00 f5/\r\n-rwxr-xr-x  0 0      0         100 Oct  2 10:00 f5/f5.exe\r\n",
        "f5",
      ),
    ).not.toThrow();
    for (const file of [
      "../database",
      "/etc/passwd",
      "f5/../database",
      "f5\\..\\database",
      "elsewhere/file",
    ])
      expect(() => validateArchiveListing(file + "\n", "-rw file\n", "f5")).toThrow();
    for (const type of ["l", "h", "b", "c"])
      expect(() => validateArchiveListing("f5/file\n", type + "rw file\n", "f5")).toThrow();
  });
  it("quotes service arguments and rejects incomplete Windows service definitions", () => {
    expect(
      serviceDefinition("linux", ["/a space/node", "/f5/launcher.cjs", "%home/$value"]).contents,
    ).toContain('"/a space/node"');
    expect(serviceDefinition("linux", ["%home/$value"]).contents).toContain("%%home/$$value");
    expect(serviceDefinition("darwin", ["/a&b/node"]).contents).toContain("/a&amp;b/node");
    expect(() => serviceDefinition("linux", ["bad\npath"])).toThrow();
    expect(() => serviceDefinition("win32", ["f5"])).toThrow("Windows services require");
  });
});
