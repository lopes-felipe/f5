import { EnvironmentId } from "@t3tools/contracts";
import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readFile, rm } from "node:fs/promises";
import * as path from "node:path";
import { syncDirectory } from "./distribution/files.ts";
import { isLoopbackHost } from "./networkHost.ts";
import { assertPrivateWindowsAcl } from "./windowsPowerShell.ts";

const MAX_TOKEN_BYTES = 4096;
const WEB_AUTH_ADDRESS_FILE = "web-auth-address.json";

export function webAuthAddressPath(stateDir: string): string {
  return path.join(stateDir, WEB_AUTH_ADDRESS_FILE);
}

export async function readWebAuthAddress(
  stateDir: string,
): Promise<{ host: string; port: number } | null> {
  const file = webAuthAddressPath(stateDir);
  const stat = await lstat(file).catch(() => null);
  if (
    !stat?.isFile() ||
    stat.size > 4096 ||
    (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600))
  )
    return null;
  const value = JSON.parse(await readFile(file, "utf8")) as {
    host?: unknown;
    port?: unknown;
  } | null;
  const host = value?.host;
  const port = value?.port;
  return typeof host === "string" &&
    isLoopbackHost(host) &&
    typeof port === "number" &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535
    ? { host, port }
    : null;
}

export async function readServerAuthTokenFile(file: string): Promise<string> {
  const refusal = new Error(
    "--auth-token-file requires an absolute path to a user-owned regular 0600 file containing a token of at least 32 bytes.",
  );
  if (!path.isAbsolute(file) || !process.getuid) throw refusal;
  const uid = process.getuid();
  try {
    // O_NONBLOCK prevents a FIFO substituted for the file from hanging startup.
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600) throw refusal;
      const bytes = Buffer.alloc(MAX_TOKEN_BYTES + 1);
      let total = 0;
      while (total < bytes.length) {
        const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > MAX_TOKEN_BYTES) throw refusal;
      const token = bytes
        .subarray(0, total)
        .toString("utf8")
        .replace(/\r?\n$/u, "");
      if (token.length < 32 || !/^[\x21-\x7e]+$/u.test(token)) throw refusal;
      return token;
    } finally {
      await handle.close();
    }
  } catch {
    // Do not surface filesystem details or file content in startup diagnostics.
    throw refusal;
  }
}

export async function readWebAuthToken(stateDir: string): Promise<string> {
  const file = path.join(stateDir, "web-auth-token");
  if (process.platform === "win32") {
    if (!(await lstat(file)).isFile())
      throw new Error("Invalid F5 web authentication credential file.");
    await assertPrivateWindowsAcl(file, false);
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size !== 43 ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600))
    ) {
      throw new Error("Invalid F5 web authentication credential file.");
    }
    const bytes = Buffer.alloc(44);
    const { bytesRead } = await handle.read(bytes);
    const token = bytes.subarray(0, bytesRead).toString("utf8");
    if (!/^[A-Za-z0-9_-]{43}$/u.test(token))
      throw new Error("Invalid F5 web authentication credential.");
    return token;
  } finally {
    await handle.close();
  }
}

export async function readOrCreateWebAuthToken(stateDir: string): Promise<string> {
  try {
    return await readWebAuthToken(stateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const file = path.join(stateDir, "web-auth-token");
  const staging = file + "." + randomUUID();
  const token = randomBytes(32).toString("base64url");
  const handle = await open(staging, "wx", 0o600);
  try {
    try {
      await handle.writeFile(token);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(staging, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return await readWebAuthToken(stateDir);
    }
    await syncDirectory(stateDir);
    return token;
  } finally {
    await rm(staging, { force: true });
  }
}

export async function readOrCreateEnvironmentId(stateDir: string): Promise<EnvironmentId> {
  const file = path.join(stateDir, "environment-id");
  const read = async () => {
    const value = (await readFile(file, "utf8")).trim();
    if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(value))
      throw new Error("The stored F5 environment id is invalid.");
    return EnvironmentId.makeUnsafe(value);
  };
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const id = randomUUID();
  const staging = file + "." + id;
  const handle = await open(staging, "wx", 0o600);
  try {
    try {
      await handle.writeFile(id + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Publish a fully written file, with no overwrite if another process won.
    try {
      await link(staging, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return await read();
    }
    await syncDirectory(stateDir);
    return EnvironmentId.makeUnsafe(id);
  } finally {
    await rm(staging, { force: true });
  }
}
