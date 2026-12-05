import { FilesystemPath } from "./baseSchemas";
import { Schema } from "effect";
import { ComputerBackendSelection } from "./computerAutomation";
import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas";
import { ProviderModelOptions } from "./model";
import { ProviderInstanceId } from "./providerInstance";
import { ShipPolicyMode } from "./shipPolicy";
import { ProviderSessionCapabilities, ProviderExtensionStatuses } from "./sessionCapabilities";
import {
  ApprovalRequestId,
  CommandId,
  EventId,
  IsoDateTime,
  ProjectId,
  ProviderItemId,
  ThreadId,
  TurnId,
} from "./baseSchemas";
import {
  ChatAttachment,
  ModelSelection,
  ProjectMemory,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderApprovalDecision,
  ProviderApprovalPolicy,
  ProviderInteractionMode,
  ProviderKind,
  ProviderRequestKind,
  ProviderSandboxMode,
  ProviderStartOptions,
  ProviderUserInputAnswers,
  ReadOnlyEnforcement,
  WorkflowTurnExecutionProfile,
  RuntimeMode,
  ThreadSessionNotes,
} from "./orchestration";

const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
const ProviderSessionStatus = Schema.Literals([
  "connecting",
  "ready",
  "running",
  "error",
  "closed",
]);

export const ProviderSession = Schema.Struct({
  extensionStatuses: Schema.optional(ProviderExtensionStatuses),
  provider: ProviderKind,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  status: ProviderSessionStatus,
  runtimeMode: RuntimeMode,
  cwd: Schema.optional(FilesystemPath),
  model: Schema.optional(TrimmedNonEmptyStringSchema),
  threadId: ThreadId,
  resumeCursor: Schema.optional(Schema.Unknown),
  activeTurnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  lastError: Schema.optional(TrimmedNonEmptyStringSchema),
  /**
   * Set by an adapter on a read-only stage it started: the enforcement the stage actually runs
   * under, which can be stricter than the one requested (Codex under managed requirements).
   */
  readOnlyEnforcement: Schema.optional(ReadOnlyEnforcement),
  /** Set by ProviderService for the session generation it started or resumed. */
  capabilities: Schema.optional(ProviderSessionCapabilities),
  computerBackendSelection: Schema.optional(ComputerBackendSelection),
  computerToolsInstalled: Schema.optional(Schema.Boolean),
  computerConfigurationFingerprint: Schema.optional(Schema.String),
  chromeConfigurationFingerprint: Schema.optionalKey(Schema.String),
});
export type ProviderSession = typeof ProviderSession.Type;

export const ProviderSessionStartInput = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.optional(ProjectId),
  provider: Schema.optional(ProviderKind),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  cwd: Schema.optional(FilesystemPath),
  projectTitle: Schema.optional(TrimmedNonEmptyStringSchema),
  threadTitle: Schema.optional(TrimmedNonEmptyStringSchema),
  /** The effective Branch prefix, for the branch-naming guidance agents receive. */
  branchNamePrefix: Schema.optional(Schema.String),
  /** The project's effective ship policy mode, for the delivery guidance agents receive. */
  shipPolicyMode: Schema.optional(ShipPolicyMode),
  turnCount: Schema.optional(NonNegativeInt),
  priorWorkSummary: Schema.optional(TrimmedNonEmptyStringSchema),
  preservedTranscriptBefore: Schema.optional(TrimmedNonEmptyStringSchema),
  preservedTranscriptAfter: Schema.optional(TrimmedNonEmptyStringSchema),
  restoredRecentFileRefs: Schema.optional(Schema.Array(TrimmedNonEmptyStringSchema)),
  restoredActivePlan: Schema.optional(TrimmedNonEmptyStringSchema),
  restoredTasks: Schema.optional(Schema.Array(TrimmedNonEmptyStringSchema)),
  sessionNotes: Schema.optional(ThreadSessionNotes),
  projectMemories: Schema.optional(Schema.Array(ProjectMemory)),
  model: Schema.optional(TrimmedNonEmptyStringSchema),
  modelOptions: Schema.optional(ProviderModelOptions),
  modelSelection: Schema.optional(ModelSelection),
  interactionMode: Schema.optional(ProviderInteractionMode),
  workflowExecutionProfile: Schema.optional(WorkflowTurnExecutionProfile),
  /** Resolved by the provider service for read-only workflow stages; adapters launch to match. */
  readOnlyEnforcement: Schema.optional(ReadOnlyEnforcement),
  /** Started for an automation's turn: nobody is there to answer a consent dialog. */
  unattended: Schema.optional(Schema.Boolean),
  /** Start a new native conversation and discard any previously stored cursor. */
  discardResumeCursor: Schema.optional(Schema.Boolean),
  resumeCursor: Schema.optional(Schema.Unknown),
  approvalPolicy: Schema.optional(ProviderApprovalPolicy),
  sandboxMode: Schema.optional(ProviderSandboxMode),
  providerOptions: Schema.optional(ProviderStartOptions),
  runtimeMode: RuntimeMode,
});
export type ProviderSessionStartInput = typeof ProviderSessionStartInput.Type;

export const ProviderSendTurnInput = Schema.Struct({
  /** Internal queue admission for already-buffered native output; never a new prompt. */
  continuationRequestId: Schema.optional(
    TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(128)),
  ),

  /** Server-supplied latest app state; kept separate from the user message limit. */
  mcpAppContext: Schema.optional(Schema.String.check(Schema.isMaxLength(256 * 1024))),
  /** Server-controlled attribution; never accepts native SDK origin objects. */
  submissionSource: Schema.optional(Schema.Literals(["human", "automation"])),
  threadId: ThreadId,
  deliveryId: Schema.optional(CommandId),
  expectedTurnId: Schema.optional(TurnId),
  /** Steering only: the session generation the browser saw. */
  expectedSessionGeneration: Schema.optional(NonNegativeInt),
  input: Schema.optional(
    TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
  model: Schema.optional(TrimmedNonEmptyStringSchema),
  modelOptions: Schema.optional(ProviderModelOptions),
  modelSelection: Schema.optional(ModelSelection),
  interactionMode: Schema.optional(ProviderInteractionMode),
  workflowExecutionProfile: Schema.optional(WorkflowTurnExecutionProfile),
});
export type ProviderSendTurnInput = typeof ProviderSendTurnInput.Type;

/**
 * Thread activity recorded when a provider switch handed the conversation to
 * the next agent. Its payload carries endpoints, modes and counts, never text.
 */
export const PROVIDER_CONTEXT_HANDOFF_ACTIVITY_KIND = "provider.context-handoff";

export const ProviderTurnStartResult = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  resumeCursor: Schema.optional(Schema.Unknown),
});
export type ProviderTurnStartResult = typeof ProviderTurnStartResult.Type;

export const ProviderInterruptTurnInput = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
});
export type ProviderInterruptTurnInput = typeof ProviderInterruptTurnInput.Type;

export const ProviderStopSessionInput = Schema.Struct({
  threadId: ThreadId,
});
export type ProviderStopSessionInput = typeof ProviderStopSessionInput.Type;

export const ProviderRespondToRequestInput = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
});
export type ProviderRespondToRequestInput = typeof ProviderRespondToRequestInput.Type;

export const ProviderRespondToUserInputInput = Schema.Struct({
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
});
export type ProviderRespondToUserInputInput = typeof ProviderRespondToUserInputInput.Type;

const ProviderEventKind = Schema.Literals(["session", "notification", "request", "error"]);

export const ProviderEvent = Schema.Struct({
  sessionGeneration: Schema.optional(NonNegativeInt),
  id: EventId,
  kind: ProviderEventKind,
  provider: ProviderKind,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  threadId: ThreadId,
  createdAt: IsoDateTime,
  method: TrimmedNonEmptyStringSchema,
  message: Schema.optional(TrimmedNonEmptyStringSchema),
  turnId: Schema.optional(TurnId),
  itemId: Schema.optional(ProviderItemId),
  requestId: Schema.optional(ApprovalRequestId),
  requestKind: Schema.optional(ProviderRequestKind),
  textDelta: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown),
});
export type ProviderEvent = typeof ProviderEvent.Type;
