import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import WebSocket from "ws";
import { expect, it } from "vitest";
import {
  F5_PROTOCOL_MIN_SERVER,
  F5_PROTOCOL_MIN_SERVER_QUERY,
  F5_PROTOCOL_QUERY,
  F5_PROTOCOL_VERSION,
  WS_METHODS,
} from "@t3tools/contracts";
import { sha256File } from "@t3tools/shared/cliRelease";
import { version as packageVersion } from "../package.json" with { type: "json" };
import { proxyEnvironmentUpgrade } from "../src/remoteEnvironments/gateway";
import { RemoteEnvironments } from "../src/remoteEnvironments/RemoteEnvironments";
import { connectSshRoute } from "../src/remoteEnvironments/sshRoute";

const archive = process.env.F5_TEST_REMOTE_SSH_ARCHIVE;
const host = process.env.F5_TEST_REMOTE_SSH_HOST;
// The protocol-window job installs an older release's runtime and names its version here.
const version = process.env.F5_TEST_REMOTE_SSH_ARCHIVE_VERSION ?? packageVersion;

it.skipIf(!archive || !host)(
  "installs over SSH, proxies authenticated RPC and reuses a detached server",
  async () => {
    const root = await mkdtemp("/tmp/f5-remote-e2e-");
    const runtime = {
      resolve: async (target: "linux-arm64" | "linux-x64") => ({
        version,
        target,
        url: "https://example.invalid/runtime.tar.gz",
        size: (await stat(archive!)).size,
        sha256: await sha256File(archive!),
      }),
      cache: async () => archive!,
    };
    const service = new RemoteEnvironments({
      stateDir: root,
      installationRoot: root,
      profileId: "test-profile",
      publish: () => {},
      connector: (input) => connectSshRoute({ ...input, runtime }),
    });
    const local = createServer();
    const sockets = new Set<WebSocket>();
    const { id } = await service.add({
      name: "test",
      routes: [{ kind: "ssh", host: host! }],
      installSource: "upload",
    });
    local.on("upgrade", (req, stream, head) => {
      stream.on("error", () => {});
      if (req.headers.authorization !== "Bearer local-fixture") {
        stream.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        return;
      }
      proxyEnvironmentUpgrade(service, req, stream, head, new URL(req.url!, "http://localhost"));
    });
    try {
      await service.connect(id);
      const first = service.list()[0]!;
      expect(first, first.reason).toMatchObject({ status: "connected" });
      expect(first.pinnedEnvironmentId).toBeDefined();
      local.listen(0, "127.0.0.1");
      await once(local, "listening");
      const port = (local.address() as { port: number }).port;
      const client = new WebSocket(
        "ws://127.0.0.1:" +
          port +
          "/env/" +
          id +
          "/?" +
          new URLSearchParams({
            [F5_PROTOCOL_QUERY]: String(F5_PROTOCOL_VERSION),
            [F5_PROTOCOL_MIN_SERVER_QUERY]: String(F5_PROTOCOL_MIN_SERVER),
          }),
        { headers: { authorization: "Bearer local-fixture" } },
      );
      sockets.add(client);
      const config = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out reading remote config")),
          15_000,
        );
        client.on("error", reject);
        client.once("close", () => {
          clearTimeout(timer);
          reject(new Error("Remote socket closed"));
        });
        client.once("open", () =>
          client.send(
            JSON.stringify({ id: "fixture", body: { _tag: WS_METHODS.serverGetConfig } }),
          ),
        );
        client.on("message", (text) => {
          const reply = JSON.parse(text.toString());
          if (reply.id !== "fixture") return;
          clearTimeout(timer);
          if (reply.error) reject(new Error(reply.error.message));
          else resolve(reply.result);
        });
      });
      expect(config).toMatchObject({ environmentId: first.pinnedEnvironmentId });
      client.terminate();
      await service.disconnect(id);
      await service.connect(id);
      expect(service.list()[0]).toMatchObject({
        status: "connected",
        pinnedEnvironmentId: first.pinnedEnvironmentId,
      });
      await expect(service.uninstall(id, "another name")).rejects.toThrow("confirm uninstall");
      await service.uninstall(id, "test");
      expect(service.list()[0]).toMatchObject({ status: "disconnected" });
      expect(
        await stat(join(root, "remote", id, "index.json")).catch(() => undefined),
      ).toBeUndefined();
    } finally {
      for (const ws of sockets) ws.terminate();
      await service.close();
      await new Promise<void>((resolve) => local.close(() => resolve()));
      await rm(root, { force: true, recursive: true });
    }
  },
  600_000,
);
