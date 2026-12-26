import {
  OrchestrationGetTurnDiffResult,
  type OrchestrationGetFullThreadDiffInput,
  type OrchestrationGetFullThreadDiffResult,
  type OrchestrationGetTurnDiffInput,
  type OrchestrationGetTurnDiffResult as OrchestrationGetTurnDiffResultType,
} from "@t3tools/contracts";
import { createHash } from "node:crypto";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { createPatchCollector } from "../../git/patchTruncation.ts";

import { ProjectionCheckpointRepository } from "../../persistence/Services/ProjectionCheckpoints.ts";
import { ProjectionProjectRepository } from "../../persistence/Services/ProjectionProjects.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { CheckpointInvariantError, CheckpointUnavailableError } from "../Errors.ts";
import { checkpointRefForThreadTurn } from "../Utils.ts";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { makeWorkspaceRepositoryReadCache } from "../../project/discoverProjectRepositories.ts";
import { checkpointWorkspaceRepositories, scopedCheckpointRef } from "../checkpointRepositories.ts";
import { GitCore } from "../../git/Services/GitCore.ts";
import { CheckpointStore } from "../Services/CheckpointStore.ts";
import {
  CheckpointDiffQuery,
  type CheckpointDiffQueryShape,
} from "../Services/CheckpointDiffQuery.ts";

const isTurnDiffResult = Schema.is(OrchestrationGetTurnDiffResult);

const make = Effect.gen(function* () {
  const threadRepository = yield* ProjectionThreadRepository;
  const projectRepository = yield* ProjectionProjectRepository;
  const checkpointRepository = yield* ProjectionCheckpointRepository;
  const checkpointStore = yield* CheckpointStore;
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const git = yield* Effect.serviceOption(GitCore);
  const repositoryCache = makeWorkspaceRepositoryReadCache();

  const getTurnDiff = (input: OrchestrationGetTurnDiffInput, onText?: (text: string) => void) =>
    Effect.gen(function* () {
      const operation = "CheckpointDiffQuery.getTurnDiff";

      if (input.fromTurnCount === input.toTurnCount) {
        const emptyDiff: OrchestrationGetTurnDiffResultType = {
          threadId: input.threadId,
          fromTurnCount: input.fromTurnCount,
          toTurnCount: input.toTurnCount,
          diff: "",
        };
        if (!isTurnDiffResult(emptyDiff)) {
          return yield* new CheckpointInvariantError({
            operation,
            detail: "Computed turn diff result does not satisfy contract schema.",
          });
        }
        return emptyDiff;
      }

      // Resolve thread/checkpoint data via targeted, retention-independent
      // projection reads instead of a full read-model snapshot. The checkpoint
      // projection table retains every checkpoint, so turn diffs work for any
      // turn even when older than the in-memory read-model retention window.
      const thread = Option.getOrUndefined(
        yield* threadRepository.getById({ threadId: input.threadId }),
      );
      if (!thread) {
        return yield* new CheckpointInvariantError({
          operation,
          detail: `Thread '${input.threadId}' not found.`,
        });
      }

      const checkpoints = yield* checkpointRepository.listByThreadId({
        threadId: input.threadId,
      });

      const maxTurnCount = checkpoints.reduce(
        (max, checkpoint) => Math.max(max, checkpoint.checkpointTurnCount),
        0,
      );
      if (input.toTurnCount > maxTurnCount) {
        return yield* new CheckpointUnavailableError({
          threadId: input.threadId,
          turnCount: input.toTurnCount,
          detail: `Turn diff range exceeds current turn count: requested ${input.toTurnCount}, current ${maxTurnCount}.`,
        });
      }

      const project = Option.getOrUndefined(
        yield* projectRepository.getById({ projectId: thread.projectId }),
      );
      const workspaceCwd = threadWorkspaceCwd(
        thread,
        project ? { kind: project.kind, workspaceRoot: project.workspaceRoot } : undefined,
      );
      if (!workspaceCwd) {
        return yield* new CheckpointInvariantError({
          operation,
          detail: `Workspace path missing for thread '${input.threadId}' when computing turn diff.`,
        });
      }

      const fromCheckpointRef =
        input.fromTurnCount === 0
          ? checkpointRefForThreadTurn(input.threadId, 0)
          : checkpoints.find((checkpoint) => checkpoint.checkpointTurnCount === input.fromTurnCount)
              ?.checkpointRef;
      if (!fromCheckpointRef) {
        return yield* new CheckpointUnavailableError({
          threadId: input.threadId,
          turnCount: input.fromTurnCount,
          detail: `Checkpoint ref is unavailable for turn ${input.fromTurnCount}.`,
        });
      }

      const toCheckpointRef = checkpoints.find(
        (checkpoint) => checkpoint.checkpointTurnCount === input.toTurnCount,
      )?.checkpointRef;
      if (!toCheckpointRef) {
        return yield* new CheckpointUnavailableError({
          threadId: input.threadId,
          turnCount: input.toTurnCount,
          detail: `Checkpoint ref is unavailable for turn ${input.toTurnCount}.`,
        });
      }

      const discovered =
        project && !isScratchProject(project) && Option.isSome(fileSystem)
          ? yield* repositoryCache
              .list(
                { id: project.projectId, workspaceRoot: project.workspaceRoot },
                workspaceCwd,
                Option.getOrUndefined(git),
              )
              .pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem.value),
                Effect.mapError(
                  (cause) =>
                    new CheckpointInvariantError({
                      operation,
                      detail: cause.message,
                      cause,
                    }),
                ),
              )
          : [];
      const repositories =
        discovered.length === 0
          ? [{ path: workspaceCwd, relativePath: "." }]
          : checkpointWorkspaceRepositories(discovered);
      const sections = yield* Effect.forEach(
        repositories,
        Effect.fnUntraced(function* (repository) {
          const cwd = repository.path;
          const fromRef = scopedCheckpointRef(fromCheckpointRef, repository);
          const toRef = scopedCheckpointRef(toCheckpointRef, repository);
          const [fromExists, toExists] = yield* Effect.all(
            [
              checkpointStore.hasCheckpointRef({ cwd, checkpointRef: fromRef }),
              checkpointStore.hasCheckpointRef({ cwd, checkpointRef: toRef }),
            ],
            { concurrency: 2 },
          );
          if (!fromExists || !toExists) return { fromExists, patch: null };
          const range = {
            cwd,
            fromCheckpointRef: fromRef,
            toCheckpointRef: toRef,
            fallbackFromToHead: false,
            // Match the turn summary by excluding files only changed by Git imports.
            options: {
              ...input.options,
              excludeGitImports: true,
              ...(repository.relativePath === "."
                ? {}
                : { repositoryPath: repository.relativePath }),
            },
          };
          const patch = onText
            ? yield* checkpointStore.streamCheckpointDiff(range, onText).pipe(Effect.as(""))
            : yield* checkpointStore.diffCheckpoints(range);
          return { fromExists, patch };
        }),
        { concurrency: onText ? 1 : 4 },
      );

      if (sections.every((section) => !section.fromExists)) {
        return yield* new CheckpointUnavailableError({
          threadId: input.threadId,
          turnCount: input.fromTurnCount,
          detail: `Filesystem checkpoint is unavailable for turn ${input.fromTurnCount}.`,
        });
      }

      if (sections.every((section) => section.patch === null)) {
        return yield* new CheckpointUnavailableError({
          threadId: input.threadId,
          turnCount: input.toTurnCount,
          detail: `Filesystem checkpoint is unavailable for turn ${input.toTurnCount}.`,
        });
      }

      const turnDiff: OrchestrationGetTurnDiffResultType = {
        threadId: input.threadId,
        fromTurnCount: input.fromTurnCount,
        toTurnCount: input.toTurnCount,
        diff: sections.map((section) => section.patch ?? "").join(""),
      };
      if (!isTurnDiffResult(turnDiff)) {
        return yield* new CheckpointInvariantError({
          operation,
          detail: "Computed turn diff result does not satisfy contract schema.",
        });
      }

      return turnDiff;
    });

  const getFullThreadDiff: CheckpointDiffQueryShape["getFullThreadDiff"] = (
    input: OrchestrationGetFullThreadDiffInput,
  ) =>
    getTurnDiff({
      threadId: input.threadId,
      fromTurnCount: 0,
      toTurnCount: input.toTurnCount,
      ...(input.options ? { options: input.options } : {}),
    }).pipe(Effect.map((result): OrchestrationGetFullThreadDiffResult => result));

  return {
    getTurnDiff,
    getFullThreadDiff,
    getImplementationReviewPatch: ({ threadId, toTurnCount }) =>
      Effect.gen(function* () {
        const hash = createHash("sha256");
        const collector = createPatchCollector();
        yield* getTurnDiff({ threadId, toTurnCount, fromTurnCount: 0 }, (text) => {
          hash.update(text);
          collector.write(text);
        });
        const { patch, truncated, reason } = collector.finish();
        return {
          patchText: patch,
          truncated,
          truncationReason: reason,
          fullPatchHash: hash.digest("hex"),
        };
      }),
  } satisfies CheckpointDiffQueryShape;
});

export const CheckpointDiffQueryLive = Layer.effect(CheckpointDiffQuery, make);
