import { resolveThreadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import {
  checkpointRepositoriesWithRef,
  checkpointWorkspaceRepositories,
  nestedCheckpointPaths,
  pruneRepositoryCheckpointRefs,
  restoreCheckpointRepositories,
  scopedCheckpointRef,
} from "../checkpointing/checkpointRepositories.ts";
import { requireAttachmentOwner } from "../attachmentOwnership.ts";
import { makeQueueHolds } from "../nextTurnQueue/Layers/queueHolds.ts";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { CheckpointRef, CommandId, EventId, type OrchestrationEvent } from "@t3tools/contracts";
import { Cause, Effect, Exit, FileSystem, Option, Semaphore } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { CheckpointStore } from "../checkpointing/Services/CheckpointStore.ts";
import { checkpointRefForThreadTurn } from "../checkpointing/Utils.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { checkSessionAction } from "../provider/sessionCapabilities.ts";
import { withWorktreeLifecycleLock } from "../project/Layers/WorktreeLifecycleCoordinator.ts";
import { listWorkspaceRepositories } from "../project/discoverProjectRepositories.ts";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { GitCore } from "../git/Services/GitCore.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { clearAppContextDeliveries } from "../mcpApps/McpAppContext.ts";

type Request = Extract<
  OrchestrationEvent,
  { type: "thread.conversation-revert-requested" }
>["payload"];
interface Operation {
  operation_id: string;
  thread_id: string;
  target_message_id: string;
  target_turn_id: string | null;
  provider_session_id: string;
  mode: "conversation" | "conversation-and-files";
  state: string;
  relative_count: number;
  retained_count: number;
  boundary_json: string;
  error: string | null;
}
export interface RewindRunOptions {
  /**
   * True when the run comes from an explicit user request (rewind, Retry, Recheck).
   * Only such runs may re-send a rollback that read-back proved was never applied;
   * startup recovery only verifies.
   */
  readonly userInitiated?: boolean;
}

const MAX_REWIND_ERROR_LENGTH = 400;
const sameIds = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

/** Native identity is shared by preparation, confirmation and recovery. */
function nativeRewindSessionIdentity(cursor: unknown, fallback: string): string {
  if (cursor !== null && typeof cursor === "object" && !Array.isArray(cursor)) {
    const record = cursor as Record<string, unknown>;
    for (const key of ["resume", "threadId", "sessionFile"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) return value;
    }
  }
  return fallback;
}

/** Short, user-facing description of a rewind failure. The full cause is only logged. */
export const describeRewindFailure = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes("only supports paginated threads") ||
    message.includes("ephemeral threads do not support")
  )
    return "Codex can't rewind this conversation because of how its history is stored. Nothing was changed.";
  const unknownMethod = /unknown variant `([^`]+)`/.exec(message);
  if (unknownMethod)
    return `The installed provider CLI does not support ${unknownMethod[1]}. Update the CLI and retry.`;
  if (error instanceof Error && error.name === "TimeoutError")
    return "The rewind timed out before the provider confirmed it.";
  const firstLine = message.split("\n")[0]!.trim();
  return firstLine.length > MAX_REWIND_ERROR_LENGTH
    ? `${firstLine.slice(0, MAX_REWIND_ERROR_LENGTH - 1)}…`
    : firstLine;
};

const contains = (parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

/**
 * A rollback is only re-sent after read-back proves the provider history is
 * unchanged, and only on an explicit user request. Recovery verifies read-back
 * before doing anything else and never re-sends.
 */
export const makeConversationRewind = Effect.fnUntraced(function* (
  withCheckpointWorkspace?: <A, E, R>(
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  const queueHolds = makeQueueHolds(sql);
  const provider = yield* ProviderService;
  const checkpoints = yield* CheckpointStore;
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const git = yield* Effect.serviceOption(GitCore);
  const turns = yield* ProjectionTurnRepository;
  const engine = yield* OrchestrationEngineService;
  const fail = (message: string) => Effect.fail(new Error(message));
  const update = (id: string, state: string) =>
    sql`UPDATE rewind_operations SET state = ${state}, error = NULL, updated_at = ${new Date().toISOString()} WHERE operation_id = ${id}`;
  // Startup recovery and new requests share serialization, including no-Git rewinds.
  const gate = yield* Semaphore.make(1);
  const listHistory = (threadId: Request["threadId"]) =>
    turns
      .listByThreadId({ threadId })
      .pipe(
        Effect.map((rows) =>
          rows
            .filter((turn) => turn.turnId !== null)
            .toSorted((a, b) => a.requestedAt.localeCompare(b.requestedAt)),
        ),
      );
  const execute = (request: Request, options: RewindRunOptions) =>
    Effect.gen(function* () {
      const model = yield* engine.getReadModel();
      const thread = model.threads.find((thread) => thread.id === request.threadId);
      if (!thread) return yield* fail("The conversation no longer exists.");
      // Re-check against the routed session generation (instance and executable
      // version), not only the adapter-wide default for the provider kind.
      const sessionCapabilities = yield* provider
        .getSessionCapabilities(thread.id)
        .pipe(Effect.orElseSucceed(() => null));
      // A browser that saw an older generation is refused before anything changes.
      const rollbackRefusal = sessionCapabilities
        ? checkSessionAction({
            capabilities: sessionCapabilities,
            action: "rollback",
            expectedGeneration: request.expectedSessionGeneration,
          })
        : undefined;
      if (rollbackRefusal) return yield* fail(rollbackRefusal.message);
      const caps = thread.session?.providerName
        ? (yield* provider.getCapabilities(
            thread.session.providerName as import("@t3tools/contracts").ProviderKind,
          )).runtimeCapabilities
        : undefined;
      if (!caps?.conversationRollback || !caps.rollbackReadback)
        return yield* fail(
          "This provider cannot reliably rewind and verify its conversation history.",
        );
      const workspace = resolveThreadWorkspaceCwd({ thread, projects: model.projects });
      const project = model.projects.find((entry) => entry.id === thread.projectId);
      const requiresWorkspace = request.restoreFiles || caps.rollbackAffectsFiles;
      const discovered =
        requiresWorkspace &&
        workspace &&
        project &&
        !isScratchProject(project) &&
        Option.isSome(fileSystem)
          ? yield* listWorkspaceRepositories(project, workspace, Option.getOrUndefined(git)).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem.value),
            )
          : [];
      const scoped = checkpointWorkspaceRepositories(discovered);
      const repositories =
        discovered.length === 0 && workspace ? [{ relativePath: ".", path: workspace }] : scoped;
      const nativeFiles =
        request.restoreFiles &&
        thread.session?.providerName === "claudeAgent" &&
        !!workspace &&
        (!thread.worktreePath || scoped.length === 0) &&
        !(yield* checkpoints.isGitRepository(workspace));
      if (
        nativeFiles &&
        !sessionCapabilities?.actions.some(
          (action) => action.action === "fileCheckpointing" && action.supported,
        )
      )
        return yield* fail("Native file checkpointing is unavailable for this session.");
      const nativeFilesMayHaveChanged = () =>
        Effect.gen(function* () {
          if (!nativeFiles) return false;
          if (!provider.nativeOperations) return true;
          const record = (yield* provider.nativeOperations.list(thread.id)).find(
            (entry) => entry.operationId === `native-files:${request.operationId}`,
          );
          if (!record) return false;
          const result = record.result as { canRewind?: boolean; error?: string } | undefined;
          return (
            result?.canRewind === true ||
            ["dispatched", "running", "indeterminate", "completed", "cancelled"].includes(
              record.state,
            )
          );
        });
      if (requiresWorkspace && !workspace) return yield* fail("This rewind needs a workspace.");
      if (requiresWorkspace) {
        if (!thread.worktreePath && !nativeFiles)
          return yield* fail("File rollback requires an isolated worktree.");
        const cwd = yield* Effect.tryPromise(() => realpath(workspace!));
        const owners = model.threads
          .filter((other) => other.id !== thread.id && !other.deletedAt)
          .map((other) => resolveThreadWorkspaceCwd({ thread: other, projects: model.projects }));
        for (const session of yield* provider.listSessions())
          if (session.threadId !== thread.id && session.cwd) owners.push(session.cwd);
        for (const owner of owners) {
          if (!owner) continue;
          const other = yield* Effect.tryPromise(() => realpath(owner)).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          if (other && (contains(cwd, other) || contains(other, cwd)))
            return yield* fail(
              "File rollback requires a worktree isolated from other conversations.",
            );
        }
      }
      const perform = Effect.gen(function* () {
        let op =
          (yield* sql<Operation>`SELECT * FROM rewind_operations WHERE operation_id = ${request.operationId}`)[0];
        if (
          op &&
          (op.thread_id !== request.threadId ||
            op.target_message_id !== request.targetMessageId ||
            (op.mode === "conversation-and-files") !== request.restoreFiles)
        )
          return yield* fail("That rewind identifier belongs to a different request.");
        if (op?.state === "completed") {
          yield* sql`DELETE FROM rewind_requests WHERE operation_id = ${request.operationId}`;
          return;
        }
        // A prepared operation with an error already failed once. Leave the retry
        // (or cancel) to the user instead of re-sending it on every startup.
        if (op?.state === "prepared" && op.error !== null && !options.userInitiated) return;
        // Cancel deletes the operation and its request together. A Retry that was
        // queued behind the rewind gate must not recreate the operation afterwards.
        if (
          !op &&
          (yield* sql`SELECT 1 FROM rewind_requests WHERE operation_id = ${request.operationId}`)
            .length === 0
        )
          return;
        const snapshot = yield* provider.readThread(thread.id);
        const session = (yield* provider.listSessions()).find(
          (session) => session.threadId === thread.id,
        );
        // readThread may recover a session. Validate its actual workspace under
        // the lifecycle lock before preparing checkpoints or invoking rollback.
        if (requiresWorkspace) {
          if (!session?.cwd) return yield* fail("The provider workspace could not be verified.");
          const providerCwd = yield* Effect.tryPromise(() => realpath(session.cwd!));
          const worktreeCwd = yield* Effect.tryPromise(() => realpath(workspace!));
          if (providerCwd !== worktreeCwd)
            return yield* fail("The provider workspace differs from the worktree.");
        }
        const cursor = session?.resumeCursor as
          | {
              resume?: string;
              threadId?: string;
              sessionFile?: string;
              rewindSourceThreadId?: string;
            }
          | undefined;
        const identity = nativeRewindSessionIdentity(session?.resumeCursor, snapshot.threadId);
        const history = yield* listHistory(thread.id);
        // Checkpoint numbers are storage IDs. A later turn's placeholder can
        // reserve its ID before an earlier turn starts capturing.
        const fileCheckpointAt = (count: number) =>
          count === 0
            ? checkpointRefForThreadTurn(thread.id, 0)
            : (history[count - 1]?.checkpointRef ?? null);
        if (!op) {
          if (
            (yield* sql`SELECT operation_id FROM rewind_operations WHERE thread_id = ${thread.id} AND state <> 'completed'`)
              .length > 0
          )
            return yield* fail(
              "Another rewind of this conversation is still pending. Retry or cancel it first.",
            );
          const target = history.findIndex(
            (turn) => turn.pendingMessageId === request.targetMessageId,
          );
          if (target < 0)
            return yield* fail("The selected message has no verified provider turn boundary.");
          const relativeCount = history.length - target;
          if (relativeCount > snapshot.turns.length)
            return yield* fail("Provider history is incomplete; this rewind cannot be verified.");
          if (
            JSON.stringify(snapshot.turns.slice(-relativeCount).map((turn) => turn.id)) !==
            JSON.stringify(history.slice(target).map((turn) => turn.turnId))
          )
            return yield* fail("The selected turn history does not match the provider boundary.");
          const boundary = snapshot.turns
            .slice(0, snapshot.turns.length - relativeCount)
            .map((turn) => turn.id);
          const source = thread.messages.find((message) => message.id === request.targetMessageId);
          if (!source) return yield* fail("Load the selected prompt before rewinding.");
          const at = new Date().toISOString();
          const targetFileCheckpoint = fileCheckpointAt(target);
          if (
            request.restoreFiles &&
            !nativeFiles &&
            (targetFileCheckpoint === null ||
              (yield* checkpointRepositoriesWithRef(
                checkpoints,
                repositories,
                targetFileCheckpoint,
              )).length === 0)
          )
            return yield* fail(
              "The file checkpoint for this boundary is unavailable. Rewind while keeping files instead.",
            );
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO rewind_operations(operation_id, thread_id, target_message_id, target_turn_id, provider_session_id, mode, expected_revision, state, relative_count, retained_count, boundary_json, draft_json, created_at, updated_at)
          VALUES (${request.operationId}, ${thread.id}, ${source.id}, ${boundary.at(-1) ?? null}, ${identity}, ${request.restoreFiles ? "conversation-and-files" : "conversation"}, ${request.expectedRevision ?? model.snapshotSequence}, 'prepared', ${relativeCount}, ${target}, ${JSON.stringify(boundary)}, ${JSON.stringify({ text: source.text, attachments: source.attachments ?? [] })}, ${at}, ${at})`;
              for (const attachment of source.attachments ?? []) {
                yield* requireAttachmentOwner(
                  sql,
                  attachment.id,
                  "rewind_draft",
                  request.operationId,
                  at,
                );
                yield* sql`DELETE FROM attachment_owners WHERE attachment_id = ${attachment.id} AND owner_kind = 'message' AND owner_id = ${source.id}`;
              }
            }),
          );
          op =
            (yield* sql<Operation>`SELECT * FROM rewind_operations WHERE operation_id = ${request.operationId}`)[0]!;
        }
        const expected = JSON.parse(op.boundary_json) as string[];
        const verified = (ids: readonly string[]) =>
          JSON.stringify(ids) === JSON.stringify(expected);
        if (op.provider_session_id !== identity) {
          // A validated Codex fork and a zero-turn Claude rollback replace the
          // native identity. Recovery must prove the retained boundary before
          // adopting either replacement; a prepared operation sent nothing.
          const replacementAllowed =
            ((thread.session?.providerName === "codex" || thread.session?.providerName === "pi") &&
              cursor?.rewindSourceThreadId === op.provider_session_id) ||
            (thread.session?.providerName === "claudeAgent" &&
              op.retained_count === 0 &&
              expected.length === 0);
          if (
            !replacementAllowed ||
            op.state === "prepared" ||
            !verified(snapshot.turns.map((turn) => turn.id))
          ) {
            // Kept in its current state on purpose: from `reconciliation-required` this
            // check can never pass, so the thread would stay blocked with no Cancel. A
            // `prepared` rewind sent nothing, so Cancel only restores the prior state.
            yield* Effect.logWarning("rewind found a different provider session", {
              threadId: request.threadId,
              operationId: request.operationId,
              state: op.state,
              expectedSession: op.provider_session_id,
              actualSession: identity,
            });
            return yield* fail(
              "The provider session changed; verify the rewind before continuing.",
            );
          }
          yield* sql`UPDATE rewind_operations SET provider_session_id = ${identity} WHERE operation_id = ${op.operation_id}`;
          op = { ...op, provider_session_id: identity };
        }
        const keepFilesRef = CheckpointRef.makeUnsafe(`refs/f5/rewind/${request.operationId}`);
        // The thread stays blocked while a rewind is open, so the projection still
        // holds the turns being dropped. Prepare proved they equal the provider tail.
        const removed = history
          .slice(op.retained_count)
          .flatMap((turn) => (turn.turnId === null ? [] : [turn.turnId as string]));
        const original = removed.length === op.relative_count ? [...expected, ...removed] : null;
        // True only when the provider history is exactly what it was before the rewind.
        const untouched = (ids: readonly string[]) => original !== null && sameIds(ids, original);
        const currentIds = snapshot.turns.map((turn) => turn.id as string);
        let state = op.state;
        if (
          (state === "provider-pending" || state === "reconciliation-required") &&
          untouched(currentIds)
        ) {
          if (yield* nativeFilesMayHaveChanged())
            return yield* fail(
              "Files may already have been restored; conversation rewind is unconfirmed. Inspect and acknowledge the native outcome before cancelling; file rewind will not be repeated.",
            );
          // The read-back taken at the start of this run proves the rollback never
          // took effect, so the operation is as safe to retry as a prepared one.
          if (!options.userInitiated) {
            // Recovery only records the finding; re-sending is left to the user. The
            // queue says the rewind is waiting on them, not that it is still running.
            const parked =
              "The provider did not apply this rewind, so nothing was changed. Retry or cancel it.";
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE rewind_operations SET state = 'prepared', error = ${parked}, updated_at = ${new Date().toISOString()} WHERE operation_id = ${op!.operation_id}`;
                yield* queueHolds.placeHold({
                  threadId: request.threadId,
                  kind: "rewind",
                  actor: "rewind",
                  reasonCode: "reconciliation_required",
                  token: request.operationId,
                  detail: parked,
                });
              }),
            );
            return;
          }
          yield* update(op.operation_id, "prepared");
          state = "prepared";
        }
        if (state === "prepared" && !verified(currentIds)) {
          if (!untouched(currentIds)) {
            // Stays `prepared` on purpose: this history can never verify, so in
            // `reconciliation-required` the thread would stay blocked with no Cancel.
            // Nothing was sent, so Cancel only restores the pre-rewind state; the
            // divergence predates the rewind. Keep the evidence in the log.
            yield* Effect.logWarning("rewind found provider history changed after prepare", {
              threadId: request.threadId,
              operationId: request.operationId,
              providerTurnIds: currentIds,
              expectedTurnIds: original,
            });
            return yield* fail(
              "The provider history changed after this rewind was prepared. Cancel the rewind and start it again.",
            );
          }
          const captureKeepFiles = caps.rollbackAffectsFiles && !request.restoreFiles;
          if (captureKeepFiles)
            yield* Effect.forEach(
              repositories,
              (repository) =>
                checkpoints.captureCheckpoint({
                  cwd: repository.path,
                  checkpointRef: scopedCheckpointRef(keepFilesRef, repository),
                  excludePaths: nestedCheckpointPaths(repository, repositories, "capture"),
                }),
              { concurrency: 4, discard: true },
            );
          // Persist before the external call. A process death here requires readback,
          // even when the provider never received the rollback. The conditional claim
          // also loses cleanly against a concurrent cancel.
          const claimed =
            yield* sql`UPDATE rewind_operations SET state = 'provider-pending', error = NULL, updated_at = ${new Date().toISOString()} WHERE operation_id = ${op.operation_id} AND state = 'prepared' RETURNING operation_id`;
          if (claimed.length === 0) {
            // The user cancelled while this run was preparing. Cancel already restored
            // the queue and released the thread, so this is not a failure.
            if (captureKeepFiles)
              yield* pruneRepositoryCheckpointRefs(checkpoints, repositories, [keepFilesRef]);
            return;
          }
          state = "provider-pending";
          const conversation = provider
            .rollbackConversation({
              threadId: thread.id,
              numTurns: op.relative_count,
              ...(removed[0] !== undefined ? { beforeTurnId: removed[0] } : {}),
            })
            .pipe(
              // The removed turns may have carried app state: the next turn sends it again.
              Effect.tap(() =>
                clearAppContextDeliveries(thread.id).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.ignore,
                ),
              ),
            );
          const attempt = yield* Effect.exit(
            nativeFiles
              ? Effect.gen(function* () {
                  const native = provider.nativeOperations;
                  if (!native?.executeWithApply || !sessionCapabilities)
                    return yield* fail("Native file rewind is unavailable.");
                  const record = yield* native.executeWithApply(
                    {
                      threadId: thread.id,
                      operationId: `native-files:${request.operationId}`,
                      generation: sessionCapabilities.generation,
                      command: { kind: "revertFiles", userMessageId: removed[0]! },
                    },
                    () => conversation,
                  );
                  if (record.state !== "completed" || record.staleGeneration)
                    return yield* fail(
                      record.error ??
                        "Native file rewind needs reconciliation; files or conversation may already have changed.",
                    );
                  const result = record.result as
                    | { skippedLinks?: number; skippedForFailedBackup?: number }
                    | undefined;
                  // Real rewinds include failed backups in skippedLinks. Preview counts are separate.
                  const unsafeLinks = Math.max(
                    0,
                    (result?.skippedLinks ?? 0) - (result?.skippedForFailedBackup ?? 0),
                  );
                  if (result?.skippedLinks || result?.skippedForFailedBackup)
                    yield* engine.dispatch({
                      type: "thread.activity.append",
                      commandId: CommandId.makeUnsafe(
                        `native-files-warning:${request.operationId}`,
                      ),
                      threadId: thread.id,
                      activity: {
                        id: EventId.makeUnsafe(`native-files-warning:${request.operationId}`),
                        kind: "native.files.warning",
                        tone: "info",
                        summary: [
                          unsafeLinks
                            ? `Native file rewind skipped ${unsafeLinks} unsafe file link${unsafeLinks === 1 ? "" : "s"}.`
                            : "",
                          result.skippedForFailedBackup
                            ? `Native file rewind skipped ${result.skippedForFailedBackup} file${result.skippedForFailedBackup === 1 ? "" : "s"} because backup failed.`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" "),
                        payload: {
                          skippedLinks: result.skippedLinks,
                          skippedForFailedBackup: result.skippedForFailedBackup,
                        },
                        turnId: null,
                        createdAt: new Date().toISOString(),
                      },
                      createdAt: new Date().toISOString(),
                    });
                })
              : conversation,
          );
          if (Exit.isFailure(attempt)) {
            // A rejected request usually changed nothing. Prove it before marking the
            // operation retryable; anything else still needs reconciliation.
            const readback = yield* Effect.exit(provider.readThread(thread.id));
            if (
              Exit.isSuccess(readback) &&
              untouched(readback.value.turns.map((turn) => turn.id as string)) &&
              !(yield* nativeFilesMayHaveChanged())
            )
              yield* update(op.operation_id, "prepared");
            return yield* Effect.failCause(attempt.cause);
          }
        }
        if (
          state === "prepared" ||
          state === "provider-pending" ||
          state === "reconciliation-required"
        ) {
          const after = yield* provider.readThread(thread.id);
          if (!verified(after.turns.map((turn) => turn.id)))
            return yield* fail(
              "The provider rewind boundary could not be verified. No rollback will be replayed automatically.",
            );
          const confirmedSession = (yield* provider.listSessions()).find(
            (session) => session.threadId === thread.id,
          );
          const confirmedIdentity = nativeRewindSessionIdentity(
            confirmedSession?.resumeCursor,
            after.threadId,
          );
          yield* sql`UPDATE rewind_operations SET provider_session_id = ${confirmedIdentity}, state = 'provider-confirmed', error = NULL, updated_at = ${new Date().toISOString()} WHERE operation_id = ${op.operation_id}`;
        }
        if (state !== "files-confirmed") {
          if (!nativeFiles && (request.restoreFiles || caps.rollbackAffectsFiles)) {
            const ref = request.restoreFiles ? fileCheckpointAt(op.retained_count) : keepFilesRef;
            if (ref === null) return yield* fail("The rewind file checkpoint is unavailable.");
            const restore = yield* restoreCheckpointRepositories(checkpoints, repositories, ref);
            if (!restore.restored) return yield* fail("The rewind file checkpoint is unavailable.");
            if (restore.skipped.length > 0) {
              const createdAt = new Date().toISOString();
              yield* engine.dispatch({
                type: "thread.activity.append",
                threadId: thread.id,
                commandId: CommandId.makeUnsafe(
                  "rewind-skipped-repositories:" + request.operationId,
                ),
                activity: {
                  id: EventId.makeUnsafe(randomUUID()),
                  tone: "info",
                  kind: "conversation.rewind.skipped-repositories",
                  summary: "Some repositories had no checkpoint and kept their files.",
                  payload: { repositories: restore.skipped.map((entry) => entry.relativePath) },
                  turnId: null,
                  createdAt,
                },
                createdAt,
              });
            }
          }
          yield* update(op.operation_id, "files-confirmed");
        }
        const retainedTurns = (yield* listHistory(thread.id)).slice(0, op.retained_count);
        yield* engine.dispatch({
          type: "thread.revert.complete",
          operationId: request.operationId,
          commandId: CommandId.makeUnsafe(`rewind-complete:${request.operationId}`),
          threadId: thread.id,
          turnCount: op.retained_count,
          retainedTurnIds: retainedTurns.flatMap((turn) =>
            turn.turnId === null ? [] : [turn.turnId],
          ),
          retainedMessageIds: retainedTurns.flatMap((turn) => [
            ...(turn.pendingMessageId ? [turn.pendingMessageId] : []),
            ...(turn.assistantMessageId ? [turn.assistantMessageId] : []),
          ]),
          createdAt: new Date().toISOString(),
        });
        yield* sql`DELETE FROM rewind_requests WHERE operation_id = ${request.operationId}`;
        const retainedIds = new Set(retainedTurns.map((turn) => turn.turnId));
        const stale = thread.checkpoints
          .filter((checkpoint) => !retainedIds.has(checkpoint.turnId))
          .map((checkpoint) => checkpoint.checkpointRef);
        if (workspace && stale.length)
          yield* pruneRepositoryCheckpointRefs(checkpoints, repositories, stale);
        if (workspace && caps.rollbackAffectsFiles && !request.restoreFiles)
          yield* pruneRepositoryCheckpointRefs(checkpoints, repositories, [keepFilesRef]);
      });
      if (requiresWorkspace) {
        const locked = withWorktreeLifecycleLock(workspace!, perform);
        yield* withCheckpointWorkspace ? withCheckpointWorkspace(workspace!, locked) : locked;
      } else {
        yield* perform;
      }
    }).pipe(
      Effect.timeout("30 seconds"),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause);
          const detail = describeRewindFailure(cause);
          const failedAt = new Date().toISOString();
          yield* sql`UPDATE rewind_operations SET state = CASE WHEN state = 'prepared' THEN 'prepared' ELSE 'reconciliation-required' END, error = ${detail}, updated_at = ${failedAt} WHERE operation_id = ${request.operationId} AND thread_id = ${request.threadId} AND target_message_id = ${request.targetMessageId} AND state <> 'completed'`;
          const op =
            (yield* sql<Operation>`SELECT * FROM rewind_operations WHERE operation_id = ${request.operationId}`)[0];
          if (!op) {
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* queueHolds.releaseHold({
                  threadId: request.threadId,
                  kind: "rewind",
                  actor: "rewind",
                  onlyIfReason: "reconciliation_required",
                  onlyIfToken: request.operationId,
                });
                yield* sql`DELETE FROM rewind_requests WHERE operation_id = ${request.operationId}`;
              }),
            );
          } else if (op.state !== "completed") {
            yield* queueHolds.placeHold({
              threadId: request.threadId,
              kind: "rewind",
              actor: "rewind",
              reasonCode: "reconciliation_required",
              token: request.operationId,
              detail,
            });
          }
          // Unique per attempt so every Retry/Recheck surfaces its own result.
          const failureId = `rewind-failed:${request.operationId}:${op?.state ?? "preflight"}:${randomUUID()}`;
          yield* engine
            .dispatch({
              type: "thread.activity.append",
              commandId: CommandId.makeUnsafe(failureId),
              threadId: request.threadId,
              activity: {
                id: EventId.makeUnsafe(failureId),
                kind: "conversation.rewind.failed",
                tone: "error",
                summary: op
                  ? op.state === "prepared"
                    ? "Conversation rewind preparation failed; retry is safe"
                    : "Conversation rewind requires reconciliation"
                  : "Conversation rewind could not start",
                // The operation fields let clients tie the failure to its rewind
                // (and hide it once resolved) and offer a keep-files retry.
                payload: {
                  detail,
                  operationId: request.operationId,
                  targetMessageId: request.targetMessageId,
                  restoreFiles: request.restoreFiles,
                  stage: op ? op.state : "preflight",
                },
                turnId: null,
                createdAt: new Date().toISOString(),
              },
              createdAt: new Date().toISOString(),
            })
            .pipe(
              Effect.catchCause((activityCause) =>
                Cause.hasInterruptsOnly(activityCause)
                  ? Effect.failCause(activityCause)
                  : Effect.logError("Could not publish conversation rewind failure", {
                      threadId: request.threadId,
                      operationId: request.operationId,
                      cause: Cause.pretty(activityCause),
                    }),
              ),
            );
          if (!op) {
            yield* Effect.logError("Conversation rewind preflight failed", {
              threadId: request.threadId,
              detail,
              cause: Cause.pretty(cause),
            });
            return;
          }
          if (op.state === "completed")
            yield* sql`DELETE FROM rewind_requests WHERE operation_id = ${request.operationId}`;
          if (op?.state === "completed") {
            yield* Effect.logWarning("Rewind completed; checkpoint cleanup failed", {
              detail,
              cause: Cause.pretty(cause),
            });
            return;
          }
          yield* Effect.logError("conversation rewind requires attention", {
            threadId: request.threadId,
            operationId: request.operationId,
            state: op.state,
            detail,
            cause: Cause.pretty(cause),
          });
        }),
      ),
    );
  const run = (request: Request, options: RewindRunOptions = { userInitiated: true }) =>
    gate.withPermit(execute(request, options));
  const recover = Effect.gen(function* () {
    const requests = yield* sql<{
      readonly payload: string;
    }>`SELECT payload_json AS payload FROM rewind_requests ORDER BY created_at`;
    for (const request of requests)
      yield* run(JSON.parse(request.payload) as Request, { userInitiated: false });
  });
  return { run, recover };
});
