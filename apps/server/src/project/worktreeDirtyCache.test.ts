import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  const cache = makeWorktreeDirtyCache({
    isDirty: (cwd) =>
      Effect.sync(() => {
        calls.push(cwd);
        return results.has(cwd) ? results.get(cwd)! : false;
      }),
    readStamp: async (cwd) => stamps.get(cwd) ?? null,
    resolvePath: async (cwd) => path.resolve(cwd),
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
    get: (cwd: string) => Effect.runPromise(cache.get(cwd)),
  };
}

const stamp = (indexMtimeMs: number | null, headMtimeMs = 1): WorktreeDirtyStamp => ({
  indexMtimeMs,
  headMtimeMs,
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

  it("checks again after expiry, an index change or a HEAD change", async () => {
    const f = fixture({ "/w/a": stamp(10) });
    await f.get("/w/a");
    f.advance(60_000);
    await f.get("/w/a");
    f.stamps.set("/w/a", stamp(11));
    await f.get("/w/a");
    f.stamps.set("/w/a", stamp(11, 2));
    await f.get("/w/a");
    expect(f.calls).toHaveLength(4);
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

  it("never caches unknown results or worktrees without a readable git dir", async () => {
    const f = fixture({ "/w/unknown": stamp(1) });
    f.results.set("/w/unknown", null);
    await f.get("/w/unknown");
    await f.get("/w/unknown");
    await f.get("/w/no-stamp");
    await f.get("/w/no-stamp");
    expect(f.calls).toEqual(["/w/unknown", "/w/unknown", "/w/no-stamp", "/w/no-stamp"]);
  });

  it("shares one in-flight check between concurrent callers and drops a result invalidated meanwhile", async () => {
    const release = Deferred.makeUnsafe<void>();
    let calls = 0;
    const cache = makeWorktreeDirtyCache({
      isDirty: () =>
        Effect.gen(function* () {
          calls += 1;
          yield* Deferred.await(release);
          return true;
        }),
      readStamp: async () => stamp(1),
      resolvePath: async (cwd) => cwd,
    });
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(cache.get("/w/a"));
        const second = yield* Effect.forkChild(cache.get("/w/a"));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        cache.invalidate("/w/a");
        yield* Deferred.succeed(release, undefined);
        return [yield* Fiber.join(first), yield* Fiber.join(second)];
      }),
    );
    expect(results).toEqual([true, true]);
    expect(calls).toBe(1);
    // The result started before the invalidation, so it was not stored.
    expect(cache.size()).toBe(0);
  });
});

describe("readWorktreeDirtyStamp", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
      cwd,
      encoding: "utf8",
    });

  it("reads the main checkout's and a linked worktree's own index and HEAD", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "f5-dirty-stamp-")));
    roots.push(root);
    const main = path.join(root, "main");
    execFileSync("git", ["init", "-q", "-b", "main", main]);
    writeFileSync(path.join(main, "a.txt"), "a\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "base");
    const linked = path.join(root, "linked");
    git(main, "worktree", "add", "-q", "-b", "feature", linked);

    const mainStamp = await readWorktreeDirtyStamp(main);
    const linkedStamp = await readWorktreeDirtyStamp(linked);
    expect(mainStamp?.indexMtimeMs).toBeTypeOf("number");
    expect(linkedStamp?.headMtimeMs).toBeTypeOf("number");

    // Staging in the linked worktree changes only its own index.
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(path.join(linked, "b.txt"), "b\n");
    git(linked, "add", "b.txt");
    expect((await readWorktreeDirtyStamp(linked))?.indexMtimeMs).not.toBe(
      linkedStamp?.indexMtimeMs,
    );
    expect(await readWorktreeDirtyStamp(main)).toEqual(mainStamp);
    expect(await readWorktreeDirtyStamp(path.join(root, "missing"))).toBeNull();
  });
});
