import { chmod, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readOrCreateEnvironmentId, readServerAuthTokenFile } from "./serverRuntimeFiles.ts";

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
