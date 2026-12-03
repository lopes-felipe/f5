import {
  noteWsSynchronized,
  noteWsResynchronizing,
  noteWsSynchronizationError,
} from "./wsConnectionState";
import { serverBootstrapFixture } from "./test/serverBootstrap";
import {
  F5_PROTOCOL_MIN_SERVER,
  F5_PROTOCOL_VERSION,
  F5_UPGRADE_REQUIRED_CLOSE_CODE,
} from "@t3tools/contracts";
import {
  getProtocolState,
  getServerSendLimits,
  resetProtocolStateForTests,
  protocolFetch,
} from "./protocolState";
import {
  ORCHESTRATION_WS_METHODS,
  WS_CHANNELS,
  WS_METHOD_SINCE_PROTOCOL,
  WS_METHODS,
} from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_UPDATE_TIMEOUT_MS } from "@t3tools/shared/providerUpdate";

import {
  getSlowRpcRequests,
  resetRequestLatencyStateForTests,
  SLOW_RPC_THRESHOLD_MS,
} from "./requestLatencyState";
import { getWsConnectionState, resetWsConnectionStateForTests } from "./wsConnectionState";
import {
  isQueryRetryable,
  jitterReconnectDelay,
  ORPHAN_RELEASE_GRACE_MS,
  REMOTE_PROTOCOL_REJECTED_MESSAGE,
  UnconfirmedSubmissionError,
  WsRequestError,
  WsTransport,
} from "./wsTransport";
import { readRpcDiagnostics, resetRpcDiagnosticsForTests } from "./rpcDiagnostics";
import { RpcRequestScheduler } from "./wsRequestScheduler";

type WsEventType = "open" | "message" | "close" | "error";
type WsEvent = { data?: unknown; type?: string; code?: number };
type WsListener = (event?: WsEvent) => void;

const sockets: MockWebSocket[] = [];

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  readonly sent: string[] = [];
  private readonly listeners = new Map<WsEventType, Set<WsListener>>();

  constructor(readonly url: string) {
    sockets.push(this);
  }

  addEventListener(type: WsEventType, listener: WsListener) {
    const listeners = this.listeners.get(type) ?? new Set<WsListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000) {
    this.readyState = MockWebSocket.CLOSED;
    this.emit("close", { type: "close", code });
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.emit("open", { type: "open" });
  }

  serverMessage(data: unknown) {
    this.emit("message", { data, type: "message" });
  }

  error() {
    this.emit("error", { type: "error" });
  }

  private emit(type: WsEventType, event?: WsEvent) {
    const listeners = this.listeners.get(type);
    if (!listeners) return;
    for (const listener of listeners) {
      listener(event);
    }
  }
}

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;

function getSocket(index = sockets.length - 1): MockWebSocket {
  const socket = sockets[index];
  if (!socket) {
    throw new Error("Expected a websocket instance");
  }
  return socket;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  sockets.length = 0;
  resetRequestLatencyStateForTests();
  resetWsConnectionStateForTests();
  resetProtocolStateForTests();

  const windowTarget = new EventTarget();
  Object.assign(windowTarget, {
    location: {
      href: "http://localhost:3020/app/",
      hash: "",
      hostname: "localhost",
      origin: "http://localhost:3020",
      pathname: "/",
      port: "3020",
      protocol: "http:",
      search: "",
    },
    history: { replaceState: vi.fn(), state: null },
    desktopBridge: undefined,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: windowTarget,
  });

  const documentTarget = new EventTarget();
  Object.defineProperty(documentTarget, "visibilityState", {
    configurable: true,
    writable: true,
    value: "visible",
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: documentTarget,
  });

  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
  globalThis.WebSocket = originalWebSocket;
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  }
  if (originalDocument === undefined) {
    Reflect.deleteProperty(globalThis, "document");
  } else {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: originalDocument,
    });
  }
  resetRequestLatencyStateForTests();
  resetWsConnectionStateForTests();
  resetProtocolStateForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("WsTransport", () => {
  it("retries a cold start quickly, then backs off repeated failures", () => {
    const transport = new WsTransport("ws://localhost:3020");
    getSocket().close();
    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    getSocket().close();
    vi.advanceTimersByTime(2_999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    transport.dispose();
  });
  it("cancels hung authentication on its deadline and retries without stale socket creation", async () => {
    let reply!: (response: Response) => void;
    const fetcher = vi.fn(
      (_url: RequestInfo | URL, _options?: RequestInit) =>
        new Promise<Response>((resolve) => {
          reply = resolve;
        }),
    );
    globalThis.fetch = fetcher;
    const transport = new WsTransport();
    expect(fetcher).toHaveBeenCalledOnce();
    const signal = fetcher.mock.calls[0]![1]!.signal!;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signal.aborted).toBe(true);
    expect(getWsConnectionState().lastError).toContain("timed out");
    reply({ ok: true } as Response);
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    transport.dispose();
    expect(fetcher.mock.calls[1]![1]!.signal?.aborted).toBe(true);
  });
  it("reconnect cancels older auth attempts and late auth cannot open an old socket", async () => {
    const replies: ((response: Response) => void)[] = [];
    const fetcher = vi.fn(
      (_url: RequestInfo | URL, _options?: RequestInit) =>
        new Promise<Response>((resolve) => replies.push(resolve)),
    );
    globalThis.fetch = fetcher;
    const transport = new WsTransport();
    transport.reconnect();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]![1]!.signal?.aborted).toBe(true);
    replies[0]!(Response.json({ authenticated: true }));
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(0);
    replies[1]!(Response.json({ authenticated: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    transport.dispose();
  });
  it("expires stuck CONNECTING sockets and ignores their late open callbacks", async () => {
    const transport = new WsTransport("ws://localhost:3020"),
      old = getSocket();
    await vi.advanceTimersByTimeAsync(13_000);
    expect(sockets).toHaveLength(2);
    old.open();
    expect(getWsConnectionState().phase).not.toBe("connected");
    getSocket().open();
    expect(getWsConnectionState().phase).toBe("connected");
    transport.dispose();
  });
  it("rejects no-timeout requests immediately after disposal", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    transport.dispose();
    await expect(
      transport.request(ORCHESTRATION_WS_METHODS.getSnapshot, undefined, { timeoutMs: null }),
    ).rejects.toThrow("disposed");
  });

  it("applies bounded reconnect jitter around the existing delay ladder", () => {
    expect(jitterReconnectDelay(1_000, () => 0)).toBe(800);
    expect(jitterReconnectDelay(1_000, () => 0.5)).toBe(1_000);
    expect(jitterReconnectDelay(1_000, () => 1)).toBe(1_200);
  });

  it("exchanges a URL-fragment token for a cookie before opening the browser websocket", async () => {
    window.location.hash = "#token=remote-secret";
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    globalThis.fetch = fetchMock;

    const transport = new WsTransport();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    expect(fetchMock).toHaveBeenCalledWith(
      "/auth/session",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        body: JSON.stringify({ token: "remote-secret" }),
      }),
    );
    expect(window.history.replaceState).toHaveBeenCalledWith(null, "", "/");

    transport.dispose();
  });

  it("checks a cookie session without the stale worker bearer and clears the stored bearer", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ authenticated: true }));
    globalThis.fetch = fetchMock;
    const worker = {
      scriptURL: "http://localhost:3020/f5-browser-auth.js?v=2",
      postMessage: vi.fn((_message, [port]: MessagePort[]) => {
        port!.postMessage({});
        port!.close();
      }),
    };
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: worker,
        getRegistration: async () => ({ active: worker }),
      },
    });
    const transport = new WsTransport();
    try {
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      expect(fetchMock).toHaveBeenCalledWith(
        "/auth/status",
        expect.objectContaining({ headers: { Authorization: "" }, credentials: "same-origin" }),
      );
      expect(worker.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ action: "clear", backend: "http://localhost:3020" }),
        expect.any(Array),
      );
    } finally {
      transport.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("routes valid push envelopes to channel listeners", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();

    const listener = vi.fn();
    transport.subscribe(WS_CHANNELS.serverConfigUpdated, listener);

    socket.serverMessage(
      JSON.stringify({
        type: "push",
        sequence: 1,
        channel: WS_CHANNELS.serverConfigUpdated,
        data: { issues: [], providers: [] },
      }),
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({
      type: "push",
      sequence: 1,
      channel: WS_CHANNELS.serverConfigUpdated,
      data: { issues: [], providers: [] },
    });

    transport.dispose();
  });

  it("delivers server.configUpdated pushes without issue kinds this build does not know", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();

    const listener = vi.fn();
    transport.subscribe(WS_CHANNELS.serverConfigUpdated, listener);

    socket.serverMessage(
      JSON.stringify({
        type: "push",
        sequence: 1,
        channel: WS_CHANNELS.serverConfigUpdated,
        data: {
          issues: [
            { kind: "keybindings.future-issue", message: "From a newer server" },
            { kind: "keybindings.malformed-config", message: "Bad file" },
          ],
          providers: [],
        },
      }),
    );

    expect(listener).toHaveBeenCalledWith({
      type: "push",
      sequence: 1,
      channel: WS_CHANNELS.serverConfigUpdated,
      data: {
        issues: [{ kind: "keybindings.malformed-config", message: "Bad file" }],
        providers: [],
      },
    });

    transport.dispose();
  });

  it("resolves pending requests for valid response envelopes", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();

    const requestPromise = transport.request("git.status");
    const sent = socket.sent.at(-1);
    if (!sent) {
      throw new Error("Expected request envelope to be sent");
    }

    const requestEnvelope = JSON.parse(sent) as { id: string };
    socket.serverMessage(
      JSON.stringify({
        id: requestEnvelope.id,
        result: { projects: [] },
      }),
    );

    await expect(requestPromise).resolves.toEqual({ projects: [] });

    transport.dispose();
  });

  it("drops malformed envelopes without crashing transport", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();

    const listener = vi.fn();
    transport.subscribe(WS_CHANNELS.serverConfigUpdated, listener);

    socket.serverMessage("{ invalid-json");
    socket.serverMessage(
      JSON.stringify({
        type: "push",
        sequence: 2,
        channel: 42,
        data: { bad: true },
      }),
    );
    socket.serverMessage(
      JSON.stringify({
        type: "push",
        sequence: 3,
        channel: WS_CHANNELS.serverConfigUpdated,
        data: { issues: [], providers: [] },
      }),
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({
      type: "push",
      sequence: 3,
      channel: WS_CHANNELS.serverConfigUpdated,
      data: { issues: [], providers: [] },
    });
    expect(warnSpy).toHaveBeenCalledTimes(2);

    transport.dispose();
  });

  it("queues requests until the websocket opens and resolves the queued response", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();

    const requestPromise = transport.request("git.status");
    expect(socket.sent).toHaveLength(0);

    socket.open();
    expect(socket.sent).toHaveLength(1);

    const requestEnvelope = JSON.parse(socket.sent[0] ?? "{}") as { id: string };
    socket.serverMessage(
      JSON.stringify({
        id: requestEnvelope.id,
        result: { projects: [{ id: "project-1" }] },
      }),
    );

    await expect(requestPromise).resolves.toEqual({ projects: [{ id: "project-1" }] });

    transport.dispose();
  });

  it("preserves structured checkout conflicts for the recovery dialog", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();
    noteWsSynchronized();
    const promise = transport.request(WS_METHODS.gitCheckout, { cwd: "/repo", branch: "main" });
    const envelope = JSON.parse(socket.sent[0] ?? "{}") as { id: string };
    const checkoutConflict = { cwd: "/repo", branch: "main", files: ["index.css"] };
    const rejection = expect(promise).rejects.toMatchObject({
      name: "WsRequestError",
      code: "GitCheckoutConflict",
      checkoutConflict,
    });
    socket.serverMessage(
      JSON.stringify({
        id: envelope.id,
        error: {
          message: "Local changes block branch switch.",
          code: "GitCheckoutConflict",
          checkoutConflict,
        },
      }),
    );
    await rejection;
    transport.dispose();
  });

  it("removes timed-out queued requests so they cannot execute after reconnect", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();

    const requestPromise = transport.request("git.status", undefined, { timeoutMs: 25 });
    const rejection = expect(requestPromise).rejects.toMatchObject({
      code: "QueueExpired",
      message: "Request timed out before it was sent: git.status",
    });
    await vi.advanceTimersByTimeAsync(25);
    await rejection;

    socket.open();
    expect(socket.sent).toHaveLength(0);

    transport.dispose();
  });

  it("bounds requests queued before the websocket opens", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    const pending = Array.from({ length: 256 }, () =>
      transport.request("git.status", undefined, { timeoutMs: null }),
    );
    for (const request of pending) {
      void request.catch(() => undefined);
    }

    await expect(transport.request("git.status", undefined, { timeoutMs: null })).rejects.toThrow(
      "WebSocket request queue is full",
    );

    transport.dispose();
  });

  it("starts slow-request tracking at enqueue so a request waiting to send still shows it", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();

    const requestPromise = transport.request(ORCHESTRATION_WS_METHODS.getSnapshot, {
      command: { type: "noop" },
    });
    void requestPromise.catch(() => undefined);

    vi.advanceTimersByTime(SLOW_RPC_THRESHOLD_MS - 1);
    expect(getSlowRpcRequests()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(getSlowRpcRequests()).toMatchObject([
      {
        method: ORCHESTRATION_WS_METHODS.getSnapshot,
      },
    ]);

    socket.open();
    expect(socket.sent).toHaveLength(1);
    const { id } = JSON.parse(socket.sent[0]!) as { id: string };
    socket.serverMessage(JSON.stringify({ id, result: {} }));
    expect(getSlowRpcRequests()).toEqual([]);

    transport.dispose();
  });

  it("schedules only one reconnect timer for repeated close events", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();

    socket.close();
    socket.close();

    vi.advanceTimersByTime(3_000);
    expect(sockets).toHaveLength(2);

    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(2);

    transport.dispose();
  });

  it("retries a lost socket quickly and backs off when the replacement also drops", () => {
    const transport = new WsTransport("ws://localhost:3020");
    getSocket().open();
    getSocket().close();
    vi.advanceTimersByTime(187);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    getSocket().open();
    getSocket().close();
    vi.advanceTimersByTime(2_999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    transport.dispose();
  });

  it.each([false, true])(
    "checks a socket after a long resume with inbound frames = %s",
    async (receivesFrame) => {
      const transport = new WsTransport("ws://localhost:3020");
      const socket = getSocket();
      socket.open();
      const pendingRead = transport.request(WS_METHODS.serverGetConfig).catch(() => undefined);
      Object.defineProperty(document, "visibilityState", { value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(10_000);
      Object.defineProperty(document, "visibilityState", { value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(socket.sent).toHaveLength(2);
      if (receivesFrame) {
        const { id } = JSON.parse(socket.sent[0]!) as { id: string };
        socket.serverMessage(JSON.stringify({ id, result: {} }));
      }
      await vi.advanceTimersByTimeAsync(1_499);
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(receivesFrame ? 1 : 2);
      transport.dispose();
      await pendingRead;
    },
  );

  it("coalesces focus, online, and visibility probes to one per ten seconds", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();

    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));

    expect(socket.sent).toHaveLength(1);
    const firstProbe = JSON.parse(socket.sent[0] ?? "{}") as {
      id: string;
      body: { _tag: string };
    };
    expect(firstProbe.body._tag).toBe(WS_METHODS.serverProbe);
    socket.serverMessage(JSON.stringify({ id: firstProbe.id, result: {} }));
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(9_999);
    window.dispatchEvent(new Event("focus"));
    expect(socket.sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    window.dispatchEvent(new Event("focus"));
    expect(socket.sent).toHaveLength(2);

    transport.dispose();
  });

  it("does not show foreground probes as slow user RPCs", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();

    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(SLOW_RPC_THRESHOLD_MS);

    expect(getSlowRpcRequests()).toEqual([]);
    transport.dispose();
  });

  it("closes and reconnects only the generation whose foreground probe times out", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    const firstSocket = getSocket();
    firstSocket.open();

    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(firstSocket.readyState).toBe(MockWebSocket.CLOSED);
    expect(sockets).toHaveLength(2);
    const secondSocket = getSocket();
    secondSocket.open();
    expect(getWsConnectionState().phase).toBe("connected");

    transport.dispose();
  });

  it("does not let a stale probe failure close a newer socket generation", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    const firstSocket = getSocket();
    firstSocket.open();
    window.dispatchEvent(new Event("focus"));

    transport.reconnect();
    const secondSocket = getSocket();
    secondSocket.open();
    await Promise.resolve();

    expect(secondSocket.readyState).toBe(MockWebSocket.OPEN);
    expect(getWsConnectionState().phase).toBe("connected");
    transport.dispose();
  });

  it("reconnects immediately on a foreground signal and removes listeners on disposal", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();
    socket.close();

    window.dispatchEvent(new Event("online"));
    expect(sockets).toHaveLength(2);

    transport.dispose();
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sockets).toHaveLength(2);
  });

  it("does not let a stale socket close overwrite a newer connected socket", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const staleSocket = getSocket(0);

    (transport as unknown as { connect: () => void }).connect();
    const currentSocket = getSocket(1);
    currentSocket.open();
    staleSocket.close();

    expect(getWsConnectionState()).toMatchObject({
      phase: "connected",
      attemptCount: 2,
    });

    transport.dispose();
  });

  it("ignores stale socket messages", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const staleSocket = getSocket(0);

    (transport as unknown as { connect: () => void }).connect();
    const currentSocket = getSocket(1);
    currentSocket.open();

    const listener = vi.fn();
    transport.subscribe(WS_CHANNELS.serverConfigUpdated, listener);

    staleSocket.serverMessage(
      JSON.stringify({
        type: "push",
        sequence: 1,
        channel: WS_CHANNELS.serverConfigUpdated,
        data: { issues: [{ message: "stale" }], providers: [] },
      }),
    );
    currentSocket.serverMessage(
      JSON.stringify({
        type: "push",
        sequence: 2,
        channel: WS_CHANNELS.serverConfigUpdated,
        data: { issues: [], providers: [] },
      }),
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith({
      type: "push",
      sequence: 2,
      channel: WS_CHANNELS.serverConfigUpdated,
      data: { issues: [], providers: [] },
    });

    transport.dispose();
  });

  it("replaces a connecting socket when reconnect is requested", async () => {
    const transport = new WsTransport("ws://localhost:3020");

    transport.reconnect();
    expect(sockets).toHaveLength(2);

    transport.dispose();
  });

  it("cancels the pending reconnect timer when reconnect is forced manually", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const firstSocket = getSocket();
    firstSocket.open();
    firstSocket.close();

    transport.reconnect();
    expect(sockets).toHaveLength(2);

    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);

    transport.dispose();
  });

  it("records the initial connection error message when the socket errors before opening", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();

    socket.error();

    expect(getWsConnectionState()).toMatchObject({
      phase: "connecting",
      attemptCount: 1,
      lastError: "Unable to connect to the F5 server WebSocket.",
    });

    transport.dispose();
  });

  it("records a live websocket error when the open socket emits an error", () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();

    socket.error();

    expect(getWsConnectionState()).toMatchObject({
      phase: "connected",
      attemptCount: 1,
      lastError: "WebSocket connection error.",
    });

    transport.dispose();
  });
});

describe("protocol upgrades", () => {
  it("installs welcome limits before notifying subscribers and refreshes them on reconnect", () => {
    const transport = new WsTransport("ws://localhost:3020/");
    const observed: number[] = [];
    transport.subscribe(WS_CHANNELS.serverWelcome, () =>
      observed.push(getServerSendLimits().maxInputChars),
    );
    const welcome = (maxInputChars: number) =>
      JSON.stringify({
        type: "push",
        sequence: 1,
        channel: WS_CHANNELS.serverWelcome,
        data: {
          cwd: "/repo",
          projectName: "repo",
          bootstrap: {
            ...serverBootstrapFixture,
            sendLimits: { ...serverBootstrapFixture.sendLimits, maxInputChars },
          },
        },
      });
    getSocket().open();
    getSocket().serverMessage(welcome(42));
    getSocket().close();
    vi.advanceTimersByTime(3_000);
    getSocket().open();
    getSocket().serverMessage(welcome(84));
    expect(observed).toEqual([42, 84]);
    transport.dispose();
  });

  it("sends the current version on initial connection and reconnect", () => {
    const transport = new WsTransport("ws://localhost:3020/?token=secret&protocol=old");
    expect(new URL(getSocket().url).searchParams.get("protocol")).toBe(String(F5_PROTOCOL_VERSION));
    expect(new URL(getSocket().url).searchParams.get("token")).toBe("secret");
    getSocket().open();
    getSocket().close();
    vi.advanceTimersByTime(3_000);
    expect(new URL(getSocket().url).searchParams.get("protocol")).toBe(String(F5_PROTOCOL_VERSION));
    transport.dispose();
  });
  it("stops retrying and rejects requests after an upgrade-required close", async () => {
    const transport = new WsTransport("ws://localhost:3020/");
    getSocket().open();
    const request = transport.request("server.probe");
    const rejected = expect(request).rejects.toThrow("F5 was updated. Reload to continue.");
    getSocket().close(F5_UPGRADE_REQUIRED_CLOSE_CODE);
    await rejected;
    expect(getProtocolState().upgradeRequired).toBe(true);
    vi.advanceTimersByTime(60_000);
    transport.reconnect();
    expect(sockets).toHaveLength(1);
    await expect(transport.request("server.probe")).rejects.toThrow("F5 was updated");
    transport.dispose();
  });
});

it.each([undefined, { ...serverBootstrapFixture, protocolVersion: F5_PROTOCOL_VERSION + 1 }])(
  "closes an incompatible welcome and stops reconnecting (%j)",
  (bootstrap) => {
    const transport = new WsTransport("ws://localhost:3020/");
    const listener = vi.fn();
    transport.subscribe(WS_CHANNELS.serverWelcome, listener);
    const socket = getSocket();
    socket.open();
    socket.serverMessage(
      JSON.stringify({
        type: "push",
        sequence: 1,
        channel: WS_CHANNELS.serverWelcome,
        data: { cwd: "/repo", projectName: "repo", bootstrap },
      }),
    );
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    expect(getProtocolState().upgradeRequired).toBe(true);
    expect(getWsConnectionState().lastError).toContain("F5 was updated");
    expect(listener).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
    transport.dispose();
  },
);

it("accepts a remote environment's server inside the window but keeps local exact", () => {
  const welcome = (protocolVersion: number, minClientProtocolVersion?: number) =>
    JSON.stringify({
      type: "push",
      sequence: 1,
      channel: WS_CHANNELS.serverWelcome,
      data: {
        cwd: "/repo",
        projectName: "repo",
        bootstrap: {
          ...serverBootstrapFixture,
          protocolVersion,
          ...(minClientProtocolVersion === undefined ? {} : { minClientProtocolVersion }),
        },
      },
    });
  const remote = new WsTransport("ws://localhost:3020/", { id: "a".repeat(32) });
  const remoteSocket = getSocket();
  expect(new URL(remoteSocket.url).pathname).toBe("/env/" + "a".repeat(32) + "/");
  expect(new URL(remoteSocket.url).searchParams.get("minServerProtocol")).toBe(
    String(F5_PROTOCOL_MIN_SERVER),
  );
  remoteSocket.open();
  // A newer remote that still accepts this client stays open and reports its protocol.
  remoteSocket.serverMessage(welcome(F5_PROTOCOL_VERSION + 2, F5_PROTOCOL_VERSION));
  expect(remoteSocket.readyState).toBe(MockWebSocket.OPEN);
  expect(remote.serverProtocolVersion).toBe(F5_PROTOCOL_VERSION + 2);
  expect(getProtocolState().upgradeRequired).toBe(false);
  remote.dispose();

  const refused = new WsTransport("ws://localhost:3020/", { id: "b".repeat(32) });
  const refusedSocket = getSocket();
  refusedSocket.open();
  refusedSocket.serverMessage(welcome(F5_PROTOCOL_VERSION + 2));
  expect(refusedSocket.readyState).toBe(MockWebSocket.CLOSED);
  // A remote mismatch never asks the local renderer to reload.
  expect(getProtocolState().upgradeRequired).toBe(false);
  refused.dispose();

  // A pre-window remote reports no floor and accepts only its own protocol, even when it sits
  // inside this client's window.
  const preWindow = new WsTransport("ws://localhost:3020/", { id: "c".repeat(32) });
  const rejected = vi.fn();
  preWindow.onProtocolRejected(rejected);
  const preWindowSocket = getSocket();
  preWindowSocket.open();
  const pending = preWindow.request("server.probe", {}, { timeoutMs: null });
  const failed = expect(pending).rejects.toThrow(REMOTE_PROTOCOL_REJECTED_MESSAGE);
  preWindowSocket.serverMessage(welcome(F5_PROTOCOL_VERSION - 1));
  expect(preWindowSocket.readyState).toBe(MockWebSocket.CLOSED);
  expect(rejected).toHaveBeenCalledWith(REMOTE_PROTOCOL_REJECTED_MESSAGE);
  preWindow.dispose();
  return failed;
});

it("refuses a method the remote runtime predates on every remote request", async () => {
  const since = WS_METHOD_SINCE_PROTOCOL as Record<string, number>;
  since["test.newMethod"] = F5_PROTOCOL_VERSION + 1;
  try {
    const remote = new WsTransport("ws://localhost:3020/", {
      id: "e".repeat(32),
      name: () => "build box",
    });
    const socket = getSocket();
    socket.open();
    await expect(remote.request("test.newMethod", {})).rejects.toThrow(
      "Update the runtime on build box to use this feature.",
    );
    expect(socket.sent).toHaveLength(0);
    remote.dispose();
  } finally {
    delete since["test.newMethod"];
  }
});

it("stops reconnecting a remote that closes with the protocol refusal code", () => {
  const remote = new WsTransport("ws://localhost:3020/", { id: "d".repeat(32) });
  const rejected = vi.fn();
  remote.onProtocolRejected(rejected);
  const socket = getSocket();
  socket.open();
  socket.close(F5_UPGRADE_REQUIRED_CLOSE_CODE);
  expect(rejected).toHaveBeenCalledWith(REMOTE_PROTOCOL_REJECTED_MESSAGE);
  expect(getProtocolState().upgradeRequired).toBe(false);
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("online"));
  vi.advanceTimersByTime(60_000);
  expect(sockets).toHaveLength(1);
  remote.dispose();
});

it.each([
  "/ws?token=secret",
  "./ws?token=secret",
  "//remote.example/ws?token=secret",
  "wss://remote.example/ws?token=secret",
])("resolves %s and preserves authentication on reconnect", (input) => {
  const expected = new URL(input, window.location.href);
  expected.searchParams.set("protocol", String(F5_PROTOCOL_VERSION));
  expected.searchParams.set("minServerProtocol", String(F5_PROTOCOL_MIN_SERVER));
  const transport = new WsTransport(input);
  expect(getSocket().url).toBe(expected.href);
  getSocket().open();
  getSocket().close();
  vi.advanceTimersByTime(3_000);
  expect(getSocket().url).toBe(expected.href);
  transport.dispose();
});

it("obtains a fresh desktop bootstrap URL for each reconnect without overriding explicit URLs", () => {
  let token = "first";
  window.desktopBridge = {
    getWsUrl: () => "ws://127.0.0.1:3773/?token=" + token,
  } as never;
  const transport = new WsTransport();
  expect(new URL(getSocket().url).searchParams.get("token")).toBe("first");
  token = "rotated";
  transport.reconnect();
  expect(new URL(getSocket().url).searchParams.get("token")).toBe("rotated");
  transport.dispose();
  const explicit = new WsTransport("wss://remote.example/?token=explicit");
  token = "another";
  explicit.reconnect();
  expect(new URL(getSocket().url).hostname).toBe("remote.example");
  expect(new URL(getSocket().url).searchParams.get("token")).toBe("explicit");
  explicit.dispose();
});

it("rejects timeout-free websocket requests when HTTP reports an upgrade, without waiting for socket traffic", async () => {
  const transport = new WsTransport("ws://localhost:3020/");
  const socket = getSocket();
  socket.open();
  const pending = transport.request("server.probe", {}, { timeoutMs: null });
  const rejected = expect(pending).rejects.toThrow("F5 was updated");
  globalThis.fetch = vi.fn(async () => new Response("{}", { status: 426 }));
  await expect(protocolFetch("/api/storage/restore", { method: "POST" })).rejects.toThrow(
    "F5 was updated",
  );
  await rejected;
  expect(socket.readyState).toBe(MockWebSocket.CLOSED);
  vi.advanceTimersByTime(60_000);
  expect(sockets).toHaveLength(1);
  expect(getWsConnectionState().lastError).toContain("F5 was updated");
  transport.dispose();
});

it("admits stop and answers during resynchronization but never queues mutations offline", async () => {
  const transport = new WsTransport("ws://localhost:3020");
  const socket = sockets[0]!;
  socket.open();
  noteWsResynchronizing();
  for (const type of [
    "thread.turn.interrupt",
    "thread.approval.respond",
    "thread.user-input.respond",
  ]) {
    const pending = transport.request("orchestration.dispatchCommand", { command: { type } });
    const envelope = JSON.parse(socket.sent.at(-1)!);
    socket.serverMessage(JSON.stringify({ id: envelope.id, result: {} }));
    await pending;
  }
  const steer = transport.request("nextTurnQueue.steer", {});
  socket.serverMessage(JSON.stringify({ id: JSON.parse(socket.sent.at(-1)!).id, result: {} }));
  await steer;
  const sentBeforeMutation = socket.sent.length;
  const waiting = transport.request("providerAccount.logout", {});
  const rejected = expect(waiting).rejects.toMatchObject({
    code: "ConnectionNotReady",
    message: expect.stringContaining("Your draft is preserved."),
  });
  // A mutation created during synchronization waits unsent instead of failing.
  expect(socket.sent).toHaveLength(sentBeforeMutation);
  socket.close();
  // It never crosses into a new socket, and is reported as never sent.
  await rejected;
  await expect(
    transport.request("orchestration.dispatchCommand", {
      command: { type: "thread.turn.interrupt" },
    }),
  ).rejects.toMatchObject({ code: "ConnectionNotReady" });
  transport.dispose();
});

const messageSubmission = {
  submissionId: "submission-1",
  command: { type: "thread.turn.start", commandId: "command-1", message: { text: "hello" } },
  intent: "auto",
};

it("keeps a sent message pending through backoff and resends it after synchronization", async () => {
  const transport = new WsTransport("ws://localhost:3020");
  const first = getSocket();
  first.open();
  noteWsSynchronized();
  const pending = transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission, {
    timeoutMs: 100,
  });
  const settled = vi.fn();
  void pending.then(settled, settled);
  const sent = first.sent[0]!;
  first.close();

  // A socket that fails to synchronize never spends a resend.
  await vi.advanceTimersByTimeAsync(500);
  const unsynchronized = getSocket();
  unsynchronized.open();
  expect(unsynchronized.sent).toEqual([]);
  unsynchronized.close();
  await vi.advanceTimersByTimeAsync(3_000);
  const replacement = getSocket();
  replacement.open();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(settled).not.toHaveBeenCalled();
  expect(replacement.sent).toEqual([]);

  noteWsSynchronized();
  expect(replacement.sent).toEqual([sent]);
  const { id } = JSON.parse(sent);
  first.serverMessage(JSON.stringify({ id, result: "stale" }));
  replacement.serverMessage(JSON.stringify({ id, result: "accepted" }));
  await expect(pending).resolves.toBe("accepted");
  transport.dispose();
});

it("resends a lost message at most twice", async () => {
  const transport = new WsTransport("ws://localhost:3020");
  getSocket().open();
  noteWsSynchronized();
  const pending = transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission);
  const rejected = expect(pending).rejects.toThrow("WebSocket connection closed.");
  const sent = getSocket().sent[0]!;
  for (const delay of [500, 3_000]) {
    getSocket().close();
    await vi.advanceTimersByTimeAsync(delay);
    getSocket().open();
    noteWsSynchronized();
    expect(getSocket().sent).toEqual([sent]);
  }
  getSocket().close();
  await rejected;

  await vi.advanceTimersByTimeAsync(4_000);
  getSocket().open();
  noteWsSynchronized();
  expect(getSocket().sent).toEqual([]);
  transport.dispose();
});

it.each(["reconnect timeout", "synchronization failure"] as const)(
  "stops a pending resend after %s and leaves the outcome unconfirmed",
  async (failure) => {
    const transport = new WsTransport("ws://localhost:3020");
    getSocket().open();
    noteWsSynchronized();
    const pending = transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission, {
      timeoutMs: null,
    });
    const rejected = expect(pending).rejects.toBeInstanceOf(UnconfirmedSubmissionError);
    getSocket().close();
    await vi.advanceTimersByTimeAsync(500);
    const replacement = getSocket();
    replacement.open();
    if (failure === "reconnect timeout") {
      await vi.advanceTimersByTimeAsync(59_500);
    } else {
      noteWsSynchronizationError("Synchronization failed repeatedly. Reload the app to recover.");
    }
    await rejected;
    noteWsSynchronized();
    expect(replacement.sent).toEqual([]);
    transport.dispose();
  },
);

it("gives a resent message a full response deadline when its first attempt was nearly expired", async () => {
  const transport = new WsTransport("ws://localhost:3020");
  getSocket().open();
  noteWsSynchronized();
  const pending = transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission, {
    timeoutMs: 1_000,
  });
  const settled = vi.fn();
  void pending.then(settled, settled);
  const rejected = expect(pending).rejects.toMatchObject({
    name: "UnconfirmedSubmissionError",
    message: "Request timed out: nextTurnQueue.submit",
  });
  await vi.advanceTimersByTimeAsync(999);
  getSocket().close();
  await vi.advanceTimersByTimeAsync(500);
  getSocket().open();
  noteWsSynchronized();
  expect(getSocket().sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(999);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  transport.dispose();
});

it("leaves the outcome unconfirmed if the reconnect queue cannot admit the resend", async () => {
  const transport = new WsTransport("ws://localhost:3020");
  const socket = getSocket();
  socket.open();
  noteWsSynchronized();
  const pending = transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission);
  const rejected = expect(pending).rejects.toBeInstanceOf(UnconfirmedSubmissionError);
  vi.spyOn(RpcRequestScheduler.prototype, "enqueue").mockReturnValueOnce({
    ok: false,
    lane: "ordinary",
  });
  socket.close();
  await rejected;
  await vi.advanceTimersByTimeAsync(500);
  getSocket().open();
  noteWsSynchronized();
  expect(getSocket().sent).toEqual([]);
  transport.dispose();
});

it("does not replay unsent messages or other mutations on socket loss", async () => {
  const transport = new WsTransport("ws://localhost:3020");
  const socket = getSocket();
  socket.open();
  const unsent = transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission);
  const unsentRejected = expect(unsent).rejects.toMatchObject({ code: "ConnectionNotReady" });
  const control = transport.request(WS_METHODS.nextTurnQueueSteer, { itemId: "queued-message" });
  const controlRejected = expect(control).rejects.toThrow("WebSocket connection closed.");
  expect(socket.sent).toHaveLength(1);
  socket.close();
  await unsentRejected;
  await controlRejected;
  await expect(
    transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission),
  ).rejects.toMatchObject({ code: "ConnectionNotReady" });

  await vi.advanceTimersByTimeAsync(500);
  getSocket().open();
  noteWsSynchronized();
  expect(getSocket().sent).toEqual([]);
  transport.dispose();
});

it.each(["abort", "dispose", "upgrade"] as const)(
  "settles a pending resend when it is stopped by %s",
  async (stop) => {
    const transport = new WsTransport("ws://localhost:3020");
    const controller = new AbortController();
    getSocket().open();
    noteWsSynchronized();
    const pending = transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission, {
      signal: controller.signal,
    });
    const rejected = expect(pending).rejects.toThrow(
      stop === "abort" ? "aborted" : stop === "dispose" ? "Transport disposed" : "F5 was updated",
    );
    getSocket().close();
    if (stop === "abort") controller.abort();
    else if (stop === "dispose") transport.dispose();
    else {
      await vi.advanceTimersByTimeAsync(500);
      getSocket().close(F5_UPGRADE_REQUIRED_CLOSE_CODE);
    }
    await rejected;
    await vi.advanceTimersByTimeAsync(1_000);
    if (stop === "abort") {
      getSocket().open();
      noteWsSynchronized();
      expect(getSocket().sent).toEqual([]);
    }
    transport.dispose();
  },
);

it("honours retryAfterMs for busy reads without replaying rejected mutations", async () => {
  const transport = new WsTransport("ws://localhost:3020");
  const socket = sockets[0]!;
  socket.open();
  const pending = transport.request("terminal.snapshot", {});
  const rejectBusy = () =>
    socket.serverMessage(
      JSON.stringify({
        id: JSON.parse(socket.sent.at(-1)!).id,
        error: { message: "busy", code: "RpcBusy", retryable: true, retryAfterMs: 500 },
      }),
    );
  rejectBusy();
  await vi.advanceTimersByTimeAsync(499);
  expect(socket.sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(socket.sent).toHaveLength(2);
  socket.serverMessage(JSON.stringify({ id: JSON.parse(socket.sent.at(-1)!).id, result: null }));
  await pending;
  noteWsSynchronized();
  const mutation = transport.request("projects.writeFile", {});
  const rejected = expect(mutation).rejects.toMatchObject({ code: "RpcBusy" });
  rejectBusy();
  await rejected;
  await vi.advanceTimersByTimeAsync(1000);
  expect(socket.sent).toHaveLength(3);
  transport.dispose();
});

describe("admission-aware scheduling", () => {
  const sentEnvelopes = (socket: MockWebSocket) =>
    socket.sent.map(
      (raw) => JSON.parse(raw) as { id: string; body: { _tag: string; [key: string]: unknown } },
    );
  const respond = (socket: MockWebSocket, id: string, payload: object = { result: {} }) =>
    socket.serverMessage(JSON.stringify({ id, ...payload }));
  const connectSynchronized = () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();
    noteWsSynchronized();
    return { transport, socket };
  };
  const welcome = (runtime: object) =>
    JSON.stringify({
      type: "push",
      sequence: 1,
      channel: WS_CHANNELS.serverWelcome,
      data: {
        cwd: "/repo",
        projectName: "repo",
        backendIncarnation: "incarnation-1",
        bootstrap: serverBootstrapFixture,
        runtime,
      },
    });
  const readiness = (data: object) =>
    JSON.stringify({
      type: "push",
      sequence: 2,
      channel: WS_CHANNELS.serverRuntimeReadiness,
      data: { backendIncarnation: "incarnation-1", ...data },
    });

  beforeEach(() => resetRpcDiagnosticsForTests());

  it("preserves the unknown outcome when a queued resend expires waiting for the runtime", async () => {
    const { transport, socket } = connectSynchronized();
    const pending = transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission, {
      timeoutMs: 100,
    });
    const rejected = expect(pending).rejects.toBeInstanceOf(UnconfirmedSubmissionError);
    socket.close();
    await vi.advanceTimersByTimeAsync(500);
    const replacement = getSocket();
    replacement.open();
    replacement.serverMessage(welcome({ state: "starting", revision: 1 }));
    noteWsSynchronized();
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    replacement.serverMessage(readiness({ state: "ready", revision: 2 }));
    expect(replacement.sent).toEqual([]);
    transport.dispose();
  });

  it("does not spend a reconnect resend on ServerStarting retries within the same socket", async () => {
    const { transport, socket } = connectSynchronized();
    const pending = transport.request(WS_METHODS.nextTurnQueueSubmit, messageSubmission);
    const frame = socket.sent[0]!;
    const { id } = JSON.parse(frame);
    socket.close();
    await vi.advanceTimersByTimeAsync(500);
    const second = getSocket();
    second.open();
    noteWsSynchronized();
    second.serverMessage(
      JSON.stringify({ id, error: { code: "ServerStarting", message: "Starting" } }),
    );
    second.serverMessage(readiness({ state: "ready", revision: 1 }));
    expect(second.sent).toEqual([frame, frame]);
    second.close();
    await vi.advanceTimersByTimeAsync(3_000);
    const third = getSocket();
    third.open();
    noteWsSynchronized();
    expect(third.sent).toEqual([frame]);
    respond(third, id, { result: "accepted" });
    await expect(pending).resolves.toBe("accepted");
    transport.dispose();
  });

  it("sends at most eight ordinary requests and releases a slot per response", async () => {
    const { transport, socket } = connectSynchronized();
    const pending = Array.from({ length: 12 }, () =>
      transport.request("projects.writeFile", {}).catch(() => undefined),
    );
    expect(socket.sent).toHaveLength(8);
    respond(socket, sentEnvelopes(socket)[0]!.id);
    expect(socket.sent).toHaveLength(9);
    transport.dispose();
    await Promise.all(pending);
  });

  it("keeps stop, answer and health lanes open while ordinary work saturates", async () => {
    const { transport, socket } = connectSynchronized();
    const pending = Array.from({ length: 8 + 256 }, () =>
      transport.request("git.status", {}, { timeoutMs: null }).catch(() => undefined),
    );
    // Reads may hold six of the eight ordinary slots.
    expect(socket.sent).toHaveLength(6);
    void transport
      .request("orchestration.dispatchCommand", { command: { type: "thread.turn.interrupt" } })
      .catch(() => undefined);
    void transport.request("nextTurnQueue.steer", {}).catch(() => undefined);
    void transport.request("server.probe", {}).catch(() => undefined);
    expect(
      sentEnvelopes(socket)
        .slice(6)
        .map((envelope) => envelope.body._tag),
    ).toEqual(["orchestration.dispatchCommand", "nextTurnQueue.steer", "server.probe"]);
    transport.dispose();
    await Promise.all(pending);
  });

  it("keeps a timed-out request's slot until its late response or the orphan grace", async () => {
    const { transport, socket } = connectSynchronized();
    const timedOut = Array.from({ length: 8 }, () =>
      transport.request("projects.writeFile", {}, { timeoutMs: 100 }),
    );
    const rejections = timedOut.map((request) =>
      expect(request).rejects.toThrow("Request timed out: projects.writeFile"),
    );
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(rejections);
    const waiting = transport.request("projects.writeFile", {}).catch(() => undefined);
    expect(socket.sent).toHaveLength(8);
    // A late response still frees its slot.
    respond(socket, sentEnvelopes(socket)[0]!.id);
    expect(socket.sent).toHaveLength(9);
    // Without a response, the slot is released after the grace period.
    await vi.advanceTimersByTimeAsync(ORPHAN_RELEASE_GRACE_MS);
    expect(readRpcDiagnostics().counters.rpcOrphanReleased).toBe(7);
    expect(readRpcDiagnostics().counters.rpcTimeouts).toBe(8);
    transport.dispose();
    await waiting;
  });

  it("releases the slot of an undecodable response whose id is readable", async () => {
    const { transport, socket } = connectSynchronized();
    const first = transport.request("projects.writeFile", {});
    const rejected = expect(first).rejects.toMatchObject({ code: "ResponseDecodeFailed" });
    const others = Array.from({ length: 8 }, () =>
      transport.request("projects.writeFile", {}).catch(() => undefined),
    );
    expect(socket.sent).toHaveLength(8);
    socket.serverMessage(JSON.stringify({ id: sentEnvelopes(socket)[0]!.id, result: 1, error: 7 }));
    await rejected;
    expect(socket.sent).toHaveLength(9);
    transport.dispose();
    await Promise.all(others);
  });

  it("fails an oversized request locally", async () => {
    const { transport, socket } = connectSynchronized();
    await expect(
      transport.request("projects.writeFile", { contents: "x".repeat(81 * 1024 * 1024) }),
    ).rejects.toMatchObject({ code: "RequestTooLarge" });
    expect(socket.sent).toHaveLength(0);
    transport.dispose();
  });

  it("never sends an expired queued request and counts it", async () => {
    const { transport, socket } = connectSynchronized();
    const blockers = Array.from({ length: 8 }, () =>
      transport.request("projects.writeFile", {}, { timeoutMs: null }).catch(() => undefined),
    );
    const expired = transport.request("projects.writeFile", {}, { timeoutMs: 50 });
    const rejected = expect(expired).rejects.toMatchObject({ code: "QueueExpired" });
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    respond(socket, sentEnvelopes(socket)[0]!.id);
    expect(socket.sent).toHaveLength(8);
    expect(readRpcDiagnostics().counters.rpcQueueExpired).toBe(1);
    transport.dispose();
    await Promise.all(blockers);
  });
  it("bounds queued Codex configuration reads without adding an execution timeout", async () => {
    const { transport, socket } = connectSynchronized();
    const blockers = Array.from({ length: 8 }, () =>
      transport.request("projects.writeFile", {}, { timeoutMs: null }).catch(() => undefined),
    );
    const read = transport.request("server.codexConfiguration", {
      instanceId: "codex",
      action: { type: "read" },
    });
    const rejected = expect(read).rejects.toMatchObject({ code: "QueueExpired" });
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(socket.sent).toHaveLength(8);
    transport.dispose();
    await Promise.all(blockers);
  });

  it("never sends a queued mutation that expired before its timer ran", async () => {
    const { transport, socket } = connectSynchronized();
    const blockers = Array.from({ length: 8 }, () =>
      transport.request("projects.writeFile", {}, { timeoutMs: null }).catch(() => undefined),
    );
    const expired = transport.request("projects.writeFile", { marker: "late" }, { timeoutMs: 50 });
    const rejected = expect(expired).rejects.toMatchObject({ code: "QueueExpired" });
    // The deadline passes, but its timer has not run when a released slot flushes.
    vi.setSystemTime(Date.now() + 100);
    respond(socket, sentEnvelopes(socket)[0]!.id);
    await rejected;
    expect(sentEnvelopes(socket).some((envelope) => envelope.body.marker === "late")).toBe(false);
    transport.dispose();
    await Promise.all(blockers);
  });

  it("does not resend a ServerStarting mutation whose deadline passed during the backoff", async () => {
    const { transport, socket } = connectSynchronized();
    socket.serverMessage(welcome({ state: "ready", revision: 1 }));
    const mutation = transport.request(
      "orchestration.archiveWorkflow",
      { workflowId: "w" },
      { timeoutMs: 500 },
    );
    const rejected = expect(mutation).rejects.toMatchObject({ code: "QueueExpired" });
    respond(socket, sentEnvelopes(socket)[0]!.id, {
      error: { message: "starting", code: "ServerStarting", retryable: true, retryAfterMs: 1000 },
    });
    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
    expect(socket.sent).toHaveLength(1);
    transport.dispose();
  });

  it("receives the server update timeout after queue and preparation delays", async () => {
    const { transport, socket } = connectSynchronized();
    const blockers = Array.from({ length: 4 }, () =>
      transport.request("git.runStackedAction", {}).catch(() => undefined),
    );
    const update = transport.request("server.runProviderUpdate", { instanceId: "codex" });
    expect(socket.sent).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(55_000);
    respond(socket, sentEnvelopes(socket)[0]!.id);
    const sent = sentEnvelopes(socket).find(
      (entry) => entry.body._tag === "server.runProviderUpdate",
    )!;
    // Server preparation and the installer can together exceed any fixed response margin.
    await vi.advanceTimersByTimeAsync(PROVIDER_UPDATE_TIMEOUT_MS + 120_000);
    respond(socket, sent.id, { result: { timedOut: true } });
    await expect(update).resolves.toEqual({ timedOut: true });
    transport.dispose();
    await Promise.all(blockers);
  });

  it("expires an unsent provider update without dispatching it", async () => {
    const { transport, socket } = connectSynchronized();
    const blockers = Array.from({ length: 4 }, () =>
      transport.request("git.runStackedAction", {}).catch(() => undefined),
    );
    const update = transport.request("server.runProviderUpdate", { instanceId: "codex" });
    const rejected = expect(update).rejects.toMatchObject({ code: "QueueExpired" });
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(socket.sent).toHaveLength(4);
    transport.dispose();
    await Promise.all(blockers);
  });

  it("keeps a policy's unlimited execution deadline instead of the 60 s default", async () => {
    const { transport, socket } = connectSynchronized();
    const action = transport.request("git.runStackedAction", { cwd: "/repo", action: "commit" });
    await vi.advanceTimersByTimeAsync(120_000);
    const sent = sentEnvelopes(socket)[0]!;
    expect(sent.body._tag).toBe("git.runStackedAction");
    respond(socket, sent.id, { result: "done" });
    await expect(action).resolves.toBe("done");
    transport.dispose();
  });

  it("holds only same-method mutations behind one waiting for the runtime", async () => {
    const { transport, socket } = connectSynchronized();
    socket.serverMessage(welcome({ state: "starting", revision: 0 }));
    const held = transport.request("server.updateSettings", {
      projectSettingsOverrides: { p: {} },
    });
    const sameMethod = transport.request("server.updateSettings", { patch: {} });
    const independent = transport.request("projects.writeFile", {});
    const read = transport.request("git.status", {});
    // A write that needs no runtime is not ordered behind one that does.
    expect(sentEnvelopes(socket).map((envelope) => envelope.body._tag)).toEqual([
      "projects.writeFile",
      "git.status",
    ]);
    socket.serverMessage(readiness({ state: "ready", revision: 1 }));
    const released = sentEnvelopes(socket).slice(2);
    expect(released.map((envelope) => envelope.body._tag)).toEqual([
      "server.updateSettings",
      "server.updateSettings",
    ]);
    expect(released[0]!.body.projectSettingsOverrides).toBeDefined();
    for (const envelope of sentEnvelopes(socket)) respond(socket, envelope.id, { result: "ok" });
    await Promise.all([held, sameMethod, independent, read]);
    transport.dispose();
  });

  it("probes on focus once the only sent request has timed out", async () => {
    const { transport, socket } = connectSynchronized();
    const timedOut = transport.request("projects.writeFile", {}, { timeoutMs: 100 });
    const rejected = expect(timedOut).rejects.toThrow("Request timed out: projects.writeFile");
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    // The timed-out request still holds its slot through the orphan grace, but
    // it proves nothing about the socket.
    window.dispatchEvent(new Event("focus"));
    expect(sentEnvelopes(socket).at(-1)!.body._tag).toBe("server.probe");
    transport.dispose();
  });

  it("reconnects when a foreground probe expires behind an orphaned probe in silence", async () => {
    const { transport, socket } = connectSynchronized();
    const orphan = transport.request("server.probe", {}, { timeoutMs: 100, retry: false });
    const timedOut = expect(orphan).rejects.toThrow("Request timed out: server.probe");
    await vi.advanceTimersByTimeAsync(100);
    await timedOut;
    // The orphan still holds the single health slot, so the probe queues.
    window.dispatchEvent(new Event("focus"));
    expect(socket.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sockets).toHaveLength(2);
    transport.dispose();
  });

  it("keeps the socket when a frame arrives while a foreground probe waits for the health slot", async () => {
    const { transport, socket } = connectSynchronized();
    const orphan = transport.request("server.probe", {}, { timeoutMs: 100, retry: false });
    const orphanId = sentEnvelopes(socket)[0]!.id;
    const timedOut = expect(orphan).rejects.toThrow("Request timed out: server.probe");
    await vi.advanceTimersByTimeAsync(100);
    await timedOut;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(2_900);
    // The late answer frees the slot; the probe is sent with too little time left.
    respond(socket, orphanId, { result: {} });
    expect(socket.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets).toHaveLength(1);
    expect(socket.readyState).toBe(MockWebSocket.OPEN);
    transport.dispose();
  });

  it("rejects queued work on reconnect and starts the new socket with free slots", async () => {
    const { transport, socket } = connectSynchronized();
    const queued = Array.from({ length: 10 }, () =>
      transport.request("projects.writeFile", {}, { timeoutMs: null }),
    );
    // Sent mutations may have executed; the two never sent are reported as not sent.
    const rejections = queued.map((request, index) =>
      index < 8
        ? expect(request).rejects.toThrow("WebSocket connection closed.")
        : expect(request).rejects.toMatchObject({ code: "ConnectionNotReady" }),
    );
    transport.reconnect();
    await Promise.all(rejections);
    const next = getSocket();
    next.open();
    noteWsSynchronized();
    const fresh = Array.from({ length: 8 }, () =>
      transport.request("projects.writeFile", {}).catch(() => undefined),
    );
    expect(next.sent).toHaveLength(8);
    expect(socket.sent).toHaveLength(8);
    transport.dispose();
    await Promise.all(fresh);
  });

  it("holds a mutation created during synchronization and sends it once synchronized", async () => {
    const transport = new WsTransport("ws://localhost:3020");
    const socket = getSocket();
    socket.open();
    const mutation = transport.request("projects.writeFile", {});
    expect(socket.sent).toHaveLength(0);
    noteWsSynchronized();
    expect(sentEnvelopes(socket).map((envelope) => envelope.body._tag)).toEqual([
      "projects.writeFile",
    ]);
    respond(socket, sentEnvelopes(socket)[0]!.id, { result: "ok" });
    await expect(mutation).resolves.toBe("ok");
    transport.dispose();
  });

  it("removes an aborted unsent request from its queue", async () => {
    const { transport, socket } = connectSynchronized();
    const blockers = Array.from({ length: 8 }, () =>
      transport.request("projects.writeFile", {}, { timeoutMs: null }).catch(() => undefined),
    );
    const controller = new AbortController();
    const aborted = transport.request(
      "projects.writeFile",
      { marker: "aborted" },
      { signal: controller.signal },
    );
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    respond(socket, sentEnvelopes(socket)[0]!.id);
    expect(sentEnvelopes(socket).some((envelope) => envelope.body.marker === "aborted")).toBe(
      false,
    );
    transport.dispose();
    await Promise.all(blockers);
  });

  it("treats a busy probe answer as alive and skips probing only for sent requests", async () => {
    const { transport, socket } = connectSynchronized();
    window.dispatchEvent(new Event("focus"));
    const probe = sentEnvelopes(socket).at(-1)!;
    expect(probe.body._tag).toBe("server.probe");
    respond(socket, probe.id, {
      error: { message: "busy", code: "RpcBusy", retryable: true, retryAfterMs: 250 },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets).toHaveLength(1);
    expect(socket.readyState).toBe(MockWebSocket.OPEN);
    // The probe never retried.
    expect(
      sentEnvelopes(socket).filter((envelope) => envelope.body._tag === "server.probe"),
    ).toHaveLength(1);
    transport.dispose();
  });

  it("retries a busy read at most three times and never retries a mutation", async () => {
    const { transport, socket } = connectSynchronized();
    const read = transport.request("git.status", {});
    const rejected = expect(read).rejects.toMatchObject({ code: "RpcBusy" });
    for (let attempt = 0; attempt < 3; attempt++) {
      respond(socket, sentEnvelopes(socket).at(-1)!.id, {
        error: { message: "busy", code: "RpcBusy", retryable: true },
      });
      await vi.advanceTimersByTimeAsync(600);
    }
    await rejected;
    expect(socket.sent).toHaveLength(3);
    expect(readRpcDiagnostics().counters.rpcBusy).toBe(3);
    transport.dispose();
  });

  it("holds runtime-dependent requests while the server starts and releases them when ready", async () => {
    const { transport, socket } = connectSynchronized();
    socket.serverMessage(welcome({ state: "starting", revision: 0 }));
    const held = transport.request("orchestration.archiveWorkflow", { workflowId: "w" });
    const independent = transport.request("git.status", {});
    expect(sentEnvelopes(socket).map((envelope) => envelope.body._tag)).toEqual(["git.status"]);
    respond(socket, sentEnvelopes(socket)[0]!.id, { result: "status" });
    await expect(independent).resolves.toBe("status");
    // A stale revision does not release it.
    socket.serverMessage(readiness({ state: "ready", revision: 0 }));
    expect(socket.sent).toHaveLength(1);
    socket.serverMessage(readiness({ state: "ready", revision: 1 }));
    const archive = sentEnvelopes(socket).at(-1)!;
    expect(archive.body._tag).toBe("orchestration.archiveWorkflow");
    respond(socket, archive.id, { result: "archived" });
    await expect(held).resolves.toBe("archived");
    transport.dispose();
  });

  it("requeues a ServerStarting rejection, even for a mutation, until readiness", async () => {
    const { transport, socket } = connectSynchronized();
    const mutation = transport.request("orchestration.archiveWorkflow", { workflowId: "w" });
    const first = sentEnvelopes(socket)[0]!;
    respond(socket, first.id, {
      error: { message: "starting", code: "ServerStarting", retryable: true, retryAfterMs: 1000 },
    });
    expect(socket.sent).toHaveLength(1);
    socket.serverMessage(welcome({ state: "starting", revision: 0 }));
    socket.serverMessage(readiness({ state: "ready", revision: 1 }));
    expect(socket.sent).toHaveLength(2);
    respond(socket, sentEnvelopes(socket)[1]!.id, { result: "archived" });
    await expect(mutation).resolves.toBe("archived");
    expect(readRpcDiagnostics().counters.rpcServerStarting).toBe(1);
    transport.dispose();
  });

  it("rejects held requests with the server's message when startup fails", async () => {
    const { transport, socket } = connectSynchronized();
    socket.serverMessage(welcome({ state: "starting", revision: 0 }));
    const held = transport.request("orchestration.archiveWorkflow", { workflowId: "w" });
    socket.serverMessage(readiness({ state: "failed", revision: 1, message: "Migration failed." }));
    await expect(held).rejects.toThrow("Migration failed.");
    transport.dispose();
  });

  it("keeps a failed startup final when a ServerStarting response arrives after it", async () => {
    const { transport, socket } = connectSynchronized();
    const inFlight = transport.request("orchestration.archiveWorkflow", { workflowId: "w" });
    socket.serverMessage(readiness({ state: "failed", revision: 1, message: "Migration failed." }));
    respond(socket, sentEnvelopes(socket)[0]!.id, {
      error: { message: "starting", code: "ServerStarting", retryable: true, retryAfterMs: 1000 },
    });
    await expect(inFlight).rejects.toMatchObject({
      code: "ServerStartFailed",
      message: "Migration failed.",
    });
    // Later runtime requests are not parked behind a reopened wait.
    const later = transport.request("orchestration.archiveWorkflow", { workflowId: "w2" });
    expect(socket.sent).toHaveLength(2);
    respond(socket, sentEnvelopes(socket)[1]!.id, { result: "archived" });
    await expect(later).resolves.toBe("archived");
    transport.dispose();
  });

  it("does not let React Query retry transport-owned failures", () => {
    for (const code of [
      "RpcBusy",
      "ServerStarting",
      "ConnectionNotReady",
      "QueueExpired",
      "BackgroundShed",
      "RpcQueueFull",
      "ResponseEncodeFailed",
      "WorkspaceSearchRestricted",
    ])
      expect(isQueryRetryable(new WsRequestError("x", code))).toBe(false);
    expect(isQueryRetryable(new DOMException("aborted", "AbortError"))).toBe(false);
    expect(isQueryRetryable(new Error("F5 was updated. Reload to continue."))).toBe(false);
    expect(isQueryRetryable(new WsRequestError("Project not found."))).toBe(true);
    expect(isQueryRetryable(new Error("Request timed out: git.status"))).toBe(true);
  });
});
