import { WS_METHODS } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn<(method: string, input?: unknown) => Promise<unknown>>());
vi.mock("./remoteEnvironments", () => ({ remoteEnvironmentRequest: request }));

const { remoteLoopbackTarget, resolvePreviewUrl, throughForward, urlPort } =
  await import("./remotePreview");

const REMOTE = "a".repeat(32);
afterEach(() => request.mockReset());

it("recognizes loopback URLs, including the typed scheme-less form", () => {
  expect(remoteLoopbackTarget("localhost:5173/app")?.href).toBe("http://localhost:5173/app");
  expect(remoteLoopbackTarget("http://0.0.0.0:3000")?.hostname).toBe("0.0.0.0");
  expect(remoteLoopbackTarget("http://[::1]:8080/")?.hostname).toBe("[::1]");
  expect(remoteLoopbackTarget("https://example.com")).toBeUndefined();
  expect(remoteLoopbackTarget("file:///etc/hosts")).toBeUndefined();
  expect(urlPort(new URL("https://localhost"))).toBe(443);
});

it("keeps path, query and hash when routing through a forward", () => {
  expect(
    throughForward(new URL("http://localhost:5173/a/b?x=1#top"), {
      remotePort: 5173,
      localPort: 49_152,
      localUrl: "http://127.0.0.1:49152",
    }),
  ).toBe("http://127.0.0.1:49152/a/b?x=1#top");
});

it("forwards loopback URLs only for remote environments", async () => {
  request.mockResolvedValue({
    remotePort: 5173,
    localPort: 49_152,
    localUrl: "http://127.0.0.1:49152",
  });
  expect(await resolvePreviewUrl("local", "http://localhost:5173")).toBe("http://localhost:5173");
  expect(await resolvePreviewUrl(REMOTE, "https://example.com/x")).toBe("https://example.com/x");
  expect(request).not.toHaveBeenCalled();
  expect(await resolvePreviewUrl(REMOTE, "localhost:5173/app")).toBe("http://127.0.0.1:49152/app");
  expect(request).toHaveBeenCalledWith(WS_METHODS.environmentsForwardPort, {
    id: REMOTE,
    remotePort: 5173,
  });
  await expect(resolvePreviewUrl(REMOTE, "http://localhost/")).rejects.toThrow("privileged");
});
