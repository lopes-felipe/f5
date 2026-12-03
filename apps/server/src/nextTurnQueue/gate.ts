import { usageLimitKey } from "./usageLimitResume.ts";
import type {
  NextTurnQueueItem,
  QueueHoldReason,
  QueueWaitReason,
  QueueHoldKind,
  TurnId,
} from "@t3tools/contracts";

import type { ProjectionThreadSession } from "../persistence/Services/ProjectionThreadSessions.ts";
import type {
  ProjectionPendingTurnStart,
  ProjectionTurnById,
} from "../persistence/Services/ProjectionTurns.ts";
import type { ProjectionThread } from "../persistence/Services/ProjectionThreads.ts";
import type { NextTurnQueueState } from "./Services/NextTurnQueueStore.ts";
import { STALE_PENDING_TURN_MS } from "./constants.ts";
import type { WorktreeSetupGateState } from "../project/Services/WorktreeSetupGate.ts";
import { queueSessionFailureKey } from "./sessionFailure.ts";

export const WORKTREE_SETUP_INTERRUPTED_DETAIL =
  "Worktree setup was interrupted before the agent started. Retry, continue in Local, or discard the message.";

export function hasActiveThreadTurn(
  runningTurn: unknown | null,
  session: { readonly activeTurnId?: string | null; readonly status: string } | null,
): boolean {
  return (
    runningTurn !== null ||
    (session !== null &&
      (session.activeTurnId != null ||
        session.status === "starting" ||
        session.status === "running"))
  );
}

export type NextTurnQueueGate =
  | { readonly kind: "ready" }
  | { readonly kind: "held" }
  | {
      readonly kind: "wait";
      readonly reasonCode: QueueWaitReason;
      readonly detail?: string;
      readonly retryAfterMs?: number;
    }
  | {
      readonly kind: "hold";
      readonly holdKind: QueueHoldKind;
      readonly reasonCode: QueueHoldReason;
      readonly detail?: string;
      readonly turnId?: TurnId;
    }
  | {
      readonly kind: "drop";
      readonly reasonCode: "thread_deleted" | "usage_limit_context_changed";
    };

export function resolveNextTurnQueueGate(input: {
  readonly item: NextTurnQueueItem;
  readonly state: NextTurnQueueState;
  readonly thread: ProjectionThread | null;
  readonly session: ProjectionThreadSession | null;
  readonly pendingTurnStart: ProjectionPendingTurnStart | null;
  readonly runningTurn: ProjectionTurnById | null;
  readonly terminalTurn?: ProjectionTurnById | null | undefined;
  readonly hasDispatchingItem: boolean;
  readonly automaticCompaction: boolean;
  readonly worktreeExists: boolean | null;
  readonly worktreeSetup?: WorktreeSetupGateState | undefined;
  readonly nowMs?: number | undefined;
  readonly scheduleLimitKey?: string | null | undefined;
  readonly scheduleProviderInstanceId?: string | null | undefined;
  readonly usageLimit?: import("@t3tools/contracts").OrchestrationUsageLimit | null | undefined;
  readonly scheduleState?: string | null | undefined;
  readonly providerContextChanged?: boolean | undefined;
}): NextTurnQueueGate {
  if (input.thread === null || input.thread.deletedAt !== null) {
    return { kind: "drop", reasonCode: "thread_deleted" };
  }
  if (input.state.holds.length > 0) return { kind: "held" };
  if (input.worktreeSetup === "gating") {
    return { kind: "wait", reasonCode: "worktree_setup" };
  }
  if (input.worktreeSetup === "orphaned") {
    return {
      kind: "hold",
      holdKind: "workspace",
      reasonCode: "worktree_setup_failed",
      detail: WORKTREE_SETUP_INTERRUPTED_DETAIL,
    };
  }
  if (input.thread.archivedAt !== null) {
    return { kind: "hold", holdKind: "archive", reasonCode: "thread_archived" };
  }
  if (input.thread.worktreePath !== null && input.worktreeExists === false) {
    return {
      kind: "hold",
      holdKind: "workspace",
      reasonCode: "worktree_missing",
      detail:
        input.thread.branch === null
          ? "This thread's worktree is gone and it recorded no branch to restore."
          : "This thread's worktree is not on disk.",
    };
  }
  const sessionFailure = queueSessionFailureKey(input.session);
  const terminalFailure =
    input.terminalTurn?.state === "error" &&
    input.terminalTurn.turnId !== input.state.acknowledgedFailedTurnId
      ? input.terminalTurn.turnId
      : null;
  if (
    input.item.scheduleReason === "usage_limit_reset" &&
    (input.providerContextChanged ||
      (input.scheduleProviderInstanceId &&
        input.scheduleProviderInstanceId !== input.session?.providerInstanceId))
  )
    return { kind: "hold", holdKind: "usage", reasonCode: "usage_limit_context_changed" };
  if (
    input.item.scheduleReason === "usage_limit_reset" &&
    input.item.status === "queued" &&
    input.scheduleLimitKey &&
    ((input.scheduleState && input.scheduleState !== "scheduled") ||
      usageLimitKey({ usageLimit: input.usageLimit ?? input.session?.usageLimit }) !==
        input.scheduleLimitKey)
  )
    return { kind: "drop", reasonCode: "usage_limit_context_changed" };
  if (
    input.item.sendCondition?.kind !== "if_previous_succeeded" &&
    !(
      input.item.scheduleReason === "usage_limit_reset" &&
      input.scheduleLimitKey &&
      usageLimitKey({ usageLimit: input.usageLimit ?? input.session?.usageLimit }) ===
        input.scheduleLimitKey
    ) &&
    (terminalFailure !== null ||
      (sessionFailure !== null && sessionFailure !== input.state.acknowledgedSessionFailureKey))
  ) {
    return {
      kind: "hold",
      holdKind: "turn",
      reasonCode: "turn_failed",
      ...(terminalFailure ? { turnId: terminalFailure } : {}),
      ...(input.session?.status === "error" && input.session.lastError
        ? { detail: input.session.lastError }
        : {}),
    };
  }
  if (
    input.pendingTurnStart !== null &&
    input.session?.status !== "running" &&
    (input.nowMs ?? Date.now()) - Date.parse(input.pendingTurnStart.requestedAt) >=
      STALE_PENDING_TURN_MS
  ) {
    return { kind: "hold", holdKind: "turn", reasonCode: "turn_never_started" };
  }
  if (input.hasDispatchingItem) {
    return { kind: "wait", reasonCode: "dispatch_in_flight" };
  }
  if (
    input.item.notBefore !== null &&
    Date.parse(input.item.notBefore) > (input.nowMs ?? Date.now())
  ) {
    return {
      kind: "wait",
      retryAfterMs: Math.max(0, Date.parse(input.item.notBefore) - (input.nowMs ?? Date.now())),
      reasonCode:
        input.item.scheduleReason === "usage_limit_reset" && input.item.attemptCount === 0
          ? "usage_limit_reset"
          : "delivery_retrying",
    };
  }
  if (input.automaticCompaction) {
    return { kind: "wait", reasonCode: "thread_compacting" };
  }
  const condition = input.item.sendCondition;
  if (condition?.kind === "manual_release") return { kind: "wait", reasonCode: "item_held" };
  if (condition?.kind === "at") {
    const retryAfterMs = Date.parse(condition.at) - (input.nowMs ?? Date.now());
    if (retryAfterMs > 0) return { kind: "wait", reasonCode: "scheduled_send", retryAfterMs };
  }
  if (condition?.kind === "if_previous_succeeded") {
    if (input.pendingTurnStart !== null) return { kind: "wait", reasonCode: "turn_starting" };
    if (hasActiveThreadTurn(input.runningTurn, input.session))
      return { kind: "wait", reasonCode: "active_turn" };
    if (sessionFailure !== null || input.terminalTurn?.state !== "completed")
      return {
        kind: "hold",
        holdKind: "item",
        reasonCode: "condition_unmet",
        ...(input.terminalTurn ? { turnId: input.terminalTurn.turnId } : {}),
      };
  }
  if (input.item.command.expectedTurnId !== undefined) {
    // A mismatch is dispatched to the decider so it can return to the queue.
    return { kind: "ready" };
  }
  if (input.pendingTurnStart !== null) {
    return { kind: "wait", reasonCode: "turn_starting" };
  }
  if (hasActiveThreadTurn(input.runningTurn, input.session)) {
    return { kind: "wait", reasonCode: "active_turn" };
  }
  return { kind: "ready" };
}
