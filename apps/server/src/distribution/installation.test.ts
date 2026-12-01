import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { cliTarget, sha256File } from "@t3tools/shared/cliRelease";
import { describe, expect, it, vi } from "vitest";
import { stageLocalRelease, validateArchiveListing } from "./installation";
import { serviceDefinition } from "./services";
describe("runtime installation boundaries", () => {
  it.skipIf(process.platform === "win32")(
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
