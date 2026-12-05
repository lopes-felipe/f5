import { closeCallbackForward, forwardCallbackPort } from "./remotePreview";
import { onProviderAccountEvent } from "./wsNativeApi";

type Held = { environmentId: string; port: number; ready: Promise<boolean>; stop: () => void };

/** Callback forwards of running remote sign-ins, by login handle. */
const held = new Map<string, Held>();

/**
 * Forwards a remote sign-in's OAuth callback port for as long as that login runs. The forward
 * belongs to the login, not to the surface that started it: it closes when the login's CLI
 * exits or fails, even if that surface has unmounted, and the backend closes it after the
 * login's timeout when no exit ever arrives (a remote socket that reconnected, say).
 *
 * Resolves once the forward is open; rejects, holding nothing, when it cannot be opened.
 */
export async function holdSignInCallback(
  environmentId: string,
  handle: string,
  port: number,
): Promise<void> {
  // Listen first, so an exit that arrives while the forward opens still releases it. A replaced
  // socket ends the login too: the host cancels it and its exit went to the old socket.
  const stop = onProviderAccountEvent(
    (event) => {
      if (event.handle === handle && event.type !== "output") releaseSignInCallback(handle);
    },
    environmentId,
    () => releaseSignInCallback(handle),
  );
  const request = forwardCallbackPort(environmentId, port);
  const entry: Held = {
    environmentId,
    port,
    stop,
    ready: request.then(
      () => true,
      () => false,
    ),
  };
  held.set(handle, entry);
  try {
    await request;
  } catch (error) {
    if (held.get(handle) === entry) held.delete(handle);
    stop();
    throw error;
  }
}

/** Closes the login's callback forward, once it has opened. Safe to call more than once. */
export function releaseSignInCallback(handle: string): void {
  const entry = held.get(handle);
  if (!entry) return;
  held.delete(handle);
  entry.stop();
  void entry.ready
    .then((opened) => (opened ? closeCallbackForward(entry.environmentId, entry.port) : undefined))
    .catch(() => undefined);
}

/** Logins whose callback forward is held, for tests. */
export function heldSignInCallbacks(): readonly string[] {
  return [...held.keys()];
}
