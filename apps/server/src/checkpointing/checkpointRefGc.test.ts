import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CheckpointRef, ThreadId } from "@t3tools/contracts";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { CheckpointInvariantError } from "./Errors.ts";
import { CheckpointStoreLiveWithoutCredentials } from "./Layers/CheckpointStore.ts";
import { CheckpointStore } from "./Services/CheckpointStore.ts";
import { checkpointRefForThreadTurn } from "./Utils.ts";
import { scopedCheckpointRef } from "./checkpointRepositories.ts";
import {
  checkpointRefThreadId,
  checkpointRefsCollectible,
  collectRepositoryCheckpointRefs,
  parseCheckpointRef,
  planCheckpointRefGc,
  type CheckpointRefGcThread,
} from "./checkpointRefGc.ts";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const thread = (
  id: string,
  state: { archivedAt?: string | null; deletedAt?: string | null } = {},
): CheckpointRefGcThread => ({
  id,
  archivedAt: state.archivedAt ?? null,
  deletedAt: state.deletedAt ?? null,
});
const ref = (threadId: string, turn = 0) =>
  checkpointRefForThreadTurn(ThreadId.makeUnsafe(threadId), turn) as string;

const THREADS = [
  thread("active"),
  thread("archived-recent", { archivedAt: daysAgo(29) }),
  thread("archived-old", { archivedAt: daysAgo(31) }),
  thread("deleted", { deletedAt: daysAgo(1) }),
];

describe("checkpointRefThreadId", () => {
  it("decodes the thread from turn refs and nested-repository refs", () => {
    expect(checkpointRefThreadId(ref("one-off:thread/1", 3))).toBe("one-off:thread/1");
    const nested = scopedCheckpointRef(CheckpointRef.makeUnsafe(ref("archived-old", 2)), {
      path: "/repo/packages/api",
      relativePath: "packages/api",
    });
    expect(nested).toContain("-repo-");
    expect(checkpointRefThreadId(nested)).toBe("archived-old");
  });

  it("rejects refs outside the namespace and segments our encoder never produces", () => {
    expect(checkpointRefThreadId("refs/heads/main")).toBeNull();
    expect(checkpointRefThreadId("refs/t3/checkpoints/imports/0")).toBeNull();
    expect(checkpointRefThreadId("refs/t3/checkpoints/a+b/turn/0")).toBeNull();
    expect(checkpointRefThreadId("refs/t3/checkpoints/YR/turn/0")).toBeNull();
    expect(checkpointRefThreadId("refs/t3/checkpoints//turn/0")).toBeNull();
  });

  it("requires exactly <thread>/turn/<n> with an optional 64-hex repository suffix", () => {
    // A valid base64url thread segment, so only the shape can reject these.
    const segment = Buffer.from("deleted").toString("base64url");
    const base = `refs/t3/checkpoints/${segment}`;
    expect(checkpointRefThreadId(`${base}/turn/4`)).toBe("deleted");
    expect(parseCheckpointRef(`${base}/turn/4-repo-${"a".repeat(64)}`)).toEqual({
      threadId: "deleted",
      turn: 4,
      scope: `-repo-${"a".repeat(64)}`,
    });
    for (const malformed of [
      base,
      `${base}/0`,
      `${base}/other/x`,
      `${base}/turn/`,
      `${base}/turn/01`,
      `${base}/turn/x`,
      `${base}/turn/1/extra`,
      `${base}/turn/1-repo-abc`,
      `${base}/turn/1-repo-${"A".repeat(64)}`,
    ])
      expect(checkpointRefThreadId(malformed), malformed).toBeNull();
  });
});

describe("checkpointRefsCollectible", () => {
  it("collects deleted threads always and long-archived threads only with a retention", () => {
    expect(checkpointRefsCollectible(thread("a"), NOW, 30)).toBe(false);
    expect(checkpointRefsCollectible(thread("a", { archivedAt: daysAgo(30) }), NOW, 30)).toBe(
      false,
    );
    expect(checkpointRefsCollectible(thread("a", { archivedAt: daysAgo(30.01) }), NOW, 30)).toBe(
      true,
    );
    expect(checkpointRefsCollectible(thread("a", { deletedAt: daysAgo(0) }), NOW, 30)).toBe(true);
    expect(checkpointRefsCollectible(thread("a", { archivedAt: "not a date" }), NOW, 30)).toBe(
      false,
    );
    // Cleanup off: archived threads keep every ref; deleted threads still qualify.
    expect(checkpointRefsCollectible(thread("a", { archivedAt: daysAgo(400) }), NOW, null)).toBe(
      false,
    );
    expect(checkpointRefsCollectible(thread("a", { deletedAt: daysAgo(0) }), NOW, null)).toBe(true);
  });
});

describe("planCheckpointRefGc", () => {
  it("removes deleted threads' refs, thins long-archived ones and keeps everything else", () => {
    const undecodable = "refs/t3/checkpoints/not+base64/turn/0";
    const nested = (turn: number) =>
      scopedCheckpointRef(CheckpointRef.makeUnsafe(ref("archived-old", turn)), {
        path: "/repo/packages/api",
        relativePath: "packages/api",
      }) as string;
    const refs = [
      ref("active"),
      ref("archived-recent"),
      ref("archived-old"),
      ref("archived-old", 1),
      ref("archived-old", 2),
      nested(0),
      nested(1),
      ref("deleted"),
      ref("deleted", 1),
      ref("unknown-maybe-another-profile"),
      undecodable,
    ];
    const plan = planCheckpointRefGc({
      refs,
      threads: THREADS,
      now: NOW,
      archivedRetentionDays: 30,
    });
    // The newest archived turn per repository scope stays as the resume baseline.
    expect(plan.remove).toEqual([
      ref("archived-old"),
      ref("archived-old", 1),
      nested(0),
      ref("deleted"),
      ref("deleted", 1),
    ]);
    expect(plan.kept).toBe(6);
  });

  it("keeps archived threads' refs when storage cleanup is off", () => {
    const plan = planCheckpointRefGc({
      refs: [ref("archived-old"), ref("archived-old", 1), ref("deleted")],
      threads: THREADS,
      now: NOW,
      archivedRetentionDays: null,
    });
    expect(plan.remove).toEqual([ref("deleted")]);
    expect(plan.kept).toBe(2);
  });
});

describe("collectRepositoryCheckpointRefs", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const git = (cwd: string, args: string[], input?: string) =>
    execFileSync("git", args, { cwd, encoding: "utf8", ...(input ? { input } : {}) });
  const repository = () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "f5-checkpoint-gc-"));
    roots.push(cwd);
    git(cwd, ["init", "-q", "-b", "main"]);
    git(cwd, ["config", "user.email", "test@example.com"]);
    git(cwd, ["config", "user.name", "Test"]);
    writeFileSync(path.join(cwd, "file.txt"), "one\n");
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-q", "-m", "base"]);
    return cwd;
  };
  const createRefs = (cwd: string, refs: ReadonlyArray<string>) => {
    const head = git(cwd, ["rev-parse", "HEAD"]).trim();
    git(cwd, ["update-ref", "--stdin"], refs.map((name) => `create ${name} ${head}\n`).join(""));
  };
  const listRefs = (cwd: string) =>
    git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/checkpoints/"])
      .split("\n")
      .filter(Boolean);
  const withStore = <A, E>(
    body: (store: typeof CheckpointStore.Service) => Effect.Effect<A, E, never>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* body(yield* CheckpointStore);
      }).pipe(
        Effect.provide(
          CheckpointStoreLiveWithoutCredentials.pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    );

  const base = {
    readThreads: Effect.succeed(THREADS),
    now: () => NOW,
    archivedRetentionDays: 30,
  };

  it("deletes only planned refs, across several batches, in a real repository", async () => {
    const cwd = repository();
    const many = Array.from({ length: 1_205 }, (_, turn) => ref("archived-old", turn));
    const keep = [
      ref("active"),
      ref("archived-recent"),
      ref("unknown-maybe-another-profile"),
      // The newest archived turn stays as the resume baseline.
      ref("archived-old", 1_204),
    ];
    createRefs(cwd, [...many, ref("deleted")]);
    createRefs(cwd, keep.slice(0, 3));

    const result = await withStore((store) =>
      collectRepositoryCheckpointRefs({
        ...base,
        cwd,
        store: {
          deleteCheckpointRefs: store.deleteCheckpointRefs,
          listCheckpointRefs: store.listCheckpointRefs!,
        },
      }),
    );

    expect(result).toEqual({ removed: 1_205, kept: 4, failedBatches: 0 });
    expect(listRefs(cwd).toSorted()).toEqual(keep.toSorted());
    // Branches and other refs are never touched.
    expect(git(cwd, ["rev-parse", "--verify", "refs/heads/main"]).trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  it("never follows a symbolic ref in the checkpoint namespace to its target", async () => {
    const cwd = repository();
    const symbolic = ref("deleted", 7);
    git(cwd, ["symbolic-ref", symbolic, "refs/heads/main"]);
    createRefs(cwd, [ref("deleted")]);
    const result = await withStore((store) =>
      collectRepositoryCheckpointRefs({
        ...base,
        cwd,
        store: {
          deleteCheckpointRefs: store.deleteCheckpointRefs,
          listCheckpointRefs: store.listCheckpointRefs!,
        },
      }),
    );
    expect(result).toEqual({ removed: 1, kept: 0, failedBatches: 0 });
    expect(git(cwd, ["rev-parse", "--verify", "refs/heads/main"]).trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(git(cwd, ["symbolic-ref", symbolic]).trim()).toBe("refs/heads/main");
  });

  it("keeps the refs of a thread unarchived between batches", async () => {
    const refs = Array.from({ length: 4 }, (_, turn) => ref("archived-old", turn));
    const listed = Object.fromEntries(refs.map((name) => [name, "a".repeat(40)]));
    const deletions: string[][] = [];
    let reads = 0;
    const result = await Effect.runPromise(
      collectRepositoryCheckpointRefs({
        ...base,
        cwd: "/repo",
        batchSize: 2,
        // Plan and first batch see it archived; the second batch sees it active.
        readThreads: Effect.sync(() =>
          reads++ < 2 ? THREADS : THREADS.map((t) => ({ ...t, archivedAt: null })),
        ),
        store: {
          listCheckpointRefs: () => Effect.succeed(listed),
          deleteCheckpointRefs: (input) =>
            Effect.sync(() => {
              deletions.push([...input.checkpointRefs]);
            }),
        },
      }),
    );
    expect(deletions).toEqual([refs.slice(0, 2)]);
    expect(result).toEqual({ removed: 2, kept: 2, failedBatches: 0 });
  });

  it("keeps a refused batch for the next pass and continues with the others", async () => {
    const refs = Array.from({ length: 5 }, (_, turn) => ref("deleted", turn));
    const listed = Object.fromEntries(refs.map((name) => [name, "a".repeat(40)]));
    const deletions: string[][] = [];
    let calls = 0;
    const result = await Effect.runPromise(
      collectRepositoryCheckpointRefs({
        ...base,
        cwd: "/repo",
        batchSize: 2,
        store: {
          listCheckpointRefs: () => Effect.succeed(listed),
          deleteCheckpointRefs: (input) =>
            calls++ === 0
              ? Effect.fail(
                  new CheckpointInvariantError({ operation: "test", detail: "ref changed" }),
                )
              : Effect.sync(() => {
                  deletions.push([...input.checkpointRefs]);
                  expect(Object.keys(input.expectedOids ?? {})).toEqual(input.checkpointRefs);
                }),
        },
      }),
    );
    expect(result).toEqual({ removed: 3, kept: 2, failedBatches: 1 });
    expect(deletions).toEqual([refs.slice(2, 4), refs.slice(4)]);
  });

  it("fails when the repository's refs cannot be listed", async () => {
    const exit = await Effect.runPromiseExit(
      collectRepositoryCheckpointRefs({
        ...base,
        cwd: "/missing",
        store: {
          listCheckpointRefs: () =>
            Effect.fail(new CheckpointInvariantError({ operation: "test", detail: "no repo" })),
          deleteCheckpointRefs: () => Effect.die("must not delete"),
        },
      }),
    );
    expect(exit._tag).toBe("Failure");
  });
});
