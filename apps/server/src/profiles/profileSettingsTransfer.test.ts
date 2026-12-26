import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";

import { SETTINGS_TRANSFER_SERVER_KEYS } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";

import { readProfileSettingsTransfer } from "./profileSettingsTransfer.ts";

const activeId = "a".repeat(32);
const otherId = "b".repeat(32);
let root: string;

beforeEach(async () => {
  root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-settings-transfer-"));
});
afterEach(async () => {
  await FS.rm(root, { recursive: true, force: true });
});

const list = async () => ({
  profiles: [
    { id: activeId, stateDir: Path.join(root, "active"), isActive: true },
    { id: otherId, stateDir: Path.join(root, "other"), isActive: false },
  ],
});

async function writeOtherSettings(document: unknown) {
  await FS.mkdir(Path.join(root, "other"), { recursive: true });
  await FS.writeFile(Path.join(root, "other", "settings.json"), JSON.stringify(document));
}

it("returns only transferable, valid, non-default settings and never secrets or paths", async () => {
  await writeOtherSettings({
    sendShortcut: "mod-enter",
    keepAwakeWhileAgentsWork: true,
    defaultThreadEnvMode: "local",
    providerInstances: { codex: { driver: "codex", config: { apiKey: "sk-secret" } } },
    observability: { otlpHeaders: [{ name: "Authorization", value: "Bearer token" }] },
    worktreesDirectory: "/Users/someone/worktrees",
    projectSettingsOverrides: { p1: {} },
    defaultRuntimeMode: "not-a-mode",
    somethingUnknown: true,
  });
  const result = await readProfileSettingsTransfer({
    list,
    activeProfileId: activeId,
    profileId: otherId,
  });
  // sendShortcut is an interface setting the server does not store.
  expect(result.server).toEqual({ keepAwakeWhileAgentsWork: true });
  expect(Object.keys(result.server)).not.toContain("providerInstances");
  expect(Object.keys(result.server)).not.toContain("observability");
  expect(Object.keys(result.server)).not.toContain("worktreesDirectory");
  expect(Object.keys(result.server)).not.toContain("projectSettingsOverrides");
  expect(Object.keys(result.server)).not.toContain("defaultRuntimeMode");
  expect(Object.keys(result.server)).not.toContain("somethingUnknown");
  // "local" is the default, so it is left out.
  expect(Object.keys(result.server)).not.toContain("defaultThreadEnvMode");
  expect(JSON.stringify(result)).not.toContain("sk-secret");
  expect(JSON.stringify(result)).not.toContain("Bearer");
});

it("answers an empty transfer when the profile has no settings file", async () => {
  await expect(
    readProfileSettingsTransfer({ list, activeProfileId: activeId, profileId: otherId }),
  ).resolves.toEqual({ server: {} });
});

it("refuses the active profile and unknown profiles", async () => {
  await expect(
    readProfileSettingsTransfer({ list, activeProfileId: activeId, profileId: activeId }),
  ).rejects.toThrow("this is the profile you are using");
  await expect(
    readProfileSettingsTransfer({ list, activeProfileId: activeId, profileId: "c".repeat(32) }),
  ).rejects.toThrow("no longer exists");
});

it("never sends legacy provider credentials, discovery roots or other unlisted server keys", async () => {
  await writeOtherSettings({
    providers: { opencode: { serverPassword: "hunter2", binaryPath: "/opt/opencode" } },
    storageDiscovery: { repositoryRoots: ["/Users/someone/src"] },
    previousWorktreesDirectories: ["/Users/someone/old-worktrees"],
    gitAuthorEmail: "someone@example.com",
    toString: "not a schema",
    constructor: { prototype: {} },
    keepAwakeWhileAgentsWork: true,
  });
  const result = await readProfileSettingsTransfer({
    list,
    activeProfileId: activeId,
    profileId: otherId,
  });
  expect(result.server).toEqual({ keepAwakeWhileAgentsWork: true });
  expect(
    Object.keys(result.server).every((key) => SETTINGS_TRANSFER_SERVER_KEYS.includes(key)),
  ).toBe(true);
  const serialized = JSON.stringify(result);
  for (const leaked of ["hunter2", "/opt/opencode", "/Users/someone", "someone@example.com"]) {
    expect(serialized).not.toContain(leaked);
  }
});

it("reads settings files with comments and trailing commas, as the settings service does", async () => {
  await FS.mkdir(Path.join(root, "other"), { recursive: true });
  await FS.writeFile(
    Path.join(root, "other", "settings.json"),
    '{\n  // kept awake for long runs\n  "keepAwakeWhileAgentsWork": true,\n}\n',
  );
  await expect(
    readProfileSettingsTransfer({ list, activeProfileId: activeId, profileId: otherId }),
  ).resolves.toEqual({ server: { keepAwakeWhileAgentsWork: true } });
});
