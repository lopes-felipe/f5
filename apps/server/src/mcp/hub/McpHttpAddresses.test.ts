import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { mcpOAuthFetch } from "./McpOAuth.ts";

const dns = vi.hoisted(() => ({ answer: "203.0.113.10" }));
vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: dns.answer, family: 4 }],
}));

afterEach(() => vi.unstubAllEnvs());

it("pins the proxy authority on its first connection and rejects later private DNS answers", async () => {
  const connects: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (request, socket) => {
    connects.push(request.url ?? "");
    socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    socket.once("data", () =>
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"),
    );
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Proxy did not bind.");
  vi.stubEnv("http_proxy", "http://127.0.0.1:" + address.port);
  vi.stubEnv("https_proxy", "");
  vi.stubEnv("no_proxy", "");
  try {
    const url = "http://mcp-public.test/mcp";
    const fetch = mcpOAuthFetch(url, []);
    expect(await (await fetch(url)).text()).toBe("ok");
    expect(connects).toEqual(["203.0.113.10:80"]);
    dns.answer = "127.0.0.1";
    await expect(fetch(url)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "MCP connection blocked by address policy." }),
    });
    expect(connects).toEqual(["203.0.113.10:80"]);
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});
