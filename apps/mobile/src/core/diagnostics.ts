import { MobileShell } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import type { PairedServer } from "./pairing";
import {
  checkMobileAttachment,
  connectMobile,
  MobileConnectionError,
  readMobileShell,
} from "./wsClient";

type Shell = typeof MobileShell.Type;
const decodeShell = Schema.decodeUnknownSync(MobileShell);

export interface RouteCheck {
  route: "MagicDNS" | "Tailscale IP";
  socketMs?: number;
  gzipBytes?: number;
  decodeMs?: number;
  projects?: number;
  threads?: number;
  firstListMs?: number;
  firstListTotalMs?: number;
  attachment?: "passed";
  failedAt?: "WebSocket" | "shell" | "first list layout" | "attachment";
}

export async function checkPhoneAccess(
  server: PairedServer,
  signal: AbortSignal,
  showShell: (shell: Shell, signal: AbortSignal) => Promise<void>,
): Promise<RouteCheck[]> {
  const results: RouteCheck[] = [];
  for (const origin of new Set(server.origins)) {
    signal.throwIfAborted();
    const result: RouteCheck = {
      route: new URL(origin).hostname.endsWith(".ts.net") ? "MagicDNS" : "Tailscale IP",
    };
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const start = performance.now();
    let stage: RouteCheck["failedAt"] = "WebSocket";
    try {
      // Restrict the ordinary identity-checked transport to one saved origin.
      const socket = await connectMobile({ ...server, origins: [origin] }, controller.signal, {
        push: () => {},
        disconnected: () => controller.abort(),
      });
      await socket.rpc("probe", {});
      result.socketMs = Math.round(performance.now() - start);
      stage = "shell";
      const { shell, decodeMs, gzipBytes } = await readMobileShell(
        socket.origin,
        server,
        socket.welcome.backendIncarnation,
        controller.signal,
        async (response) => {
          const body = await response.text();
          const decodeStart = performance.now();
          const shell = decodeShell(JSON.parse(body));
          const decodeMs = Math.round(performance.now() - decodeStart);
          // The fallback covers hosts built before the explicit measurement header.
          const gzipBytes = Number(
            response.headers.get("X-F5-Shell-Gzip-Bytes") ?? response.headers.get("Content-Length"),
          );
          return { shell, decodeMs, gzipBytes };
        },
      );
      const shellReady = performance.now();
      if (Number.isSafeInteger(gzipBytes) && gzipBytes > 0) result.gzipBytes = gzipBytes;
      result.decodeMs = decodeMs;
      result.projects = shell.projects.length;
      result.threads = shell.threads.length;
      stage = "first list layout";
      await showShell(shell, controller.signal);
      const firstLayout = performance.now();
      result.firstListMs = Math.round(firstLayout - shellReady);
      result.firstListTotalMs = Math.round(firstLayout - start);
      stage = "attachment";
      await checkMobileAttachment(socket.origin, server, controller.signal);
      result.attachment = "passed";
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof MobileConnectionError && error.state === "rate-limited") throw error;
      result.failedAt = stage;
    } finally {
      signal.removeEventListener("abort", abort);
      controller.abort();
    }
    results.push(result);
  }
  return results;
}
