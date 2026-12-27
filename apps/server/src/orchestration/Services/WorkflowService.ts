import type { WorkerAdmissionError } from "@t3tools/shared/DrainableWorker";
import {
  type OrchestrationSkipDocumentReaderPassInput,
  type OrchestrationSkipDocumentReaderPassResult,
  type OrchestrationCreateWorkflowInput,
  type OrchestrationDeleteWorkflowResult,
  type OrchestrationCreateDocumentWorkflowInput,
  type OrchestrationRetryWorkflowInput,
  type OrchestrationRetryWorkflowResult,
  type PlanningWorkflow,
  type PlanningWorkflowId,
  type ProviderModelOptions,
  type ProviderStartOptions,
  type ProviderKind,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { ServiceMap } from "effect";
import type { Effect, Scope } from "effect";

export type CreateWorkflowInput = OrchestrationCreateWorkflowInput &
  Partial<
    Pick<
      OrchestrationCreateDocumentWorkflowInput,
      "readerReviewEnabled" | "readerPersona" | "reader"
    >
  >;

export interface WorkflowServiceShape {
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void, WorkerAdmissionError>;
  readonly createWorkflow: (
    input: CreateWorkflowInput,
    reservedId?: PlanningWorkflowId,
  ) => Effect.Effect<PlanningWorkflowId, Error>;
  readonly archiveWorkflow: (workflowId: PlanningWorkflowId) => Effect.Effect<void, Error>;
  readonly unarchiveWorkflow: (workflowId: PlanningWorkflowId) => Effect.Effect<void, Error>;
  readonly deleteWorkflow: (
    workflowId: PlanningWorkflowId,
    deleteThreads?: boolean,
  ) => Effect.Effect<OrchestrationDeleteWorkflowResult, Error>;
  readonly retryWorkflow: (
    input: OrchestrationRetryWorkflowInput,
    guard?: (workflow: PlanningWorkflow) => Error | undefined,
  ) => Effect.Effect<OrchestrationRetryWorkflowResult, Error>;
  readonly skipDocumentReaderPass: (
    input: OrchestrationSkipDocumentReaderPassInput,
  ) => Effect.Effect<OrchestrationSkipDocumentReaderPassResult, Error>;
  readonly startImplementation: (input: {
    approval?: {
      threadId: ThreadId;
      planId: string;
      planHash: string;
      updatedAt: string;
      head: string;
      branch: string;
      destination: string;
      setup: string | null;
    };
    workflowId: PlanningWorkflowId;
    provider: ProviderKind;
    model: string;
    modelOptions?: ProviderModelOptions;
    providerOptions?: ProviderStartOptions;
    runtimeMode?: RuntimeMode;
    codeReviewEnabled?: boolean;
    envMode?: "local" | "worktree";
    baseBranch?: string;
  }) => Effect.Effect<void, Error>;
  readonly workflowForThread: (threadId: ThreadId) => Effect.Effect<
    {
      workflow: PlanningWorkflow;
      label: string;
    } | null,
    never
  >;
}

export class WorkflowService extends ServiceMap.Service<WorkflowService, WorkflowServiceShape>()(
  "t3/orchestration/Services/WorkflowService",
) {}
