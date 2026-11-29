import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runAntigravityUsageCommand } from "../../usage/antigravityCliUsage.ts";
import { Effect, Layer } from "effect";
import { ThreadId, ProviderInstanceId } from "@t3tools/contracts";
import { AntigravityDriver } from "../Drivers/AntigravityDriver.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderEventLoggers, NoOpProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import {
  toPreSendDeliveryError,
  toProviderTurnDeliveryError,
} from "../../orchestration/Layers/ProviderCommandReactor.ts";
import { ChildProcessSpawner } from "effect/unstable/process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAntigravityAccountProcess } from "../../profiles/AntigravityAccountProcess.ts";
import { buildAccountExecutionEnvironment } from "../../providerProcessEnv.ts";
import { AntigravityInstallation } from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_PERSONAL_AUTH,
  antigravityLaunchEnvironment,
  publishAntigravityAuthIdentity,
  antigravityReadiness,
  readAntigravityAuthState,
} from "../antigravityAuthSupport.ts";
import { antigravityProfileDirectory, makeAntigravityAcpRuntime } from "./AntigravityAcpSupport.ts";

let root: string;
let executable: string;
let log: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "f5-oauth-fixture-"));
  executable = path.join(root, "agy");
  await fs.copyFile(
    path.join(import.meta.dirname, "fixtures/antigravity/oauth-cli.mjs"),
    executable + ".mjs",
  );
  await fs.writeFile(
    executable,
    '#!/bin/sh\nexec "' + process.execPath + '" "' + executable + '.mjs" "$@"\n',
    { mode: 0o700 },
  );
  vi.spyOn(AntigravityInstallation.prototype, "resolve").mockResolvedValue({
    version: "1.5.19",
    executablePath: executable,
  });
  log = path.join(root, "events");
  await fs.writeFile(path.join(root, "shared"), JSON.stringify({ id_token_email: "sentinel" }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});
function input(instanceId: string, stateDir = root) {
  const environment = buildAccountExecutionEnvironment({
    purpose: "account",
    profile: undefined,
    stateDir,
    baseEnv: {
      PATH: process.env.PATH,
      HOME: root,
      FIXTURE_LOG: log,
      FIXTURE_SHARED_STORE: path.join(root, "shared"),
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
    },
    instance: [
      { name: "agy_cli_force_file_token_storage", value: "0", sensitive: false },
      { name: "GEMINI_HOME", value: root, sensitive: false },
    ],
  });
  return { stateDir, instanceId, displayName: "Fixture " + instanceId, environment };
}
async function login(instance: ReturnType<typeof input>, code: string) {
  const child = createAntigravityAccountProcess({ ...instance, action: { type: "oauth-connect" } });
  child.onData((text) => {
    if (text.includes("Paste fixture code")) child.write(code + "\n");
  });
  return new Promise<number>((resolve) => child.onExit((event) => resolve(event.exitCode)));
}
function start(instance: ReturnType<typeof input>, failure?: string) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* makeAntigravityAcpRuntime({
        ...instance,
        environment: { ...instance.environment, FIXTURE_ERROR: failure },
        childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        cwd: root,
      });
      return yield* runtime.start();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("8 seconds")),
  );
}
it.skipIf(process.platform === "win32")(
  "retains discovered models and rejects a new turn on an instance-specific authentication refusal",
  async () => {
    const a = input("A");
    expect(await login(a, "A")).toBe(0);
    const refusal = path.join(root, "refuse");
    const services = Layer.mergeAll(
      ServerConfig.layerTest(root, root),
      Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers),
    ).pipe(Layer.provideMerge(NodeServices.layer));
    await Effect.runPromise(
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("A");
        const driver = yield* AntigravityDriver.create({
          instanceId,
          enabled: true,
          displayName: a.displayName,
          config: AntigravityDriver.defaultConfig(),
          environment: [
            { name: "HOME", value: root },
            { name: "FIXTURE_LOG", value: log },
            { name: "FIXTURE_REFUSAL", value: refusal },
            { name: "agy_cli_force_file_token_storage", value: "0" },
          ].map((variable) => ({ ...variable, sensitive: false })),
        });
        const snapshot = () => Effect.runPromise(driver.snapshot.getSnapshot);
        yield* Effect.promise(() =>
          vi.waitFor(
            async () => expect((await snapshot()).models.map((m) => m.slug)).toContain("fixture-A"),
            { timeout: 5000 },
          ),
        );
        yield* Effect.promise(() => fs.writeFile(refusal, ""));
        yield* driver.requestModelDiscovery!;
        yield* driver.snapshot.refresh;
        yield* Effect.promise(() =>
          vi.waitFor(async () => expect((await snapshot()).auth.status).toBe("unauthenticated"), {
            timeout: 5000,
          }),
        );
        const status = yield* driver.snapshot.refresh;
        expect(status.models.map((m) => m.slug)).toContain("fixture-A");
        expect(status.message).toContain("Reconnect Fixture A");
        const before = (yield* Effect.promise(events)).length;
        const error = yield* driver.adapter
          .startSession({
            threadId: ThreadId.makeUnsafe("fixture-thread"),
            provider: "antigravity",
            cwd: root,
            runtimeMode: "approval-required",
          })
          .pipe(Effect.flip);
        for (const map of [toProviderTurnDeliveryError, toPreSendDeliveryError])
          expect(map(error)).toMatchObject({
            certainty: "not_sent",
            retryable: false,
            detail: expect.stringContaining("Reconnect Fixture A"),
          });
        expect((yield* Effect.promise(events)).slice(before).map((r) => r.method)).toEqual([
          "initialize",
          "authenticate",
        ]);
      }).pipe(Effect.scoped, Effect.provide(services)),
    );
  },
);
it.skipIf(process.platform === "win32")(
  "verifies the configured key with no inherited selector",
  async () => {
    const a = input("key");
    const child = createAntigravityAccountProcess({
      ...a,
      action: { type: "key-connect" },
      auth: { authMethod: "gemini-api-key", apiKey: "fixture-key-only" },
    });
    expect(await new Promise((resolve) => child.onExit((event) => resolve(event.exitCode)))).toBe(
      0,
    );
    const records = await events();
    expect(records.map((r) => r.method)).toEqual(["initialize", "authenticate"]);
    expect(
      records.every((r) => r.selector === undefined && r.alias === undefined && r.fixtureKey),
    ).toBe(true);
  },
);
it.skipIf(process.platform === "win32").each(["cancel", "replace"])(
  "rejects login after %s before it can commit",
  async (action) => {
    const a = input("A");
    const child = createAntigravityAccountProcess({ ...a, action: { type: "oauth-connect" } });
    let undo: (() => void) | undefined;
    child.onData((text) => {
      if (!text.includes("Paste fixture code")) return;
      if (action === "cancel") child.kill();
      else {
        undo = publishAntigravityAuthIdentity(root, "A", {
          authMethod: "gemini-api-key",
          apiKey: "replacement",
        });
        child.write("A\n");
      }
    });
    try {
      expect(await new Promise((resolve) => child.onExit((event) => resolve(event.exitCode)))).toBe(
        1,
      );
      expect(await readAntigravityAuthState(antigravityProfileDirectory(root, "A"))).toEqual({
        version: 1,
        revision: 0,
        verified: false,
      });
    } finally {
      undo?.();
    }
  },
);
const events = async () =>
  (await fs.readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
it.skipIf(process.platform === "win32").each([false, true])(
  "resolves A after B through the spawned CLI (separate roots %s)",
  async (separate) => {
    const a = input("A"),
      b = input(separate ? "A" : "B", separate ? path.join(root, "second") : root);
    b.environment.ssh_connection = "fixture ssh";
    for (const [instance, code] of [
      [a, "A"],
      [b, "B"],
    ] as const) {
      expect(await login(instance, code)).toBe(0);
      await start(instance);
    }
    await start(a);
    const records = await events();
    expect(records.filter((r) => r.method === "authenticate").map((r) => r.identity)).toEqual([
      "A",
      "B",
      "A",
    ]);
    for (const r of records) {
      expect(r.selector).toBe("1");
      expect(r.ssh).toBe(
        r.home === antigravityProfileDirectory(b.stateDir, b.instanceId)
          ? "fixture ssh"
          : "127.0.0.1 0 127.0.0.1 0",
      );
      expect(r.alias).toBeUndefined();
      expect(r.args).toEqual([
        "acp",
        ...(r.method === "login" ? ["--login"] : []),
        "--gemini-dir",
        r.home,
        "--app-data-dir",
        "antigravity-acp",
      ]);
    }
    const profile = antigravityProfileDirectory(root, "A");
    const env = antigravityLaunchEnvironment({
      base: a.environment,
      home: profile,
      browserCommand: "fixture-helper",
      harness: undefined,
      auth: ANTIGRAVITY_PERSONAL_AUTH,
    });
    for (const [selector, resolved] of [
      ["1", "A"],
      ["0", "sentinel"],
    ] as const) {
      const probe = spawnSync(
        executable,
        ["acp", "--gemini-dir", profile, "--app-data-dir", "antigravity-acp"],
        {
          env: { ...env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: selector },
          input: JSON.stringify({ id: 1, method: "authenticate" }) + "\n",
          timeout: 5000,
        },
      );
      expect(probe.status).toBe(0);
      expect((await events()).at(-1)?.identity).toBe(resolved);
    }
    const usage = await runAntigravityUsageCommand({
      executablePath: executable,
      profileDirectory: profile,
      environment: env,
      signal: new AbortController().signal,
    });
    expect(usage.stdout.trim()).toBe("A");
    const disconnect = createAntigravityAccountProcess({ ...b, action: { type: "disconnect" } });
    expect(
      await new Promise((resolve) => disconnect.onExit((event) => resolve(event.exitCode))),
    ).toBe(0);
    expect((await events()).at(-1)).toMatchObject({
      method: "logout",
      selector: "1",
      identity: "B",
    });
    await start(a);
    const state = await readAntigravityAuthState(profile);
    expect(await login(a, "unchanged")).toBe(1);
    expect(await login(a, "format")).toBe(1);
    expect(await readAntigravityAuthState(profile)).toEqual(state);
    expect(await login(a, "renew")).toBe(0);
    expect((await readAntigravityAuthState(profile)).revision).toBe(state.revision);
    expect(await login(a, "B")).toBe(0);
    expect((await readAntigravityAuthState(profile)).revision).toBe(state.revision + 1);
    expect(await login(a, "remove")).toBe(1);
    expect(
      (await antigravityReadiness({ profileDirectory: profile, auth: ANTIGRAVITY_PERSONAL_AUTH }))
        .ready,
    ).toBe(false);
  },
);
it.skipIf(process.platform === "win32")(
  "preserves a raw refusal before session creation and clears it after a successful retry",
  async () => {
    const a = input("A");
    expect(await login(a, "A")).toBe(0);
    const status = () =>
      antigravityReadiness({
        profileDirectory: antigravityProfileDirectory(root, "A"),
        displayName: a.displayName,
        auth: ANTIGRAVITY_PERSONAL_AUTH,
      });
    await expect(start(a, "unrelated fixture failure")).rejects.toThrow(
      "unrelated fixture failure",
    );
    expect((await status()).ready).toBe(true);
    await expect(start(a, "No browser is available here (fixture)")).rejects.toThrow(
      /Reconnect Fixture A/,
    );
    expect((await events()).map((r) => r.method)).toEqual([
      "login",
      "initialize",
      "authenticate",
      "initialize",
      "authenticate",
    ]);
    expect(await status()).toMatchObject({ ready: false, reconnect: true });
    await start(a);
    expect((await status()).ready).toBe(true);
  },
);
