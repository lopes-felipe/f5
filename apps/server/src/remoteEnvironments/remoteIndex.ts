import { createConnection } from "node:net";
import { Schema } from "effect";
import WebSocket from "ws";
import {
  F5_PROTOCOL_MIN_SERVER,
  F5_PROTOCOL_MIN_SERVER_QUERY,
  F5_PROTOCOL_QUERY,
  F5_PROTOCOL_VERSION,
  ORCHESTRATION_WS_METHODS,
  OrchestrationGetStartupSnapshotResult,
  WS_METHODS,
  type RemoteEnvironmentView,
} from "@t3tools/contracts";
import type { RemoteConnection } from "./sshRoute";

type Index = NonNullable<RemoteEnvironmentView["index"]>;
export async function readRemoteIndex(connection: RemoteConnection) {
  return new Promise<{ index: Index; providers: string[] }>((resolve, reject) => {
    let snapshot: unknown;
    let providers: string[] | undefined;
    let requested = false;
    const query = new URLSearchParams({
      [F5_PROTOCOL_QUERY]: String(F5_PROTOCOL_VERSION),
      [F5_PROTOCOL_MIN_SERVER_QUERY]: String(F5_PROTOCOL_MIN_SERVER),
    });
    const ws = new WebSocket("ws://localhost/?" + query, {
      createConnection: () => createConnection(connection.socket),
      headers: { authorization: "Bearer " + connection.descriptor.token },
      maxPayload: 16 * 1024 * 1024,
      perMessageDeflate: false,
      handshakeTimeout: 5000,
    });
    const deadline = setTimeout(() => fail(), 15_000);
    const finish = () => {
      clearTimeout(deadline);
      ws.terminate();
    };
    const fail = () => {
      finish();
      reject(new Error("Could not read the remote workspace index."));
    };
    ws.on("error", fail);
    ws.once("close", fail);
    const read = () => {
      if (requested) return;
      requested = true;
      ws.send(
        JSON.stringify({
          id: "index",
          body: { _tag: ORCHESTRATION_WS_METHODS.getStartupSnapshot },
        }),
      );
      ws.send(JSON.stringify({ id: "config", body: { _tag: WS_METHODS.serverGetConfig } }));
    };
    ws.on("message", (text) => {
      try {
        const message = JSON.parse(text.toString());
        if (message.channel === "server.welcome" && message.data?.runtime?.state !== "starting")
          read();
        if (message.channel === "server.runtimeReadiness" && message.data?.state === "ready")
          read();
        if (message.id === "index") {
          if (message.error) return fail();
          snapshot = message.result;
        }
        if (message.id === "config") {
          providers = Array.isArray(message.result?.providers)
            ? [
                ...new Set<string>(
                  message.result.providers.flatMap((provider: { driver?: unknown }) =>
                    typeof provider?.driver === "string" ? [provider.driver.slice(0, 100)] : [],
                  ),
                ),
              ]
            : [];
        }
        if (!snapshot || !providers) return;
        const { snapshot: data } = Schema.decodeUnknownSync(OrchestrationGetStartupSnapshotResult)(
          snapshot,
        );
        const projects = data.projects
          .filter((row) => row.deletedAt === null)
          .map((row) => ({
            id: row.id,
            name: row.title,
            cwd: row.workspaceRoot,
            createdAt: row.createdAt,
          }));
        const threads = data.threads
          .filter((row) => row.deletedAt === null)
          .map((row) => ({
            id: row.id,
            projectId: row.projectId,
            title: row.title,
            updatedAt: row.updatedAt,
            active: Boolean(row.session?.activeTurnId),
          }));
        resolve({ providers, index: { projects, threads, updatedAt: new Date().toISOString() } });
        finish();
      } catch {
        fail();
      }
    });
  });
}
