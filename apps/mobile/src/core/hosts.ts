import type { PairedServer } from "./pairing";

/** Paired hosts the phone keeps. The first one is the host the app is connected to. */
export const MAX_HOSTS = 5;

/** Makes `server` the active host, replacing an older pairing with the same host. */
export function withActiveHost(hosts: readonly PairedServer[], server: PairedServer) {
  return [server, ...hosts.filter((host) => host.serverId !== server.serverId)].slice(0, MAX_HOSTS);
}

export function withoutHost(hosts: readonly PairedServer[], serverId: string) {
  return hosts.filter((host) => host.serverId !== serverId);
}

/** Whether pairing `serverId` would need a free slot that isn't there. */
export function hostsFull(hosts: readonly PairedServer[], serverId: string) {
  return hosts.length >= MAX_HOSTS && !hosts.some((host) => host.serverId === serverId);
}

/** Pairing stopped because the phone already has `MAX_HOSTS` other hosts. */
export class HostsFullError extends Error {
  constructor() {
    super(`This phone has ${MAX_HOSTS} hosts. Forget one in Settings to add another.`);
  }
}
