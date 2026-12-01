import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { Deferred, Effect, Exit } from "effect";

/** How long an unchanged worktree's dirty state is reused by the inventory. */
export const WORKTREE_DIRTY_CACHE_TTL_MS = 60_000;

/** Cheap evidence that a worktree's Git state changed: index and HEAD mtimes. */
export interface WorktreeDirtyStamp {
  readonly indexMtimeMs: number | null;
  readonly headMtimeMs: number;
}

const mtime = (file: string) =>
  stat(file).then(
    (info) => info.mtimeMs,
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
      const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, "utf8"));
      if (!pointer) return null;
      gitDir = path.resolve(worktreePath, pointer[1]!.trim());
    }
  } catch {
    return null;
  }
  const [indexMtimeMs, headMtimeMs] = await Promise.all([
    mtime(path.join(gitDir, "index")),
    mtime(path.join(gitDir, "HEAD")),
  ]);
  return headMtimeMs === null ? null : { indexMtimeMs, headMtimeMs };
}

const sameStamp = (a: WorktreeDirtyStamp, b: WorktreeDirtyStamp) =>
  a.indexMtimeMs === b.indexMtimeMs && a.headMtimeMs === b.headMtimeMs;

const contains = (parent: string, child: string) => {
  const suffix = path.relative(parent, child);
  return suffix !== ".." && !suffix.startsWith(".." + path.sep) && !path.isAbsolute(suffix);
};

interface Entry {
  readonly dirty: boolean;
  readonly at: number;
  readonly stamp: WorktreeDirtyStamp;
}

/**
 * Remembers `git status` dirtiness for the worktree inventory. An entry is
 * reused while it is younger than the TTL and the worktree's index and HEAD
 * mtimes are unchanged; concurrent requests for one path share one check.
 * Unknown results (`null`) are never cached. Only listing uses this: removal,
 * inspection and recovery keep asking Git directly.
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
    deps.resolvePath ?? ((cwd: string) => realpath(cwd).catch(() => path.resolve(cwd)));
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? WORKTREE_DIRTY_CACHE_TTL_MS;
  const entries = new Map<string, Entry>();
  const inFlight = new Map<string, Deferred.Deferred<boolean | null>>();
  // Any invalidation makes results that started before it unsafe to store.
  let generation = 0;

  const check = (key: string, stamp: WorktreeDirtyStamp | null) =>
    Effect.gen(function* () {
      const started = generation;
      const at = now();
      const dirty = yield* deps.isDirty(key);
      if (dirty !== null && stamp !== null && started === generation)
        entries.set(key, { dirty, at, stamp });
      return dirty;
    });

  const get = (cwd: string): Effect.Effect<boolean | null> =>
    Effect.gen(function* () {
      const key = yield* Effect.promise(() => resolvePath(cwd));
      const stamp = yield* Effect.promise(() => readStamp(key).catch(() => null));
      const entry = entries.get(key);
      if (entry && stamp && now() - entry.at < ttlMs && sameStamp(entry.stamp, stamp))
        return entry.dirty;
      entries.delete(key);
      const running = inFlight.get(key);
      if (running) return yield* Deferred.await(running);
      const done = Deferred.makeUnsafe<boolean | null>();
      inFlight.set(key, done);
      return yield* check(key, stamp).pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (inFlight.get(key) === done) inFlight.delete(key);
            // Waiters see an unknown result if this check died or was interrupted.
            return Deferred.succeed(done, Exit.isSuccess(exit) ? exit.value : null);
          }),
        ),
      );
    });

  /** Drops entries at, inside or containing `cwd`; `null` drops everything. */
  const invalidate = (cwd: string | null) => {
    generation += 1;
    if (cwd === null) {
      entries.clear();
      return;
    }
    const drop = (target: string) => {
      for (const key of entries.keys())
        if (contains(target, key) || contains(key, target)) entries.delete(key);
    };
    drop(path.resolve(cwd));
    void resolvePath(cwd).then(drop, () => undefined);
  };

  return { get, invalidate, size: () => entries.size };
}

export type WorktreeDirtyCache = ReturnType<typeof makeWorktreeDirtyCache>;
