import { Schema } from "effect";
import { ThreadId, ProjectId, TrimmedNonEmptyString, NonNegativeInt } from "./baseSchemas";
import { ProviderInstanceId } from "./providerInstance";
import { ModelSelectionWire } from "./orchestration/readModel";

const id = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const text = TrimmedNonEmptyString.check(Schema.isMaxLength(8000));
const model = Schema.Struct({ instanceId: ProviderInstanceId, model: id });
const slots = Schema.Tuple([model, model]);
const common = {
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  contextTaskIds: Schema.optional(Schema.Array(id).check(Schema.isMaxLength(5))),
};
export const Delegation = Schema.Union([
  Schema.Struct({ ...common, kind: Schema.Literal("research"), prompt: text, model }),
  Schema.Struct({ ...common, kind: Schema.Literal("visual_exploration"), prompt: text, model }),
  Schema.Struct({
    ...common,
    kind: Schema.Literal("planning"),
    requirement: text,
    authors: slots,
    merge: model,
  }),
  Schema.Struct({
    ...common,
    kind: Schema.Literal("investigation"),
    requirement: text,
    investigators: slots,
    synthesis: model,
  }),
  Schema.Struct({ ...common, kind: Schema.Literal("implementation"), target: id, model }),
  Schema.Struct({
    ...common,
    kind: Schema.Literal("code_review"),
    target: id,
    reviewers: slots,
    consolidation: model,
  }),
  Schema.Struct({ ...common, kind: Schema.Literal("follow_up"), target: id, prompt: text }),
  Schema.Struct({ ...common, kind: Schema.Literal("retry"), target: id }),
]);
export type Delegation = typeof Delegation.Type;
export const CoordinatorAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("delegate"),
    rationale: text,
    tasks: Schema.Array(Delegation).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
  }),
  Schema.Struct({
    kind: Schema.Literal("ask_user"),
    rationale: text,
    question: text,
    choices: Schema.optional(Schema.Array(id).check(Schema.isMaxLength(8))),
  }),
  Schema.Struct({ kind: Schema.Literal("finish"), summary: text, evidence: text, risks: text }),
]);
export type CoordinatorAction = typeof CoordinatorAction.Type;
export const CoordinatorDecision = Schema.Struct({
  generation: NonNegativeInt,
  requestId: id,
  action: CoordinatorAction,
});
export type CoordinatorDecision = typeof CoordinatorDecision.Type;
const bounded = (max: number) => Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: max }));
export const CoordinatorLimits = Schema.Struct({
  tasks: bounded(30),
  turns: bounded(30),
  hours: bounded(8),
  maxCostUsd: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
});
export const CoordinatorGet = Schema.Struct({ threadId: ThreadId });
export const CoordinatorStart = Schema.Struct({
  threadId: ThreadId,
  goal: text,
  operationId: id,
  limits: Schema.optional(CoordinatorLimits),
});
const version = { runId: id, revision: NonNegativeInt };
export const CoordinatorControl = Schema.Struct({
  ...version,
  action: Schema.Literals(["pause", "resume", "extend", "stop", "stop_all", "cancel"]),
  taskId: Schema.optional(id),
});
export const CoordinatorRespond = Schema.Struct({
  ...version,
  checkpointId: id,
  action: Schema.Literals(["answer", "approve", "reject", "dismiss", "request_changes", "confirm"]),
  answer: Schema.optional(text),
});
export const CoordinatorChanged = Schema.Struct({ ...version, threadId: ThreadId });
export interface CoordinatorSidebar {
  readonly attention: ReadonlyArray<ThreadId>;
  readonly children: ReadonlyArray<{
    readonly parentId: ThreadId;
    readonly threadId: ThreadId | null;
    readonly workflowId: string | null;
  }>;
}
export const CoordinatorCheckpoint = Schema.Struct({
  id,
  kind: Schema.Literals(["product", "execution", "recovery"]),
  question: Schema.String,
  choices: Schema.optional(Schema.Array(id)),
  taskId: Schema.optional(id),
  fingerprint: Schema.optional(Schema.String),
});
export const CoordinatorEvidence = Schema.Struct({
  sourceId: Schema.String,
  hash: Schema.String,
  updatedAt: Schema.optional(Schema.String),
  turnId: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  worktree: Schema.optional(Schema.String),
  checkoutFingerprint: Schema.optional(Schema.String),
  unavailable: Schema.optional(Schema.Boolean),
});
export const CoordinatorTask = Schema.Struct({
  id,
  generation: NonNegativeInt,
  request: Delegation,
  threadId: Schema.optional(ThreadId),
  workflowId: Schema.optional(id),
  costUsd: Schema.optional(Schema.Number),
  status: Schema.Literals([
    "reserved",
    "dispatching",
    "running",
    "blocked",
    "succeeded",
    "failed",
    "cancelled",
    "unknown",
  ]),
  preview: Schema.String,
  evidence: Schema.optional(CoordinatorEvidence),
  approved: Schema.optional(Schema.String),
  retryOf: Schema.optional(id),
  revisionPrompt: Schema.optional(text),
  duplicateConfirmed: Schema.optional(Schema.Boolean),
  destination: Schema.optional(Schema.String),
});
export type CoordinatorTask = typeof CoordinatorTask.Type;
export const CoordinatorRun = Schema.Struct({
  ...version,
  threadId: ThreadId,
  parentTitle: Schema.String,
  projectId: ProjectId,
  checkout: Schema.String,
  goal: text,
  model: ModelSelectionWire,
  status: Schema.Literals([
    "initializing",
    "deciding",
    "dispatching",
    "waiting",
    "awaiting_user",
    "paused",
    "completed",
    "stopped",
    "failed",
  ]),
  generation: NonNegativeInt,
  limits: CoordinatorLimits,
  turns: NonNegativeInt,
  acknowledgedTasks: Schema.optional(NonNegativeInt),
  activeMs: NonNegativeInt,
  updatedAt: NonNegativeInt,
  reason: Schema.optional(Schema.String),
  checkpoint: Schema.optional(CoordinatorCheckpoint),
  decisions: Schema.Array(
    Schema.Struct({ ...CoordinatorDecision.fields, response: Schema.optional(Schema.String) }),
  ),
  tasks: Schema.Array(CoordinatorTask),
});
export type CoordinatorRun = typeof CoordinatorRun.Type;
