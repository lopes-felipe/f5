import {
  LOCAL_ENVIRONMENT_ID,
  WS_METHODS,
  type RemoteEnvironmentForward,
} from "@t3tools/contracts";
import { isLoopbackPreviewHost } from "@t3tools/shared/preview";
import { remoteEnvironmentRequest } from "./remoteEnvironments";

/** `f5-<first 8 of the environment id>-<remote port>.localhost` */
const FORWARD_HOST = /^f5-([a-f0-9]{8})-(\d{1,5})\.localhost$/u;
/** A scheme without `//`, such as `mailto:` or `tel:`; `localhost:5173` is a host and port. */
const OPAQUE_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d)/iu;

/**
 * The in-app preview's host name for a forward. Each remote port gets its own site, so its
 * cookies never mix with F5's, with other local services' or with another remote's, and the
 * name says which remote port it is, so re-entering or reloading the URL maps back to it.
 * Chromium resolves every `*.localhost` name to loopback.
 */
export function forwardHost(environmentId: string, remotePort: number): string {
  return `f5-${environmentId.slice(0, 8)}-${remotePort}.localhost`;
}

/** The remote port a forward host names, or undefined for any other host. */
export function forwardHostPort(hostname: string, environmentId: string): number | undefined {
  const match = FORWARD_HOST.exec(hostname.toLowerCase());
  if (!match || match[1] !== environmentId.slice(0, 8)) return undefined;
  return Number(match[2]);
}

/**
 * The loopback URL a remote thread refers to, or undefined for other URLs. Accepts the
 * scheme-less form people type into the address bar ("localhost:5173/app") and every name
 * the preview treats as loopback, `*.localhost` included.
 */
export function remoteLoopbackTarget(raw: string): URL | undefined {
  const text = raw.trim();
  const hasAuthority = /^[a-z][a-z0-9+.-]*:\/\//iu.test(text);
  if (!hasAuthority && OPAQUE_SCHEME.test(text)) return undefined;
  let url: URL;
  try {
    url = new URL(hasAuthority ? text : `http://${text}`);
  } catch {
    return undefined;
  }
  if (!["http:", "https:"].includes(url.protocol) || !isLoopbackPreviewHost(url.hostname))
    return undefined;
  return url;
}

/** Port the URL names, including the scheme default. */
export function urlPort(url: URL): number {
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

/**
 * `target` with its origin replaced by the forward's: `hostname` when given (the in-app
 * preview's forward host), otherwise the forward's own 127.0.0.1 origin. Path, query and hash
 * stay.
 */
export function throughForward(
  target: URL,
  forward: RemoteEnvironmentForward,
  hostname?: string,
): string {
  const local = new URL(forward.localUrl);
  const next = new URL(target.href);
  next.hostname = hostname ?? local.hostname;
  next.port = local.port;
  return next.href;
}

/** The remote port of a URL on one of `environmentId`'s forward hosts, else undefined. */
export function forwardedPortOf(environmentId: string, raw: string): number | undefined {
  try {
    return forwardHostPort(new URL(raw).hostname, environmentId);
  } catch {
    return undefined;
  }
}

/**
 * Forwards an OAuth callback port from this computer to the same port on a remote, so a
 * browser sign-in that redirects to `localhost:<port>` reaches the CLI login on that host. The
 * backend keeps it apart from preview forwards and closes it after the login's timeout even if
 * this client never does.
 */
export function forwardCallbackPort(environmentId: string, port: number) {
  return remoteEnvironmentRequest<RemoteEnvironmentForward>(WS_METHODS.environmentsForwardPort, {
    id: environmentId,
    remotePort: port,
    callback: true,
  });
}

export function closeCallbackForward(environmentId: string, port: number): Promise<unknown> {
  return remoteEnvironmentRequest(WS_METHODS.environmentsCloseForward, {
    id: environmentId,
    remotePort: port,
    callback: true,
  });
}

/**
 * Resolves a URL from a thread for opening on this computer. On a remote environment, a loopback
 * URL means a server on that host: F5 forwards its port over SSH and returns the local URL.
 * Every other URL is returned unchanged.
 *
 * `opener` picks the local host name: the in-app preview gets a forward host of its own; the
 * system browser gets 127.0.0.1, which every browser resolves.
 */
export async function resolvePreviewUrl(
  environmentId: string | undefined,
  raw: string,
  opener: "preview" | "external" = "preview",
): Promise<string> {
  if (!environmentId || environmentId === LOCAL_ENVIRONMENT_ID) return raw;
  const target = remoteLoopbackTarget(raw);
  if (!target) return raw;
  const forwarded = forwardHostPort(target.hostname, environmentId);
  // Another remote's forward host is a URL on this computer now; leave it alone.
  if (forwarded === undefined && FORWARD_HOST.test(target.hostname.toLowerCase())) return raw;
  if (target.username || target.password)
    throw new Error("Preview URLs cannot contain a user name or password.");
  const remotePort = forwarded ?? urlPort(target);
  if (remotePort < 1024)
    throw new Error(
      `Port ${remotePort} on the remote host is privileged. Run the server on port 1024 or higher.`,
    );
  const forward = await remoteEnvironmentRequest<RemoteEnvironmentForward>(
    WS_METHODS.environmentsForwardPort,
    { id: environmentId, remotePort },
  );
  return throughForward(
    target,
    forward,
    opener === "preview" ? forwardHost(environmentId, remotePort) : undefined,
  );
}

/** Releases a forward; failures leave it listed so the user can retry. */
export function closeRemoteForward(environmentId: string, remotePort: number): Promise<unknown> {
  return remoteEnvironmentRequest(WS_METHODS.environmentsCloseForward, {
    id: environmentId,
    remotePort,
  });
}
