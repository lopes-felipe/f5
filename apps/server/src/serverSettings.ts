import { AGENT_BRIDGE_ACTIVATION_VERSION } from "@t3tools/contracts";
import { validateManagedHome } from "./profiles/providerIsolation";
import { beginAccountChange } from "./profiles/ProviderAccountGuard.ts";
import {
  antigravityAuthConfigFromRaw,
  publishAntigravityAuthIdentity,
  retireAntigravityAuthIdentity,
} from "./provider/antigravityAuthSupport.ts";
import { validateWorktreeLocation, unusedWorktreeLocation } from "./worktreeLocationValidation.ts";
import { assertAccountEnvironmentOverrides } from "./providerProcessEnv";
import { normalizeRepositorySearchRoots } from "./storage/storageDiscovery.ts";
/**
 * ServerSettings - Server-authoritative settings service.
 *
 * Owns persistence, validation, and change notification of settings that affect
 * server-side behavior (binary paths, streaming mode, env mode, custom models,
 * text generation model selection).
 *
 * Follows the same pattern as `keybindings.ts`: JSON file + Cache + PubSub +
 * Semaphore + FileSystem.watch for concurrency and external edit detection.
 *
 * @module ServerSettings
 */
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectSettingsOverrides,
  type EnvironmentThemeDefinition,
  type MigrateClientSettingInput,
  type MigrateClientSettingResult,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  type UsageHistoryRetention,
} from "@t3tools/contracts";
import { themeCssLoadsRemoteFiles } from "@t3tools/shared/themeCss";
import { BUILTIN_THEME_IDS, THEME_TOKEN_NAMES } from "@t3tools/shared/themeTokens";
import {
  Cache,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  Equal,
  PubSub,
  Ref,
  Schema,
  Option,
  Scope,
  ServiceMap,
  Stream,
  Cause,
} from "effect";
import * as Semaphore from "effect/Semaphore";
import { writeFileStringAtomically } from "./atomicWrite.ts";
import { ServerConfig } from "./config.ts";
import { summarizeSettingsIssue } from "./serverSettingsDiagnostics.ts";
import {
  applySettingsPatchWithSecretDestinations,
  prepareSettingsSecrets,
  materializeSettingsSecrets,
} from "./serverSettingsSecrets.ts";
import { watchSettingsFile } from "./watchSettingsFile.ts";
import { type DeepPartial, deepMerge } from "@t3tools/shared/Struct";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import {
  providerInstanceSecretField,
  resolveTextGenerationProvider,
} from "@t3tools/shared/serverSettings";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore.ts";
import { ServerSecretStore } from "./auth/Services/ServerSecretStore.ts";
import { cursorSdkHarnessHostAvailability } from "./provider/cursor/cursorHarnessDescriptor.ts";
import {
  CURSOR_HARNESS_PINNED_MIGRATION,
  keepCursorHarnessPin,
  pinCursorHarnessInDocument,
  pinCursorHarnessInPatch,
} from "./provider/cursor/cursorHarnessSettings.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const COMPUTER_DEFAULTS_MIGRATION = "computerUseDefaultsV2";
/** Old sparse files omitted off/foreground. Restore those values before
 * decoding; only new profiles and marked documents inherit the new defaults. */
function migrateComputerDefaults(document: Record<string, unknown>): Record<string, unknown> {
  const migrations = document.clientSettingMigrations;
  if (
    migrations !== undefined &&
    (!migrations || typeof migrations !== "object" || Array.isArray(migrations))
  )
    return document;
  const markers = (migrations ?? {}) as Record<string, unknown>;
  if (markers[COMPUTER_DEFAULTS_MIGRATION]) return document;
  return {
    enableAgentComputerUse: false,
    computerUseExecutionMode: "foreground",
    ...document,
  };
}
export const ANTIGRAVITY_CLI_LIMITS_MIGRATION = "antigravityCliLimitsDefaultOnV1";
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const withoutLimitReadsOff = (config: Record<string, unknown>) => {
  const { readLimitsWithCli: _off, ...rest } = config;
  return rest;
};
/**
 * Antigravity limit reads became on by default. Editing the default instance copied the old
 * decoded default (`readLimitsWithCli: false`) into its config, so a stored false can't be told
 * apart from a choice: unmarked documents drop it once, and later choices stick.
 */
export function migrateAntigravityCliLimits(
  document: Record<string, unknown>,
): Record<string, unknown> {
  const migrations = document.clientSettingMigrations;
  if (migrations !== undefined && !isPlainRecord(migrations)) return document;
  if (isPlainRecord(migrations) && migrations[ANTIGRAVITY_CLI_LIMITS_MIGRATION]) return document;
  let next = document;
  const providers = isPlainRecord(document.providers) ? document.providers : undefined;
  const legacy =
    providers && isPlainRecord(providers.antigravity) ? providers.antigravity : undefined;
  if (legacy?.readLimitsWithCli === false)
    next = { ...next, providers: { ...providers, antigravity: withoutLimitReadsOff(legacy) } };
  if (isPlainRecord(document.providerInstances)) {
    let changed = false;
    const instances = Object.fromEntries(
      Object.entries(document.providerInstances).map(([id, instance]) => {
        if (
          !isPlainRecord(instance) ||
          instance.driver !== "antigravity" ||
          !isPlainRecord(instance.config) ||
          instance.config.readLimitsWithCli !== false
        )
          return [id, instance];
        changed = true;
        return [id, { ...instance, config: withoutLimitReadsOff(instance.config) }];
      }),
    );
    if (changed) next = { ...next, providerInstances: instances };
  }
  return next;
}
function providerEnvironmentSecretName(input: {
  readonly instanceId: string;
  readonly name: string;
}): string {
  return `provider-env-${Buffer.from(input.instanceId, "utf8").toString("base64url")}-${Buffer.from(input.name, "utf8").toString("base64url")}`;
}

function redactProviderEnvironmentVariable(
  variable: ProviderInstanceEnvironmentVariable,
): ProviderInstanceEnvironmentVariable {
  if (!variable.sensitive) {
    const { valueRedacted: _omit, ...rest } = variable;
    return rest;
  }
  return {
    ...variable,
    value: "",
    ...(variable.value.length > 0 || variable.valueRedacted ? { valueRedacted: true } : {}),
  };
}

function redactProviderInstanceConfig(instance: ProviderInstanceConfig): ProviderInstanceConfig {
  const secret = providerInstanceSecretField(instance.driver);
  if (
    !secret ||
    instance.config === null ||
    typeof instance.config !== "object" ||
    !(secret.field in instance.config)
  ) {
    return instance;
  }
  const config = instance.config as Record<string, unknown>;
  return {
    ...instance,
    config: {
      ...config,
      [secret.field]: "",
      // OpenCode's client contract predates the presence flag; keep its shape unchanged.
      ...(secret.field === "serverPassword"
        ? {}
        : {
            [secret.redactedField]: Boolean(config[secret.field] || config[secret.redactedField]),
          }),
    },
  };
}

/** Antigravity instances whose sign-in method or key differs between two settings versions. */
export function antigravityAccountTransitions(
  current: ServerSettings,
  next: ServerSettings,
): ReadonlyArray<string> {
  const auth = (instance: ProviderInstanceConfig | undefined) => {
    if (instance?.driver !== "antigravity") return undefined;
    const config = (instance.config ?? {}) as Record<string, unknown>;
    return JSON.stringify([config.authMethod ?? "oauth-personal", config.apiKey ?? ""]);
  };
  return Object.keys(current.providerInstances).filter((id) => {
    const before = auth(current.providerInstances[id as keyof ServerSettings["providerInstances"]]);
    const after = auth(next.providerInstances[id as keyof ServerSettings["providerInstances"]]);
    return before !== undefined && after !== undefined && before !== after;
  });
}

/** Antigravity instances a save removes (or turns into another driver) and creates. */
export function antigravityInstanceLifecycle(
  current: ServerSettings,
  next: ServerSettings,
): { readonly removed: ReadonlyArray<string>; readonly created: ReadonlyArray<string> } {
  const isAntigravity = (settings: ServerSettings, id: string) =>
    settings.providerInstances[id as keyof ServerSettings["providerInstances"]]?.driver ===
    "antigravity";
  const ids = new Set([
    ...Object.keys(current.providerInstances),
    ...Object.keys(next.providerInstances),
  ]);
  return {
    removed: [...ids].filter((id) => isAntigravity(current, id) && !isAntigravity(next, id)),
    created: [...ids].filter((id) => !isAntigravity(current, id) && isAntigravity(next, id)),
  };
}

export function redactServerSettingsForClient(settings: ServerSettings): ServerSettings {
  const providerInstances = Object.fromEntries(
    Object.entries(settings.providerInstances).map(([instanceId, instance]) => {
      const redactedInstance = instance.environment
        ? {
            ...instance,
            environment: instance.environment.map(redactProviderEnvironmentVariable),
          }
        : instance;
      return [instanceId, redactProviderInstanceConfig(redactedInstance)];
    }),
  );
  return {
    ...settings,
    textGenerators: Object.fromEntries(
      Object.entries(settings.textGenerators).map(([id, generator]) => [
        id,
        {
          ...generator,
          apiKey: "",
          apiKeyRedacted: Boolean(generator.apiKey || generator.apiKeyRedacted),
        },
      ]),
    ),
    observability: {
      ...settings.observability,
      ...(settings.observability.otlpHeaders
        ? {
            otlpHeaders: settings.observability.otlpHeaders.map((header) => ({
              name: header.name,
              value: "",
              valueRedacted: true,
            })),
          }
        : {}),
    },
    providers: {
      ...settings.providers,
      opencode: {
        ...settings.providers.opencode,
        serverPassword: "",
      },
    },
    providerInstances,
  };
}

export interface ServerSettingsShape {
  /** Start the settings runtime and attach file watching. */
  readonly start: Effect.Effect<void, ServerSettingsError>;

  /** Await settings runtime readiness. */
  readonly ready: Effect.Effect<void, ServerSettingsError>;

  /** Read the current settings. */
  readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;
  /** A malformed file falls back for ordinary reads, but must not trigger history pruning. */
  readonly getUsageHistoryRetention?: Effect.Effect<
    UsageHistoryRetention | null,
    ServerSettingsError
  >;

  /** Patch settings and persist. Returns the new full settings object. */
  readonly updateSettings: (
    patch: ServerSettingsPatch,
  ) => Effect.Effect<ServerSettings, ServerSettingsError>;
  /**
   * Internal: patch settings, optionally building the patch from the current (materialized)
   * settings inside the write lock, so a read-modify-write cannot lose a concurrent save. A
   * builder returning `undefined` writes nothing. `heldAccountChanges` names instances whose
   * account guard the caller already holds.
   */
  readonly updateSettingsWith?: (
    patch: ServerSettingsPatch | ((current: ServerSettings) => ServerSettingsPatch | undefined),
    options?: { readonly heldAccountChanges?: ReadonlyArray<string> },
  ) => Effect.Effect<ServerSettings | undefined, ServerSettingsError>;
  /** Internal: remember a location only after Git has created a checkout there. */
  readonly recordWorktreeLocation?: (directory: string) => Effect.Effect<void, ServerSettingsError>;

  readonly migrateClientSetting: (
    input: MigrateClientSettingInput,
  ) => Effect.Effect<MigrateClientSettingResult, ServerSettingsError>;

  /** Stream of settings change events. */
  readonly streamChanges: Stream.Stream<ServerSettings>;
  /** Acquire before forking a watcher so a settings write cannot be missed. */
  readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
}

const withBridgeActivation = (
  next: ServerSettings,
  current: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettings => ({
  ...next,
  agentBridge: {
    ...next.agentBridge,
    activationVersion:
      patch.agentBridge?.enabled === true
        ? AGENT_BRIDGE_ACTIVATION_VERSION
        : current.agentBridge.activationVersion,
  },
});

export function isValidPublishedTheme(theme: EnvironmentThemeDefinition): boolean {
  return (
    !!theme.name.trim() &&
    !(BUILTIN_THEME_IDS as readonly string[]).includes(theme.id) &&
    (!theme.css || !themeCssLoadsRemoteFiles(theme.css)) &&
    Object.values(theme.overrides ?? {}).every((variant) =>
      Object.entries(variant ?? {}).every(
        ([token, color]) =>
          (THEME_TOKEN_NAMES as readonly string[]).includes(token) &&
          /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color),
      ),
    )
  );
}

const normalizeServerSettingsPatch = (patch: ServerSettingsPatch) =>
  Effect.try({
    try: () => {
      if (patch.environmentThemes?.some((theme) => !isValidPublishedTheme(theme)))
        throw new Error("Published themes require valid colors and CSS without file loads.");
      return patch.storageDiscovery
        ? {
            ...patch,
            storageDiscovery: {
              ...patch.storageDiscovery,
              repositoryRoots: normalizeRepositorySearchRoots(
                patch.storageDiscovery.repositoryRoots,
              ),
            },
          }
        : patch;
    },
    catch: (cause) =>
      new ServerSettingsError({
        settingsPath: "<settings>",
        detail: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

export class ServerSettingsService extends ServiceMap.Service<
  ServerSettingsService,
  ServerSettingsShape
>()("t3/serverSettings/ServerSettingsService") {
  static readonly layerTest = (overrides: DeepPartial<ServerSettings> = {}) =>
    Layer.effect(
      ServerSettingsService,
      Effect.gen(function* () {
        const currentSettingsRef = yield* Ref.make<ServerSettings>(
          deepMerge(DEFAULT_SERVER_SETTINGS, overrides),
        );
        const changes = yield* PubSub.unbounded<ServerSettings>();

        return {
          start: Effect.void,
          ready: Effect.void,
          getSettings: Ref.get(currentSettingsRef),
          recordWorktreeLocation: (directory) =>
            Ref.update(currentSettingsRef, (current) => ({
              ...current,
              previousWorktreesDirectories: [
                ...new Set([...current.previousWorktreesDirectories, directory]),
              ],
            })),
          migrateClientSetting: ({ key, value }) =>
            Ref.modify(
              currentSettingsRef,
              (current): readonly [MigrateClientSettingResult, ServerSettings] => {
                if (current.clientSettingMigrations[key])
                  return [{ applied: false, currentValue: current[key] }, current] as const;
                const next = {
                  ...current,
                  [key]: value,
                  clientSettingMigrations: {
                    ...current.clientSettingMigrations,
                    [key]: new Date().toISOString(),
                  },
                };
                return [{ applied: true, currentValue: value }, next] as const;
              },
            ),
          updateSettings: (patch) =>
            normalizeServerSettingsPatch(patch).pipe(
              Effect.flatMap((patch) =>
                Ref.get(currentSettingsRef).pipe(
                  Effect.flatMap((currentSettings) =>
                    Schema.decodeEffect(ServerSettings)(
                      withBridgeActivation(
                        applySettingsPatchWithSecretDestinations(currentSettings, patch).settings,
                        currentSettings,
                        patch,
                      ),
                    ).pipe(
                      Effect.mapError(
                        (cause) =>
                          new ServerSettingsError({
                            settingsPath: "<memory>",
                            detail: `failed to normalize server settings: ${summarizeSettingsIssue(cause.issue)}`,
                            cause: summarizeSettingsIssue(cause.issue),
                          }),
                      ),
                    ),
                  ),
                  Effect.tap((nextSettings) => Ref.set(currentSettingsRef, nextSettings)),
                  Effect.tap((nextSettings) => PubSub.publish(changes, nextSettings)),
                ),
              ),
            ),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        } satisfies ServerSettingsShape;
      }),
    );
}

const ServerSettingsJson = fromLenientJson(ServerSettings);

// Values under these keys are compared as a whole — never stripped field-by-field.
const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "textGenerationModelSelection",
  "sessionNotesModelSelection",
]);

function stripDefaultServerSettings(current: unknown, defaults: unknown): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(currentRecord[key], defaultsRecord[key]);
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const makeServerSettings = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig;
  const pathService = yield* Path.Path;
  const settingsPath =
    serverConfig.settingsPath ?? pathService.join(serverConfig.stateDir, "settings.json");
  const fs = yield* FileSystem.FileSystem;
  const secretStore = yield* ServerSecretStore;
  const writeSemaphore = yield* Semaphore.make(1);
  const cacheKey = "settings" as const;
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const decodeFailureRef = yield* Ref.make<string | null>(null);
  const unknownFieldsRef = yield* Ref.make<Record<string, unknown>>({});
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const emitChange = (settings: ServerSettings) =>
    PubSub.publish(changesPubSub, settings).pipe(Effect.asVoid);

  const readConfigExists = fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          detail: "failed to check settings file existence",
          cause,
        }),
    ),
  );

  // A file removed after the existence check, or a dangling link that Windows reports as
  // present, reads as missing.
  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          detail: "failed to read settings file",
          cause,
        }),
    ),
  );

  const loadSettingsFromDisk = Effect.gen(function* () {
    const contents = (yield* readConfigExists) ? yield* readRawConfig : Option.none<string>();
    if (Option.isNone(contents)) {
      yield* Ref.set(decodeFailureRef, null);
      yield* Ref.set(unknownFieldsRef, {});
      return DEFAULT_SERVER_SETTINGS;
    }

    const raw = contents.value;
    const parsed = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown))(raw);
    const document =
      Exit.isSuccess(parsed) &&
      parsed.value &&
      typeof parsed.value === "object" &&
      !Array.isArray(parsed.value)
        ? migrateAntigravityCliLimits(
            pinCursorHarnessInDocument(
              migrateComputerDefaults(parsed.value as Record<string, unknown>),
            ),
          )
        : undefined;
    const decoded = document
      ? Schema.decodeUnknownExit(ServerSettings)(document)
      : Schema.decodeUnknownExit(ServerSettingsJson)(raw);
    if (decoded._tag === "Failure") {
      const failure = Cause.findErrorOption(decoded.cause);
      const issues = summarizeSettingsIssue(
        Option.isSome(failure) ? failure.value.issue : undefined,
      );
      yield* Ref.set(decodeFailureRef, issues);
      yield* Effect.logWarning("failed to parse settings.json; writes blocked until repaired", {
        path: settingsPath,
        issues,
      });
      // Keep writes blocked and the original file intact, but do not discard
      // valid global settings because one project was written by a newer version.
      if (document) {
        const overrides = document.projectSettingsOverrides;
        if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
          const safe = Object.fromEntries(
            Object.entries(overrides).map(([id, entry]) => {
              const value = Schema.decodeUnknownExit(ProjectSettingsOverrides)(entry);
              return [
                id,
                Exit.isSuccess(value)
                  ? value.value
                  : { defaultRuntimeMode: "approval-required", worktreeSubmodules: "none" },
              ];
            }),
          );
          const recovered = Schema.decodeUnknownExit(ServerSettings)({
            ...document,
            projectSettingsOverrides: safe,
          });
          if (Exit.isSuccess(recovered)) return recovered.value;
        }
      }
      return DEFAULT_SERVER_SETTINGS;
    }
    const rawJson = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Unknown))(raw);
    const knownKeys = new Set(Object.keys(ServerSettings.fields));
    const unknownFields =
      rawJson._tag === "Success" &&
      typeof rawJson.value === "object" &&
      rawJson.value !== null &&
      !Array.isArray(rawJson.value)
        ? Object.fromEntries(Object.entries(rawJson.value).filter(([key]) => !knownKeys.has(key)))
        : {};
    yield* Ref.set(decodeFailureRef, null);
    yield* Ref.set(unknownFieldsRef, unknownFields);
    // Before Phase 6 the browser owned streaming and defaulted to true;
    // an unmarked server false was an unused default, not the browser choice.
    return decoded.value.clientSettingMigrations.enableAssistantStreaming
      ? decoded.value
      : { ...decoded.value, enableAssistantStreaming: true };
  });

  const settingsCache = yield* Cache.make<typeof cacheKey, ServerSettings, ServerSettingsError>({
    capacity: 1,
    lookup: () => loadSettingsFromDisk,
  });

  const getSettingsFromCache = Cache.get(settingsCache, cacheKey);
  // Call under writeSemaphore: watcher delivery may lag behind an external edit.
  const reloadSettingsForWrite = Cache.invalidate(settingsCache, cacheKey).pipe(
    Effect.andThen(getSettingsFromCache),
  );

  const toSettingsError = (detail: string, cause: unknown) =>
    new ServerSettingsError({
      settingsPath,
      detail,
      cause,
    });

  const materializeProviderEnvironmentSecrets = (
    settings: ServerSettings,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    Effect.gen(function* () {
      const providerInstances: Record<string, ProviderInstanceConfig> = {
        ...settings.providerInstances,
      };
      for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
        if (!instance.environment) continue;
        const environment: ProviderInstanceEnvironmentVariable[] = [];
        for (const variable of instance.environment) {
          if (!variable.sensitive || !variable.valueRedacted) {
            environment.push(variable);
            continue;
          }
          const secret = yield* secretStore
            .get(providerEnvironmentSecretName({ instanceId, name: variable.name }))
            .pipe(
              Effect.mapError((cause) =>
                toSettingsError(
                  `failed to read sensitive environment variable ${variable.name}`,
                  cause,
                ),
              ),
            );
          environment.push({
            ...variable,
            value: secret ? textDecoder.decode(secret) : "",
          });
        }
        providerInstances[instanceId] = {
          ...instance,
          environment,
        } satisfies ProviderInstanceConfig;
      }
      return yield* materializeSettingsSecrets(
        {
          ...settings,
          providerInstances: providerInstances as ServerSettings["providerInstances"],
        },
        secretStore,
      ).pipe(
        Effect.mapError((cause) =>
          toSettingsError("failed to read stored settings secrets", cause),
        ),
      );
    });

  type SecretChange = { name: string; value: Uint8Array | null };
  const prepareProviderEnvironmentSecrets = (
    current: ServerSettings,
    next: ServerSettings,
  ): Effect.Effect<{ settings: ServerSettings; changes: SecretChange[] }> =>
    Effect.sync(() => {
      const passwords = prepareSettingsSecrets(next, current);
      next = passwords.settings;
      const changes: SecretChange[] = [...passwords.changes];
      const providerInstances: Record<string, ProviderInstanceConfig> = {
        ...next.providerInstances,
      };

      const nextSecretKeys = new Set<string>();
      const keptSecretKeys = new Set<string>();
      const writtenSecretKeys = new Set<string>();
      const inlineValues = new Map<string, string>();
      const inlineWrites = new Map<string, SecretChange>();
      for (const [instanceId, instance] of Object.entries(current.providerInstances)) {
        for (const variable of instance.environment ?? []) {
          if (variable.sensitive && !variable.valueRedacted && variable.value.length > 0) {
            inlineValues.set(
              providerEnvironmentSecretName({ instanceId, name: variable.name }),
              variable.value,
            );
          }
        }
      }
      for (const [instanceId, instance] of Object.entries(next.providerInstances)) {
        if (!instance.environment) continue;
        const environment: ProviderInstanceEnvironmentVariable[] = [];
        for (const variable of instance.environment) {
          const secretName = providerEnvironmentSecretName({ instanceId, name: variable.name });
          if (!variable.sensitive) {
            changes.push({ name: secretName, value: null });
            environment.push(redactProviderEnvironmentVariable(variable));
            continue;
          }

          nextSecretKeys.add(secretName);
          if (variable.valueRedacted) {
            // A redacted row still owns this slot, even when a duplicate would remove it.
            keptSecretKeys.add(secretName);
            const inlineValue = inlineValues.get(secretName);
            if (inlineValue !== undefined) {
              inlineWrites.set(secretName, {
                name: secretName,
                value: textEncoder.encode(inlineValue),
              });
            }
          } else {
            if (variable.value.length > 0) {
              writtenSecretKeys.add(secretName);
              changes.push({ name: secretName, value: textEncoder.encode(variable.value) });
              environment.push({ ...variable, value: "", valueRedacted: true });
            } else {
              changes.push({ name: secretName, value: null });
              const { valueRedacted: _omit, ...rest } = variable;
              environment.push(rest);
            }
            continue;
          }

          environment.push(redactProviderEnvironmentVariable(variable));
        }
        providerInstances[instanceId] = {
          ...instance,
          environment,
        } satisfies ProviderInstanceConfig;
      }

      // Migrate legacy inline values only when this save does not replace them.
      for (const [name, change] of inlineWrites) {
        if (!writtenSecretKeys.has(name)) changes.push(change);
      }

      for (const [instanceId, instance] of Object.entries(current.providerInstances)) {
        for (const variable of instance.environment ?? []) {
          if (!variable.sensitive) continue;
          const secretName = providerEnvironmentSecretName({ instanceId, name: variable.name });
          if (nextSecretKeys.has(secretName)) continue;
          changes.push({ name: secretName, value: null });
        }
      }

      return {
        settings: {
          ...next,
          providerInstances: providerInstances as ServerSettings["providerInstances"],
        },
        changes: changes.filter(
          (change) => change.value !== null || !keptSecretKeys.has(change.name),
        ),
      };
    });

  const writeSettingsAtomically = (settings: ServerSettings) =>
    Effect.gen(function* () {
      const decodeFailure = yield* Ref.get(decodeFailureRef);
      if (decodeFailure !== null) {
        return yield* new ServerSettingsError({
          settingsPath,
          detail:
            "refusing to overwrite settings.json because the existing file could not be decoded",
          cause: decodeFailure,
        });
      }
      const unknownFields = yield* Ref.get(unknownFieldsRef);
      const sparseSettings = keepCursorHarnessPin(
        (stripDefaultServerSettings(
          {
            ...settings,
            clientSettingMigrations: {
              ...settings.clientSettingMigrations,
              [COMPUTER_DEFAULTS_MIGRATION]:
                settings.clientSettingMigrations[COMPUTER_DEFAULTS_MIGRATION] ??
                new Date().toISOString(),
              [CURSOR_HARNESS_PINNED_MIGRATION]:
                settings.clientSettingMigrations[CURSOR_HARNESS_PINNED_MIGRATION] ??
                new Date().toISOString(),
              [ANTIGRAVITY_CLI_LIMITS_MIGRATION]:
                settings.clientSettingMigrations[ANTIGRAVITY_CLI_LIMITS_MIGRATION] ??
                new Date().toISOString(),
            },
          },
          DEFAULT_SERVER_SETTINGS,
        ) ?? {}) as Record<string, unknown>,
        settings.providers.cursor.harness,
      );

      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        followSymlinks: true,
        contents: `${JSON.stringify({ ...unknownFields, ...sparseSettings }, null, 2)}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({
              settingsPath,
              detail: "failed to write settings file",
              cause,
            }),
        ),
      );
    });

  const publishSettings = (next: ServerSettings, secretChanges: SecretChange[]) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const applied: SecretChange[] = [];
        const transaction = yield* Effect.exit(
          Effect.gen(function* () {
            for (const change of secretChanges) {
              const previous = yield* secretStore
                .get(change.name)
                .pipe(
                  Effect.mapError((cause) =>
                    toSettingsError("failed to read settings secret", cause),
                  ),
                );
              // Record before mutation: a store can write successfully and then report an error.
              applied.push({ name: change.name, value: previous });
              yield* (
                change.value === null
                  ? secretStore.remove(change.name)
                  : secretStore.set(change.name, change.value)
              ).pipe(
                Effect.mapError((cause) =>
                  toSettingsError("failed to persist settings secret", cause),
                ),
              );
            }
            const materialized = yield* materializeProviderEnvironmentSecrets(next);
            yield* writeSettingsAtomically(next);
            return materialized;
          }),
        );
        if (transaction._tag === "Failure") {
          for (const previous of applied.toReversed()) {
            yield* (
              previous.value === null
                ? secretStore.remove(previous.name)
                : secretStore.set(previous.name, previous.value)
            ).pipe(
              Effect.catch(() =>
                Effect.logError("failed to restore settings secret", {
                  secretName: previous.name,
                }),
              ),
            );
          }
          return yield* Effect.failCause(transaction.cause);
        }
        yield* Cache.set(settingsCache, cacheKey, next);
        yield* emitChange(next);
        return resolveTextGenerationProvider(transaction.value);
      }),
    );

  const migrateInlineSecrets = Effect.gen(function* () {
    const current = yield* getSettingsFromCache;
    if ((yield* Ref.get(decodeFailureRef)) !== null) return current;
    const prepared = yield* prepareProviderEnvironmentSecrets(current, current);
    if (prepared.changes.some((change) => change.value !== null)) {
      yield* publishSettings(prepared.settings, prepared.changes);
      return prepared.settings;
    }
    return current;
  });

  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      yield* Cache.invalidate(settingsCache, cacheKey);
      const settings = yield* getSettingsFromCache;
      yield* emitChange(settings);
    }),
  );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            detail: "failed to prepare settings directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    const events = yield* watchSettingsFile(settingsPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, pathService),
      Scope.provide(watcherScope),
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            detail: "failed to watch settings file",
            cause,
          }),
      ),
    );
    const debouncedSettingsEvents = events.pipe(Stream.debounce(Duration.millis(100)));

    yield* Stream.runForEach(debouncedSettingsEvents, () => revalidateAndEmitSafely).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(watcherScope),
      Effect.asVoid,
    );
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      yield* startWatcher;
      yield* Cache.invalidate(settingsCache, cacheKey);
      yield* writeSemaphore.withPermits(1)(
        migrateInlineSecrets.pipe(Effect.flatMap(materializeProviderEnvironmentSecrets)),
      );
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  return {
    start,
    ready: Deferred.await(startedDeferred),
    // The cache stores secret references, not an immutable materialized snapshot.
    // Readers must not observe a partially written secret transaction or its rollback.
    getSettings: writeSemaphore.withPermits(1)(
      migrateInlineSecrets.pipe(
        Effect.flatMap(materializeProviderEnvironmentSecrets),
        Effect.map(resolveTextGenerationProvider),
      ),
    ),
    getUsageHistoryRetention: writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* getSettingsFromCache;
        return (yield* Ref.get(decodeFailureRef)) === null
          ? settings.usageHistoryRetentionDays
          : null;
      }),
    ),
    migrateClientSetting: ({ key, value }) =>
      writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* reloadSettingsForWrite;
          if (current.clientSettingMigrations[key])
            return { applied: false, currentValue: current[key] };
          const next = {
            ...current,
            [key]: value,
            clientSettingMigrations: {
              ...current.clientSettingMigrations,
              [key]: new Date().toISOString(),
            },
          };
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* writeSettingsAtomically(next);
              yield* Cache.set(settingsCache, cacheKey, next);
              yield* emitChange(next);
            }),
          );
          return { applied: true, currentValue: value };
        }),
      ),
    recordWorktreeLocation: (directory) =>
      writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          if (!directory) return;
          const current = yield* reloadSettingsForWrite;
          if (current.previousWorktreesDirectories.includes(directory)) return;
          yield* publishSettings(
            {
              ...current,
              previousWorktreesDirectories: [...current.previousWorktreesDirectories, directory],
            },
            [],
          );
        }),
      ),
    updateSettings(patch) {
      return this.updateSettingsWith!(patch).pipe(
        Effect.flatMap((settings) => (settings ? Effect.succeed(settings) : this.getSettings)),
      );
    },
    updateSettingsWith: (patchOrBuild, options) =>
      writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          // One snapshot, read inside the write lock, is both what a builder sees and what the
          // patch is merged into: a builder's whole-map patch can't land on a newer base it
          // never checked.
          const current = yield* reloadSettingsForWrite;
          const currentMaterialized = yield* materializeProviderEnvironmentSecrets(current);
          const built =
            typeof patchOrBuild === "function" ? patchOrBuild(currentMaterialized) : patchOrBuild;
          if (!built) return undefined;
          const heldAccountChanges = new Set(options?.heldAccountChanges ?? []);
          let patch = yield* normalizeServerSettingsPatch(built);
          const migratedKeys = ["defaultThreadEnvMode", "enableAssistantStreaming"] as const;
          const markers = Object.fromEntries(
            migratedKeys
              .filter((key) => patch[key] !== undefined)
              .map((key) => [key, new Date().toISOString()]),
          );

          yield* Effect.try({
            try: () => {
              for (const instance of Object.values(patch.providerInstances ?? {})) {
                if (serverConfig.profile?.isDefault === false && instance?.environment)
                  assertAccountEnvironmentOverrides(
                    Object.fromEntries(
                      instance.environment.map((variable) => [variable.name, variable.value]),
                    ),
                  );
              }
            },
            catch: (cause) =>
              new ServerSettingsError({
                settingsPath: serverConfig.settingsPath ?? "<memory>",
                detail: String(cause),
                cause,
              }),
          });
          if (serverConfig.profile?.isDefault === false) {
            yield* Effect.tryPromise({
              try: async () => {
                for (const instance of Object.values(patch.providerInstances ?? {})) {
                  const config = instance?.config as
                    | { homePath?: unknown; shadowHomePath?: unknown }
                    | undefined;
                  for (const home of [config?.homePath, config?.shadowHomePath])
                    if (typeof home === "string" && home)
                      await validateManagedHome(serverConfig, home);
                }
              },
              catch: (cause) =>
                new ServerSettingsError({
                  settingsPath: serverConfig.settingsPath ?? "<memory>",
                  detail: String(cause),
                  cause,
                }),
            });
          }
          const harnessPinned = pinCursorHarnessInPatch(
            current,
            patch,
            cursorSdkHarnessHostAvailability(serverConfig),
          );
          if (!harnessPinned.ok)
            return yield* new ServerSettingsError({
              settingsPath: serverConfig.settingsPath ?? "<memory>",
              detail: harnessPinned.issue,
            });
          patch = harnessPinned.patch;
          const providerIds = new Set([
            ...Object.keys(current.providerInstances),
            ...Object.keys(patch.providerInstances ?? {}),
          ]);
          if (
            Object.keys(patch.textGenerators ?? current.textGenerators).some((id) =>
              providerIds.has(id),
            )
          )
            return yield* new ServerSettingsError({
              settingsPath: serverConfig.settingsPath ?? "<memory>",
              detail: "A text generator id must not match a provider instance id.",
            });
          const previousLocations =
            patch.worktreesDirectory !== undefined &&
            current.worktreesDirectory &&
            current.worktreesDirectory !== patch.worktreesDirectory
              ? [...new Set([...current.previousWorktreesDirectories, current.worktreesDirectory])]
              : current.previousWorktreesDirectories;
          if (patch.worktreesDirectory !== undefined)
            yield* Effect.tryPromise({
              try: () => validateWorktreeLocation(patch.worktreesDirectory!, serverConfig),
              catch: (cause) =>
                new ServerSettingsError({ settingsPath, detail: String(cause), cause }),
            }).pipe(
              Effect.timeoutOption("5 seconds"),
              Effect.flatMap((validated) =>
                Option.isSome(validated)
                  ? Effect.void
                  : Effect.fail(
                      new ServerSettingsError({
                        settingsPath,
                        detail: "Timed out while checking the worktree location.",
                      }),
                    ),
              ),
            );
          const retainedLocations = yield* Effect.filter(
            previousLocations,
            (directory) =>
              Effect.promise(() =>
                unusedWorktreeLocation(
                  directory,
                  serverConfig.worktreesDir,
                  serverConfig.stateDir,
                  !current.previousWorktreesDirectories.includes(directory),
                ),
              ).pipe(
                Effect.timeoutOption("500 millis"),
                Effect.map((unused) => Option.isNone(unused) || !unused.value),
              ),
            { concurrency: 4 },
          ).pipe(
            Effect.timeoutOption("2 seconds"),
            Effect.map((retained) =>
              Option.isSome(retained) ? retained.value : previousLocations,
            ),
          );
          const destinationSafe = applySettingsPatchWithSecretDestinations(
            { ...current, previousWorktreesDirectories: retainedLocations },
            patch,
            currentMaterialized,
          );
          const patched = yield* materializeProviderEnvironmentSecrets(destinationSafe.settings);
          const prepared = yield* prepareProviderEnvironmentSecrets(current, patched);
          const next = yield* Schema.decodeEffect(ServerSettings)({
            ...withBridgeActivation(prepared.settings, current, patch),
            scheduledTasks: {
              ...prepared.settings.scheduledTasks,
              ...(prepared.settings.scheduledTasks.enabled !== current.scheduledTasks.enabled
                ? {
                    epoch: current.scheduledTasks.epoch + 1,
                    cutoverAt: new Date().toISOString(),
                  }
                : {}),
            },
            clientSettingMigrations: { ...prepared.settings.clientSettingMigrations, ...markers },
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath: "<memory>",
                  detail: `failed to normalize server settings: ${summarizeSettingsIssue(cause.issue)}`,
                  cause: summarizeSettingsIssue(cause.issue),
                }),
            ),
          );
          // A sign-in method or key change is an account transition. It does not wait: while
          // the instance is running work (a turn, a title or commit message) or another account
          // job, the whole save is refused with a message to save again. Both sides are compared
          // materialized: the cache holds references, `patched` holds values.
          const accountChanges = antigravityAccountTransitions(currentMaterialized, patched);
          // Removing or creating an instance moves its fence too, so a recreated ID is judged
          // by its own settings, not an identity published for the instance it replaced.
          const lifecycleChanges = antigravityInstanceLifecycle(currentMaterialized, patched);
          const fences: Array<() => void> = [];
          return yield* Effect.acquireUseRelease(
            Effect.try({
              try: () => {
                const releases: Array<() => void> = [];
                try {
                  // An account job that already holds this instance's guard (sign-out
                  // clearing its own key) passes it in instead of acquiring it again.
                  for (const id of accountChanges)
                    if (!heldAccountChanges.has(id))
                      releases.push(beginAccountChange(serverConfig.stateDir, id));
                } catch (cause) {
                  for (const release of releases) release();
                  throw cause;
                }
                // The instances built from the old settings refuse new work from here on,
                // until the registry replaces them.
                for (const id of accountChanges)
                  fences.push(
                    publishAntigravityAuthIdentity(
                      serverConfig.stateDir,
                      id,
                      antigravityAuthConfigFromRaw(
                        patched.providerInstances[id as keyof ServerSettings["providerInstances"]]
                          ?.config,
                      ),
                    ),
                  );
                for (const id of lifecycleChanges.removed)
                  fences.push(retireAntigravityAuthIdentity(serverConfig.stateDir, id));
                for (const id of lifecycleChanges.created)
                  fences.push(
                    publishAntigravityAuthIdentity(
                      serverConfig.stateDir,
                      id,
                      antigravityAuthConfigFromRaw(
                        patched.providerInstances[id as keyof ServerSettings["providerInstances"]]
                          ?.config,
                      ),
                    ),
                  );
                return releases;
              },
              catch: (cause) =>
                new ServerSettingsError({
                  settingsPath: serverConfig.settingsPath ?? "<memory>",
                  detail: `Antigravity sign-in settings can't change while this instance is running work or another account job. Nothing was saved; save again when it finishes. (${cause instanceof Error ? cause.message : String(cause)})`,
                  cause,
                }),
            }),
            () =>
              publishSettings(next, [...destinationSafe.removals, ...prepared.changes]).pipe(
                Effect.onError(() =>
                  Effect.sync(() => {
                    for (const restore of fences.toReversed()) restore();
                  }),
                ),
              ),
            (releases) =>
              Effect.sync(() => {
                for (const release of releases) release();
              }),
          );
        }),
      ),
    get streamChanges() {
      return Stream.unwrap(this.subscribeChanges);
    },
    get subscribeChanges() {
      return Effect.gen(function* () {
        return (yield* PubSub.subscribe(changesPubSub)).pipe(
          Stream.fromSubscription,
          Stream.mapEffect((settings) =>
            materializeProviderEnvironmentSecrets(settings).pipe(
              Effect.tapError((error: ServerSettingsError) =>
                Effect.logError("failed to materialize provider environment secrets", {
                  detail: error.detail,
                }),
              ),
              Effect.result,
            ),
          ),
          Stream.filterMap((settings) => settings),
          Stream.map(resolveTextGenerationProvider),
        );
      });
    },
  } satisfies ServerSettingsShape;
});

export const ServerSettingsLiveWithSecretStore = Layer.effect(
  ServerSettingsService,
  makeServerSettings,
);

export const ServerSettingsLive = ServerSettingsLiveWithSecretStore.pipe(
  Layer.provide(ServerSecretStoreLive),
);
