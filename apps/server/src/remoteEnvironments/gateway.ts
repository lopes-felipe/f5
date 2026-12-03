import {
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import {
  BROWSER_SESSION_TOKEN_PREFIX,
  ORCHESTRATION_STARTUP_SNAPSHOT_PATH,
} from "@t3tools/shared/backendPaths";
import type { RemoteEnvironments } from "./RemoteEnvironments";

const requestHeaders = [
  "accept",
  "accept-encoding",
  "content-type",
  "content-length",
  "range",
  "if-none-match",
  "x-f5-protocol",
  "x-f5-min-server-protocol",
  "x-f5-upload-client",
  "x-f5-file-name",
];
const responseHeaders = [
  "content-type",
  "content-length",
  "content-range",
  "content-encoding",
  "content-disposition",
  "accept-ranges",
  "etag",
  "retry-after",
];
const upgradeRequestHeaders = [
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
];
const upgradeResponseHeaders = [
  "sec-websocket-accept",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
];

function pick(headers: IncomingHttpHeaders, keys: readonly string[]) {
  return Object.fromEntries(
    keys.flatMap((key) => {
      const value = headers[key];
      return typeof value === "string" ? [[key, value] as const] : [];
    }),
  );
}

function target(url: URL) {
  const match = /^\/env\/([a-f0-9]{32})(\/.*)$/u.exec(url.pathname);
  if (!match) return null;
  const query = new URLSearchParams(url.search);
  query.delete("token");
  return { id: match[1]!, path: match[2]!, query };
}

function targetPath(route: NonNullable<ReturnType<typeof target>>) {
  return route.path + (route.query.size ? "?" + route.query : "");
}

function allowedHttp(path: string, method: string | undefined) {
  if (method === "POST") return path === "/api/attachments/uploads";
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    path === ORCHESTRATION_STARTUP_SNAPSHOT_PATH ||
    path.startsWith("/attachments/") ||
    path.startsWith("/api/attachments/uploads/") ||
    path.startsWith("/api/workspace-assets/")
  );
}

function respondHttp(res: ServerResponse, status: number) {
  res.writeHead(status, { "Cache-Control": "no-store" });
  res.end();
}

export function proxyEnvironmentHttp(
  remotes: RemoteEnvironments | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
) {
  const destination = target(url);
  if (!remotes || !destination || !allowedHttp(destination.path, req.method))
    return respondHttp(res, 404);
  const controller = new AbortController();
  const route = remotes.route(destination.id, () => controller.abort());
  if (route.status !== 200) return respondHttp(res, route.status);
  res.once("close", () => {
    controller.abort();
    route.release();
  });
  const upstream = request(
    {
      socketPath: route.socket,
      path: targetPath(destination),
      method: req.method,
      headers: {
        ...pick(req.headers, requestHeaders),
        host: "localhost",
        authorization: "Bearer " + route.token,
      },
      signal: controller.signal,
    },
    (reply) => {
      upstream.setTimeout(0);
      reply.once("error", () => res.destroy());
      // This origin belongs to the local UI. A remote must never set its cookies,
      // redirect it, or execute a remote document with local origin privileges.
      const headers = {
        ...pick(reply.headers, responseHeaders),
        "Cache-Control": "no-store",
        "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
      };
      const status = reply.statusCode ?? 502;
      if (status >= 300 && status < 400 && status !== 304) {
        reply.destroy();
        return respondHttp(res, 502);
      }
      res.writeHead(status, headers);
      reply.pipe(res);
    },
  );
  upstream.once("error", () => {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else respondHttp(res, 503);
  });
  upstream.setTimeout(60_000, () => upstream.destroy());
  req.once("error", () => upstream.destroy());
  req.pipe(upstream);
}

function respondUpgrade(socket: Duplex, status: 404 | 503) {
  socket.end(
    status === 404
      ? "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
      : "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
  );
}

export function proxyEnvironmentUpgrade(
  remotes: RemoteEnvironments | undefined,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
  isActive: () => boolean = () => true,
) {
  const destination = target(url);
  if (!remotes || !destination || destination.path !== "/") return respondUpgrade(socket, 404);
  const controller = new AbortController();
  const route = remotes.route(destination.id, () => socket.destroy());
  if (route.status !== 200) return respondUpgrade(socket, route.status);
  let upstreamSocket: Duplex | undefined;
  socket.once("close", () => {
    controller.abort();
    upstreamSocket?.destroy();
    route.release();
  });
  const headers = pick(req.headers, upgradeRequestHeaders);
  const offeredProtocols = headers["sec-websocket-protocol"]
    ?.split(",")
    .map((protocol) => protocol.trim());
  if (offeredProtocols) {
    const publicProtocols = offeredProtocols.filter(
      (protocol) => !protocol.startsWith(BROWSER_SESSION_TOKEN_PREFIX),
    );
    if (publicProtocols.length) headers["sec-websocket-protocol"] = publicProtocols.join(", ");
    else delete headers["sec-websocket-protocol"];
  }
  const upstream = request({
    socketPath: route.socket,
    path: targetPath(destination),
    headers: {
      ...headers,
      host: "localhost",
      authorization: "Bearer " + route.token,
      connection: "Upgrade",
      upgrade: "websocket",
    },
    signal: controller.signal,
  });
  upstream.setTimeout(10_000, () => upstream.destroy());
  upstream.once("error", () => {
    if (!socket.destroyed) respondUpgrade(socket, 503);
  });
  upstream.once("response", (response) => {
    response.destroy();
    if (!socket.destroyed) respondUpgrade(socket, 503);
  });
  upstream.once("upgrade", (response, remote, remoteHead) => {
    upstreamSocket = remote;
    remote.setTimeout(0);
    remote.on("error", () => socket.destroy());
    remote.once("close", () => socket.destroy());
    if (socket.destroyed || !isActive() || !response.headers["sec-websocket-accept"]) {
      remote.destroy();
      socket.destroy();
      return;
    }
    const headers = pick(response.headers, upgradeResponseHeaders);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        Object.entries(headers)
          .map(([name, value]) => name + ": " + value + "\r\n")
          .join("") +
        "\r\n",
    );
    if (head.length) remote.write(head);
    if (remoteHead.length) socket.write(remoteHead);
    remote.pipe(socket);
    socket.pipe(remote);
  });
  upstream.end();
}
