import * as antigravityAccountProcess from "./AntigravityAccountProcess.ts";
import { withAccountAdmission } from "./ProviderAccountGuard.ts";
import * as processRunner from "../processRunner";
import * as FS from "node:fs/promises";
import * as Path from "node:path";
import * as OS from "node:os";
import * as Net from "node:net";
import { Effect, Schema } from "effect";
import { ProviderInstanceId, ServerSettings } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vitest";
import type { ServerConfigShape } from "../config";
import type { ServerSettingsShape } from "../serverSettings";
import type { TerminalManagerShape } from "../terminal/Services/Manager";
import type { PtyProcess } from "../terminal/Services/PTY";
import { ProviderAccountService, assertOAuthPortAvailable } from "./ProviderAccountService";
import { acquireInstanceLock } from "./InstanceLock";
import { resolveCodexCommand } from "../provider/codexExecutable.ts";

vi.mock("../provider/codexExecutable.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../provider/codexExecutable.ts")>()),
  resolveCodexCommand: (value?: string) =>
    !value?.trim() || value.trim() === "codex" ? process.execPath : value.trim(),
}));

for (const scenario of [
  { name: "default", expected: "t3-code" },
  { name: "instance override", instance: "instance", expected: "instance" },
  { name: "settings override", instance: "instance", settings: "settings", expected: "settings" },
]) {
  it(`resolves Claude account commands with the ${scenario.name} entrypoint`, async () => {
    const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-claude-account-env-"));
    const id = ProviderInstanceId.make("claudeAgent");
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "claude-desktop");
    try {
      await FS.mkdir(Path.join(root, ".claude"));
      await FS.writeFile(
        Path.join(root, ".claude", "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: scenario.settings } }),
      );
      const settings = Schema.decodeUnknownSync(ServerSettings)({
        providerInstances: {
          [id]: {
            driver: "claudeAgent",
            config: { homePath: root },
            environment:
              scenario.instance === undefined
                ? []
                : [{ name: "CLAUDE_CODE_ENTRYPOINT", value: scenario.instance }],
          },
        },
      });
      const account = await ProviderAccountService.resolve(
        { stateDir: root } as ServerConfigShape,
        { getSettings: Effect.succeed(settings) } as unknown as ServerSettingsShape,
        id,
      );
      expect(account.environment.CLAUDE_CODE_ENTRYPOINT).toBe(scenario.expected);
      expect(account.environment.CLAUDE_CONFIG_DIR).toBe(Path.join(root, ".claude"));
      expect((await account.invocation(["auth", "status"])).args).toContain("status");
      expect((await account.invocation(["auth", "login"])).args).toContain("login");
    } finally {
      vi.unstubAllEnvs();
      await FS.rm(root, { recursive: true, force: true });
    }
  });
}

it("reports an external OAuth listener without stopping its owner", async () => {
  const listener = Net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  try {
    const port = (listener.address() as Net.AddressInfo).port;
    await expect(assertOAuthPortAvailable(port)).rejects.toThrow(`port ${port}`);
    expect(listener.listening).toBe(true);
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

describe("profile account terminals", () => {
  it.each(["codex", process.execPath])(
    "uses %s and holds the OAuth lease until cancellation exits",
    async (binaryPath) => {
      const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-account-"));
      const stateDir = Path.join(root, "state");
      await FS.mkdir(stateDir);
      const profilesRoot = Path.join(root, "profiles");
      let onData!: (data: string) => void;
      let onExit!: (event: { exitCode: number; signal: number | null }) => void;
      const process: PtyProcess = {
        pid: 123,
        write: vi.fn(),
        resize: vi.fn(),
        kill: vi.fn(),
        onData: (callback) => {
          onData = callback;
          return () => {};
        },
        onExit: (callback) => {
          onExit = callback;
          return () => {};
        },
      };
      const spawn = vi.fn(() => Effect.succeed(process));
      const emit = vi.fn();
      const refresh = vi.fn(async () => {});
      const settings = Schema.decodeUnknownSync(ServerSettings)({
        providerInstances: {
          codex: {
            driver: "codex",
            environment: [
              { name: "OPENAI_API_KEY", value: "configured-secret", sensitive: true },
              { name: "KEEP", value: "setting" },
            ],
            config: {
              binaryPath,
              homePath: Path.join(stateDir, "codex"),
            },
          },
        },
      });
      const updateSettings = vi.fn((patch: unknown) =>
        Effect.succeed({ ...settings, ...(patch as object) }),
      );
      const service = new ProviderAccountService(
        { stateDir, profilesRoot } as ServerConfigShape,
        { getSettings: Effect.succeed(settings), updateSettings } as unknown as ServerSettingsShape,
        { createAccountProcess: spawn } as unknown as TerminalManagerShape,
        emit,
        refresh,
        async () => false,
      );
      try {
        const occupied = Net.createServer();
        await new Promise<void>((resolve, reject) => {
          occupied.once("error", reject);
          occupied.listen(1455, "127.0.0.1", resolve);
        });
        let handle: string;
        try {
          const started = await service.start(
            ProviderInstanceId.make("codex"),
            false,
            service,
            "device-code",
          );
          ({ handle } = started);
          // Only a browser login has a callback for a remote client to forward.
          expect(started).not.toHaveProperty("callbackPort");
          expect(spawn).toHaveBeenCalledWith(
            expect.objectContaining({
              shell: resolveCodexCommand(binaryPath),
              args: ["login", "--device-auth"],
            }),
          );
        } finally {
          await new Promise<void>((resolve) => occupied.close(() => resolve()));
        }
        onData("private login output");
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({ handle, data: "private login output" }),
          service,
        );
        expect(await FS.readdir(stateDir)).toEqual([]);
        expect(() => service.input(handle, "foreign", {})).toThrow(/Unknown/);
        await expect(service.cancel(handle, {})).rejects.toThrow(/another connection/);
        service.input(handle, "verification-code\r");
        expect(process.write).toHaveBeenCalledWith("verification-code\r");
        const cancelled = service.cancel(handle);
        expect(process.kill).toHaveBeenCalled();
        const lockPath = Path.join(profilesRoot, "locks", "provider-oauth.lock.sqlite");
        await expect(acquireInstanceLock(lockPath)).rejects.toMatchObject({
          _tag: "ProfileBusyError",
        });
        onExit({ exitCode: 0, signal: null });
        await cancelled;
        (await acquireInstanceLock(lockPath)).release();
        expect(refresh).toHaveBeenCalled();
        const logout = await service.start(ProviderInstanceId.make("codex"), true);
        expect(logout).not.toHaveProperty("callbackPort");
        service.input(logout.handle, "confirm-sign-out\r");
        expect(process.write).toHaveBeenCalledWith("confirm-sign-out\r");
        onExit({ exitCode: 0, signal: null });
        await vi.waitFor(() => expect(updateSettings).toHaveBeenCalled());
        const patch = updateSettings.mock.calls[0]![0];
        expect(JSON.stringify(patch)).not.toContain("configured-secret");
        expect(JSON.stringify(patch)).toContain("KEEP");
      } finally {
        await service.dispose();
        await FS.rm(root, { recursive: true, force: true });
      }
    },
  );
  it("groups Cursor ACP instances by their effective credential store", async () => {
    const root = await FS.realpath(await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-cursor-peers-")));
    const home = Path.join(root, "home");
    const other = Path.join(root, "other");
    await FS.mkdir(Path.join(home, ".cursor"), { recursive: true });
    // A junction on Windows needs no symlink privilege; elsewhere the type is ignored.
    await FS.symlink(home, Path.join(root, "home-link"), "junction");
    const cursor = (homePath: string, harness = "acp", extra: Array<[string, string]> = []) => ({
      driver: "cursor",
      config: { harness },
      environment: [["HOME", homePath], ...extra].map(([name, value]) => ({ name, value })),
    });
    const settings = Schema.decodeUnknownSync(ServerSettings)({
      providerInstances: {
        cursor_a: cursor(home),
        cursor_link: cursor(Path.join(root, "home-link")),
        cursor_other: cursor(other),
        cursor_store: cursor(home, "acp", [["AGENT_CLI_CREDENTIAL_STORE", "file"]]),
        cursor_sdk: cursor(home, "sdk"),
      },
    });
    let busy = new Set<string>();
    const stopped: string[] = [];
    const service = new ProviderAccountService(
      { stateDir: root, profilesRoot: root } as ServerConfigShape,
      { getSettings: Effect.succeed(settings) } as unknown as ServerSettingsShape,
      { createAccountProcess: vi.fn() } as unknown as TerminalManagerShape,
      () => {},
      async () => {},
      async (id) => busy.has(id),
      async (id) => {
        stopped.push(id);
      },
    );
    try {
      // A symlinked HOME resolves to the same store; another HOME, another
      // credential store selection and SDK instances do not share it.
      expect(await service.accountPeers(ProviderInstanceId.make("cursor_a"))).toEqual([
        "cursor_a",
        "cursor_link",
      ]);
      expect(await service.accountPeers(ProviderInstanceId.make("cursor_sdk"))).toEqual([
        "cursor_sdk",
      ]);

      vi.spyOn(
        service as unknown as { resolveCliAccount: () => Promise<unknown> },
        "resolveCliAccount",
      ).mockResolvedValue({
        instance: { driver: "cursor" },
        driver: "cursor",
        environment: {},
        invocation: (args: string[]) => ({ file: "agent", args }),
      });
      busy = new Set(["cursor_link"]);
      // Signing in changes the peer's account too, so its active turn blocks it.
      await expect(service.start(ProviderInstanceId.make("cursor_a"))).rejects.toThrow(
        /every provider using this account/,
      );
      expect(stopped).toEqual([]);

      // A peer joins the store while the change waits for the OAuth lease: the
      // guarded set is stale, so the change is refused instead of missing it.
      busy = new Set();
      const ids = (...names: string[]) => names.map((name) => ProviderInstanceId.make(name));
      const peers = vi
        .spyOn(service, "accountPeers")
        .mockResolvedValueOnce(ids("cursor_a", "cursor_link"))
        .mockResolvedValueOnce(ids("cursor_a", "cursor_link", "cursor_other"));
      await expect(service.start(ProviderInstanceId.make("cursor_a"))).rejects.toThrow(
        /changed while it was waiting/,
      );
      expect(stopped).toEqual([]);
      peers.mockRestore();

      // The peer set is unchanged, but settings moved this instance to another HOME after its
      // environment was resolved: the child would sign in to the old store, so it is refused.
      const account = (homePath: string) => ({
        instance: { driver: "cursor", config: { harness: "acp" } },
        driver: "cursor",
        environment: { HOME: homePath },
        invocation: (args: string[]) => ({ file: "agent", args }),
      });
      vi.spyOn(
        service as unknown as { resolveCliAccount: () => Promise<unknown> },
        "resolveCliAccount",
      )
        .mockResolvedValueOnce(account(home))
        .mockResolvedValueOnce(account(other));
      await expect(service.start(ProviderInstanceId.make("cursor_a"))).rejects.toThrow(
        /changed while it was waiting/,
      );
      expect(stopped).toEqual([]);
    } finally {
      await FS.rm(root, { recursive: true, force: true });
    }
  });
  it("rejects logout before spawning when the instance has an active turn", async () => {
    const service = new ProviderAccountService(
      {} as ServerConfigShape,
      {} as unknown as ServerSettingsShape,
      {} as TerminalManagerShape,
      () => {},
      async () => {},
      async () => true,
    );
    await expect(service.start(ProviderInstanceId.make("codex"), true)).rejects.toThrow(
      /active turn/,
    );
  });
});

it("rechecks the snapshot and honors Claude loggedIn=false even with exit code zero", async () => {
  const refresh = vi.fn(async () => {});
  const service = new ProviderAccountService(
    {} as ServerConfigShape,
    {
      getSettings: Effect.succeed(Schema.decodeUnknownSync(ServerSettings)({})),
    } as unknown as ServerSettingsShape,
    {} as TerminalManagerShape,
    () => {},
    refresh,
    async () => false,
  );
  const id = ProviderInstanceId.make("claudeAgent");
  const resolved = vi.spyOn(service, "resolve").mockResolvedValue({
    instance: { driver: "claudeAgent" },
    environment: {},
    invocation: () => ({ file: "claude", args: ["auth", "status"] }),
  } as unknown as Awaited<ReturnType<typeof service.resolve>>);
  const process = vi.spyOn(processRunner, "runProcess").mockResolvedValue({
    stdout: '{"loggedIn":false,"authMethod":"none"}',
    stderr: "",
    code: 0,
  } as Awaited<ReturnType<typeof processRunner.runProcess>>);
  try {
    expect(await service.status(id)).toMatchObject({ status: "unauthenticated" });
    expect(refresh).toHaveBeenCalledWith(id);
  } finally {
    process.mockRestore();
    resolved.mockRestore();
  }
});

describe("Antigravity account ownership", () => {
  it("keeps one profile's account invisible to another with the same instance ID", async () => {
    const { antigravityProfileDirectory } =
      await import("../provider/acp/AntigravityAcpSupport.ts");
    const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-agy-profiles-"));
    const settings = Schema.decodeUnknownSync(ServerSettings)({
      providerInstances: { antigravity: { driver: "antigravity", config: { enabled: true } } },
    });
    const instanceId = ProviderInstanceId.make("antigravity");
    const make = (stateDir: string) =>
      new ProviderAccountService(
        { stateDir } as ServerConfigShape,
        { getSettings: Effect.succeed(settings) } as unknown as ServerSettingsShape,
        {} as TerminalManagerShape,
        () => {},
        async () => {},
        async () => false,
      );
    const { AntigravityInstallation } = await import("../provider/AntigravityInstallation.ts");
    const resolver = vi
      .spyOn(AntigravityInstallation.prototype, "resolve")
      .mockResolvedValue({ version: "1.5.19", executablePath: "fixture" });
    try {
      const a = Path.join(root, "a");
      const b = Path.join(root, "b");
      const token = Path.join(antigravityProfileDirectory(a, instanceId), "antigravity-acp");
      await FS.mkdir(token, { recursive: true });
      await FS.writeFile(
        Path.join(token, "antigravity-oauth-token"),
        '{"token":{"refresh_token":"synthetic"}}',
      );
      expect((await make(a).status(instanceId)).status).toBe("authenticated");
      expect((await make(b).status(instanceId)).status).toBe("unauthenticated");
    } finally {
      resolver.mockRestore();
      await FS.rm(root, { recursive: true, force: true });
    }
  });

  it("uses a separate install lease and only lets its owner cancel", async () => {
    const { AntigravityInstallation } = await import("../provider/AntigravityInstallation.ts");
    const install = vi
      .spyOn(AntigravityInstallation.prototype, "install")
      .mockImplementation(
        (signal) =>
          new Promise((_resolve, reject) =>
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }),
          ),
      );
    const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-agy-owner-"));
    const settings = Schema.decodeUnknownSync(ServerSettings)({
      providerInstances: { antigravity: { driver: "antigravity" } },
    });
    const emit = vi.fn();
    const service = new ProviderAccountService(
      { stateDir: root, profilesRoot: root } as ServerConfigShape,
      { getSettings: Effect.succeed(settings) } as unknown as ServerSettingsShape,
      {} as TerminalManagerShape,
      emit,
      async () => {},
      async () => false,
    );
    const owner = {};
    const stranger = {};
    const instanceId = ProviderInstanceId.make("antigravity");
    try {
      const { handle } = await service.start(instanceId, false, owner, "install");
      await expect(service.cancel(handle, stranger)).rejects.toThrow("another connection");
      const oauth = await acquireInstanceLock(
        Path.join(root, "locks", "provider-oauth.lock.sqlite"),
      );
      oauth.release();
      await expect(
        acquireInstanceLock(Path.join(root, "providers", "antigravity", "install.lock.sqlite")),
      ).rejects.toThrow();
      await service.disconnect(owner);
      expect(emit.mock.calls.every(([, recipient]) => recipient === owner)).toBe(true);
      const lease = await acquireInstanceLock(
        Path.join(root, "locks", "provider-oauth.lock.sqlite"),
      );
      lease.release();
    } finally {
      await service.dispose();
      install.mockRestore();
      await FS.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Antigravity key sign-out", () => {
  const keyed = (instanceId: ProviderInstanceId, apiKey: string) =>
    Schema.decodeUnknownSync(ServerSettings)({
      providerInstances: {
        [instanceId]: { driver: "antigravity", config: { authMethod: "gemini-api-key", apiKey } },
      },
    });
  const run = async (input: { readonly storedAtExit: string; readonly failWrite?: boolean }) => {
    const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-agy-signout-"));
    const instanceId = ProviderInstanceId.make("agy-key");
    let exit!: (event: { exitCode: number; signal: number | null }) => void;
    const spawn = vi
      .spyOn(antigravityAccountProcess, "createAntigravityAccountProcess")
      .mockReturnValue({
        pid: 1,
        write() {},
        resize() {},
        kill() {},
        onData: () => () => {},
        onExit(callback) {
          exit = callback;
          return () => {};
        },
      });
    let settings = keyed(instanceId, "key-one-0123456789");
    const writes: unknown[] = [];
    let guardHeldDuringWrite = false;
    const events: Array<{ type: string; data: string }> = [];
    const service = new ProviderAccountService(
      { stateDir: root, profilesRoot: root } as ServerConfigShape,
      {
        getSettings: Effect.sync(() => settings),
        updateSettings: () => Effect.die("unexpected whole-map write"),
        updateSettingsWith: (build: unknown, options?: { heldAccountChanges?: string[] }) =>
          Effect.suspend(() => {
            guardHeldDuringWrite = options?.heldAccountChanges?.includes(instanceId) === true;
            // Another admission fails while the sign-out still holds the guard.
            const admission = Effect.runSync(
              Effect.void.pipe(withAccountAdmission(root, instanceId, "sendTurn"), Effect.exit),
            );
            guardHeldDuringWrite &&= admission._tag === "Failure";
            if (input.failWrite) return Effect.die("disk full");
            const patch = (build as (current: ServerSettings) => unknown)(settings);
            if (patch) writes.push(patch);
            return Effect.succeed(undefined);
          }),
      } as unknown as ServerSettingsShape,
      {} as TerminalManagerShape,
      (event) => events.push(event as { type: string; data: string }),
      async () => {},
      async () => false,
    );
    try {
      await service.start(instanceId, true);
      // A save rotates the key while the sign-out process runs.
      settings = keyed(instanceId, input.storedAtExit);
      exit({ exitCode: 0, signal: null });
      await vi.waitFor(() => expect(events.some((event) => event.type === "exited")).toBe(true));
      return { writes, guardHeldDuringWrite, events };
    } finally {
      await service.dispose();
      spawn.mockRestore();
      await FS.rm(root, { recursive: true, force: true });
    }
  };

  it("clears the signed-out key under the held guard and reports success after", async () => {
    const result = await run({ storedAtExit: "key-one-0123456789" });
    expect(result.guardHeldDuringWrite).toBe(true);
    expect(result.writes).toHaveLength(1);
    // The write clears the key, not merely writes something back.
    expect(result.writes[0]).toMatchObject({
      providerInstances: {
        "agy-key": { config: { apiKey: "", apiKeyRedacted: false } },
      },
    });
    expect(result.events.filter((event) => event.type === "exited")).toEqual([
      { handle: expect.any(String), instanceId: "agy-key", type: "exited", data: "0" },
    ]);
  });

  it("keeps a replacement key saved during the sign-out", async () => {
    const result = await run({ storedAtExit: "key-two-0123456789" });
    expect(result.writes).toEqual([]);
  });

  it("reports a failed key deletion instead of success", async () => {
    const result = await run({ storedAtExit: "key-one-0123456789", failWrite: true });
    expect(result.events.find((event) => event.type === "error")?.data).toContain(
      "could not remove the stored Gemini API key",
    );
    expect(result.events.find((event) => event.type === "exited")?.data).toBe("1");
  });
});

it("holds account admission through pending auth and releases it after cancellation exits", async () => {
  const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-agy-auth-guard-"));
  let exit!: (event: { exitCode: number; signal: number | null }) => void;
  const spawn = vi
    .spyOn(antigravityAccountProcess, "createAntigravityAccountProcess")
    .mockReturnValue({
      pid: 1,
      write() {},
      resize() {},
      kill() {
        exit({ exitCode: 1, signal: null });
      },
      onData() {
        return () => {};
      },
      onExit(callback) {
        exit = callback;
        return () => {};
      },
    });
  const instanceId = ProviderInstanceId.make("custom-antigravity");
  const settings = Schema.decodeUnknownSync(ServerSettings)({
    providerInstances: { [instanceId]: { driver: "antigravity" } },
  });
  const service = new ProviderAccountService(
    { stateDir: root, profilesRoot: root } as ServerConfigShape,
    { getSettings: Effect.succeed(settings) } as unknown as ServerSettingsShape,
    {} as TerminalManagerShape,
    () => {},
    async () => {},
    async () => false,
  );
  try {
    const started = await service.start(instanceId);
    const { handle } = started;
    // Antigravity has no fixed callback port, so a remote client has nothing to forward.
    expect(started).not.toHaveProperty("callbackPort");
    const failure = await Effect.runPromise(
      Effect.void.pipe(withAccountAdmission(root, instanceId, "sendTurn"), Effect.flip),
    );
    expect(failure.message).toContain("Account change in progress");
    await service.cancel(handle);
    await Effect.runPromise(Effect.void.pipe(withAccountAdmission(root, instanceId, "sendTurn")));
  } finally {
    await service.dispose();
    spawn.mockRestore();
    await FS.rm(root, { recursive: true, force: true });
  }
});
