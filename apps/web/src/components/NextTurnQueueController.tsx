import { useEffect } from "react";

import { readNativeApi } from "~/nativeApi";
import { useNextTurnQueueStore } from "~/nextTurnQueueStore";
import { useWsConnectionState } from "~/wsConnectionState";
import { describeQueueReason } from "./chat/NextTurnQueuePanel.logic";
import { notify, threadFailureNotificationKey } from "../notificationCenter/notify";
import { useStore } from "../store";

export function NextTurnQueueController() {
  const connection = useWsConnectionState();

  useEffect(() => {
    const api = readNativeApi();
    const queueApi = api?.nextTurnQueue;
    if (!queueApi) return;
    const store = useNextTurnQueueStore.getState();
    if (connection.phase === "connected") store.invalidateSnapshots();
    const unsubscribeUpdated = queueApi.onUpdated((snapshot) => {
      useNextTurnQueueStore.getState().applySnapshot(snapshot);
    });
    const unsubscribeSummary = queueApi.onSummaryUpdated((summary) => {
      useNextTurnQueueStore.getState().applySummary(summary);
    });
    const unsubscribeHolds = queueApi.onHoldPlaced?.((event) => {
      const id = `queue:${event.threadId}:${event.id}:${event.at}`;
      const detail = describeQueueReason(event.reasonCode, event.detail);
      const failureKey =
        event.reasonCode === "turn_failed"
          ? threadFailureNotificationKey(
              useStore.getState().threads.find((thread) => thread.id === event.threadId),
            )
          : undefined;
      notify({
        id,
        dedupeKey: id,
        ...(failureKey ? { failureKey } : {}),
        source: "queue",
        severity: "attention",
        title: "Next turns paused",
        ...(detail ? { detail } : {}),
        threadId: event.threadId,
        target: { kind: "thread", threadId: event.threadId },
      });
    });
    if (connection.phase === "connected") {
      // Maintenance, not a user action: yield ordinary slots to interactive reads.
      void queueApi
        .summary({ priority: "background" })
        .then((summary) => useNextTurnQueueStore.getState().applySummary(summary))
        .catch((error: unknown) => {
          console.error("Failed to synchronize the queued-turn summary", error);
        });
    }
    const interval = window.setInterval(() => {
      useNextTurnQueueStore.getState().expireStaleOptimistic();
    }, 1_000);
    store.expireStaleOptimistic();
    return () => {
      window.clearInterval(interval);
      unsubscribeUpdated();
      unsubscribeSummary();
      unsubscribeHolds?.();
    };
  }, [connection.connectedAt, connection.phase]);

  return null;
}
