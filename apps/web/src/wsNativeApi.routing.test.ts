import { ORCHESTRATION_WS_METHODS, WS_CHANNELS, WS_METHODS } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const localRequest = vi.fn<(...args: Array<unknown>) => Promise<unknown>>();
const remoteRequest = vi.fn<(...args: Array<unknown>) => Promise<unknown>>();
const release = vi.fn();
const remoteSubscribe = vi.fn(
  (_channel: string, _listener: (message: unknown) => void) => () => {},
);
let remoteProtocol = 55;
const retainEnvironment = vi.fn((_id: string) => ({
  ready: Promise.resolve({
    request: remoteRequest,
    subscribe: remoteSubscribe,
    serverProtocolVersion: remoteProtocol,
  }),
  release,
}));

vi.mock("./wsTransport", () => ({
  // Mirrors WsTransport.request: the environment router may claim a call before it goes local.
  WsTransport: class MockWsTransport {
    constructor(
      _url: unknown,
      private readonly environment?: {
        routeRequest?: (method: string, params: unknown, options: unknown) => unknown;
      },
    ) {}
    request = (method: string, params?: unknown, options?: unknown) =>
      this.environment?.routeRequest?.(method, params, options) ??
      localRequest(method, params, options);
    subscribe = () => () => {};
    getLatestPush() {
      return null;
    }
  },
}));

vi.mock("./environmentConnections", () => ({
  getObservedEnvironmentRows: () => [{ id: "a".repeat(32), name: "build box" }],
  observeEnvironmentRows: () => {},
  resetEnvironmentConnections: () => {},
  retainEnvironment: (id: string) => retainEnvironment(id),
}));

const REMOTE = "a".repeat(32);

async function setup(
  rows: {
    threads?: Array<Record<string, unknown>>;
    projects?: Array<Record<string, unknown>>;
  } = {},
) {
  const { useStore } = await import("./store");
  useStore.setState({
    environmentSequences: { [REMOTE]: 1 },
    projects: (rows.projects ?? []) as never,
    threads: (rows.threads ?? []) as never,
  });
  const { createWsNativeApi } = await import("./wsNativeApi");
  return { api: createWsNativeApi() };
}

beforeEach(() => {
  vi.resetModules();
  localRequest.mockReset().mockResolvedValue("local");
  remoteRequest.mockReset().mockResolvedValue("remote");
  release.mockReset();
  remoteSubscribe.mockClear();
  retainEnvironment.mockClear();
});

describe("environment routing", () => {
  it("routes an explicit environment id remotely and strips it from the body", async () => {
    const { api } = await setup();
    await api.projects.listEntries({ cwd: "/home/user/repo", environmentId: REMOTE });
    expect(retainEnvironment).toHaveBeenCalledWith(REMOTE);
    expect(remoteRequest).toHaveBeenCalledWith(
      WS_METHODS.projectsListEntries,
      { cwd: "/home/user/repo" },
      undefined,
    );
    expect(localRequest).not.toHaveBeenCalledWith(
      WS_METHODS.projectsListEntries,
      expect.anything(),
      expect.anything(),
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("looks up a thread's environment and keeps unknown ids local", async () => {
    const { api } = await setup({
      threads: [{ id: "remote-thread", projectId: "remote-project", environmentId: REMOTE }],
    });
    await api.terminal.close({ threadId: "remote-thread", terminalId: "default" } as never);
    expect(remoteRequest).toHaveBeenCalledWith(
      WS_METHODS.terminalClose,
      expect.objectContaining({ threadId: "remote-thread" }),
      undefined,
    );
    remoteRequest.mockClear();
    await api.terminal.close({ threadId: "unknown-thread", terminalId: "default" } as never);
    expect(remoteRequest).not.toHaveBeenCalled();
    expect(localRequest).toHaveBeenCalledWith(
      WS_METHODS.terminalClose,
      expect.objectContaining({ threadId: "unknown-thread" }),
      undefined,
    );
  });

  it("keeps preview sessions local for remote threads and lists servers on the remote", async () => {
    const { api } = await setup({
      threads: [{ id: "remote-thread", projectId: "remote-project", environmentId: REMOTE }],
    });
    await api.preview.open({ threadId: "remote-thread" } as never);
    expect(localRequest).toHaveBeenCalledWith(
      WS_METHODS.previewOpen,
      { threadId: "remote-thread" },
      undefined,
    );
    await api.preview.listLocalServers({}, REMOTE);
    expect(remoteRequest).toHaveBeenCalledWith(WS_METHODS.previewListLocalServers, {}, undefined);
    expect(remoteRequest).not.toHaveBeenCalledWith(
      WS_METHODS.previewOpen,
      expect.anything(),
      expect.anything(),
    );
  });

  it("runs provider sign-in on the remote named by the caller", async () => {
    const { api } = await setup();
    const profiles = api.profiles!;
    await profiles.loginStart({ instanceId: "codex" as never, environmentId: REMOTE });
    expect(remoteRequest).toHaveBeenCalledWith(
      WS_METHODS.providerAccountLoginStart,
      { instanceId: "codex" },
      undefined,
    );
    await profiles.loginStart({ instanceId: "codex" as never });
    expect(localRequest).toHaveBeenCalledWith(
      WS_METHODS.providerAccountLoginStart,
      { instanceId: "codex" },
      undefined,
    );
    for (const [call, method, body] of [
      [
        () => profiles.input({ handle: "h", data: "x", environmentId: REMOTE } as never),
        WS_METHODS.providerAccountInput,
        { handle: "h", data: "x" },
      ],
      [
        () => profiles.cancel({ handle: "h", environmentId: REMOTE } as never),
        WS_METHODS.providerAccountCancel,
        { handle: "h" },
      ],
      [
        () => profiles.logout({ instanceId: "codex", environmentId: REMOTE } as never),
        WS_METHODS.providerAccountLogout,
        { instanceId: "codex" },
      ],
      [
        () => profiles.accountStatus({ instanceId: "codex", environmentId: REMOTE } as never),
        WS_METHODS.providerAccountStatus,
        { instanceId: "codex" },
      ],
    ] as const) {
      remoteRequest.mockClear();
      await call();
      expect(remoteRequest).toHaveBeenCalledWith(method, body, undefined);
    }
  });

  it("keeps an account call local when it names no environment, even with a remote thread", async () => {
    const { api } = await setup({
      threads: [{ id: "remote-thread", projectId: "remote-project", environmentId: REMOTE }],
    });
    // A caller passing a wider object: the thread must not move the sign-out to the remote.
    await api.profiles!.logout({ instanceId: "codex", threadId: "remote-thread" } as never);
    expect(remoteRequest).not.toHaveBeenCalled();
    expect(localRequest).toHaveBeenCalledWith(
      WS_METHODS.providerAccountLogout,
      expect.objectContaining({ instanceId: "codex" }),
      undefined,
    );
  });

  it("subscribes to sign-in events and config updates on the remote", async () => {
    await setup();
    const { onProviderAccountEvent, onServerConfigUpdated } = await import("./wsNativeApi");
    const events = vi.fn();
    const stopEvents = onProviderAccountEvent(events, REMOTE);
    const stopConfig = onServerConfigUpdated(vi.fn(), REMOTE);
    await vi.waitFor(() => expect(remoteSubscribe).toHaveBeenCalledTimes(2));
    expect(remoteSubscribe.mock.calls.map(([channel]) => channel)).toEqual([
      WS_CHANNELS.providerAccountEvent,
      WS_CHANNELS.serverConfigUpdated,
    ]);
    remoteSubscribe.mock.calls[0]![1]({ data: { handle: "h", type: "exited", data: "0" } });
    expect(events).toHaveBeenCalledWith({ handle: "h", type: "exited", data: "0" });
    stopEvents();
    stopConfig();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("reports a replaced remote socket to sign-in subscribers", async () => {
    await setup();
    const { onProviderAccountEvent } = await import("./wsNativeApi");
    const ownerLost = vi.fn();
    const stop = onProviderAccountEvent(vi.fn(), REMOTE, ownerLost);
    await vi.waitFor(() => expect(remoteSubscribe).toHaveBeenCalledTimes(2));
    expect(remoteSubscribe.mock.calls.map(([channel]) => channel)).toEqual([
      WS_CHANNELS.providerAccountEvent,
      WS_CHANNELS.serverWelcome,
    ]);
    expect(ownerLost).not.toHaveBeenCalled();
    // A new socket opens with its own welcome.
    remoteSubscribe.mock.calls[1]![1]({ data: {} });
    expect(ownerLost).toHaveBeenCalledOnce();
    stop();
  });

  it("reads a remote's server config there and the local one without a body", async () => {
    const { api } = await setup();
    remoteRequest.mockRejectedValueOnce(new Error("remote config"));
    await expect(api.server.getConfig(REMOTE)).rejects.toThrow("remote config");
    expect(remoteRequest).toHaveBeenCalledWith(WS_METHODS.serverGetConfig, {}, undefined);
    localRequest.mockRejectedValueOnce(new Error("local config"));
    await expect(api.server.getConfig()).rejects.toThrow("local config");
    // No trailing undefined: a local call keeps its exact old shape.
    expect(localRequest).toHaveBeenLastCalledWith(WS_METHODS.serverGetConfig, undefined, undefined);
  });

  it("refuses mutations on offline rows and actions remotes cannot run", async () => {
    const { api } = await setup({
      threads: [
        {
          id: "offline-thread",
          projectId: "remote-project",
          environmentId: REMOTE,
          offlineAt: "2026-12-01T00:00:00.000Z",
        },
        { id: "online-thread", projectId: "remote-project", environmentId: REMOTE },
      ],
    });
    await expect(
      api.terminal.close({ threadId: "offline-thread", terminalId: "default" } as never),
    ).rejects.toThrow(/Reconnect to this remote environment/);
    await expect(
      api.orchestration.dispatchCommand({
        type: "workflow.start",
        threadId: "online-thread",
      } as never),
    ).rejects.toThrow(/unavailable on remote environments/);
    expect(remoteRequest).not.toHaveBeenCalledWith(
      ORCHESTRATION_WS_METHODS.dispatchCommand,
      expect.anything(),
      expect.anything(),
    );
  });

  it("asks for an environment when a path belongs to more than one", async () => {
    const { api } = await setup({
      projects: [
        { id: "local-project", cwd: "/srv/repo", environmentId: "local" },
        { id: "remote-project", cwd: "/srv/repo", environmentId: REMOTE },
      ],
    });
    await expect(api.projects.listEntries({ cwd: "/srv/repo/src" } as never)).rejects.toThrow(
      /Select the workspace environment/,
    );
  });
});

describe("remote runtime gating", () => {
  it("refuses a method newer than the remote's protocol before sending it", async () => {
    const { assertRemoteSupports, RemoteRuntimeTooOldError } =
      await import("./remoteRuntimeTooOld");
    expect(() =>
      assertRemoteSupports("thread.share", 55, "build box", { "thread.share": 56 }),
    ).toThrow(RemoteRuntimeTooOldError);
    expect(() =>
      assertRemoteSupports("thread.share", 55, "build box", { "thread.share": 56 }),
    ).toThrow("Update the runtime on build box to use this feature.");
    expect(() =>
      assertRemoteSupports("thread.share", 56, "build box", { "thread.share": 56 }),
    ).not.toThrow();
    expect(() => assertRemoteSupports("thread.read", 40, "build box", {})).not.toThrow();
  });

  it("routes to a remote inside the window using its reported protocol", async () => {
    remoteProtocol = 55;
    const { api } = await setup();
    await api.projects.listEntries({ cwd: "/srv", environmentId: REMOTE });
    expect(remoteRequest).toHaveBeenCalledOnce();
  });
});
