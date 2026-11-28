import { beforeEach, expect, it, vi } from "vitest";
import fixtures from "../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";
import { checkPhoneAccess } from "./diagnostics";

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

it("probes each saved origin independently and closes each diagnostic socket", async () => {
  const layout = vi.fn();
  const result = await checkPhoneAccess(server, new AbortController().signal, layout);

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
  expect(result).toMatchObject([
    { route: "MagicDNS", gzipBytes: 250, firstListMs: expect.any(Number), attachment: "passed" },
    {
      route: "Tailscale IP",
      gzipBytes: 250,
      firstListMs: expect.any(Number),
      attachment: "passed",
    },
  ]);
});

it("reports an attachment failure while still checking the other address", async () => {
  attachment.mockRejectedValueOnce(new Error("attachment failed"));
  const result = await checkPhoneAccess(server, new AbortController().signal, vi.fn());
  expect(result).toMatchObject([
    { route: "MagicDNS", failedAt: "attachment" },
    { route: "Tailscale IP", attachment: "passed" },
  ]);
});
