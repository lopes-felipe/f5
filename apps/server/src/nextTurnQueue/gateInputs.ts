import type { ThreadId } from "@t3tools/contracts";
import { Effect, Option } from "effect";
import type { ProjectionThreadRepositoryShape } from "../persistence/Services/ProjectionThreads.ts";
import type { ProjectionThreadSessionRepositoryShape } from "../persistence/Services/ProjectionThreadSessions.ts";
import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";

export function readQueueLifecycle(
  threadId: ThreadId,
  repositories: {
    readonly threads: ProjectionThreadRepositoryShape;
    readonly sessions: ProjectionThreadSessionRepositoryShape;
    readonly turns: ProjectionTurnRepositoryShape;
  },
) {
  const { threads, sessions, turns } = repositories;
  return Effect.all(
    {
      thread: threads.getById({ threadId }).pipe(Effect.map(Option.getOrNull)),
      session: sessions.getByThreadId({ threadId }).pipe(Effect.map(Option.getOrNull)),
      pendingTurnStart: turns
        .getPendingTurnStartByThreadId({ threadId })
        .pipe(Effect.map(Option.getOrNull)),
      runningTurn: turns
        .getLatestRunningByThreadId({ threadId })
        .pipe(Effect.map(Option.getOrNull)),
      terminalTurn: turns
        .getLatestTerminalByThreadId({ threadId })
        .pipe(Effect.map(Option.getOrNull)),
    },
    { concurrency: 4 },
  );
}
