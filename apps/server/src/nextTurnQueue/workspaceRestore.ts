import type { CommandId, NextTurnQueueItem, ThreadId } from "@t3tools/contracts";
import { Effect, type Scope } from "effect";
import type { NextTurnQueueStoreShape } from "./Services/NextTurnQueueStore.ts";
import { WorkspaceRestoreCancelledError } from "./Services/NextTurnQueueDispatcher.ts";

export function makeWorkspaceRestore({
  store,
  sourceScope,
  publishChanged,
  notify,
}: {
  readonly store: NextTurnQueueStoreShape;
  readonly sourceScope: Scope.Scope;
  readonly publishChanged: (id: ThreadId) => Effect.Effect<void>;
  readonly notify: (id: ThreadId) => Effect.Effect<void>;
}) {
  let workspaceRestorer: ((threadId: ThreadId) => Effect.Effect<boolean, Error>) | null = null;
  const restoringThreads = new Set<ThreadId>();
  const restoredFor = new Map<ThreadId, CommandId>();

  const startWorkspaceRestore = (item: NextTurnQueueItem) =>
    Effect.gen(function* () {
      const threadId = item.threadId;
      const restore = workspaceRestorer;
      if (
        restore === null ||
        restoringThreads.has(threadId) ||
        restoredFor.get(threadId) === item.command.commandId
      )
        return;
      restoringThreads.add(threadId);
      yield* Effect.gen(function* () {
        // Someone may have removed the message or released the queue since the
        // pause: restore only for the message that is still waiting on it.
        const held = yield* store.listByThread(threadId).pipe(Effect.orElseSucceed(() => null));
        if (
          held === null ||
          !held.state.holds.some((hold) => hold.reasonCode === "worktree_missing") ||
          held.items.find((candidate) => candidate.status !== "failed")?.itemId !== item.itemId
        )
          return;
        // The message's one automatic restore is spent only once it really runs.
        restoredFor.set(threadId, item.command.commandId);
        yield* restore(threadId).pipe(
          // A restore the user cancelled is not started again.
          Effect.retry({
            times: 1,
            while: (error) => !(error instanceof WorkspaceRestoreCancelledError),
          }),
          Effect.catch((error) =>
            // Keep the pause, with the reason the status reports.
            store.listByThread(threadId).pipe(
              Effect.flatMap(({ state }) =>
                state.holds.some((hold) => hold.reasonCode === "worktree_missing")
                  ? store.placeHold({
                      threadId,
                      kind: "workspace",
                      actor: "workspace-restore",
                      reasonCode: "worktree_missing",
                      detail: error.message,
                      expectedRevision: state.revision,
                    })
                  : Effect.void,
              ),
              Effect.ignore,
            ),
          ),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => restoringThreads.delete(threadId)).pipe(
            Effect.andThen(publishChanged(threadId)),
            Effect.andThen(notify(threadId)),
            Effect.ignore,
          ),
        ),
        Effect.forkIn(sourceScope),
      );
    });

  return {
    start: startWorkspaceRestore,
    isRestoring: (id: ThreadId) => restoringThreads.has(id),
    forget: (id: ThreadId) => restoredFor.delete(id),
    register: (restore: NonNullable<typeof workspaceRestorer>) =>
      Effect.sync(() => {
        workspaceRestorer = restore;
      }),
  };
}
