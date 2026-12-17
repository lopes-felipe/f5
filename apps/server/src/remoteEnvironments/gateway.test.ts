import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { expect, it, vi } from "vitest";
import { proxyEnvironmentHttp, proxyEnvironmentUpgrade } from "./gateway";
import type { RemoteEnvironments } from "./RemoteEnvironments";

it.skipIf(process.platform === "win32")(
  "forwards HTTP and WebSocket to the Unix socket using only the server credential",
  async () => {
    const directory = await mkdtemp("/tmp/f5-env-gateway-");
    const file = join(directory, "fwd");
    const id = "a".repeat(32);
    let seen: IncomingHttpHeaders = {};
    let active = true;
    let expireDuringUpgrade = false;
    const upstream = createServer((request, response) => {
      seen = request.headers;
      expect(request.url).toBe("/attachments/example");
      response.writeHead(200, {
        "Set-Cookie": "malicious=1",
        "Content-Type": "text/html",
        "Clear-Site-Data": '"cookies"',
      });
      response.end("<script>bad()</script>");
    });
    const remoteWs = new WebSocketServer({ server: upstream });
    remoteWs.on("headers", (headers, request) => {
      seen = request.headers;
      headers.push("Set-Cookie: malicious=1");
      if (expireDuringUpgrade) active = false;
    });
    remoteWs.on("connection", (peer) => peer.send("remote"));
    const route = {
      route: (candidate: string) =>
        candidate !== id
          ? { status: 404 }
          : { status: 200, socket: file, token: "remote-token", release: () => {} },
    } as unknown as RemoteEnvironments;
    const local = createServer((req, res) =>
      proxyEnvironmentHttp(route, req, res, new URL(req.url!, "http://localhost")),
    );
    local.on("upgrade", (req, stream, head) =>
      proxyEnvironmentUpgrade(
        route,
        req,
        stream,
        head,
        new URL(req.url!, "http://localhost"),
        () => active,
      ),
    );
    let client: WebSocket | undefined;
    try {
      upstream.listen(file);
      await once(upstream, "listening");
      local.listen(0, "127.0.0.1");
      await once(local, "listening");
      const port = (local.address() as { port: number }).port;
      const url = "http://127.0.0.1:" + port + "/env/" + id;
      const reply = await fetch(url + "/attachments/example?token=local-query", {
        headers: {
          Cookie: "local-session=value",
          Authorization: "Bearer local-token",
          Origin: "http://localhost",
          "X-Forwarded-For": "127.0.0.1",
          "Proxy-Authorization": "Basic local",
        },
      });
      expect(await reply.text()).toContain("<script>");
      expect(reply.headers.has("set-cookie")).toBe(false);
      expect(reply.headers.has("clear-site-data")).toBe(false);
      expect(reply.headers.get("content-security-policy")).toContain("sandbox");
      expect(seen).toMatchObject({ host: "localhost", authorization: "Bearer remote-token" });
      for (const header of ["cookie", "origin", "x-forwarded-for", "proxy-authorization"]) {
        expect(seen[header]).toBeUndefined();
      }
      expect((await fetch(url + "/")).status).toBe(404);
      client = new WebSocket(url.replace("http:", "ws:") + "/?token=local-query", {
        headers: { Cookie: "local-session=value", Authorization: "Bearer local-token" },
      });
      client.on("upgrade", (response) => expect(response.headers["set-cookie"]).toBeUndefined());
      const [frame] = await once(client, "message");
      expect(frame.toString()).toBe("remote");
      expect(seen).toMatchObject({ host: "localhost", authorization: "Bearer remote-token" });
      expect(seen.cookie).toBeUndefined();
      client.terminate();
      expireDuringUpgrade = true;
      client = new WebSocket(url.replace("http:", "ws:") + "/");
      await expect(once(client, "open")).rejects.toThrow();
      expect(active).toBe(false);
    } finally {
      client?.terminate();
      for (const peer of remoteWs.clients) peer.terminate();
      await Promise.all(
        [local, upstream].map(
          (server) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "refuses disallowed routes, redirects and disconnected remotes and releases every stream",
  async () => {
    const directory = await mkdtemp("/tmp/f5-env-gateway-");
    const file = join(directory, "fwd");
    const id = "b".repeat(32);
    const offline = "c".repeat(32);
    let upstreamHits = 0;
    let releases = 0;
    const upstream = createServer((request, response) => {
      upstreamHits++;
      if (request.url === "/attachments/redirect") {
        response.writeHead(302, { Location: "http://evil.example/" });
        response.end();
        return;
      }
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end("ok");
    });
    const route = {
      route: (candidate: string) =>
        candidate === id
          ? {
              status: 200,
              socket: file,
              token: "remote-token",
              release: () => {
                releases++;
              },
            }
          : candidate === offline
            ? { status: 503 }
            : { status: 404 },
    } as unknown as RemoteEnvironments;
    const local = createServer((req, res) =>
      proxyEnvironmentHttp(route, req, res, new URL(req.url!, "http://localhost")),
    );
    local.on("upgrade", (req, stream, head) =>
      proxyEnvironmentUpgrade(route, req, stream, head, new URL(req.url!, "http://localhost")),
    );
    try {
      upstream.listen(file);
      await once(upstream, "listening");
      local.listen(0, "127.0.0.1");
      await once(local, "listening");
      const base = "http://127.0.0.1:" + (local.address() as { port: number }).port + "/env/";
      expect((await fetch(base + offline + "/attachments/a")).status).toBe(503);
      expect((await fetch(base + "d".repeat(32) + "/attachments/a")).status).toBe(404);
      expect((await fetch(base + "not-an-id/attachments/a")).status).toBe(404);
      expect((await fetch(base + id + "/api/anything")).status).toBe(404);
      expect((await fetch(base + id + "/attachments/a", { method: "DELETE" })).status).toBe(404);
      expect(
        (await fetch(base + id + "/attachments/a", { method: "POST", body: "x" })).status,
      ).toBe(404);
      expect(upstreamHits).toBe(0);
      expect(
        (await fetch(base + id + "/attachments/redirect", { redirect: "manual" })).status,
      ).toBe(502);
      const ok = await fetch(base + id + "/attachments/a");
      expect(await ok.text()).toBe("ok");
      expect(upstreamHits).toBe(2);
      await vi.waitFor(() => expect(releases).toBe(2));
      for (const [path, status] of [
        [offline + "/", 503],
        [id + "/not-root", 404],
      ] as const) {
        const ws = new WebSocket(base.replace("http:", "ws:") + path);
        const [, response] = await once(ws, "unexpected-response");
        expect(response.statusCode).toBe(status);
        ws.on("error", () => {});
        ws.terminate();
      }
    } finally {
      await Promise.all(
        [local, upstream].map(
          (server) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
      await rm(directory, { recursive: true, force: true });
    }
  },
);
