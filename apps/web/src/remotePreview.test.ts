import { WS_METHODS } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn<(method: string, input?: unknown) => Promise<unknown>>());
vi.mock("./remoteEnvironments", () => ({ remoteEnvironmentRequest: request }));

const {
  forwardHost,
  forwardedPortOf,
  remoteLoopbackTarget,
  resolvePreviewUrl,
  throughForward,
  urlPort,
} = await import("./remotePreview");

const REMOTE = "a".repeat(32);
const OTHER = "b".repeat(32);
const FORWARD = { remotePort: 5173, localPort: 49_152, localUrl: "http://127.0.0.1:49152" };
afterEach(() => request.mockReset());

it("recognizes loopback URLs, including the typed form and *.localhost names", () => {
  expect(remoteLoopbackTarget("localhost:5173/app")?.href).toBe("http://localhost:5173/app");
  expect(remoteLoopbackTarget("http://0.0.0.0:3000")?.hostname).toBe("0.0.0.0");
  expect(remoteLoopbackTarget("http://[::1]:8080/")?.hostname).toBe("[::1]");
  expect(remoteLoopbackTarget("http://app.localhost:5173")?.hostname).toBe("app.localhost");
  expect(remoteLoopbackTarget("http://localhost.:5173")).toBeDefined();
  expect(remoteLoopbackTarget("https://example.com")).toBeUndefined();
  expect(remoteLoopbackTarget("file:///etc/hosts")).toBeUndefined();
  // A scheme without `//` is not a host and port.
  expect(remoteLoopbackTarget("mailto:me@localhost")).toBeUndefined();
  expect(remoteLoopbackTarget("javascript:alert(1)")).toBeUndefined();
  expect(urlPort(new URL("https://localhost"))).toBe(443);
});

it("keeps path, query and hash when routing through a forward", () => {
  expect(throughForward(new URL("http://localhost:5173/a/b?x=1#top"), FORWARD)).toBe(
    "http://127.0.0.1:49152/a/b?x=1#top",
  );
  expect(
    throughForward(new URL("http://localhost:5173/a"), FORWARD, forwardHost(REMOTE, 5173)),
  ).toBe("http://f5-aaaaaaaa-5173.localhost:49152/a");
});

it("forwards loopback URLs only for remote environments, on a forward host of their own", async () => {
  request.mockResolvedValue(FORWARD);
  expect(await resolvePreviewUrl("local", "http://localhost:5173")).toBe("http://localhost:5173");
  expect(await resolvePreviewUrl(REMOTE, "https://example.com/x")).toBe("https://example.com/x");
  expect(await resolvePreviewUrl(REMOTE, "mailto:me@localhost")).toBe("mailto:me@localhost");
  expect(request).not.toHaveBeenCalled();
  expect(await resolvePreviewUrl(REMOTE, "localhost:5173/app")).toBe(
    "http://f5-aaaaaaaa-5173.localhost:49152/app",
  );
  expect(request).toHaveBeenCalledWith(WS_METHODS.environmentsForwardPort, {
    id: REMOTE,
    remotePort: 5173,
  });
  // The system browser gets 127.0.0.1, which every browser resolves.
  expect(await resolvePreviewUrl(REMOTE, "http://localhost:5173/x", "external")).toBe(
    "http://127.0.0.1:49152/x",
  );
  await expect(resolvePreviewUrl(REMOTE, "http://localhost/")).rejects.toThrow("privileged");
});

it("maps an edited or recent forward URL back to its remote port, never to the local one", async () => {
  request.mockResolvedValue(FORWARD);
  expect(await resolvePreviewUrl(REMOTE, "http://f5-aaaaaaaa-5173.localhost:49152/other?q=1")).toBe(
    "http://f5-aaaaaaaa-5173.localhost:49152/other?q=1",
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(WS_METHODS.environmentsForwardPort, {
    id: REMOTE,
    remotePort: 5173,
  });
  expect(forwardedPortOf(REMOTE, "http://f5-aaaaaaaa-5173.localhost:49152/")).toBe(5173);
  expect(forwardedPortOf(OTHER, "http://f5-aaaaaaaa-5173.localhost:49152/")).toBeUndefined();
  expect(forwardedPortOf(REMOTE, "http://localhost:5173/")).toBeUndefined();
});

it("leaves another remote's forward alone and refuses credentials before forwarding", async () => {
  request.mockResolvedValue(FORWARD);
  expect(await resolvePreviewUrl(OTHER, "http://f5-aaaaaaaa-5173.localhost:49152/")).toBe(
    "http://f5-aaaaaaaa-5173.localhost:49152/",
  );
  await expect(resolvePreviewUrl(REMOTE, "http://u:p@localhost:5173/")).rejects.toThrow(
    "user name or password",
  );
  expect(request).not.toHaveBeenCalled();
  // *.localhost names a server on the remote host too, not one on this computer.
  expect(await resolvePreviewUrl(REMOTE, "http://app.localhost:5173/")).toBe(
    "http://f5-aaaaaaaa-5173.localhost:49152/",
  );
});
