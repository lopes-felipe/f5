/**
 * Keybindings - Keybinding configuration service definitions.
 *
 * Owns parsing, validation, merge, and persistence of user keybinding
 * configuration consumed by the server runtime.
 *
 * @module Keybindings
 */
import {
  KeybindingRule,
  KeybindingsConfig,
  MAX_KEYBINDINGS_COUNT,
  ResolvedKeybindingRule,
  ResolvedKeybindingsConfig,
  type ServerConfigIssue,
} from "@t3tools/contracts";
import {
  DEFAULT_KEYBINDINGS,
  OBSOLETE_DEFAULT_KEYBINDINGS,
  compileResolvedKeybindingRule,
  compileResolvedKeybindingsConfig,
  encodeKeybindingShortcut,
  encodeWhenAst,
  hasEquivalentKeybindingRule,
  matchesKeybindingTarget,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";
import {
  Cache,
  Cause,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Path,
  Layer,
  Option,
  Predicate,
  PubSub,
  Schema,
  SchemaGetter,
  SchemaIssue,
  SchemaTransformation,
  Ref,
  ServiceMap,
  Scope,
  Stream,
} from "effect";
import * as Semaphore from "effect/Semaphore";
import { writeFileStringAtomically } from "./atomicWrite";
import { watchSettingsFile } from "./watchSettingsFile.ts";
import { ServerConfig } from "./config";

export {
  DEFAULT_KEYBINDINGS,
  OBSOLETE_DEFAULT_KEYBINDINGS,
  compileResolvedKeybindingRule,
  compileResolvedKeybindingsConfig,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";

export class KeybindingsConfigError extends Schema.TaggedErrorClass<KeybindingsConfigError>()(
  "KeybindingsConfigParseError",
  {
    configPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {
  override get message(): string {
    return `Unable to parse keybindings config at ${this.configPath}: ${this.detail}`;
  }
}

export class KeybindingTargetNotFoundError extends Schema.TaggedErrorClass<KeybindingTargetNotFoundError>()(
  "KeybindingTargetNotFoundError",
  {
    command: KeybindingRule.fields.command,
    key: Schema.String,
    when: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const when = this.when ? ` when '${this.when}'` : "";
    return `Keybinding target not found for ${this.command} at ${this.key}${when}.`;
  }
}

export const ResolvedKeybindingFromConfig = KeybindingRule.pipe(
  Schema.decodeTo(
    Schema.toType(ResolvedKeybindingRule),
    SchemaTransformation.transformOrFail({
      decode: (rule) =>
        Effect.succeed(compileResolvedKeybindingRule(rule)).pipe(
          Effect.filterOrFail(
            Predicate.isNotNull,
            () =>
              new SchemaIssue.InvalidValue(Option.some(rule), {
                title: "Invalid keybinding rule",
              }),
          ),
          Effect.map((resolved) => resolved),
        ),

      encode: (resolved) =>
        Effect.gen(function* () {
          const key = encodeKeybindingShortcut(resolved.shortcut);
          if (!key) {
            return yield* Effect.fail(
              new SchemaIssue.InvalidValue(Option.some(resolved), {
                title: "Resolved shortcut cannot be encoded to key string",
              }),
            );
          }

          const when = resolved.whenAst ? encodeWhenAst(resolved.whenAst) : undefined;
          return {
            key,
            command: resolved.command,
            when,
          };
        }),
    }),
  ),
);

export const ResolvedKeybindingsFromConfig = Schema.Array(ResolvedKeybindingFromConfig).check(
  Schema.isMaxLength(MAX_KEYBINDINGS_COUNT),
);

const RawKeybindingsEntries = Schema.fromJsonString(Schema.Array(Schema.Unknown));
const PrettyJsonString = SchemaGetter.parseJson<string>().compose(
  SchemaGetter.stringifyJson({ space: 2 }),
);
const RawKeybindingsEntriesPrettyJson = RawKeybindingsEntries.pipe(
  Schema.encode({
    decode: PrettyJsonString,
    encode: PrettyJsonString,
  }),
);

interface WritableKeybindingEntry {
  readonly value: unknown;
  readonly rule: KeybindingRule | null;
}

function writableRule(rule: KeybindingRule): WritableKeybindingEntry {
  return { value: rule, rule };
}

function decodeConfigRule(entry: unknown) {
  const decoded = Schema.decodeUnknownExit(KeybindingRule)(entry);
  if (decoded._tag === "Failure") return decoded;
  const resolved = Schema.decodeExit(ResolvedKeybindingFromConfig)(decoded.value);
  return resolved._tag === "Failure" ? resolved : decoded;
}

export interface KeybindingsConfigState {
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly customKeybindings: KeybindingsConfig;
  readonly issues: readonly ServerConfigIssue[];
}

export interface KeybindingsChangeEvent {
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly customKeybindings: KeybindingsConfig;
  readonly issues: readonly ServerConfigIssue[];
}

function trimIssueMessage(message: string): string {
  const trimmed = message.trim();
  return trimmed.length > 0 ? trimmed : "Invalid keybindings configuration.";
}

function malformedConfigIssue(detail: string): ServerConfigIssue {
  return {
    kind: "keybindings.malformed-config",
    message: trimIssueMessage(detail),
  };
}

function invalidEntryIssue(index: number, detail: string): ServerConfigIssue {
  return {
    kind: "keybindings.invalid-entry",
    index,
    message: trimIssueMessage(detail),
  };
}

/**
 * KeybindingsShape - Service API for keybinding configuration operations.
 */
export interface KeybindingsShape {
  /**
   * Start the keybindings runtime and attach file watching.
   *
   * Safe to call multiple times. The first successful call establishes the
   * runtime; later calls await the same startup.
   */
  readonly start: Effect.Effect<void, KeybindingsConfigError>;

  /**
   * Await keybindings runtime readiness.
   *
   * Readiness means the config directory exists, the watcher is attached, the
   * startup sync has completed, and the current snapshot has been loaded.
   */
  readonly ready: Effect.Effect<void, KeybindingsConfigError>;

  /**
   * Ensure the on-disk keybindings file exists and remove legacy persisted
   * defaults. Runtime defaults are merged in memory; the writable file stores
   * custom rules only.
   */
  readonly syncDefaultKeybindingsOnStartup: Effect.Effect<void, KeybindingsConfigError>;

  /**
   * Load runtime keybindings state along with non-fatal configuration issues.
   */
  readonly loadConfigState: Effect.Effect<KeybindingsConfigState, KeybindingsConfigError>;

  /**
   * Read the latest keybindings snapshot from cache/disk.
   */
  readonly getSnapshot: Effect.Effect<KeybindingsConfigState, KeybindingsConfigError>;

  /**
   * Stream of keybindings config change events.
   */
  readonly streamChanges: Stream.Stream<KeybindingsChangeEvent>;

  /**
   * Upsert a keybinding rule and persist the resulting configuration.
   *
   * Writes config atomically and enforces the max rule count by truncating
   * oldest entries when needed.
   */
  readonly upsertKeybindingRule: (
    rule: KeybindingRule,
  ) => Effect.Effect<KeybindingsConfigState, KeybindingsConfigError>;

  readonly addKeybindingRule: (
    rule: KeybindingRule,
  ) => Effect.Effect<KeybindingsConfigState, KeybindingsConfigError>;

  readonly updateKeybindingRule: (input: {
    readonly target: KeybindingRule;
    readonly rule: KeybindingRule;
  }) => Effect.Effect<
    KeybindingsConfigState,
    KeybindingsConfigError | KeybindingTargetNotFoundError
  >;

  readonly removeKeybindingRule: (input: {
    readonly target: KeybindingRule;
  }) => Effect.Effect<KeybindingsConfigState, KeybindingsConfigError>;

  readonly resetKeybindingRules: Effect.Effect<KeybindingsConfigState, KeybindingsConfigError>;
}

/**
 * Keybindings - Service tag for keybinding configuration operations.
 */
export class Keybindings extends ServiceMap.Service<Keybindings, KeybindingsShape>()(
  "t3/keybindings",
) {}

const makeKeybindings = Effect.gen(function* () {
  const { keybindingsConfigPath } = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const upsertSemaphore = yield* Semaphore.make(1);
  const resolvedConfigCacheKey = "resolved" as const;
  const changesPubSub = yield* PubSub.unbounded<KeybindingsChangeEvent>();
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, KeybindingsConfigError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));
  const emitChange = (configState: KeybindingsConfigState) =>
    PubSub.publish(changesPubSub, configState).pipe(Effect.asVoid);

  const readConfigExists = fs.exists(keybindingsConfigPath).pipe(
    Effect.mapError(
      (cause) =>
        new KeybindingsConfigError({
          configPath: keybindingsConfigPath,
          detail: "failed to access keybindings config",
          cause,
        }),
    ),
  );

  const readRawConfig = fs.readFileString(keybindingsConfigPath).pipe(
    Effect.mapError(
      (cause) =>
        new KeybindingsConfigError({
          configPath: keybindingsConfigPath,
          detail: "failed to read keybindings config",
          cause,
        }),
    ),
  );

  const loadWritableCustomKeybindingsConfig = Effect.fn(function* (): Effect.fn.Return<
    readonly WritableKeybindingEntry[],
    KeybindingsConfigError
  > {
    if (!(yield* readConfigExists)) {
      return [];
    }

    const rawConfig = yield* readRawConfig.pipe(
      Effect.flatMap(Schema.decodeEffect(RawKeybindingsEntries)),
      Effect.mapError(
        (cause) =>
          new KeybindingsConfigError({
            configPath: keybindingsConfigPath,
            detail: "expected JSON array",
            cause,
          }),
      ),
    );

    return rawConfig.map((value) => {
      const decoded = decodeConfigRule(value);
      return { value, rule: decoded._tag === "Success" ? decoded.value : null };
    });
  });

  const loadRuntimeCustomKeybindingsConfig = Effect.fn(function* (): Effect.fn.Return<
    {
      readonly keybindings: readonly KeybindingRule[];
      readonly issues: readonly ServerConfigIssue[];
    },
    KeybindingsConfigError
  > {
    if (!(yield* readConfigExists)) {
      return { keybindings: [], issues: [] };
    }

    const rawConfig = yield* readRawConfig;
    const decodedEntries = Schema.decodeUnknownExit(RawKeybindingsEntries)(rawConfig);
    if (decodedEntries._tag === "Failure") {
      const detail = `expected JSON array (${Cause.pretty(decodedEntries.cause)})`;
      return {
        keybindings: [],
        issues: [malformedConfigIssue(detail)],
      };
    }

    const keybindings: KeybindingRule[] = [];
    const issues: ServerConfigIssue[] = [];
    for (const [index, entry] of decodedEntries.value.entries()) {
      const decodedRule = decodeConfigRule(entry);
      if (decodedRule._tag === "Failure") {
        const detail = Cause.pretty(decodedRule.cause);
        issues.push(invalidEntryIssue(index, detail));
        yield* Effect.logWarning("ignoring invalid keybinding entry", {
          path: keybindingsConfigPath,
          index,
          entry,
          error: detail,
        });
        continue;
      }

      keybindings.push(decodedRule.value);
    }

    return { keybindings, issues };
  });

  const writeConfigAtomically = (entries: readonly unknown[]) =>
    Schema.encodeEffect(RawKeybindingsEntriesPrettyJson)(entries).pipe(
      Effect.map((encoded) => `${encoded}\n`),
      Effect.flatMap((encoded) =>
        writeFileStringAtomically({
          filePath: keybindingsConfigPath,
          followSymlinks: true,
          contents: encoded,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
      ),
      Effect.mapError(
        (cause) =>
          new KeybindingsConfigError({
            configPath: keybindingsConfigPath,
            detail: "failed to write keybindings config",
            cause,
          }),
      ),
    );

  const isLegacyPersistedDefault = (rule: KeybindingRule) =>
    hasEquivalentKeybindingRule(DEFAULT_KEYBINDINGS, rule) ||
    hasEquivalentKeybindingRule(OBSOLETE_DEFAULT_KEYBINDINGS, rule);

  const sanitizeCustomKeybindings = (rules: readonly KeybindingRule[]) =>
    rules.filter((rule) => !isLegacyPersistedDefault(rule));

  const buildConfigState = (
    customKeybindings: readonly KeybindingRule[],
    issues: readonly ServerConfigIssue[],
  ): KeybindingsConfigState => ({
    keybindings: mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig(sanitizeCustomKeybindings(customKeybindings)),
    ),
    customKeybindings: sanitizeCustomKeybindings(customKeybindings),
    issues,
  });

  const persistConfigState = (entries: readonly WritableKeybindingEntry[]) =>
    Effect.gen(function* () {
      const sanitized = entries.filter(({ rule }) => !rule || !isLegacyPersistedDefault(rule));
      const validCount = sanitized.filter(({ rule }) => rule !== null).length;
      let excess = validCount - MAX_KEYBINDINGS_COUNT;
      if (excess > 0) {
        yield* Effect.logWarning("truncating keybindings config to max entries", {
          path: keybindingsConfigPath,
          maxEntries: MAX_KEYBINDINGS_COUNT,
        });
      }
      const retained = sanitized.filter(({ rule }) => !rule || excess-- <= 0);
      yield* writeConfigAtomically(retained.map(({ value }) => value));
      const nextState = yield* loadConfigStateFromDisk;
      yield* Cache.set(resolvedConfigCache, resolvedConfigCacheKey, nextState);
      yield* emitChange(nextState);
      return nextState;
    });

  const loadConfigStateFromDisk = loadRuntimeCustomKeybindingsConfig().pipe(
    Effect.map(({ keybindings, issues }) => buildConfigState(keybindings, issues)),
  );

  const resolvedConfigCache = yield* Cache.make<
    typeof resolvedConfigCacheKey,
    KeybindingsConfigState,
    KeybindingsConfigError
  >({
    capacity: 1,
    lookup: () => loadConfigStateFromDisk,
  });

  const loadConfigStateFromCacheOrDisk = Cache.get(resolvedConfigCache, resolvedConfigCacheKey);

  const revalidateAndEmit = upsertSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const previous = yield* loadConfigStateFromCacheOrDisk;
      yield* Cache.invalidate(resolvedConfigCache, resolvedConfigCacheKey);
      const configState = yield* loadConfigStateFromCacheOrDisk;
      // Coalesced filesystem events may contain both self-writes and external edits.
      if (JSON.stringify(previous) !== JSON.stringify(configState)) yield* emitChange(configState);
    }),
  );

  const syncDefaultKeybindingsOnStartup = upsertSemaphore.withPermits(1)(
    Effect.gen(function* () {
      if (!(yield* readConfigExists)) {
        yield* writeConfigAtomically([]);
        yield* Cache.invalidate(resolvedConfigCache, resolvedConfigCacheKey);
        return;
      }

      const runtimeConfig = yield* loadRuntimeCustomKeybindingsConfig();
      if (runtimeConfig.issues.length > 0) {
        yield* Effect.logWarning(
          "skipping startup keybindings default sync because config has issues",
          {
            path: keybindingsConfigPath,
            issues: runtimeConfig.issues,
          },
        );
        yield* Cache.invalidate(resolvedConfigCache, resolvedConfigCacheKey);
        return;
      }
      const customConfig = runtimeConfig.keybindings;
      const sanitizedConfig = sanitizeCustomKeybindings(customConfig);
      const removedObsoleteDefaults = customConfig.length - sanitizedConfig.length;
      if (removedObsoleteDefaults > 0) {
        yield* Effect.logInfo("removed legacy persisted default keybindings from config", {
          path: keybindingsConfigPath,
          removedEntries: removedObsoleteDefaults,
          commands: customConfig
            .filter((rule) => isLegacyPersistedDefault(rule))
            .map((rule) => rule.command),
        });
      }

      if (removedObsoleteDefaults > 0) {
        yield* writeConfigAtomically(sanitizedConfig);
      }
      yield* Cache.invalidate(resolvedConfigCache, resolvedConfigCacheKey);
    }),
  );

  const startWatcher = Effect.gen(function* () {
    const keybindingsConfigDir = path.dirname(keybindingsConfigPath);

    yield* fs.makeDirectory(keybindingsConfigDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new KeybindingsConfigError({
            configPath: keybindingsConfigPath,
            detail: "failed to prepare keybindings config directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    const events = yield* watchSettingsFile(keybindingsConfigPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Scope.provide(watcherScope),
      Effect.mapError(
        (cause) =>
          new KeybindingsConfigError({
            configPath: keybindingsConfigPath,
            detail: "failed to watch keybindings file",
            cause,
          }),
      ),
    );
    yield* Stream.runForEach(events, () => revalidateAndEmitSafely).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(watcherScope),
      Effect.asVoid,
    );
  });

  const start = Effect.gen(function* () {
    const alreadyStarted = yield* Ref.get(startedRef);
    if (alreadyStarted) {
      return yield* Deferred.await(startedDeferred);
    }

    yield* Ref.set(startedRef, true);
    const startup = Effect.gen(function* () {
      yield* startWatcher;
      yield* syncDefaultKeybindingsOnStartup;
      yield* Cache.invalidate(resolvedConfigCache, resolvedConfigCacheKey);
      yield* loadConfigStateFromCacheOrDisk;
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
    syncDefaultKeybindingsOnStartup,
    loadConfigState: loadConfigStateFromCacheOrDisk,
    getSnapshot: loadConfigStateFromCacheOrDisk,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    upsertKeybindingRule: (rule) =>
      upsertSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const customConfig = yield* loadWritableCustomKeybindingsConfig();
          const nextConfig = [
            ...customConfig.filter((entry) => entry.rule?.command !== rule.command),
            writableRule(rule),
          ];
          return yield* persistConfigState(nextConfig);
        }),
      ),
    addKeybindingRule: (rule) =>
      upsertSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const customConfig = yield* loadWritableCustomKeybindingsConfig();
          if (
            customConfig.some(
              (entry) => entry.rule && hasEquivalentKeybindingRule([entry.rule], rule),
            )
          ) {
            return yield* loadConfigStateFromDisk;
          }
          return yield* persistConfigState([...customConfig, writableRule(rule)]);
        }),
      ),
    updateKeybindingRule: ({ target, rule }) =>
      upsertSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const customConfig = yield* loadWritableCustomKeybindingsConfig();
          const targetIndex = customConfig.findIndex(
            ({ rule: entry }) => entry && matchesKeybindingTarget(entry, target),
          );
          if (targetIndex === -1) {
            return yield* new KeybindingTargetNotFoundError({
              command: target.command,
              key: target.key,
              ...(target.when !== undefined ? { when: target.when } : {}),
            });
          }
          const nextConfig: WritableKeybindingEntry[] = [];
          for (const [index, entry] of customConfig.entries()) {
            if (index === targetIndex) {
              nextConfig.push(writableRule(rule));
              continue;
            }
            if (entry.rule && hasEquivalentKeybindingRule([entry.rule], rule)) {
              continue;
            }
            nextConfig.push(entry);
          }
          return yield* persistConfigState(nextConfig);
        }),
      ),
    removeKeybindingRule: ({ target }) =>
      upsertSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const customConfig = yield* loadWritableCustomKeybindingsConfig();
          const nextConfig = customConfig.filter(
            ({ rule }) => !rule || !matchesKeybindingTarget(rule, target),
          );
          if (nextConfig.length === customConfig.length) {
            return yield* loadConfigStateFromDisk;
          }
          return yield* persistConfigState(nextConfig);
        }),
      ),
    resetKeybindingRules: upsertSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* loadConfigStateFromDisk;
        const entries = state.issues.some((issue) => issue.kind === "keybindings.malformed-config")
          ? []
          : yield* loadWritableCustomKeybindingsConfig();
        return yield* persistConfigState(entries.filter(({ rule }) => !rule));
      }),
    ),
  } satisfies KeybindingsShape;
});

export const KeybindingsLive = Layer.effect(Keybindings, makeKeybindings);
