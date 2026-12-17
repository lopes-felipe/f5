import { chmod, mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { profileStateDir } from "../profilePaths";
import {
  assertOpenSshVersion,
  makeSshSpawner,
  resolveSshHostPolicy,
  sshForwardArgs,
  sshMasterArgs,
  sshTcpForwardArgs,
  sshMuxArgs,
  sshResolveArgs,
} from "./command";
import {
  assertSshSocketPath,
  MAX_UNIX_SOCKET_PATH_BYTES,
  prepareSshSocketDirectory,
  SSH_CONTROL_SOCKET_SUFFIX,
  sshSocketPaths,
} from "./socketPaths";

describe.skipIf(process.platform === "win32")("remote SSH commands", () => {
  it("uses a short installation-relative path for a non-default profile in an 11-character home", () => {
    const root = "/Users/abcdefghijk/.f5/userdata";
    const profileId = "a".repeat(32);
    const profile = profileStateDir(root, { id: profileId, isDefault: false });
    const oldDirectory = join(profile, "remote", "r".repeat(16));
    expect(() => assertSshSocketPath(join(oldDirectory, "ctl"), "control")).toThrow(
      "Use a shorter state directory",
    );
    expect(() => assertSshSocketPath(join(oldDirectory, "fwd.sock"), "forward")).toThrow(
      "Use a shorter state directory",
    );
    const sockets = sshSocketPaths(root, profileId, "remote-id");
    expect(sockets.directory).toMatch(/^\/Users\/abcdefghijk\/\.f5\/userdata\/run\/[0-9a-f]{12}$/u);
    expect(Buffer.byteLength(sockets.control + SSH_CONTROL_SOCKET_SUFFIX)).toBeLessThanOrEqual(
      MAX_UNIX_SOCKET_PATH_BYTES,
    );
    expect(sshSocketPaths(root, "b".repeat(32), "remote-id").directory).not.toBe(sockets.directory);
    expect(sshSocketPaths(root, profileId, "remote-id", "/run/user/256").parent).toBe(
      "/run/user/256/f5",
    );
  });

  it.skipIf(process.platform === "win32")(
    "refuses a shared or symlinked runtime directory",
    async () => {
      const scratch = await mkdtemp("/tmp/f5-");
      try {
        const state = join(scratch, "state");
        await mkdir(state, { mode: 0o700 });
        const xdg = join(scratch, "runtime");
        await mkdir(xdg, { mode: 0o755 });
        await chmod(xdg, 0o755);
        await expect(prepareSshSocketDirectory(state, "p", "r", xdg)).rejects.toThrow("0700");
        const paths = await prepareSshSocketDirectory(state, "p", "r", "");
        await rm(paths.directory, { recursive: true });
        await symlink(state, paths.directory);
        await expect(prepareSshSocketDirectory(state, "p", "r", "")).rejects.toThrow("0700");
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  );

  it.each(["-oProxyCommand=x", "a b", "a@b@c", "a\n", "a\0b"])(
    "rejects unsafe SSH host %j",
    (host) => {
      expect(() => sshResolveArgs(host)).toThrow("Invalid SSH host");
    },
  );

  it.each(["yes", "true", "ask", "accept-new"])(
    "requires an existing host key for %s",
    (policy) => {
      expect(
        resolveSshHostPolicy("stricthostkeychecking " + policy + "\nproxycommand nc %h %p"),
      ).toEqual({ hasProxyCommand: true, hostKeyChecking: "yes" });
    },
  );

  it.each(["no", "off", "false"])("requires explicit consent for %s", (policy) => {
    const output = "stricthostkeychecking " + policy;
    expect(() => resolveSshHostPolicy(output)).toThrow("Explicit consent");
    expect(resolveSshHostPolicy(output, true)).toEqual({
      hasProxyCommand: false,
      hostKeyChecking: "no",
    });
  });

  it("rejects missing policy and old clients and counts bytes, including the control suffix", () => {
    expect(() => resolveSshHostPolicy("stricthostkeychecking surprise", true)).toThrow("policy");
    expect(() => assertOpenSshVersion("OpenSSH_8.6p1, OpenSSL")).toThrow("8.7");
    expect(() => assertOpenSshVersion("OpenSSH_8.7p1, OpenSSL")).not.toThrow();
    expect(() => assertSshSocketPath("/" + "é".repeat(51), "forward")).not.toThrow();
    expect(() => assertSshSocketPath("/" + "é".repeat(52), "forward")).toThrow("too long");
    expect(() => assertSshSocketPath("/" + "f".repeat(85), "control")).not.toThrow();
    expect(() => assertSshSocketPath("/" + "f".repeat(86), "control")).toThrow("too long");
    expect(() => assertSshSocketPath("/" + "f".repeat(100), "remote")).toThrow("too long");
  });

  it("uses only the given control socket and quotes remote arguments", () => {
    expect(() => assertSshSocketPath("/tmp/a\\b", "forward")).toThrow("backslashes");
    expect(() => assertSshSocketPath("/tmp/${HOME}/ctl", "control")).toThrow(
      "environment expansions",
    );
    expect(
      resolveSshHostPolicy("stricthostkeychecking yes\nproxyjump bastion").hasProxyCommand,
    ).toBe(true);
    const control = "/run/f5/ctl";
    const master = sshMasterArgs("me@host", control, "yes");
    for (const option of [
      "ClearAllForwardings=yes",
      "StreamLocalBindUnlink=yes",
      "ForwardAgent=no",
      "ForwardX11=no",
      "PermitLocalCommand=no",
      "StrictHostKeyChecking=yes",
    ])
      expect(master).toContain(option);
    expect(master.slice(-2)).toEqual(["--", "me@host"]);
    expect(master).not.toContain("UserKnownHostsFile=/dev/null");
    expect(sshMasterArgs("me@host", control, "no")).toContain("UserKnownHostsFile=/dev/null");
    expect(sshMuxArgs("me@host", control, ["printf", "a'b; c"])).toEqual([
      "-F",
      "none",
      "-S",
      control,
      "-o",
      "ControlMaster=no",
      "-o",
      "ProxyCommand=false",
      "-o",
      "BatchMode=yes",
      "-T",
      "--",
      "me@host",
      "'printf' 'a'\\''b; c'",
    ]);
    expect(sshForwardArgs("me@host", control, "/run/f5/fwd", "/home/me/server.sock")).toEqual([
      "-F",
      "none",
      "-S",
      control,
      "-O",
      "forward",
      "-L",
      "/run/f5/fwd:/home/me/server.sock",
      "--",
      "me@host",
    ]);
  });

  it("forwards only unprivileged remote ports over loopback", () => {
    const control = "/run/f5/ctl";
    expect(sshTcpForwardArgs("me@host", control, "cancel", 52_000, 5173)).toEqual([
      "-F",
      "none",
      "-S",
      control,
      "-O",
      "cancel",
      "-L",
      "127.0.0.1:52000:localhost:5173",
      "--",
      "me@host",
    ]);
    expect(() => sshTcpForwardArgs("me@host", control, "forward", 52_000, 22)).toThrow(
      "Only ports 1024 to 65535",
    );
    expect(() => sshTcpForwardArgs("me@host", control, "forward", 0, 5173)).toThrow();
    expect(() => sshTcpForwardArgs("me@host", control, "forward", 52_000, 70_000)).toThrow();
  });

  it("spawns directly with the allowlisted SSH environment", () => {
    const run = makeSshSpawner((file, args, { env }) => ({ file, args, env }), {
      PATH: "/usr/bin",
      LC_CTYPE: "C",
      F5_REMOTE_SSH_AUTH_SOCK: "/auth.sock",
      F5_AUTH_TOKEN: "private",
      GIT_ASKPASS: "/helper",
    });
    expect(run(["-V"])).toEqual({
      file: "ssh",
      args: ["-V"],
      env: { PATH: "/usr/bin", LC_CTYPE: "C", SSH_AUTH_SOCK: "/auth.sock" },
    });
  });
});
