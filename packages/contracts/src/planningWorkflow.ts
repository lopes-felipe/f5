import { FilesystemPath } from "./baseSchemas";
import { Schema } from "effect";

import {
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
  makeEntityId,
} from "./baseSchemas";
import { ProviderModelOptions } from "./model";
import { ProviderKind } from "./providerKind";
import { ProviderStartOptions } from "./providerStartOptions";
import { WorkflowArchiveRestorations } from "./workflowArchive";
import { WorkflowStageDispatchCommandId } from "./workflowStageDispatch";
import {
  WORKFLOW_MAX_ADDITIONAL_PARTICIPANTS,
  WorkflowParticipantId,
} from "./workflowParticipants";

export const PlanningWorkflowId = makeEntityId("PlanningWorkflowId");
export type PlanningWorkflowId = typeof PlanningWorkflowId.Type;

export const WorkflowBranchId = WorkflowParticipantId;
export type WorkflowBranchId = typeof WorkflowBranchId.Type;

export const WorkflowReviewSlot = Schema.Literals(["cross", "self"]);
export type WorkflowReviewSlot = typeof WorkflowReviewSlot.Type;

export const WorkflowBranchStatus = Schema.Literals([
  "pending",
  "authoring",
  "plan_saved",
  "reviews_requested",
  "reviews_saved",
  "revising",
  "revised",
  "error",
]);
export type WorkflowBranchStatus = typeof WorkflowBranchStatus.Type;

export const WorkflowBranchErrorStage = Schema.Literals(["authoring", "revision"]);
export type WorkflowBranchErrorStage = typeof WorkflowBranchErrorStage.Type;

export const WorkflowMergeStatus = Schema.Literals([
  "not_started",
  "in_progress",
  "merged",
  "manual_review",
  "error",
]);
export type WorkflowMergeStatus = typeof WorkflowMergeStatus.Type;

export const WorkflowStepStatus = Schema.Literals(["pending", "running", "completed", "error"]);
export type WorkflowStepStatus = typeof WorkflowStepStatus.Type;

export const WorkflowImplementationStatus = Schema.Literals([
  "not_started",
  "implementing",
  "implemented",
  "code_reviews_requested",
  "code_reviews_saved",
  "applying_reviews",
  "completed",
  "error",
]);
export type WorkflowImplementationStatus = typeof WorkflowImplementationStatus.Type;

export const WorkflowModelSlot = Schema.Struct({
  provider: ProviderKind,
  model: TrimmedNonEmptyString,
  modelOptions: Schema.optional(ProviderModelOptions),
  providerOptions: Schema.optional(ProviderStartOptions),
});
export type WorkflowModelSlot = typeof WorkflowModelSlot.Type;

/** Actors beyond A and B, in roster order (C, D, ...). */
export const AdditionalWorkflowModelSlots = Schema.Array(WorkflowModelSlot).check(
  Schema.isMaxLength(WORKFLOW_MAX_ADDITIONAL_PARTICIPANTS),
);
export type AdditionalWorkflowModelSlots = typeof AdditionalWorkflowModelSlots.Type;

export const WorkflowReview = Schema.Struct({
  slot: WorkflowReviewSlot,
  /** Reviewing branch. Persisted only on runs with more than two authors. */
  reviewerBranchId: Schema.optional(WorkflowBranchId),
  threadId: ThreadId,
  outputFilePath: Schema.NullOr(TrimmedNonEmptyString),
  status: WorkflowStepStatus,
  error: Schema.NullOr(Schema.String),
  retryCount: Schema.Number.pipe(Schema.withDecodingDefault(() => 0)),
  pinnedTurnId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  pinnedAssistantMessageId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  lastRetryAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(() => null)),
  updatedAt: IsoDateTime,
});
export type WorkflowReview = typeof WorkflowReview.Type;

export const WorkflowCodeReview = Schema.Struct({
  reviewerLabel: TrimmedNonEmptyString,
  reviewerSlot: WorkflowModelSlot,
  threadId: ThreadId,
  status: WorkflowStepStatus,
  error: Schema.NullOr(Schema.String),
  pinnedTurnId: Schema.optional(TurnId),
  pinnedAssistantMessageId: Schema.optional(MessageId),
  retryCount: Schema.Number.pipe(Schema.withDecodingDefault(() => 0)),
  lastRetryAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(() => null)),
  updatedAt: IsoDateTime,
});
export type WorkflowCodeReview = typeof WorkflowCodeReview.Type;

export const WorkflowImplementationErrorStage = Schema.Literals([
  "implementation-start",
  "implementation",
  "review-setup",
  "reviewer",
  "apply-feedback",
]);
export type WorkflowImplementationErrorStage = typeof WorkflowImplementationErrorStage.Type;

export const WorkflowImplementationReviewArtifact = Schema.Struct({
  sourceThreadId: ThreadId,
  sourceTurnCount: Schema.Number,
  patchText: Schema.String,
  fullPatchHash: TrimmedNonEmptyString,
  truncated: Schema.Boolean,
  truncationReason: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type WorkflowImplementationReviewArtifact = typeof WorkflowImplementationReviewArtifact.Type;

export const WorkflowBranch = Schema.Struct({
  branchId: WorkflowBranchId,
  authorSlot: WorkflowModelSlot,
  authorThreadId: ThreadId,
  planFilePath: Schema.NullOr(TrimmedNonEmptyString),
  planTurnId: Schema.NullOr(TrimmedNonEmptyString),
  revisionTurnId: Schema.NullOr(TrimmedNonEmptyString),
  reviews: Schema.Array(WorkflowReview),
  status: WorkflowBranchStatus,
  error: Schema.NullOr(Schema.String),
  errorStage: Schema.NullOr(WorkflowBranchErrorStage).pipe(Schema.withDecodingDefault(() => null)),
  retryCount: Schema.Number.pipe(Schema.withDecodingDefault(() => 0)),
  /** Turn whose captured output (document or proposed plan) was rejected for this stage. */
  rejectedDocumentTurnId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  authorFormatRepairAttempts: Schema.optional(Schema.Number).pipe(
    Schema.withDecodingDefault(() => 0),
  ),
  revisionFormatRepairAttempts: Schema.optional(Schema.Number).pipe(
    Schema.withDecodingDefault(() => 0),
  ),
  /** Condense turns sent since the revision was captured, because its plan overflowed the merge. */
  condenseAttempts: Schema.optional(Schema.Number).pipe(Schema.withDecodingDefault(() => 0)),
  /** The branch's share of the merge, in characters, while a condense turn is in flight. */
  condenseTargetChars: Schema.optional(Schema.NullOr(Schema.Number)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  /**
   * Identity of the condense turn in flight, saved before it is dispatched: a restart resends
   * this same command, and a fresh attempt or a format repair gets a new one.
   */
  condenseCommandKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  lastRetryAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(() => null)),
  updatedAt: IsoDateTime,
});
export type WorkflowBranch = typeof WorkflowBranch.Type;

export const WorkflowMerge = Schema.Struct({
  mergeSlot: WorkflowModelSlot,
  threadId: Schema.NullOr(ThreadId),
  outputFilePath: Schema.NullOr(TrimmedNonEmptyString),
  turnId: Schema.NullOr(TrimmedNonEmptyString),
  approvedPlanId: Schema.NullOr(TrimmedNonEmptyString).pipe(Schema.withDecodingDefault(() => null)),
  status: WorkflowMergeStatus,
  error: Schema.NullOr(Schema.String),
  /** Turn whose captured output (document or proposed plan) was rejected for this stage. */
  rejectedDocumentTurnId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  formatRepairAttempts: Schema.optional(Schema.Number).pipe(Schema.withDecodingDefault(() => 0)),
  updatedAt: IsoDateTime,
});
export type WorkflowMerge = typeof WorkflowMerge.Type;

export const WorkflowStageCompletion = Schema.Struct({
  stage: Schema.Literals(["implementation", "apply-feedback"]),
  root: Schema.NullOr(CommandId),
  revision: NonNegativeInt,
  turns: Schema.Array(TurnId),
  pending: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      outcome: Schema.String,
    }),
  ),
  passive: Schema.Array(Schema.String),
  required: Schema.Array(Schema.String),
  waiting: Schema.Array(Schema.String),
  processed: Schema.Array(Schema.String),
  verifiedOutcomes: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, outcome: Schema.String })),
  ),
  waitingSince: Schema.optional(IsoDateTime),
  continuation: Schema.optional(
    Schema.Struct({
      commandId: CommandId,
      createdAt: IsoDateTime,
      results: Schema.Array(Schema.String),
    }),
  ),
  assistantMessageId: Schema.optional(MessageId),
});
export type WorkflowStageCompletion = typeof WorkflowStageCompletion.Type;

export const WorkflowImplementation = Schema.Struct({
  coordinatorApproval: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      planId: Schema.String,
      planHash: Schema.String,
      updatedAt: Schema.String,
      head: Schema.String,
      branch: Schema.String,
      destination: Schema.String,
      setup: Schema.NullOr(Schema.String),
    }),
  ),
  stageDeclarationMessageIds: Schema.optional(Schema.Array(MessageId)),
  retryDispatch: Schema.optional(
    Schema.Struct({
      createdAt: IsoDateTime,
      messageId: Schema.optional(MessageId),
    }),
  ),
  completion: Schema.optional(WorkflowStageCompletion),
  waitingReason: Schema.optional(Schema.Literals(["work", "results", "implementation"])),
  localWorkspaceRoot: Schema.optional(FilesystemPath),
  implementationDispatchCommandId: WorkflowStageDispatchCommandId,
  implementationSlot: WorkflowModelSlot,
  threadId: Schema.NullOr(ThreadId),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  worktreePath: Schema.optional(Schema.NullOr(FilesystemPath)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  runtimeMode: Schema.optional(
    Schema.Literals(["approval-required", "auto-accept-edits", "auto", "full-access"]),
  ).pipe(Schema.withDecodingDefault(() => "full-access")),
  implementationTurnId: Schema.NullOr(TrimmedNonEmptyString),
  revisionTurnId: Schema.NullOr(TrimmedNonEmptyString),
  revisionAttempt: Schema.optional(NonNegativeInt),
  revisionDispatchCommandId: WorkflowStageDispatchCommandId,
  revisionCompaction: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        recordCommandId: CommandId,
      }),
    ),
  ),
  codeReviewEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  codeReviews: Schema.Array(WorkflowCodeReview),
  status: WorkflowImplementationStatus,
  error: Schema.NullOr(Schema.String),
  errorStage: Schema.optional(Schema.NullOr(WorkflowImplementationErrorStage)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  reviewArtifact: Schema.optional(Schema.NullOr(WorkflowImplementationReviewArtifact)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  retryCount: Schema.Number.pipe(Schema.withDecodingDefault(() => 0)),
  lastRetryAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(() => null)),
  updatedAt: IsoDateTime,
});
export type WorkflowImplementation = typeof WorkflowImplementation.Type;

export const DOCUMENT_WORKFLOW_TEMPLATE_ID = "builtin.document.dual" as const;
export const DOCUMENT_WORKFLOW_BRIEF_MAX_CHARS = 24_000;
export const DOCUMENT_READER_PERSONA_MAX_CHARS = 500;
export const WorkflowDocumentType = Schema.Literals([
  "rfc",
  "one-pager",
  "adr",
  "prd",
  "runbook",
  "postmortem",
  "explainer",
  "custom",
]);
export type WorkflowDocumentType = typeof WorkflowDocumentType.Type;
export const DocumentReaderPassStatus = Schema.Literals([
  "reader_requested",
  "reader_running",
  "reader_saved",
  "polishing",
  "completed",
  "skipped",
  "error",
]);
export type DocumentReaderPassStatus = typeof DocumentReaderPassStatus.Type;
export const DocumentReaderPassErrorStage = Schema.Literals(["reader", "polish"]);
export type DocumentReaderPassErrorStage = typeof DocumentReaderPassErrorStage.Type;
export const DocumentReaderPersona = TrimmedNonEmptyString.check(
  Schema.isMaxLength(DOCUMENT_READER_PERSONA_MAX_CHARS),
);
export const DocumentReaderPass = Schema.Struct({
  status: DocumentReaderPassStatus,
  errorStage: Schema.NullOr(DocumentReaderPassErrorStage).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  error: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(() => null)),
  draftTurnId: TrimmedNonEmptyString,
  draftPlanId: TrimmedNonEmptyString,
  readerThreadId: ThreadId,
  previousReaderThreadIds: Schema.optional(Schema.Array(ThreadId)).pipe(
    Schema.withDecodingDefault(() => []),
  ),
  readerStartedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(() => null)),
  pinnedTurnId: Schema.NullOr(TrimmedNonEmptyString).pipe(Schema.withDecodingDefault(() => null)),
  pinnedAssistantMessageId: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  polishRequestedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(() => null)),
  polishTurnId: Schema.NullOr(TrimmedNonEmptyString).pipe(Schema.withDecodingDefault(() => null)),
  polishFormatRepairAttempts: Schema.Number.pipe(Schema.withDecodingDefault(() => 0)),
  retryCount: Schema.Number.pipe(Schema.withDecodingDefault(() => 0)),
  lastRetryAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(() => null)),
  updatedAt: IsoDateTime,
});
export type DocumentReaderPass = typeof DocumentReaderPass.Type;

export const PlanningWorkflow = Schema.Struct({
  id: PlanningWorkflowId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  slug: TrimmedNonEmptyString,
  templateId: Schema.optional(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(() => "builtin.planning.dual"),
  ),
  templateVersion: Schema.optional(Schema.Int).pipe(Schema.withDecodingDefault(() => 1)),
  documentType: Schema.optional(Schema.NullOr(WorkflowDocumentType)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  readerReviewEnabled: Schema.optional(Schema.Boolean).pipe(
    Schema.withDecodingDefault(() => false),
  ),
  readerPersona: Schema.optional(Schema.NullOr(DocumentReaderPersona)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  readerSlot: Schema.optional(Schema.NullOr(WorkflowModelSlot)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  readerPass: Schema.optional(Schema.NullOr(DocumentReaderPass)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  requirementPrompt: TrimmedNonEmptyString,
  plansDirectory: FilesystemPath,
  selfReviewEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  branchA: WorkflowBranch,
  branchB: WorkflowBranch,
  /** Authors beyond A and B (C, D), in roster order. Omitted on two-author runs. */
  additionalBranches: Schema.optional(Schema.Array(WorkflowBranch).check(Schema.isMaxLength(2))),
  merge: WorkflowMerge,
  implementation: Schema.NullOr(WorkflowImplementation).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  totalCostUsd: Schema.Number.pipe(Schema.withDecodingDefault(() => 0)),
  maxCostUsd: Schema.optional(Schema.NullOr(Schema.Number)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(() => null)),
  archiveRestorations: WorkflowArchiveRestorations,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type PlanningWorkflow = typeof PlanningWorkflow.Type;
