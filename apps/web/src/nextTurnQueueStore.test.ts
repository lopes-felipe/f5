import { CommandId, MessageId, ThreadId, type NextTurnQueueSnapshot } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vitest";

import { getNextTurnQueueScheduledResumeAt, useNextTurnQueueStore } from "./nextTurnQueueStore";

const threadId = ThreadId.makeUnsafe("queue-store-thread");

function snapshot(
  revision: number,
  overrides: Partial<NextTurnQueueSnapshot> = {},
): NextTurnQueueSnapshot {
  return {
    threadId,
    items: [],
    revision,
    paused: false,
    holds: [],
    wait: { reasonCode: "active_turn", detail: null, retryAt: null },
    maxItems: 20,
    quarantinedCount: 0,
    ...overrides,
  };
}

beforeEach(() => {
  useNextTurnQueueStore.setState({ byThreadId: {}, summary: { threads: [] } });
});

describe("nextTurnQueueStore", () => {
  it("accepts same-revision snapshots when gate state changed", () => {
    const store = useNextTurnQueueStore.getState();
    store.applySnapshot(snapshot(4));
    store.applySnapshot(
      snapshot(4, {
        paused: true,
        holds: [
          {
            kind: "delivery",
            reasonCode: "delivery_ambiguous",
            detail: "The provider outcome is unknown.",
            actor: "test",
            since: "2026-01-01T00:00:00.000Z",
            actions: [],
          },
        ],
        wait: null,
      }),
    );

    expect(useNextTurnQueueStore.getState().byThreadId[threadId]?.snapshot).toEqual(
      expect.objectContaining({
        revision: 4,
        paused: true,
        holds: [expect.objectContaining({ reasonCode: "delivery_ambiguous" })],
      }),
    );
  });

  it("rejects lower revisions and invalidates cached snapshots on reconnect", () => {
    const store = useNextTurnQueueStore.getState();
    store.applySnapshot(
      snapshot(7, { wait: { reasonCode: "turn_starting", detail: null, retryAt: null } }),
    );
    store.applySnapshot(
      snapshot(6, { wait: { reasonCode: "worktree_setup", detail: null, retryAt: null } }),
    );
    expect(useNextTurnQueueStore.getState().byThreadId[threadId]?.snapshot?.wait?.reasonCode).toBe(
      "turn_starting",
    );

    useNextTurnQueueStore.getState().invalidateSnapshots();
    const invalidated = useNextTurnQueueStore.getState().byThreadId[threadId];
    expect(invalidated?.snapshot).toBeNull();
    expect(invalidated?.hydrated).toBe(false);
  });
});

describe("scheduled usage resume indicator", () => {
  it("uses the summary until a local snapshot is available", () => {
    const store = useNextTurnQueueStore.getState();
    store.applySummary({
      threads: [
        {
          threadId,
          queuedCount: 1,
          dispatchingCount: 0,
          failedCount: 0,
          holdReasons: [],
          paused: false,
          scheduledResumeAt: "2026-10-08T12:01:00.000Z",
        },
      ],
    });
    expect(getNextTurnQueueScheduledResumeAt(useNextTurnQueueStore.getState(), threadId)).toBe(
      "2026-10-08T12:01:00.000Z",
    );
    store.applySnapshot(snapshot(10));
    expect(
      getNextTurnQueueScheduledResumeAt(useNextTurnQueueStore.getState(), threadId),
    ).toBeNull();
  });

  it("shows only a queued recovery from the local snapshot", () => {
    const recovery = {
      itemId: CommandId.makeUnsafe("resume"),
      threadId,
      submissionId: CommandId.makeUnsafe("submission"),
      position: 0,
      status: "queued" as const,
      command: {
        type: "thread.turn.start" as const,
        commandId: CommandId.makeUnsafe("command"),
        threadId,
        message: {
          messageId: MessageId.makeUnsafe("message"),
          role: "user" as const,
          text: "continue",
          attachments: [],
        },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt: "2026-10-08T12:00:00.000Z",
      },
      attemptCount: 0,
      notBefore: "2026-10-08T12:01:00.000Z",
      scheduleReason: "usage_limit_reset" as const,
      dispatchStartedAt: null,
      lastErrorCode: null,
      lastErrorDetail: null,
      createdAt: "2026-10-08T12:00:00.000Z",
      updatedAt: "2026-10-08T12:00:00.000Z",
    };
    const store = useNextTurnQueueStore.getState();
    store.applySnapshot(snapshot(20, { items: [recovery] }));
    expect(getNextTurnQueueScheduledResumeAt(useNextTurnQueueStore.getState(), threadId)).toBe(
      recovery.notBefore,
    );
    store.applySnapshot(snapshot(21, { items: [{ ...recovery, status: "dispatching" }] }));
    expect(
      getNextTurnQueueScheduledResumeAt(useNextTurnQueueStore.getState(), threadId),
    ).toBeNull();
    store.applySnapshot(snapshot(22, { items: [{ ...recovery, status: "failed" }] }));
    expect(
      getNextTurnQueueScheduledResumeAt(useNextTurnQueueStore.getState(), threadId),
    ).toBeNull();
    store.applySnapshot(snapshot(23, { items: [recovery], paused: true }));
    expect(
      getNextTurnQueueScheduledResumeAt(useNextTurnQueueStore.getState(), threadId),
    ).toBeNull();
  });

  it("does not show the summary clock for a paused queue", () => {
    useNextTurnQueueStore.setState({
      byThreadId: {},
      summary: {
        threads: [
          {
            threadId,
            queuedCount: 1,
            dispatchingCount: 0,
            failedCount: 0,
            holdReasons: [],
            paused: true,
            scheduledResumeAt: "2026-10-08T12:01:00.000Z",
          },
        ],
      },
    });
    expect(
      getNextTurnQueueScheduledResumeAt(useNextTurnQueueStore.getState(), threadId),
    ).toBeNull();
  });

  it("keeps an edit draft until its item leaves the queue", () => {
    const itemId = CommandId.makeUnsafe("draft-item");
    const item = {
      itemId,
      threadId,
      submissionId: CommandId.makeUnsafe("draft-submission"),
      position: 0,
      status: "queued" as const,
      command: {
        type: "thread.turn.start" as const,
        commandId: CommandId.makeUnsafe("draft-command"),
        threadId,
        message: {
          messageId: MessageId.makeUnsafe("draft-message"),
          role: "user" as const,
          text: "original",
          attachments: [],
        },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt: "2026-10-08T12:00:00.000Z",
      },
      attemptCount: 0,
      notBefore: null,
      dispatchStartedAt: null,
      lastErrorCode: null,
      lastErrorDetail: null,
      createdAt: "2026-10-08T12:00:00.000Z",
      updatedAt: "2026-10-08T12:00:00.000Z",
    };
    const draft = {
      text: "edited",
      model: "",
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    };
    const store = useNextTurnQueueStore.getState();
    store.applySnapshot(snapshot(1, { items: [item] }));
    store.setEditDraft(threadId, itemId, draft);

    store.invalidateSnapshots();
    store.applySnapshot(snapshot(2, { items: [item], paused: true }));
    expect(useNextTurnQueueStore.getState().byThreadId[threadId]?.editDrafts[itemId]).toEqual(
      draft,
    );

    store.applySnapshot(snapshot(3, { items: [] }));
    expect(useNextTurnQueueStore.getState().byThreadId[threadId]?.editDrafts).toEqual({});
  });
});
