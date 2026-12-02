import { summarizeTraceFile } from "./observability/traceSummary.ts";
import { parseReportSince, summarizeResourceHistory } from "./resources/resourceReport.ts";
import { resourceLogPath } from "./resources/resourceLog.ts";
import {
  buildRedactedSupportBundle,
  formatDoctorReportText,
  runDoctorDiagnostics,
} from "./diagnostics/doctor.ts";
import {
  cliRemoteEnvironmentChecks,
  readRemoteEnvironmentDiagnostics,
} from "./remoteEnvironments/doctor.ts";
import { registerShutdown, ServerShutdown, ServerShutdownLive } from "./shutdown.ts";
import { terminateRunningProcesses } from "./processRunner.ts";
import { ProfileGithubAccount } from "./git/ProfileGithubAccount";
import { makeServerSecretStore } from "./auth/Layers/ServerSecretStore";
import * as NodePath from "node:path";
import * as ProfileFS from "node:fs/promises";
import { atomicJson } from "./distribution/files.ts";
import { isLoopbackHost } from "./networkHost.ts";
import {
  ProfileRegistryStore,
  fallbackDefaultProfile,
  assertProfileDirectory,
  isProfilePortBindable,
} from "./profiles/ProfileRegistryStore";
import { instanceLock } from "./profiles/InstanceLock";
import { shutdownOnLauncherLoss } from "./launcherPipes";
/**
 * CliConfig - CLI/runtime bootstrap service definitions.
 *
 * Defines startup-only service contracts used while resolving process config
 * and constructing server runtime layers.
 *
 * @module CliConfig
 */
import { Config, Data, Effect, FileSystem, Layer, Option, Path, Schema, ServiceMap } from "effect";
import { Argument, Command, Flag } from "effect/unstable/cli";
import { openInDesktopApp } from "@t3tools/shared/desktopAppControl";
import { NetService } from "@t3tools/shared/Net";
import { legacyT3UserdataStateDir } from "@t3tools/shared/appStatePaths";
import {
  DEFAULT_PORT,
  deriveServerPaths,
  ensurePrivateStateRoot,
  ensureStateDirectories,
  resolveStaticDir,
  ServerConfig,
  type RuntimeMode,
  type ServerConfigShape,
} from "./config";
import { applyPendingRestore } from "./backupService.ts";
import { fixPath, resolveBaseDir, resolveStateDir } from "./os-jank";
import { agentBridgeLocalCredentialsPath } from "./agentBridge/localCredentials.ts";
import { runAgentBridgeStdio } from "./agentBridge/stdioShim.ts";
import { runMcpSessionStdio } from "./mcp/sessionStdioShim.ts";
import { makeThreadCommand } from "./threadCli/command.ts";
import { profileStateDir } from "@t3tools/shared/profilePaths";
import { hostExecutionRefusal } from "@t3tools/shared/profileExecution";
import { resolveGuestProfileIdentity } from "./profiles/guestProfileIdentity.ts";
import { Open } from "./open";
import * as SqlitePersistence from "./persistence/Layers/Sqlite";
import { makeServerProviderLayer, makeServerRuntimeServicesLayer } from "./serverLayers";
import {
  migrateLegacyT3StateIfNeeded,
  shouldMigrateLegacyT3State,
  writeLegacyStateMigrationFailureSentinel,
} from "./legacyStateMigration";
import { ISSUE_WEB_LAUNCH_CODE, Server } from "./wsServer";
import { ServerLoggerLive } from "./serverLogger";
import {
  makeTrustedProxyCheck,
  MIN_REMOTE_AUTH_TOKEN_BYTES,
  PRIMARY_SERVER_AUTH_TOKEN_ENV,
  SERVER_AUTH_TOKEN_ENV,
  SERVER_AUTH_TOKEN_ENV_NAMES,
  webLaunchBearer,
} from "./serverAuth";
import { parseSecretStoreKey, SECRET_STORE_KEY_ENV } from "./auth/secretStoreKey";
import {
  PROJECTION_TIMINGS_ENV,
  resolveAliasedBooleanEnv,
  THREAD_OPEN_TIMINGS_ENV,
} from "./envFlags.ts";
import { withStartupPhaseTiming } from "./startupTiming";
import {
  readOrCreateEnvironmentId,
  readOrCreateWebAuthToken,
  readServerAuthTokenFile,
  readWebAuthToken,
  readWebAuthAddress,
  webAuthAddressPath,
} from "./serverRuntimeFiles.ts";

export class StartupError extends Data.TaggedError("StartupError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface CliInput {
  readonly mode: Option.Option<RuntimeMode>;
  readonly port: Option.Option<number>;
  readonly host: Option.Option<string>;
  readonly t3Home: Option.Option<string>;
  readonly stateDir: Option.Option<string>;
  readonly profile?: Option.Option<string>;
  readonly devUrl: Option.Option<URL>;
  readonly noBrowser: Option.Option<boolean>;
  readonly authToken: Option.Option<string>;
  readonly authTokenFile?: Option.Option<string>;
  readonly insecureNoAuth?: Option.Option<boolean>;
  readonly externalOrigin?: Option.Option<URL>;
  readonly localSocket?: Option.Option<string>;
  readonly quietNetwork?: Option.Option<boolean>;
  readonly trustedProxies?: Option.Option<string>;
  readonly autoBootstrapProjectFromCwd: Option.Option<boolean>;
  readonly logWebSocketEvents: Option.Option<boolean>;
}

/**
 * CliConfigShape - Startup helpers required while building server layers.
 */
export interface CliConfigShape {
  /**
   * Current process working directory.
   */
  readonly cwd: string;

  /**
   * Apply OS-specific PATH normalization.
   */
  readonly fixPath: Effect.Effect<void>;

  /**
   * Resolve static web asset directory for server mode.
   */
  readonly resolveStaticDir: Effect.Effect<string | undefined>;
}

/**
 * CliConfig - Service tag for startup CLI/runtime helpers.
 */
export class CliConfig extends ServiceMap.Service<CliConfig, CliConfigShape>()(
  "t3/main/CliConfig",
) {
  static readonly layer = Layer.effect(
    CliConfig,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return {
        cwd: process.cwd(),
        fixPath: Effect.promise((signal) => fixPath(process.env, process.platform, signal)),
        resolveStaticDir: resolveStaticDir().pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      } satisfies CliConfigShape;
    }),
  );
}

export const optionalWithLegacy = <A>(
  primary: Config.Config<A>,
  legacy: Config.Config<A>,
): Config.Config<A | undefined> =>
  Config.make((provider) =>
    Effect.flatMap(Config.option(primary).parse(provider), (primaryValue) =>
      Option.isSome(primaryValue)
        ? Effect.succeed(primaryValue.value)
        : Effect.map(Config.option(legacy).parse(provider), Option.getOrUndefined),
    ),
  );

const CliEnvConfig = Config.all({
  mode: optionalWithLegacy(Config.string("F5_MODE"), Config.string("T3CODE_MODE")).pipe(
    Config.map((value): RuntimeMode => (value === "desktop" ? "desktop" : "web")),
  ),
  port: optionalWithLegacy(Config.port("F5_PORT"), Config.port("T3CODE_PORT")),
  host: optionalWithLegacy(Config.string("F5_HOST"), Config.string("T3CODE_HOST")),
  profile: Config.string("F5_PROFILE").pipe(Config.option, Config.map(Option.getOrUndefined)),
  executionEnvironment: Config.string("F5_EXECUTION_ENVIRONMENT").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  desktopProfileId: Config.string("F5_DESKTOP_PROFILE_ID").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  f5Home: Config.string("F5_HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
  t3Home: Config.string("T3CODE_HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
  f5StateDir: Config.string("F5_STATE_DIR").pipe(Config.option, Config.map(Option.getOrUndefined)),
  stateDir: Config.string("T3CODE_STATE_DIR").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  devUrl: Config.url("VITE_DEV_SERVER_URL").pipe(Config.option, Config.map(Option.getOrUndefined)),
  noBrowser: optionalWithLegacy(
    Config.boolean("F5_NO_BROWSER"),
    Config.boolean("T3CODE_NO_BROWSER"),
  ),
  authToken: optionalWithLegacy(
    Config.string(PRIMARY_SERVER_AUTH_TOKEN_ENV),
    Config.string(SERVER_AUTH_TOKEN_ENV),
  ),
  quietNetwork: Config.boolean("F5_QUIET_NETWORK").pipe(Config.withDefault(false)),
  insecureNoAuth: Config.boolean("F5_INSECURE_NO_AUTH").pipe(Config.withDefault(false)),
  externalOrigin: Config.url("F5_EXTERNAL_ORIGIN").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  trustedProxies: Config.string("F5_TRUSTED_PROXIES").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  autoBootstrapProjectFromCwd: optionalWithLegacy(
    Config.boolean("F5_AUTO_BOOTSTRAP_PROJECT_FROM_CWD"),
    Config.boolean("T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD"),
  ),
  logWebSocketEvents: optionalWithLegacy(
    Config.boolean("F5_LOG_WS_EVENTS"),
    Config.boolean("T3CODE_LOG_WS_EVENTS"),
  ),
  observabilityEnabled: optionalWithLegacy(
    Config.boolean("F5_OBSERVABILITY_ENABLED"),
    Config.boolean("T3CODE_OBSERVABILITY_ENABLED"),
  ),
  acpHardeningEnabled: Config.boolean("F5_ACP_HARDENING_ENABLED").pipe(Config.withDefault(false)),
  githubPrEventsEnabled: Config.boolean("F5_GITHUB_PR_EVENTS").pipe(Config.withDefault(false)),
});

const resolveBooleanFlag = (flag: Option.Option<boolean>, envValue: boolean) =>
  Option.getOrElse(Option.filter(flag, Boolean), () => envValue);

const trimToUndefined = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
};

const optionStringToTrimmedUndefined = (value: Option.Option<string>): string | undefined =>
  trimToUndefined(Option.getOrUndefined(value));

const resolveConfiguredAuthToken = Effect.fnUntraced(function* (
  tokenFlag: string | undefined,
  tokenFile: string | undefined,
  envToken: string | undefined,
) {
  if (
    tokenFile !== undefined &&
    (tokenFlag !== undefined ||
      envToken !== undefined ||
      SERVER_AUTH_TOKEN_ENV_NAMES.some((name) => process.env[name] !== undefined))
  )
    return yield* new StartupError({
      message:
        "--auth-token-file conflicts with --auth-token and auth token environment variables.",
    });
  if (tokenFile !== undefined)
    return yield* Effect.tryPromise({
      try: () => readServerAuthTokenFile(tokenFile),
      catch: (cause) => new StartupError({ message: (cause as Error).message }),
    });
  const token = trimToUndefined(tokenFlag ?? envToken);
  if (token === undefined && (tokenFlag !== undefined || envToken !== undefined))
    return yield* new StartupError({ message: "The configured F5 auth token is empty." });
  return token;
});

const ServerConfigLive = (input: CliInput) => {
  let startupErrorPath: string | undefined;
  return Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const cliConfig = yield* CliConfig;
      // This layer is acquired before provider layers. Hydrate PATH here so
      // their initial availability probes use the effective child environment.
      yield* cliConfig.fixPath;
      const { findAvailablePort } = yield* NetService;
      const env = yield* CliEnvConfig.asEffect().pipe(
        Effect.mapError(
          (cause) =>
            new StartupError({ message: "Failed to read environment configuration", cause }),
        ),
      );

      const mode = Option.getOrElse(input.mode, () => env.mode);

      const devUrl = Option.getOrElse(input.devUrl, () => env.devUrl);
      const explicitStateDir =
        optionStringToTrimmedUndefined(input.stateDir) ??
        trimToUndefined(env.f5StateDir) ??
        trimToUndefined(env.stateDir);
      const path = yield* Path.Path;
      const resolvedExplicitStateDir =
        explicitStateDir !== undefined ? yield* resolveStateDir(explicitStateDir) : undefined;
      const explicitHomeDir =
        optionStringToTrimmedUndefined(input.t3Home) ??
        trimToUndefined(env.f5Home) ??
        trimToUndefined(env.t3Home);
      const baseDir =
        resolvedExplicitStateDir !== undefined
          ? path.dirname(resolvedExplicitStateDir)
          : yield* resolveBaseDir(explicitHomeDir);
      const defaultStateDir =
        resolvedExplicitStateDir ?? path.join(baseDir, devUrl ? "dev" : "userdata");
      // Before the registry is touched: a guest that can't say which profile it serves must not
      // create or migrate guest state either. No error file is written; the host sees exit 78.
      const guestIdentity = resolveGuestProfileIdentity(env);
      if (!guestIdentity.ok) {
        process.exitCode = 78;
        return yield* new StartupError({ message: guestIdentity.message });
      }
      const guestProfileId = guestIdentity.profileId;
      const registryStore = new ProfileRegistryStore(
        defaultStateDir,
        DEFAULT_PORT + (devUrl ? 1000 : 0),
      );
      startupErrorPath = path.join(
        registryStore.root,
        `last-startup-error-${fallbackDefaultProfile(defaultStateDir).id}.json`,
      );
      const profileRef =
        (input.profile ? optionStringToTrimmedUndefined(input.profile) : undefined) ??
        trimToUndefined(env.profile);
      const read = yield* Effect.tryPromise({
        try: () => registryStore.init(),
        catch: (cause) => new StartupError({ message: String(cause), cause }),
      });
      const startupFailure = (message: string, profileId: string) =>
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: () =>
              ProfileFS.writeFile(
                path.join(registryStore.root, `last-startup-error-${profileId}.json`),
                JSON.stringify({ message, profileId, at: new Date().toISOString() }),
              ),
            catch: () => undefined,
          }).pipe(Effect.ignore);
          process.exitCode = 78;
          return yield* new StartupError({ message });
        });
      if (!read.ok && profileRef)
        return yield* startupFailure(
          read.diagnostic.message,
          fallbackDefaultProfile(defaultStateDir).id,
        );
      const records = read.ok ? read.registry.profiles : [fallbackDefaultProfile(defaultStateDir)];
      const profile =
        records.find((p) => p.slug === (profileRef ?? "default")) ??
        records.find((p) => p.id === profileRef);
      if (!profile || profile.status !== "ready")
        return yield* startupFailure(
          `Unknown or unavailable profile '${profileRef}'. Ready profiles: ${records
            .filter((p) => p.status === "ready")
            .map((p) => p.slug)
            .join(", ")}`,
          profile?.id ?? fallbackDefaultProfile(defaultStateDir).id,
        );
      const vmRefusal = hostExecutionRefusal(profile);
      if (vmRefusal) return yield* startupFailure(vmRefusal, profile.id);
      startupErrorPath = path.join(registryStore.root, `last-startup-error-${profile.id}.json`);
      yield* Effect.tryPromise({
        try: () => assertProfileDirectory(defaultStateDir, profile),
        catch: (cause) => new StartupError({ message: String(cause), cause }),
      });
      yield* instanceLock(registryStore.instanceLockPath(profile)).pipe(
        Effect.catch((error) => startupFailure(error.message, profile.id)),
      );
      const explicitPort = Option.getOrUndefined(input.port) ?? env.port;
      let port = explicitPort ?? profile.port;
      if (explicitPort === undefined && profile.isDefault) {
        port = mode === "desktop" ? DEFAULT_PORT : yield* findAvailablePort(profile.port);
        const reserved = new Set([
          ...records.filter((record) => record.id !== profile.id).map((record) => record.port),
          ...(read.ok ? read.registry.retiredPorts : []),
        ]);
        while (reserved.has(port)) port = yield* findAvailablePort(port + 1);
      }
      if (explicitPort !== undefined && explicitPort !== profile.port)
        yield* Effect.logWarning(
          "Explicit port overrides profile origin ownership; browser isolation is the operator's responsibility",
          { profile: profile.slug, recordedPort: profile.port, port },
        );
      if (
        !profile.isDefault &&
        explicitPort === undefined &&
        !(yield* Effect.promise(() =>
          isProfilePortBindable(port, Option.getOrUndefined(input.host) ?? env.host ?? "127.0.0.1"),
        ))
      )
        return yield* startupFailure(
          `Port ${port} is already in use. Another F5 profile or another program owns it. Change this profile's port in Settings > Profiles.`,
          profile.id,
        );
      const derivedPaths = yield* deriveServerPaths({ baseDir, defaultStateDir, profile });
      const quietNetwork = resolveBooleanFlag(
        input.quietNetwork ?? Option.none(),
        env.quietNetwork,
      );
      const tokenFlag = Option.getOrUndefined(input.authToken);
      const tokenFile = Option.getOrUndefined(input.authTokenFile ?? Option.none());
      const noBrowser =
        tokenFile !== undefined ||
        quietNetwork ||
        resolveBooleanFlag(input.noBrowser, env.noBrowser ?? mode === "desktop");
      const localSocket = Option.getOrUndefined(input.localSocket ?? Option.none());
      const authToken = yield* resolveConfiguredAuthToken(tokenFlag, tokenFile, env.authToken);
      const insecureNoAuth = resolveBooleanFlag(
        input.insecureNoAuth ?? Option.none(),
        env.insecureNoAuth,
      );
      const host = Option.getOrUndefined(input.host) ?? env.host ?? "127.0.0.1";
      if (insecureNoAuth) {
        if (
          mode !== "web" ||
          !isLoopbackHost(host) ||
          tokenFlag !== undefined ||
          tokenFile !== undefined ||
          env.authToken !== undefined ||
          SERVER_AUTH_TOKEN_ENV_NAMES.some((name) => process.env[name] !== undefined)
        ) {
          return yield* new StartupError({
            message:
              "--insecure-no-auth requires a loopback web server and conflicts with configured credentials.",
          });
        }
      }
      // ServerConfig holds the token from here on. Many spawn sites pass `process.env` straight
      // through (Git and its hooks, setup scripts, maintenance workers), so drop both primary and
      // legacy token variables from this process instead of relying on each spawn site to filter.
      for (const envName of SERVER_AUTH_TOKEN_ENV_NAMES) {
        delete process.env[envName];
      }
      // Same for the secret store key: ServerConfig keeps it, no child inherits it.
      const secretStoreKey = parseSecretStoreKey(process.env[SECRET_STORE_KEY_ENV]);
      const secretStoreKeyConfigured = !!process.env[SECRET_STORE_KEY_ENV]?.trim();
      delete process.env[SECRET_STORE_KEY_ENV];
      if (secretStoreKeyConfigured && secretStoreKey === undefined) {
        return yield* new StartupError({
          message: "F5_SECRET_STORE_KEY must contain exactly 64 hexadecimal characters.",
        });
      }
      const autoBootstrapProjectFromCwd = resolveBooleanFlag(
        input.autoBootstrapProjectFromCwd,
        env.autoBootstrapProjectFromCwd ?? mode === "web",
      );
      const logWebSocketEvents = resolveBooleanFlag(
        input.logWebSocketEvents,
        env.logWebSocketEvents ?? Boolean(devUrl),
      );
      const staticDir = devUrl ? undefined : yield* cliConfig.resolveStaticDir;
      const authTokenGenerated =
        mode === "web" && isLoopbackHost(host) && !insecureNoAuth && authToken === undefined;

      if (!isLoopbackHost(host) && !authToken) {
        return yield* new StartupError({
          message:
            `Refusing to bind F5 to non-loopback host '${host}' without authentication. ` +
            "Set --auth-token (or F5_AUTH_TOKEN / T3CODE_AUTH_TOKEN), or bind to 127.0.0.1/localhost.",
        });
      }
      if (
        !isLoopbackHost(host) &&
        authToken &&
        Buffer.byteLength(authToken, "utf8") < MIN_REMOTE_AUTH_TOKEN_BYTES
      ) {
        return yield* new StartupError({
          message:
            `Remote authentication tokens must be at least ${MIN_REMOTE_AUTH_TOKEN_BYTES} bytes. ` +
            "Generate one with `openssl rand -hex 24`.",
        });
      }

      const trustedProxies = (
        (input.trustedProxies ? Option.getOrUndefined(input.trustedProxies) : undefined) ??
        env.trustedProxies ??
        ""
      )
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      try {
        makeTrustedProxyCheck(trustedProxies);
      } catch (cause) {
        return yield* new StartupError({
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
      const externalUrl =
        Option.getOrUndefined(input.externalOrigin ?? Option.none()) ?? env.externalOrigin;
      if (insecureNoAuth && (trustedProxies.length > 0 || externalUrl))
        return yield* new StartupError({
          message: "--insecure-no-auth cannot be used with --trusted-proxy or --external-origin.",
        });
      if (
        (trustedProxies.length > 0 && externalUrl === undefined) ||
        (externalUrl &&
          (!["http:", "https:"].includes(externalUrl.protocol) ||
            externalUrl.href !== externalUrl.origin + "/"))
      ) {
        return yield* new StartupError({
          message:
            "Use an HTTP(S) origin for --external-origin. A trusted proxy requires that origin.",
        });
      }
      if (insecureNoAuth)
        process.stderr.write("Warning: F5 web authentication is disabled on loopback.\n");

      const config: ServerConfigShape = {
        profile: {
          id: profile.id,
          slug: profile.slug,
          name: profile.name,
          isDefault: profile.isDefault,
          ...(profile.accentColor ? { accentColor: profile.accentColor } : {}),
        },
        ...(guestProfileId ? { guestProfileId } : {}),
        profilesRoot: registryStore.root,
        defaultStateDir,
        mode,
        port,
        cwd: cliConfig.cwd,
        baseDir,
        ...derivedPaths,
        host,
        staticDir,
        devUrl,
        noBrowser,
        authToken,
        authTokenGenerated,
        ...(externalUrl ? { externalOrigin: externalUrl.origin } : {}),
        ...(localSocket !== undefined ? { localSocket } : {}),
        quietNetwork,
        ...(secretStoreKey ? { secretStoreKey } : {}),
        trustedProxies,
        autoBootstrapProjectFromCwd,
        logWebSocketEvents,
        observabilityEnabled: env.observabilityEnabled ?? false,
        acpHardeningEnabled: env.acpHardeningEnabled,
        githubPrEventsEnabled: env.githubPrEventsEnabled,
      } satisfies ServerConfigShape;

      if (
        process.env.F5_LAUNCHER_CHILD === "1" &&
        process.env.F5_LAUNCHER_DATABASE !== path.resolve(config.dbPath)
      ) {
        return yield* new StartupError({
          message:
            "Launcher profile database differs from the server database; refusing unsafe update ownership.",
        });
      }
      const legacyT3StateDir = legacyT3UserdataStateDir();
      if (path.resolve(config.stateDir) === path.resolve(legacyT3StateDir)) {
        return yield* new StartupError({
          message:
            "Refusing to use the legacy T3 Code userdata directory as F5 state. " +
            "Unset F5_HOME/F5_STATE_DIR/T3CODE_HOME/T3CODE_STATE_DIR or point them outside ~/.t3 " +
            "so F5 can copy legacy state without mutating the original database.",
        });
      }

      if (
        profile.isDefault &&
        shouldMigrateLegacyT3State({
          stateDir: config.stateDir,
          baseDir: config.baseDir,
          hasExplicitStateDir: resolvedExplicitStateDir !== undefined,
          devUrl: config.devUrl,
        })
      ) {
        const result = yield* migrateLegacyT3StateIfNeeded({
          targetStateDir: config.stateDir,
        }).pipe(
          Effect.catch((cause) =>
            Effect.gen(function* () {
              yield* Effect.logError(
                "failed to copy legacy T3 state into F5 state directory; continuing with empty F5 state",
                { cause },
              );
              yield* writeLegacyStateMigrationFailureSentinel({
                targetStateDir: config.stateDir,
                cause,
              }).pipe(
                Effect.catch((sentinelCause) =>
                  Effect.logWarning("failed to write legacy migration failure sentinel", {
                    cause: sentinelCause,
                  }),
                ),
              );
              return { status: "skipped", reason: "previous-failure" } as const;
            }),
          ),
        );
        if (result.status === "migrated") {
          yield* Effect.logInfo("copied legacy T3 state into F5 state directory", {
            legacyStateDir: result.legacyStateDir,
            targetStateDir: result.targetStateDir,
          });
        } else if (result.reason === "previous-failure") {
          yield* Effect.logWarning("legacy T3 state migration was skipped after a prior failure", {
            targetStateDir: config.stateDir,
          });
        }
      }

      yield* ensurePrivateStateRoot(config.stateDir).pipe(
        Effect.mapError(
          (cause) =>
            new StartupError({
              message: "Failed to secure the profile state directory. " + cause.message,
              cause,
            }),
        ),
      );
      const restoreResult = yield* Effect.tryPromise({
        try: () => applyPendingRestore(config),
        catch: (cause) =>
          new StartupError({
            message: `Failed to apply staged restore: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
      if (restoreResult.status === "applied") {
        yield* Effect.logInfo("applied staged F5 restore", {
          restoreId: restoreResult.restoreId,
          rollbackDir: restoreResult.rollbackDir,
        });
      }

      yield* ensureStateDirectories(config).pipe(
        Effect.mapError(
          (cause) => new StartupError({ message: "Failed to create state directories", cause }),
        ),
      );
      const githubSecrets = yield* makeServerSecretStore.pipe(
        Effect.provideService(ServerConfig, config),
        Effect.mapError(
          (cause) => new StartupError({ message: "Failed to open GitHub credentials", cause }),
        ),
      );
      const githubFailure = yield* Effect.promise(() =>
        new ProfileGithubAccount(githubSecrets, fetch, config).initialize(),
      );
      if (githubFailure)
        yield* Effect.logWarning(
          "Profile GitHub authentication is unavailable; reconnect in Settings > Integrations.",
          { cause: githubFailure },
        );
      if (startupErrorPath)
        yield* Effect.promise(() => ProfileFS.unlink(startupErrorPath!).catch(() => {}));
      const environmentId = yield* Effect.tryPromise({
        try: () => readOrCreateEnvironmentId(config.stateDir),
        catch: (cause) =>
          new StartupError({ message: "Failed to load the F5 environment id.", cause }),
      });
      const generatedToken = authTokenGenerated
        ? yield* Effect.tryPromise({
            try: () => readOrCreateWebAuthToken(config.stateDir),
            catch: () =>
              new StartupError({ message: "Failed to load the F5 web authentication credential." }),
          })
        : undefined;
      return { ...config, authToken: generatedToken ?? config.authToken, environmentId };
    }).pipe(
      Effect.tapError((error) =>
        Effect.promise(async () => {
          process.exitCode = 78;
          if (startupErrorPath)
            await ProfileFS.writeFile(
              startupErrorPath,
              JSON.stringify({ message: String(error), at: new Date().toISOString() }),
            ).catch(() => {});
        }),
      ),
      Effect.withSpan("server.startup.config.resolve", {
        attributes: {
          "startup.phase": "config.resolve",
        },
      }),
    ),
  );
};

const isTestRuntime = () => process.env.NODE_ENV === "test" || process.env.VITEST === "true";

const CliRuntimeLayerLive = Layer.empty.pipe(
  Layer.provideMerge(makeServerRuntimeServicesLayer()),
  Layer.provideMerge(makeServerProviderLayer()),
  Layer.provideMerge(SqlitePersistence.layerConfig),
  Layer.provideMerge(ServerLoggerLive),
);

const CliRuntimeLayerTest = Layer.empty as unknown as typeof CliRuntimeLayerLive;

const makeCliRuntimeLayer = (): typeof CliRuntimeLayerLive =>
  isTestRuntime() ? CliRuntimeLayerTest : CliRuntimeLayerLive;

const LayerLive = (input: CliInput) =>
  makeCliRuntimeLayer().pipe(
    Layer.provideMerge(ServerConfigLive(input)),
    Layer.provideMerge(ServerShutdownLive),
  );

const isWildcardHost = (host: string | undefined): boolean =>
  host === "0.0.0.0" || host === "::" || host === "[::]";

export { isLoopbackHost };

const formatHostForUrl = (host: string): string =>
  host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

/**
 * F5 no longer has product analytics. Older builds could leave a random
 * telemetry id and a heartbeat lock behind; remove them best-effort.
 */
export const retiredTelemetryFiles = (
  config: Pick<ServerConfigShape, "stateDir" | "profilesRoot">,
): ReadonlyArray<string> => [
  NodePath.join(config.stateDir, "anonymous-id"),
  ...(config.profilesRoot
    ? ["", "-wal", "-shm", "-journal"].map((suffix) =>
        NodePath.join(config.profilesRoot!, "locks", `telemetry-heartbeat.lock.sqlite${suffix}`),
      )
    : []),
];

export const removeRetiredTelemetryFiles = (
  config: Pick<ServerConfigShape, "stateDir" | "profilesRoot">,
) =>
  Effect.promise(() =>
    Promise.allSettled(
      retiredTelemetryFiles(config).map((file) => ProfileFS.rm(file, { force: true })),
    ),
  ).pipe(Effect.asVoid);

const makeServerProgram = (input: CliInput) =>
  Effect.gen(function* () {
    const { start, stopSignal } = yield* Server;
    const openDeps = yield* Open;

    const config = yield* withStartupPhaseTiming("config.resolve", ServerConfig.asEffect());
    if (config.mode === "desktop" && !isTestRuntime()) {
      // A dead launcher shuts down through the signal path, which runs finalizers and exits.
      // Windows keeps an orphan's parent PID, so only the pipes can tell there.
      yield* Effect.sync(() =>
        shutdownOnLauncherLoss({
          streams: [process.stdout, process.stderr],
          watchParent: process.platform !== "win32",
        }),
      );
    }
    const threadOpenTimings = resolveAliasedBooleanEnv(
      THREAD_OPEN_TIMINGS_ENV.primary,
      THREAD_OPEN_TIMINGS_ENV.legacy,
    );
    const projectionTimings = resolveAliasedBooleanEnv(
      PROJECTION_TIMINGS_ENV.primary,
      PROJECTION_TIMINGS_ENV.legacy,
    );
    yield* Effect.logInfo("server instrumentation flags", {
      threadOpenTimingsEnv: threadOpenTimings.raw,
      threadOpenTimingsEnabled: threadOpenTimings.enabled,
      projectionTimingsEnv: projectionTimings.raw,
      projectionTimingsEnabled: projectionTimings.enabled,
    });

    if (!config.devUrl && !config.staticDir) {
      yield* Effect.logWarning(
        "web bundle missing and no VITE_DEV_SERVER_URL; web UI unavailable",
        {
          hint: "Run `bun run --cwd apps/web build` or set VITE_DEV_SERVER_URL for dev mode.",
        },
      );
    }

    if (!isLoopbackHost(config.host)) {
      yield* Effect.logWarning("remote binding has no built-in TLS termination", {
        host: config.host,
        hint:
          "Use an HTTPS/WSS reverse proxy or an encrypted private network such as Tailscale; " +
          "direct HTTP/WS sends authentication credentials in cleartext.",
      });
    }

    const listener = yield* withStartupPhaseTiming("server.start", start);
    const address = listener.address();
    const port = address && typeof address !== "string" ? address.port : config.port;
    if (config.authTokenGenerated && config.host) {
      const addressFile = webAuthAddressPath(config.stateDir);
      yield* Effect.acquireRelease(
        Effect.tryPromise(() => atomicJson(addressFile, { host: config.host, port })),
        () => Effect.promise(() => ProfileFS.rm(addressFile, { force: true }).catch(() => {})),
      ).pipe(Effect.catch(() => Effect.logWarning("F5 could not save the local sign-in address.")));
    }
    // Detached gh/git helpers would otherwise outlive the backend.
    yield* registerShutdown("helper-processes", "producers", (deadline) =>
      Effect.promise(() => terminateRunningProcesses(deadline)),
    );
    const shutdown = yield* ServerShutdown;
    // This finalizer runs before the runtime layers release their resources.
    yield* Effect.addFinalizer(() => Effect.promise(() => shutdown.run()));
    if (!isTestRuntime()) {
      yield* Effect.forkChild(removeRetiredTelemetryFiles(config));
    }

    const localUrl = `http://localhost:${port}`;
    const bindUrl =
      config.host && !isWildcardHost(config.host)
        ? `http://${formatHostForUrl(config.host)}:${port}`
        : localUrl;
    const { authToken, devUrl, secretStoreKey: _secretStoreKey, ...safeConfig } = config;
    yield* Effect.logInfo("F5 running", {
      ...safeConfig,
      devUrl: devUrl?.origin,
      authEnabled: Boolean(authToken),
    });

    if (config.mode === "web") {
      const target = new URL(config.devUrl?.href ?? config.externalOrigin ?? bindUrl);
      if (config.authTokenGenerated && config.noBrowser && !process.stdout.isTTY) {
        process.stdout.write("Run f5 web-url for a sign-in link.\n");
      } else if (!config.noBrowser || (config.authTokenGenerated && process.stdout.isTTY)) {
        const code = listener[ISSUE_WEB_LAUNCH_CODE]?.();
        if (code) target.hash = `launch=${code}`;
        const opened =
          !config.noBrowser &&
          (!config.authToken || code !== undefined) &&
          (yield* openDeps.openBrowser(target.href).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
            Effect.withTracerEnabled(false),
          ));
        if (!opened) {
          if (process.stdout.isTTY && (!config.authToken || code)) {
            process.stdout.write(target.href + "\n");
          } else if (config.authTokenGenerated) {
            process.stdout.write("Run f5 web-url for a sign-in link.\n");
          }
        }
      }
    }

    return yield* stopSignal;
  }).pipe(Effect.withSpan("server.startup"), Effect.provide(LayerLive(input)));

/**
 * These flags mirrors the environment variables and the config shape.
 */

const modeFlag = Flag.choice("mode", ["web", "desktop"]).pipe(
  Flag.withDescription("Runtime mode. `desktop` keeps loopback defaults unless overridden."),
  Flag.optional,
);
const portFlag = Flag.integer("port").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  Flag.withDescription("Port for the HTTP/WebSocket server."),
  Flag.optional,
);
const hostFlag = Flag.string("host").pipe(
  Flag.withDescription("Host/interface to bind (for example 127.0.0.1, 0.0.0.0, or a Tailnet IP)."),
  Flag.optional,
);
const t3HomeFlag = Flag.string("home-dir").pipe(
  Flag.withDescription("Base directory for all F5 data (equivalent to F5_HOME/T3CODE_HOME)."),
  Flag.optional,
);
const stateDirFlag = Flag.string("state-dir").pipe(
  Flag.withDescription("State directory path (equivalent to F5_STATE_DIR/T3CODE_STATE_DIR)."),
  Flag.optional,
);
const devUrlFlag = Flag.string("dev-url").pipe(
  Flag.withSchema(Schema.URLFromString),
  Flag.withDescription("Dev web URL to proxy/redirect to (equivalent to VITE_DEV_SERVER_URL)."),
  Flag.optional,
);
const noBrowserFlag = Flag.boolean("no-browser").pipe(
  Flag.withAlias("no-open"),
  Flag.withDescription("Disable automatic browser opening."),
  Flag.optional,
);
const authTokenFlag = Flag.string("auth-token").pipe(
  Flag.withDescription("Auth token required for remote HTTP and WebSocket access."),
  Flag.withAlias("token"),
  Flag.optional,
);
const trustedProxiesFlag = Flag.string("trusted-proxy").pipe(
  Flag.withDescription(
    "Comma-separated addresses or CIDR ranges of reverse proxies whose X-Forwarded-For names the client, and whose X-Forwarded-Proto is honored when they are on another host (equivalent to F5_TRUSTED_PROXIES).",
  ),
  Flag.optional,
);
const autoBootstrapProjectFromCwdFlag = Flag.boolean("auto-bootstrap-project-from-cwd").pipe(
  Flag.withDescription(
    "Create a project for the current working directory on startup when missing.",
  ),
  Flag.optional,
);
const logWebSocketEventsFlag = Flag.boolean("log-websocket-events").pipe(
  Flag.withDescription(
    "Emit server-side logs for outbound WebSocket push traffic (equivalent to T3CODE_LOG_WS_EVENTS).",
  ),
  Flag.withAlias("log-ws-events"),
  Flag.optional,
);

const t3Base = Command.make("t3", {
  mode: modeFlag,
  port: portFlag,
  host: hostFlag,
  t3Home: t3HomeFlag,
  stateDir: stateDirFlag,
  profile: Flag.string("profile").pipe(
    Flag.withDescription("Profile slug or id (equivalent to F5_PROFILE)."),
    Flag.optional,
  ),
  devUrl: devUrlFlag,
  noBrowser: noBrowserFlag,
  authToken: authTokenFlag,
  insecureNoAuth: Flag.boolean("insecure-no-auth").pipe(Flag.optional),
  externalOrigin: Flag.string("external-origin").pipe(
    Flag.withSchema(Schema.URLFromString),
    Flag.optional,
  ),
  authTokenFile: Flag.string("auth-token-file").pipe(
    Flag.withDescription(
      "Read the server auth token from an absolute path to a private 0600 file.",
    ),
    Flag.optional,
  ),
  localSocket: Flag.string("local-socket").pipe(
    Flag.withDescription("Listen on an additional Unix socket in a private directory."),
    Flag.optional,
  ),
  quietNetwork: Flag.boolean("quiet-network").pipe(
    Flag.withDescription("Disable automatic server network requests."),
    Flag.optional,
  ),
  trustedProxies: trustedProxiesFlag,
  autoBootstrapProjectFromCwd: autoBootstrapProjectFromCwdFlag,
  logWebSocketEvents: logWebSocketEventsFlag,
});

/** Shared profile selection for local clients; never starts a server or takes its lock. */
const resolveCliProfileContext = Effect.gen(function* () {
  const parent = yield* t3Base;
  const path = yield* Path.Path;
  const explicitStateDir =
    optionStringToTrimmedUndefined(parent.stateDir) ??
    trimToUndefined(process.env.F5_STATE_DIR) ??
    trimToUndefined(process.env.T3CODE_STATE_DIR);
  const resolvedStateDir =
    explicitStateDir !== undefined ? yield* resolveStateDir(explicitStateDir) : undefined;
  const baseDir =
    resolvedStateDir !== undefined
      ? path.dirname(resolvedStateDir)
      : yield* resolveBaseDir(
          optionStringToTrimmedUndefined(parent.t3Home) ??
            trimToUndefined(process.env.F5_HOME) ??
            trimToUndefined(process.env.T3CODE_HOME),
        );
  const development = Option.isSome(parent.devUrl) || Boolean(process.env.VITE_DEV_SERVER_URL);
  const defaultStateDir = resolvedStateDir ?? path.join(baseDir, development ? "dev" : "userdata");
  const profileRef =
    optionStringToTrimmedUndefined(parent.profile) ?? trimToUndefined(process.env.F5_PROFILE);
  const registryStore = new ProfileRegistryStore(defaultStateDir);
  const read = yield* Effect.promise(() => registryStore.read());
  const records = read.ok ? read.registry.profiles : [fallbackDefaultProfile(defaultStateDir)];
  const profile =
    records.find((record) => record.slug === (profileRef ?? "default")) ??
    records.find((record) => record.id === profileRef);
  if (!profile) {
    return yield* new StartupError({ message: `Unknown F5 profile '${profileRef}'.` });
  }
  const vmRefusal = hostExecutionRefusal(profile);
  if (vmRefusal) return yield* new StartupError({ message: vmRefusal });
  return {
    parent,
    baseDir,
    defaultStateDir,
    registryStore,
    profile,
    stateDir: profileStateDir(defaultStateDir, profile),
  };
});

const resolveCliProfileStateDir = resolveCliProfileContext.pipe(Effect.map((ctx) => ctx.stateDir));

async function requestWebLaunchCode(base: string, token: string): Promise<string> {
  const endpoint = new URL("/auth/launch-code", base);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: "Bearer " + webLaunchBearer(token, endpoint.host) },
    redirect: "error",
    signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("The running F5 server declined the launch code request.");
  }
  const result = (await response.json()) as { launchCode?: unknown };
  if (typeof result.launchCode !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(result.launchCode))
    throw new Error("The running F5 server returned an invalid launch code.");
  return result.launchCode;
}

const webUrlCommand = Command.make("web-url", {}).pipe(
  Command.withDescription("Print a single-use sign-in link for the running local web server."),
  Command.withHandler(() =>
    Effect.gen(function* () {
      const { stateDir, profile, parent } = yield* resolveCliProfileContext;
      const env = yield* CliEnvConfig;
      const address = yield* Effect.promise(() => readWebAuthAddress(stateDir).catch(() => null));
      const host = Option.getOrUndefined(parent.host) ?? env.host ?? address?.host ?? "127.0.0.1";
      if (!isLoopbackHost(host))
        return yield* new StartupError({ message: "web-url requires a loopback web server." });
      const port = Option.getOrUndefined(parent.port) ?? env.port ?? address?.port ?? profile.port;
      const base = `http://${formatHostForUrl(host)}:${port}`;
      const target = new URL(
        Option.getOrUndefined(parent.devUrl)?.href ??
          env.devUrl?.href ??
          Option.getOrUndefined(parent.externalOrigin)?.origin ??
          env.externalOrigin?.origin ??
          base,
      );
      const configuredToken = yield* resolveConfiguredAuthToken(
        Option.getOrUndefined(parent.authToken),
        Option.getOrUndefined(parent.authTokenFile),
        env.authToken,
      );
      const code = yield* Effect.tryPromise({
        try: async () => {
          const token = configuredToken ?? (await readWebAuthToken(stateDir));
          return requestWebLaunchCode(base, token);
        },
        catch: () =>
          new StartupError({
            message:
              "Could not get a sign-in link. Check that the local web server is running with the same profile and port.",
          }),
      });
      target.hash = `launch=${code}`;
      process.stdout.write(target.href + "\n");
    }),
  ),
);

const agentBridgeStdioCommand = Command.make("agent-bridge-stdio", {}).pipe(
  Command.withDescription("Connect an MCP client over STDIO to this profile's F5 Agent Bridge."),
  Command.withHandler(() =>
    Effect.gen(function* () {
      const stateDir = yield* resolveCliProfileStateDir;
      yield* Effect.promise(() =>
        runAgentBridgeStdio({
          credentialsPath: agentBridgeLocalCredentialsPath(stateDir),
          input: process.stdin,
          output: process.stdout,
        }),
      );
    }).pipe(
      Effect.catchTag("StartupError", (error) =>
        Effect.sync(() => {
          process.stderr.write(error.message + "\n");
          process.exitCode = 1;
        }),
      ),
    ),
  ),
);

/** Started by F5 itself for agents that only speak stdio MCP; not for users. */
const mcpSessionStdioCommand = Command.make("mcp-session-stdio", {}).pipe(
  Command.withDescription("Internal: serve an F5 session's MCP tools over STDIO."),
  Command.withHandler(() =>
    Effect.promise(() => runMcpSessionStdio({ input: process.stdin, output: process.stdout })),
  ),
);

const resolveProfileLogsDir = Effect.gen(function* () {
  const parent = yield* t3Base;
  const path = yield* Path.Path;
  const explicit =
    optionStringToTrimmedUndefined(parent.stateDir) ??
    trimToUndefined(process.env.F5_STATE_DIR) ??
    trimToUndefined(process.env.T3CODE_STATE_DIR);
  const base = explicit
    ? path.dirname(yield* resolveStateDir(explicit))
    : yield* resolveBaseDir(
        optionStringToTrimmedUndefined(parent.t3Home) ??
          trimToUndefined(process.env.F5_HOME) ??
          trimToUndefined(process.env.T3CODE_HOME),
      );
  const state = explicit ? yield* resolveStateDir(explicit) : path.join(base, "userdata");
  const registry = yield* Effect.promise(() => new ProfileRegistryStore(state).read());
  const profiles = registry.ok ? registry.registry.profiles : [fallbackDefaultProfile(state)];
  const reference =
    optionStringToTrimmedUndefined(parent.profile) ??
    trimToUndefined(process.env.F5_PROFILE) ??
    "default";
  const profile = profiles.find((entry) => entry.slug === reference || entry.id === reference);
  if (!profile) return yield* new StartupError({ message: "Unknown F5 profile." });
  const paths = yield* deriveServerPaths({ baseDir: base, defaultStateDir: state, profile });
  return paths.logsDir;
});

const traceSummarizeCommand = Command.make("summarize", {
  file: Flag.string("file").pipe(Flag.optional),
}).pipe(
  Command.withDescription("Summarize a trace file without loading it into memory."),
  Command.withHandler(({ file }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const filename = Option.isSome(file)
        ? file.value
        : path.join(yield* resolveProfileLogsDir, "observability", "traces.ndjson");
      const summary = yield* Effect.tryPromise({
        try: () => summarizeTraceFile(filename),
        catch: () => new StartupError({ message: "The trace file could not be read." }),
      });
      process.stdout.write(
        `${summary.records} spans; ${summary.errors} failures; ${summary.stalls} event-loop stalls; ${summary.malformed} malformed lines\n`,
      );
      for (const span of summary.slowest)
        process.stdout.write(`${span.durationMs.toFixed(2)} ms  ${span.name}\n`);
    }),
  ),
);
const traceCommand = Command.make("trace", {}).pipe(
  Command.withSubcommands([traceSummarizeCommand]),
);
const perfReportCommand = Command.make("report", {
  file: Flag.string("file").pipe(Flag.optional),
  since: Flag.string("since").pipe(Flag.withDefault("24h")),
}).pipe(
  Command.withDescription("Summarize resource history for an F5 profile."),
  Command.withHandler(({ file, since }) =>
    Effect.gen(function* () {
      const filename = Option.isSome(file)
        ? file.value
        : resourceLogPath(yield* resolveProfileLogsDir);
      const report = yield* Effect.tryPromise({
        try: () => summarizeResourceHistory(filename, parseReportSince(since)),
        catch: (error) =>
          new StartupError({
            message: error instanceof Error ? error.message : "Resource history could not be read.",
          }),
      });
      process.stdout.write(report);
    }),
  ),
);
const perfCommand = Command.make("perf", {}).pipe(Command.withSubcommands([perfReportCommand]));
const appCommand = Command.make("app", {
  path: Argument.string("path").pipe(Argument.optional),
}).pipe(
  Command.withDescription("Open a project in the running F5 desktop app."),
  Command.withHandler(({ path: directory }) =>
    Effect.gen(function* () {
      const parent = yield* t3Base;
      const base = yield* resolveBaseDir(
        optionStringToTrimmedUndefined(parent.t3Home) ??
          process.env.F5_HOME ??
          process.env.T3CODE_HOME,
      );
      const state =
        optionStringToTrimmedUndefined(parent.stateDir) ??
        process.env.F5_STATE_DIR ??
        process.env.T3CODE_STATE_DIR;
      const stateDir = state
        ? yield* resolveStateDir(state)
        : (yield* Path.Path).join(base, "userdata");
      yield* Effect.tryPromise({
        try: () =>
          openInDesktopApp(
            stateDir,
            Option.getOrElse(directory, () => process.cwd()),
          ),
        catch: (error) =>
          new StartupError({
            message: error instanceof Error ? error.message : "Cannot reach the desktop app.",
          }),
      });
    }),
  ),
);

async function writeSupportBundleSafely(
  bundlePath: string,
  stateDir: string,
  contents: string,
): Promise<void> {
  const resolvedBundle = NodePath.resolve(bundlePath);
  const resolvedState = NodePath.resolve(stateDir);
  const isInside = (target: string, dir: string): boolean => {
    const rel = NodePath.relative(dir, target);
    return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
  };
  if (isInside(resolvedBundle, resolvedState)) {
    throw new Error("Refusing to write a support bundle inside the F5 state directory.");
  }
  const parentDir = NodePath.dirname(resolvedBundle);
  const [canonicalParent, canonicalState] = await Promise.all([
    ProfileFS.realpath(parentDir).catch(() => parentDir),
    ProfileFS.realpath(resolvedState).catch(() => resolvedState),
  ]);
  if (isInside(NodePath.join(canonicalParent, NodePath.basename(resolvedBundle)), canonicalState)) {
    throw new Error("Refusing to write a support bundle inside the F5 state directory.");
  }
  try {
    await ProfileFS.lstat(resolvedBundle);
    throw new Error(
      `Destination '${bundlePath}' already exists; choose a new file path instead of overwriting.`,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  await ProfileFS.writeFile(resolvedBundle, contents, {
    mode: 0o600,
    flag: "wx",
  });
}

const doctorCommand = Command.make("doctor", {
  json: Flag.boolean("json").pipe(
    Flag.withDescription("Emit the diagnostic report as machine-readable JSON."),
    Flag.withDefault(false),
  ),
  bundle: Flag.string("bundle").pipe(
    Flag.withDescription("Write a redacted JSON support bundle to a new file path."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Inspect F5 environment, SQLite health, provider CLIs, and storage without modifying state.",
  ),
  Command.withHandler(({ json, bundle }) =>
    Effect.gen(function* () {
      const { parent, baseDir, defaultStateDir, registryStore, profile } =
        yield* resolveCliProfileContext;
      const paths = yield* deriveServerPaths({ baseDir, defaultStateDir, profile });
      const host =
        optionStringToTrimmedUndefined(parent.host) ??
        trimToUndefined(process.env.F5_HOST) ??
        trimToUndefined(process.env.T3CODE_HOST) ??
        "127.0.0.1";
      const portRaw =
        Option.getOrUndefined(parent.port) ??
        (() => {
          const raw =
            trimToUndefined(process.env.F5_PORT) ?? trimToUndefined(process.env.T3CODE_PORT);
          const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
          return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
        })() ??
        profile.port ??
        DEFAULT_PORT;
      const authToken =
        optionStringToTrimmedUndefined(parent.authToken) ??
        trimToUndefined(process.env.F5_AUTH_TOKEN) ??
        trimToUndefined(process.env.T3CODE_AUTH_TOKEN);
      const trustedProxiesRaw =
        optionStringToTrimmedUndefined(parent.trustedProxies) ??
        trimToUndefined(process.env.F5_TRUSTED_PROXIES) ??
        trimToUndefined(process.env.T3CODE_TRUSTED_PROXIES) ??
        "";
      const trustedProxyCount = trustedProxiesRaw
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0).length;

      const report = yield* Effect.promise(() =>
        runDoctorDiagnostics({
          mode: "cli",
          stateDir: paths.stateDir,
          dbPath: paths.dbPath,
          worktreesDir: paths.worktreesDir,
          logsDir: paths.logsDir,
          attachmentsDir: paths.attachmentsDir,
          profilesRoot: registryStore.root,
          profileSlug: profile.slug,
          profileName: profile.name,
          isDefaultProfile: profile.isDefault,
          host,
          port: portRaw,
          authEnabled: Boolean(authToken),
          trustedProxyCount,
          remoteEnvironmentChecks: () => cliRemoteEnvironmentChecks(paths.stateDir),
        }),
      );
      const bundlePath = optionStringToTrimmedUndefined(bundle);
      if (bundlePath) {
        const remoteEnvironments = yield* Effect.promise(() =>
          readRemoteEnvironmentDiagnostics(paths.stateDir),
        );
        const payload = buildRedactedSupportBundle({
          report,
          ...(remoteEnvironments ? { remoteEnvironments } : {}),
        });
        yield* Effect.tryPromise({
          try: () =>
            writeSupportBundleSafely(
              bundlePath,
              paths.stateDir,
              `${JSON.stringify(payload, null, 2)}\n`,
            ),
          catch: (cause) =>
            new StartupError({
              message: `Failed to write support bundle to '${bundlePath}': ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        });
      }
      if (json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(formatDoctorReportText(report));
        if (bundlePath) {
          process.stdout.write(`Support bundle written to ${bundlePath}\n`);
        }
      }
      if (report.overallStatus === "error") {
        process.exitCode = 1;
      }
    }).pipe(
      Effect.catchTag("StartupError", (error) =>
        Effect.sync(() => {
          process.stderr.write(`${error.message}\n`);
          process.exitCode = 1;
        }),
      ),
    ),
  ),
);

export const t3Cli = t3Base.pipe(
  Command.withDescription("Run the F5 server."),
  Command.withHandler((input) => Effect.scoped(makeServerProgram(input))),
  Command.withSubcommands([
    webUrlCommand,
    agentBridgeStdioCommand,
    mcpSessionStdioCommand,
    makeThreadCommand(resolveCliProfileStateDir),
    traceCommand,
    perfCommand,
    appCommand,
    doctorCommand,
  ]),
);
