import { chmod, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  readOrCreateEnvironmentId,
  readOrCreateWebAuthToken,
  readServerAuthTokenFile,
} from "./serverRuntimeFiles.ts";

it("publishes exactly one complete environment identity under concurrent starts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "f5-identity-"));
  try {
    const ids = await Promise.all(
      Array.from({ length: 16 }, () => readOrCreateEnvironmentId(directory)),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await readOrCreateEnvironmentId(directory)).toBe(ids[0]);
    expect(await readdir(directory)).toEqual(["environment-id"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("reuses a private web server credential across concurrent starts and restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "f5-web-token-"));
  try {
    const tokens = await Promise.all(
      Array.from({ length: 8 }, () => readOrCreateWebAuthToken(directory)),
    );
    expect(new Set(tokens).size).toBe(1);
    expect(Buffer.from(tokens[0]!, "base64url").length).toBe(32);
    expect(await readOrCreateWebAuthToken(directory)).toBe(tokens[0]);
    expect(await readdir(directory)).toEqual(["web-auth-token"]);
    if (process.platform !== "win32") {
      const file = join(directory, "web-auth-token");
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      await chmod(file, 0o640);
      await expect(readOrCreateWebAuthToken(directory)).rejects.toThrow(
        "Invalid F5 web authentication credential",
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "accepts a private regular token file and refuses insecure inputs",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "f5-token-"));
    try {
      const file = join(directory, "token");
      const token = "0123456789abcdef".repeat(2);
      await writeFile(file, token + "\n", { mode: 0o600 });
      expect(await readServerAuthTokenFile(file)).toBe(token);
      const owner = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
      try {
        await expect(readServerAuthTokenFile(file)).rejects.toThrow("user-owned");
      } finally {
        owner.mockRestore();
      }
      const alias = join(directory, "alias");
      await symlink(file, alias);
      for (const unsafe of [directory, alias, "token"])
        await expect(readServerAuthTokenFile(unsafe)).rejects.toThrow("0600");
      await chmod(file, 0o640);
      await expect(readServerAuthTokenFile(file)).rejects.toThrow("0600");
      await chmod(file, 0o600);
      await writeFile(file, "short");
      await expect(readServerAuthTokenFile(file)).rejects.toThrow("32 bytes");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
