import { beforeEach, expect, it, vi } from "vitest";
import fixtures from "../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";
import { checkPhoneAccess, waitForFirstListLayout } from "./diagnostics";
import { MobileConnectionError, MobileRpcError } from "./wsClient";

const { connect, readShell, attachment, rpc } = vi.hoisted(() => ({
  connect: vi.fn(),
  readShell: vi.fn(),
  attachment: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock("./wsClient", async (original) => ({
  ...(await original<typeof import("./wsClient")>()),
  connectMobile: connect,
  readMobileShell: readShell,
  checkMobileAttachment: attachment,
}));

const server = {
  ...fixtures.pair.response,
  deviceName: "Fixture phone",
  origins: ["http://f5.tailnet.ts.net:37730", "http://100.64.1.2:37730"],
};
const shell = fixtures.methods.getThreadShells.response;
const run = (layout = vi.fn()) => checkPhoneAccess(server, new AbortController().signal, layout);

beforeEach(() => {
  vi.resetAllMocks();
  connect.mockImplementation(async (server) => ({
    origin: server.origins[0],
    welcome: fixtures.bootstrap,
    rpc,
  }));
  readShell.mockImplementation(async (_origin, _server, _incarnation, _signal, read) =>
    read(Response.json(shell, { headers: { "X-F5-Shell-Gzip-Bytes": "250" } })),
  );
});

it("closes each diagnostic socket before running HTTP and layout checks", async () => {
  const layout = vi.fn(async (_shell, signal: AbortSignal) => {
    expect(connect.mock.calls.at(-1)?.[1].aborted).toBe(true);
    expect(signal.aborted).toBe(false);
  });
  const { routes } = await run(layout);

  expect(connect.mock.calls.map(([paired]) => paired.origins)).toEqual(
    server.origins.map((origin) => [origin]),
  );
  expect(connect.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
  expect(rpc.mock.calls).toEqual([
    ["probe", {}],
    ["probe", {}],
  ]);
  expect(attachment.mock.calls.map(([origin]) => origin)).toEqual(server.origins);
  expect(layout).toHaveBeenCalledTimes(2);
  expect(routes).toMatchObject([
    {
      route: "MagicDNS",
      hostVersion: fixtures.bootstrap.serverVersion,
      gzipBytes: 250,
      firstListMs: expect.any(Number),
      attachment: "passed",
      failures: [],
    },
    {
      route: "Tailscale IPv4",
      gzipBytes: 250,
      firstListMs: expect.any(Number),
      attachment: "passed",
      failures: [],
    },
  ]);
});

it("reports an attachment-specific 429 and still checks the other address", async () => {
  attachment.mockRejectedValueOnce(new MobileConnectionError("rate-limited", Date.now() + 2000));
  const report = await run();
  expect(report.retryAt).toBeUndefined();
  expect(report.routes).toMatchObject([
    { route: "MagicDNS", failures: [{ stage: "attachment", reason: "rate-limited" }] },
    { route: "Tailscale IPv4", attachment: "passed", failures: [] },
  ]);
});

it("records independent shell and layout failures without skipping attachments", async () => {
  readShell.mockRejectedValueOnce(new MobileRpcError("http-409"));
  const { routes } = await run(vi.fn().mockRejectedValue(new MobileRpcError("layout-timeout")));
  expect(routes).toMatchObject([
    { failures: [{ stage: "shell", reason: "http-409" }], attachment: "passed" },
    {
      failures: [{ stage: "first list layout", reason: "layout-timeout" }],
      attachment: "passed",
    },
  ]);
});

it.each(["revoked", "access-off", "update-required"] as const)(
  "stops after %s without contacting a second address",
  async (state) => {
    connect.mockRejectedValueOnce(new MobileConnectionError(state));
    const { routes } = await run();
    expect(routes).toMatchObject([{ failures: [{ stage: "WebSocket", reason: state }] }]);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(attachment).not.toHaveBeenCalled();
  },
);

it("retains finished routes and returns the transport retry deadline", async () => {
  const retryAt = Date.now() + 60_000;
  rpc
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new MobileConnectionError("rate-limited", retryAt));
  expect(await run()).toMatchObject({
    retryAt,
    routes: [
      { failures: [], attachment: "passed" },
      { failures: [{ stage: "WebSocket", reason: "rate-limited" }] },
    ],
  });
});

it("redacts unrecognized error codes and uses the gzip Content-Length fallback", async () => {
  rpc.mockRejectedValueOnce(new MobileRpcError("private.tailnet.ts.net"));
  readShell.mockImplementationOnce(async (_origin, _server, _incarnation, _signal, read) =>
    read(Response.json(shell, { headers: { "Content-Length": "309" } })),
  );
  expect((await run()).routes).toMatchObject([
    { failures: [{ stage: "WebSocket", reason: "request-failed" }] },
    { gzipBytes: 309, attachment: "passed" },
  ]);
});

it("distinguishes saved IPv4 and IPv6 addresses in the report", async () => {
  const { routes } = await checkPhoneAccess(
    { ...server, origins: ["http://100.64.1.2:37730", "http://[fd7a:115c:a1e0::2]:37730"] },
    new AbortController().signal,
    vi.fn(),
  );
  expect(routes.map((route) => route.route)).toEqual(["Tailscale IPv4", "Tailscale IPv6"]);
});

it("cancels the diagnostic without contacting later addresses", async () => {
  const controller = new AbortController();
  const later = Promise.withResolvers<void>();
  const result = checkPhoneAccess(server, controller.signal, async (_shell, signal) => {
    controller.abort();
    expect(signal.aborted).toBe(true);
    later.resolve();
  });
  const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" });
  await later.promise;
  await rejected;
  expect(connect).toHaveBeenCalledTimes(1);
  expect(attachment).not.toHaveBeenCalled();
});

it("bounds the first list layout step", async () => {
  vi.useFakeTimers();
  try {
    const result = waitForFirstListLayout(new AbortController().signal, vi.fn());
    const rejected = expect(result).rejects.toMatchObject({ code: "layout-timeout" });
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
  } finally {
    vi.useRealTimers();
  }
});
