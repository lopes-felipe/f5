import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  makeWorktreeDirtyCache,
  readWorktreeDirtyStamp,
  type WorktreeDirtyStamp,
} from "./worktreeDirtyCache.ts";

function fixture(initial: Record<string, WorktreeDirtyStamp | null> = {}) {
  let clock = 1_000;
  const stamps = new Map(Object.entries(initial));
  const results = new Map<string, boolean | null>();
  const calls: string[] = [];
  // The cache keys entries by resolved path (`D:\w\a` on Windows for `/w/a`), as
  // invalidate() does. Map those keys back to the paths the tests wrote.
  const written = new Map<string, string>();
  const asWritten = (key: string) => written.get(key) ?? key;
  const cache = makeWorktreeDirtyCache({
    isDirty: (key) =>
      Effect.sync(() => {
        const cwd = asWritten(key);
        calls.push(cwd);
        return results.has(cwd) ? results.get(cwd)! : false;
      }),
    readStamp: async (key) => stamps.get(asWritten(key)) ?? null,
    resolvePath: async (cwd) => {
      const key = path.resolve(cwd);
      written.set(key, cwd);
      return key;
    },
    now: () => clock,
  });
  return {
    cache,
    calls,
    stamps,
    results,
    advance: (ms: number) => {
      clock += ms;
    },
    get: (cwd: string) => Effect.runPromise(cache.isDirty(cwd)),
  };
}

const stamp = (indexMtimeMs: number | null, headMtimeMs = 1, indexIno = 1): WorktreeDirtyStamp => ({
  index: indexMtimeMs === null ? null : { mtimeMs: indexMtimeMs, ino: indexIno, size: 100 },
  head: { mtimeMs: headMtimeMs, ino: 7, size: 21 },
});

/** A cache whose checks wait for `release`; the n-th check returns `answer(n)`. */
function gated(answer: (call: number, cwd: string) => boolean = () => true) {
  const release = Deferred.makeUnsafe<void>();
  const calls: string[] = [];
  const cache = makeWorktreeDirtyCache({
    isDirty: (cwd) =>
      Effect.gen(function* () {
        calls.push(cwd);
        const call = calls.length;
        yield* Deferred.await(release);
        return answer(call, cwd);
      }),
    readStamp: async () => stamp(1),
    resolvePath: async (cwd) => cwd,
  });
  return { cache, calls, release };
}

const settle = Effect.gen(function* () {
  for (let i = 0; i < 5; i++) yield* Effect.yieldNow;
});

describe("makeWorktreeDirtyCache", () => {
  it("reuses a result within the TTL while index and HEAD are unchanged", async () => {
    const f = fixture({ "/w/a": stamp(10) });
    f.results.set("/w/a", true);
    expect(await f.get("/w/a")).toBe(true);
    f.advance(59_000);
    expect(await f.get("/w/a")).toBe(true);
    expect(f.calls).toEqual(["/w/a"]);
  });

  it("checks again after expiry, an index change, a HEAD change or a replaced index", async () => {
    const f = fixture({ "/w/a": stamp(10) });
    await f.get("/w/a");
    f.advance(60_000);
    await f.get("/w/a");
    f.stamps.set("/w/a", stamp(11));
    await f.get("/w/a");
    f.stamps.set("/w/a", stamp(11, 2));
    await f.get("/w/a");
    // Same mtime, new inode: Git renamed a new index over the old one.
    f.stamps.set("/w/a", stamp(11, 2, 2));
    await f.get("/w/a");
    expect(f.calls).toHaveLength(5);
  });

  it("asks Git again on an explicit refresh and stores the fresh result", async () => {
    const f = fixture({ "/w/a": stamp(10) });
    await f.get("/w/a");
    f.results.set("/w/a", true);
    expect(await Effect.runPromise(f.cache.isDirtyFresh("/w/a"))).toBe(true);
    expect(await f.get("/w/a")).toBe(true);
    expect(f.calls).toHaveLength(2);
  });

  it("drops entries at, inside or containing an invalidated path, or all of them", async () => {
    const f = fixture({ "/w/a": stamp(1), "/w/a/nested": stamp(1), "/w/b": stamp(1) });
    for (const cwd of ["/w/a", "/w/a/nested", "/w/b"]) await f.get(cwd);
    f.cache.invalidate("/w/a/nested");
    expect(f.cache.size()).toBe(1);
    await f.get("/w/b");
    expect(f.calls.filter((cwd) => cwd === "/w/b")).toHaveLength(1);
    f.cache.invalidate("/w/ab");
    expect(f.cache.size()).toBe(1);
    f.cache.invalidate(null);
    expect(f.cache.size()).toBe(0);
  });

  it("prunes expired entries for paths that are not listed again", async () => {
    const f = fixture({ "/w/gone": stamp(1), "/w/a": stamp(1) });
    await f.get("/w/gone");
    f.advance(61_000);
    await f.get("/w/a");
    expect(f.cache.size()).toBe(1);
  });

  it("never caches unknown results or worktrees without a readable git dir", async () => {
    const f = fixture({ "/w/unknown": stamp(1) });
    f.results.set("/w/unknown", null);
    await f.get("/w/unknown");
    await f.get("/w/unknown");
    await f.get("/w/no-stamp");
    await f.get("/w/no-stamp");
    expect(f.calls).toEqual(["/w/unknown", "/w/unknown", "/w/no-stamp", "/w/no-stamp"]);
  });

  it("shares one check, and a caller after an invalidation starts a fresh one", async () => {
    // The first check sees a clean tree; the one after the invalidation sees the change.
    const { cache, calls, release } = gated((call) => call !== 1);
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(cache.isDirty("/w/a"));
        const second = yield* Effect.forkChild(cache.isDirty("/w/a"));
        yield* settle;
        cache.invalidate("/w/a");
        const third = yield* Effect.forkChild(cache.isDirty("/w/a"));
        yield* settle;
        yield* Deferred.succeed(release, undefined);
        return [yield* Fiber.join(first), yield* Fiber.join(second), yield* Fiber.join(third)];
      }),
    );
    expect(results).toEqual([false, false, true]);
    expect(calls).toEqual(["/w/a", "/w/a"]);
    // Only the check that started after the invalidation was stored.
    expect(await Effect.runPromise(cache.isDirty("/w/a"))).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("keeps storing other paths' results when one path is invalidated mid-check", async () => {
    const { cache, calls, release } = gated();
    await Effect.runPromise(
      Effect.gen(function* () {
        const a = yield* Effect.forkChild(cache.isDirty("/w/a"));
        const b = yield* Effect.forkChild(cache.isDirty("/w/b"));
        yield* settle;
        cache.invalidate("/w/b");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(a);
        yield* Fiber.join(b);
      }),
    );
    expect(cache.size()).toBe(1);
    await Effect.runPromise(cache.isDirty("/w/a"));
    expect(calls).toEqual(["/w/a", "/w/b"]);
  });

  it("gives waiters a real result when the caller that started the check is interrupted", async () => {
    const { cache, calls, release } = gated();
    const second = await Effect.runPromise(
      Effect.gen(function* () {
        const leader = yield* Effect.forkChild(cache.isDirty("/w/a"));
        yield* settle;
        const waiter = yield* Effect.forkChild(cache.isDirty("/w/a"));
        yield* settle;
        yield* Fiber.interrupt(leader);
        yield* Deferred.succeed(release, undefined);
        return yield* Fiber.join(waiter);
      }),
    );
    expect(second).toBe(true);
    expect(calls).toEqual(["/w/a"]);
    expect(cache.size()).toBe(1);
  });
});

describe("readWorktreeDirtyStamp", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const tempRoot = () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "f5-dirty-stamp-")));
    roots.push(root);
    return root;
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
      cwd,
      encoding: "utf8",
    });

  it("reads the main checkout's and a linked worktree's own index and HEAD", async () => {
    const root = tempRoot();
    const main = path.join(root, "main");
    execFileSync("git", ["init", "-q", "-b", "main", main]);
    writeFileSync(path.join(main, "a.txt"), "a\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "base");
    const linked = path.join(root, "linked");
    git(main, "worktree", "add", "-q", "-b", "feature", linked);

    const mainStamp = await readWorktreeDirtyStamp(main);
    const linkedStamp = await readWorktreeDirtyStamp(linked);
    expect(mainStamp?.index?.mtimeMs).toBeTypeOf("number");
    expect(linkedStamp?.head.mtimeMs).toBeTypeOf("number");

    // Staging in the linked worktree replaces only its own index (new inode
    // and size), even within one mtime quantum.
    writeFileSync(path.join(linked, "b.txt"), "b\n");
    git(linked, "add", "b.txt");
    expect((await readWorktreeDirtyStamp(linked))?.index).not.toEqual(linkedStamp?.index);
    expect(await readWorktreeDirtyStamp(main)).toEqual(mainStamp);
    expect(await readWorktreeDirtyStamp(path.join(root, "missing"))).toBeNull();
  });

  it("never opens a non-regular or oversized .git pointer", async () => {
    const root = tempRoot();
    const huge = path.join(root, "huge");
    mkdirSync(huge);
    writeFileSync(path.join(huge, ".git"), "gitdir: " + "x".repeat(10_000));
    expect(await readWorktreeDirtyStamp(huge)).toBeNull();
    if (process.platform === "win32") return;
    const fifo = path.join(root, "fifo");
    mkdirSync(fifo);
    execFileSync("mkfifo", [path.join(fifo, ".git")]);
    // Reading a FIFO would block until a writer appears; the stat check returns first.
    expect(await readWorktreeDirtyStamp(fifo)).toBeNull();
  });
});
