import { afterEach, expect, it, vi } from "vitest";
import fixtures from "../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";
import { MOBILE_HTML_RENDER_MAX_BYTES } from "@t3tools/contracts/mobile/v1";
import {
  checkMobileAttachment,
  connectMobile,
  readMobileHtmlRender,
  readMobileShell,
} from "./wsClient";
import { decodeMobileTail } from "./decode";

const paired = {
  ...fixtures.pair.response,
  origins: ["http://100.64.1.2:37730"],
  deviceName: "Phone",
};
afterEach(() => vi.unstubAllGlobals());

it("refuses a page over the phone limit before downloading it", async () => {
  const fetch = vi.fn().mockResolvedValue(
    new Response(null, {
      headers: { "Content-Length": String(MOBILE_HTML_RENDER_MAX_BYTES + 1) },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(
    readMobileHtmlRender(paired.origins[0]!, paired, "page-1", new AbortController().signal),
  ).rejects.toMatchObject({ code: "too-large" });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    paired.origins[0] + "/mobile/v1/attachments/page-1",
    expect.objectContaining({ method: "HEAD" }),
  );
});

it("downloads a page that fits after checking its size", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { headers: { "Content-Length": "9" } }))
    .mockResolvedValueOnce(new Response("<p>Hi</p>"));
  vi.stubGlobal("fetch", fetch);
  await expect(
    readMobileHtmlRender(paired.origins[0]!, paired, "page-1", new AbortController().signal),
  ).resolves.toBe("<p>Hi</p>");
  expect(fetch).toHaveBeenLastCalledWith(
    paired.origins[0] + "/mobile/v1/attachments/page-1",
    expect.objectContaining({ method: "GET" }),
  );
  await expect(
    readMobileHtmlRender(paired.origins[0]!, paired, "../x", new AbortController().signal),
  ).rejects.toMatchObject({ code: "invalid-request" });
});

it("rejects a malformed upload receipt before issuing a download", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ uploadId: "../private" }));
  vi.stubGlobal("fetch", fetch);
  await expect(
    checkMobileAttachment(paired.origins[0]!, paired, new AbortController().signal),
  ).rejects.toMatchObject({ code: "invalid-upload-receipt" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("rejects an attachment with a mismatched download", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ uploadId: "fixture-file" }))
    .mockResolvedValueOnce(new Response("different"));
  vi.stubGlobal("fetch", fetch);
  await expect(
    checkMobileAttachment(paired.origins[0]!, paired, new AbortController().signal),
  ).rejects.toMatchObject({ code: "attachment-mismatch" });
  expect(fetch).toHaveBeenCalledWith(
    paired.origins[0] + "/mobile/v1/attachments/uploads/fixture-file",
    expect.objectContaining({ method: "GET" }),
  );
});

it.each([
  [429, "busy", { state: "rate-limited", retryAt: expect.any(Number) }],
  [401, "unauthorized", { state: "revoked" }],
  [503, "disabled", { state: "access-off" }],
  [503, "starting", { code: "starting" }],
])("reports attachment status %s with %s", async (status, error, expected) => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(Response.json({ error }, { status, headers: { "Retry-After": "2" } })),
  );
  await expect(
    checkMobileAttachment(paired.origins[0]!, paired, new AbortController().signal),
  ).rejects.toMatchObject(expected);
});

it.each([
  ["starting", "code", "starting"],
  ["disabled", "state", "access-off"],
])("preserves the pairing on a %s shell response", async (error, field, value) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error }, { status: 503 })));
  await expect(
    readMobileShell(paired.origins[0]!, paired, "incarnation", new AbortController().signal),
  ).rejects.toMatchObject({ [field]: value });
});

it("retries a replaced backend without classifying the paired server as a different identity", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(fixtures.status))
    .mockResolvedValueOnce(Response.json(fixtures.bootstrap));
  vi.stubGlobal("fetch", fetch);
  let socket!: FakeSocket;
  class FakeSocket {
    onmessage?: (event: { data: string }) => void;
    close = vi.fn();
    constructor() {
      socket = this;
    }
  }
  vi.stubGlobal("WebSocket", FakeSocket);
  const pending = connectMobile(paired, new AbortController().signal, {
    push: vi.fn(),
    disconnected: vi.fn(),
  });
  await vi.waitFor(() => expect(socket?.onmessage).toBeTypeOf("function"));
  socket.onmessage?.({
    data: JSON.stringify({
      channel: "mobile.welcome",
      body: { ...fixtures.bootstrap, backendIncarnation: "restarted" },
    }),
  });
  await expect(pending).rejects.toMatchObject({ state: "offline" });
});

it("ignores additive approval choices and keeps unknown question modes on the host", () => {
  const tail = fixtures.methods.getThreadTail.response;
  const value = decodeMobileTail({
    ...tail,
    approvals: tail.approvals.map((approval) => ({
      ...approval,
      decisions: [...approval.decisions, "future"],
      nestedField: true,
    })),
    pendingInputs: [
      { requestId: "future", hostOnly: false, responseMode: "future", questions: [] },
    ],
  });
  expect(value.approvals).toEqual(tail.approvals);
  expect(value.pendingInputs[0]).toMatchObject({ hostOnly: true, questions: [] });
});

it("drains simultaneous waiters independently on cancellation, reply, and socket close", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json(fixtures.status))
      .mockResolvedValueOnce(Response.json(fixtures.bootstrap)),
  );
  const native = {
    readyState: 1,
    onmessage: undefined as ((event: { data: string }) => void) | undefined,
    close: vi.fn(),
    send: vi.fn(),
  };
  vi.stubGlobal(
    "WebSocket",
    Object.assign(
      vi.fn(function () {
        return native;
      }),
      { OPEN: 1 },
    ),
  );
  const controller = new AbortController();
  const connecting = connectMobile(paired, controller.signal, {
    push: vi.fn(),
    disconnected: vi.fn(),
  });
  await vi.waitFor(() => expect(native?.onmessage).toBeTypeOf("function"));
  native.onmessage?.({
    data: JSON.stringify({ channel: "mobile.welcome", body: fixtures.bootstrap }),
  });
  const socket = await connecting;
  const response = socket.rpc("probe", {});
  const cancel = new AbortController();
  const canceledWait = socket.drain(cancel.signal);
  const replied = vi.fn();
  const stillWaiting = socket.drain().then(replied);
  cancel.abort();
  await canceledWait;
  expect(replied).not.toHaveBeenCalled();

  const { id } = JSON.parse(native.send.mock.calls[0]![0]);
  native.onmessage?.({ data: JSON.stringify({ id, ok: true, body: true }) });
  await expect(response).resolves.toBe(true);
  await stillWaiting;
  expect(replied).toHaveBeenCalledOnce();

  const interrupted = expect(socket.rpc("probe", {})).rejects.toMatchObject({ state: "offline" });
  const drains = Promise.all([socket.drain(), socket.drain()]);
  controller.abort();
  await interrupted;
  await drains;
});
