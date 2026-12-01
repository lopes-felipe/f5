import type { ThreadId } from "@t3tools/contracts";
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
    try {
      for (const threadId of ids) {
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
      }
    } catch (error) {
      toastManager.add({
        title: error instanceof Error ? error.message : "Could not resume the queue.",
        type: "error",
      });
    } finally {
      setBusy(false);
    }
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
                  {count} queued
                  {row.holdReasons[0] ? ` · ${describeQueueReason(row.holdReasons[0])}` : ""}
                </p>
              </div>
              <Button size="xs" variant="ghost" onClick={() => openThread(row.threadId)}>
                Open
              </Button>
              {row.paused && (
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
