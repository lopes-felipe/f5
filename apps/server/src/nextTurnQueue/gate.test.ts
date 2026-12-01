import { describe, expect, it } from "vitest";

import { resolveNextTurnQueueGate } from "./gate.ts";

const now = "2026-01-01T00:10:00.000Z";
const item = {
  itemId: "item-1",
  threadId: "thread-1",
  submissionId: "submission-1",
  position: 0,
  status: "queued",
  command: {} as never,
  attemptCount: 0,
  notBefore: null,
  dispatchStartedAt: null,
  lastErrorCode: null,
  lastErrorDetail: null,
  createdAt: now,
  updatedAt: now,
};
const state = {
  threadId: "thread-1",
  paused: false,
  pauseReasonCode: null,
  pauseDetail: null,
  holds: [],
  acknowledgedFailedTurnId: null,
  acknowledgedSessionFailureKey: null,
  interruptSuppressionCommandId: null,
  worktreeBlockToken: null,
  revision: 1,
  updatedAt: now,
};
const thread = {
  threadId: "thread-1",
  archivedAt: null,
  deletedAt: null,
  worktreePath: null,
};

function gate(overrides: Record<string, unknown> = {}) {
  return resolveNextTurnQueueGate({
    item,
    state,
    thread,
    session: null,
    pendingTurnStart: null,
    runningTurn: null,
    terminalTurn: null,
    hasDispatchingItem: false,
    automaticCompaction: false,
    worktreeExists: null,
    nowMs: Date.parse(now),
    ...overrides,
  } as never);
}

describe("resolveNextTurnQueueGate", () => {
  it("holds the head until its send condition is met", () => {
    const at = "2026-01-01T00:12:00.000Z";
    expect(gate({ item: { ...item, sendCondition: { kind: "at", at } } })).toEqual({
      kind: "wait",
      reasonCode: "scheduled_send",
      retryAfterMs: 120_000,
    });
    expect(gate({ item: { ...item, sendCondition: { kind: "at", at: now } } })).toEqual({
      kind: "ready",
    });
    expect(gate({ item: { ...item, sendCondition: { kind: "manual_release" } } })).toEqual({
      kind: "wait",
      reasonCode: "item_held",
    });
    const conditional = { ...item, sendCondition: { kind: "if_previous_succeeded" } };
    expect(gate({ item: conditional, terminalTurn: { state: "error", turnId: "failed" } })).toEqual(
      {
        kind: "hold",
        holdKind: "item",
        reasonCode: "condition_unmet",
        turnId: "failed",
      },
    );
    expect(
      gate({ item: conditional, terminalTurn: { state: "completed", turnId: "succeeded" } }),
    ).toEqual({
      kind: "ready",
    });
  });
  it("allows only the recovery that owns the current failed turn", () => {
    const usageLimit = {
      providerInstanceId: "codex",
      turnId: "limited",
      deliveryId: null,
      windows: [],
      resetsAt: null,
      resetSource: null,
      evidence: "typed",
    };
    const recovery = { ...item, scheduleReason: "usage_limit_reset" };
    const session = {
      status: "error",
      lastError: "Usage limit reached",
      activeTurnId: null,
      updatedAt: now,
      usageLimit,
      providerInstanceId: "codex",
    };
    expect(
      gate({
        item: recovery,
        session,
        scheduleLimitKey: "instance:codex:turn:limited",
        scheduleProviderInstanceId: "codex",
      }),
    ).toEqual({ kind: "ready" });
    expect(
      gate({
        item: recovery,
        session,
        scheduleLimitKey: "instance:codex:turn:other",
        scheduleProviderInstanceId: "codex",
      }),
    ).toEqual(expect.objectContaining({ kind: "drop", reasonCode: "usage_limit_context_changed" }));
    expect(
      gate({
        item: recovery,
        session: { ...session, usageLimit: null },
        scheduleLimitKey: "instance:codex:turn:limited",
      }),
    ).toEqual(expect.objectContaining({ kind: "drop", reasonCode: "usage_limit_context_changed" }));
  });
  it("holds follow-ups and steers while the thread compacts", () => {
    const runningTurn = { turnId: "turn-1", state: "running" };
    const steer = { ...item, command: { expectedTurnId: "turn-1" } as never };
    for (const queued of [item, steer]) {
      expect(gate({ item: queued, runningTurn, automaticCompaction: true })).toEqual({
        kind: "wait",
        reasonCode: "thread_compacting",
      });
    }
    expect(gate({ item: steer, runningTurn })).toEqual({ kind: "ready" });
  });
  it("reports the reset wait separately from transport backoff", () => {
    const future = "2026-01-02T00:00:00.000Z";
    expect(
      gate({ item: { ...item, scheduleReason: "usage_limit_reset", notBefore: future } }),
    ).toEqual({
      kind: "wait",
      reasonCode: "usage_limit_reset",
      retryAfterMs: Date.parse(future) - Date.parse(now),
    });
    expect(
      gate({
        item: { ...item, scheduleReason: "usage_limit_reset", notBefore: future, attemptCount: 1 },
      }),
    ).toEqual({
      kind: "wait",
      reasonCode: "delivery_retrying",
      retryAfterMs: Date.parse(future) - Date.parse(now),
    });
  });
  it("pauses when the provider changes while preserving manual pauses", () => {
    const recovery = { ...item, scheduleReason: "usage_limit_reset" };
    expect(gate({ item: recovery, providerContextChanged: true })).toEqual({
      kind: "hold",
      holdKind: "usage",
      reasonCode: "usage_limit_context_changed",
    });
    expect(
      gate({
        item: recovery,
        providerContextChanged: true,
        state: { ...state, holds: [{ reasonCode: "manual_pause" }] },
      }),
    ).toEqual({ kind: "held" });
  });

  it("is ready without a session row", () => {
    expect(gate()).toEqual({ kind: "ready" });
  });

  it("waits while a worktree setup is still preparing the first turn", () => {
    expect(gate({ worktreeSetup: "gating" })).toEqual({
      kind: "wait",
      reasonCode: "worktree_setup",
    });
  });

  it("pauses a first turn whose worktree setup was interrupted", () => {
    expect(gate({ worktreeSetup: "orphaned" })).toEqual(
      expect.objectContaining({ kind: "hold", reasonCode: "worktree_setup_failed" }),
    );
  });

  it("keeps a setup failure pause ahead of the worktree setup gate", () => {
    expect(
      gate({
        worktreeSetup: "gating",
        state: { ...state, holds: [{ reasonCode: "worktree_setup_failed" }] },
      }),
    ).toEqual({ kind: "held" });
  });

  it("waits for a pending turn-start barrier", () => {
    expect(gate({ pendingTurnStart: { requestedAt: "2026-01-01T00:09:00.000Z" } })).toEqual({
      kind: "wait",
      reasonCode: "turn_starting",
    });
  });

  it("prioritizes an unacknowledged terminal turn error over busy markers", () => {
    expect(
      gate({
        session: {
          status: "error",
          activeTurnId: "turn-1",
          lastError: "adapter failed",
          updatedAt: now,
        },
        terminalTurn: { state: "error", turnId: "turn-1" },
        pendingTurnStart: { requestedAt: now },
      }),
    ).toEqual({
      kind: "hold",
      holdKind: "turn",
      reasonCode: "turn_failed",
      turnId: "turn-1",
      detail: "adapter failed",
    });
  });

  it("does not re-pause for an acknowledged error", () => {
    expect(
      gate({
        state: {
          ...state,
          acknowledgedFailedTurnId: "turn-1",
          acknowledgedSessionFailureKey: "legacy:old error",
        },
        terminalTurn: { state: "error", turnId: "turn-1" },
        session: {
          status: "error",
          activeTurnId: null,
          lastError: "old error",
          updatedAt: "2026-01-01T00:11:00.000Z",
        },
      }),
    ).toEqual({ kind: "ready" });
  });

  it.each([null, { state: "completed", turnId: "older-success" }])(
    "holds a turnless provider failure with previous turn %j",
    (terminalTurn) => {
      const session = {
        status: "error",
        activeTurnId: null,
        lastErrorId: "new-failure",
        lastError: "Provider stopped",
      };
      expect(gate({ session, terminalTurn })).toEqual({
        kind: "hold",
        holdKind: "turn",
        reasonCode: "turn_failed",
        detail: "Provider stopped",
      });
      const acknowledged = { ...state, acknowledgedSessionFailureKey: "event:new-failure" };
      expect(
        gate({ session: { ...session, updatedAt: now }, terminalTurn, state: acknowledged }),
      ).toEqual({ kind: "ready" });
      expect(
        gate({
          session: { ...session, lastErrorId: "second-failure" },
          terminalTurn,
          state: acknowledged,
        }),
      ).toMatchObject({ kind: "hold", reasonCode: "turn_failed" });
      expect(
        gate({
          session,
          terminalTurn,
          state: acknowledged,
          item: { ...item, sendCondition: { kind: "if_previous_succeeded" } },
        }),
      ).toMatchObject({ kind: "hold", reasonCode: "condition_unmet" });
    },
  );

  it("pauses for stale pending starts and sends during slow checkpoint capture", () => {
    expect(gate({ pendingTurnStart: { requestedAt: "2026-01-01T00:04:00.000Z" } })).toEqual({
      kind: "hold",
      holdKind: "turn",
      reasonCode: "turn_never_started",
    });
    expect(
      gate({
        terminalTurn: {
          processingQuiescedAt: null,
          completedAt: "2026-01-01T00:08:00.000Z",
          startedAt: null,
          requestedAt: "2026-01-01T00:07:00.000Z",
        },
      }),
    ).toEqual({ kind: "ready" });
  });

  it("sends before and after checkpoint capture completes", () => {
    const repairedSession = {
      status: "ready",
      activeTurnId: null,
      lastError: null,
      updatedAt: now,
    };
    const terminalTurn = {
      processingQuiescedAt: null,
      completedAt: "2026-01-01T00:09:59.000Z",
      startedAt: "2026-01-01T00:00:00.000Z",
      requestedAt: "2026-01-01T00:00:00.000Z",
    };

    expect(gate({ session: repairedSession, terminalTurn })).toEqual({ kind: "ready" });
    expect(
      gate({
        session: repairedSession,
        terminalTurn: { ...terminalTurn, processingQuiescedAt: now },
      }),
    ).toEqual({ kind: "ready" });
  });
});
