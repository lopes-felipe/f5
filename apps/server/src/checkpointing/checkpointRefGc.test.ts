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
});

describe("checkpointRefsCollectible", () => {
  it("collects deleted and long-archived threads only", () => {
    expect(checkpointRefsCollectible(thread("a"), NOW)).toBe(false);
    expect(checkpointRefsCollectible(thread("a", { archivedAt: daysAgo(30) }), NOW)).toBe(false);
    expect(checkpointRefsCollectible(thread("a", { archivedAt: daysAgo(30.01) }), NOW)).toBe(true);
    expect(checkpointRefsCollectible(thread("a", { deletedAt: daysAgo(0) }), NOW)).toBe(true);
    expect(checkpointRefsCollectible(thread("a", { archivedAt: "not a date" }), NOW)).toBe(false);
  });
});

describe("planCheckpointRefGc", () => {
  it("removes deleted and long-archived threads and keeps everything else", () => {
    const undecodable = "refs/t3/checkpoints/not+base64/turn/0";
    const plan = planCheckpointRefGc({
      refs: [
        ref("active"),
        ref("archived-recent"),
        ref("archived-old"),
        ref("archived-old", 1),
        ref("deleted"),
        ref("unknown-maybe-another-profile"),
        undecodable,
      ],
      threads: THREADS,
      now: NOW,
    });
    expect(plan.remove).toEqual([ref("archived-old"), ref("archived-old", 1), ref("deleted")]);
    expect(plan.kept).toBe(4);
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

  it("deletes only planned refs, across several batches, in a real repository", async () => {
    const cwd = repository();
    const many = Array.from({ length: 1_205 }, (_, turn) => ref("archived-old", turn));
    const keep = [ref("active"), ref("archived-recent"), ref("unknown-maybe-another-profile")];
    createRefs(cwd, [...many, ref("deleted"), ...keep]);

    const result = await withStore((store) =>
      collectRepositoryCheckpointRefs({
        cwd,
        threads: THREADS,
        now: NOW,
        store: {
          deleteCheckpointRefs: store.deleteCheckpointRefs,
          listCheckpointRefs: store.listCheckpointRefs!,
        },
      }),
    );

    expect(result).toEqual({ removed: 1_206, kept: 3, failedBatches: 0 });
    expect(listRefs(cwd).toSorted()).toEqual(keep.toSorted());
    // Branches and other refs are never touched.
    expect(git(cwd, ["rev-parse", "--verify", "refs/heads/main"]).trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  it("keeps a refused batch for the next pass and continues with the others", async () => {
    const refs = Array.from({ length: 5 }, (_, turn) => ref("deleted", turn));
    const listed = Object.fromEntries(refs.map((name) => [name, "a".repeat(40)]));
    const deletions: string[][] = [];
    let calls = 0;
    const result = await Effect.runPromise(
      collectRepositoryCheckpointRefs({
        cwd: "/repo",
        threads: THREADS,
        now: NOW,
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
        cwd: "/missing",
        threads: THREADS,
        now: NOW,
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
