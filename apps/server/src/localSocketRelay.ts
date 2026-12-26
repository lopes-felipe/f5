import { lstat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import {
  assertPrivateDirectory,
  MAX_UNIX_SOCKET_PATH_BYTES,
} from "@t3tools/shared/ssh/socketPaths";

export async function startLocalSocketRelay(
  socketPath: string,
  httpServer: Pick<Server, "address">,
): Promise<() => Promise<void>> {
  const address = httpServer.address();
  if (
    address === null ||
    typeof address === "string" ||
    (address.address !== "127.0.0.1" && address.address !== "::1")
  )
    throw new Error("--local-socket requires a listening HTTP server on 127.0.0.1 or ::1.");
  if (
    !isAbsolute(socketPath) ||
    socketPath.includes("\0") ||
    Buffer.byteLength(socketPath) > MAX_UNIX_SOCKET_PATH_BYTES
  )
    throw new Error("--local-socket requires an absolute Unix socket path of at most 103 bytes.");
  await assertPrivateDirectory(dirname(socketPath));
  const existing = await lstat(socketPath, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  if (existing?.isSocket()) {
    const stale = await new Promise<boolean>((resolve, reject) => {
      const probe = createConnection(socketPath);
      probe.setTimeout(1000, () => {
        probe.destroy();
        resolve(false);
      });
      probe.once("connect", () => {
        probe.destroy();
        resolve(false);
      });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(true);
        else reject(error);
      });
    });
    if (stale) {
      const current = await lstat(socketPath, { bigint: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        },
      );
      if (current?.isSocket() && existing.dev === current.dev && existing.ino === current.ino)
        await unlink(socketPath);
    }
  }
  const sockets = new Set<Socket>();
  const relay = createServer({ allowHalfOpen: true }, (incoming) => {
    if (httpServer.address() === null) {
      incoming.destroy();
      return;
    }
    const upstream = createConnection({
      host: address.address,
      port: address.port,
      allowHalfOpen: true,
    });
    sockets.add(incoming);
    sockets.add(upstream);
    incoming.once("error", () => upstream.destroy());
    upstream.once("error", () => incoming.destroy());
    incoming.once("close", () => {
      sockets.delete(incoming);
      upstream.destroy();
    });
    upstream.once("close", (hadError) => {
      sockets.delete(upstream);
      if (hadError || !upstream.readableEnded) incoming.destroy();
    });
    incoming.pipe(upstream);
    upstream.pipe(incoming);
  });
  await new Promise<void>((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(socketPath, () => {
      relay.off("error", reject);
      relay.on("error", (error) => console.error("Local socket relay:", error.message));
      resolve();
    });
  });
  const close = () =>
    new Promise<void>((resolve, reject) => {
      relay.close((error) => (error ? reject(error) : resolve()));
      for (const socket of sockets) socket.destroy();
    });
  const bound = await lstat(socketPath, { bigint: true }).catch(async (error: unknown) => {
    await close();
    throw error;
  });
  return async () => {
    await close();
    // Node removes its socket with close(), but Bun can leave the filesystem entry behind.
    try {
      const current = await lstat(socketPath, { bigint: true });
      if (current.isSocket() && current.dev === bound.dev && current.ino === bound.ino)
        await unlink(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
}
