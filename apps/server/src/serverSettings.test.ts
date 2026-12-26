import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "node:path";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { customWorktreesDirectory } from "./worktreesDirectoryPaths.ts";
import * as WorktreeLocation from "./worktreeLocationValidation.ts";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vitest";
import {
  AntigravitySettings,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  type ProviderInstanceEnvironment,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { assert, it } from "@effect/vitest";
import {
  Cause,
  Exit,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Schema,
  Stream,
  PlatformError,
} from "effect";
import { ServerConfig } from "./config.ts";
import { SecretStoreError, ServerSecretStore } from "./auth/Services/ServerSecretStore.ts";
import { acquireAccountAdmission, beginAccountChange } from "./profiles/ProviderAccountGuard.ts";
import { isAntigravityAuthCurrent } from "./provider/antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_CLI_LIMITS_MIGRATION,
  migrateAntigravityCliLimits,
  ServerSettingsLiveWithSecretStore,
  ServerSettingsLive,
  ServerSettingsService,
} from "./serverSettings.ts";

const makeServerSettingsLayer = () =>
  ServerSettingsLive.pipe(
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

it.layer(NodeServices.layer)("server settings", (it) => {
  const agyInstance = (authMethod: "oauth-personal" | "gemini-api-key", enabled = true) => ({
    driver: ProviderDriverKind.make("antigravity"),
    config: { enabled, authMethod },
  });
  const agyId = ProviderInstanceId.make("agy_fence");
  const authMethodOf = (settings: ServerSettings) =>
    (settings.providerInstances[agyId]?.config as { authMethod?: string } | undefined)?.authMethod;

  it.effect("refuses a sign-in method change while the instance runs work, then saves", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      yield* service.updateSettings({
        providerInstances: { [agyId]: agyInstance("oauth-personal") },
      });
      const release = acquireAccountAdmission(config.stateDir, agyId);
      const refused = yield* Effect.exit(
        service.updateSettings({
          providerInstances: { [agyId]: agyInstance("gemini-api-key") },
          enableAssistantStreaming: false,
        }),
      );
      release();
      assert.isTrue(Exit.isFailure(refused));
      if (Exit.isFailure(refused))
        assert.include(String(Cause.squash(refused.cause)), "save again");
      // Nothing from the refused save landed, unrelated fields included.
      const unchanged = yield* service.getSettings;
      assert.equal(authMethodOf(unchanged), "oauth-personal");
      assert.notEqual(unchanged.enableAssistantStreaming, false);
      // A save that keeps the method needs no guard, and the change succeeds once work ends.
      yield* service.updateSettings({
        providerInstances: { [agyId]: agyInstance("oauth-personal", false) },
      });
      yield* service.updateSettings({
        providerInstances: { [agyId]: agyInstance("gemini-api-key") },
      });
      assert.equal(authMethodOf(yield* service.getSettings), "gemini-api-key");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("lets an account job that holds the guard save its own change", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      yield* service.updateSettings({
        providerInstances: { [agyId]: agyInstance("oauth-personal") },
      });
      const release = beginAccountChange(config.stateDir, agyId);
      const saved = yield* service.updateSettingsWith!(
        (current) => ({
          providerInstances: {
            ...current.providerInstances,
            [agyId]: agyInstance("gemini-api-key"),
          },
        }),
        { heldAccountChanges: [agyId] },
      ).pipe(Effect.ensuring(Effect.sync(release)));
      assert.equal(saved ? authMethodOf(saved) : undefined, "gemini-api-key");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("moves the sign-in fence when an instance is removed and recreated", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const oauth = { authMethod: "oauth-personal", apiKey: "" } as const;
      const key = { authMethod: "gemini-api-key", apiKey: "" } as const;
      yield* service.updateSettings({
        providerInstances: { [agyId]: agyInstance("oauth-personal") },
      });
      yield* service.updateSettings({
        providerInstances: { [agyId]: agyInstance("gemini-api-key") },
      });
      assert.isFalse(isAntigravityAuthCurrent(config.stateDir, agyId, oauth));
      // Removed: adapters still built for it refuse work.
      yield* service.updateSettings({ providerInstances: {} });
      assert.isFalse(isAntigravityAuthCurrent(config.stateDir, agyId, key));
      // Recreated with other settings: the new adapter is current without a restart.
      yield* service.updateSettings({
        providerInstances: { [agyId]: agyInstance("oauth-personal") },
      });
      assert.isTrue(isAntigravityAuthCurrent(config.stateDir, agyId, oauth));
      assert.isFalse(isAntigravityAuthCurrent(config.stateDir, agyId, key));
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves legacy sparse off/foreground settings through saves and reloads", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(config.settingsPath!, "{}");
      const legacy = yield* service.getSettings;
      assert.equal(legacy.enableAgentComputerUse, false);
      assert.equal(legacy.computerUseExecutionMode, "foreground");
      yield* service.updateSettings({ enableAssistantStreaming: false });
      const saved = JSON.parse(yield* fs.readFileString(config.settingsPath!));
      assert.equal(saved.enableAgentComputerUse, false);
      assert.equal(saved.computerUseExecutionMode, "foreground");
      assert.ok(saved.clientSettingMigrations.computerUseDefaultsV2);
      // An explicit choice of the new defaults is sparse but must survive reload.
      yield* service.updateSettings({
        enableAgentComputerUse: true,
        computerUseExecutionMode: "background",
      });
      const optedIn = JSON.parse(yield* fs.readFileString(config.settingsPath!));
      assert.equal(optedIn.enableAgentComputerUse, undefined);
      assert.equal(optedIn.computerUseExecutionMode, undefined);
      const reloaded = yield* service.updateSettings({ enableAssistantStreaming: true });
      assert.equal(reloaded.enableAgentComputerUse, true);
      assert.equal(reloaded.computerUseExecutionMode, "background");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("turns stored Antigravity limit reads back on once, then keeps a later off", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const readsOf = (settings: ServerSettings) =>
        (settings.providerInstances[ProviderInstanceId.make("antigravity")]?.config as
          | Record<string, unknown>
          | undefined) ?? {};
      yield* fs.writeFileString(
        config.settingsPath!,
        JSON.stringify({
          providerInstances: {
            antigravity: {
              driver: "antigravity",
              config: { enabled: true, readLimitsWithCli: false, nativeCompaction: true },
            },
          },
        }),
      );
      const migrated = readsOf(yield* service.getSettings);
      assert.notProperty(migrated, "readLimitsWithCli");
      assert.equal(migrated.nativeCompaction, true);
      assert.isTrue(Schema.decodeUnknownSync(AntigravitySettings)(migrated).readLimitsWithCli);
      yield* service.updateSettings({ enableAssistantStreaming: false });
      const saved = JSON.parse(yield* fs.readFileString(config.settingsPath!));
      assert.ok(saved.clientSettingMigrations[ANTIGRAVITY_CLI_LIMITS_MIGRATION]);
      assert.notProperty(saved.providerInstances.antigravity.config, "readLimitsWithCli");
      // A choice made after the migration survives a reload.
      yield* service.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            config: { enabled: true, readLimitsWithCli: false },
          },
        },
      });
      const reloaded = yield* service.updateSettings({ enableAssistantStreaming: true });
      assert.equal(readsOf(reloaded).readLimitsWithCli, false);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it("drops only the default Antigravity instance's limit-read off from unmarked documents", () => {
    const document = {
      providers: { antigravity: { readLimitsWithCli: false, nativeCompaction: true } },
      providerInstances: {
        antigravity: {
          driver: "antigravity",
          config: { readLimitsWithCli: false, enabled: false },
        },
        agyNamed: { driver: "antigravity", config: { readLimitsWithCli: false } },
        other: { driver: "cursor", config: { readLimitsWithCli: false } },
      },
    };
    const migrated = migrateAntigravityCliLimits(document) as typeof document;
    assert.deepEqual(migrated.providerInstances.antigravity.config, { enabled: false } as never);
    // A named instance and the legacy block only hold a false someone chose.
    assert.deepEqual(migrated.providerInstances.agyNamed, document.providerInstances.agyNamed);
    assert.deepEqual(migrated.providers, document.providers);
    assert.deepEqual(migrated.providerInstances.other, document.providerInstances.other);
    const marked = {
      ...document,
      clientSettingMigrations: { [ANTIGRAVITY_CLI_LIMITS_MIGRATION]: "2026-12-01T00:00:00.000Z" },
    };
    assert.strictEqual(migrateAntigravityCliLimits(marked), marked);
    const malformed = { ...document, clientSettingMigrations: [] };
    assert.strictEqual(migrateAntigravityCliLimits(malformed), malformed);
  });
  it.effect("persists the new defaults marker for new profiles before an unrelated save", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      assert.equal((yield* service.getSettings).enableAgentComputerUse, true);
      assert.equal((yield* service.getSettings).computerUseExecutionMode, "background");
      yield* service.updateSettings({ enableAssistantStreaming: false });
      const saved = JSON.parse(yield* fs.readFileString(config.settingsPath!));
      assert.ok(saved.clientSettingMigrations.computerUseDefaultsV2);
      const reloaded = yield* service.updateSettings({ enableAssistantStreaming: true });
      assert.equal(reloaded.enableAgentComputerUse, true);
      assert.equal(reloaded.computerUseExecutionMode, "background");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("writes the Cursor harness pin explicitly alongside its migration marker", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(config.settingsPath!, "{}");
      yield* service.updateSettings({ enableAssistantStreaming: false });
      const saved = JSON.parse(yield* fs.readFileString(config.settingsPath!));
      // The pin equals today's default but must stay on disk: once the marker
      // is written the load-time pin never runs again, so a later default
      // change would otherwise move this provider to another harness.
      assert.equal(saved.providers.cursor.harness, "acp");
      assert.ok(saved.clientSettingMigrations.cursorHarnessPinnedV1);
      yield* service.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("cursor_work")]: {
            driver: ProviderDriverKind.make("cursor"),
            config: { binaryPath: "agent" },
          },
        },
      } as unknown as ServerSettingsPatch);
      const withInstance = JSON.parse(yield* fs.readFileString(config.settingsPath!));
      assert.equal(withInstance.providers.cursor.harness, "acp");
      assert.equal(withInstance.providerInstances.cursor_work.config.harness, "acp");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("validates repository search folders before saving storage discovery", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      const denied = yield* settings
        .updateSettings({
          storageDiscovery: {
            machineCleanupEnabled: false,
            repositoryRoots: ["relative"],
            searchProjectFolders: true,
          },
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(denied));
      const saved = yield* settings.updateSettings({
        storageDiscovery: {
          machineCleanupEnabled: false,
          repositoryRoots: ["~/code", "~/code"],
          searchProjectFolders: true,
        },
      });
      assert.deepEqual(saved.storageDiscovery.repositoryRoots, [NodePath.join(homedir(), "code")]);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("times out location validation without saving or holding the settings write lock", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* service.updateSettings({ enableAssistantStreaming: true });
      const before = yield* fs.readFileString(config.settingsPath!);
      const validation = vi
        .spyOn(WorktreeLocation, "validateWorktreeLocation")
        .mockImplementation(() => new Promise<void>(() => {}));
      yield* Effect.addFinalizer(() => Effect.sync(() => validation.mockRestore()));
      const result = yield* Effect.exit(
        service.updateSettings({ worktreesDirectory: config.baseDir + "-stalled" }),
      );
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result))
        assert.include(
          Cause.pretty(result.cause),
          "Timed out while checking the worktree location.",
        );
      assert.equal(yield* fs.readFileString(config.settingsPath!), before);
      assert.equal((yield* service.getSettings).worktreesDirectory, "");
      yield* service.updateSettings({ enableAssistantStreaming: false });
      assert.equal((yield* service.getSettings).enableAssistantStreaming, false);
    }).pipe(TestClock.withLive, Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("remembers a used old root when checkout history recording failed", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const location = config.baseDir + "-unrecorded";
      const root = customWorktreesDirectory(location, config.worktreesDir);
      yield* service.updateSettings({ worktreesDirectory: location });
      yield* fs.makeDirectory(root, { recursive: true });
      yield* fs.writeFileString(NodePath.join(root, "checkout"), "existing checkout");
      yield* Effect.addFinalizer(() =>
        fs.remove(location, { recursive: true }).pipe(Effect.ignore),
      );
      // No recordWorktreeLocation call: exercise a checkout whose post-add save failed.
      assert.deepEqual((yield* service.getSettings).previousWorktreesDirectories, []);
      yield* service.updateSettings({ worktreesDirectory: config.baseDir + "-never-used" });
      assert.deepEqual((yield* service.getSettings).previousWorktreesDirectories, [location]);
      yield* service.updateSettings({ worktreesDirectory: "" });
      assert.deepEqual((yield* service.getSettings).previousWorktreesDirectories, [location]);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("retains history when a drive scan hangs and releases the settings write lock", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const directory = config.baseDir + "-unavailable";
      yield* fs.writeFileString(
        config.settingsPath!,
        JSON.stringify({ previousWorktreesDirectories: [directory] }),
      );
      const probe = vi
        .spyOn(WorktreeLocation, "unusedWorktreeLocation")
        .mockImplementation(() => new Promise<boolean>(() => {}));
      yield* Effect.addFinalizer(() => Effect.sync(() => probe.mockRestore()));
      const saved = yield* service.updateSettings({ enableAssistantStreaming: false });
      assert.deepEqual(saved.previousWorktreesDirectories, [directory]);
      assert.equal((yield* service.getSettings).enableAssistantStreaming, false);
      assert.equal(probe.mock.calls.length, 1);
    }).pipe(TestClock.withLive, Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("keeps an empty location needed to recover a recorded thread checkout", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const location = config.baseDir + "-recovery";
      const root = customWorktreesDirectory(location, config.worktreesDir);
      yield* fs.makeDirectory(root, { recursive: true });
      yield* Effect.addFinalizer(() =>
        fs.remove(location, { recursive: true }).pipe(Effect.ignore),
      );
      const database = new DatabaseSync(config.dbPath);
      database.exec("CREATE TABLE projection_threads(worktree_path TEXT)");
      database
        .prepare("INSERT INTO projection_threads VALUES (?)")
        .run(NodePath.join(root, "repo", "missing-checkout"));
      database.close();
      yield* service.recordWorktreeLocation!(location);
      yield* service.updateSettings({ enableAssistantStreaming: false });
      assert.deepEqual((yield* service.getSettings).previousWorktreesDirectories, [location]);
      const purged = new DatabaseSync(config.dbPath);
      purged.exec("DELETE FROM projection_threads");
      purged.close();
      yield* service.updateSettings({ enableAssistantStreaming: true });
      assert.deepEqual((yield* service.getSettings).previousWorktreesDirectories, []);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect(
    "rejects unsafe worktree locations before persisting and records only used locations",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        for (const location of [
          "relative/worktrees",
          NodePath.parse(config.baseDir).root,
          homedir(),
          config.baseDir,
          config.stateDir,
          NodePath.join(config.stateDir, "nested"),
        ]) {
          const result = yield* Effect.result(
            service.updateSettings({ worktreesDirectory: location }),
          );
          assert.equal(result._tag, "Failure");
          assert.equal((yield* service.getSettings).worktreesDirectory, "");
        }
        const location = config.baseDir + "-custom";
        yield* service.updateSettings({ worktreesDirectory: location });
        assert.deepEqual((yield* service.getSettings).previousWorktreesDirectories, []);
        yield* service.recordWorktreeLocation!(location);
        yield* service.updateSettings({ worktreesDirectory: "" });
        assert.deepEqual((yield* service.getSettings).previousWorktreesDirectories, [location]);
        const persisted = Schema.decodeUnknownSync(ServerSettings)(
          JSON.parse(yield* fs.readFileString(config.settingsPath!)),
        );
        assert.deepEqual(persisted.previousWorktreesDirectories, [location]);
        const managedRoot = customWorktreesDirectory(location, config.worktreesDir);
        yield* fs.makeDirectory(managedRoot, { recursive: true });
        yield* Effect.addFinalizer(() =>
          fs.remove(location, { recursive: true }).pipe(Effect.ignore),
        );
        yield* service.updateSettings({ enableAssistantStreaming: false });
        assert.deepEqual((yield* service.getSettings).previousWorktreesDirectories, []);
        const projectRoot = config.baseDir + "-project";
        const database = new DatabaseSync(config.dbPath);
        database.exec("CREATE TABLE projection_projects(workspace_root TEXT,deleted_at TEXT)");
        database.prepare("INSERT INTO projection_projects VALUES (?,NULL)").run(projectRoot);
        database.close();
        for (const value of [projectRoot, NodePath.join(projectRoot, "nested")]) {
          const result = yield* Effect.result(
            service.updateSettings({ worktreesDirectory: value }),
          );
          assert.equal(result._tag, "Failure");
        }
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("applies a save to external edits before the watcher reloads them", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* service.getSettings;
      yield* fs.writeFileString(
        config.settingsPath!,
        JSON.stringify({ worktreesDirectory: "/external", futureSetting: "preserved" }),
      );
      yield* service.updateSettings({ enableAssistantStreaming: false });
      const saved = JSON.parse(yield* fs.readFileString(config.settingsPath!));
      assert.equal(saved.worktreesDirectory, "/external");
      assert.equal(saved.futureSetting, "preserved");
      assert.equal(saved.enableAssistantStreaming, false);
      const broken = '{ "worktreesDirectory": ';
      yield* fs.writeFileString(config.settingsPath!, broken);
      const result = yield* Effect.exit(
        service.updateSettings({ worktreesDirectory: "/overwrite" }),
      );
      assert.isTrue(Exit.isFailure(result));
      assert.equal(yield* fs.readFileString(config.settingsPath!), broken);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("keeps an override key a newer server saved when a project setting is edited", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const projectId = ProjectId.make("project-a");
      yield* fs.writeFileString(
        config.settingsPath!,
        JSON.stringify({
          projectSettingsOverrides: {
            [projectId]: { autoPullDefaultBranch: true, addedByNewerServer: 3 },
          },
        }),
      );
      const loaded = yield* service.getSettings;

      yield* service.updateSettings({
        projectSettingsOverrides: {
          [projectId]: {
            ...loaded.projectSettingsOverrides[projectId],
            autoPullDefaultBranch: false,
          },
        },
      });

      const saved = JSON.parse(yield* fs.readFileString(config.settingsPath!));
      assert.deepEqual(saved.projectSettingsOverrides, {
        [projectId]: { autoPullDefaultBranch: false, addedByNewerServer: 3 },
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect(
    "defaults legacy password masking to conservative and persists an explicit fast choice",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(config.settingsPath!, "{}");
        assert.equal((yield* service.getSettings).computerUsePasswordMasking, "conservative");
        yield* service.updateSettings({ computerUsePasswordMasking: "fast" });
        const saved = Schema.decodeUnknownSync(ServerSettings)(
          JSON.parse(yield* fs.readFileString(config.settingsPath!)),
        );
        assert.equal(saved.computerUsePasswordMasking, "fast");
        assert.equal((yield* service.getSettings).computerUsePasswordMasking, "fast");
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect(
    "keeps the old browser streaming default until a client or global edit records a choice",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          config.settingsPath!,
          JSON.stringify({ enableAssistantStreaming: false }),
        );
        assert.equal((yield* service.getSettings).enableAssistantStreaming, true);
        yield* service.updateSettings({ enableAssistantStreaming: false });
        assert.equal((yield* service.getSettings).enableAssistantStreaming, false);
        assert.equal(
          (yield* service.migrateClientSetting({ key: "enableAssistantStreaming", value: true }))
            .applied,
          false,
        );
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect(
    "preserves global settings with a malformed project override and leaves the file untouched",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const raw = JSON.stringify({
          defaultRuntimeMode: "approval-required",
          gitAuthorName: "Keep me",
          projectSettingsOverrides: {
            broken: { worktreeSubmodules: "future-mode" },
            good: { worktreeSubmodules: "shallow" },
          },
        });
        yield* fs.writeFileString(config.settingsPath!, raw);
        const settings = yield* service.getSettings;
        assert.equal(settings.gitAuthorName, "Keep me");
        assert.equal(settings.defaultRuntimeMode, "approval-required");
        assert.equal(
          settings.projectSettingsOverrides["good" as never]?.worktreeSubmodules,
          "shallow",
        );
        assert.equal(
          settings.projectSettingsOverrides["broken" as never]?.defaultRuntimeMode,
          "approval-required",
        );
        const result = yield* Effect.exit(
          service.updateSettings({ gitAuthorName: "Must not overwrite" }),
        );
        assert.isTrue(Exit.isFailure(result));
        assert.equal(yield* fs.readFileString(config.settingsPath!), raw);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("keeps malformed credential values out of disk-decode logs and write errors", () => {
    const messages: unknown[] = [];
    const secret = "settings-decode-private-fixture";
    return Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const raw = JSON.stringify({ providers: { opencode: { serverPassword: [secret] } } });
      yield* fs.writeFileString(config.settingsPath!, raw);
      yield* service.getSettings;
      const result = yield* Effect.exit(service.updateSettings({ gitAuthorName: "Keep file" }));
      assert.isTrue(Exit.isFailure(result));
      assert.equal(yield* fs.readFileString(config.settingsPath!), raw);
      assert.ok(messages.length > 0, "decode failure must remain observable");
      assert.notInclude(JSON.stringify(messages), secret);
      if (Exit.isFailure(result)) assert.notInclude(Cause.pretty(result.cause), secret);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeServerSettingsLayer(),
          Logger.layer([Logger.make(({ message }) => messages.push(message))], {
            mergeWithExisting: false,
          }),
        ),
      ),
    );
  });

  for (const storage of ["disk", "memory"] as const) {
    it.effect(`keeps malformed credential patches out of ${storage} normalization errors`, () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const secret = "settings-patch-private-fixture";
        const result = yield* Effect.exit(
          service.updateSettings({
            providers: { opencode: { serverPassword: [secret] } },
          } as unknown as ServerSettingsPatch),
        );
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) assert.notInclude(Cause.pretty(result.cause), secret);
        assert.equal((yield* service.getSettings).providers.opencode.serverPassword, "");
      }).pipe(
        Effect.provide(
          storage === "disk" ? makeServerSettingsLayer() : ServerSettingsService.layerTest(),
        ),
      ),
    );
  }

  it.effect(
    "migrates a browser default once under concurrent clients and persists the winner",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const results = yield* Effect.all(
          [
            service.migrateClientSetting({ key: "defaultThreadEnvMode", value: "worktree" }),
            service.migrateClientSetting({ key: "defaultThreadEnvMode", value: "local" }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(results.filter((r) => r.applied).length, 1);
        const winner = results.find((r) => r.applied)!;
        const next = yield* service.getSettings;
        assert.equal(next.defaultThreadEnvMode, winner.currentValue);
        assert.ok(next.clientSettingMigrations.defaultThreadEnvMode);
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const persisted = Schema.decodeUnknownSync(ServerSettings)(
          JSON.parse(yield* fs.readFileString(config.settingsPath!)),
        );
        assert.equal(persisted.defaultThreadEnvMode, winner.currentValue);
        assert.deepEqual(
          yield* service.migrateClientSetting({
            key: "defaultThreadEnvMode",
            value: winner.currentValue === "local" ? "worktree" : "local",
          }),
          { applied: false, currentValue: winner.currentValue },
        );
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "persists summary selection atomically without falling back from disabled instances",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig;
        const selection = {
          instanceId: ProviderInstanceId.make("missing-summary-account"),
          model: "gpt-5.6-luna",
        };
        yield* service.updateSettings({ sessionNotesModelSelection: selection });
        const next = yield* service.getSettings;
        assert.deepEqual(next.sessionNotesModelSelection, selection);
        // Decode the persisted file again: default low effort must not reappear.
        assert.ok(config.settingsPath);
        const persisted = yield* fs.readFileString(config.settingsPath);
        assert.deepEqual(
          Schema.decodeUnknownSync(ServerSettings)(JSON.parse(persisted))
            .sessionNotesModelSelection,
          selection,
        );
        assert.deepEqual(
          next.textGenerationModelSelection,
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
        );
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("saves writing settings when the other fields are defaults", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig;
      yield* service.updateSettings({
        sourceControlWriting: { commitMessageStyle: "conventional" },
      });
      yield* service.updateSettings({ addProjectBaseDirectory: "~/Development" });
      const persisted = yield* fs.readFileString(config.settingsPath!);
      const decoded = Schema.decodeUnknownSync(ServerSettings)(JSON.parse(persisted));
      assert.equal(decoded.sourceControlWriting.commitMessageStyle, "conventional");
      assert.equal(decoded.sourceControlWriting.customInstructions, "");
      assert.equal(decoded.sourceControlWriting.generatePrContent, true);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("decodes nested settings patches", () =>
    Effect.sync(() => {
      const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

      assert.deepEqual(decodePatch({ providers: { codex: { binaryPath: "/tmp/codex" } } }), {
        providers: { codex: { binaryPath: "/tmp/codex" } },
      });

      assert.deepEqual(
        decodePatch({
          textGenerationModelSelection: {
            options: [{ id: "fastMode", value: false }],
          },
        }),
        {
          textGenerationModelSelection: {
            options: [{ id: "fastMode", value: false }],
          },
        },
      );
    }),
  );

  it.effect(
    "decodes legacy object-shaped textGenerationModelSelection.options from settings.json",
    () =>
      Effect.sync(() => {
        const decode = Schema.decodeUnknownSync(ServerSettings);

        const decoded = decode({
          textGenerationModelSelection: {
            provider: ProviderDriverKind.make("codex"),
            model: "gpt-5.4-mini",
            options: { reasoningEffort: "low" },
          },
        });

        assert.deepEqual(decoded.textGenerationModelSelection, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
          options: [{ id: "reasoningEffort", value: "low" }],
        });
      }),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "/usr/local/bin/codex",
            homePath: "/Users/julius/.codex",
          },
          claudeAgent: {
            binaryPath: "/usr/local/bin/claude",
            customModels: ["claude-custom"],
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
        },
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      });

      assert.deepEqual(next.providers.codex, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/codex",
        homePath: "/Users/julius/.codex",
        shadowHomePath: "",
        launchArgs: "",
        customModels: [],
      });
      assert.deepEqual(next.providers.claudeAgent, {
        enabled: true,
        binaryPath: "/usr/local/bin/claude",
        homePath: "",
        customModels: ["claude-custom"],
        launchArgs: "",
        autoCompactWindow: 0,
        resumeCompactionPrompt: false,
      });
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(
          ProviderInstanceId.make("codex"),
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: false },
          ],
        ),
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves model when switching providers via textGenerationModelSelection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      // Start with Claude text generation selection
      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
          options: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-sonnet-4-6",
            [{ id: "effort", value: "high" }],
          ).options!,
        },
      });

      // Switch to Codex — the stale Claude "effort" in options must not
      // cause the update to lose the selected model.
      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "reasoningEffort", value: "high" },
          ]).options!,
        },
      });

      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
          { id: "reasoningEffort", value: "high" },
        ]),
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves custom provider instance text generation selections", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("claude_openrouter")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claude_openrouter"),
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: ProviderInstanceId.make("claude_openrouter"),
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "uses explicit provider instance enabled state over legacy provider enabled state",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;
        const instanceId = ProviderInstanceId.make("claude_openrouter");

        const next = yield* serverSettings.updateSettings({
          providers: {
            claudeAgent: {
              enabled: false,
            },
          },
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { customModels: ["openai/gpt-5.5"] },
            },
          },
          textGenerationModelSelection: {
            instanceId,
            model: "openai/gpt-5.5",
          },
        });

        assert.deepEqual(next.textGenerationModelSelection, {
          instanceId,
          model: "openai/gpt-5.5",
        });
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves enabled text generation selections for non-built-in drivers", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const instanceId = ProviderInstanceId.make("openrouter_text");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("openrouter"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId,
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId,
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("drops stale text generation options when resetting model selection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId,
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId,
        model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("replaces provider instance maps when clearing optional fields", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const codexId = ProviderInstanceId.make("codex");

      yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            accentColor: "#7c3aed",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      assert.deepEqual(next.providerInstances[codexId], {
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex Work",
        enabled: true,
        config: { homePath: "~/.codex" },
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("trims provider path settings when updates are applied", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "  /opt/homebrew/bin/codex  ",
            homePath: "   ",
          },
          claudeAgent: {
            binaryPath: "  /opt/homebrew/bin/claude  ",
          },
          opencode: {
            binaryPath: "  /opt/homebrew/bin/opencode  ",
            serverUrl: "  http://127.0.0.1:4096  ",
            serverPassword: "  secret-password  ",
          },
        },
      });

      assert.deepEqual(next.providers.codex, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/codex",
        homePath: "",
        shadowHomePath: "",
        launchArgs: "",
        customModels: [],
      });
      assert.deepEqual(next.providers.claudeAgent, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/claude",
        homePath: "",
        customModels: [],
        launchArgs: "",
        autoCompactWindow: 0,
        resumeCompactionPrompt: false,
      });
      assert.deepEqual(next.providers.opencode, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/opencode",
        serverUrl: "http://127.0.0.1:4096",
        serverPassword: "secret-password",
        customModels: [],
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves meaningful whitespace in configured Codex homes", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const homes = { homePath: "/accounts/work ", shadowHomePath: " /accounts/private " };
      const next = yield* serverSettings.updateSettings({ providers: { codex: homes } });
      assert.equal(next.providers.codex.homePath, homes.homePath);
      assert.equal(next.providers.codex.shadowHomePath, homes.shadowHomePath);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("trims observability settings when updates are applied", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "  ~/Development  ",
        observability: {
          otlpTracesUrl: "  http://localhost:4318/v1/traces  ",
          otlpMetricsUrl: "  http://localhost:4318/v1/metrics  ",
        },
      });

      assert.equal(next.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(next.observability, {
        otlpTracesUrl: "http://localhost:4318/v1/traces",
        otlpMetricsUrl: "http://localhost:4318/v1/metrics",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("defaults blank binary paths to provider executables", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "   ",
          },
          claudeAgent: {
            binaryPath: "",
          },
        },
      });

      assert.equal(next.providers.codex.binaryPath, "codex");
      assert.equal(next.providers.claudeAgent.binaryPath, "claude");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("defaults history retention and persists an unlimited setting", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      assert.equal(yield* settings.getUsageHistoryRetention!, 182);
      yield* settings.updateSettings({ usageHistoryRetentionDays: "unlimited" });
      assert.equal(yield* settings.getUsageHistoryRetention!, "unlimited");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("does not prune history while the settings file is malformed", () =>
    Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      assert.ok(settingsPath);
      yield* fs.writeFileString(settingsPath, '{"usageHistoryRetentionDays":0}');
      const settings = yield* ServerSettingsService;
      assert.isNull(yield* settings.getUsageHistoryRetention!);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("writes only non-default server settings to disk", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const next = yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
          opencode: {
            serverUrl: "http://127.0.0.1:4096",
            serverPassword: "secret-password",
          },
        },
      });

      assert.equal(next.providers.codex.binaryPath, "/opt/homebrew/bin/codex");

      assert.ok(serverConfig.settingsPath);
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      const saved = JSON.parse(raw);
      assert.isString(saved.clientSettingMigrations.computerUseDefaultsV2);
      assert.deepEqual(saved, {
        clientSettingMigrations: saved.clientSettingMigrations,
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
          // The Cursor harness pin is kept even though it equals the default.
          cursor: { harness: "acp" },
          opencode: {
            serverUrl: "http://127.0.0.1:4096",
            serverPasswordRedacted: true,
          },
        },
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("stores sensitive provider instance environment values outside settings.json", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("codex_personal");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "OPENROUTER_API_KEY", value: "sk-or-secret", sensitive: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.deepEqual(next.providerInstances[instanceId]?.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "sk-or-secret",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      assert.ok(serverConfig.settingsPath);
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "sk-or-secret");
      assert.deepEqual(JSON.parse(raw).providerInstances.codex_personal.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      const roundTripped = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Personal",
            environment: [
              { name: "OPENROUTER_API_KEY", value: "", sensitive: true, valueRedacted: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.equal(
        roundTripped.providerInstances[instanceId]?.environment?.[0]?.value,
        "sk-or-secret",
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("skips explicitly disabled built-in instances when choosing a fallback", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const next = yield* service.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: {},
          },
        },
      });
      assert.equal(next.textGenerationModelSelection.instanceId, "claudeAgent");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect.each(
    [false, true].flatMap((inline) =>
      [false, true].flatMap((redactedLast) =>
        [
          { label: "empty sensitive", value: "", sensitive: true },
          { label: "plain", value: "plain", sensitive: false },
          { label: "replacement", value: "replacement", sensitive: true },
        ].map(({ label, ...duplicate }) => ({
          label: [
            inline ? "inline" : "stored",
            redactedLast ? "redacted last" : "redacted first",
            label,
          ].join(", "),
          inline,
          redactedLast,
          duplicate,
        })),
      ),
    ),
  )(
    "preserves a secret claimed by a redacted duplicate ($label)",
    ({ inline, redactedLast, duplicate }) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig;
        const instanceId = ProviderInstanceId.make("codex");
        const save = (environment: ProviderInstanceEnvironment) =>
          service.updateSettings({
            providerInstances: {
              [instanceId]: { driver: ProviderDriverKind.make("codex"), config: {}, environment },
            },
          });
        if (inline) {
          yield* fs.writeFileString(
            config.settingsPath!,
            JSON.stringify({
              providerInstances: {
                [instanceId]: {
                  driver: "codex",
                  config: {},
                  environment: [
                    { name: "API_KEY", value: "stored", sensitive: true },
                    { name: "API_KEY", value: "", sensitive: true },
                    { name: "API_KEY", value: "plain", sensitive: false },
                  ],
                },
              },
            }),
          );
        } else {
          yield* save([{ name: "API_KEY", value: "stored", sensitive: true }]);
        }
        const redacted = {
          name: "API_KEY",
          value: "",
          sensitive: true,
          valueRedacted: true,
        };
        const copy = { name: "API_KEY", ...duplicate };
        yield* save(redactedLast ? [copy, redacted] : [redacted, copy]);
        // Read from disk with a fresh service to detect loss hidden by cached settings.
        const reloaded = yield* Effect.gen(function* () {
          return yield* (yield* ServerSettingsService).getSettings;
        }).pipe(Effect.provide(Layer.fresh(ServerSettingsLive)));
        assert.equal(
          reloaded.providerInstances[instanceId]?.environment?.[redactedLast ? 1 : 0]?.value,
          duplicate.sensitive && duplicate.value ? "replacement" : "stored",
        );
        // Once no row owns the slot, a later redacted row must not recover the old secret.
        yield* save([]);
        const removed = yield* save([redacted]);
        assert.equal(removed.providerInstances[instanceId]?.environment?.[0]?.value, "");
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves the last inline secret when saving a redacted settings form", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig;
      assert.ok(config.settingsPath);
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: "codex",
              config: {},
              environment: [
                { name: "API_KEY", value: "older-inline", sensitive: true },
                { name: "API_KEY", value: "current-inline", sensitive: true },
              ],
            },
          },
        }),
      );
      const service = yield* ServerSettingsService;
      const next = yield* service.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            config: {},
            environment: [{ name: "API_KEY", value: "", sensitive: true, valueRedacted: true }],
          },
        },
      });
      assert.equal(
        next.providerInstances[ProviderInstanceId.make("codex")]?.environment?.[0]?.value,
        "current-inline",
      );
      assert.notInclude(yield* fs.readFileString(config.settingsPath), "current-inline");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "restores replaced and removed secrets and removes new secrets after settings publication fails",
    () => {
      let failWrites = false;
      const filesystem = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return {
            ...fs,
            rename: (...args: Parameters<typeof fs.rename>) =>
              failWrites
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "rename",
                      description: "injected publication failure",
                    }),
                  )
                : fs.rename(...args),
          };
        }),
      );
      return Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        assert.ok(config.settingsPath);
        const before = yield* service.updateSettings({
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {},
              environment: [
                { name: "REPLACED", value: "original", sensitive: true },
                { name: "REMOVED", value: "retained", sensitive: true },
              ],
            },
          },
        });
        failWrites = true;
        const result = yield* Effect.result(
          service.updateSettings({
            providerInstances: {
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: {},
                environment: [
                  { name: "REPLACED", value: "changed", sensitive: true },
                  { name: "NEW", value: "new-secret", sensitive: true },
                ],
              },
            },
          }),
        );
        assert.equal(result._tag, "Failure");
        assert.deepEqual(
          (yield* service.getSettings).providerInstances[ProviderInstanceId.make("codex")],
          before.providerInstances[ProviderInstanceId.make("codex")],
        );
        failWrites = false;
        // A later redacted reference must not recover the rejected new value.
        const recovered = yield* service.updateSettings({
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {},
              environment: [{ name: "NEW", value: "", sensitive: true, valueRedacted: true }],
            },
          },
        });
        assert.equal(
          recovered.providerInstances[ProviderInstanceId.make("codex")]?.environment?.[0]?.value,
          "",
        );
      }).pipe(Effect.provide(makeServerSettingsLayer().pipe(Layer.provideMerge(filesystem))));
    },
  );
  it.effect("rolls back partial secret writes even when the failed operation already mutated", () =>
    Effect.gen(function* () {
      const values = new Map<string, Uint8Array>();
      let fail = false;
      let readSettings: (() => Promise<ServerSettings>) | undefined;
      let concurrentRead: Promise<ServerSettings> | undefined;
      const store = Layer.succeed(ServerSecretStore, {
        get: (name) => Effect.sync(() => values.get(name) ?? null),
        set: (name, value) =>
          Effect.gen(function* () {
            values.set(name, value);
            if (fail && new TextDecoder().decode(value) === "reject-after-write") {
              concurrentRead = readSettings!();
              // Give the reader a scheduler turn while the secret store contains
              // uncommitted values. It must wait for rollback.
              yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
              return yield* new SecretStoreError({ message: "injected write failure" });
            }
          }),
        remove: (name) =>
          Effect.sync(() => {
            values.delete(name);
          }),
        list: () => Effect.succeed([]),
        getOrCreateRandom: () => Effect.die("unused"),
      });
      yield* Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig;
        const initial = yield* service.updateSettings({
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {},
              environment: [
                { name: "FIRST", value: "first-original", sensitive: true },
                { name: "SECOND", value: "second-original", sensitive: true },
              ],
            },
          },
        });
        assert.ok(config.settingsPath);
        const disk = yield* fs.readFileString(config.settingsPath);
        readSettings = () => Effect.runPromise(service.getSettings);
        fail = true;
        const result = yield* Effect.result(
          service.updateSettings({
            providerInstances: {
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: {},
                environment: [
                  { name: "FIRST", value: "changed", sensitive: true },
                  { name: "SECOND", value: "reject-after-write", sensitive: true },
                ],
              },
            },
          }),
        );
        assert.equal(result._tag, "Failure");
        assert.ok(concurrentRead);
        assert.deepEqual(
          (yield* Effect.promise(() => concurrentRead!)).providerInstances,
          initial.providerInstances,
        );
        assert.deepEqual((yield* service.getSettings).providerInstances, initial.providerInstances);
        assert.equal(yield* fs.readFileString(config.settingsPath), disk);
      }).pipe(
        Effect.provide(
          ServerSettingsLiveWithSecretStore.pipe(
            Layer.provide(store),
            Layer.provideMerge(
              Layer.fresh(
                ServerConfig.layerTest(process.cwd(), { prefix: "f5-settings-rollback-" }),
              ),
            ),
          ),
        ),
      );
    }),
  );
});

it.effect(
  "buffers a settings change after acquiring a subscription and before its watcher runs",
  () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const changes = yield* service.subscribeChanges;
      yield* service.updateSettings({ enableAssistantStreaming: false });
      const values = yield* Stream.runCollect(changes.pipe(Stream.take(1)));
      assert.strictEqual(values[0]?.enableAssistantStreaming, false);
    }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
);
