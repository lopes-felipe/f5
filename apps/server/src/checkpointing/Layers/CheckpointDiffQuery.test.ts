import {
  CheckpointRef,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ProjectId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Layer, Option } from "effect";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { CheckpointStoreLiveWithoutCredentials } from "./CheckpointStore.ts";
import { REVIEW_PATCH_LIMIT_BYTES } from "../../git/patchTruncation.ts";
import { describe, expect, it } from "vitest";

import {
  ProjectionCheckpointRepository,
  type ProjectionCheckpoint,
  type ProjectionCheckpointRepositoryShape,
} from "../../persistence/Services/ProjectionCheckpoints.ts";
import {
  ProjectionProjectRepository,
  type ProjectionProject,
  type ProjectionProjectRepositoryShape,
} from "../../persistence/Services/ProjectionProjects.ts";
import {
  ProjectionThreadRepository,
  type ProjectionThread,
  type ProjectionThreadRepositoryShape,
} from "../../persistence/Services/ProjectionThreads.ts";
import { checkpointRefForThreadTurn } from "../Utils.ts";
import { CheckpointDiffQueryLive } from "./CheckpointDiffQuery.ts";
import { CheckpointStore, type CheckpointStoreShape } from "../Services/CheckpointStore.ts";
import { CheckpointDiffQuery } from "../Services/CheckpointDiffQuery.ts";
import { CheckpointInvariantError } from "../Errors.ts";

const notImplemented = () => Effect.die("not implemented in CheckpointDiffQuery test");

function makeThreadRow(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
}): ProjectionThread {
  return {
    threadId: input.threadId,
    projectId: input.projectId,
    title: "Thread",
    model: "gpt-5-codex",
    modelSelection: null,
    runtimeMode: "full-access",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: input.worktreePath,
    latestTurnId: null,
    tasks: [],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    compaction: null,
    estimatedContextTokens: null,
    modelContextWindowTokens: null,
    sessionNotes: null,
    threadReferences: [],
    archivedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    snoozedUntil: null,
    snoozedAt: null,
    titleSource: "legacy",
    titleRevision: 0,
    titleUpdatedAt: null,
    titleRegenerationRequestId: null,
    titleRegenerationStartedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastInteractionAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
}

function makeProjectRow(input: {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
}): ProjectionProject {
  return {
    projectId: input.projectId,
    title: "Project",
    workspaceRoot: input.workspaceRoot,
    defaultModel: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
}

function makeCheckpointRow(input: {
  readonly threadId: ThreadId;
  readonly checkpointTurnCount: number;
  readonly checkpointRef: CheckpointRef;
}): ProjectionCheckpoint {
  return {
    threadId: input.threadId,
    turnId: TurnId.makeUnsafe(`turn-${input.checkpointTurnCount}`),
    checkpointTurnCount: input.checkpointTurnCount,
    checkpointRef: input.checkpointRef,
    status: "ready",
    files: [],
    assistantMessageId: null,
    completedAt: "2026-01-01T00:00:00.000Z",
  };
}

function buildLayer(input: {
  readonly thread: Option.Option<ProjectionThread>;
  readonly project: Option.Option<ProjectionProject>;
  readonly checkpoints: ReadonlyArray<ProjectionCheckpoint>;
  readonly checkpointStore: CheckpointStoreShape;
}) {
  const threadRepository: ProjectionThreadRepositoryShape = {
    getById: () => Effect.succeed(input.thread),
    upsert: notImplemented,
    listByProjectId: notImplemented,
    listProjectIdsByWorktreePath: notImplemented,
    touchActivity: notImplemented,
    getActivityState: notImplemented,
    deleteById: notImplemented,
  };
  const projectRepository: ProjectionProjectRepositoryShape = {
    getById: () => Effect.succeed(input.project),
    upsert: notImplemented,
    listAll: notImplemented,
    deleteById: notImplemented,
  };
  const checkpointRepository: ProjectionCheckpointRepositoryShape = {
    listByThreadId: () => Effect.succeed(input.checkpoints),
    getByThreadAndTurnCount: ({ checkpointTurnCount }) => {
      const match = input.checkpoints.find(
        (checkpoint) => checkpoint.checkpointTurnCount === checkpointTurnCount,
      );
      return Effect.succeed(match ? Option.some(match) : Option.none());
    },
    upsert: notImplemented,
    deleteByThreadId: notImplemented,
  };

  return CheckpointDiffQueryLive.pipe(
    Layer.provideMerge(Layer.succeed(CheckpointStore, input.checkpointStore)),
    Layer.provideMerge(Layer.succeed(ProjectionThreadRepository, threadRepository)),
    Layer.provideMerge(Layer.succeed(ProjectionProjectRepository, projectRepository)),
    Layer.provideMerge(Layer.succeed(ProjectionCheckpointRepository, checkpointRepository)),
  );
}

describe("CheckpointDiffQueryLive", () => {
  it("hashes the complete oversized checkpoint while keeping the smaller changes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 2_000_000 });
        git("init", "-q", "-b", "main");
        git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "-qm",
          "baseline",
        );
        const store = yield* CheckpointStore;
        const threadId = ThreadId.makeUnsafe("large");
        const projectId = ProjectId.makeUnsafe("project");
        const from = checkpointRefForThreadTurn(threadId, 0);
        const to = checkpointRefForThreadTurn(threadId, 1);
        yield* store.captureCheckpoint({ cwd, checkpointRef: from });
        const layer = buildLayer({
          thread: Option.some(makeThreadRow({ threadId, projectId, worktreePath: cwd })),
          project: Option.some(makeProjectRow({ projectId, workspaceRoot: cwd })),
          checkpoints: [makeCheckpointRow({ threadId, checkpointTurnCount: 1, checkpointRef: to })],
          checkpointStore: store,
        });
        yield* Effect.gen(function* () {
          const query = yield* CheckpointDiffQuery;
          const input = { threadId, toTurnCount: 1 };
          yield* store.captureCheckpoint({ cwd, checkpointRef: to });
          const empty = yield* query.getImplementationReviewPatch(input);
          expect(empty).toEqual({
            patchText: "",
            fullPatchHash: createHash("sha256").digest("hex"),
            truncated: false,
            truncationReason: null,
          });
          for (const name of ["router", "theme", "menu"])
            writeFileSync(path.join(cwd, name + ".ts"), name + "x".repeat(31_500) + "\n");
          mkdirSync(path.join(cwd, "admin-private"));
          const generated = "admin-private/diagrams.generated.json";
          let previousHash = "";
          for (const content of ["x", "y"]) {
            writeFileSync(
              path.join(cwd, generated),
              JSON.stringify(content.repeat(921_000)) + "\n",
            );
            yield* store.captureCheckpoint({ cwd, checkpointRef: to });
            const expected = git("diff", "--minimal", from, to);
            expect(Buffer.byteLength(expected)).toBeGreaterThan(1_000_000);
            const failure = yield* Effect.flip(query.getFullThreadDiff(input));
            expect(failure.message).toContain("output exceeded 1000000 bytes");
            const result = yield* query.getImplementationReviewPatch(input);
            expect(result.fullPatchHash).toBe(createHash("sha256").update(expected).digest("hex"));
            expect(result.fullPatchHash).not.toBe(previousHash);
            previousHash = result.fullPatchHash;
            expect(result.patchText).toBe(expected.slice(expected.indexOf("diff --git a/menu.ts")));
            expect(Buffer.byteLength(result.patchText)).toBeLessThanOrEqual(
              REVIEW_PATCH_LIMIT_BYTES,
            );
            expect(result.truncationReason).toContain(generated);
          }
        }).pipe(Effect.provide(layer));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          CheckpointStoreLiveWithoutCredentials.pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    );
  });
  it("diffs the repositories in a plain project and skips repositories without a baseline", async () => {
    const projectId = ProjectId.makeUnsafe("project-1");
    const threadId = ThreadId.makeUnsafe("thread-1");
    const toRef = checkpointRefForThreadTurn(threadId, 1);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped();
        for (const directory of ["api", "late", "packages/web"]) {
          yield* fs.makeDirectory(path.join(workspaceRoot, directory, ".git"), {
            recursive: true,
          });
        }
        let failLast = false;
        const checkpointStore: CheckpointStoreShape = {
          isGitRepository: () => Effect.succeed(true),
          captureCheckpoint: () => Effect.die("unused"),
          fingerprintWorkspace: () => Effect.succeed(null),
          reuseCheckpoint: () => Effect.succeed(false),
          hasCheckpointRef: ({ cwd, checkpointRef }) =>
            Effect.succeed(path.basename(cwd) !== "late" || checkpointRef === toRef),
          restoreCheckpoint: () => Effect.succeed(true),
          streamCheckpointDiff: ({ options }, onText) =>
            failLast && options?.repositoryPath === "packages/web"
              ? Effect.fail(
                  new CheckpointInvariantError({
                    operation: "stream",
                    detail: "last repository failed",
                  }),
                )
              : Effect.sync(() => onText(options?.repositoryPath + "\n")),
          diffCheckpoints: ({ options }) => Effect.succeed(options?.repositoryPath + "\n"),
          readCheckpointRefs: () => Effect.succeed({}),
          deleteCheckpointRefs: () => Effect.void,
        };
        const layer = buildLayer({
          thread: Option.some(makeThreadRow({ threadId, projectId, worktreePath: null })),
          project: Option.some(makeProjectRow({ projectId, workspaceRoot })),
          checkpoints: [
            makeCheckpointRow({ threadId, checkpointTurnCount: 1, checkpointRef: toRef }),
          ],
          checkpointStore,
        }).pipe(Layer.provide(NodeServices.layer));
        return yield* Effect.gen(function* () {
          const query = yield* CheckpointDiffQuery;
          const artifact = yield* query.getImplementationReviewPatch({ threadId, toTurnCount: 1 });
          expect(artifact.patchText).toBe("api\npackages/web\n");
          expect(artifact.fullPatchHash).toBe(
            createHash("sha256").update(artifact.patchText).digest("hex"),
          );
          failLast = true;
          expect(
            (yield* Effect.flip(query.getImplementationReviewPatch({ threadId, toTurnCount: 1 })))
              .message,
          ).toContain("last repository failed");
          return yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 });
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
    expect(result.diff).toBe("api\npackages/web\n");
  });

  it("computes diffs using canonical turn-0 checkpoint refs", async () => {
    const projectId = ProjectId.makeUnsafe("project-1");
    const threadId = ThreadId.makeUnsafe("thread-1");
    const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);
    const hasCheckpointRefCalls: Array<CheckpointRef> = [];
    const diffCheckpointsCalls: Array<{
      readonly fromCheckpointRef: CheckpointRef;
      readonly toCheckpointRef: CheckpointRef;
      readonly cwd: string;
      readonly ignoreWhitespace?: boolean;
    }> = [];

    const checkpointStore: CheckpointStoreShape = {
      isGitRepository: () => Effect.succeed(true),
      captureCheckpoint: () => Effect.die("unused"),
      fingerprintWorkspace: () => Effect.succeed(null),
      reuseCheckpoint: () => Effect.succeed(false),
      hasCheckpointRef: ({ checkpointRef }) =>
        Effect.sync(() => {
          hasCheckpointRefCalls.push(checkpointRef);
          return true;
        }),
      restoreCheckpoint: () => Effect.succeed(true),
      streamCheckpointDiff: notImplemented,
      diffCheckpoints: ({ fromCheckpointRef, toCheckpointRef, cwd, options }) =>
        Effect.sync(() => {
          diffCheckpointsCalls.push({
            fromCheckpointRef,
            toCheckpointRef,
            cwd,
            ...(options?.ignoreWhitespace !== undefined
              ? { ignoreWhitespace: options.ignoreWhitespace }
              : {}),
          });
          return "diff patch";
        }),
      readCheckpointRefs: () => Effect.succeed({}),
      deleteCheckpointRefs: () => Effect.void,
    };

    const layer = buildLayer({
      thread: Option.some(makeThreadRow({ threadId, projectId, worktreePath: null })),
      project: Option.some(makeProjectRow({ projectId, workspaceRoot: "/tmp/workspace" })),
      checkpoints: [
        makeCheckpointRow({ threadId, checkpointTurnCount: 1, checkpointRef: toCheckpointRef }),
      ],
      checkpointStore,
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const query = yield* CheckpointDiffQuery;
        return yield* query.getTurnDiff({
          threadId,
          fromTurnCount: 0,
          toTurnCount: 1,
        });
      }).pipe(Effect.provide(layer)),
    );

    const expectedFromRef = checkpointRefForThreadTurn(threadId, 0);
    expect(hasCheckpointRefCalls).toEqual([expectedFromRef, toCheckpointRef]);
    expect(diffCheckpointsCalls).toEqual([
      {
        cwd: "/tmp/workspace",
        fromCheckpointRef: expectedFromRef,
        toCheckpointRef,
        ignoreWhitespace: undefined,
      },
    ]);
    expect(result).toEqual({
      threadId,
      fromTurnCount: 0,
      toTurnCount: 1,
      diff: "diff patch",
    });
  });

  it("forwards whitespace diff options to checkpoint storage", async () => {
    const projectId = ProjectId.makeUnsafe("project-1");
    const threadId = ThreadId.makeUnsafe("thread-1");
    const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);
    const diffCheckpointsCalls: Array<{ readonly ignoreWhitespace?: boolean }> = [];

    const checkpointStore: CheckpointStoreShape = {
      isGitRepository: () => Effect.succeed(true),
      captureCheckpoint: () => Effect.die("unused"),
      fingerprintWorkspace: () => Effect.succeed(null),
      reuseCheckpoint: () => Effect.succeed(false),
      hasCheckpointRef: () => Effect.succeed(true),
      restoreCheckpoint: () => Effect.succeed(true),
      streamCheckpointDiff: notImplemented,
      diffCheckpoints: ({ options }) =>
        Effect.sync(() => {
          diffCheckpointsCalls.push(
            options?.ignoreWhitespace !== undefined
              ? { ignoreWhitespace: options.ignoreWhitespace }
              : {},
          );
          return "diff patch";
        }),
      readCheckpointRefs: () => Effect.succeed({}),
      deleteCheckpointRefs: () => Effect.void,
    };

    const layer = buildLayer({
      thread: Option.some(makeThreadRow({ threadId, projectId, worktreePath: null })),
      project: Option.some(makeProjectRow({ projectId, workspaceRoot: "/tmp/workspace" })),
      checkpoints: [
        makeCheckpointRow({ threadId, checkpointTurnCount: 1, checkpointRef: toCheckpointRef }),
      ],
      checkpointStore,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const query = yield* CheckpointDiffQuery;
        yield* query.getFullThreadDiff({
          threadId,
          toTurnCount: 1,
          options: { ignoreWhitespace: true },
        });
      }).pipe(Effect.provide(layer)),
    );

    expect(diffCheckpointsCalls).toEqual([{ ignoreWhitespace: true }]);
  });

  it("resolves diffs for turns older than the read-model retention window", async () => {
    const projectId = ProjectId.makeUnsafe("project-1");
    const threadId = ThreadId.makeUnsafe("thread-1");
    // An old turn (3) plus a much newer turn (750): the read model would have
    // evicted turn 3 from its retained window, but the checkpoint projection
    // table still holds it, so the diff must still resolve.
    const oldCheckpointRef = checkpointRefForThreadTurn(threadId, 3);
    const diffCheckpointsCalls: Array<{
      readonly fromCheckpointRef: CheckpointRef;
      readonly toCheckpointRef: CheckpointRef;
    }> = [];

    const checkpointStore: CheckpointStoreShape = {
      isGitRepository: () => Effect.succeed(true),
      captureCheckpoint: () => Effect.die("unused"),
      fingerprintWorkspace: () => Effect.succeed(null),
      reuseCheckpoint: () => Effect.succeed(false),
      hasCheckpointRef: () => Effect.succeed(true),
      restoreCheckpoint: () => Effect.succeed(true),
      streamCheckpointDiff: notImplemented,
      diffCheckpoints: ({ fromCheckpointRef, toCheckpointRef }) =>
        Effect.sync(() => {
          diffCheckpointsCalls.push({ fromCheckpointRef, toCheckpointRef });
          return "old diff patch";
        }),
      readCheckpointRefs: () => Effect.succeed({}),
      deleteCheckpointRefs: () => Effect.void,
    };

    const layer = buildLayer({
      thread: Option.some(makeThreadRow({ threadId, projectId, worktreePath: null })),
      project: Option.some(makeProjectRow({ projectId, workspaceRoot: "/tmp/workspace" })),
      checkpoints: [
        makeCheckpointRow({ threadId, checkpointTurnCount: 3, checkpointRef: oldCheckpointRef }),
        makeCheckpointRow({
          threadId,
          checkpointTurnCount: 750,
          checkpointRef: checkpointRefForThreadTurn(threadId, 750),
        }),
      ],
      checkpointStore,
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const query = yield* CheckpointDiffQuery;
        return yield* query.getTurnDiff({
          threadId,
          fromTurnCount: 0,
          toTurnCount: 3,
        });
      }).pipe(Effect.provide(layer)),
    );

    expect(diffCheckpointsCalls).toEqual([
      {
        fromCheckpointRef: checkpointRefForThreadTurn(threadId, 0),
        toCheckpointRef: oldCheckpointRef,
      },
    ]);
    expect(result.diff).toBe("old diff patch");
  });

  it("fails when the thread is missing", async () => {
    const threadId = ThreadId.makeUnsafe("thread-missing");

    const checkpointStore: CheckpointStoreShape = {
      isGitRepository: () => Effect.succeed(true),
      captureCheckpoint: () => Effect.die("unused"),
      fingerprintWorkspace: () => Effect.succeed(null),
      reuseCheckpoint: () => Effect.succeed(false),
      hasCheckpointRef: () => Effect.succeed(true),
      restoreCheckpoint: () => Effect.succeed(true),
      streamCheckpointDiff: notImplemented,
      diffCheckpoints: () => Effect.succeed(""),
      readCheckpointRefs: () => Effect.succeed({}),
      deleteCheckpointRefs: () => Effect.void,
    };

    const layer = buildLayer({
      thread: Option.none(),
      project: Option.none(),
      checkpoints: [],
      checkpointStore,
    });

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const query = yield* CheckpointDiffQuery;
          return yield* query.getTurnDiff({
            threadId,
            fromTurnCount: 0,
            toTurnCount: 1,
          });
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow("Thread 'thread-missing' not found.");
  });
});
