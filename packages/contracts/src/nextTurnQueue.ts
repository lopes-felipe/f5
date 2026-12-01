import { ThreadWorkspaceStatus } from "./worktreesResults";
import { Schema } from "effect";

import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TurnId,
  TrimmedNonEmptyString,
} from "./baseSchemas";
import { ProviderModelOptions } from "./model";
import {
  ClientThreadTurnStartCommand,
  ModelSelection,
  ProviderInteractionMode,
  ProviderKind,
  RuntimeMode,
  ThreadTurnStartCommand,
} from "./orchestration";

export const MAX_QUEUED_TURNS_PER_THREAD = 20;

/** A failed first send rolled back the thread it created; retry under a fresh thread id. */
export const BOOTSTRAP_THREAD_DELETED_ERROR_CODE = "BootstrapThreadDeleted";
/** A failed first send never created its thread; the draft may keep or rotate its id. */
export const BOOTSTRAP_THREAD_NOT_CREATED_ERROR_CODE = "BootstrapThreadNotCreated";

export const NextTurnQueueItemStatus = Schema.Literals(["queued", "dispatching", "failed"]);
export type NextTurnQueueItemStatus = typeof NextTurnQueueItemStatus.Type;

export const QueueHoldKind = Schema.Literals([
  "user",
  "turn",
  "delivery",
  "workspace",
  "lifecycle",
  "archive",
  "rewind",
  "usage",
  "item",
]);
export type QueueHoldKind = typeof QueueHoldKind.Type;

export const QueueHoldReason = Schema.Literals([
  "manual_pause",
  "turn_failed",
  "turn_interrupted",
  "turn_never_started",
  "delivery_rejected",
  "delivery_ambiguous",
  "dispatch_rejected",
  "worktree_missing",
  "worktree_setup_failed",
  "worktree_setup_cancelled",
  "worktree_setup_cancelled_kept",
  "thread_archived",
  "thread_reverted",
  "thread_compacted",
  "reconciliation_required",
  "usage_limit_context_changed",
  "condition_unmet",
]);
export type QueueHoldReason = typeof QueueHoldReason.Type;

export const QueueResumableHoldReason = Schema.Literals([
  "manual_pause",
  "turn_failed",
  "turn_interrupted",
  "turn_never_started",
  "thread_reverted",
  "thread_compacted",
  "usage_limit_context_changed",
]);

export const QueueWaitReason = Schema.Literals([
  "active_turn",
  "turn_starting",
  "dispatch_in_flight",
  "delivery_retrying",
  "usage_limit_reset",
  "thread_compacting",
  "worktree_setup",
  "workspace_switch",
  "scheduled_task_wait",
  "rewind_in_progress",
  "scheduled_send",
  "item_held",
]);
export type QueueWaitReason = typeof QueueWaitReason.Type;

export const QueueReasonCode = Schema.Literals([
  ...QueueHoldReason.literals,
  ...QueueWaitReason.literals,
  "scheduled_task_canceled",
  "thread_deleted",
]);
export type QueueReasonCode = typeof QueueReasonCode.Type;

export const NextTurnQueueSendCondition = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("at"), at: IsoDateTime }),
  Schema.Struct({ kind: Schema.Literal("if_previous_succeeded") }),
  Schema.Struct({ kind: Schema.Literal("manual_release") }),
]);
export type NextTurnQueueSendCondition = typeof NextTurnQueueSendCondition.Type;

export const NextTurnQueueSetSendConditionInput = Schema.Struct({
  threadId: ThreadId,
  itemId: CommandId,
  expectedUpdatedAt: IsoDateTime,
  condition: Schema.NullOr(NextTurnQueueSendCondition),
  sendAnyway: Schema.optionalKey(Schema.Boolean),
});
export type NextTurnQueueSetSendConditionInput = typeof NextTurnQueueSetSendConditionInput.Type;

export const NextTurnQueueItem = Schema.Struct({
  itemId: CommandId,
  threadId: ThreadId,
  submissionId: CommandId,
  position: NonNegativeInt,
  status: NextTurnQueueItemStatus,
  command: ThreadTurnStartCommand,
  attemptCount: NonNegativeInt,
  notBefore: Schema.NullOr(IsoDateTime),
  sendCondition: Schema.optionalKey(Schema.NullOr(NextTurnQueueSendCondition)),
  scheduleReason: Schema.optional(
    Schema.NullOr(Schema.Literals(["usage_limit_reset", "pull_request_watch"])),
  ).pipe(Schema.withDecodingDefault(() => null)),
  dispatchStartedAt: Schema.NullOr(IsoDateTime),
  lastErrorCode: Schema.NullOr(Schema.String),
  lastErrorDetail: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type NextTurnQueueItem = typeof NextTurnQueueItem.Type;

/**
 * Failed queue rows marked for delivery-only recovery. Command receipts remain
 * the server's authority for admission; this marker controls recovery presentation.
 */
export function isAdmittedDeliveryQueueItem(item: NextTurnQueueItem): boolean {
  return (
    item.status === "failed" &&
    (item.lastErrorCode === "delivery_rejected" || item.lastErrorCode === "delivery_ambiguous")
  );
}

export const QueueHoldAction = Schema.Literals([
  "resume",
  "retry_delivery",
  "recheck_delivery",
  "discard_delivery",
  "workspace",
  "send_anyway",
  "release_item",
]);
export const NextTurnQueueHold = Schema.Struct({
  kind: QueueHoldKind,
  reasonCode: QueueHoldReason,
  detail: Schema.NullOr(Schema.String),
  since: IsoDateTime,
  actor: Schema.String,
  actions: Schema.Array(QueueHoldAction),
});
export type NextTurnQueueHold = typeof NextTurnQueueHold.Type;

export const NextTurnQueueWait = Schema.Struct({
  reasonCode: QueueWaitReason,
  detail: Schema.NullOr(Schema.String),
  retryAt: Schema.NullOr(IsoDateTime),
});
export type NextTurnQueueWait = typeof NextTurnQueueWait.Type;

export const NextTurnQueueSnapshot = Schema.Struct({
  /** The thread's workspace status; absent when the thread or its project is gone. */
  workspace: Schema.optional(Schema.NullOr(ThreadWorkspaceStatus)),
  threadId: ThreadId,
  items: Schema.Array(NextTurnQueueItem),
  revision: NonNegativeInt,
  paused: Schema.Boolean,
  holds: Schema.Array(NextTurnQueueHold),
  wait: Schema.NullOr(NextTurnQueueWait),
  maxItems: NonNegativeInt,
  quarantinedCount: NonNegativeInt,
  /**
   * The rejected or ambiguous provider delivery that Recheck, Retry and Discard
   * act on. Null when no such delivery remains, even if a stale delivery pause
   * reason is still shown.
   */
  unresolvedDelivery: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        deliveryId: CommandId,
        state: Schema.Literals(["rejected", "ambiguous"]),
      }),
    ),
  ).pipe(Schema.withDecodingDefault(() => null)),
  usageLimitResume: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        limitKey: Schema.String,
        resetsAt: Schema.NullOr(IsoDateTime),
        source: Schema.Literals(["manual", "auto"]),
        state: Schema.Literals([
          "scheduled",
          "cancelled",
          "superseded",
          "revoked",
          "gave_up",
          "completed",
        ]),
        itemId: Schema.NullOr(CommandId),
      }),
    ),
  ).pipe(Schema.withDecodingDefault(() => null)),
});
export type NextTurnQueueSnapshot = typeof NextTurnQueueSnapshot.Type;

export const NextTurnQueueHoldEvent = Schema.Struct({
  id: NonNegativeInt,
  kind: QueueHoldKind,
  action: Schema.Literals(["placed", "updated", "released"]),
  reasonCode: QueueHoldReason,
  detail: Schema.NullOr(Schema.String),
  actor: Schema.String,
  at: IsoDateTime,
});
export type NextTurnQueueHoldEvent = typeof NextTurnQueueHoldEvent.Type;

export const NextTurnQueueHoldPlacement = Schema.Struct({
  id: NonNegativeInt,
  at: IsoDateTime,
  threadId: ThreadId,
  reasonCode: QueueHoldReason,
  detail: Schema.NullOr(Schema.String),
});
export type NextTurnQueueHoldPlacement = typeof NextTurnQueueHoldPlacement.Type;

export const NextTurnQueueDiagnostics = Schema.Struct({
  snapshot: Schema.Struct({
    threadId: ThreadId,
    revision: NonNegativeInt,
    paused: Schema.Boolean,
    quarantinedCount: NonNegativeInt,
    wait: Schema.NullOr(NextTurnQueueWait),
    unresolvedDelivery: NextTurnQueueSnapshot.fields.unresolvedDelivery,
    items: Schema.Array(
      Schema.Struct({
        itemId: CommandId,
        position: NonNegativeInt,
        status: NextTurnQueueItemStatus,
        attemptCount: NonNegativeInt,
        notBefore: Schema.NullOr(IsoDateTime),
        sendCondition: Schema.NullOr(NextTurnQueueSendCondition),
        messageLength: NonNegativeInt,
        attachmentCount: NonNegativeInt,
      }),
    ),
  }),
  holds: Schema.Array(NextTurnQueueHold),
  events: Schema.Array(NextTurnQueueHoldEvent),
  gateInputs: Schema.Struct({
    threadExists: Schema.Boolean,
    archived: Schema.Boolean,
    deleted: Schema.Boolean,
    hasWorktree: Schema.Boolean,
    sessionStatus: Schema.NullOr(Schema.String),
    activeTurnId: Schema.NullOr(TurnId),
    runningTurnId: Schema.NullOr(TurnId),
    terminalTurnId: Schema.NullOr(TurnId),
    terminalTurnState: Schema.NullOr(Schema.String),
    pendingStartAt: Schema.NullOr(IsoDateTime),
    acknowledgedFailedTurnId: Schema.NullOr(TurnId),
    sessionFailureAcknowledged: Schema.Boolean,
    worktreeBlocked: Schema.Boolean,
    automaticCompaction: Schema.Boolean,
    transitionReason: Schema.NullOr(QueueWaitReason),
  }),
});
export type NextTurnQueueDiagnostics = typeof NextTurnQueueDiagnostics.Type;

export const NextTurnQueueThreadSummary = Schema.Struct({
  threadId: ThreadId,
  queuedCount: NonNegativeInt,
  dispatchingCount: NonNegativeInt,
  failedCount: NonNegativeInt,
  scheduledResumeAt: Schema.optional(Schema.NullOr(IsoDateTime)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  paused: Schema.Boolean,
  holdReasons: Schema.Array(QueueHoldReason),
});
export type NextTurnQueueThreadSummary = typeof NextTurnQueueThreadSummary.Type;

export const NextTurnQueueSummary = Schema.Struct({
  threads: Schema.Array(NextTurnQueueThreadSummary),
});
export type NextTurnQueueSummary = typeof NextTurnQueueSummary.Type;

export const NextTurnQueueMutationResult = Schema.Struct({
  snapshot: NextTurnQueueSnapshot,
  removed: Schema.Array(NextTurnQueueItem),
});
export type NextTurnQueueMutationResult = typeof NextTurnQueueMutationResult.Type;

export const TurnSubmissionIntent = Schema.Literals(["auto", "queue-tail", "queue-head", "steer"]);
export type TurnSubmissionIntent = typeof TurnSubmissionIntent.Type;

const TurnSubmissionResultBase = {
  submissionId: CommandId,
};

export const TurnSubmissionResult = Schema.Union([
  Schema.Struct({
    ...TurnSubmissionResultBase,
    disposition: Schema.Literal("started"),
    sequence: NonNegativeInt,
  }),
  Schema.Struct({
    ...TurnSubmissionResultBase,
    disposition: Schema.Literal("steered"),
    sequence: NonNegativeInt,
  }),
  Schema.Struct({
    ...TurnSubmissionResultBase,
    disposition: Schema.Literal("queued"),
    itemId: CommandId,
    snapshot: NextTurnQueueSnapshot,
  }),
  Schema.Struct({
    ...TurnSubmissionResultBase,
    disposition: Schema.Literals(["canceled", "cleared", "rejected"]),
    reasonCode: Schema.String,
    detail: Schema.optional(Schema.String),
  }),
]);
export type TurnSubmissionResult = typeof TurnSubmissionResult.Type;

export const NextTurnQueueListInput = Schema.Struct({ threadId: ThreadId });
export type NextTurnQueueListInput = typeof NextTurnQueueListInput.Type;

export const NextTurnQueueSubmitInput = Schema.Struct({
  submissionId: CommandId,
  command: ClientThreadTurnStartCommand,
  intent: TurnSubmissionIntent,
});
export type NextTurnQueueSubmitInput = typeof NextTurnQueueSubmitInput.Type;

export const NextTurnQueueUpdateInput = Schema.Struct({
  itemId: CommandId,
  text: Schema.optional(Schema.String),
  skillCall: Schema.optional(
    Schema.NullOr(ClientThreadTurnStartCommand.fields.message.fields.skillCall),
  ),
  provider: Schema.optional(ProviderKind),
  model: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  modelOptions: Schema.optional(ProviderModelOptions),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  expectedUpdatedAt: IsoDateTime,
});
export type NextTurnQueueUpdateInput = typeof NextTurnQueueUpdateInput.Type;

export const NextTurnQueueCancelInput = Schema.Struct({
  itemId: CommandId,
  expectedUpdatedAt: Schema.optional(IsoDateTime),
});
export type NextTurnQueueCancelInput = typeof NextTurnQueueCancelInput.Type;

export const NextTurnQueueReorderInput = Schema.Struct({
  threadId: ThreadId,
  orderedItemIds: Schema.Array(CommandId),
  expectedRevision: NonNegativeInt,
});
export type NextTurnQueueReorderInput = typeof NextTurnQueueReorderInput.Type;

export const NextTurnQueueRetryInput = Schema.Struct({
  itemId: CommandId,
  expectedUpdatedAt: Schema.optional(IsoDateTime),
});
export type NextTurnQueueRetryInput = typeof NextTurnQueueRetryInput.Type;

export const NextTurnQueueSteerInput = Schema.Struct({
  itemId: CommandId,
  expectedRevision: NonNegativeInt,
  /** Session generation the browser saw; a restarted session refuses the steer. */
  expectedSessionGeneration: Schema.optional(NonNegativeInt),
});
export type NextTurnQueueSteerInput = typeof NextTurnQueueSteerInput.Type;

export const NextTurnQueuePromoteInput = Schema.Struct({
  itemId: CommandId,
  interruptActive: Schema.Boolean,
  expectedRevision: NonNegativeInt,
});
export type NextTurnQueuePromoteInput = typeof NextTurnQueuePromoteInput.Type;

export const NextTurnQueueSetPausedInput = Schema.Struct({
  threadId: ThreadId,
  paused: Schema.Boolean,
  expectedRevision: NonNegativeInt,
  userOnly: Schema.optionalKey(Schema.Boolean),
});
export type NextTurnQueueSetPausedInput = typeof NextTurnQueueSetPausedInput.Type;

export const NextTurnQueueDuplicateInput = Schema.Struct({
  itemId: CommandId,
  expectedUpdatedAt: Schema.optional(IsoDateTime),
});
export type NextTurnQueueDuplicateInput = typeof NextTurnQueueDuplicateInput.Type;

export const NextTurnQueueRefreshGateInput = Schema.Struct({ threadId: ThreadId });
export type NextTurnQueueRefreshGateInput = typeof NextTurnQueueRefreshGateInput.Type;

export const NextTurnQueueClearInput = Schema.Struct({
  threadId: ThreadId,
  scope: Schema.Literals(["all", "failed"]),
  expectedRevision: NonNegativeInt,
  /** Items to leave in place, e.g. a continue the usage-limit card is showing instead. */
  keepItemIds: Schema.optional(Schema.Array(CommandId)),
});
export type NextTurnQueueClearInput = typeof NextTurnQueueClearInput.Type;

export const NextTurnQueueRestoreInput = Schema.Struct({
  threadId: ThreadId,
  itemIds: Schema.Array(CommandId),
  expectedRevision: NonNegativeInt,
});
export type NextTurnQueueRestoreInput = typeof NextTurnQueueRestoreInput.Type;

export const NextTurnQueueSummaryInput = Schema.Struct({});
export type NextTurnQueueSummaryInput = typeof NextTurnQueueSummaryInput.Type;

export const NextTurnQueueRecheckDeliveryInput = Schema.Struct({ threadId: ThreadId });
export type NextTurnQueueRecheckDeliveryInput = typeof NextTurnQueueRecheckDeliveryInput.Type;

export const NextTurnQueueRetryDeliveryInput = Schema.Struct({
  threadId: ThreadId,
  allowPossibleDuplicate: Schema.Boolean,
});
export type NextTurnQueueRetryDeliveryInput = typeof NextTurnQueueRetryDeliveryInput.Type;

export const NextTurnQueueDiscardDeliveryInput = Schema.Struct({ threadId: ThreadId });
export type NextTurnQueueDiscardDeliveryInput = typeof NextTurnQueueDiscardDeliveryInput.Type;

/** Resend the turn an expired provider login rejected, once per failure. */
export const NextTurnQueueResendAuthFailedTurnInput = Schema.Struct({
  threadId: ThreadId,
  expectedFailureKey: Schema.String,
});
export type NextTurnQueueResendAuthFailedTurnInput =
  typeof NextTurnQueueResendAuthFailedTurnInput.Type;
export const NextTurnQueueResendAuthFailedTurnResult = Schema.Struct({
  kind: Schema.Literals(["sent", "busy", "ineligible"]),
  reason: Schema.optional(Schema.String),
});
export type NextTurnQueueResendAuthFailedTurnResult =
  typeof NextTurnQueueResendAuthFailedTurnResult.Type;

export const NextTurnQueueScheduleUsageLimitResumeInput = Schema.Struct({
  threadId: ThreadId,
  expectedLimitKey: Schema.String,
  notBefore: Schema.optional(IsoDateTime),
});
export type NextTurnQueueScheduleUsageLimitResumeInput =
  typeof NextTurnQueueScheduleUsageLimitResumeInput.Type;
export const NextTurnQueueCancelUsageLimitResumeInput = Schema.Struct({
  threadId: ThreadId,
  itemId: CommandId,
  expectedRevision: NonNegativeInt,
});
export type NextTurnQueueCancelUsageLimitResumeInput =
  typeof NextTurnQueueCancelUsageLimitResumeInput.Type;
export const NextTurnQueueRefreshUsageLimitResumeInput = Schema.Struct({
  threadId: ThreadId,
  expectedLimitKey: Schema.String,
});
export type NextTurnQueueRefreshUsageLimitResumeInput =
  typeof NextTurnQueueRefreshUsageLimitResumeInput.Type;
