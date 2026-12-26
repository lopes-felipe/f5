import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, get } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startLocalSocketRelay } from "./localSocketRelay.ts";

it.skipIf(process.platform === "win32")(
  "binds only after the HTTP server listens and removes the socket at shutdown",
  async () => {
    const directory = await mkdtemp("/tmp/f5-relay-");
    const socketPath = join(directory, "server.sock");
    const http = createServer((request, response) => {
      response.end(request.headers.authorization + " " + request.url);
    });
    let close: (() => Promise<void>) | undefined;
    try {
      await expect(startLocalSocketRelay(socketPath, http)).rejects.toThrow(
        "listening HTTP server",
      );
      await expect(stat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      close = await startLocalSocketRelay(socketPath, http);
      const payload = await new Promise<string>((resolve, reject) => {
        get(
          { socketPath, path: "/auth/status", headers: { authorization: "Bearer fixture" } },
          (response) => {
            response.setEncoding("utf8");
            let body = "";
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.once("end", () => resolve(body));
            response.once("error", reject);
          },
        ).once("error", reject);
      });
      expect(payload).toBe("Bearer fixture /auth/status");
      await close();
      close = undefined;
      await expect(stat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await close?.();
      if (http.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
