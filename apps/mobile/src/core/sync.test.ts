import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixtures from "../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";
import { useMobileModel } from "./model";
import type { PairedServer } from "./pairing";
import { writePairedServers } from "./storage";
import { mobileSync } from "./sync";
import { MobileConnectionError, MobileRpcError } from "./wsClient";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  shell: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock("./storage", () => ({ readPairedServers: vi.fn(), writePairedServers: vi.fn() }));
vi.mock("./replyStorage", () => ({
  clearReplyDrafts: vi.fn(async () => {}),
  pruneReplyDrafts: vi.fn(async () => {}),
  readThreadVisits: vi.fn(async () => ({})),
  recordThreadVisit: vi.fn(async () => {}),
}));
vi.mock("./wsClient", async (original) => ({
  ...(await original<typeof import("./wsClient")>()),
  connectMobile: mocks.connect,
  readMobileShell: mocks.shell,
}));

const threadId = "thread-fixture";
const paired = {
  ...fixtures.pair.response,
  origins: ["http://100.64.1.2:37730"],
  deviceName: "Phone",
};
const message = fixtures.methods.getThreadTail.response.messages[0]!;
const history = fixtures.methods.getThreadHistory.response;
const shell = { ...fixtures.methods.getThreadShells.response, snapshotSequence: 10 };
const tail = {
  ...fixtures.methods.getThreadTail.response,
  snapshotSequence: 10,
  hasOlderMessages: true,
};

beforeEach(() => {
  vi.mocked(writePairedServers).mockResolvedValue(undefined);
});

afterEach(async () => {
  while (useMobileModel.getState().server) await mobileSync.setServer(null);
  useMobileModel.setState({ servers: [] });
  mobileSync.active(true);
  vi.resetAllMocks();
});

it("switches between paired hosts and moves to the next one when forgetting", async () => {
  mocks.shell.mockResolvedValue(shell);
  mocks.rpc.mockResolvedValue({ head: 10, snapshotRequired: true, batches: [] });
  mocks.connect.mockImplementation(async (server) => ({
    origin: server.origins[0],
    welcome: fixtures.bootstrap,
    rpc: mocks.rpc,
    drain: async () => {},
  }));
  const { clearReplyDrafts } = await import("./replyStorage");
  const other = { ...paired, serverId: "other-host", deviceId: "other-phone" };
  await mobileSync.setServer(paired);
  await mobileSync.setServer(other);
  expect(useMobileModel.getState().servers).toEqual([other, paired]);
  await vi.waitFor(() => expect(useMobileModel.getState().status).toBe("ready"));

  await mobileSync.switchServer(paired.serverId);
  expect(useMobileModel.getState()).toMatchObject({ server: paired, servers: [paired, other] });
  expect(writePairedServers).toHaveBeenLastCalledWith([paired, other]);
  await vi.waitFor(() => expect(mocks.connect.mock.calls.at(-1)?.[0]).toBe(paired));
  expect(clearReplyDrafts).not.toHaveBeenCalled();

  await mobileSync.setServer(null);
  expect(useMobileModel.getState()).toMatchObject({ server: other, servers: [other] });
  expect(clearReplyDrafts).toHaveBeenCalledWith(paired.deviceId);
});

it("suspends normal sync during a diagnostic and resumes the same pairing afterward", async () => {
  mocks.shell.mockResolvedValue(shell);
  mocks.rpc.mockResolvedValue({ head: 10, snapshotRequired: true, batches: [] });
  mocks.connect.mockResolvedValue({
    origin: paired.origins[0],
    welcome: fixtures.bootstrap,
    rpc: mocks.rpc,
    drain: async () => {},
  });
  await mobileSync.setServer(paired);
  await vi.waitFor(() => expect(useMobileModel.getState().status).toBe("ready"));
  const firstSocketSignal = mocks.connect.mock.calls[0]![1] as AbortSignal;

  await expect(
    mobileSync.runDiagnostics(async (server) => {
      expect(server).toBe(paired);
      expect(firstSocketSignal.aborted).toBe(true);
      mobileSync.networkChanged();
      expect(mocks.connect).toHaveBeenCalledTimes(1);
      return { routes: [] };
    }, new AbortController().signal),
  ).resolves.toEqual({ routes: [] });

  await vi.waitFor(() => expect(useMobileModel.getState().status).toBe("ready"));
  expect(mocks.connect).toHaveBeenCalledTimes(2);
  expect(useMobileModel.getState().server).toBe(paired);
});

async function startDiagnosticFixture(drain: (signal?: AbortSignal) => Promise<void>) {
  mocks.shell.mockResolvedValue(shell);
  mocks.rpc.mockResolvedValue({ head: 10, snapshotRequired: true, batches: [] });
  mocks.connect.mockImplementation(async (server) => ({
    origin: server.origins[0],
    welcome: fixtures.bootstrap,
    rpc: mocks.rpc,
    drain,
  }));
  await mobileSync.setServer(paired);
  await vi.waitFor(() => expect(useMobileModel.getState().status).toBe("ready"));
}

it("starts a replacement pairing before an old diagnostic's drain finishes", async () => {
  const waiting = Promise.withResolvers<void>();
  await startDiagnosticFixture(() => waiting.promise);
  const run = vi.fn();
  const oldCheck = mobileSync.runDiagnostics(run, new AbortController().signal);
  const canceled = expect(oldCheck).rejects.toMatchObject({ name: "AbortError" });
  const replacement = { ...paired, deviceId: "replacement-phone" };
  await mobileSync.setServer(replacement);
  await vi.waitFor(() => expect(useMobileModel.getState().status).toBe("ready"));
  expect(mocks.connect.mock.calls.at(-1)?.[0]).toBe(replacement);

  waiting.resolve();
  await canceled;
  expect(run).not.toHaveBeenCalled();
  expect(mocks.connect).toHaveBeenCalledTimes(2);
});

it("waits for a replacement pairing to persist before starting a check or reconnect", async () => {
  await startDiagnosticFixture(async () => {});
  const writing = Promise.withResolvers<void>();
  vi.mocked(writePairedServers).mockReturnValueOnce(writing.promise);
  const replacement = { ...paired, deviceId: "replacement-phone" };
  const replacing = mobileSync.setServer(replacement);
  const run = vi.fn(async (_server: PairedServer) => ({ routes: [] }));

  expect(useMobileModel.getState().server).toBe(paired);
  mobileSync.networkChanged();
  await expect(mobileSync.runDiagnostics(run, new AbortController().signal)).rejects.toMatchObject({
    code: "starting",
  });
  expect(run).not.toHaveBeenCalled();
  expect(mocks.connect).toHaveBeenCalledTimes(1);

  writing.resolve();
  await replacing;
  await vi.waitFor(() => expect(useMobileModel.getState().status).toBe("ready"));
  expect(mocks.connect.mock.calls.at(-1)?.[0]).toBe(replacement);
  await mobileSync.runDiagnostics(run, new AbortController().signal);
  expect(run).toHaveBeenCalledWith(replacement, expect.any(AbortSignal));
});

it("keeps revocation authoritative during a diagnostic drain", async () => {
  const waiting = Promise.withResolvers<void>();
  await startDiagnosticFixture(() => waiting.promise);
  const run = vi.fn();
  const check = mobileSync.runDiagnostics(run, new AbortController().signal);
  const canceled = expect(check).rejects.toMatchObject({ name: "AbortError" });
  const handlers = mocks.connect.mock.calls[0]![2];
  handlers.disconnected(new MobileConnectionError("revoked"), false);
  waiting.resolve();

  await canceled;
  expect(run).not.toHaveBeenCalled();
  expect(useMobileModel.getState()).toMatchObject({ server: null, status: "revoked" });
  expect(writePairedServers).toHaveBeenLastCalledWith([]);
  expect(mocks.connect).toHaveBeenCalledTimes(1);
});

it("cancels an active diagnostic when backgrounding and reconnects when foregrounded", async () => {
  await startDiagnosticFixture(async () => {});
  const running = Promise.withResolvers<void>();
  const check = mobileSync.runDiagnostics(async (_server, signal) => {
    running.resolve();
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }, new AbortController().signal);
  const canceled = expect(check).rejects.toMatchObject({ name: "AbortError" });
  await running.promise;
  mobileSync.active(false);
  mobileSync.active(true);

  await canceled;
  await vi.waitFor(() => expect(useMobileModel.getState().status).toBe("ready"));
  expect(mocks.connect).toHaveBeenCalledTimes(2);
});

it("returns a rate-limited report and waits before resuming sync", async () => {
  await startDiagnosticFixture(async () => {});
  vi.useFakeTimers();
  try {
    const report = { routes: [], retryAt: Date.now() + 2000 };
    await expect(
      mobileSync.runDiagnostics(async () => report, new AbortController().signal),
    ).resolves.toBe(report);
    expect(useMobileModel.getState().status).toBe("rate-limited");
    mobileSync.networkChanged();
    await vi.advanceTimersByTimeAsync(1999);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["during hydration", "while viewing"])(
  "clears a deleted conversation %s without reconnecting",
  async (when) => {
    let push!: (channel: string, body: unknown) => void;
    let deleted = false;
    mocks.connect.mockImplementation(async (_server, _signal, handlers) => {
      push = handlers.push;
      return { origin: paired.origins[0], welcome: fixtures.bootstrap, rpc: mocks.rpc };
    });
    const emptyShell = { ...shell, snapshotSequence: 11, threads: [] };
    mocks.shell.mockImplementation(async () => (deleted ? emptyShell : shell));
    mocks.rpc.mockImplementation(async (method, body) => {
      switch (method) {
        case "subscribe":
          return { head: deleted ? 11 : 10, snapshotRequired: !body.resume, batches: [] };
        case "getThreadShells":
          return emptyShell;
        case "getThreadTail":
          if (deleted) throw new MobileRpcError("stale-action");
          return tail;
        default:
          throw new Error("Unexpected RPC " + method);
      }
    });
    const model = useMobileModel.getState;
    await mobileSync.setServer(paired);
    await vi.waitFor(() => expect(model().status).toBe("ready"));
    deleted = when === "during hydration";
    mobileSync.select(threadId);
    if (!deleted) {
      await vi.waitFor(() => expect(model().details.has(threadId)).toBe(true));
      deleted = true;
      push("mobile.batch", {
        afterSequence: 10,
        throughSequence: 11,
        selectedThreadId: threadId,
        messages: [],
        threadIds: [threadId],
        projectsChanged: false,
        tailInvalidated: true,
        transcriptReset: false,
      });
    }
    await vi.waitFor(
      () => {
        expect(model().selected).toBeNull();
        expect(model().details.has(threadId)).toBe(false);
        expect(model().shell?.threads).toEqual([]);
        expect(model().status).toBe("ready");
      },
      { timeout: 4000 },
    );
    expect(mocks.connect).toHaveBeenCalledTimes(1);
  },
);

it("reuses the shell on selection and discards a history page racing a rewind and tail refresh", async () => {
  const oldPage = Promise.withResolvers<unknown>();
  const preservingTail = Promise.withResolvers<unknown>();
  let push!: (channel: string, body: unknown) => void;
  mocks.connect.mockImplementation(async (_server, _signal, handlers) => {
    push = handlers.push;
    return { origin: paired.origins[0], welcome: fixtures.bootstrap, rpc: mocks.rpc };
  });
  mocks.shell.mockResolvedValue(shell);
  let tailReads = 0;
  mocks.rpc.mockImplementation(async (method, body) => {
    switch (method) {
      case "subscribe":
        return { head: 10, snapshotRequired: !body.resume, batches: [] };
      case "getThreadTail":
        if (++tailReads === 1) return tail;
        if (tailReads === 2) return preservingTail.promise;
        return { ...tail, snapshotSequence: 12, hasOlderMessages: false, messages: [] };
      case "getThreadHistory":
        return oldPage.promise;
      default:
        throw new Error("Unexpected RPC " + method);
    }
  });
  const model = useMobileModel.getState;
  await mobileSync.setServer(paired);
  await vi.waitFor(() => expect(model().status).toBe("ready"));
  mobileSync.select(threadId);
  await vi.waitFor(() => expect(model().details.get(threadId)?.messages).toHaveLength(1));
  await vi.waitFor(() => expect(model().refreshing).toBe(false));
  expect(mocks.shell).toHaveBeenCalledTimes(1);

  // Load an older row into the window so a preserving refresh has something to discard.
  const oldMessage = { ...message, messageId: "old", createdAt: "2025-01-01T00:00:00.000Z" };
  oldPage.resolve({
    ...history,
    messages: [oldMessage],
    cursor: { createdAt: oldMessage.createdAt, messageId: oldMessage.messageId },
  });
  await mobileSync.history(threadId);
  expect(model().details.get(threadId)?.messages).toHaveLength(2);
  const latePage = Promise.withResolvers<unknown>();
  mocks.rpc.mockImplementationOnce(async () => latePage.promise);
  const loading = mobileSync.history(threadId);

  const batch = {
    afterSequence: 10,
    throughSequence: 11,
    selectedThreadId: threadId,
    messages: [],
    threadIds: [],
    projectsChanged: false,
    tailInvalidated: true,
    transcriptReset: false,
  };
  push("mobile.batch", batch);
  await vi.waitFor(() => expect(tailReads).toBe(2));
  push("mobile.batch", { ...batch, afterSequence: 11, throughSequence: 12, transcriptReset: true });
  latePage.resolve({ ...history, messages: [{ ...oldMessage, messageId: "discarded" }] });
  await loading;
  expect(
    model()
      .details.get(threadId)
      ?.messages.map(({ messageId }) => messageId),
  ).not.toContain("discarded");
  preservingTail.resolve({ ...tail, snapshotSequence: 12, hasOlderMessages: false, messages: [] });
  await vi.waitFor(() => {
    expect(model().details.get(threadId)?.cursor).toBeNull();
    expect(model().details.get(threadId)?.messages).toEqual([]);
    expect(model().refreshing).toBe(false);
  });
});

it("keeps actions available while a tool batch refreshes the open thread", async () => {
  const refreshTail = Promise.withResolvers<unknown>();
  let push!: (channel: string, body: unknown) => void;
  mocks.connect.mockImplementation(async (_server, _signal, handlers) => {
    push = handlers.push;
    return { origin: paired.origins[0], welcome: fixtures.bootstrap, rpc: mocks.rpc };
  });
  mocks.shell.mockResolvedValue(shell);
  let tailReads = 0;
  mocks.rpc.mockImplementation(async (method, body) => {
    switch (method) {
      case "subscribe":
        return { head: 10, snapshotRequired: !body.resume, batches: [] };
      case "getThreadTail":
        return ++tailReads === 1 ? tail : refreshTail.promise;
      case "interrupt":
        return {};
      default:
        throw new Error("Unexpected RPC " + method);
    }
  });
  const model = useMobileModel.getState;
  await mobileSync.setServer(paired);
  await vi.waitFor(() => expect(model().status).toBe("ready"));
  mobileSync.select(threadId);
  await vi.waitFor(() => expect(model().refreshing).toBe(false));

  // A tool starting on the host invalidates the open thread's tail.
  push("mobile.batch", {
    afterSequence: 10,
    throughSequence: 11,
    selectedThreadId: threadId,
    messages: [],
    threadIds: [threadId],
    projectsChanged: false,
    tailInvalidated: true,
    transcriptReset: false,
  });
  await vi.waitFor(() => expect(tailReads).toBe(2));
  expect(model().refreshing).toBe(true);
  expect(model().status).toBe("ready");
  await expect(mobileSync.rpc("interrupt", { threadId, turnId: "turn-1" }, true)).resolves.toEqual(
    {},
  );

  refreshTail.resolve({ ...tail, snapshotSequence: 11 });
  await vi.waitFor(() => expect(model().refreshing).toBe(false));
});
