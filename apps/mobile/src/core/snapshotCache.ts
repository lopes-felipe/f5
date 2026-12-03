import { MobileShell } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { readCacheFile, wipeCache, writeCacheFile } from "./cacheFiles";
import { decodeMobileTail } from "./decode";
import { useMobileModel, type Detail, type MobileModel } from "./model";
import type { PairedServer } from "./pairing";

/** Threads and messages kept per host for an offline launch. */
export const CACHED_THREADS = 20;
export const CACHED_MESSAGES = 50;
const FILE = "snapshot.json";
const WRITE_DELAY_MS = 2000;
const decodeShell = Schema.decodeUnknownSync(MobileShell);

type Host = Pick<PairedServer, "serverId" | "deviceId">;
type Entry = readonly [string, Detail];

export interface CachedSnapshot {
  readonly version: 1;
  readonly serverId: string;
  /** The pairing that saved it. Pairing the same host again starts a fresh cache. */
  readonly deviceId: string;
  readonly savedAt: string;
  readonly shell: typeof MobileShell.Type;
  readonly details: readonly Entry[];
}

function cachedDetail(detail: Detail): Detail {
  const messages = detail.messages.slice(-CACHED_MESSAGES).filter((message) => !message.streaming);
  return {
    ...detail,
    messages,
    approvals: [],
    pendingInputs: [],
    hasOlderMessages: detail.hasOlderMessages || messages.length < detail.messages.length,
    cursor: null,
  };
}

/**
 * What the phone keeps for an offline launch: the shell, and the newest messages of the most
 * recently active threads. The phone holds only a few threads in memory, so threads cached
 * earlier (`previous`) stay until newer ones push them out. Pending requests are dropped: they
 * can't be answered offline and may be resolved by the time the phone reconnects.
 */
export function snapshotForCache(
  model: Pick<MobileModel, "server" | "shell" | "details">,
  now: Date,
  previous: readonly Entry[] = [],
): CachedSnapshot | null {
  if (!model.server || !model.shell) return null;
  const activity = new Map(
    model.shell.threads.map((thread) => [thread.id, thread.latestActivityAt]),
  );
  const merged = new Map<string, Detail>(previous);
  for (const [id, detail] of model.details) merged.set(id, cachedDetail(detail));
  const details = [...merged]
    .filter(([id]) => activity.has(id))
    .sort(([a], [b]) => (activity.get(b) ?? "").localeCompare(activity.get(a) ?? ""))
    .slice(0, CACHED_THREADS);
  return {
    version: 1,
    serverId: model.server.serverId,
    deviceId: model.server.deviceId,
    savedAt: now.toISOString(),
    shell: model.shell,
    details,
  };
}

/** A cached snapshot read back from disk, or null when it's missing, damaged or another pairing's. */
export function decodeCachedSnapshot(raw: unknown, host: Host): CachedSnapshot | null {
  try {
    if (typeof raw !== "object" || raw === null) return null;
    const value = raw as Record<string, unknown>;
    if (
      value.version !== 1 ||
      value.serverId !== host.serverId ||
      value.deviceId !== host.deviceId ||
      typeof value.savedAt !== "string"
    )
      return null;
    if (!Array.isArray(value.details)) return null;
    const details = value.details.flatMap((entry): Entry[] => {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") return [];
      try {
        return [[entry[0], { ...decodeMobileTail(entry[1]), cursor: null }]];
      } catch {
        return [];
      }
    });
    return {
      version: 1,
      serverId: host.serverId,
      deviceId: host.deviceId,
      savedAt: value.savedAt,
      shell: decodeShell(value.shell),
      details,
    };
  } catch {
    return null;
  }
}

/** Details last written or restored per host, merged into the next write. */
const saved = new Map<string, readonly Entry[]>();
/** Bumped by each wipe, so a write queued before it never recreates the cache. */
const generations = new Map<string, number>();
let queue: Promise<void> = Promise.resolve();

/** Runs cache file work one task at a time, so a write can't land after a later wipe. */
function serial(task: () => Promise<void>) {
  queue = queue.then(task).catch(() => {});
  return queue;
}

function wipe(serverId: string) {
  generations.set(serverId, (generations.get(serverId) ?? 0) + 1);
  saved.delete(serverId);
  return serial(() => wipeCache(serverId));
}

/** Shows the cached snapshot until the host answers. Never replaces live data. */
export async function restoreSnapshot(serverId: string) {
  const host = useMobileModel.getState().server;
  if (host?.serverId !== serverId) return;
  const snapshot = decodeCachedSnapshot(await readCacheFile(serverId, FILE), host);
  if (!snapshot) return;
  if (!saved.has(serverId)) saved.set(serverId, snapshot.details);
  const state = useMobileModel.getState();
  if (state.server?.deviceId !== host.deviceId || state.shell || state.status === "ready") return;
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
      if (!state.servers.some((host) => host.serverId === priorId)) void wipe(priorId);
      if (serverId) void restoreSnapshot(serverId).catch(() => {});
    }
    if (
      serverId &&
      (state.status === "revoked" || state.status === "identity-changed") &&
      state.status !== previous.status
    ) {
      clearTimeout(timer);
      void wipe(serverId);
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
    const generation = generations.get(serverId) ?? 0;
    timer = setTimeout(() => {
      void serial(async () => {
        const current = useMobileModel.getState();
        if (
          current.server?.serverId !== serverId ||
          current.status !== "ready" ||
          (generations.get(serverId) ?? 0) !== generation
        )
          return;
        const snapshot = snapshotForCache(current, new Date(), saved.get(serverId));
        if (!snapshot) return;
        saved.set(serverId, snapshot.details);
        await writeCacheFile(serverId, FILE, snapshot);
      });
    }, WRITE_DELAY_MS);
  });
}
