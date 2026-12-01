import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import * as path from "node:path";

/** macOS sun_path has 104 bytes, including the terminating NUL. */
export const MAX_UNIX_SOCKET_PATH_BYTES = 103;
export const SSH_CONTROL_SOCKET_SUFFIX = ".xxxxxxxxxxxxxxxx";

export async function assertPrivateDirectory(directory: string): Promise<void> {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700)
    throw new Error("The runtime directory must be owned by the current user with mode 0700.");
}

export function assertSshSocketPath(socket: string, kind: "control" | "forward" | "remote"): void {
  if (!path.isAbsolute(socket) || /[:%\\\p{Cc}]/u.test(socket) || socket.includes("${"))
    throw new Error(
      "SSH socket paths must be absolute and contain no colons, percent signs, backslashes, environment expansions, or control characters.",
    );
  const bytes = Buffer.byteLength(socket + (kind === "control" ? SSH_CONTROL_SOCKET_SUFFIX : ""));
  if (bytes > (kind === "remote" ? 100 : MAX_UNIX_SOCKET_PATH_BYTES))
    throw new Error(
      "The F5 state directory path is too long for SSH sockets. Use a shorter state directory.",
    );
}

export function sshSocketPaths(
  root: string,
  profileId: string,
  remoteId: string,
  xdgRuntimeDir?: string,
) {
  if (xdgRuntimeDir && !path.isAbsolute(xdgRuntimeDir))
    throw new Error("XDG_RUNTIME_DIR must be absolute.");
  const key = createHash("sha256")
    .update(JSON.stringify([profileId, remoteId]))
    .digest("hex")
    .slice(0, 12);
  const parent = xdgRuntimeDir
    ? path.join(xdgRuntimeDir, "f5")
    : path.join(path.resolve(root), "run");
  const directory = path.join(parent, key);
  const control = path.join(directory, "ctl");
  const forward = path.join(directory, "fwd");
  assertSshSocketPath(control, "control");
  assertSshSocketPath(forward, "forward");
  return { parent, directory, control, forward };
}

export async function prepareSshSocketDirectory(
  root: string,
  profileId: string,
  remoteId: string,
  xdgRuntimeDir = process.env.XDG_RUNTIME_DIR,
) {
  const sockets = sshSocketPaths(root, profileId, remoteId, xdgRuntimeDir);
  if (xdgRuntimeDir) await assertPrivateDirectory(path.resolve(xdgRuntimeDir));
  for (const directory of [sockets.parent, sockets.directory]) {
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await assertPrivateDirectory(directory);
  }
  return sockets;
}
