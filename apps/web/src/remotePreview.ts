import {
  LOCAL_ENVIRONMENT_ID,
  WS_METHODS,
  type RemoteEnvironmentForward,
} from "@t3tools/contracts";
import { remoteEnvironmentRequest } from "./remoteEnvironments";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

/**
 * The loopback URL a remote thread refers to, or undefined for other URLs. Accepts the
 * scheme-less form people type into the address bar ("localhost:5173/app").
 */
export function remoteLoopbackTarget(raw: string): URL | undefined {
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(text) ? text : `http://${text}`);
  } catch {
    return undefined;
  }
  if (!["http:", "https:"].includes(url.protocol) || !LOOPBACK_HOSTS.has(url.hostname))
    return undefined;
  return url;
}

/** Port the URL names, including the scheme default. */
export function urlPort(url: URL): number {
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

/** `target` with its origin replaced by the forward's local origin; path, query and hash stay. */
export function throughForward(target: URL, forward: RemoteEnvironmentForward): string {
  const local = new URL(forward.localUrl);
  const next = new URL(target.href);
  next.hostname = local.hostname;
  next.port = local.port;
  return next.href;
}

/**
 * Resolves a URL from a thread for opening on this computer. On a remote environment, a loopback
 * URL means a server on that host: F5 forwards its port over SSH and returns the local URL.
 * Every other URL is returned unchanged.
 */
export async function resolvePreviewUrl(environmentId: string | undefined, raw: string) {
  if (!environmentId || environmentId === LOCAL_ENVIRONMENT_ID) return raw;
  const target = remoteLoopbackTarget(raw);
  if (!target) return raw;
  const remotePort = urlPort(target);
  if (remotePort < 1024)
    throw new Error(
      `Port ${remotePort} on the remote host is privileged. Run the server on port 1024 or higher.`,
    );
  const forward = await remoteEnvironmentRequest<RemoteEnvironmentForward>(
    WS_METHODS.environmentsForwardPort,
    { id: environmentId, remotePort },
  );
  return throughForward(target, forward);
}
