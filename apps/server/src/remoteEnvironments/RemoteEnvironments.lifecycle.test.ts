import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvironmentId, F5_PROTOCOL_VERSION, ProjectId, ThreadId } from "@t3tools/contracts";
import type { RemoteEnvironmentView } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteEnvironments, type RemoteEnvironmentEvent } from "./RemoteEnvironments";
import {
  RemoteNothingInstalledError,
  RemoteRouteError,
  RemoteTransportError,
  type RemoteConnection,
  type connectSshRoute,
} from "./sshRoute";

type Index = NonNullable<RemoteEnvironmentView["index"]>;
type ConnectInput = Parameters<typeof connectSshRoute>[0];
const ENVIRONMENT = "00000000-0000-4000-8000-000000000001";
const TOKEN = "f".repeat(64);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fakeConnection(environmentId = ENVIRONMENT) {
  let lose!: () => void;
  const lost = new Promise<void>((resolve) => {
    lose = resolve;
  });
  const connection: RemoteConnection = {
    descriptor: {
      environmentId: EnvironmentId.makeUnsafe(environmentId),
      version: "1.0.0",
      protocolVersion: F5_PROTOCOL_VERSION,
      minClientProtocolVersion: F5_PROTOCOL_VERSION,
      socket: "/tmp/f5-test.sock",
      token: TOKEN,
      platform: "linux-arm64",
      activeTurns: 0,
    },
    socket: "/tmp/f5-test.sock",
    lost,
    check: vi.fn(async () => true),
    stopServer: vi.fn(async () => {}),
    installLatest: vi.fn(async () => "1.0.1"),
    stageUpdate: vi.fn(async () => undefined),
    forwardPort: vi.fn(async (remotePort: number) => 40_000 + (remotePort % 1000)),
    cancelForward: vi.fn(async () => {}),
    uninstall: vi.fn(async () => {}),
    close: vi.fn(async () => {
      lose();
    }),
  };
  return { connection, lose };
}

function index(active: boolean): Index {
  return {
    updatedAt: new Date().toISOString(),
    projects: [
      {
        id: ProjectId.makeUnsafe("project-1"),
        name: "repo",
        cwd: "/home/user/repo",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    threads: [
      {
        id: ThreadId.makeUnsafe("thread-1"),
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Fix the build",
        updatedAt: "2026-12-01T00:00:00.000Z",
        active,
      },
    ],
  };
}

async function setup(
  options: Partial<ConstructorParameters<typeof RemoteEnvironments>[0]> & {
    connector: (input: ConnectInput) => Promise<RemoteConnection | undefined>;
  },
) {
  const directory = await mkdtemp(join(tmpdir(), "f5-environments-"));
  const events: RemoteEnvironmentEvent[] = [];
  const base = {
    stateDir: directory,
    installationRoot: directory,
    profileId: "default",
    publish: () => {},
    observe: (event: RemoteEnvironmentEvent) => events.push(event),
    readIndex: async () => ({ index: index(false), providers: ["codex"] }),
    retryDelaysMs: [1, 1, 1, 1, 1],
    ...options,
  };
  const service = new RemoteEnvironments(
    base as ConstructorParameters<typeof RemoteEnvironments>[0],
  );
  cleanups.push(async () => {
    await service.close();
    await rm(directory, { force: true, recursive: true });
  });
  await service.load();
  return { service, directory, events, base };
}

it("retries a lost in-use transport five times, then settles disconnected", async () => {
  const first = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(first.connection)
    .mockRejectedValue(new RemoteTransportError("unreachable"));
  const { service, events } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  const route = service.route(id, () => {});
  expect(route.status).toBe(200);
  first.lose();
  await vi.waitFor(() =>
    expect(service.list()[0]).toMatchObject({
      status: "disconnected",
      reason: "SSH reconnect attempts exhausted.",
      outcomeClass: "transport",
    }),
  );
  expect(connector).toHaveBeenCalledTimes(6);
  expect(events.filter((event) => event.kind === "retry").map((event) => event.attempt)).toEqual([
    1, 2, 3, 4, 5,
  ]);
});

it("never retries after a refusal", async () => {
  const first = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(first.connection)
    .mockRejectedValue(
      new RemoteRouteError({ status: "refused", reason: "sign in", outcomeClass: "auth" }),
    );
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  service.route(id, () => {});
  first.lose();
  await vi.waitFor(() =>
    expect(service.list()[0]).toMatchObject({ status: "refused", outcomeClass: "auth" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(connector).toHaveBeenCalledTimes(2);
});

it("reports a failed first connect once and leaves retry to the user", async () => {
  const connector = vi.fn(async () => {
    throw new RemoteTransportError("The SSH connection failed or the host is unavailable.");
  });
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(connector).toHaveBeenCalledOnce();
  expect(service.list()[0]).toMatchObject({ status: "error", outcomeClass: "transport" });
});

it("disconnects after the idle period unless the remote stays connected", async () => {
  const idle = fakeConnection();
  const pinned = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(idle.connection)
    .mockResolvedValueOnce(pinned.connection);
  const { service } = await setup({ connector, idleMs: 20 });
  const a = await service.add({ name: "idle", routes: [{ kind: "ssh", host: "idle" }] });
  const b = await service.add({
    name: "pinned",
    routes: [{ kind: "ssh", host: "pinned" }],
    stayConnected: true,
  });
  await service.connect(a.id);
  await service.connect(b.id);
  // The idle close waits for the in-flight index refresh (a disk write) before the status
  // changes, so wait for the status instead of sleeping a fixed time a loaded runner outlasts.
  await vi.waitFor(
    () => expect(service.list().map((row) => row.status)).toEqual(["disconnected", "connected"]),
    { timeout: 5_000 },
  );
  expect(idle.connection.close).toHaveBeenCalled();
  // Several more idle periods pass, and the pinned remote stays connected.
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(service.list()[1]?.status).toBe("connected");
  expect(pinned.connection.close).not.toHaveBeenCalled();
});

it("keeps a session-bound remote connected while a turn runs, then disconnects", async () => {
  const live = fakeConnection();
  let active = true;
  const { service } = await setup({
    connector: async () => live.connection,
    idleMs: 20,
    readIndex: async () => ({ index: index(active), providers: [] }),
  });
  const { id } = await service.add({
    name: "bound",
    routes: [{ kind: "ssh", host: "bound" }],
    keepRunning: false,
  });
  await service.connect(id);
  // The turn count arrives with the index refresh after connect, not with the connect itself,
  // so wait for it instead of sleeping a fixed time that a loaded runner can outlast.
  await vi.waitFor(() =>
    expect(service.list()[0]).toMatchObject({ status: "connected", activeTurns: 1 }),
  );
  // Several idle periods pass with the turn still running, and the remote stays connected.
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(service.list()[0]).toMatchObject({ status: "connected", activeTurns: 1 });
  expect(live.connection.close).not.toHaveBeenCalled();
  active = false;
  await vi.waitFor(() => expect(service.list()[0]?.status).toBe("disconnected"));
});

it("serves the persisted index offline after a restart", async () => {
  const live = fakeConnection();
  const { service, base } = await setup({ connector: async () => live.connection });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  await vi.waitFor(() => expect(service.list()[0]?.index?.threads).toHaveLength(1));
  await service.disconnect(id);
  const restarted = new RemoteEnvironments({
    ...(base as ConstructorParameters<typeof RemoteEnvironments>[0]),
    connector: vi.fn(),
  });
  await restarted.load();
  try {
    expect(restarted.list()[0]).toMatchObject({
      status: "disconnected",
      index: { threads: [{ title: "Fix the build", active: false }] },
    });
  } finally {
    await restarted.close();
  }
});

it("pins the identity, refuses a mismatch and reconnects after forgetting it", async () => {
  const pins: Array<string | undefined> = [];
  let mismatch = false;
  const connector = vi.fn(async (input: ConnectInput) => {
    pins.push(input.record.pinnedEnvironmentId);
    if (mismatch && input.record.pinnedEnvironmentId)
      throw new RemoteRouteError({
        status: "refused",
        reason: "different environment",
        outcomeClass: "identity",
      });
    return fakeConnection(mismatch ? "00000000-0000-4000-8000-000000000002" : ENVIRONMENT)
      .connection;
  });
  const { service } = await setup({ connector });
  const added = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(added.id);
  expect(service.list()[0]?.pinnedEnvironmentId).toBe(ENVIRONMENT);
  await service.disconnect(added.id);
  mismatch = true;
  await service.connect(added.id);
  expect(service.list()[0]).toMatchObject({ status: "refused", outcomeClass: "identity" });
  const { id: _id, pinnedEnvironmentId: _pin, ...settings } = service.list()[0]!;
  await service.update(added.id, { name: settings.name, routes: settings.routes }, true);
  await service.connect(added.id);
  expect(pins).toEqual([undefined, ENVIRONMENT, undefined]);
  expect(service.list()[0]).toMatchObject({
    status: "connected",
    pinnedEnvironmentId: "00000000-0000-4000-8000-000000000002",
  });
});

it("uninstalls in order, clears the pin and index, and requires the typed name", async () => {
  const actions: Array<string | undefined> = [];
  const { service, directory } = await setup({
    connector: async (input) => {
      actions.push(input.action);
      return input.action === "uninstall" ? undefined : fakeConnection().connection;
    },
  });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  await vi.waitFor(() => expect(service.list()[0]?.index).toBeDefined());
  await expect(service.uninstall(id, "wrong")).rejects.toThrow(/Type the current/);
  await service.uninstall(id, "host");
  expect(actions).toEqual([undefined, "uninstall"]);
  const row = service.list()[0]!;
  expect(row).toMatchObject({ status: "disconnected", installed: false });
  expect(row.pinnedEnvironmentId).toBeUndefined();
  expect(row.index).toBeUndefined();
  await expect(readFile(join(directory, "remote", id, "index.json"))).rejects.toThrow();
});

it("reports stop on a host without a runtime instead of succeeding", async () => {
  const { service } = await setup({
    connector: async () => {
      throw new RemoteNothingInstalledError();
    },
  });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await expect(service.connect(id, "stop")).rejects.toBeInstanceOf(RemoteNothingInstalledError);
  expect(service.list()[0]).toMatchObject({
    status: "disconnected",
    installed: false,
    outcomeClass: "not-installed",
  });
});

it("checks every live transport when the process wakes from sleep", async () => {
  const live = fakeConnection();
  let offset = 0;
  const { service, events } = await setup({
    connector: async () => live.connection,
    now: () => Date.now() + offset,
    wakeIntervalMs: 10,
    wakeDriftMs: 500,
  });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  offset += 5000;
  await vi.waitFor(() => expect(live.connection.check).toHaveBeenCalled());
  expect(events.some((event) => event.kind === "wake" && event.checked === 1)).toBe(true);
});

it("records secret-free transitions and persists them for support bundles", async () => {
  const live = fakeConnection();
  const { service, directory, events } = await setup({ connector: async () => live.connection });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "alias" }] });
  await service.connect(id);
  await service.close();
  const transitions = service.transitions();
  expect(transitions.map((entry) => entry.status)).toEqual(["connecting", "connected"]);
  expect(transitions[1]).toMatchObject({ id, host: "alias", action: "connect", attempt: 0 });
  const persisted = await readFile(join(directory, "remote", "transitions.json"), "utf8");
  expect(JSON.parse(persisted)).toHaveLength(2);
  expect(persisted).not.toContain(TOKEN);
  expect(JSON.stringify(events)).not.toContain(TOKEN);
  expect(service.list()[0]?.lastConnectedAt).toEqual(expect.any(String));
});

it("treats a connected remote as installed, even right after a first install", async () => {
  const live = fakeConnection();
  const { service } = await setup({
    connector: async (input) => {
      input.onState({ status: "connecting", installed: false });
      return live.connection;
    },
  });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  expect(service.list()[0]).toMatchObject({ status: "connected", installed: true });
  // Pointing the record at another host forgets what was known about the old one.
  await service.update(id, { name: "host", routes: [{ kind: "ssh", host: "other" }] });
  expect(service.list()[0]?.installed).toBeUndefined();
  expect(service.list()[0]?.lastConnectedAt).toBeUndefined();
});

it("settles an idle remote that loses its transport without a failure class", async () => {
  const live = fakeConnection();
  const { service } = await setup({ connector: async () => live.connection });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  live.lose();
  await vi.waitFor(() =>
    expect(service.list()[0]).toMatchObject({
      status: "disconnected",
      reason: "SSH connection closed.",
    }),
  );
  expect(service.list()[0]?.outcomeClass).toBeUndefined();
  // The loss is not attributed to the connect attempt that ended long before.
  expect(service.transitions().at(-1)).toMatchObject({ attempt: 0, durationMs: 0 });
});

it("records each failed retry, ends the attempt when it settles and hides raw error text", async () => {
  const first = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(first.connection)
    .mockRejectedValueOnce(new Error("EACCES: open '/Users/alice/.f5/x'"))
    .mockRejectedValue(new RemoteTransportError("unreachable"));
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  service.route(id, () => {});
  first.lose();
  await vi.waitFor(() =>
    expect(service.list()[0]?.reason).toBe("SSH reconnect attempts exhausted."),
  );
  const failures = service
    .transitions()
    .filter((entry) => entry.status === "connecting" && entry.outcomeClass);
  expect(failures.length).toBeGreaterThanOrEqual(4);
  expect(failures[0]).toMatchObject({
    outcomeClass: "runtime",
    reason: "The remote connection failed. The server log has details.",
  });
  expect(JSON.stringify(service.transitions())).not.toContain("/Users/alice");
});

it("keeps the last connected time across a restart and sets it only on connect", async () => {
  const live = fakeConnection();
  let now = Date.parse("2026-12-01T10:00:00.000Z");
  const first = await setup({ connector: async () => live.connection, now: () => now });
  const { id } = await first.service.add({
    name: "host",
    routes: [{ kind: "ssh", host: "host" }],
  });
  await first.service.connect(id);
  now += 60_000;
  // A later state update while connected (an index refresh) keeps the original time.
  await first.service.disconnect(id);
  await first.service.close();
  const second = await setup({
    connector: async () => live.connection,
    stateDir: first.directory,
    installationRoot: first.directory,
  });
  expect(second.service.list()[0]?.lastConnectedAt).toBe("2026-12-01T10:00:00.000Z");
});

it("reports open gateway streams as one total and ignores late releases of old connections", async () => {
  const first = fakeConnection();
  const second = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(first.connection)
    .mockResolvedValueOnce(second.connection);
  const { service, events } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  const old = service.route(id, () => {});
  await service.disconnect(id);
  await service.connect(id);
  const live = service.route(id, () => {});
  const before = events.filter((event) => event.kind === "gateway").length;
  if (old.status === 200) old.release();
  expect(events.filter((event) => event.kind === "gateway")).toHaveLength(before);
  expect(events.filter((event) => event.kind === "gateway").at(-1)).toMatchObject({ streams: 1 });
  if (live.status === 200) live.release();
});

it("shows a runtime staged in the background and logs the staging outcome", async () => {
  const staged = fakeConnection();
  let finish!: (version: string) => void;
  staged.connection.stageUpdate = vi.fn(
    () => new Promise<string | undefined>((resolve) => (finish = resolve)),
  );
  const failing = fakeConnection();
  failing.connection.stageUpdate = vi.fn(async () => {
    throw new Error("transport lost");
  });
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(staged.connection)
    .mockResolvedValueOnce(failing.connection);
  const { service, events } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  // Connecting never waits for staging.
  expect(service.list()[0]).toMatchObject({ status: "connected" });
  expect(service.list()[0]?.updateStaged).toBeUndefined();
  finish("1.0.1");
  await vi.waitFor(() =>
    expect(service.list()[0]).toMatchObject({ status: "connected", updateStaged: "1.0.1" }),
  );
  expect(events).toContainEqual({ kind: "stage", id, outcome: "staged", version: "1.0.1" });
  await service.disconnect(id);
  await service.connect(id);
  await vi.waitFor(() =>
    expect(events).toContainEqual({
      kind: "stage",
      id,
      outcome: "failed",
      reason: "The remote connection failed. The server log has details.",
    }),
  );
  expect(service.list()[0]).toMatchObject({ status: "connected" });
});

it("marks only retry attempts as reconnects, so they never restart the remote for an update", async () => {
  const first = fakeConnection();
  const second = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(first.connection)
    .mockResolvedValueOnce(second.connection);
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  expect(connector.mock.calls[0]?.[0].reconnect).toBeUndefined();
  // In use, so a transport loss retries.
  service.route(id, () => {});
  first.lose();
  await vi.waitFor(() => expect(connector).toHaveBeenCalledTimes(2));
  expect(connector.mock.calls[1]?.[0].reconnect).toBe(true);
});

it("updates a connected remote by replacing its connection", async () => {
  const first = fakeConnection();
  const second = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(first.connection)
    .mockResolvedValueOnce(second.connection);
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  await service.connect(id, "update");
  expect(connector).toHaveBeenCalledTimes(2);
  expect(connector.mock.calls[1]?.[0].action).toBe("update");
  expect(first.connection.close).toHaveBeenCalled();
  expect(service.list()[0]).toMatchObject({ status: "connected" });
});

it("shares one connection check per host and ends checks on shutdown", async () => {
  let started = 0;
  const connector = vi.fn(
    (input: ConnectInput) =>
      new Promise<RemoteConnection | undefined>((_, reject) => {
        if (input.action === "test") started++;
        input.signal.addEventListener("abort", () => reject(input.signal.reason));
      }),
  );
  const { service } = await setup({ connector });
  const first = service.test({ host: "devbox" });
  const again = service.test({ host: "devbox" });
  expect(again).toBe(first);
  // Consent changes what the check may do, so it runs separately.
  const consented = service.test({ host: "devbox", allowUnverifiedHostKey: true });
  expect(consented).not.toBe(first);
  await vi.waitFor(() => expect(started).toBe(2));
  await service.close();
  await expect(first).rejects.toBeDefined();
  await expect(consented).rejects.toBeDefined();
  await expect(service.test({ host: "devbox" })).rejects.toThrow("shutting down");
});

it("forwards remote ports, reuses them, caps them and keeps the remote from idling out", async () => {
  const { connection } = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValue(connection);
  const { service, events } = await setup({ connector, idleMs: 20 });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await expect(service.forwardPort(id, 5173)).rejects.toThrow("Connect to host");
  await service.connect(id);
  const forward = await service.forwardPort(id, 5173);
  expect(forward).toEqual({
    remotePort: 5173,
    localPort: 40_173,
    localUrl: "http://127.0.0.1:40173",
  });
  expect(await service.forwardPort(id, 5173)).toEqual(forward);
  expect(connection.forwardPort).toHaveBeenCalledTimes(1);
  expect(service.list()[0]?.forwards).toEqual([forward]);
  expect(events).toContainEqual({ kind: "forward", id, remotePort: 5173, open: 1 });

  // An open forward counts as a user: the idle timer does not close the connection.
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(service.list()[0]?.status).toBe("connected");

  for (let port = 3000; port < 3015; port++) await service.forwardPort(id, port);
  await expect(service.forwardPort(id, 9000)).rejects.toThrow("At most 16 ports");

  for (let port = 3000; port < 3015; port++) await service.closeForward(id, port);
  await service.closeForward(id, 5173);
  expect(connection.cancelForward).toHaveBeenCalledWith(40_173, 5173);
  expect(service.list()[0]?.forwards).toBeUndefined();
  await vi.waitFor(() => expect(service.list()[0]?.status).toBe("disconnected"));
});

it("drops forwards with the connection", async () => {
  const first = fakeConnection();
  const second = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(first.connection)
    .mockResolvedValueOnce(second.connection);
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  await service.forwardPort(id, 5173);
  await service.disconnect(id);
  expect(service.list()[0]?.forwards).toBeUndefined();
  await service.connect(id);
  expect(service.list()[0]?.forwards).toBeUndefined();
  await service.forwardPort(id, 5173);
  expect(second.connection.forwardPort).toHaveBeenCalledWith(5173);
});

it("keeps sign-in callback forwards apart from preview forwards of the same port", async () => {
  const { connection } = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValue(connection);
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  const preview = await service.forwardPort(id, 1455);
  const callback = await service.openCallbackForward(id, 1455);
  expect(callback).toMatchObject({ localPort: 1455, localUrl: "http://127.0.0.1:1455" });
  expect(connection.forwardPort).toHaveBeenLastCalledWith(1455, 1455);
  expect(connection.cancelForward).not.toHaveBeenCalled();
  // Opening it again reuses it; it is never listed with the preview forwards.
  await service.openCallbackForward(id, 1455);
  expect(connection.forwardPort).toHaveBeenCalledTimes(2);
  expect(service.list()[0]?.forwards).toEqual([preview]);
  await service.closeCallbackForward(id, 1455);
  expect(connection.cancelForward).toHaveBeenCalledWith(1455, 1455);
  expect(service.list()[0]?.forwards).toEqual([preview]);
});

it("leaves the preview forward alone when a callback port cannot be bound", async () => {
  const { connection } = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValue(connection);
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  const preview = await service.forwardPort(id, 1455);
  vi.mocked(connection.forwardPort).mockRejectedValueOnce(new Error("port in use"));
  await expect(service.openCallbackForward(id, 1455)).rejects.toThrow("port in use");
  expect(connection.cancelForward).not.toHaveBeenCalled();
  expect(service.list()[0]?.forwards).toEqual([preview]);
  // Nothing to close, and no failure for it.
  await service.closeCallbackForward(id, 1455);
  expect(connection.cancelForward).not.toHaveBeenCalled();
});

it("closes a callback forward on its own after the login timeout, then idles out", async () => {
  const { connection } = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValue(connection);
  const { service } = await setup({ connector, idleMs: 20, callbackForwardMs: 150 });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  await service.openCallbackForward(id, 1455);
  // An open callback forward keeps the connection through the idle timeout.
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(service.list()[0]?.status).toBe("connected");
  expect(connection.close).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(connection.cancelForward).toHaveBeenCalledWith(1455, 1455));
  await vi.waitFor(() => expect(service.list()[0]?.status).toBe("disconnected"));
});

it("keeps a callback forward reopened while its expiry close waited in the queue", async () => {
  const { connection } = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValue(connection);
  const { service } = await setup({ connector, callbackForwardMs: 100 });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  await service.forwardPort(id, 5173);
  await service.openCallbackForward(id, 1455);
  // A slow operation holds the queue.
  let release!: () => void;
  vi.mocked(connection.cancelForward).mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  const slow = service.closeForward(id, 5173);
  // A new login reopens the forward and waits behind it; then the old expiry fires and queues
  // its close behind the reopen.
  const reopened = service.openCallbackForward(id, 1455);
  await new Promise((resolve) => setTimeout(resolve, 150));
  release();
  await slow;
  await reopened;
  // Queued after the expiry close, so the close has run once this settles.
  await service.closeForward(id, 5173);
  // The expiry belonged to the earlier login, so the reopened forward stays bound.
  expect(connection.cancelForward).not.toHaveBeenCalledWith(1455, 1455);
  // Its own expiry still closes it.
  await vi.waitFor(() => expect(connection.cancelForward).toHaveBeenCalledWith(1455, 1455));
});

it("retries a callback forward whose cancel failed instead of dropping it", async () => {
  const { connection } = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValue(connection);
  const { service } = await setup({ connector, idleMs: 20, callbackRetryMs: 150 });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  await service.openCallbackForward(id, 1455);
  vi.mocked(connection.cancelForward).mockRejectedValueOnce(new Error("cancel failed"));
  await expect(service.closeCallbackForward(id, 1455)).rejects.toThrow("cancel failed");
  // Still held, so the connection stays up until the retry releases it.
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(service.list()[0]?.status).toBe("connected");
  await vi.waitFor(() => expect(connection.cancelForward).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(service.list()[0]?.status).toBe("disconnected"));
});

it("drops callback forwards with the connection and does not restore them", async () => {
  const first = fakeConnection();
  const second = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(first.connection)
    .mockResolvedValueOnce(second.connection);
  const { service } = await setup({ connector, retryDelaysMs: [0] });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  await service.openCallbackForward(id, 1455);
  first.lose();
  // The status still reads connected until the loss is handled, so wait for the reconnect.
  await vi.waitFor(() => {
    expect(connector).toHaveBeenCalledTimes(2);
    expect(service.list()[0]?.status).toBe("connected");
  });
  expect(second.connection.forwardPort).not.toHaveBeenCalled();
  await service.closeCallbackForward(id, 1455);
  expect(second.connection.cancelForward).not.toHaveBeenCalled();
  expect(first.connection.cancelForward).not.toHaveBeenCalled();
});

it("restores forwards on their old local ports after an automatic reconnect", async () => {
  const first = fakeConnection();
  const second = fakeConnection();
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValueOnce(first.connection)
    .mockResolvedValueOnce(second.connection);
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  const forward = await service.forwardPort(id, 5173);
  // The open forward is what keeps the remote in use, so losing the transport retries.
  first.lose();
  // The status still reads connected until the loss is handled, so wait for the reconnect.
  await vi.waitFor(() => {
    expect(connector).toHaveBeenCalledTimes(2);
    expect(service.list()[0]?.status).toBe("connected");
    expect(second.connection.forwardPort).toHaveBeenCalledWith(5173, forward.localPort);
  });
  expect(service.list()[0]?.forwards).toEqual([forward]);
});

it("keeps a forward listed when SSH fails to cancel it", async () => {
  const { connection } = fakeConnection();
  vi.mocked(connection.cancelForward).mockRejectedValueOnce(new Error("mux refused"));
  const connector = vi
    .fn<(input: ConnectInput) => Promise<RemoteConnection | undefined>>()
    .mockResolvedValue(connection);
  const { service } = await setup({ connector });
  const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
  await service.connect(id);
  const forward = await service.forwardPort(id, 5173);
  await expect(service.closeForward(id, 5173)).rejects.toThrow("mux refused");
  expect(service.list()[0]?.forwards).toEqual([forward]);
  await service.closeForward(id, 5173);
  expect(service.list()[0]?.forwards).toBeUndefined();
});
