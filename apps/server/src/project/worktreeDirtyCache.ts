import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { Deferred, Effect, Exit } from "effect";

import { canonicalWorktreePath } from "../git/worktreePaths.ts";

/** How long an unchanged worktree's dirty state is reused by the inventory. */
export const WORKTREE_DIRTY_CACHE_TTL_MS = 60_000;

/** A linked worktree's `.git` pointer file is one short line. */
const MAX_GIT_POINTER_BYTES = 8192;

/**
 * Cheap evidence that a worktree's index or HEAD changed. Git replaces both by
 * renaming a lock file over them, so the inode and size catch two updates
 * within one mtime quantum.
 */
export interface WorktreeDirtyStamp {
  readonly index: FileStamp | null;
  readonly head: FileStamp;
}

interface FileStamp {
  readonly mtimeMs: number;
  readonly ino: number;
  readonly size: number;
}

const fileStamp = (file: string): Promise<FileStamp | null> =>
  stat(file).then(
    ({ mtimeMs, ino, size }) => ({ mtimeMs, ino, size }),
    () => null,
  );

/**
 * Reads the stamp without spawning Git. A linked worktree's `.git` file points
 * at its private git dir, which holds its own index and HEAD. Returns null
 * when the folder is not a readable checkout; the caller then never caches.
 */
export async function readWorktreeDirtyStamp(
  worktreePath: string,
): Promise<WorktreeDirtyStamp | null> {
  const dotGit = path.join(worktreePath, ".git");
  let gitDir: string;
  try {
    const info = await stat(dotGit);
    if (info.isDirectory()) gitDir = dotGit;
    else {
      // Never open a FIFO, device or oversized file found at `.git`.
      if (!info.isFile() || info.size > MAX_GIT_POINTER_BYTES) return null;
      const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, "utf8"));
      if (!pointer) return null;
      gitDir = path.resolve(worktreePath, pointer[1]!.trim());
    }
  } catch {
    return null;
  }
  const [index, head] = await Promise.all([
    fileStamp(path.join(gitDir, "index")),
    fileStamp(path.join(gitDir, "HEAD")),
  ]);
  return head === null ? null : { index, head };
}

const sameFile = (a: FileStamp | null, b: FileStamp | null) =>
  a === b || (!!a && !!b && a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.size === b.size);

const sameStamp = (a: WorktreeDirtyStamp, b: WorktreeDirtyStamp) =>
  sameFile(a.index, b.index) && sameFile(a.head, b.head);

const contains = (parent: string, child: string) => {
  const suffix = path.relative(parent, child);
  return suffix !== ".." && !suffix.startsWith(".." + path.sep) && !path.isAbsolute(suffix);
};

interface Entry {
  readonly dirty: boolean;
  readonly at: number;
  readonly stamp: WorktreeDirtyStamp;
}

interface Flight {
  readonly result: Deferred.Deferred<boolean | null>;
  /** Cleared by an invalidation that covers this path; the result is then not stored. */
  storable: boolean;
}

/**
 * Remembers `git status` dirtiness for the worktree inventory. An entry is
 * reused while it is younger than the TTL and the worktree's index and HEAD
 * are unchanged. The stamp does not see working-tree edits that leave the
 * index alone (tracked edits, deletions, new untracked files), so those show
 * up within the TTL or on an explicit refresh (`bypass`).
 *
 * Concurrent requests for one path share one detached check, so a caller that
 * goes away never cancels it for the others. Unknown results (`null`) are
 * never cached. Only listing uses this: removal, inspection and recovery keep
 * asking Git directly.
 */
export function makeWorktreeDirtyCache(deps: {
  readonly isDirty: (cwd: string) => Effect.Effect<boolean | null>;
  readonly readStamp?: (cwd: string) => Promise<WorktreeDirtyStamp | null>;
  readonly resolvePath?: (cwd: string) => Promise<string>;
  readonly now?: () => number;
  readonly ttlMs?: number;
}) {
  const readStamp = deps.readStamp ?? readWorktreeDirtyStamp;
  const resolvePath =
    deps.resolvePath ??
    ((cwd: string) => canonicalWorktreePath(cwd).catch(() => path.resolve(cwd)));
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? WORKTREE_DIRTY_CACHE_TTL_MS;
  const entries = new Map<string, Entry>();
  const flights = new Map<string, Flight>();

  const store = (key: string, entry: Entry) => {
    const cutoff = now() - ttlMs;
    for (const [other, { at }] of entries) if (at <= cutoff) entries.delete(other);
    entries.set(key, entry);
  };

  /** Starts (or joins) the shared check for `key`. Runs uninterruptibly. */
  const join = (key: string, stamp: WorktreeDirtyStamp | null) =>
    Effect.gen(function* () {
      const running = flights.get(key);
      if (running) return running.result;
      const flight: Flight = { result: Deferred.makeUnsafe(), storable: true };
      flights.set(key, flight);
      const at = now();
      yield* deps.isDirty(key).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.suspend(() => {
            if (flights.get(key) === flight) flights.delete(key);
            const dirty = Exit.isSuccess(exit) ? exit.value : null;
            if (dirty !== null && stamp !== null && flight.storable)
              store(key, { dirty, at, stamp });
            return Deferred.succeed(flight.result, dirty);
          }),
        ),
        // A caller leaving (disconnect, timeout, sibling failure) must not
        // cancel the check other callers are waiting on.
        Effect.forkDetach,
      );
      return flight.result;
    }).pipe(Effect.uninterruptible);

  const get = (cwd: string, options?: { readonly bypass?: boolean }) =>
    Effect.gen(function* () {
      const key = yield* Effect.promise(() => resolvePath(cwd));
      const stamp = yield* Effect.promise(() => readStamp(key).catch(() => null));
      const entry = entries.get(key);
      if (
        !options?.bypass &&
        entry &&
        stamp &&
        now() - entry.at < ttlMs &&
        sameStamp(entry.stamp, stamp)
      )
        return entry.dirty;
      entries.delete(key);
      // A bypass must not join a check that started before it was asked for.
      if (options?.bypass) invalidate(key);
      return yield* Deferred.await(yield* join(key, stamp));
    });

  /**
   * Drops entries at, inside or containing `cwd` (an absolute, resolved path)
   * and detaches matching in-flight checks, so later requests start fresh ones
   * and the detached results are not stored. `null` drops everything.
   */
  const invalidate = (cwd: string | null) => {
    const target = cwd === null ? null : path.resolve(cwd);
    const matches = (key: string) =>
      target === null || contains(target, key) || contains(key, target);
    for (const key of entries.keys()) if (matches(key)) entries.delete(key);
    for (const [key, flight] of flights)
      if (matches(key)) {
        flight.storable = false;
        flights.delete(key);
      }
  };

  return {
    get,
    /** For the inventory: `isDirty` with the cache in front of it. */
    isDirty: (cwd: string) => get(cwd),
    /** For an explicit refresh: asks Git and stores the fresh result. */
    isDirtyFresh: (cwd: string) => get(cwd, { bypass: true }),
    invalidate,
    size: () => entries.size,
  };
}

export type WorktreeDirtyCache = ReturnType<typeof makeWorktreeDirtyCache>;
