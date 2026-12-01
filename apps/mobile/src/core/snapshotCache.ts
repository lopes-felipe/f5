import { MobileShell } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { readCacheFile, wipeCache, writeCacheFile } from "./cacheFiles";
import { decodeMobileTail } from "./decode";
import { useMobileModel, type Detail, type MobileModel } from "./model";

/** Threads and messages kept per host for an offline launch. */
export const CACHED_THREADS = 20;
export const CACHED_MESSAGES = 50;
const FILE = "snapshot.json";
const WRITE_DELAY_MS = 2000;
const decodeShell = Schema.decodeUnknownSync(MobileShell);

export interface CachedSnapshot {
  readonly version: 1;
  readonly serverId: string;
  readonly savedAt: string;
  readonly shell: typeof MobileShell.Type;
  readonly details: readonly (readonly [string, Detail])[];
}

/**
 * What the phone keeps for an offline launch: the shell, and the newest messages of the most
 * recently active loaded threads. Pending requests are dropped: they can't be answered offline
 * and may be resolved by the time the phone reconnects.
 */
export function snapshotForCache(
  model: Pick<MobileModel, "server" | "shell" | "details">,
  now: Date,
): CachedSnapshot | null {
  if (!model.server || !model.shell) return null;
  const activity = new Map(
    model.shell.threads.map((thread) => [thread.id, thread.latestActivityAt]),
  );
  const details = [...model.details]
    .filter(([id]) => activity.has(id))
    .sort(([a], [b]) => (activity.get(b) ?? "").localeCompare(activity.get(a) ?? ""))
    .slice(0, CACHED_THREADS)
    .map(([id, detail]): [string, Detail] => {
      const messages = detail.messages
        .slice(-CACHED_MESSAGES)
        .filter((message) => !message.streaming);
      return [
        id,
        {
          ...detail,
          messages,
          approvals: [],
          pendingInputs: [],
          hasOlderMessages: detail.hasOlderMessages || messages.length < detail.messages.length,
          cursor: null,
        },
      ];
    });
  return {
    version: 1,
    serverId: model.server.serverId,
    savedAt: now.toISOString(),
    shell: model.shell,
    details,
  };
}

/** A cached snapshot read back from disk, or null when it's missing, damaged or for another host. */
export function decodeCachedSnapshot(raw: unknown, serverId: string): CachedSnapshot | null {
  try {
    if (typeof raw !== "object" || raw === null) return null;
    const value = raw as Record<string, unknown>;
    if (value.version !== 1 || value.serverId !== serverId || typeof value.savedAt !== "string")
      return null;
    if (!Array.isArray(value.details)) return null;
    const details = value.details.flatMap((entry): [string, Detail][] => {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") return [];
      try {
        return [[entry[0], { ...decodeMobileTail(entry[1]), cursor: null }]];
      } catch {
        return [];
      }
    });
    return {
      version: 1,
      serverId,
      savedAt: value.savedAt,
      shell: decodeShell(value.shell),
      details,
    };
  } catch {
    return null;
  }
}

/** Shows the cached snapshot until the host answers. Never replaces live data. */
export async function restoreSnapshot(serverId: string) {
  const snapshot = decodeCachedSnapshot(await readCacheFile(serverId, FILE), serverId);
  const state = useMobileModel.getState();
  if (!snapshot || state.server?.serverId !== serverId || state.shell || state.status === "ready")
    return;
  useMobileModel.setState({
    shell: snapshot.shell,
    details: new Map(snapshot.details),
    cachedAt: snapshot.savedAt,
  });
}

let timer: ReturnType<typeof setTimeout> | undefined;
let installed = false;

/**
 * Writes the snapshot after the phone settles on live data, and wipes a host's cache when its
 * pairing ends: revoked, forgotten, replaced or answering with a different identity.
 */
export function installSnapshotCache() {
  if (installed) return;
  installed = true;
  useMobileModel.subscribe((state, previous) => {
    const serverId = state.server?.serverId;
    const priorId = previous.server?.serverId;
    if (priorId && priorId !== serverId) {
      clearTimeout(timer);
      // Switching hosts keeps the other host's copy; forgetting or replacing it doesn't.
      if (!state.servers.some((host) => host.serverId === priorId))
        void wipeCache(priorId).catch(() => {});
      else if (serverId) void restoreSnapshot(serverId).catch(() => {});
    }
    if (
      serverId &&
      (state.status === "revoked" || state.status === "identity-changed") &&
      state.status !== previous.status
    ) {
      clearTimeout(timer);
      void wipeCache(serverId).catch(() => {});
      return;
    }
    if (state.status === "ready" && state.cachedAt) useMobileModel.setState({ cachedAt: null });
    const settled = state.status === "ready" && !state.refreshing;
    const changed =
      state.shell !== previous.shell ||
      state.details !== previous.details ||
      (settled && previous.refreshing);
    if (!serverId || !settled || !changed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const current = useMobileModel.getState();
      if (current.server?.serverId !== serverId || current.status !== "ready") return;
      const snapshot = snapshotForCache(current, new Date());
      if (snapshot) void writeCacheFile(serverId, FILE, snapshot).catch(() => {});
    }, WRITE_DELAY_MS);
  });
}
