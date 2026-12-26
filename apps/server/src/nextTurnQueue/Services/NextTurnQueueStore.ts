import type {
  CommandId,
  NextTurnQueueItem,
  NextTurnQueueSummary,
  NextTurnQueueSetSendConditionInput,
  QueueHoldKind,
  QueueHoldReason,
  QueueReasonCode,
  ThreadId,
  ThreadTurnStartCommand,
  TurnId,
  TurnSubmissionResult,
} from "@t3tools/contracts";
import { ServiceMap } from "effect";
import type { Effect } from "effect";

import type { NextTurnQueueError } from "../Errors.ts";

export interface NextTurnQueueState {
  readonly threadId: ThreadId;
  readonly paused: boolean;
  readonly pauseReasonCode: QueueReasonCode | null;
  readonly pauseDetail: string | null;
  readonly holds: ReadonlyArray<QueueHold>;
  readonly acknowledgedFailedTurnId: TurnId | null;
  readonly acknowledgedSessionFailureKey: string | null;
  readonly interruptSuppressionCommandId: CommandId | null;
  readonly worktreeBlockToken: string | null;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface QueueHold {
  readonly kind: QueueHoldKind;
  readonly reasonCode: QueueHoldReason;
  readonly detail: string | null;
  readonly actor: string;
  readonly turnId: TurnId | null;
  readonly token: string | null;
  readonly placedAt: string;
}

export interface QueueHoldEvent {
  readonly id: number;
  readonly kind: QueueHoldKind;
  readonly action: "placed" | "updated" | "released";
  readonly reasonCode: QueueHoldReason;
  readonly detail: string | null;
  readonly actor: string;
  readonly at: string;
}

interface QueueHoldMutation {
  readonly threadId: ThreadId;
  readonly actor: string;
  readonly expectedRevision?: number | undefined;
}

export interface PlaceQueueHoldInput extends QueueHoldMutation {
  readonly kind: QueueHoldKind;
  readonly reasonCode: QueueHoldReason;
  readonly detail?: string | null | undefined;
  readonly turnId?: TurnId | null | undefined;
  readonly token?: string | null | undefined;
  /** A delayed Stop must not hold a plain human send admitted after this event. */
  readonly interruptRequestedSequence?: number | undefined;
}

export interface ReleaseQueueHoldInput extends QueueHoldMutation {
  readonly kind: QueueHoldKind;
  readonly onlyIfReason?: QueueHoldReason | undefined;
  readonly onlyIfToken?: string | null | undefined;
}

export interface ResumeQueueInput extends QueueHoldMutation {
  readonly expectedRevision: number;
}

export interface NextTurnQueueSubmissionRecord {
  readonly submissionId: CommandId;
  readonly threadId: ThreadId;
  readonly requestHash: string;
  readonly itemId: CommandId | null;
  readonly messageId: string;
  readonly disposition: "pending" | "started" | "queued" | "canceled" | "cleared" | "rejected";
  readonly resultSequence: number | null;
  readonly reasonCode: string | null;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

export interface NextTurnQueueThreadData {
  readonly items: ReadonlyArray<NextTurnQueueItem>;
  readonly state: NextTurnQueueState;
  readonly quarantinedCount: number;
}

export interface NextTurnQueueClaim {
  readonly item: NextTurnQueueItem;
  readonly leaseOwner: string;
}

export interface UsageResumeLedger {
  limitKey: string;
  state: "scheduled" | "cancelled" | "superseded" | "revoked" | "gave_up" | "completed";
  autoEligibleAtFailure: number;
  source: "manual" | "auto";
  itemId: CommandId | null;
  notBefore: string | null;
  autoCount: number;
  previousTarget?: string | null;
}

export function usageResumeAllowsAuto(
  ledger: Pick<UsageResumeLedger, "state" | "autoEligibleAtFailure">,
): boolean {
  return (
    ledger.autoEligibleAtFailure !== 0 &&
    (ledger.state === "revoked" || ledger.state === "scheduled")
  );
}

export interface NextTurnQueueStoreShape {
  readonly readWorkspaceClaims: (threadIds: ReadonlyArray<ThreadId>) => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly hasQueuedWork: boolean;
      readonly worktreeBlockToken: string | null;
    }>,
    NextTurnQueueError
  >;
  readonly scheduleUsageLimitResume: (input: {
    scheduledSourceTurnId?: string | null | undefined;
    scheduledRun?:
      | import("../../scheduledTasks/continuations.ts").ScheduledContinuationContext
      | undefined;
    command: ThreadTurnStartCommand;
    itemId: CommandId;
    submissionId: CommandId;
    requestHash: string;
    limitKey: string;
    providerInstanceId: string;
    source: "manual" | "auto";
    notBefore: string;
    providerFingerprint?: string | undefined;
  }) => Effect.Effect<
    "created" | "rebound" | "already_scheduled" | "suppressed" | "gave_up" | "busy",
    NextTurnQueueError
  >;
  readonly getUsageResumeLedger: (
    threadId: ThreadId,
  ) => Effect.Effect<UsageResumeLedger | null, NextTurnQueueError>;
  readonly recordUsageResumeFailure: (
    threadId: ThreadId,
    limitKey: string,
    eligible: boolean,
  ) => Effect.Effect<void, NextTurnQueueError>;
  readonly revokeAutoResumes: (
    threadIds?: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, NextTurnQueueError>;
  readonly rescheduleByInstance: (
    instanceId: string,
    notBefore: string,
    guard?: { limitKey?: string; revision?: number },
  ) => Effect.Effect<ReadonlyArray<ThreadId>, NextTurnQueueError>;
  readonly resetUsageResumeStreak: (threadId: ThreadId) => Effect.Effect<void, NextTurnQueueError>;
  readonly markUsageResumeEligible: (
    threadId: ThreadId,
    limitKey: string,
  ) => Effect.Effect<void, NextTurnQueueError>;
  readonly pruneUsageResumeLedger: (before: string) => Effect.Effect<void, NextTurnQueueError>;
  readonly completeUsageResume: (threadId: ThreadId) => Effect.Effect<void, NextTurnQueueError>;
  readonly getUsageResumeContext: (itemId: CommandId) => Effect.Effect<
    {
      limitKey: string;
      providerInstanceId: string;
      source: "manual" | "auto";
      fingerprint: string | null;
      state: UsageResumeLedger["state"];
    } | null,
    NextTurnQueueError
  >;

  readonly listByThread: (
    threadId: ThreadId,
  ) => Effect.Effect<NextTurnQueueThreadData, NextTurnQueueError>;
  /** At most 64 actionable threads; successive reads rotate fairly through the inventory. */
  readonly listActionableThreadIds: Effect.Effect<ReadonlyArray<ThreadId>, NextTurnQueueError>;
  /** Visit all startup candidates in pages of 64, up to a captured high-water ID. */
  readonly scanActionableThreads: (
    visit: (threadIds: ReadonlyArray<ThreadId>) => Effect.Effect<void>,
  ) => Effect.Effect<void, NextTurnQueueError>;
  readonly getItem: (
    itemId: CommandId,
  ) => Effect.Effect<NextTurnQueueItem | null, NextTurnQueueError>;
  readonly getByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<NextTurnQueueItem | null, NextTurnQueueError>;
  readonly getBySubmissionId: (
    submissionId: CommandId,
  ) => Effect.Effect<NextTurnQueueSubmissionRecord | null, NextTurnQueueError>;
  readonly insertSubmission: (input: {
    scheduledRun?:
      | import("../../scheduledTasks/continuations.ts").ScheduledContinuationContext
      | undefined;
    readonly submissionSource?: "human" | "automation";
    /** A new client message resumes a user-held queue; steering does not. */
    readonly resumeQueue?: boolean;
    readonly submissionId: CommandId;
    readonly requestHash: string;
    readonly itemId: CommandId;
    readonly command: ThreadTurnStartCommand;
    readonly atHead: boolean;
    readonly notBefore?: string | undefined;
    readonly sendCondition?: NextTurnQueueItem["sendCondition"];
    readonly scheduleReason?: "usage_limit_reset" | "pull_request_watch" | undefined;
    readonly scheduleLimitKey?: string | undefined;
    readonly scheduleProviderInstanceId?: string | undefined;
    readonly supersedeUsageResume?: boolean | undefined;
    /** Holds the turn for a running worktree setup, written atomically with the insert. */
    readonly worktreeBlockToken?: string | undefined;
  }) => Effect.Effect<
    | { readonly kind: "created"; readonly item: NextTurnQueueItem }
    | { readonly kind: "replay"; readonly submission: NextTurnQueueSubmissionRecord },
    NextTurnQueueError
  >;
  readonly fallbackSteer: (commandId: CommandId) => Effect.Effect<void, NextTurnQueueError>;
  readonly setSteer: (
    itemId: CommandId,
    expectedRevision: number,
    expectedTurnId: import("@t3tools/contracts").TurnId,
  ) => Effect.Effect<NextTurnQueueItem, NextTurnQueueError>;
  /**
   * Records a bootstrap send that started its thread's first turn directly,
   * so a resubmission with the same id replays the result instead of
   * creating the thread twice.
   */
  readonly recordStartedSubmission: (input: {
    readonly submissionId: CommandId;
    readonly threadId: ThreadId;
    readonly requestHash: string;
    readonly messageId: string;
    readonly sequence: number;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly settleSubmission: (input: {
    readonly submissionId: CommandId;
    readonly result: TurnSubmissionResult;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly updateCommand: (input: {
    readonly itemId: CommandId;
    readonly expectedUpdatedAt: string;
    readonly expectedRevision?: number;
    readonly update: (command: ThreadTurnStartCommand) => ThreadTurnStartCommand;
  }) => Effect.Effect<NextTurnQueueItem, NextTurnQueueError>;
  readonly retry: (input: {
    readonly itemId: CommandId;
    readonly expectedUpdatedAt?: string | undefined;
  }) => Effect.Effect<NextTurnQueueItem, NextTurnQueueError>;
  readonly replacePositions: (input: {
    readonly threadId: ThreadId;
    readonly orderedItemIds: ReadonlyArray<CommandId>;
    readonly clearScheduleItemId?: CommandId | undefined;
    readonly expectedRevision: number;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly promote: (input: {
    readonly itemId: CommandId;
    readonly expectedRevision: number;
    readonly interruptCommandId: CommandId | null;
  }) => Effect.Effect<
    { threadId: ThreadId; interruptCommandId: CommandId | null },
    NextTurnQueueError
  >;
  /**
   * Writes (or clears, with null) the worktree setup block token. With
   * `expectedToken`, only replaces a token that still matches.
   */
  readonly setWorktreeBlockToken: (input: {
    readonly threadId: ThreadId;
    readonly token: string | null;
    readonly expectedToken?: string | null | undefined;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly placeHold: (input: PlaceQueueHoldInput) => Effect.Effect<void, NextTurnQueueError>;
  readonly setSendCondition: (
    input: NextTurnQueueSetSendConditionInput,
  ) => Effect.Effect<void, NextTurnQueueError>;
  readonly releaseHold: (
    input: ReleaseQueueHoldInput,
  ) => Effect.Effect<boolean, NextTurnQueueError>;
  readonly resume: (
    input: ResumeQueueInput,
  ) => Effect.Effect<ReadonlyArray<QueueHold>, NextTurnQueueError>;
  readonly listHolds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<QueueHold>, NextTurnQueueError>;
  readonly listHoldEvents: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<QueueHoldEvent>, NextTurnQueueError>;
  readonly listHeldThreads: Effect.Effect<ReadonlyArray<ThreadId>, NextTurnQueueError>;
  readonly setInterruptSuppression: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId | null;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly claim: (input: {
    readonly itemId: CommandId;
    readonly expectedRevision?: number | undefined;
    readonly leaseOwner: string;
    readonly now: string;
    readonly leaseExpiresAt: string;
  }) => Effect.Effect<NextTurnQueueClaim | null, NextTurnQueueError>;
  readonly releaseLease: (input: {
    readonly itemId: CommandId;
    readonly leaseOwner: string;
    readonly notBefore: string;
    readonly errorCode: string;
    readonly errorDetail: string;
    readonly clearDispatchStartedAt: boolean;
    readonly consumeAttempt: boolean;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly markFailed: (input: {
    readonly itemId: CommandId;
    readonly leaseOwner: string | null;
    readonly errorCode: string;
    readonly errorDetail: string;
    readonly rejectSubmission?: true;
    readonly holdOnFailure?: true;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly complete: (input: {
    readonly itemId: CommandId;
    readonly leaseOwner?: string | undefined;
    readonly sequence?: number | undefined;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly markAwaitingDelivery: (input: {
    readonly itemId: CommandId;
    readonly leaseOwner: string;
    readonly sequence: number;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly completeDelivery: (input: {
    readonly commandId: CommandId;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly markDeliveryFailed: (input: {
    readonly commandId: CommandId;
    readonly errorCode: "delivery_rejected" | "delivery_ambiguous";
    readonly errorDetail: string;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly retryDelivery: (input: {
    readonly commandId: CommandId;
  }) => Effect.Effect<void, NextTurnQueueError>;
  readonly discardDelivery: (input: {
    readonly commandId: CommandId;
  }) => Effect.Effect<NextTurnQueueItem | null, NextTurnQueueError>;
  readonly softDelete: (input: {
    readonly itemId: CommandId;
    readonly expectedRevision?: number | undefined;
    readonly expectedUpdatedAt?: string | undefined;
  }) => Effect.Effect<NextTurnQueueItem, NextTurnQueueError>;
  readonly clear: (input: {
    readonly threadId: ThreadId;
    readonly scope: "all" | "failed";
    readonly expectedRevision: number;
    readonly keepItemIds?: ReadonlyArray<CommandId> | undefined;
  }) => Effect.Effect<ReadonlyArray<NextTurnQueueItem>, NextTurnQueueError>;
  readonly restore: (input: {
    readonly threadId: ThreadId;
    readonly itemIds: ReadonlyArray<CommandId>;
    readonly expectedRevision: number;
  }) => Effect.Effect<ReadonlyArray<NextTurnQueueItem>, NextTurnQueueError>;
  readonly duplicate: (input: {
    readonly itemId: CommandId;
    readonly expectedUpdatedAt?: string | undefined;
  }) => Effect.Effect<NextTurnQueueItem, NextTurnQueueError>;
  readonly reclaimStaleLeases: (
    liveItemIds: ReadonlySet<CommandId>,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, NextTurnQueueError>;
  readonly hardDeleteExpired: Effect.Effect<ReadonlyArray<ThreadId>, NextTurnQueueError>;
  readonly deleteForThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<NextTurnQueueItem>, NextTurnQueueError>;
  readonly deleteOrphans: Effect.Effect<ReadonlyArray<ThreadId>, NextTurnQueueError>;
  readonly drainOrphanedAttachments: Effect.Effect<void, NextTurnQueueError>;
  readonly purgeSettledSubmissions: Effect.Effect<void, NextTurnQueueError>;
  readonly summary: Effect.Effect<NextTurnQueueSummary, NextTurnQueueError>;
}

export class NextTurnQueueStore extends ServiceMap.Service<
  NextTurnQueueStore,
  NextTurnQueueStoreShape
>()("t3/nextTurnQueue/Services/NextTurnQueueStore") {}
