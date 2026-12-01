import { QueueResumableHoldReason, type ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { readNativeApi } from "../../nativeApi";
import { useNextTurnQueueStore } from "../../nextTurnQueueStore";
import { describeQueueReason } from "../chat/NextTurnQueuePanel.logic";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

export function HomeQueuedTurns({
  threads,
  openThread,
}: {
  readonly threads: ReadonlyArray<{ readonly id: ThreadId; readonly title: string }>;
  readonly openThread: (threadId: ThreadId) => void;
}) {
  const rows = useNextTurnQueueStore((state) => state.summary.threads);
  const [busy, setBusy] = useState(false);
  if (!rows.length) return null;
  const userPaused = rows.filter((row) => row.holdReasons.includes("manual_pause"));
  const titles = new Map(threads.map((thread) => [thread.id, thread.title]));

  const resumeThreads = async (ids: ReadonlyArray<ThreadId>, userOnly: boolean) => {
    const api = readNativeApi();
    if (!api) return;
    setBusy(true);
    const failures: string[] = [];
    try {
      for (const threadId of ids) {
        try {
          const snapshot = await api.nextTurnQueue.list({ threadId });
          const resumed = await api.nextTurnQueue.setPaused({
            threadId,
            paused: false,
            expectedRevision: snapshot.revision,
            ...(userOnly ? { userOnly: true } : {}),
          });
          useNextTurnQueueStore.getState().applySnapshot(resumed);
          if (!userOnly && resumed.holds.length > 0)
            toastManager.add({
              title: "Queue still held",
              type: "info",
              description: resumed.holds
                .map((hold) => describeQueueReason(hold.reasonCode, hold.detail))
                .join(" "),
            });
        } catch (error) {
          failures.push(
            `${titles.get(threadId) ?? "Conversation"} — ${error instanceof Error ? error.message : "Could not resume the queue."}`,
          );
        }
      }
    } finally {
      setBusy(false);
    }
    if (failures.length > 0)
      toastManager.add({
        title:
          failures.length === 1
            ? "One queue could not be resumed"
            : `${failures.length} queues could not be resumed`,
        description: failures.join("\n"),
        type: "error",
      });
  };

  return (
    <section
      id="queued-turns"
      aria-labelledby="queued-turns-heading"
      tabIndex={-1}
      className="rounded-lg border p-3"
    >
      <header className="flex items-center justify-between gap-2">
        <h2 id="queued-turns-heading" className="text-sm font-medium">
          Queued turns
        </h2>
        {userPaused.length > 0 && (
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void resumeThreads(
                userPaused.map((row) => row.threadId),
                true,
              )
            }
          >
            Resume user-paused
          </Button>
        )}
      </header>
      <ul className="mt-1 max-h-56 divide-y overflow-auto">
        {rows.map((row) => {
          const count = row.queuedCount + row.dispatchingCount + row.failedCount;
          return (
            <li key={row.threadId} className="flex items-center gap-2 py-1.5 text-xs">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{titles.get(row.threadId) ?? "Conversation"}</p>
                <p className="text-muted-foreground">
                  {count > 0 ? `${count} queued` : "No queued turns"}
                  {count === 0 && row.holdReasons.includes("manual_pause")
                    ? " · Paused for new turns"
                    : row.holdReasons[0]
                      ? ` · ${describeQueueReason(row.holdReasons[0])}`
                      : ""}
                </p>
              </div>
              <Button size="xs" variant="ghost" onClick={() => openThread(row.threadId)}>
                Open
              </Button>
              {QueueResumableHoldReason.literals.some((reason) =>
                row.holdReasons.includes(reason),
              ) && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void resumeThreads([row.threadId], false)}
                >
                  Resume
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
