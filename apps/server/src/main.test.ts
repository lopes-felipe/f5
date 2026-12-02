import { ProfileRegistryStore } from "./profiles/ProfileRegistryStore";
import { acquireInstanceLock } from "./profiles/InstanceLock";
import * as Http from "node:http";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Logger, Tracer } from "effect";
import * as Command from "effect/unstable/cli/Command";
import { FetchHttpClient } from "effect/unstable/http";
import { afterAll, beforeEach, afterEach } from "vitest";
afterEach(() => {
  process.exitCode = undefined;
});
import { NetService } from "@t3tools/shared/Net";
import { legacyT3BaseDir, legacyT3UserdataStateDir } from "@t3tools/shared/appStatePaths";
import { startDesktopAppControl } from "@t3tools/shared/desktopAppControl";

import { CliConfig, removeRetiredTelemetryFiles, t3Cli, type CliConfigShape } from "./main";
import { ServerConfig, type ServerConfigShape } from "./config";
import { LEGACY_STATE_MIGRATION_FAILURE_SENTINEL } from "./legacyStateMigration";
import { withHomeSandbox } from "./testing/homeSandbox.ts";
import { Open, OpenError, type OpenShape } from "./open";
import { spanToTraceRecord, type EffectTraceRecord } from "./observability/TraceRecord.ts";
import { ISSUE_WEB_LAUNCH_CODE, Server, type ServerShape } from "./wsServer";

// These tests apply real Windows ACLs, including cold PowerShell startup.
if (process.platform === "win32") vi.setConfig({ testTimeout: 60_000 });
// State directories must pass that private-ACL check. A literal /tmp resolves to the
// drive root on Windows and inherits its broad ACLs; the user's temp directory does not.
const TMP = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-main-test-"));
const tmp = (name: string) => Path.join(TMP, name);
afterAll(() => FS.rmSync(TMP, { recursive: true, force: true }));

const start = vi.fn(() => undefined);
const stop = vi.fn(() => undefined);
let resolvedConfig: ServerConfigShape | null = null;
const serverStart = Effect.gen(function* () {
  resolvedConfig = yield* ServerConfig;
  start();
  return {
    address: () => ({
      address: resolvedConfig?.host ?? "127.0.0.1",
      family: "IPv4",
      port: resolvedConfig?.port ?? 0,
    }),
    [ISSUE_WEB_LAUNCH_CODE]: () => "launch-code-private-fixture",
  } as unknown as Http.Server & {
    [ISSUE_WEB_LAUNCH_CODE]: () => string;
  };
});
const findAvailablePort = vi.fn((preferred: number) => Effect.succeed(preferred));

// Shared service layer used by this CLI test suite.
const testLayer = Layer.mergeAll(
  Layer.succeed(CliConfig, {
    cwd: "/tmp/t3-test-workspace",
    fixPath: Effect.void,
    resolveStaticDir: Effect.undefined,
  } satisfies CliConfigShape),
  Layer.succeed(NetService, {
    canListenOnHost: () => Effect.succeed(true),
    isPortAvailableOnLoopback: () => Effect.succeed(true),
    reserveLoopbackPort: () => Effect.succeed(0),
    findAvailablePort,
  }),
  Layer.succeed(Server, {
    start: serverStart,
    stopSignal: Effect.sync(() => stop()),
  } satisfies ServerShape),
  Layer.succeed(Open, {
    openBrowser: (_target: string) => Effect.void,
    openInEditor: () => Effect.void,
    revealInFileManager: () => Effect.void,
  } satisfies OpenShape),
  FetchHttpClient.layer,
  NodeServices.layer,
);

const runCli = (
  args: ReadonlyArray<string>,
  env: Record<string, string> = { T3CODE_NO_BROWSER: "true" },
  options: { readonly injectDefaultStateDir?: boolean } = {},
) => {
  const uniqueStateDir = tmp(
    `t3-cli-state-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
  );
  const baseEnv =
    options.injectDefaultStateDir === false
      ? {}
      : {
          T3CODE_STATE_DIR: uniqueStateDir,
        };
  return Command.runWith(t3Cli, { version: "0.0.0-test" })(args).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            ...baseEnv,
            ...env,
          },
        }),
      ),
    ),
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  resolvedConfig = null;
  start.mockImplementation(() => undefined);
  stop.mockImplementation(() => undefined);
  findAvailablePort.mockImplementation((preferred: number) => Effect.succeed(preferred));
});

it.layer(testLayer)("server CLI command", (it) => {
  it.effect("opens a project through app without starting the server", () =>
    Effect.gen(function* () {
      const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-cli-app-"));
      const opened: string[] = [];
      const close = yield* Effect.promise(() =>
        startDesktopAppControl(root, async (request) => {
          opened.push(request.path);
        }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await close();
          FS.rmSync(root, { recursive: true, force: true });
        }),
      );
      yield* runCli(["--state-dir", root, "app", root]);
      assert.deepEqual(opened, [FS.realpathSync.native(root)]);
      assert.equal(start.mock.calls.length, 0);
    }),
  );
  it.effect("parses all CLI flags and wires scoped start/stop", () =>
    Effect.gen(function* () {
      yield* runCli([
        "--mode",
        "desktop",
        "--port",
        "4010",
        "--host",
        "0.0.0.0",
        "--state-dir",
        tmp("t3-cli-state"),
        "--dev-url",
        "http://127.0.0.1:5173",
        "--no-browser",
        "--auth-token",
        "auth-secret-auth-secret-auth-secret",
      ]);

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.mode, "desktop");
      assert.equal(resolvedConfig?.port, 4010);
      assert.equal(resolvedConfig?.host, "0.0.0.0");
      assert.equal(resolvedConfig?.stateDir, Path.resolve(TMP, "t3-cli-state"));
      assert.equal(resolvedConfig?.devUrl?.toString(), "http://127.0.0.1:5173/");
      assert.equal(resolvedConfig?.noBrowser, true);
      assert.equal(resolvedConfig?.authToken, "auth-secret-auth-secret-auth-secret");
      assert.equal(resolvedConfig?.autoBootstrapProjectFromCwd, false);
      assert.equal(resolvedConfig?.logWebSocketEvents, true);
      assert.equal(resolvedConfig?.observabilityEnabled, false);
      assert.equal(resolvedConfig?.acpHardeningEnabled, false);
      assert.equal(stop.mock.calls.length, 1);
    }),
  );

  for (const scenario of [
    {
      name: "launch token",
      args: ["--auth-token", "startup-token-private-fixture"],
      secrets: ["startup-token-private-fixture", "launch-code-private-fixture"],
    },
    {
      name: "development URL credentials",
      args: [
        "--dev-url",
        "https://private-user:private-password@localhost:5173/?key=private-query#private-fragment",
      ],
      secrets: ["private-user", "private-password", "private-query", "private-fragment"],
    },
  ]) {
    it.effect(`keeps ${scenario.name} out of startup logs and failed-launch traces`, () => {
      const messages: unknown[] = [];
      const records: EffectTraceRecord[] = [];
      let opened = "";
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            records.push(spanToTraceRecord(span));
          };
          return span;
        },
      });
      return Effect.gen(function* () {
        yield* runCli(scenario.args, {}).pipe(
          Effect.provideService(Open, {
            openBrowser: (target) =>
              Effect.gen(function* () {
                opened = target;
                yield* Effect.annotateCurrentSpan({ "browser.target": target });
                return yield* new OpenError({
                  message: `launcher rejected ${target}`,
                  cause: new Error(`spawn opener ${target}`),
                });
              }).pipe(Effect.withSpan("private-browser-attempt")),
            openInEditor: () => Effect.void,
            revealInFileManager: () => Effect.void,
          }),
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provide(
            Logger.layer(
              [Logger.make(({ message }) => messages.push(message)), Logger.tracerLogger],
              { mergeWithExisting: false },
            ),
          ),
        );
        assert.ok(messages.length > 0);
        assert.ok(records.some((record) => record.name === "server.startup"));
        assert.isFalse(records.some((record) => record.name === "private-browser-attempt"));
        const exported = JSON.stringify({ messages, records });
        assert.include(opened, "#launch=launch-code-private-fixture");
        assert.notInclude(opened, "startup-token-private-fixture");
        for (const secret of scenario.secrets) {
          assert.notInclude(exported, secret);
        }
      });
    });
  }

  it.effect("supports --token as an alias for --auth-token", () =>
    Effect.gen(function* () {
      yield* runCli(["--token", "token-secret"]);

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.authToken, "token-secret");
    }),
  );

  it.effect("starts from a private token file without passing its value to a browser", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return;
      const directory = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-cli-token-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => FS.rmSync(directory, { recursive: true })),
      );
      const file = Path.join(directory, "token");
      const token = "0123456789abcdef".repeat(2);
      FS.writeFileSync(file, token, { mode: 0o600 });
      yield* runCli(
        ["--auth-token-file", file, "--local-socket", Path.join(directory, "server.sock")],
        {},
      );
      assert.equal(resolvedConfig?.authToken, token);
      assert.equal(resolvedConfig?.noBrowser, true);
      assert.equal(resolvedConfig?.localSocket, Path.join(directory, "server.sock"));
      assert.isString(resolvedConfig?.environmentId);
      assert.notInclude(Object.values(process.env), token);
    }),
  );

  it.effect("refuses conflicting auth token sources before startup", () =>
    Effect.gen(function* () {
      const file = "/unused";
      for (const [args, env] of [
        [["--auth-token-file", file, "--token", "value"], {}],
        [["--auth-token-file", file], { F5_AUTH_TOKEN: "value" }],
        [["--auth-token-file", file], { T3CODE_AUTH_TOKEN: "value" }],
      ] as const) {
        const error = yield* runCli(args, env).pipe(Effect.flip);
        assert.include(String(error), "conflicts");
      }
      assert.equal(start.mock.calls.length, 0);
    }),
  );

  it.effect("resolves quiet networking without changing the agent opt-out environment", () =>
    Effect.gen(function* () {
      const doNotTrack = process.env.DO_NOT_TRACK;
      yield* runCli(["--quiet-network"], {});
      assert.equal(resolvedConfig?.quietNetwork, true);
      assert.equal(resolvedConfig?.noBrowser, true);
      yield* runCli([], { F5_QUIET_NETWORK: "1" });
      assert.equal(resolvedConfig?.quietNetwork, true);
      assert.equal(process.env.DO_NOT_TRACK, doNotTrack);
    }),
  );

  it.effect("uses env fallbacks when flags are not provided", () =>
    Effect.gen(function* () {
      yield* runCli([], {
        T3CODE_MODE: "desktop",
        T3CODE_PORT: "4999",
        T3CODE_HOST: "100.88.10.4",
        T3CODE_STATE_DIR: tmp("t3-env-state"),
        VITE_DEV_SERVER_URL: "http://localhost:5173",
        T3CODE_NO_BROWSER: "true",
        T3CODE_AUTH_TOKEN: "env-token-env-token-env-token",
      });

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.mode, "desktop");
      assert.equal(resolvedConfig?.port, 4999);
      assert.equal(resolvedConfig?.host, "100.88.10.4");
      assert.equal(resolvedConfig?.stateDir, Path.resolve(TMP, "t3-env-state"));
      assert.equal(resolvedConfig?.devUrl?.toString(), "http://localhost:5173/");
      assert.equal(resolvedConfig?.noBrowser, true);
      assert.equal(resolvedConfig?.authToken, "env-token-env-token-env-token");
      assert.equal(resolvedConfig?.autoBootstrapProjectFromCwd, false);
      assert.equal(resolvedConfig?.logWebSocketEvents, true);
      assert.equal(resolvedConfig?.observabilityEnabled, false);
      assert.equal(findAvailablePort.mock.calls.length, 0);
    }),
  );

  it.effect("removes the auth token from its own environment once the config holds it", () =>
    Effect.gen(function* () {
      const previous = process.env.T3CODE_AUTH_TOKEN;
      process.env.T3CODE_AUTH_TOKEN = "inherited-by-every-child";
      try {
        yield* runCli(["--auth-token", "token-secret"]);

        assert.equal(resolvedConfig?.authToken, "token-secret");
        assert.isUndefined(process.env.T3CODE_AUTH_TOKEN);
      } finally {
        if (previous === undefined) delete process.env.T3CODE_AUTH_TOKEN;
        else process.env.T3CODE_AUTH_TOKEN = previous;
      }
    }),
  );

  it.effect("prefers F5_STATE_DIR over legacy T3CODE_STATE_DIR", () =>
    Effect.gen(function* () {
      yield* runCli([], {
        F5_STATE_DIR: tmp("f5-env-state"),
        T3CODE_STATE_DIR: tmp("t3-env-state"),
        T3CODE_NO_BROWSER: "true",
      });

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.stateDir, Path.resolve(TMP, "f5-env-state"));
    }),
  );

  it.effect("ignores empty F5_STATE_DIR before legacy T3CODE_STATE_DIR", () =>
    Effect.gen(function* () {
      yield* runCli(
        [],
        {
          F5_STATE_DIR: "   ",
          T3CODE_STATE_DIR: tmp("t3-env-state"),
          T3CODE_NO_BROWSER: "true",
        },
        { injectDefaultStateDir: false },
      );

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.stateDir, Path.resolve(TMP, "t3-env-state"));
    }),
  );

  it.effect("prefers CLI --state-dir over F5_STATE_DIR", () =>
    Effect.gen(function* () {
      yield* runCli(["--state-dir", tmp("cli-state")], {
        F5_STATE_DIR: tmp("f5-env-state"),
        T3CODE_NO_BROWSER: "true",
      });

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.stateDir, Path.resolve(TMP, "cli-state"));
    }),
  );

  it.effect("prefers F5_HOME over legacy T3CODE_HOME", () =>
    withHomeSandbox(
      Effect.gen(function* () {
        yield* runCli(
          [],
          {
            F5_HOME: tmp("f5-home"),
            T3CODE_HOME: tmp("t3-home"),
            T3CODE_NO_BROWSER: "true",
          },
          { injectDefaultStateDir: false },
        );

        assert.equal(start.mock.calls.length, 1);
        assert.equal(resolvedConfig?.baseDir, Path.resolve(TMP, "f5-home"));
        assert.equal(resolvedConfig?.stateDir, Path.resolve(TMP, "f5-home/userdata"));
      }),
    ),
  );

  it.effect("ignores empty F5_HOME before legacy T3CODE_HOME", () =>
    withHomeSandbox(
      Effect.gen(function* () {
        yield* runCli(
          [],
          {
            F5_HOME: "   ",
            T3CODE_HOME: tmp("t3-home"),
            T3CODE_NO_BROWSER: "true",
          },
          { injectDefaultStateDir: false },
        );

        assert.equal(start.mock.calls.length, 1);
        assert.equal(resolvedConfig?.baseDir, Path.resolve(TMP, "t3-home"));
        assert.equal(resolvedConfig?.stateDir, Path.resolve(TMP, "t3-home/userdata"));
      }),
    ),
  );

  it.effect("prefers CLI --home-dir over F5_HOME", () =>
    withHomeSandbox(
      Effect.gen(function* () {
        yield* runCli(
          ["--home-dir", tmp("cli-home")],
          {
            F5_HOME: tmp("f5-home"),
            T3CODE_NO_BROWSER: "true",
          },
          { injectDefaultStateDir: false },
        );

        assert.equal(start.mock.calls.length, 1);
        assert.equal(resolvedConfig?.baseDir, Path.resolve(TMP, "cli-home"));
        assert.equal(resolvedConfig?.stateDir, Path.resolve(TMP, "cli-home/userdata"));
      }),
    ),
  );

  it.effect("refuses to use the legacy T3 userdata directory as F5 state", () =>
    withHomeSandbox(
      Effect.gen(function* () {
        const home = OS.homedir();
        yield* runCli(
          [],
          {
            F5_HOME: legacyT3BaseDir(home),
            T3CODE_NO_BROWSER: "true",
          },
          { injectDefaultStateDir: false },
        ).pipe(Effect.catch(() => Effect.void));

        assert.equal(start.mock.calls.length, 0);
        assert.equal(stop.mock.calls.length, 0);
      }),
    ),
  );

  it.effect("skips legacy migration when an explicit state directory is configured", () =>
    withHomeSandbox(
      Effect.gen(function* () {
        const home = OS.homedir();
        const explicitStateDir = Path.join(home, "explicit-userdata");
        const legacyStateDir = legacyT3UserdataStateDir(home);
        FS.mkdirSync(legacyStateDir, { recursive: true });
        FS.writeFileSync(Path.join(legacyStateDir, "state.sqlite"), "not a sqlite database");

        yield* runCli(
          [],
          {
            F5_STATE_DIR: explicitStateDir,
            T3CODE_NO_BROWSER: "true",
          },
          { injectDefaultStateDir: false },
        );

        assert.equal(start.mock.calls.length, 1);
        assert.equal(FS.existsSync(Path.join(explicitStateDir, "state.sqlite")), false);
        assert.equal(
          FS.existsSync(Path.join(explicitStateDir, LEGACY_STATE_MIGRATION_FAILURE_SENTINEL)),
          false,
        );
      }),
    ),
  );

  it.effect("continues startup when legacy migration fails and writes a retry sentinel", () =>
    withHomeSandbox(
      Effect.gen(function* () {
        const home = OS.homedir();
        const legacyStateDir = legacyT3UserdataStateDir(home);
        FS.mkdirSync(legacyStateDir, { recursive: true });
        FS.writeFileSync(Path.join(legacyStateDir, "state.sqlite"), "not a sqlite database");

        yield* runCli(
          [],
          {
            T3CODE_NO_BROWSER: "true",
          },
          { injectDefaultStateDir: false },
        );

        assert.equal(start.mock.calls.length, 1);
        assert.equal(
          FS.existsSync(
            Path.join(home, ".f5", "userdata", LEGACY_STATE_MIGRATION_FAILURE_SENTINEL),
          ),
          true,
        );
      }),
    ),
  );

  it.effect("reads observability enablement from the environment", () =>
    Effect.gen(function* () {
      yield* runCli([], {
        T3CODE_NO_BROWSER: "true",
        T3CODE_OBSERVABILITY_ENABLED: "true",
      });

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.observabilityEnabled, true);
    }),
  );

  it.effect("reads ACP hardening enablement from the F5 environment flag", () =>
    Effect.gen(function* () {
      yield* runCli([], {
        T3CODE_NO_BROWSER: "true",
        F5_ACP_HARDENING_ENABLED: "true",
      });

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.acpHardeningEnabled, true);
    }),
  );

  it.effect("prefers --mode over T3CODE_MODE", () =>
    Effect.gen(function* () {
      findAvailablePort.mockImplementation((_preferred: number) => Effect.succeed(4666));
      yield* runCli(["--mode", "web"], {
        T3CODE_MODE: "desktop",
        T3CODE_NO_BROWSER: "true",
      });

      assert.deepStrictEqual(findAvailablePort.mock.calls, [[3773]]);
      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.mode, "web");
      assert.equal(resolvedConfig?.port, 4666);
      assert.equal(resolvedConfig?.host, "127.0.0.1");
    }),
  );

  it.effect("prefers --no-browser over T3CODE_NO_BROWSER", () =>
    Effect.gen(function* () {
      yield* runCli(["--no-browser"], {
        T3CODE_NO_BROWSER: "false",
      });

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.noBrowser, true);
    }),
  );

  it.effect("uses dynamic port discovery in web mode when port is omitted", () =>
    Effect.gen(function* () {
      findAvailablePort.mockImplementation((_preferred: number) => Effect.succeed(5444));
      yield* runCli([]);

      assert.deepStrictEqual(findAvailablePort.mock.calls, [[3773]]);
      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.port, 5444);
      assert.equal(resolvedConfig?.mode, "web");
    }),
  );

  it.effect("uses fixed localhost defaults in desktop mode", () =>
    Effect.gen(function* () {
      yield* runCli([], {
        T3CODE_MODE: "desktop",
        T3CODE_NO_BROWSER: "true",
      });

      assert.equal(findAvailablePort.mock.calls.length, 0);
      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.port, 3773);
      assert.equal(resolvedConfig?.host, "127.0.0.1");
      assert.equal(resolvedConfig?.mode, "desktop");
    }),
  );

  it.effect("allows authenticated desktop host overrides", () =>
    Effect.gen(function* () {
      yield* runCli(["--host", "0.0.0.0", "--auth-token", "secret-token-secret-token"], {
        T3CODE_MODE: "desktop",
        T3CODE_NO_BROWSER: "true",
      });

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.mode, "desktop");
      assert.equal(resolvedConfig?.host, "0.0.0.0");
    }),
  );

  it.effect("refuses non-loopback binding without authentication", () =>
    Effect.gen(function* () {
      yield* runCli(["--host", "0.0.0.0"], {
        T3CODE_NO_BROWSER: "true",
      }).pipe(Effect.catch(() => Effect.void));

      assert.equal(start.mock.calls.length, 0);
      assert.equal(stop.mock.calls.length, 0);
    }),
  );

  it.effect("refuses weak authentication tokens on non-loopback bindings", () =>
    Effect.gen(function* () {
      yield* runCli(["--host", "0.0.0.0", "--auth-token", "weak-token"], {
        T3CODE_NO_BROWSER: "true",
      }).pipe(Effect.catch(() => Effect.void));

      assert.equal(start.mock.calls.length, 0);
      assert.equal(stop.mock.calls.length, 0);
    }),
  );

  it.effect("rejects disabled web authentication with a proxy or an external origin", () =>
    Effect.gen(function* () {
      for (const flags of [
        ["--trusted-proxy", "127.0.0.1", "--external-origin", "https://f5.example"],
        ["--external-origin", "https://f5.example"],
      ]) {
        yield* runCli(["--insecure-no-auth", ...flags], { F5_NO_BROWSER: "true" }).pipe(
          Effect.catch(() => Effect.void),
        );
        assert.equal(start.mock.calls.length, 0);
      }
    }),
  );

  it.effect("reads trusted proxies from the flag or the environment and rejects bad ones", () =>
    Effect.gen(function* () {
      yield* runCli(["--trusted-proxy", "10.0.0.5, 172.16.0.0/12"], {
        T3CODE_NO_BROWSER: "true",
        F5_TRUSTED_PROXIES: "192.0.2.1",
        F5_EXTERNAL_ORIGIN: "https://f5.example",
      });
      assert.deepStrictEqual(resolvedConfig?.trustedProxies, ["10.0.0.5", "172.16.0.0/12"]);

      yield* runCli([], {
        T3CODE_NO_BROWSER: "true",
        F5_TRUSTED_PROXIES: "192.0.2.1",
        F5_EXTERNAL_ORIGIN: "https://f5.example",
      });
      assert.deepStrictEqual(resolvedConfig?.trustedProxies, ["192.0.2.1"]);

      yield* runCli([], { T3CODE_NO_BROWSER: "true" });
      assert.deepStrictEqual(resolvedConfig?.trustedProxies, []);
      assert.equal(start.mock.calls.length, 3);

      yield* runCli(["--trusted-proxy", "proxy.example"], { T3CODE_NO_BROWSER: "true" }).pipe(
        Effect.catch(() => Effect.void),
      );
      assert.equal(start.mock.calls.length, 3);
    }),
  );

  it.effect("supports CLI and env for bootstrap/log websocket toggles", () =>
    Effect.gen(function* () {
      yield* runCli(["--auto-bootstrap-project-from-cwd"], {
        T3CODE_MODE: "desktop",
        T3CODE_LOG_WS_EVENTS: "false",
        T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
        T3CODE_NO_BROWSER: "true",
      });

      assert.equal(start.mock.calls.length, 1);
      assert.equal(resolvedConfig?.autoBootstrapProjectFromCwd, true);
      assert.equal(resolvedConfig?.logWebSocketEvents, false);
    }),
  );

  it.effect("removes files left by retired telemetry and keeps the installation id", () =>
    Effect.gen(function* () {
      const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-retired-telemetry-"));
      try {
        const stateDir = Path.join(root, "userdata");
        const profilesRoot = Path.join(root, "profiles");
        FS.mkdirSync(stateDir, { recursive: true });
        FS.mkdirSync(Path.join(profilesRoot, "locks"), { recursive: true });
        FS.writeFileSync(Path.join(stateDir, "anonymous-id"), "random");
        FS.writeFileSync(Path.join(profilesRoot, "installation-id"), "install");
        for (const suffix of ["", "-wal", "-shm"])
          FS.writeFileSync(
            Path.join(profilesRoot, "locks", `telemetry-heartbeat.lock.sqlite${suffix}`),
            "",
          );

        yield* removeRetiredTelemetryFiles({ stateDir, profilesRoot });

        assert.isFalse(FS.existsSync(Path.join(stateDir, "anonymous-id")));
        assert.deepEqual(FS.readdirSync(Path.join(profilesRoot, "locks")), []);
        assert.equal(
          FS.readFileSync(Path.join(profilesRoot, "installation-id"), "utf8"),
          "install",
        );
        // Missing files and a missing profiles root are not errors.
        yield* removeRetiredTelemetryFiles({ stateDir, profilesRoot });
        yield* removeRetiredTelemetryFiles({ stateDir });
      } finally {
        FS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("does not persist a transient Default fallback port or retire its origin", () =>
    Effect.gen(function* () {
      const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-default-port-"));
      try {
        const stateDir = Path.join(root, "state");
        const store = new ProfileRegistryStore(stateDir);
        yield* Effect.promise(() => store.init());
        const before = FS.readFileSync(store.path, "utf8");
        findAvailablePort.mockImplementation((preferred: number) => Effect.succeed(preferred + 1));
        yield* runCli(["--state-dir", stateDir]);
        assert.equal(resolvedConfig?.port, 3774);
        assert.equal(FS.readFileSync(store.path, "utf8"), before);
      } finally {
        FS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("does not start server for invalid --mode values", () =>
    Effect.gen(function* () {
      yield* runCli(["--mode", "invalid"]);

      assert.equal(start.mock.calls.length, 0);
      assert.equal(stop.mock.calls.length, 0);
    }),
  );

  it.effect("does not start server for invalid --dev-url values", () =>
    Effect.gen(function* () {
      yield* runCli(["--dev-url", "not-a-url"]).pipe(Effect.catch(() => Effect.void));

      assert.equal(start.mock.calls.length, 0);
      assert.equal(stop.mock.calls.length, 0);
    }),
  );

  it.effect("does not start server for out-of-range --port values", () =>
    Effect.gen(function* () {
      yield* runCli(["--port", "70000"]);

      // effect/unstable/cli renders help/errors for parse failures and returns success.
      assert.equal(start.mock.calls.length, 0);
      assert.equal(stop.mock.calls.length, 0);
    }),
  );
});

it.layer(testLayer)("profile startup selection", (it) => {
  it.effect("selects isolated state from a slug and its exact recorded port", () =>
    Effect.gen(function* () {
      const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-profile-start-"));
      try {
        const stateDir = Path.join(root, "state");
        const store = new ProfileRegistryStore(stateDir);
        yield* Effect.promise(() => store.init());
        const work = yield* Effect.promise(() => store.create({ name: "Work" }));
        yield* runCli(["--state-dir", stateDir, "--profile", "work"]);
        assert.equal(resolvedConfig?.profile?.id, work.id);
        assert.equal(resolvedConfig?.port, work.port);
        assert.equal(resolvedConfig?.stateDir, Path.join(store.root, work.id));
        assert.equal(resolvedConfig?.worktreesDir, Path.join(store.root, work.id, "worktrees"));
        assert.equal(findAvailablePort.mock.calls.length, 0);
      } finally {
        FS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
  it.effect("fails closed for a busy profile, unknown selection, and corrupted registry", () =>
    Effect.gen(function* () {
      const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-profile-fail-"));
      try {
        const stateDir = Path.join(root, "state");
        const store = new ProfileRegistryStore(stateDir);
        yield* Effect.promise(() => store.init());
        const work = yield* Effect.promise(() => store.create({ name: "Work" }));
        const lock = yield* Effect.promise(() => acquireInstanceLock(store.instanceLockPath(work)));
        try {
          const result = yield* Effect.result(
            runCli(["--state-dir", stateDir, "--profile", "work"]),
          );
          assert.equal(result._tag, "Failure");
          assert.equal(start.mock.calls.length, 0);
        } finally {
          lock.release();
        }
        assert.ok(FS.existsSync(Path.join(store.root, `last-startup-error-${work.id}.json`)));
        const unknown = yield* Effect.result(
          runCli(["--state-dir", stateDir, "--profile", "nope"]),
        );
        assert.equal(unknown._tag, "Failure");
        FS.writeFileSync(store.path, "{");
        const corrupt = yield* Effect.result(
          runCli(["--state-dir", stateDir], { F5_PROFILE: "work", T3CODE_NO_BROWSER: "true" }),
        );
        assert.equal(corrupt._tag, "Failure");
        assert.equal(FS.readFileSync(store.path, "utf8"), "{");
        assert.equal(start.mock.calls.length, 0);
      } finally {
        FS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
  /** A registry holding a VM profile, as a VM-capable build would write it. */
  const vmRegistry = (root: string) =>
    Effect.gen(function* () {
      const stateDir = Path.join(root, "state");
      const store = new ProfileRegistryStore(stateDir);
      yield* Effect.promise(() => store.init());
      const registry = JSON.parse(FS.readFileSync(store.path, "utf8"));
      const guest = {
        id: "e".repeat(32),
        slug: "guest",
        name: "Guest",
        port: 4790,
        isDefault: false,
        status: "ready",
        createdAt: new Date().toISOString(),
        executionEnvironment: "linux-vm",
      };
      FS.mkdirSync(Path.join(store.root, guest.id), { recursive: true });
      FS.writeFileSync(
        store.path,
        JSON.stringify({ ...registry, version: 2, profiles: [...registry.profiles, guest] }),
      );
      return { stateDir, store, guest };
    });
  it.effect("never serves a Linux VM profile from the host", () =>
    Effect.gen(function* () {
      const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-profile-vm-"));
      try {
        const { stateDir, store, guest } = yield* vmRegistry(root);
        const result = yield* Effect.result(
          runCli(["--state-dir", stateDir, "--profile", "guest"]),
        );
        assert.equal(result._tag, "Failure");
        assert.equal(start.mock.calls.length, 0);
        const diagnostic = JSON.parse(
          FS.readFileSync(Path.join(store.root, `last-startup-error-${guest.id}.json`), "utf8"),
        );
        assert.match(diagnostic.message, /Linux VM/);
      } finally {
        FS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
  it.effect("serves a Linux VM guest as the host's profile, keeping the guest's own state", () =>
    Effect.gen(function* () {
      const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-profile-guest-"));
      try {
        const stateDir = Path.join(root, "state");
        const hostProfileId = "3f4e411d2db24ee2929521c467030696";
        yield* runCli(["--state-dir", stateDir], {
          T3CODE_NO_BROWSER: "true",
          F5_EXECUTION_ENVIRONMENT: "linux-vm-guest",
          F5_DESKTOP_PROFILE_ID: hostProfileId,
        });
        assert.equal(start.mock.calls.length, 1);
        assert.equal(resolvedConfig?.guestProfileId, hostProfileId);
        // Its own Default stays its identity for storage: nothing moves on the data disk.
        assert.equal(resolvedConfig?.profile?.isDefault, true);
        assert.equal(resolvedConfig?.stateDir, stateDir);
      } finally {
        FS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
  it.effect("refuses a Linux VM guest launch without the profile it serves", () =>
    Effect.gen(function* () {
      const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-profile-guest-bad-"));
      try {
        const stateDir = Path.join(root, "state");
        for (const id of [undefined, "../default", "A".repeat(32)]) {
          const result = yield* Effect.result(
            runCli(["--state-dir", stateDir], {
              T3CODE_NO_BROWSER: "true",
              F5_EXECUTION_ENVIRONMENT: "linux-vm-guest",
              ...(id === undefined ? {} : { F5_DESKTOP_PROFILE_ID: id }),
            }),
          );
          assert.equal(result._tag, "Failure");
          assert.equal(process.exitCode, 78);
        }
        assert.equal(start.mock.calls.length, 0);
        // It fails before the registry is touched: no registry, no error file.
        assert.equal(FS.existsSync(`${stateDir}-profiles`), false);
        assert.equal(FS.existsSync(stateDir), false);
        // A host backend ignores a stray profile id, and a near-miss environment is a host.
        for (const environment of [{}, { F5_EXECUTION_ENVIRONMENT: "linux-vm" }]) {
          resolvedConfig = null;
          yield* runCli(["--state-dir", stateDir], {
            T3CODE_NO_BROWSER: "true",
            F5_DESKTOP_PROFILE_ID: "a".repeat(32),
            ...environment,
          });
          // `runCli` sets it; TypeScript can't see that through the reset above.
          const config = resolvedConfig as ServerConfigShape | null;
          assert.notEqual(config, null);
          assert.equal(config?.guestProfileId, undefined);
          assert.equal(config?.profile?.isDefault, true);
        }
        assert.equal(start.mock.calls.length, 2);
      } finally {
        FS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
  it.effect("refuses a Linux VM profile in local CLI clients before touching its state", () =>
    Effect.gen(function* () {
      const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-profile-vm-cli-"));
      try {
        const { stateDir } = yield* vmRegistry(root);
        const written: string[] = [];
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
          written.push(String(chunk));
          return true;
        });
        const previousExitCode = process.exitCode;
        try {
          // agent-bridge-stdio resolves its profile through the shared CLI selection, and
          // reports a StartupError on stderr with exit code 1.
          yield* runCli(["--state-dir", stateDir, "--profile", "guest", "agent-bridge-stdio"]);
          assert.equal(process.exitCode, 1);
          assert.match(written.join(""), /runs in a Linux VM/);
        } finally {
          stderr.mockRestore();
          process.exitCode = previousExitCode;
        }
      } finally {
        FS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
  it.effect("prefers primary F5_* server environment variables over legacy T3CODE_* aliases", () =>
    Effect.gen(function* () {
      yield* runCli([], {
        F5_MODE: "desktop",
        T3CODE_MODE: "web",
        F5_PORT: "4123",
        T3CODE_PORT: "4999",
        F5_HOST: "127.0.0.1",
        T3CODE_HOST: "0.0.0.0",
        F5_NO_BROWSER: "true",
        T3CODE_NO_BROWSER: "false",
        F5_AUTH_TOKEN: "f5-primary-token-0123456789abcdef",
        T3CODE_AUTH_TOKEN: "legacy-token-0123456789abcdef0123",
        F5_LOG_WS_EVENTS: "true",
        T3CODE_LOG_WS_EVENTS: "false",
        F5_OBSERVABILITY_ENABLED: "true",
        T3CODE_OBSERVABILITY_ENABLED: "false",
      });
      assert.equal(resolvedConfig?.mode, "desktop");
      assert.equal(resolvedConfig?.port, 4123);
      assert.equal(resolvedConfig?.host, "127.0.0.1");
      assert.equal(resolvedConfig?.noBrowser, true);
      assert.equal(resolvedConfig?.authToken, "f5-primary-token-0123456789abcdef");
      assert.equal(resolvedConfig?.logWebSocketEvents, true);
      assert.equal(resolvedConfig?.observabilityEnabled, true);
    }),
  );
  it.effect(
    "runs `doctor --json` and writes a redacted support bundle without starting the server",
    () =>
      Effect.gen(function* () {
        const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "f5-doctor-cli-"));
        const stateDir = Path.join(root, "userdata");
        const bundlePath = Path.join(root, "support-bundle.json");
        FS.mkdirSync(stateDir, { recursive: true });
        const written: string[] = [];
        const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
          written.push(String(chunk));
          return true;
        });
        const stderrWritten: string[] = [];
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
          stderrWritten.push(String(chunk));
          return true;
        });
        const prevExitCode = process.exitCode;
        try {
          yield* runCli(["--state-dir", stateDir, "doctor", "--json", "--bundle", bundlePath]);
          const parsed = JSON.parse(written.join("")) as {
            runtime: { mode: string; profileSlug: string };
            checks: ReadonlyArray<{ id: string; status: string }>;
          };
          assert.equal(parsed.runtime.mode, "cli");
          assert.equal(parsed.runtime.profileSlug, "default");
          assert.ok(parsed.checks.some((check) => check.id === "env.git"));
          assert.ok(
            parsed.checks.some((check) => check.id === "env.network" && check.status === "ok"),
          );
          assert.equal(start.mock.calls.length, 0);

          const bundle = JSON.parse(FS.readFileSync(bundlePath, "utf8")) as {
            schemaVersion: number;
            doctor: { runtime: { mode: string } };
          };
          assert.equal(bundle.schemaVersion, 1);
          assert.equal(bundle.doctor.runtime.mode, "cli");

          // Refuses overwriting an existing file
          process.exitCode = undefined;
          stderrWritten.length = 0;
          yield* runCli(["--state-dir", stateDir, "doctor", "--json", "--bundle", bundlePath]);
          assert.equal(process.exitCode, 1);
          assert.ok(stderrWritten.join("").includes("already exists"));

          // Refuses writing through a symlink
          const linkPath = Path.join(root, "link-bundle.json");
          FS.symlinkSync(Path.join(root, "target-does-not-exist.json"), linkPath);
          process.exitCode = undefined;
          stderrWritten.length = 0;
          yield* runCli(["--state-dir", stateDir, "doctor", "--json", "--bundle", linkPath]);
          assert.equal(process.exitCode, 1);
          assert.ok(stderrWritten.join("").includes("already exists"));

          // Refuses writing inside stateDir
          process.exitCode = undefined;
          stderrWritten.length = 0;
          yield* runCli([
            "--state-dir",
            stateDir,
            "doctor",
            "--json",
            "--bundle",
            Path.join(stateDir, "state.sqlite"),
          ]);
          assert.equal(process.exitCode, 1);
          assert.ok(stderrWritten.join("").includes("state directory"));

          // Reports error for remote bind without auth token
          written.length = 0;
          process.exitCode = undefined;
          yield* runCli(["--state-dir", stateDir, "--host", "0.0.0.0", "doctor", "--json"]);
          const remoteParsed = JSON.parse(written.join("")) as {
            overallStatus: string;
            checks: ReadonlyArray<{ id: string; status: string }>;
          };
          assert.equal(remoteParsed.overallStatus, "error");
          assert.ok(
            remoteParsed.checks.some(
              (check) => check.id === "env.network" && check.status === "error",
            ),
          );
          assert.equal(process.exitCode, 1);

          // Unknown profile via --profile / F5_PROFILE fails cleanly
          process.exitCode = undefined;
          stderrWritten.length = 0;
          yield* runCli(["--state-dir", stateDir, "--profile", "nonexistent", "doctor", "--json"]);
          assert.equal(process.exitCode, 1);
          assert.ok(stderrWritten.join("").includes("Unknown F5 profile"));
        } finally {
          process.exitCode = prevExitCode;
          stdout.mockRestore();
          stderr.mockRestore();
          FS.rmSync(root, { recursive: true, force: true });
        }
      }),
  );
});
