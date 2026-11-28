import { MobileErrorCode, MobileShell } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import type { PairedServer } from "./pairing";
import {
  checkMobileAttachment,
  connectMobile,
  MobileConnectionError,
  MobileRpcError,
  readMobileShell,
} from "./wsClient";

type Shell = typeof MobileShell.Type;
const decodeShell = Schema.decodeUnknownSync(MobileShell);
const isProtocolError = Schema.is(MobileErrorCode);
type Stage = "WebSocket" | "shell" | "first list layout" | "attachment";

export interface RouteCheck {
  route: "MagicDNS" | "Tailscale IPv4" | "Tailscale IPv6";
  hostVersion?: string;
  socketMs?: number;
  gzipBytes?: number;
  decodeMs?: number;
  projects?: number;
  threads?: number;
  firstListMs?: number;
  firstListTotalMs?: number;
  attachment?: "passed";
  failures: { stage: Stage; reason: string }[];
}

export interface PhoneAccessReport {
  routes: RouteCheck[];
  retryAt?: number;
}

function failureReason(error: unknown): string {
  if (error instanceof MobileConnectionError) return error.state;
  if (error instanceof MobileRpcError && typeof error.code === "string") {
    if (
      isProtocolError(error.code) ||
      /^(http-[1-5]\d\d|timeout|layout-timeout|invalid-shell|invalid-upload-receipt|attachment-mismatch)$/.test(
        error.code,
      )
    )
      return error.code;
  }
  return "request-failed";
}

async function probeOrigin(server: PairedServer, origin: string, signal: AbortSignal) {
  const socketController = new AbortController();
  const abort = () => socketController.abort();
  signal.addEventListener("abort", abort, { once: true });
  try {
    // Restrict the ordinary identity-checked transport to one saved origin.
    const socket = await connectMobile({ ...server, origins: [origin] }, socketController.signal, {
      push: () => {},
      disconnected: () => {},
    });
    await socket.rpc("probe", {});
    return socket.welcome;
  } finally {
    signal.removeEventListener("abort", abort);
    // An unsubscribed socket does not receive batch heartbeats. Its liveness
    // deadline must not affect the subsequent HTTP transfers or list layout.
    socketController.abort();
  }
}

export async function checkPhoneAccess(
  server: PairedServer,
  signal: AbortSignal,
  showShell: (shell: Shell, signal: AbortSignal) => Promise<void>,
): Promise<PhoneAccessReport> {
  const report: PhoneAccessReport = { routes: [] };
  let stop = false;
  for (const origin of new Set(server.origins)) {
    signal.throwIfAborted();
    const host = new URL(origin).hostname;
    const result: RouteCheck = {
      route: host.endsWith(".ts.net")
        ? "MagicDNS"
        : host.includes(":")
          ? "Tailscale IPv6"
          : "Tailscale IPv4",
      failures: [],
    };
    report.routes.push(result);
    const start = performance.now();

    async function step<T>(stage: Stage, check: () => Promise<T>): Promise<T | undefined> {
      try {
        const value = await check();
        signal.throwIfAborted();
        return value;
      } catch (error) {
        signal.throwIfAborted();
        const reason = failureReason(error);
        result.failures.push({ stage, reason });
        if (reason === "revoked" || reason === "access-off" || reason === "update-required")
          stop = true;
        if (
          stage === "WebSocket" &&
          error instanceof MobileConnectionError &&
          error.state === "rate-limited"
        ) {
          report.retryAt = error.retryAt;
          stop = true;
        }
        return undefined;
      }
    }

    const welcome = await step("WebSocket", () => probeOrigin(server, origin, signal));
    if (stop) break;
    if (!welcome) continue;
    result.hostVersion = welcome.serverVersion;
    result.socketMs = Math.round(performance.now() - start);
    const snapshot = await step("shell", () =>
      readMobileShell(origin, server, welcome.backendIncarnation, signal, async (response) => {
        const body = await response.text();
        const decodeStart = performance.now();
        let shell: Shell;
        try {
          shell = decodeShell(JSON.parse(body));
        } catch {
          throw new MobileRpcError("invalid-shell");
        }
        const decodeMs = Math.round(performance.now() - decodeStart);
        // The fallback covers hosts built before the explicit measurement header.
        const gzipBytes = Number(
          response.headers.get("X-F5-Shell-Gzip-Bytes") ?? response.headers.get("Content-Length"),
        );
        return { shell, decodeMs, gzipBytes };
      }),
    );
    if (snapshot) {
      const { shell, decodeMs, gzipBytes } = snapshot;
      const shellReady = performance.now();
      if (Number.isSafeInteger(gzipBytes) && gzipBytes > 0) result.gzipBytes = gzipBytes;
      result.decodeMs = decodeMs;
      result.projects = shell.projects.length;
      result.threads = shell.threads.length;
      await step("first list layout", async () => {
        await showShell(shell, signal);
        const firstLayout = performance.now();
        result.firstListMs = Math.round(firstLayout - shellReady);
        result.firstListTotalMs = Math.round(firstLayout - start);
      });
    }
    if (stop) break;
    await step("attachment", async () => {
      await checkMobileAttachment(origin, server, signal);
      result.attachment = "passed";
    });
    if (stop) break;
  }
  return report;
}

export function waitForFirstListLayout(signal: AbortSignal, render: (laidOut: () => void) => void) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new MobileRpcError("layout-timeout"));
    }, 5000);
    signal.addEventListener("abort", abort, { once: true });
    render(() => {
      cleanup();
      resolve();
    });
  });
}
