import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { runMigrations } from "./persistence/Migrations.ts";
import { makeRuntimeSqliteLayer } from "./persistence/Layers/Sqlite.ts";
import { decryptSecretValue } from "./auth/secretStoreKey.ts";

import { applyPendingRestore, rebindRestoredProviderHomes } from "./backupService.ts";
import { fallbackDefaultProfile } from "./profiles/ProfileRegistryStore";

const tempDirs: string[] = [];

async function createDatabase(path: string, value: string): Promise<void> {
  await Effect.runPromise(
    runMigrations.pipe(Effect.provide(makeRuntimeSqliteLayer({ filename: path }))),
  );
  const database = new DatabaseSync(path);
  database.prepare("INSERT INTO checkpoint_diff_blobs VALUES ('fixture', 0, 1, ?, '')").run(value);
  database.close();
}

function readDatabaseValue(path: string): string {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return (database.prepare("SELECT diff FROM checkpoint_diff_blobs").get() as { diff: string })
      .diff;
  } finally {
    database.close();
  }
}

async function tempDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "f5-backup-restore-"));
  tempDirs.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("applyPendingRestore", () => {
  it("seals restored credentials before replacing the destination secret store", async () => {
    const stateDir = await tempDir();
    const stagingDir = join(stateDir, "restore-staging", "seal-credentials");
    const payload = join(stagingDir, "payload");
    const secretsDir = join(stateDir, "secrets");
    await mkdir(join(payload, "secrets"), { recursive: true });
    await mkdir(secretsDir);
    await createDatabase(join(payload, "database.sqlite"), "restored-state");
    const key = Buffer.alloc(32, 7);
    await writeFile(join(secretsDir, "secret-store-key.bin"), key);
    await writeFile(join(payload, "secrets", "secret-store-key.bin"), Buffer.alloc(32, 8));
    await writeFile(join(payload, "secrets", "mcp-secret-fixture.bin"), "synthetic credential");
    await writeFile(
      join(stateDir, "restore-pending.json"),
      JSON.stringify({
        version: 1,
        restoreId: "seal-credentials",
        stagedAt: new Date().toISOString(),
        sourceCreatedAt: new Date().toISOString(),
        stagingDir,
        replaceSecrets: true,
      }),
    );
    await applyPendingRestore({
      stateDir,
      dbPath: join(stateDir, "state.sqlite"),
      attachmentsDir: join(stateDir, "attachments"),
      keybindingsConfigPath: join(stateDir, "keybindings.json"),
      secretsDir,
    });
    const bytes = await readFile(join(secretsDir, "mcp-secret-fixture.bin"));
    expect(bytes.includes("synthetic credential")).toBe(false);
    expect(Buffer.from(decryptSecretValue(key, "mcp-secret-fixture", bytes)!)).toEqual(
      Buffer.from("synthetic credential"),
    );
    expect(await readFile(join(secretsDir, "secret-store-key.bin"))).toEqual(key);
  });
  it("rebinds cross-profile settings without publishing the source's encrypted secrets", async () => {
    const stateDir = await tempDir();
    const profile = { ...fallbackDefaultProfile(stateDir), isDefault: false };
    const stagingDir = join(stateDir, "restore-staging", "cross-profile");
    const payloadDir = join(stagingDir, "payload");
    const sourceHomes = join(stateDir, "other-profile", "provider-homes");
    await mkdir(join(payloadDir, "secrets"), { recursive: true });
    await mkdir(join(stateDir, "secrets"));
    await createDatabase(join(payloadDir, "database.sqlite"), "source history");
    await writeFile(join(payloadDir, "secrets", "token"), "source token");
    await writeFile(join(stateDir, "secrets", "token"), "destination token");
    await writeFile(
      join(payloadDir, "settings.json"),
      JSON.stringify({
        providerInstances: {
          codex: {
            config: { homePath: join(sourceHomes, "codex") },
            environment: [{ name: "OPENAI_API_KEY", value: "source key", sensitive: true }],
          },
        },
      }),
    );
    await writeFile(
      join(stateDir, "restore-pending.json"),
      JSON.stringify({
        version: 1,
        restoreId: "cross-profile",
        stagedAt: new Date().toISOString(),
        sourceCreatedAt: new Date().toISOString(),
        stagingDir,
        replaceSecrets: true,
        source: {
          installationId: "source-installation",
          profileId: "a".repeat(32),
          providerHomesDir: sourceHomes,
        },
      }),
    );
    await applyPendingRestore({
      profile,
      stateDir,
      dbPath: join(stateDir, "state.sqlite"),
      settingsPath: join(stateDir, "settings.json"),
      secretsDir: join(stateDir, "secrets"),
      attachmentsDir: join(stateDir, "attachments"),
      keybindingsConfigPath: join(stateDir, "keybindings.json"),
    });
    expect(await readFile(join(stateDir, "secrets", "token"), "utf8")).toBe("destination token");
    const settings = JSON.parse(await readFile(join(stateDir, "settings.json"), "utf8"));
    expect(settings.providerInstances.codex.config.homePath).toBe(
      join(stateDir, "provider-homes", "codex"),
    );
    expect(JSON.stringify(settings)).not.toContain("source key");
  });
  it("atomically replaces staged state, preserves credentials, and retains rollback data", async () => {
    const stateDir = await tempDir();
    const restoreId = "restore-test";
    const stagingDir = join(stateDir, "restore-staging", restoreId);
    const payloadDir = join(stagingDir, "payload");
    await mkdir(join(payloadDir, "attachments"), { recursive: true });
    await mkdir(join(payloadDir, "secrets"));
    await mkdir(join(stateDir, "attachments"), { recursive: true });
    await mkdir(join(stateDir, "secrets"), { recursive: true });
    await createDatabase(join(stateDir, "state.sqlite"), "old-state");
    await createDatabase(join(payloadDir, "database.sqlite"), "restored-state");
    const stagedDatabase = new DatabaseSync(join(payloadDir, "database.sqlite"));
    stagedDatabase.exec(
      "INSERT INTO mobile_devices(device_id,name,platform,app_version,bundle_id,token_hash,created_at,last_seen_at) VALUES ('fixture','fixture','ios','1','fixture','legacy-device','','')",
    );
    stagedDatabase.close();
    await writeFile(join(stateDir, "settings.json"), '{"old":true}');
    await writeFile(join(payloadDir, "settings.json"), '{"restored":true}');
    await writeFile(join(stateDir, "attachments/old.txt"), "old attachment");
    await writeFile(join(payloadDir, "attachments/new.txt"), "new attachment");
    await writeFile(join(stateDir, "secrets/token"), "keep me");
    for (const name of ["mobile-server-id.bin", "mobile-apns-p8.bin"]) {
      await writeFile(join(stateDir, "secrets", name), "current credential");
      await writeFile(join(payloadDir, "secrets", name), "backed-up credential");
    }
    await writeFile(
      join(stateDir, "restore-pending.json"),
      JSON.stringify({
        version: 1,
        restoreId,
        stagedAt: "2026-01-02T00:00:00.000Z",
        sourceCreatedAt: "2026-01-01T00:00:00.000Z",
        stagingDir,
        replaceSecrets: false,
      }),
    );

    const result = await applyPendingRestore({
      stateDir,
      dbPath: join(stateDir, "state.sqlite"),
      settingsPath: join(stateDir, "settings.json"),
      keybindingsConfigPath: join(stateDir, "keybindings.json"),
      attachmentsDir: join(stateDir, "attachments"),
      secretsDir: join(stateDir, "secrets"),
    });

    expect(result.status).toBe("applied");
    expect(readDatabaseValue(join(stateDir, "state.sqlite"))).toBe("restored-state");
    expect(await readFile(join(stateDir, "settings.json"), "utf8")).toContain("restored");
    expect(await readFile(join(stateDir, "attachments/new.txt"), "utf8")).toBe("new attachment");
    expect(await readFile(join(stateDir, "secrets/token"), "utf8")).toBe("keep me");
    for (const name of ["mobile-server-id.bin", "mobile-apns-p8.bin"]) {
      await expect(readFile(join(stateDir, "secrets", name))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readFile(join(result.rollbackDir!, name), "utf8")).toBe("current credential");
    }
    const restoredDatabase = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
    try {
      expect(restoredDatabase.prepare("SELECT token_hash FROM mobile_devices").all()).toEqual([]);
    } finally {
      restoredDatabase.close();
    }
    expect(readDatabaseValue(join(result.rollbackDir!, "database.sqlite"))).toBe("old-state");
    await expect(readFile(join(stateDir, "restore-pending.json"))).rejects.toThrow();
  });

  it("restores the database and all sidecars when a staged move fails", async () => {
    const stateDir = await tempDir();
    const restoreId = "restore-rollback-test";
    const stagingDir = join(stateDir, "restore-staging", restoreId);
    const payloadDir = join(stagingDir, "payload");
    const sharedActivePath = join(stateDir, "shared-active-item");
    await mkdir(join(payloadDir, "attachments"), { recursive: true });
    await mkdir(sharedActivePath, { recursive: true });
    await writeFile(join(sharedActivePath, "original.txt"), "original active directory");
    await createDatabase(join(stateDir, "state.sqlite"), "old-state");
    await createDatabase(join(payloadDir, "database.sqlite"), "restored-state");
    await writeFile(join(payloadDir, "keybindings.json"), '{"restored":true}');
    const originalDatabase = await readFile(join(stateDir, "state.sqlite"));
    const sidecars = {
      "-wal": Buffer.from("original wal bytes"),
      "-shm": Buffer.from("original shm bytes"),
      "-journal": Buffer.from("original journal bytes"),
    } as const;
    for (const [suffix, bytes] of Object.entries(sidecars)) {
      await writeFile(join(stateDir, `state.sqlite${suffix}`), bytes);
    }
    await writeFile(
      join(stateDir, "restore-pending.json"),
      JSON.stringify({
        version: 1,
        restoreId,
        stagedAt: "2026-01-02T00:00:00.000Z",
        sourceCreatedAt: "2026-01-01T00:00:00.000Z",
        stagingDir,
        replaceSecrets: false,
      }),
    );

    await expect(
      applyPendingRestore({
        stateDir,
        dbPath: join(stateDir, "state.sqlite"),
        keybindingsConfigPath: sharedActivePath,
        attachmentsDir: join(sharedActivePath, "attachments"),
      }),
    ).rejects.toThrow("active state was rolled back");

    expect(await readFile(join(stateDir, "state.sqlite"))).toEqual(originalDatabase);
    for (const [suffix, bytes] of Object.entries(sidecars)) {
      expect(await readFile(join(stateDir, `state.sqlite${suffix}`))).toEqual(bytes);
    }
    expect(await readFile(join(sharedActivePath, "original.txt"), "utf8")).toBe(
      "original active directory",
    );
    expect(await readFile(join(stateDir, "restore-pending.json"), "utf8")).toContain(restoreId);
  });
});

it("rebinds managed homes across profiles and keeps external paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "f5-rebind-"));
  tempDirs.push(root);
  const payload = join(root, "payload");
  await mkdir(payload);
  const source = join(root, "state-profiles", "a".repeat(32), "provider-homes");
  const destination = join(root, "state-profiles", "b".repeat(32));
  const external = join(root, "external-codex");
  await writeFile(
    join(payload, "settings.json"),
    JSON.stringify({
      providerInstances: {
        work: { config: { homePath: join(source, "codex"), shadowHomePath: external } },
      },
    }),
  );
  await rebindRestoredProviderHomes(payload, destination, undefined, source);
  const settings = JSON.parse(await readFile(join(payload, "settings.json"), "utf8"));
  expect(settings.providerInstances.work.config.homePath).toBe(
    join(destination, "provider-homes", "codex"),
  );
  expect(settings.providerInstances.work.config.shadowHomePath).toBe(external);
});
