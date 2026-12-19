import { makeScheduledTaskStore } from "../../scheduledTasks/Store.ts";
import { isApprovalClosingActivity } from "@t3tools/shared/pendingActivityWindow";
import {
  makeScheduledRunProjector,
  SCHEDULED_RUN_EVENT_TYPES,
} from "../../scheduledTasks/projector.ts";
import { retainNativeTurnRows } from "@t3tools/shared/nativeHistoryReconciliation";
import { effectiveThreadReferenceIds } from "@t3tools/shared/threadReferences";
import { readSubmissionSource } from "../../provider/submissionProvenance.ts";
import { makeStreamingProjectionUpdates } from "../../persistence/streamingProjectionUpdates.ts";
import { PerformanceStageProbe, measurePerformanceStage } from "../../observability/Metrics.ts";
import {
  ELICITATION_SUBMITTED_ACTIVITY_KIND,
  projectPendingUserInputs,
} from "@t3tools/shared/pendingUserInputs";
import { PendingUserInput } from "@t3tools/contracts";
import {
  ApprovalRequestId,
  type ChatAttachment,
  type OrchestrationEvent,
  ThreadTurnStartCommand,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Cause, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect";
import { mergeSessionCapabilities } from "../../provider/sessionCapabilities.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  estimateModelContextWindowTokens,
  estimateContextTokensAfterMessageUpdate,
  estimateMessageContextCharacters,
  roughTokenEstimateFromCharacters,
} from "@t3tools/shared/model";

import { toPersistenceSqlError, type ProjectionRepositoryError } from "../../persistence/Errors.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { ProjectionPendingApprovalRepository } from "../../persistence/Services/ProjectionPendingApprovals.ts";
import { ProjectionCodeReviewWorkflowRepository } from "../../persistence/Services/ProjectionCodeReviewWorkflows.ts";
import { ProjectionInvestigationWorkflowRepository } from "../../persistence/Services/ProjectionInvestigationWorkflows.ts";
import { ProjectionPlanningWorkflowRepository } from "../../persistence/Services/ProjectionPlanningWorkflows.ts";
import { ProjectionProjectRepository } from "../../persistence/Services/ProjectionProjects.ts";
import { ProjectionProjectMemoryRepository } from "../../persistence/Services/ProjectionProjectMemories.ts";
import { ProjectionProjectSkillRepository } from "../../persistence/Services/ProjectionProjectSkills.ts";
import { ProjectionStateRepository } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionThreadActivityRepository } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { type ProjectionThreadActivity } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadCommandExecutionRepository } from "../../persistence/Services/ProjectionThreadCommandExecutions.ts";
import { ProjectionThreadFileChangeRepository } from "../../persistence/Services/ProjectionThreadFileChanges.ts";
import {
  type ProjectionThreadMessage,
  ProjectionThreadMessageRepository,
} from "../../persistence/Services/ProjectionThreadMessages.ts";
import {
  type ProjectionThreadProposedPlan,
  ProjectionThreadProposedPlanRepository,
} from "../../persistence/Services/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSessionRepository } from "../../persistence/Services/ProjectionThreadSessions.ts";
import {
  type ProjectionTurn,
  ProjectionTurnRepository,
} from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionPendingApprovalRepositoryLive } from "../../persistence/Layers/ProjectionPendingApprovals.ts";
import { ProjectionCodeReviewWorkflowRepositoryLive } from "../../persistence/Layers/ProjectionCodeReviewWorkflows.ts";
import { ProjectionInvestigationWorkflowRepositoryLive } from "../../persistence/Layers/ProjectionInvestigationWorkflows.ts";
import { ProjectionPlanningWorkflowRepositoryLive } from "../../persistence/Layers/ProjectionPlanningWorkflows.ts";
import { ProjectionProjectRepositoryLive } from "../../persistence/Layers/ProjectionProjects.ts";
import { ProjectionProjectMemoryRepositoryLive } from "../../persistence/Layers/ProjectionProjectMemories.ts";
import { ProjectionProjectSkillRepositoryLive } from "../../persistence/Layers/ProjectionProjectSkills.ts";
import { ProjectionStateRepositoryLive } from "../../persistence/Layers/ProjectionState.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadCommandExecutionRepositoryLive } from "../../persistence/Layers/ProjectionThreadCommandExecutions.ts";
import { ProjectionThreadFileChangeRepositoryLive } from "../../persistence/Layers/ProjectionThreadFileChanges.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionThreadProposedPlanRepositoryLive } from "../../persistence/Layers/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSessionRepositoryLive } from "../../persistence/Layers/ProjectionThreadSessions.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadRepositoryLive } from "../../persistence/Layers/ProjectionThreads.ts";
import { UsageFactRepositoryLive } from "../../persistence/Layers/UsageFacts.ts";
import { UsageFactRepository } from "../../persistence/Services/UsageFacts.ts";
import { ServerConfig } from "../../config.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import { truncateCommandTranscriptOutput } from "../outputTruncation.ts";
import { canRepairErroredTurnFromSuccessfulSettlement } from "../turnStateTransitions.ts";
import { revertTaskToolState } from "@t3tools/shared/claudeTaskToolProjection";
import { REASONING_STATUS_ACTIVITY_KIND } from "@t3tools/shared/orchestrationActivityPayload";
import { readTurnAssistantMessages } from "../turnAssistantMessage.ts";
import { MessageId } from "@t3tools/contracts";
import { markWorkflowBenchmarkReverted } from "../workflowBenchmarkPersistence.ts";

export const ORCHESTRATION_PROJECTOR_NAMES = {
  projects: "projection.projects",
  projectMemories: "projection.project-memories",
  projectSkills: "projection.project-skills",
  threads: "projection.threads",
  threadPullRequests: "projection.thread-pull-requests",
  threadMessages: "projection.thread-messages",
  threadProposedPlans: "projection.thread-proposed-plans",
  threadActivities: "projection.thread-activities",
  threadCommandExecutions: "projection.thread-command-executions",
  threadFileChanges: "projection.thread-file-changes",
  threadSessions: "projection.thread-sessions",
  threadTurns: "projection.thread-turns",
  checkpoints: "projection.checkpoints",
  pendingApprovals: "projection.pending-approvals",
  pendingUserInputs: "projection.pending-user-inputs",
  planningWorkflows: "projection.planning-workflows",
  codeReviewWorkflows: "projection.code-review-workflows",
  investigationWorkflows: "projection.investigation-workflows",
  usageFacts: "projection.usage-facts",
  scheduledTaskRuns: "scheduledTaskRuns",
} as const;

type ProjectorName =
  (typeof ORCHESTRATION_PROJECTOR_NAMES)[keyof typeof ORCHESTRATION_PROJECTOR_NAMES];

interface ProjectorDefinition {
  readonly name: ProjectorName;
  /**
   * Event types this projector reacts to. When set, bootstrap catch-up reads
   * only these types from the event store, so the payloads of every other event
   * are never decoded. Live dispatch uses the same filter.
   */
  readonly eventTypes?: ReadonlyArray<OrchestrationEvent["type"]>;
  readonly apply: (
    event: OrchestrationEvent,
    attachmentSideEffects: AttachmentSideEffects,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

interface AttachmentSideEffects {
  readonly deletedThreadIds: Set<string>;
  readonly filesToDelete: Map<string, string>;
}

/**
 * Event types the pending-user-inputs projector reacts to. Used both as its
 * bootstrap filter and as the guard inside its `apply`, so handling a new type
 * means adding it here, which also makes catch-up read it.
 */
const PENDING_USER_INPUT_EVENT_TYPES = [
  "thread.activity-appended",
  "thread.user-input-resolved",
  "thread.reverted",
  "thread.session-set",
] as const satisfies ReadonlyArray<OrchestrationEvent["type"]>;

type PendingUserInputEvent = Extract<
  OrchestrationEvent,
  { readonly type: (typeof PENDING_USER_INPUT_EVENT_TYPES)[number] }
>;

const isPendingUserInputEvent = (event: OrchestrationEvent): event is PendingUserInputEvent =>
  (PENDING_USER_INPUT_EVENT_TYPES as ReadonlyArray<string>).includes(event.type);

const makeAttachmentSideEffects = (): AttachmentSideEffects => ({
  deletedThreadIds: new Set<string>(),
  filesToDelete: new Map<string, string>(),
});

/** Events applied per SQLite transaction during bootstrap catch-up. */
const BOOTSTRAP_BATCH_SIZE = 500;
/** Log catch-up progress every this many batches. */
const BOOTSTRAP_PROGRESS_LOG_EVERY_BATCHES = 20;

const materializeAttachmentsForProjection = Effect.fn(
  (input: { readonly attachments: ReadonlyArray<ChatAttachment> }) =>
    Effect.succeed(input.attachments.length === 0 ? [] : input.attachments),
);

function extractActivityRequestId(payload: unknown): ApprovalRequestId | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const requestId = (payload as Record<string, unknown>).requestId;
  return typeof requestId === "string" ? ApprovalRequestId.makeUnsafe(requestId) : null;
}

type RevertSelection = Extract<OrchestrationEvent, { type: "thread.reverted" }>["payload"];
function retainedProjectionTurns(
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
  selection?: RevertSelection,
) {
  if (selection?.removedTurnIds)
    return retainNativeTurnRows(turns, new Set(selection.removedTurnIds));
  if (selection?.retainedTurnIds) {
    const retained = new Set(selection.retainedTurnIds);
    return turns.filter((turn) => turn.turnId !== null && retained.has(turn.turnId));
  }
  return turns
    .filter((turn) => turn.turnId !== null)
    .toSorted((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    .slice(0, turnCount);
}

function retainProjectionMessagesAfterRevert(
  messages: ReadonlyArray<ProjectionThreadMessage>,
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
  selection?: RevertSelection,
): ReadonlyArray<ProjectionThreadMessage> {
  if (selection?.removedTurnIds) {
    const removedMessages = new Set(selection.removedMessageIds ?? []);
    return retainNativeTurnRows(messages, new Set(selection.removedTurnIds)).filter(
      (message) => !removedMessages.has(message.messageId),
    );
  }
  const retainedMessageIds = new Set<string>();
  const retainedTurnIds = new Set<string>();
  const keptTurns = retainedProjectionTurns(turns, turnCount, selection);
  for (const turn of keptTurns) {
    if (turn.turnId !== null) {
      retainedTurnIds.add(turn.turnId);
    }
    if (turn.pendingMessageId !== null) {
      retainedMessageIds.add(turn.pendingMessageId);
    }
    if (turn.assistantMessageId !== null) {
      retainedMessageIds.add(turn.assistantMessageId);
    }
  }

  for (const message of messages) {
    if (message.role === "system") {
      retainedMessageIds.add(message.messageId);
      continue;
    }
    if (message.turnId !== null && retainedTurnIds.has(message.turnId)) {
      retainedMessageIds.add(message.messageId);
    }
  }

  const retainedUserCount = messages.filter(
    (message) => message.role === "user" && retainedMessageIds.has(message.messageId),
  ).length;
  const missingUserCount = Math.max(0, turnCount - retainedUserCount);
  if (missingUserCount > 0) {
    const fallbackUserMessages = messages
      .filter(
        (message) =>
          message.role === "user" &&
          !retainedMessageIds.has(message.messageId) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.messageId.localeCompare(right.messageId),
      )
      .slice(0, missingUserCount);
    for (const message of fallbackUserMessages) {
      retainedMessageIds.add(message.messageId);
    }
  }

  const retainedAssistantCount = messages.filter(
    (message) => message.role === "assistant" && retainedMessageIds.has(message.messageId),
  ).length;
  const missingAssistantCount = Math.max(0, turnCount - retainedAssistantCount);
  if (missingAssistantCount > 0) {
    const fallbackAssistantMessages = messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          !retainedMessageIds.has(message.messageId) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.messageId.localeCompare(right.messageId),
      )
      .slice(0, missingAssistantCount);
    for (const message of fallbackAssistantMessages) {
      retainedMessageIds.add(message.messageId);
    }
  }

  return messages.filter((message) => retainedMessageIds.has(message.messageId));
}

function projectionMessageCharacters(
  message:
    | Pick<ProjectionThreadMessage, "text" | "reasoningText" | "attachments">
    | {
        readonly text: string;
        readonly reasoningText?: string | undefined;
        readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
      },
): number {
  return estimateMessageContextCharacters({
    text: message.text,
    reasoningText: message.reasoningText,
    attachmentNames: message.attachments?.map((attachment) => attachment.name),
  });
}

function resolveProjectedMessageState(
  existingMessage: ProjectionThreadMessage | undefined,
  payload: Extract<OrchestrationEvent, { type: "thread.message-sent" }>["payload"],
): {
  readonly text: string;
  readonly reasoningText?: string | undefined;
  readonly skillCall?: ProjectionThreadMessage["skillCall"] | undefined;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
} {
  const text = payload.replace
    ? payload.text
    : existingMessage && payload.streaming
      ? `${existingMessage.text}${payload.text}`
      : existingMessage && payload.text.length === 0 && !payload.replaceText
        ? existingMessage.text
        : payload.text;
  const reasoningText = payload.replace
    ? payload.reasoningText
    : payload.reasoningText !== undefined
      ? existingMessage && payload.streaming
        ? `${existingMessage.reasoningText ?? ""}${payload.reasoningText}`
        : existingMessage && payload.reasoningText.length === 0
          ? existingMessage.reasoningText
          : payload.reasoningText
      : existingMessage?.reasoningText;
  const skillCall = payload.skillCall ?? existingMessage?.skillCall;
  const attachments = payload.attachments ?? existingMessage?.attachments;

  return {
    text,
    ...(reasoningText !== undefined ? { reasoningText } : {}),
    ...(skillCall !== undefined ? { skillCall } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  };
}

function previousProjectedMessageCharacters(
  currentMessage: ProjectionThreadMessage | undefined,
  payload: Extract<OrchestrationEvent, { type: "thread.message-sent" }>["payload"],
): number {
  if (!currentMessage) {
    return 0;
  }

  if (!payload.streaming && (payload.role === "user" || payload.createdAt === payload.updatedAt)) {
    return 0;
  }

  if (!payload.streaming) {
    return projectionMessageCharacters(currentMessage);
  }

  const currentReasoningText = currentMessage.reasoningText ?? "";
  const previousText = currentMessage.text.endsWith(payload.text)
    ? currentMessage.text.slice(0, Math.max(0, currentMessage.text.length - payload.text.length))
    : currentMessage.text;
  const previousReasoningText =
    payload.reasoningText !== undefined && currentReasoningText.endsWith(payload.reasoningText)
      ? currentReasoningText.slice(
          0,
          Math.max(0, currentReasoningText.length - payload.reasoningText.length),
        )
      : currentMessage.reasoningText;

  return estimateMessageContextCharacters({
    text: previousText,
    reasoningText: previousReasoningText,
    attachmentNames: currentMessage.attachments?.map((attachment) => attachment.name),
  });
}

function estimateThreadContextTokensFromMessages(
  messages: ReadonlyArray<ProjectionThreadMessage>,
): number {
  return roughTokenEstimateFromCharacters(
    messages.reduce((sum, message) => sum + projectionMessageCharacters(message), 0),
  );
}

/** Incremental estimate from the already-projected message; needs only that one row. */
function estimateThreadContextTokensAfterMessageEvent(input: {
  readonly currentMessage: ProjectionThreadMessage | undefined;
  readonly payload: Extract<OrchestrationEvent, { type: "thread.message-sent" }>["payload"];
  readonly estimatedContextTokens: number;
}): number {
  return estimateContextTokensAfterMessageUpdate({
    previousEstimatedContextTokens: input.estimatedContextTokens,
    previousMessageCharacters: previousProjectedMessageCharacters(
      input.currentMessage,
      input.payload,
    ),
    nextMessageCharacters: input.currentMessage
      ? projectionMessageCharacters(input.currentMessage)
      : 0,
  });
}

function retainProjectionActivitiesAfterRevert(
  activities: ReadonlyArray<ProjectionThreadActivity>,
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
  selection?: RevertSelection,
): ReadonlyArray<ProjectionThreadActivity> {
  if (selection?.removedTurnIds)
    return retainNativeTurnRows(activities, new Set(selection.removedTurnIds));
  const retainedTurnIds = new Set<string>(
    retainedProjectionTurns(turns, turnCount, selection).flatMap((turn) =>
      turn.turnId === null ? [] : [turn.turnId],
    ),
  );
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainProjectionProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<ProjectionThreadProposedPlan>,
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
  selection?: RevertSelection,
): ReadonlyArray<ProjectionThreadProposedPlan> {
  if (selection?.removedTurnIds)
    return retainNativeTurnRows(proposedPlans, new Set(selection.removedTurnIds));
  const retainedTurnIds = new Set<string>(
    retainedProjectionTurns(turns, turnCount, selection).flatMap((turn) =>
      turn.turnId === null ? [] : [turn.turnId],
    ),
  );
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

const runAttachmentSideEffects = Effect.fn(function* (sideEffects: AttachmentSideEffects) {
  const serverConfig = yield* Effect.service(ServerConfig);
  const fileSystem = yield* Effect.service(FileSystem.FileSystem);
  const path = yield* Effect.service(Path.Path);

  const attachmentsRootDir = serverConfig.attachmentsDir;

  yield* Effect.forEach(
    sideEffects.filesToDelete.entries(),
    ([attachmentId, absolutePath]) =>
      Effect.gen(function* () {
        const root = path.resolve(attachmentsRootDir);
        const target = path.resolve(absolutePath);
        if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
          yield* Effect.logWarning("skipping attachment cleanup outside storage root", {
            attachmentId,
            target,
          });
          return;
        }
        yield* fileSystem.remove(target, { force: true });
      }),
    { concurrency: 1 },
  );
});

const makeOrchestrationProjectionPipeline = Effect.gen(function* () {
  const probe = yield* PerformanceStageProbe;
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* OrchestrationEventStore;
  const projectionStateRepository = yield* ProjectionStateRepository;
  const projectionProjectRepository = yield* ProjectionProjectRepository;
  const projectionProjectMemoryRepository = yield* ProjectionProjectMemoryRepository;
  const projectionProjectSkillRepository = yield* ProjectionProjectSkillRepository;
  const projectionThreadRepository = yield* ProjectionThreadRepository;
  const projectionThreadMessageRepository = yield* ProjectionThreadMessageRepository;

  // Streaming emits a message-sent event per delta, so only the null-estimate
  // recompute may read the whole thread; verified appends use just delta lengths.
  const appendedStreamingEvents = new WeakSet<OrchestrationEvent>();
  const streamingUpdates = makeStreamingProjectionUpdates(sql);
  const estimateContextTokensForMessageEvent = (
    event: Extract<OrchestrationEvent, { type: "thread.message-sent" }>,
    estimatedContextTokens: number | null,
  ) => {
    const payload = event.payload;
    if (event.metadata.importedHistoryEstimatedTokens !== undefined)
      return Effect.succeed(event.metadata.importedHistoryEstimatedTokens);
    // The message projector already verified the full identity and appended
    // this exact metadata-free delta inside the same command transaction.
    if (estimatedContextTokens !== null && appendedStreamingEvents.has(event))
      return Effect.succeed(
        estimateContextTokensAfterMessageUpdate({
          previousEstimatedContextTokens: estimatedContextTokens,
          previousMessageCharacters: 0,
          nextMessageCharacters: payload.text.length + (payload.reasoningText?.length ?? 0),
        }),
      );
    return estimatedContextTokens === null
      ? projectionThreadMessageRepository
          .listByThreadId({ threadId: payload.threadId })
          .pipe(Effect.map(estimateThreadContextTokensFromMessages))
      : projectionThreadMessageRepository
          .getByMessageId({ threadId: payload.threadId, messageId: payload.messageId })
          .pipe(
            Effect.map((currentMessage) =>
              estimateThreadContextTokensAfterMessageEvent({
                currentMessage: Option.getOrUndefined(currentMessage),
                payload,
                estimatedContextTokens,
              }),
            ),
          );
  };
  const projectionThreadProposedPlanRepository = yield* ProjectionThreadProposedPlanRepository;
  const projectionThreadActivityRepository = yield* ProjectionThreadActivityRepository;
  const projectionThreadCommandExecutionRepository =
    yield* ProjectionThreadCommandExecutionRepository;
  const projectionThreadFileChangeRepository = yield* ProjectionThreadFileChangeRepository;
  const projectionThreadSessionRepository = yield* ProjectionThreadSessionRepository;
  const projectionTurnRepository = yield* ProjectionTurnRepository;
  const projectionPendingApprovalRepository = yield* ProjectionPendingApprovalRepository;
  const projectionPlanningWorkflowRepository = yield* ProjectionPlanningWorkflowRepository;
  const projectionCodeReviewWorkflowRepository = yield* ProjectionCodeReviewWorkflowRepository;
  const projectionInvestigationWorkflowRepository =
    yield* ProjectionInvestigationWorkflowRepository;
  const usageFactRepository = yield* UsageFactRepository;

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig;

  const applyProjectsProjection: ProjectorDefinition["apply"] = (event, _attachmentSideEffects) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "project.created":
          yield* projectionProjectRepository.upsert({
            projectId: event.payload.projectId,
            kind: event.payload.kind,
            title: event.payload.title,
            workspaceRoot: event.payload.workspaceRoot,
            defaultModel: event.payload.defaultModel,
            defaultModelSelection: event.payload.defaultModelSelection ?? null,
            defaultEnvMode: event.payload.defaultEnvMode,
            icon: event.payload.icon,
            scripts: event.payload.scripts,
            createdAt: event.payload.createdAt,
            updatedAt: event.payload.updatedAt,
            deletedAt: null,
          });
          return;

        case "project.meta-updated": {
          const existingRow = yield* projectionProjectRepository.getById({
            projectId: event.payload.projectId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionProjectRepository.upsert({
            ...existingRow.value,
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.pinned !== undefined ? { pinned: event.payload.pinned } : {}),
            ...(event.payload.archived !== undefined ? { archived: event.payload.archived } : {}),
            ...(event.payload.workspaceRoot !== undefined
              ? { workspaceRoot: event.payload.workspaceRoot }
              : {}),
            ...(event.payload.defaultModel !== undefined
              ? { defaultModel: event.payload.defaultModel }
              : {}),
            ...(event.payload.defaultModelSelection !== undefined
              ? { defaultModelSelection: event.payload.defaultModelSelection }
              : {}),
            ...(event.payload.defaultEnvMode !== undefined
              ? { defaultEnvMode: event.payload.defaultEnvMode }
              : {}),
            ...(event.payload.icon !== undefined ? { icon: event.payload.icon } : {}),
            ...(event.payload.scripts !== undefined ? { scripts: event.payload.scripts } : {}),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "project.deleted": {
          const existingRow = yield* projectionProjectRepository.getById({
            projectId: event.payload.projectId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionProjectRepository.upsert({
            ...existingRow.value,
            deletedAt: event.payload.deletedAt,
            updatedAt: event.payload.deletedAt,
          });
          return;
        }

        default:
          return;
      }
    });

  const applyPlanningWorkflowsProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "project.workflow-created":
        case "project.workflow-upserted":
          yield* projectionPlanningWorkflowRepository.upsert(event.payload.workflow);
          return;

        case "project.workflow-deleted":
          yield* projectionPlanningWorkflowRepository.deleteById({
            workflowId: event.payload.workflowId,
            deletedAt: event.payload.deletedAt,
          });
          return;

        default:
          return;
      }
    });

  const applyProjectMemoriesProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "project.memory-saved":
        case "project.memory-updated":
          yield* projectionProjectMemoryRepository.upsert({
            memoryId: event.payload.memory.id,
            projectId: event.payload.projectId,
            scope: event.payload.memory.scope,
            type: event.payload.memory.type,
            name: event.payload.memory.name,
            description: event.payload.memory.description,
            body: event.payload.memory.body,
            createdAt: event.payload.memory.createdAt,
            updatedAt: event.payload.memory.updatedAt,
            deletedAt: event.payload.memory.deletedAt,
          });
          return;

        case "project.memory-deleted": {
          const existingRow = yield* projectionProjectMemoryRepository.getById({
            memoryId: event.payload.memoryId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionProjectMemoryRepository.upsert({
            ...existingRow.value,
            deletedAt: event.payload.deletedAt,
            updatedAt: event.payload.deletedAt,
          });
          return;
        }

        default:
          return;
      }
    });

  const applyProjectSkillsProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "project.skills-replaced":
          yield* projectionProjectSkillRepository.replaceForProject({
            projectId: event.payload.projectId,
            skills: event.payload.skills,
          });
          return;

        case "project.deleted":
          yield* projectionProjectSkillRepository.deleteByProjectId({
            projectId: event.payload.projectId,
          });
          return;

        default:
          return;
      }
    });

  const applyCodeReviewWorkflowsProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "project.code-review-workflow-created":
        case "project.code-review-workflow-upserted":
          yield* projectionCodeReviewWorkflowRepository.upsert(event.payload.workflow);
          return;

        case "project.code-review-workflow-deleted":
          yield* projectionCodeReviewWorkflowRepository.deleteById({
            workflowId: event.payload.workflowId,
            deletedAt: event.payload.deletedAt,
          });
          return;

        default:
          return;
      }
    });

  const applyInvestigationWorkflowsProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "project.investigation-workflow-created":
        case "project.investigation-workflow-upserted":
        case "project.debug-workflow-created":
        case "project.debug-workflow-upserted":
          yield* projectionInvestigationWorkflowRepository.upsert(event.payload.workflow);
          return;

        case "project.investigation-workflow-deleted":
        case "project.debug-workflow-deleted":
          yield* projectionInvestigationWorkflowRepository.deleteById({
            workflowId: event.payload.workflowId,
            deletedAt: event.payload.deletedAt,
          });
          return;

        default:
          return;
      }
    });

  const applyThreadsProjection: ProjectorDefinition["apply"] = (event, attachmentSideEffects) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.created":
          yield* projectionThreadRepository.upsert({
            threadId: event.payload.threadId,
            projectId: event.payload.projectId,
            title: event.payload.title,
            model: event.payload.model,
            modelSelection: event.payload.modelSelection ?? null,
            runtimeMode: event.payload.runtimeMode,
            interactionMode: event.payload.interactionMode,
            branch: event.payload.branch,
            worktreePath: event.payload.worktreePath,
            scratchPath: event.payload.scratchPath,
            ...(event.payload.sideChatOf ? { sideChatOf: event.payload.sideChatOf } : {}),
            latestTurnId: null,
            tasks: [],
            tasksTurnId: null,
            tasksUpdatedAt: null,
            compaction: null,
            estimatedContextTokens: null,
            modelContextWindowTokens: estimateModelContextWindowTokens(event.payload.model),
            sessionNotes: null,
            scheduledOrigin: event.payload.scheduledOrigin ?? null,
            threadReferences: event.payload.threadReferences ?? [],
            archivedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            titleSource: event.payload.titleSource ?? "legacy",
            titleRevision: event.payload.titleRevision ?? 0,
            titleUpdatedAt: event.payload.titleUpdatedAt ?? null,
            titleRegenerationRequestId: null,
            titleRegenerationStartedAt: null,
            createdAt: event.payload.createdAt,
            lastInteractionAt: event.payload.createdAt,
            updatedAt: event.payload.updatedAt,
            deletedAt: null,
          });
          return;

        case "thread.settled":
        case "thread.unsettled":
        case "thread.auto-settle-changed": {
          if (event.type === "thread.unsettled")
            yield* sql`UPDATE projection_threads SET last_unsettled_at=${event.occurredAt} WHERE thread_id=${event.payload.threadId}`.pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.lastUnsettledAt")),
            );
          const existing = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existing)) return;
          yield* projectionThreadRepository.upsert({
            ...existing.value,
            updatedAt: event.occurredAt,
            ...(event.type === "thread.settled"
              ? { settledAt: event.payload.settledAt, settledBy: event.payload.settledBy }
              : event.type === "thread.unsettled"
                ? { settledAt: null, settledBy: null, lastInteractionAt: event.occurredAt }
                : { autoSettleDisabled: !event.payload.enabled }),
          });
          return;
        }
        case "thread.archived": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            archivedAt: event.payload.archivedAt,
            settledAt: null,
            settledBy: null,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            titleRegenerationRequestId: null,
            titleRegenerationStartedAt: null,
            updatedAt: event.occurredAt,
          });
          if (event.payload.pinRevision !== undefined) {
            yield* sql`
              UPDATE projection_thread_pin_state
              SET revision = ${event.payload.pinRevision}
              WHERE singleton_id = 1
            `.pipe(
              Effect.mapError(
                toPersistenceSqlError("ProjectionPipeline.threadArchived:updatePinRevision"),
              ),
            );
          }
          return;
        }

        case "thread.unarchived": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            archivedAt: null,
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.pins-replaced":
        case "thread.legacy-pins-imported": {
          const currentPins = yield* sql<{
            readonly threadId: string;
            readonly pinnedAt: string;
          }>`
            SELECT thread_id AS "threadId", pinned_at AS "pinnedAt"
            FROM projection_threads
            WHERE pinned_at IS NOT NULL
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.threadPinsReplaced:readCurrentPins"),
            ),
          );
          const pinnedAtByThreadId = new Map(
            currentPins.map((row) => [row.threadId, row.pinnedAt] as const),
          );
          yield* sql`
            UPDATE projection_threads
            SET pinned_at = NULL, pin_order_key = NULL
            WHERE pinned_at IS NOT NULL OR pin_order_key IS NOT NULL
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.threadPinsReplaced:clearPins"),
            ),
          );
          yield* Effect.forEach(
            event.payload.pinnedThreadIds,
            (threadId, pinOrderKey) =>
              sql`
                UPDATE projection_threads
                SET
                  pinned_at = ${pinnedAtByThreadId.get(threadId) ?? event.payload.updatedAt},
                  pin_order_key = ${pinOrderKey},
                  snoozed_until = NULL,
                  snoozed_at = NULL
                WHERE thread_id = ${threadId}
              `.pipe(
                Effect.mapError(
                  toPersistenceSqlError("ProjectionPipeline.threadPinsReplaced:setPin"),
                ),
              ),
            { concurrency: 1, discard: true },
          );
          yield* sql`
            UPDATE projection_thread_pin_state
            SET revision = ${event.payload.pinRevision}
            WHERE singleton_id = 1
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.threadPinsReplaced:updateRevision"),
            ),
          );
          return;
        }

        case "thread.snoozed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) return;
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: event.payload.snoozedUntil,
            snoozedAt: event.payload.snoozedAt,
            updatedAt: event.occurredAt,
          });
          if (event.payload.pinRevision !== undefined) {
            yield* sql`
              UPDATE projection_thread_pin_state
              SET revision = ${event.payload.pinRevision}
              WHERE singleton_id = 1
            `.pipe(
              Effect.mapError(
                toPersistenceSqlError("ProjectionPipeline.threadSnoozed:updatePinRevision"),
              ),
            );
          }
          return;
        }

        case "thread.unsnoozed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) return;
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.meta-updated": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.titleState !== undefined
              ? {
                  titleStateJson: event.payload.titleState
                    ? JSON.stringify(event.payload.titleState)
                    : null,
                }
              : {}),
            ...(event.payload.titleSource !== undefined
              ? { titleSource: event.payload.titleSource }
              : {}),
            ...(event.payload.titleRevision !== undefined
              ? { titleRevision: event.payload.titleRevision }
              : {}),
            ...(event.payload.titleUpdatedAt !== undefined
              ? { titleUpdatedAt: event.payload.titleUpdatedAt }
              : {}),
            ...(event.payload.titleRegeneration !== undefined
              ? {
                  titleRegenerationRequestId: event.payload.titleRegeneration?.requestId ?? null,
                  titleRegenerationStartedAt: event.payload.titleRegeneration?.startedAt ?? null,
                }
              : {}),
            ...(event.payload.model !== undefined ? { model: event.payload.model } : {}),
            ...(event.payload.modelSelection !== undefined
              ? { modelSelection: event.payload.modelSelection }
              : {}),
            ...(event.payload.model !== undefined
              ? {
                  modelContextWindowTokens: estimateModelContextWindowTokens(event.payload.model),
                }
              : {}),
            ...(event.payload.branch !== undefined ? { branch: event.payload.branch } : {}),
            ...(event.payload.worktreePath !== undefined
              ? { worktreePath: event.payload.worktreePath }
              : {}),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.title-regeneration-started": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) return;
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...(event.payload.titleState
              ? { titleStateJson: JSON.stringify(event.payload.titleState) }
              : {}),
            titleRegenerationRequestId: event.payload.titleRegeneration.requestId,
            titleRegenerationStartedAt: event.payload.titleRegeneration.startedAt,
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.title-regenerated": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) return;
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            title: event.payload.title,
            titleStateJson: event.payload.titleState
              ? JSON.stringify(event.payload.titleState)
              : null,
            titleSource: event.payload.titleSource,
            titleRevision: event.payload.titleRevision,
            titleUpdatedAt: event.payload.titleUpdatedAt,
            titleRegenerationRequestId: null,
            titleRegenerationStartedAt: null,
            updatedAt: event.payload.titleUpdatedAt,
          });
          return;
        }

        case "thread.title-regeneration-failed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (
            Option.isNone(existingRow) ||
            existingRow.value.titleRegenerationRequestId !== event.payload.requestId
          ) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            titleRegenerationRequestId: null,
            titleRegenerationStartedAt: null,
            updatedAt: event.payload.failedAt,
          });
          return;
        }

        case "thread.title-regeneration-discarded":
          return;

        case "thread.runtime-mode-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            runtimeMode: event.payload.runtimeMode,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.interaction-mode-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            interactionMode: event.payload.interactionMode,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.deleted": {
          attachmentSideEffects.deletedThreadIds.add(event.payload.threadId);
          const attachmentRows = yield* sql<{
            readonly attachmentId: string;
            readonly finalPath: string;
          }>`
            SELECT attachment_id AS "attachmentId", final_path AS "finalPath"
            FROM attachments WHERE thread_id = ${event.payload.threadId}
          `.pipe(Effect.mapError(toPersistenceSqlError("ProjectionPipeline.deletedAttachments")));
          for (const attachment of attachmentRows) {
            attachmentSideEffects.filesToDelete.set(attachment.attachmentId, attachment.finalPath);
          }
          yield* sql`
            DELETE FROM attachment_owners
            WHERE attachment_id IN (
              SELECT attachment_id FROM attachments
              WHERE thread_id = ${event.payload.threadId}
            )
          `.pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.deletedAttachmentOwners")),
          );
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            titleRegenerationRequestId: null,
            titleRegenerationStartedAt: null,
            deletedAt: event.payload.deletedAt,
            updatedAt: event.payload.deletedAt,
          });
          if (event.payload.pinRevision !== undefined) {
            yield* sql`
              UPDATE projection_thread_pin_state
              SET revision = ${event.payload.pinRevision}
              WHERE singleton_id = 1
            `.pipe(
              Effect.mapError(
                toPersistenceSqlError("ProjectionPipeline.threadDeleted:updatePinRevision"),
              ),
            );
          }
          return;
        }

        case "thread.proposed-plan-upserted":
        case "thread.activity-appended":
        case "thread.command-execution-recorded":
        case "thread.command-execution-output-appended":
        case "thread.file-change-recorded": {
          // Live reasoning status must not reorder threads or mark them unread.
          if (
            event.type === "thread.activity-appended" &&
            event.payload.activity.kind === REASONING_STATUS_ACTIVITY_KIND
          )
            return;
          yield* projectionThreadRepository.touchActivity({
            threadId: event.payload.threadId,
            occurredAt: event.occurredAt,
          });
          return;
        }

        case "thread.compacted": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) return;
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            compaction: event.payload.compaction,
            estimatedContextTokens: event.payload.compaction.estimatedTokens,
            ...(event.payload.compaction.freshSessionRecordId
              ? { modelContextWindowTokens: event.payload.compaction.modelContextWindowTokens }
              : {}),
            lastInteractionAt: event.occurredAt,
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.imported-messages-removed": {
          yield* projectionThreadRepository.touchActivity({
            threadId: event.payload.threadId,
            estimatedContextTokens: event.payload.estimatedContextTokens,
            occurredAt: event.occurredAt,
          });
          return;
        }

        case "thread.message-sent": {
          if (appendedStreamingEvents.has(event) && (yield* streamingUpdates.thread(event))) return;
          const state = yield* projectionThreadRepository.getActivityState({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(state)) return;
          const estimatedContextTokens = state.value.hasProviderTokenUsage
            ? state.value.estimatedContextTokens
            : yield* estimateContextTokensForMessageEvent(
                event,
                state.value.estimatedContextTokens,
              );
          yield* projectionThreadRepository.touchActivity({
            threadId: event.payload.threadId,
            estimatedContextTokens,
            occurredAt: event.occurredAt,
          });
          return;
        }

        case "thread.turn-start-requested": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) return;
          if (event.payload.model === undefined && event.payload.modelSelection === undefined) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...(event.payload.model !== undefined ? { model: event.payload.model } : {}),
            ...(event.payload.modelSelection !== undefined
              ? { modelSelection: event.payload.modelSelection }
              : {}),
            ...(event.payload.model !== undefined
              ? {
                  modelContextWindowTokens: estimateModelContextWindowTokens(event.payload.model),
                }
              : {}),
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.tasks.updated": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            tasks: event.payload.tasks,
            tasksTurnId: event.payload.turnId,
            tasksUpdatedAt: event.payload.updatedAt,
            ...(event.payload.tracking !== undefined
              ? { tasksTracking: event.payload.tracking }
              : {}),
            lastInteractionAt: event.payload.updatedAt,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.turn-interrupt-requested":
        case "thread.approval-response-requested":
        case "thread.user-input-response-requested":
        case "thread.session-stop-requested":
        case "thread.compact-requested":
        case "thread.checkpoint-revert-requested": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            lastInteractionAt: event.occurredAt,
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.session-notes-recorded": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            sessionNotes: event.payload.sessionNotes,
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.session-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            latestTurnId: event.payload.session.activeTurnId,
            ...(event.payload.session.estimatedContextTokens !== undefined
              ? { estimatedContextTokens: event.payload.session.estimatedContextTokens }
              : {}),
            ...(event.payload.session.modelContextWindowTokens !== undefined
              ? { modelContextWindowTokens: event.payload.session.modelContextWindowTokens }
              : {}),
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.turn-diff-completed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          if (event.payload.status === "missing") {
            const turn = yield* projectionTurnRepository.getByTurnId({
              threadId: event.payload.threadId,
              turnId: event.payload.turnId,
            });
            if (
              Option.isSome(turn) &&
              turn.value.checkpointStatus !== null &&
              turn.value.checkpointStatus !== "missing"
            )
              return;
          }
          const newestTerminal =
            existingRow.value.latestTurnId === null
              ? yield* projectionTurnRepository.getLatestTerminalByThreadId({
                  threadId: event.payload.threadId,
                })
              : Option.none();
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            latestTurnId:
              existingRow.value.latestTurnId ??
              (Option.isSome(newestTerminal) &&
              (newestTerminal.value.completedAt ?? newestTerminal.value.requestedAt) >=
                event.payload.completedAt
                ? newestTerminal.value.turnId
                : event.payload.turnId),
            lastInteractionAt: event.occurredAt,
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.reverted": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          // Events without retainedTurnIds fall back to the first turnCount
          // turns, as message and activity projections do.
          const retainedTurnIds = new Set<string>(
            event.payload.retainedTurnIds ??
              retainedProjectionTurns(
                yield* projectionTurnRepository.listByThreadId({
                  threadId: event.payload.threadId,
                }),
                event.payload.turnCount,
                event.payload,
              ).flatMap((turn) => (turn.turnId === null ? [] : [turn.turnId])),
          );
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            latestTurnId:
              event.payload.removedTurnIds &&
              existingRow.value.latestTurnId &&
              !event.payload.removedTurnIds.includes(existingRow.value.latestTurnId)
                ? existingRow.value.latestTurnId
                : null,
            // Same rule as the in-memory projector: TodoWrite snapshots clear;
            // native Task tool state suppresses discarded-turn tasks.
            ...(() => {
              const reverted = revertTaskToolState(
                {
                  tasks: existingRow.value.tasks,
                  tracking: existingRow.value.tasksTracking ?? null,
                },
                retainedTurnIds,
                event.payload.removedTurnIds
                  ? { removedTurnIds: new Set(event.payload.removedTurnIds) }
                  : undefined,
              );
              return {
                tasks:
                  event.payload.removedTurnIds &&
                  !existingRow.value.tasksTracking &&
                  (existingRow.value.tasksTurnId === null ||
                    !event.payload.removedTurnIds.includes(existingRow.value.tasksTurnId))
                    ? existingRow.value.tasks
                    : [...reverted.tasks],
                tasksTurnId:
                  event.payload.removedTurnIds &&
                  existingRow.value.tasksTurnId &&
                  !event.payload.removedTurnIds.includes(existingRow.value.tasksTurnId)
                    ? existingRow.value.tasksTurnId
                    : null,
                tasksUpdatedAt:
                  event.payload.removedTurnIds &&
                  (existingRow.value.tasksTurnId === null ||
                    !event.payload.removedTurnIds.includes(existingRow.value.tasksTurnId))
                    ? existingRow.value.tasksUpdatedAt
                    : null,
                tasksTracking: reverted.tracking,
              };
            })(),
            compaction: null,
            estimatedContextTokens: null,
            lastInteractionAt: event.occurredAt,
            updatedAt: event.occurredAt,
          });
          return;
        }

        default:
          return;
      }
    });

  const applyThreadMessagesProjection: ProjectorDefinition["apply"] = (
    event,
    attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.imported-messages-removed": {
          const { threadId, messageIds } = event.payload;
          if (messageIds.length === 0) return;
          yield* sql`
            DELETE FROM projection_thread_messages
            WHERE thread_id = ${threadId} AND message_id IN ${sql.in(messageIds)}
          `.pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.removeImportedMessages")),
          );
          return;
        }
        case "thread.message-sent": {
          appendedStreamingEvents.delete(event);
          if (
            event.payload.streaming &&
            event.payload.attachments === undefined &&
            event.payload.skillCall === undefined
          ) {
            const changed = yield* projectionThreadMessageRepository.appendStreamingText({
              messageId: event.payload.messageId,
              threadId: event.payload.threadId,
              turnId: event.payload.turnId,
              role: event.payload.role,
              delta: event.payload.text,
              ...(event.payload.reasoningText !== undefined
                ? { reasoningDelta: event.payload.reasoningText }
                : {}),
              updatedAt: event.payload.updatedAt,
            });
            if (changed === 1) {
              appendedStreamingEvents.add(event);
              return;
            }
          }
          const existingMessage = Option.getOrUndefined(
            yield* projectionThreadMessageRepository.getByMessageId({
              threadId: event.payload.threadId,
              messageId: event.payload.messageId,
            }),
          );
          const nextMessage = resolveProjectedMessageState(existingMessage, event.payload);
          const nextAttachments =
            event.payload.attachments !== undefined
              ? yield* materializeAttachmentsForProjection({
                  attachments: event.payload.attachments,
                })
              : nextMessage.attachments;
          yield* projectionThreadMessageRepository.upsert({
            messageId: event.payload.messageId,
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
            role: event.payload.role,
            text: nextMessage.text,
            ...(nextMessage.reasoningText !== undefined
              ? { reasoningText: nextMessage.reasoningText }
              : {}),
            ...(nextMessage.skillCall !== undefined ? { skillCall: nextMessage.skillCall } : {}),
            ...(nextAttachments !== undefined ? { attachments: [...nextAttachments] } : {}),
            isStreaming: event.payload.streaming,
            createdAt:
              event.metadata.source === "agent-history-import"
                ? event.payload.createdAt
                : (existingMessage?.createdAt ?? event.payload.createdAt),
            updatedAt: event.payload.updatedAt,
          });
          if (
            event.metadata.source === "agent-history-import" &&
            event.payload.replace &&
            existingMessage?.role === "user" &&
            event.payload.role !== "user"
          ) {
            yield* sql`
              DELETE FROM thread_message_authorship
              WHERE thread_id = ${event.payload.threadId} AND message_id = ${event.payload.messageId}
            `.pipe(Effect.mapError(toPersistenceSqlError("ProjectionPipeline.authorship:remove")));
          }
          if (event.payload.role === "user") {
            const source =
              event.payload.authorship ??
              (event.commandId
                ? yield* readSubmissionSource(event.commandId, event.payload.threadId).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                    Effect.mapError(toPersistenceSqlError("ProjectionPipeline.authorship:read")),
                  )
                : undefined);
            yield* sql`INSERT OR IGNORE INTO thread_message_authorship(message_id,thread_id,source) SELECT m.message_id,m.thread_id,${source ?? "human"} FROM projection_thread_messages m JOIN projection_threads t ON t.thread_id=m.thread_id WHERE m.message_id=${event.payload.messageId} AND m.thread_id=${event.payload.threadId}`.pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.authorship:write")),
            );
            // Only an explicit human stamp lets the agent read the threads this message
            // references; automation and unstamped submissions never grant access.
            if (source === "human") {
              for (const targetThreadId of effectiveThreadReferenceIds(nextMessage.text, {
                exclude: event.payload.threadId,
              })) {
                yield* sql`INSERT OR IGNORE INTO thread_reference_grants(thread_id,target_thread_id,message_id,created_at) SELECT m.thread_id,${targetThreadId},m.message_id,${event.payload.createdAt} FROM projection_thread_messages m JOIN projection_threads t ON t.thread_id=m.thread_id WHERE m.message_id=${event.payload.messageId} AND m.thread_id=${event.payload.threadId}`.pipe(
                  Effect.mapError(
                    toPersistenceSqlError("ProjectionPipeline.referenceGrants:write"),
                  ),
                );
              }
            }
          }
          return;
        }

        case "thread.message-reasoning-tokens-added": {
          yield* projectionThreadMessageRepository.addReasoningTokens({
            messageId: event.payload.messageId,
            threadId: event.payload.threadId,
            tokens: event.payload.tokens,
            estimated: event.payload.estimated,
          });
          return;
        }

        case "thread.reverted": {
          const existingRows = yield* projectionThreadMessageRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }

          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptRows = retainProjectionMessagesAfterRevert(
            existingRows,
            existingTurns,
            event.payload.turnCount,
            event.payload,
          );
          if (keptRows.length === existingRows.length) {
            return;
          }

          yield* projectionThreadMessageRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(keptRows, projectionThreadMessageRepository.upsert, {
            concurrency: 1,
          }).pipe(Effect.asVoid);
          const retainedAttachmentIds = new Set(
            keptRows.flatMap((message) =>
              (message.attachments ?? []).map((attachment) => attachment.id),
            ),
          );
          const queuedCommands = yield* sql<{ readonly commandJson: string }>`
              SELECT command_json AS "commandJson"
              FROM next_turn_queue
              WHERE thread_id = ${event.payload.threadId} AND deleted_at IS NULL
            `.pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.revertQueuedAttachments")),
          );
          for (const row of queuedCommands) {
            const command = Schema.decodeUnknownOption(
              Schema.fromJsonString(ThreadTurnStartCommand),
            )(row.commandJson);
            if (Option.isNone(command)) continue;
            for (const attachment of command.value.message.attachments) {
              retainedAttachmentIds.add(attachment.id);
            }
          }
          const removedMessageIds = existingRows
            .filter((message) => !keptRows.some((kept) => kept.messageId === message.messageId))
            .map((message) => message.messageId);
          yield* Effect.forEach(
            removedMessageIds,
            (messageId) =>
              sql`
                DELETE FROM attachment_owners
                WHERE owner_kind = 'message' AND owner_id = ${messageId}
              `.pipe(
                Effect.mapError(toPersistenceSqlError("ProjectionPipeline.revertAttachmentOwners")),
              ),
            { concurrency: 1, discard: true },
          );
          const attachmentRows = yield* sql<{
            readonly attachmentId: string;
            readonly finalPath: string;
          }>`
            SELECT attachment_id AS "attachmentId", final_path AS "finalPath"
            FROM attachments AS attachment
            WHERE thread_id = ${event.payload.threadId}
              AND NOT EXISTS (
                SELECT 1 FROM attachment_owners AS owner
                WHERE owner.attachment_id = attachment.attachment_id
              )
          `.pipe(Effect.mapError(toPersistenceSqlError("ProjectionPipeline.revertAttachments")));
          for (const attachment of attachmentRows) {
            if (retainedAttachmentIds.has(attachment.attachmentId)) continue;
            attachmentSideEffects.filesToDelete.set(attachment.attachmentId, attachment.finalPath);
          }
          return;
        }

        default:
          return;
      }
    });

  const applyThreadProposedPlansProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.proposed-plan-upserted":
          yield* projectionThreadProposedPlanRepository.upsert({
            planId: event.payload.proposedPlan.id,
            threadId: event.payload.threadId,
            turnId: event.payload.proposedPlan.turnId,
            planMarkdown: event.payload.proposedPlan.planMarkdown,
            implementedAt: event.payload.proposedPlan.implementedAt,
            implementationThreadId: event.payload.proposedPlan.implementationThreadId,
            createdAt: event.payload.proposedPlan.createdAt,
            updatedAt: event.payload.proposedPlan.updatedAt,
          });
          return;

        case "thread.reverted": {
          const existingRows = yield* projectionThreadProposedPlanRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }

          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptRows = retainProjectionProposedPlansAfterRevert(
            existingRows,
            existingTurns,
            event.payload.turnCount,
            event.payload,
          );
          if (keptRows.length === existingRows.length) {
            return;
          }

          yield* projectionThreadProposedPlanRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(keptRows, projectionThreadProposedPlanRepository.upsert, {
            concurrency: 1,
          }).pipe(Effect.asVoid);
          return;
        }

        default:
          return;
      }
    });

  const applyThreadActivitiesProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.activity-appended":
          yield* projectionThreadActivityRepository.upsert({
            activityId: event.payload.activity.id,
            threadId: event.payload.threadId,
            turnId: event.payload.activity.turnId,
            tone: event.payload.activity.tone,
            kind: event.payload.activity.kind,
            summary: event.payload.activity.summary,
            payload: event.payload.activity.payload,
            ...(event.payload.activity.sequence !== undefined
              ? { sequence: event.payload.activity.sequence }
              : {}),
            createdAt: event.payload.activity.createdAt,
          });
          return;

        case "thread.reverted": {
          const existingRows = yield* projectionThreadActivityRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }
          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptRows = retainProjectionActivitiesAfterRevert(
            existingRows,
            existingTurns,
            event.payload.turnCount,
            event.payload,
          );
          if (keptRows.length === existingRows.length) {
            return;
          }
          yield* projectionThreadActivityRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(keptRows, projectionThreadActivityRepository.upsert, {
            concurrency: 1,
          }).pipe(Effect.asVoid);
          // Screenshots of reverted activities lose their owner; storage cleanup reclaims them.
          yield* sql`
            DELETE FROM attachment_owners
            WHERE owner_kind = 'activity'
              AND attachment_id IN (
                SELECT attachment_id FROM attachments WHERE thread_id = ${event.payload.threadId}
              )
              AND owner_id NOT IN (
                SELECT activity_id FROM projection_thread_activities
                WHERE thread_id = ${event.payload.threadId}
              )
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.threadReverted:deleteActivityOwners"),
            ),
          );
          return;
        }

        default:
          return;
      }
    });

  const applyThreadCommandExecutionsProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.command-execution-recorded": {
          const existingRow = yield* projectionThreadCommandExecutionRepository.getById({
            commandExecutionId: event.payload.commandExecution.id,
          });
          const nextRow = existingRow
            ? {
                ...existingRow,
                cwd: event.payload.commandExecution.cwd ?? existingRow.cwd,
                description: event.payload.commandExecution.description ?? existingRow.description,
                title: event.payload.commandExecution.title,
                status: event.payload.commandExecution.status,
                detail: event.payload.commandExecution.detail,
                exitCode: event.payload.commandExecution.exitCode,
                completedAt: event.payload.commandExecution.completedAt,
                updatedAt: event.payload.commandExecution.updatedAt,
                lastUpdatedSequence: event.sequence,
              }
            : {
                id: event.payload.commandExecution.id,
                threadId: event.payload.threadId,
                turnId: event.payload.commandExecution.turnId,
                providerItemId: event.payload.commandExecution.providerItemId,
                command: event.payload.commandExecution.command,
                ...(event.payload.commandExecution.cwd
                  ? { cwd: event.payload.commandExecution.cwd }
                  : {}),
                ...(event.payload.commandExecution.description
                  ? { description: event.payload.commandExecution.description }
                  : {}),
                title: event.payload.commandExecution.title,
                status: event.payload.commandExecution.status,
                detail: event.payload.commandExecution.detail,
                output: "",
                outputTruncated: false,
                exitCode: event.payload.commandExecution.exitCode,
                startedAt: event.payload.commandExecution.startedAt,
                completedAt: event.payload.commandExecution.completedAt,
                updatedAt: event.payload.commandExecution.updatedAt,
                startedSequence: event.sequence,
                lastUpdatedSequence: event.sequence,
              };

          yield* projectionThreadCommandExecutionRepository.upsert(nextRow);
          return;
        }

        case "thread.command-execution-output-appended": {
          const existingRow = yield* projectionThreadCommandExecutionRepository.getById({
            commandExecutionId: event.payload.commandExecutionId,
          });
          if (!existingRow) {
            return;
          }

          const nextOutput = truncateCommandTranscriptOutput(
            `${existingRow.output}${event.payload.chunk}`,
          );
          yield* projectionThreadCommandExecutionRepository.upsert({
            ...existingRow,
            output: nextOutput.output,
            outputTruncated:
              existingRow.outputTruncated ||
              nextOutput.outputTruncated ||
              event.payload.outputTruncated === true,
            updatedAt: event.payload.updatedAt,
            lastUpdatedSequence: event.sequence,
          });
          return;
        }

        case "thread.command-execution-output-reconciled": {
          const existingRow = yield* projectionThreadCommandExecutionRepository.getById({
            commandExecutionId: event.payload.commandExecutionId,
          });
          // A row changed since verification keeps its newer output.
          if (
            !existingRow ||
            existingRow.threadId !== event.payload.threadId ||
            existingRow.lastUpdatedSequence !== event.payload.expectedLastUpdatedSequence
          ) {
            return;
          }
          const nextOutput = truncateCommandTranscriptOutput(event.payload.output);
          yield* projectionThreadCommandExecutionRepository.upsert({
            ...existingRow,
            output: nextOutput.output,
            outputTruncated: nextOutput.outputTruncated || event.payload.outputTruncated,
            updatedAt: event.payload.updatedAt,
            lastUpdatedSequence: event.sequence,
          });
          return;
        }

        case "thread.reverted": {
          const existingRows = yield* projectionThreadCommandExecutionRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }

          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const retainedTurnIds = new Set(
            retainedProjectionTurns(existingTurns, event.payload.turnCount, event.payload).flatMap(
              (turn) => (turn.turnId === null ? [] : [turn.turnId]),
            ),
          );
          const removedTurnIds = [
            ...new Set(
              existingRows
                .filter((row) => !retainedTurnIds.has(row.turnId))
                .map((row) => row.turnId),
            ),
          ];
          if (removedTurnIds.length === 0) {
            return;
          }

          yield* projectionThreadCommandExecutionRepository.deleteByThreadIdAndTurnIds({
            threadId: event.payload.threadId,
            turnIds: removedTurnIds,
          });
          return;
        }

        case "thread.deleted":
          yield* projectionThreadCommandExecutionRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          return;

        default:
          return;
      }
    });

  const applyThreadFileChangesProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.file-change-recorded":
          yield* projectionThreadFileChangeRepository.upsert({
            ...event.payload.fileChange,
            threadId: event.payload.threadId,
            startedSequence: event.sequence,
            lastUpdatedSequence: event.sequence,
            hasPatch: event.payload.fileChange.patch.length > 0,
          });
          return;

        case "thread.reverted": {
          const existingRows = yield* projectionThreadFileChangeRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }

          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const retainedTurnIds = new Set(
            retainedProjectionTurns(existingTurns, event.payload.turnCount, event.payload).flatMap(
              (turn) => (turn.turnId === null ? [] : [turn.turnId]),
            ),
          );
          const removedTurnIds = existingRows
            .filter((row) => !retainedTurnIds.has(row.turnId))
            .map((row) => row.turnId);
          if (removedTurnIds.length === 0) {
            return;
          }

          yield* projectionThreadFileChangeRepository.deleteByThreadIdAndTurnIds({
            threadId: event.payload.threadId,
            turnIds: removedTurnIds,
          });
          return;
        }

        default:
          return;
      }
    });

  const applyThreadSessionsProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.session-set": {
          const existingRow = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          yield* projectionThreadSessionRepository.upsert({
            threadId: event.payload.threadId,
            status: event.payload.session.status,
            providerName: event.payload.session.providerName,
            providerInstanceId: event.payload.session.providerInstanceId ?? null,
            runtimeMode: event.payload.session.runtimeMode,
            activeTurnId: event.payload.session.activeTurnId,
            lastError: event.payload.session.lastError,
            lastErrorId: event.payload.session.lastErrorId ?? null,
            usageLimit: event.payload.session.usageLimit ?? null,
            authFailure: event.payload.session.authFailure ?? null,
            lastErrorOccurredAt: event.payload.session.lastErrorOccurredAt ?? null,
            lastErrorRetryability: event.payload.session.lastErrorRetryability ?? null,
            estimatedContextTokens:
              event.payload.session.estimatedContextTokens ??
              (Option.isSome(existingRow) ? existingRow.value.estimatedContextTokens : null),
            modelContextWindowTokens:
              event.payload.session.modelContextWindowTokens ??
              (Option.isSome(existingRow) ? existingRow.value.modelContextWindowTokens : null),
            autoCompactThreshold:
              event.payload.session.autoCompactThreshold !== undefined
                ? event.payload.session.autoCompactThreshold
                : Option.isSome(existingRow) &&
                    existingRow.value.providerName === event.payload.session.providerName &&
                    existingRow.value.providerInstanceId ===
                      event.payload.session.providerInstanceId
                  ? (existingRow.value.autoCompactThreshold ?? null)
                  : null,
            tokenUsageSource:
              event.payload.session.tokenUsageSource ??
              (Option.isSome(existingRow) ? existingRow.value.tokenUsageSource : null),
            // Omitted keeps the current snapshot, null clears it, older never wins.
            extensionStatuses:
              event.payload.session.status === "stopped"
                ? []
                : (event.payload.session.extensionStatuses ??
                  (Option.isSome(existingRow) &&
                  existingRow.value.providerName === event.payload.session.providerName &&
                  existingRow.value.providerInstanceId ===
                    (event.payload.session.providerInstanceId ?? null)
                    ? existingRow.value.extensionStatuses
                    : undefined) ??
                  []),
            capabilities:
              mergeSessionCapabilities(
                Option.isSome(existingRow) ? existingRow.value.capabilities : undefined,
                event.payload.session.capabilities,
              ) ?? null,
            updatedAt: event.payload.session.updatedAt,
          });
          return;
        }

        case "thread.message-sent": {
          if (appendedStreamingEvents.has(event) && (yield* streamingUpdates.session(event)))
            return;
          const existingRow = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const hasProviderTokenUsage = existingRow.value.tokenUsageSource === "provider";
          const estimatedContextTokens = hasProviderTokenUsage
            ? existingRow.value.estimatedContextTokens
            : yield* estimateContextTokensForMessageEvent(
                event,
                existingRow.value.estimatedContextTokens ??
                  Option.match(
                    yield* projectionThreadRepository.getActivityState({
                      threadId: event.payload.threadId,
                    }),
                    {
                      onNone: () => null,
                      onSome: (thread) => thread.estimatedContextTokens,
                    },
                  ),
              );
          yield* projectionThreadSessionRepository.upsert({
            ...existingRow.value,
            estimatedContextTokens,
            tokenUsageSource: hasProviderTokenUsage
              ? existingRow.value.tokenUsageSource
              : "estimated",
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.compacted": {
          const existingRow = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadSessionRepository.upsert({
            ...existingRow.value,
            ...(event.payload.compaction.freshSessionRecordId
              ? {
                  status: "stopped" as const,
                  activeTurnId: null,
                  capabilities: null,
                  modelContextWindowTokens: event.payload.compaction.modelContextWindowTokens,
                }
              : {}),
            estimatedContextTokens: event.payload.compaction.estimatedTokens,
            tokenUsageSource: "estimated",
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.reverted": {
          const existingRow = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadSessionRepository.upsert({
            ...existingRow.value,
            estimatedContextTokens: null,
            tokenUsageSource: null,
            updatedAt: event.occurredAt,
          });
          return;
        }

        default:
          return;
      }
    });

  const applyUsageFactsProjection: ProjectorDefinition["apply"] = (event, _attachmentSideEffects) =>
    event.type === "thread.usage-recorded"
      ? usageFactRepository.record(event.payload.usageFact)
      : event.type === "thread.session-set" && event.payload.usageFact !== undefined
        ? usageFactRepository.record(event.payload.usageFact)
        : Effect.void;

  const applyThreadTurnsProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      // Persist release independently of mutable turn projections: rewind must
      // never resurrect ownership of a delivery that has already settled.
      if (
        event.type === "thread.reverted" ||
        event.type === "thread.turn-diff-completed" ||
        (event.type === "thread.session-set" &&
          ["ready", "error", "stopped"].includes(event.payload.session.status))
      ) {
        const turnId =
          event.type === "thread.turn-diff-completed"
            ? event.payload.turnId
            : event.type === "thread.session-set"
              ? event.payload.settledTurnId
              : undefined;
        const releaseThread =
          event.type === "thread.reverted" ||
          (event.type === "thread.session-set" &&
            ["error", "stopped"].includes(event.payload.session.status));
        if (event.type === "thread.reverted" && event.payload.removedTurnIds) {
          if (event.payload.removedTurnIds.length)
            yield* sql`UPDATE provider_turn_deliveries SET reservation_released_at = ${event.occurredAt}
              WHERE thread_id = ${event.payload.threadId} AND state = 'accepted' AND reservation_released_at IS NULL
                AND ${sql.in("provider_turn_id", event.payload.removedTurnIds)}`.pipe(
              Effect.mapError(
                toPersistenceSqlError("ProjectionPipeline.releaseNativeRewindReservation"),
              ),
            );
        } else if (releaseThread || turnId !== undefined)
          yield* sql`
          UPDATE provider_turn_deliveries SET reservation_released_at = ${event.occurredAt}
          WHERE thread_id = ${event.payload.threadId} AND state = 'accepted' AND reservation_released_at IS NULL
            AND (${releaseThread ? 1 : 0} = 1 OR provider_turn_id = ${turnId ?? null})
        `.pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.releaseDeliveryReservation")),
          );
      }
      switch (event.type) {
        case "thread.turn-start-requested": {
          yield* projectionTurnRepository.replacePendingTurnStart({
            threadId: event.payload.threadId,
            messageId: event.payload.messageId,
            sourceProposedPlanThreadId: event.payload.sourceProposedPlan?.threadId ?? null,
            sourceProposedPlanId: event.payload.sourceProposedPlan?.planId ?? null,
            requestedAt: event.payload.createdAt,
          });
          return;
        }

        case "thread.session-set": {
          const turnId = event.payload.session.activeTurnId;
          if (event.payload.session.status === "running" && turnId !== null) {
            const existingTurn = yield* projectionTurnRepository.getByTurnId({
              threadId: event.payload.threadId,
              turnId,
            });
            const pendingTurnStart = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
              threadId: event.payload.threadId,
            });
            if (Option.isSome(existingTurn)) {
              const nextState =
                existingTurn.value.state === "completed" || existingTurn.value.state === "error"
                  ? existingTurn.value.state
                  : "running";
              yield* projectionTurnRepository.upsertByTurnId({
                ...existingTurn.value,
                state: nextState,
                pendingMessageId:
                  existingTurn.value.pendingMessageId ??
                  (Option.isSome(pendingTurnStart) ? pendingTurnStart.value.messageId : null),
                startedAt:
                  existingTurn.value.startedAt ??
                  (Option.isSome(pendingTurnStart)
                    ? pendingTurnStart.value.requestedAt
                    : event.occurredAt),
                requestedAt:
                  existingTurn.value.requestedAt ??
                  (Option.isSome(pendingTurnStart)
                    ? pendingTurnStart.value.requestedAt
                    : event.occurredAt),
              });
            } else {
              yield* projectionTurnRepository.upsertByTurnId({
                turnId,
                threadId: event.payload.threadId,
                pendingMessageId: Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.messageId
                  : null,
                assistantMessageId: null,
                state: "running",
                requestedAt: Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.requestedAt
                  : event.occurredAt,
                startedAt: Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.requestedAt
                  : event.occurredAt,
                completedAt: null,
                processingQuiescedAt: null,
                checkpointTurnCount: null,
                checkpointRef: null,
                checkpointStatus: null,
                checkpointFiles: [],
              });
            }

            yield* projectionTurnRepository.deletePendingTurnStartByThreadId({
              threadId: event.payload.threadId,
            });
            return;
          }

          if (
            event.payload.session.status !== "ready" &&
            event.payload.session.status !== "error" &&
            event.payload.session.status !== "stopped"
          ) {
            return;
          }

          const runningTurn =
            event.payload.settledTurnId !== undefined
              ? yield* projectionTurnRepository.getByTurnId({
                  threadId: event.payload.threadId,
                  turnId: event.payload.settledTurnId,
                })
              : yield* projectionTurnRepository.getLatestRunningByThreadId({
                  threadId: event.payload.threadId,
                });
          if (Option.isNone(runningTurn)) {
            // A provider can report ready while the durable delivery is still pending.
            // Only explicit failure/stop proves that the pending barrier is terminal.
            if (event.payload.session.status !== "ready") {
              yield* projectionTurnRepository.deletePendingTurnStartByThreadId({
                threadId: event.payload.threadId,
              });
            }
            return;
          }
          yield* sql`UPDATE provider_turn_deliveries SET reservation_released_at = ${event.occurredAt}
            WHERE thread_id = ${event.payload.threadId} AND provider_turn_id = ${runningTurn.value.turnId}
              AND state = 'accepted' AND reservation_released_at IS NULL`.pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.releaseSettledDeliveryReservation"),
            ),
          );
          if (runningTurn.value.state !== "running") {
            if (
              event.payload.session.status === "ready" &&
              canRepairErroredTurnFromSuccessfulSettlement(
                runningTurn.value,
                event.payload.settledTurnId,
                event.payload.session.updatedAt,
              )
            ) {
              yield* projectionTurnRepository.upsertByTurnId({
                ...runningTurn.value,
                turnId: runningTurn.value.turnId,
                state: "completed",
                completedAt: event.payload.session.updatedAt,
              });
            }
            return;
          }
          yield* projectionTurnRepository.deletePendingTurnStartByThreadId({
            threadId: event.payload.threadId,
          });
          const runningTurnId = runningTurn.value.turnId;

          const terminalState =
            event.payload.session.status === "ready"
              ? "completed"
              : event.payload.session.status === "error"
                ? "error"
                : "interrupted";
          yield* projectionTurnRepository.upsertByTurnId({
            ...runningTurn.value,
            turnId: runningTurnId,
            state: terminalState,
            startedAt: runningTurn.value.startedAt ?? runningTurn.value.requestedAt,
            completedAt: runningTurn.value.completedAt ?? event.payload.session.updatedAt,
          });
          return;
        }

        case "thread.message-sent": {
          if (event.payload.turnId === null || event.payload.role !== "assistant") {
            return;
          }
          if (appendedStreamingEvents.has(event) && (yield* streamingUpdates.turn(event))) return;
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          if (Option.isSome(existingTurn)) {
            const nextState =
              existingTurn.value.state === "interrupted"
                ? "interrupted"
                : existingTurn.value.state === "error"
                  ? "error"
                  : existingTurn.value.state === "completed"
                    ? "completed"
                    : "running";
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              assistantMessageId: event.payload.messageId,
              state: event.payload.streaming ? existingTurn.value.state : nextState,
              completedAt:
                event.payload.streaming || nextState === "running"
                  ? existingTurn.value.completedAt
                  : (existingTurn.value.completedAt ?? event.payload.updatedAt),
              startedAt: existingTurn.value.startedAt ?? event.payload.createdAt,
              requestedAt: existingTurn.value.requestedAt ?? event.payload.createdAt,
            });
            return;
          }
          const session = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          if (
            Option.isNone(session) ||
            session.value.activeTurnId === null ||
            session.value.activeTurnId !== event.payload.turnId
          ) {
            // Assistant messages from Codex collaboration agents can share the
            // parent app-server stream. A message must never create a durable
            // turn unless that exact turn was accepted as the thread's active
            // lifecycle turn.
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            turnId: event.payload.turnId,
            threadId: event.payload.threadId,
            pendingMessageId: null,
            assistantMessageId: event.payload.messageId,
            state: "running",
            requestedAt: event.payload.createdAt,
            startedAt: event.payload.createdAt,
            completedAt: null,
            processingQuiescedAt: null,
            checkpointTurnCount: null,
            checkpointRef: null,
            checkpointStatus: null,
            checkpointFiles: [],
          });
          return;
        }

        case "thread.turn-interrupt-requested": {
          if (event.payload.turnId === undefined) {
            return;
          }
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          if (Option.isSome(existingTurn)) {
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              state: "interrupted",
              completedAt: existingTurn.value.completedAt ?? event.payload.createdAt,
              startedAt: existingTurn.value.startedAt ?? event.payload.createdAt,
              requestedAt: existingTurn.value.requestedAt ?? event.payload.createdAt,
            });
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            turnId: event.payload.turnId,
            threadId: event.payload.threadId,
            pendingMessageId: null,
            assistantMessageId: null,
            state: "interrupted",
            requestedAt: event.payload.createdAt,
            startedAt: event.payload.createdAt,
            completedAt: event.payload.createdAt,
            processingQuiescedAt: null,
            checkpointTurnCount: null,
            checkpointRef: null,
            checkpointStatus: null,
            checkpointFiles: [],
          });
          return;
        }

        case "thread.turn-diff-completed": {
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          // A late placeholder must not replace an already captured checkpoint.
          if (
            Option.isSome(existingTurn) &&
            existingTurn.value.checkpointStatus !== null &&
            existingTurn.value.checkpointStatus !== "missing" &&
            event.payload.status === "missing"
          ) {
            return;
          }
          const nextState = event.payload.status === "error" ? "error" : "completed";
          yield* projectionTurnRepository.clearCheckpointTurnConflict({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
            checkpointTurnCount: event.payload.checkpointTurnCount,
          });
          const [reply] = yield* readTurnAssistantMessages(sql, [event.payload]).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.checkpointReply")),
          );
          const assistantMessageId = reply
            ? MessageId.makeUnsafe(reply.id)
            : (Option.getOrNull(existingTurn)?.assistantMessageId ??
              event.payload.assistantMessageId);

          if (Option.isSome(existingTurn)) {
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              assistantMessageId,
              state:
                existingTurn.value.state === "running" || existingTurn.value.state === "interrupted"
                  ? existingTurn.value.state
                  : event.payload.status === "missing"
                    ? existingTurn.value.state
                    : nextState,
              checkpointTurnCount: event.payload.checkpointTurnCount,
              checkpointRef: event.payload.checkpointRef,
              checkpointStatus: event.payload.status,
              checkpointOverlappedAt:
                event.payload.checkpointOverlappedAt ?? existingTurn.value.checkpointOverlappedAt,
              checkpointFiles: event.payload.files,
              startedAt: existingTurn.value.startedAt ?? event.payload.completedAt,
              requestedAt: existingTurn.value.requestedAt ?? event.payload.completedAt,
              completedAt:
                existingTurn.value.state === "running"
                  ? existingTurn.value.completedAt
                  : (existingTurn.value.completedAt ?? event.payload.completedAt),
            });
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            turnId: event.payload.turnId,
            threadId: event.payload.threadId,
            pendingMessageId: null,
            assistantMessageId,
            state: nextState,
            requestedAt: event.payload.completedAt,
            startedAt: event.payload.completedAt,
            completedAt: event.payload.completedAt,
            processingQuiescedAt: null,
            checkpointTurnCount: event.payload.checkpointTurnCount,
            checkpointRef: event.payload.checkpointRef,
            checkpointStatus: event.payload.status,
            checkpointOverlappedAt: event.payload.checkpointOverlappedAt,
            checkpointFiles: event.payload.files,
          });
          return;
        }

        case "thread.turn-processing-quiesced": {
          yield* projectionTurnRepository.markProcessingQuiesced({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
            processingQuiescedAt: event.payload.processingQuiescedAt,
          });
          return;
        }

        case "thread.reverted": {
          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptTurns = retainedProjectionTurns(
            existingTurns,
            event.payload.turnCount,
            event.payload,
          );
          const kept = new Set(keptTurns.map((turn) => turn.turnId));
          const removed =
            event.payload.removedTurnIds ??
            existingTurns.flatMap((turn) =>
              turn.turnId && !kept.has(turn.turnId) ? [turn.turnId] : [],
            );
          yield* markWorkflowBenchmarkReverted(
            sql,
            event.payload.threadId,
            removed,
            event.occurredAt,
          ).pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.markWorkflowBenchmarkReverted"),
            ),
          );
          if (event.payload.removedTurnIds) {
            for (const turnId of event.payload.removedTurnIds)
              yield* sql`INSERT OR IGNORE INTO native_history_retired_turns(thread_id, turn_id, retired_at)
                VALUES (${event.payload.threadId}, ${turnId}, ${event.occurredAt})`.pipe(
                Effect.mapError(toPersistenceSqlError("ProjectionPipeline.retireNativeTurns")),
              );
            for (const turnId of event.payload.removedTurnIds)
              yield* sql`DELETE FROM projection_turns WHERE thread_id = ${event.payload.threadId} AND turn_id = ${turnId}`.pipe(
                Effect.mapError(toPersistenceSqlError("ProjectionPipeline.removeNativeTurns")),
              );
            return;
          }
          yield* projectionTurnRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(
            keptTurns,
            (turn) =>
              turn.turnId === null
                ? Effect.void
                : projectionTurnRepository.upsertByTurnId({
                    ...turn,
                    turnId: turn.turnId,
                  }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
          return;
        }

        default:
          return;
      }
    });

  const applyCheckpointsProjection: ProjectorDefinition["apply"] = () => Effect.void;

  const applyPendingApprovalsProjection: ProjectorDefinition["apply"] = (
    event,
    _attachmentSideEffects,
  ) =>
    Effect.gen(function* () {
      if (event.type === "thread.reverted" && event.payload.removedTurnIds) {
        const removed = new Set(event.payload.removedTurnIds);
        for (const row of yield* projectionPendingApprovalRepository.listByThreadId({
          threadId: event.payload.threadId,
        })) {
          if (row.turnId !== null && removed.has(row.turnId))
            yield* projectionPendingApprovalRepository.upsert({
              ...row,
              status: "resolved",
              decision: "cancel",
              resolvedAt: event.occurredAt,
            });
        }
        return;
      }
      switch (event.type) {
        case "thread.activity-appended": {
          const requestId =
            extractActivityRequestId(event.payload.activity.payload) ??
            event.metadata.requestId ??
            null;
          if (requestId === null) {
            return;
          }
          const existingRow = yield* projectionPendingApprovalRepository.getByRequestId({
            requestId,
          });
          if (isApprovalClosingActivity(event.payload.activity)) {
            const resolvedDecisionRaw =
              typeof event.payload.activity.payload === "object" &&
              event.payload.activity.payload !== null &&
              "decision" in event.payload.activity.payload
                ? (event.payload.activity.payload as { decision?: unknown }).decision
                : null;
            const resolvedDecision =
              resolvedDecisionRaw === "accept" ||
              resolvedDecisionRaw === "acceptForSession" ||
              resolvedDecisionRaw === "acceptAlways" ||
              resolvedDecisionRaw === "decline" ||
              resolvedDecisionRaw === "cancel"
                ? resolvedDecisionRaw
                : null;
            yield* projectionPendingApprovalRepository.upsert({
              requestId,
              threadId: Option.isSome(existingRow)
                ? existingRow.value.threadId
                : event.payload.threadId,
              turnId: Option.isSome(existingRow)
                ? existingRow.value.turnId
                : event.payload.activity.turnId,
              status: "resolved",
              decision: resolvedDecision,
              createdAt: Option.isSome(existingRow)
                ? existingRow.value.createdAt
                : event.payload.activity.createdAt,
              resolvedAt: event.payload.activity.createdAt,
            });
            return;
          }
          if (event.payload.activity.kind !== "approval.requested") {
            return;
          }
          if (Option.isSome(existingRow) && existingRow.value.status === "resolved") {
            return;
          }
          yield* projectionPendingApprovalRepository.upsert({
            requestId,
            threadId: event.payload.threadId,
            turnId: event.payload.activity.turnId,
            status: "pending",
            decision: null,
            createdAt: Option.isSome(existingRow)
              ? existingRow.value.createdAt
              : event.payload.activity.createdAt,
            resolvedAt: null,
          });
          return;
        }

        case "thread.approval-response-requested": {
          const existingRow = yield* projectionPendingApprovalRepository.getByRequestId({
            requestId: event.payload.requestId,
          });
          yield* projectionPendingApprovalRepository.upsert({
            requestId: event.payload.requestId,
            threadId: Option.isSome(existingRow)
              ? existingRow.value.threadId
              : event.payload.threadId,
            turnId: Option.isSome(existingRow) ? existingRow.value.turnId : null,
            status: "resolved",
            decision: event.payload.decision,
            createdAt: Option.isSome(existingRow)
              ? existingRow.value.createdAt
              : event.payload.createdAt,
            resolvedAt: event.payload.createdAt,
          });
          return;
        }

        default:
          return;
      }
    });

  const applyThreadPullRequestsProjection = (event: OrchestrationEvent) =>
    Effect.gen(function* () {
      if (event.type !== "thread.created" && event.type !== "thread.meta-updated") return;
      const threadId = event.payload.threadId;
      const unlinked =
        event.type === "thread.meta-updated" ? event.payload.pullRequestUnlinked : undefined;
      if (unlinked) {
        // The delete trigger removes the link's search document too.
        yield* sql`DELETE FROM projection_thread_pull_requests
          WHERE thread_id = ${threadId} AND provider = ${unlinked.provider}
            AND lower(host) = lower(${unlinked.host})
            AND lower(repository) = lower(${unlinked.repository})
            AND number = ${unlinked.number}`.pipe(
          Effect.mapError(toPersistenceSqlError("ProjectionPipeline.threadPullRequests:delete")),
        );
        return;
      }
      const link = event.payload.pullRequest;
      if (!link) return;
      // This independent cursor also rebuilds links during startup replay. Search is
      // the first consumer; forge routing and review actions do not use these links.
      const linkId = JSON.stringify([
        threadId,
        link.provider,
        link.host,
        link.repository,
        link.number,
      ]);
      yield* sql`INSERT INTO projection_thread_pull_requests(link_id, thread_id, provider, host, repository, number, title, url, updated_at, repository_path)
      VALUES (${linkId}, ${threadId}, ${link.provider}, ${link.host}, ${link.repository}, ${link.number}, ${link.title}, ${link.url}, ${event.occurredAt}, ${link.repositoryPath ?? null})
      ON CONFLICT(link_id) DO UPDATE SET title = excluded.title, url = excluded.url, updated_at = excluded.updated_at,
        repository_path = COALESCE(excluded.repository_path, projection_thread_pull_requests.repository_path)`.pipe(
        Effect.mapError(toPersistenceSqlError("ProjectionPipeline.threadPullRequests:upsert")),
      );
    });

  const applyPendingUserInputsProjection = (event: OrchestrationEvent) =>
    Effect.gen(function* () {
      // Same list as the projector's `eventTypes`, so live projection and
      // bootstrap catch-up cannot disagree about which events matter.
      if (!isPendingUserInputEvent(event)) return;
      if (
        event.type === "thread.activity-appended" &&
        event.payload.activity.kind !== "user-input.requested" &&
        event.payload.activity.kind !== "user-input.resolved" &&
        event.payload.activity.kind !== ELICITATION_SUBMITTED_ACTIVITY_KIND
      )
        return;
      if (
        event.type === "thread.session-set" &&
        (event.payload.session.activeTurnId !== null || event.payload.session.status === "starting")
      )
        return;
      const threadId = event.payload.threadId;
      const rows = yield* sql<{
        readonly payload: string;
      }>`SELECT payload_json AS payload FROM projection_pending_user_inputs WHERE thread_id = ${threadId} AND resolution IS NULL`;
      const current: PendingUserInput[] = [];
      for (const row of rows) {
        const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(PendingUserInput))(
          row.payload,
        );
        if (decoded._tag === "Some") current.push(decoded.value);
        else yield* Effect.logWarning("Skipping invalid pending user input", { threadId });
      }
      const pendingEvent =
        event.type === "thread.reverted" &&
        event.payload.retainedTurnIds === undefined &&
        event.payload.removedTurnIds === undefined
          ? {
              ...event,
              payload: {
                ...event.payload,
                retainedTurnIds: retainedProjectionTurns(
                  yield* projectionTurnRepository.listByThreadId({ threadId }),
                  event.payload.turnCount,
                  event.payload,
                ).flatMap((turn) => (turn.turnId === null ? [] : [turn.turnId])),
              },
            }
          : event;
      const next = projectPendingUserInputs(current, pendingEvent);
      for (const input of current)
        if (!next.some((candidate) => candidate.requestId === input.requestId)) {
          yield* sql`UPDATE projection_pending_user_inputs SET resolution = 'resolved' WHERE thread_id = ${threadId} AND request_id = ${input.requestId}`;
        }
      for (const input of next) {
        const previous = current.find((candidate) => candidate.requestId === input.requestId);
        if (previous && previous.receipt !== input.receipt) {
          // Receipt transitions (submitted, indeterminate) update in place.
          yield* sql`UPDATE projection_pending_user_inputs SET payload_json = ${JSON.stringify(input)} WHERE thread_id = ${threadId} AND request_id = ${input.requestId} AND resolution IS NULL`;
          continue;
        }
        yield* sql`INSERT OR IGNORE INTO projection_pending_user_inputs(thread_id, request_id, payload_json) VALUES (${threadId}, ${input.requestId}, ${JSON.stringify(input)})`;
      }
    }).pipe(Effect.mapError(toPersistenceSqlError("ProjectionPipeline.pendingUserInputs")));

  // Adding a projector: on an existing install it has no cursor, so bootstrap
  // replays the whole event log through it before the server can serve
  // requests (millions of events on long-lived profiles). Give it `eventTypes`
  // when it only reacts to a few event types, or ship a migration that seeds
  // its `projection_state` row.
  const projectScheduledRunEvent = makeScheduledRunProjector(yield* makeScheduledTaskStore);
  const applyScheduledRunProjection = (event: OrchestrationEvent) =>
    projectScheduledRunEvent(event).pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const projectors: ReadonlyArray<ProjectorDefinition> = [
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.projects,
      eventTypes: ["project.created", "project.deleted", "project.meta-updated"],
      apply: applyProjectsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.projectMemories,
      eventTypes: ["project.memory-deleted", "project.memory-saved", "project.memory-updated"],
      apply: applyProjectMemoriesProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.projectSkills,
      eventTypes: ["project.deleted", "project.skills-replaced"],
      apply: applyProjectSkillsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.planningWorkflows,
      eventTypes: [
        "project.workflow-created",
        "project.workflow-deleted",
        "project.workflow-upserted",
      ],
      apply: applyPlanningWorkflowsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.codeReviewWorkflows,
      eventTypes: [
        "project.code-review-workflow-created",
        "project.code-review-workflow-deleted",
        "project.code-review-workflow-upserted",
      ],
      apply: applyCodeReviewWorkflowsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.investigationWorkflows,
      eventTypes: [
        "project.debug-workflow-created",
        "project.debug-workflow-deleted",
        "project.debug-workflow-upserted",
        "project.investigation-workflow-created",
        "project.investigation-workflow-deleted",
        "project.investigation-workflow-upserted",
      ],
      apply: applyInvestigationWorkflowsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
      eventTypes: [
        "thread.imported-messages-removed",
        "thread.message-sent",
        "thread.message-reasoning-tokens-added",
        "thread.reverted",
      ],
      apply: applyThreadMessagesProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
      eventTypes: ["thread.proposed-plan-upserted", "thread.reverted"],
      apply: applyThreadProposedPlansProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
      eventTypes: ["thread.activity-appended", "thread.reverted"],
      apply: applyThreadActivitiesProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.threadCommandExecutions,
      eventTypes: [
        "thread.command-execution-output-appended",
        "thread.command-execution-output-reconciled",
        "thread.command-execution-recorded",
        "thread.deleted",
        "thread.reverted",
      ],
      apply: applyThreadCommandExecutionsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.threadFileChanges,
      eventTypes: ["thread.file-change-recorded", "thread.reverted"],
      apply: applyThreadFileChangesProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
      eventTypes: [
        "thread.compacted",
        "thread.message-sent",
        "thread.reverted",
        "thread.session-set",
      ],
      apply: applyThreadSessionsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.usageFacts,
      eventTypes: ["thread.session-set", "thread.usage-recorded"],
      apply: applyUsageFactsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.threadTurns,
      eventTypes: [
        "thread.message-sent",
        "thread.reverted",
        "thread.session-set",
        "thread.turn-diff-completed",
        "thread.turn-interrupt-requested",
        "thread.turn-processing-quiesced",
        "thread.turn-start-requested",
      ],
      apply: applyThreadTurnsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
      eventTypes: [],
      apply: applyCheckpointsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.pendingApprovals,
      eventTypes: [
        "thread.activity-appended",
        "thread.approval-response-requested",
        "thread.reverted",
      ],
      apply: applyPendingApprovalsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.threads,
      eventTypes: [
        "thread.activity-appended",
        "thread.approval-response-requested",
        "thread.archived",
        "thread.auto-settle-changed",
        "thread.checkpoint-revert-requested",
        "thread.command-execution-output-appended",
        "thread.command-execution-recorded",
        "thread.compact-requested",
        "thread.compacted",
        "thread.created",
        "thread.deleted",
        "thread.file-change-recorded",
        "thread.imported-messages-removed",
        "thread.interaction-mode-set",
        "thread.legacy-pins-imported",
        "thread.message-sent",
        "thread.meta-updated",
        "thread.pins-replaced",
        "thread.proposed-plan-upserted",
        "thread.reverted",
        "thread.runtime-mode-set",
        "thread.session-notes-recorded",
        "thread.session-set",
        "thread.session-stop-requested",
        "thread.settled",
        "thread.snoozed",
        "thread.tasks.updated",
        "thread.title-regenerated",
        "thread.title-regeneration-discarded",
        "thread.title-regeneration-failed",
        "thread.title-regeneration-started",
        "thread.turn-diff-completed",
        "thread.turn-interrupt-requested",
        "thread.turn-start-requested",
        "thread.unarchived",
        "thread.unsettled",
        "thread.unsnoozed",
        "thread.user-input-response-requested",
      ],
      apply: applyThreadsProjection,
    },
    {
      // After `threads`: projection_pending_user_inputs.thread_id references
      // projection_threads, so a from-scratch bootstrap must create threads first.
      name: ORCHESTRATION_PROJECTOR_NAMES.pendingUserInputs,
      eventTypes: PENDING_USER_INPUT_EVENT_TYPES,
      apply: applyPendingUserInputsProjection,
    },
    {
      name: ORCHESTRATION_PROJECTOR_NAMES.threadPullRequests,
      eventTypes: ["thread.created", "thread.meta-updated"],
      apply: applyThreadPullRequestsProjection,
    },
    {
      name: "scheduledTaskRuns",
      eventTypes: SCHEDULED_RUN_EVENT_TYPES,
      apply: applyScheduledRunProjection,
    },
  ];

  const applyProjectorEvent = (
    projector: ProjectorDefinition,
    event: OrchestrationEvent,
    sideEffects: AttachmentSideEffects,
  ) =>
    measurePerformanceStage(
      probe,
      `projector.${projector.name}.${event.type}`,
      projector.apply(event, sideEffects),
    ).pipe(
      // A failure rolls back the whole batch, so name the event that caused it.
      Effect.tapCause((cause) =>
        Effect.logWarning("projector failed to apply event", {
          projector: projector.name,
          sequence: event.sequence,
          eventType: event.type,
          causePretty: Cause.pretty(cause),
        }),
      ),
    );

  const finishAttachmentSideEffects = (
    sideEffects: AttachmentSideEffects,
    context: {
      readonly projector: string;
      readonly sequence: number;
      readonly eventTypes: ReadonlyArray<OrchestrationEvent["type"]>;
    },
  ) =>
    runAttachmentSideEffects(sideEffects).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to apply projected attachment side-effects", {
          ...context,
          cause,
        }),
      ),
    );

  /**
   * Applies `events` (ascending sequence) and advances the projector cursor to
   * `cursor` in one transaction, then runs the collected attachment cleanup.
   */
  const applyEventsInTransaction = (
    projector: ProjectorDefinition,
    events: ReadonlyArray<OrchestrationEvent>,
    cursor: { readonly sequence: number; readonly occurredAt: string },
    deferCursor = false,
  ) =>
    Effect.gen(function* () {
      const attachmentSideEffects = makeAttachmentSideEffects();

      yield* sql.withTransaction(
        Effect.forEach(
          events,
          (event) => applyProjectorEvent(projector, event, attachmentSideEffects),
          { discard: true },
        ).pipe(
          Effect.flatMap(() =>
            deferCursor
              ? Effect.void
              : projectionStateRepository.upsert({
                  projector: projector.name,
                  lastAppliedSequence: cursor.sequence,
                  updatedAt: cursor.occurredAt,
                }),
          ),
        ),
      );

      yield* finishAttachmentSideEffects(attachmentSideEffects, {
        projector: projector.name,
        sequence: cursor.sequence,
        eventTypes: [...new Set(events.map((event) => event.type))],
      });
    });

  // Projectors without a type filter see every event.
  const handledTypes = new Map(
    projectors.map((projector) => [
      projector.name,
      projector.eventTypes === undefined ? null : new Set(projector.eventTypes),
    ]),
  );
  const handlesEvent = (projector: ProjectorDefinition, event: OrchestrationEvent) =>
    handledTypes.get(projector.name)?.has(event.type) ?? true;

  const commitCursors: NonNullable<OrchestrationProjectionPipelineShape["commitCursors"]> = (
    event,
  ) =>
    projectionStateRepository.upsertMany(
      projectors.map((projector) => ({
        projector: projector.name,
        lastAppliedSequence: event.sequence,
        updatedAt: event.occurredAt,
      })),
    );

  const readEventHead = sql<{
    readonly sequence: number;
    readonly occurredAt: string;
  }>`SELECT sequence, occurred_at AS "occurredAt" FROM orchestration_events ORDER BY sequence DESC LIMIT 1`.pipe(
    Effect.map((rows) => rows[0] ?? null),
  );

  /**
   * Catches one projector up to the end of the event log. Events are applied
   * in batches of BOOTSTRAP_BATCH_SIZE per transaction, and projectors with
   * `eventTypes` only read matching events. The cursor finishes at the log head
   * even when the last events were filtered out, so the next start does not
   * re-scan them.
   */
  const bootstrapProjector = (projector: ProjectorDefinition) =>
    Effect.gen(function* () {
      const stateRow = yield* projectionStateRepository.getByProjector({
        projector: projector.name,
      });
      const startSequence = Option.isSome(stateRow) ? stateRow.value.lastAppliedSequence : 0;
      const head = yield* readEventHead;
      if (head === null || head.sequence <= startSequence) {
        return;
      }

      const lag = head.sequence - startSequence;
      const logProgress = lag > BOOTSTRAP_BATCH_SIZE * BOOTSTRAP_PROGRESS_LOG_EVERY_BATCHES;
      const startedAt = Date.now();
      if (logProgress) {
        yield* Effect.log("projection bootstrap catch-up started").pipe(
          Effect.annotateLogs({
            projector: projector.name,
            fromSequence: startSequence,
            headSequence: head.sequence,
            filteredEventTypes: projector.eventTypes?.length ?? null,
          }),
        );
      }

      let cursorSequence = startSequence;
      let appliedEvents = 0;
      let batches = 0;
      yield* Stream.runForEach(
        eventStore
          .readFromSequence(
            startSequence,
            Number.MAX_SAFE_INTEGER,
            projector.eventTypes === undefined ? undefined : { eventTypes: projector.eventTypes },
          )
          .pipe(Stream.grouped(BOOTSTRAP_BATCH_SIZE)),
        (batch) =>
          Effect.gen(function* () {
            const last = batch[batch.length - 1]!;
            yield* applyEventsInTransaction(projector, batch, {
              sequence: last.sequence,
              occurredAt: last.occurredAt,
            });
            cursorSequence = last.sequence;
            appliedEvents += batch.length;
            batches += 1;
            if (logProgress && batches % BOOTSTRAP_PROGRESS_LOG_EVERY_BATCHES === 0) {
              yield* Effect.log("projection bootstrap catch-up progress").pipe(
                Effect.annotateLogs({
                  projector: projector.name,
                  cursorSequence,
                  headSequence: head.sequence,
                  appliedEvents,
                  elapsedMs: Date.now() - startedAt,
                }),
              );
            }
          }),
      );

      // Every event up to `head` was scanned, so a filtered projector can skip
      // the trailing events it ignores. The write only ever moves the cursor
      // forward (MAX in SQL), so it cannot undo a newer cursor even if
      // something else projected events while this scan ran. Today bootstrap
      // finishes before the engine's command worker starts, so nothing does.
      if (cursorSequence < head.sequence) {
        yield* sql`
          INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
          VALUES (${projector.name}, ${head.sequence}, ${head.occurredAt})
          ON CONFLICT (projector) DO UPDATE SET
            updated_at = CASE
              WHEN excluded.last_applied_sequence > last_applied_sequence THEN excluded.updated_at
              ELSE updated_at
            END,
            last_applied_sequence = MAX(last_applied_sequence, excluded.last_applied_sequence)
        `;
      }

      if (logProgress) {
        yield* Effect.log("projection bootstrap catch-up completed").pipe(
          Effect.annotateLogs({
            projector: projector.name,
            headSequence: head.sequence,
            appliedEvents,
            durationMs: Date.now() - startedAt,
          }),
        );
      }
    });

  const projectEvent: OrchestrationProjectionPipelineShape["projectEvent"] = (event, options) =>
    Effect.gen(function* () {
      const sideEffects = makeAttachmentSideEffects();
      // Live delivery is one atomic event. A late projector/cursor failure must
      // roll back every earlier projection, including direct calls outside the engine.
      // The engine defers cursors to commit them once per command batch.
      yield* sql.withTransaction(
        Effect.forEach(
          projectors.filter((projector) => handlesEvent(projector, event)),
          (projector) => applyProjectorEvent(projector, event, sideEffects),
          { concurrency: 1, discard: true },
        ).pipe(Effect.andThen(options?.deferCursor === true ? Effect.void : commitCursors(event))),
      );
      yield* finishAttachmentSideEffects(sideEffects, {
        projector: "live-event",
        sequence: event.sequence,
        eventTypes: [event.type],
      });
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig, serverConfig),
      Effect.asVoid,
      Effect.catchTag("SqlError", (sqlError) =>
        Effect.fail(toPersistenceSqlError("ProjectionPipeline.projectEvent:query")(sqlError)),
      ),
    );

  const bootstrap: OrchestrationProjectionPipelineShape["bootstrap"] = Effect.forEach(
    projectors,
    bootstrapProjector,
    { concurrency: 1 },
  ).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ServerConfig, serverConfig),
    Effect.asVoid,
    Effect.tap(() =>
      Effect.log("orchestration projection pipeline bootstrapped").pipe(
        Effect.annotateLogs({ projectors: projectors.length }),
      ),
    ),
    Effect.catchTag("SqlError", (sqlError) =>
      Effect.fail(toPersistenceSqlError("ProjectionPipeline.bootstrap:query")(sqlError)),
    ),
  );

  return {
    bootstrap,
    projectEvent,
    commitCursors,
  } satisfies OrchestrationProjectionPipelineShape;
});

export const OrchestrationProjectionPipelineLive = Layer.effect(
  OrchestrationProjectionPipeline,
  makeOrchestrationProjectionPipeline,
).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(ProjectionCodeReviewWorkflowRepositoryLive),
  Layer.provideMerge(ProjectionInvestigationWorkflowRepositoryLive),
  Layer.provideMerge(ProjectionPlanningWorkflowRepositoryLive),
  Layer.provideMerge(ProjectionProjectRepositoryLive),
  Layer.provideMerge(ProjectionProjectMemoryRepositoryLive),
  Layer.provideMerge(ProjectionProjectSkillRepositoryLive),
  Layer.provideMerge(ProjectionThreadRepositoryLive),
  Layer.provideMerge(ProjectionThreadMessageRepositoryLive),
  Layer.provideMerge(ProjectionThreadProposedPlanRepositoryLive),
  Layer.provideMerge(ProjectionThreadActivityRepositoryLive),
  Layer.provideMerge(ProjectionThreadCommandExecutionRepositoryLive),
  Layer.provideMerge(ProjectionThreadFileChangeRepositoryLive),
  Layer.provideMerge(ProjectionThreadSessionRepositoryLive),
  Layer.provideMerge(ProjectionTurnRepositoryLive),
  Layer.provideMerge(ProjectionPendingApprovalRepositoryLive),
  Layer.provideMerge(ProjectionStateRepositoryLive),
  Layer.provideMerge(UsageFactRepositoryLive),
);
