import { afterEach, expect, it, vi } from "vitest";
import fixtures from "../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";
import { useMobileModel } from "./model";
import { mobileSync } from "./sync";
import { MobileRpcError } from "./wsClient";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  shell: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock("./storage", () => ({ readPairedServer: vi.fn(), writePairedServer: vi.fn() }));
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

afterEach(async () => {
  await mobileSync.setServer(null);
  vi.resetAllMocks();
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
      return "checked";
    }, new AbortController().signal),
  ).resolves.toBe("checked");

  await vi.waitFor(() => expect(useMobileModel.getState().status).toBe("ready"));
  expect(mocks.connect).toHaveBeenCalledTimes(2);
  expect(useMobileModel.getState().server).toBe(paired);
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
  await vi.waitFor(() => expect(model().stale).toBe(false));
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
    expect(model().stale).toBe(false);
  });
});
