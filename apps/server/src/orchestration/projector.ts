import { pendingActivityWindow } from "@t3tools/shared/pendingActivityWindow";
import {
  reconcileNativeHistoryProjection,
  retainNativeTurnRows,
} from "@t3tools/shared/nativeHistoryReconciliation";
import {
  ThreadSettledPayload,
  ThreadUnsettledPayload,
  ThreadAutoSettleChangedPayload,
} from "@t3tools/contracts";
import type { OrchestrationEvent, OrchestrationReadModel, ThreadId } from "@t3tools/contracts";
import type { ProviderKind } from "@t3tools/contracts";
import { projectPendingUserInputs } from "@t3tools/shared/pendingUserInputs";
import { updateThreadPullRequestLinks } from "@t3tools/shared/sourceControl";
import { REASONING_STATUS_ACTIVITY_KIND } from "@t3tools/shared/orchestrationActivityPayload";
import {
  CodeReviewWorkflow,
  InvestigationWorkflow,
  isKnownProviderKind,
  PlanningWorkflow,
  OrchestrationCheckpointSummary,
  OrchestrationMessage,
  OrchestrationSession,
  OrchestrationThread,
} from "@t3tools/contracts";
import { Effect, Schema } from "effect";
import {
  estimateModelContextWindowTokens,
  estimateContextTokensAfterMessageUpdate,
  estimateMessageContextCharacters,
  roughTokenEstimateFromCharacters,
} from "@t3tools/shared/model";

import { toProjectorDecodeError, type OrchestrationProjectorDecodeError } from "./Errors.ts";
import {
  MessageSentPayloadSchema,
  ProjectCreatedPayload,
  ProjectDeletedPayload,
  ProjectMemoryDeletedPayload,
  ProjectMemorySavedPayload,
  ProjectMemoryUpdatedPayload,
  ProjectSkillsReplacedPayload,
  ProjectWorkflowCreatedPayload,
  ProjectWorkflowDeletedPayload,
  ProjectWorkflowUpsertedPayload,
  ProjectCodeReviewWorkflowCreatedPayload,
  ProjectCodeReviewWorkflowDeletedPayload,
  ProjectCodeReviewWorkflowUpsertedPayload,
  ProjectInvestigationWorkflowCreatedPayload,
  ProjectInvestigationWorkflowDeletedPayload,
  ProjectInvestigationWorkflowUpsertedPayload,
  ProjectMetaUpdatedPayload,
  ThreadActivityAppendedPayload,
  ThreadArchivedPayload,
  ThreadCompactedPayload,
  ThreadCreatedPayload,
  ThreadDeletedPayload,
  ThreadInteractionModeSetPayload,
  ThreadMetaUpdatedPayload,
  ThreadTitleRegenerationStartedPayload,
  ThreadTitleRegeneratedPayload,
  ThreadTitleRegenerationFailedPayload,
  ThreadTitleRegenerationDiscardedPayload,
  ThreadPinsReplacedPayload,
  ThreadLegacyPinsImportedPayload,
  ThreadMessageReasoningTokensAddedPayload,
  ThreadProposedPlanUpsertedPayload,
  ThreadRuntimeModeSetPayload,
  ThreadSnoozedPayload,
  ThreadRevertedPayload,
  ThreadSessionNotesRecordedPayload,
  ThreadSessionSetPayload,
  ThreadTasksUpdatedPayload,
  ThreadTurnDiffCompletedPayload,
  ThreadTurnProcessingQuiescedPayload,
  ThreadTurnStartRequestedPayload,
  ThreadUnarchivedPayload,
  ThreadUnsnoozedPayload,
} from "./Schemas.ts";
import {
  MAX_THREAD_ACTIVITIES,
  MAX_THREAD_CHECKPOINTS,
  MAX_THREAD_MESSAGES,
  MAX_THREAD_PROPOSED_PLANS,
} from "./readModelRetention.ts";
import { projectLatestTurnSession } from "@t3tools/shared/turnStateTransitions";
import { revertTaskToolState } from "@t3tools/shared/claudeTaskToolProjection";
import { mergeSessionCapabilities } from "../provider/sessionCapabilities.ts";
import { resolveTurnAssistantMessage } from "./turnAssistantMessage.ts";

type ThreadPatch = Partial<Omit<OrchestrationThread, "id" | "projectId">>;

function checkpointStatusToLatestTurnState(status: "ready" | "missing" | "error") {
  if (status === "error") return "error" as const;
  if (status === "missing") return "interrupted" as const;
  return "completed" as const;
}

function messageCharacters(
  message: Pick<OrchestrationMessage, "text" | "reasoningText" | "attachments">,
): number {
  return estimateMessageContextCharacters({
    text: message.text,
    reasoningText: message.reasoningText,
    attachmentNames: message.attachments?.map((attachment) => attachment.name),
  });
}

function totalMessageCharacters(messages: ReadonlyArray<OrchestrationMessage>): number {
  return messages.reduce((sum, message) => sum + messageCharacters(message), 0);
}

function threadProviderName(
  thread: Pick<OrchestrationThread, "session"> | null | undefined,
): ProviderKind | undefined {
  const providerName = thread?.session?.providerName;
  return isKnownProviderKind(providerName) ? providerName : undefined;
}

function revertedTaskFields(
  thread: Pick<OrchestrationThread, "tasks" | "tasksTracking">,
  retainedTurnIds: ReadonlyArray<string> | undefined,
): Pick<OrchestrationThread, "tasks" | "tasksTurnId" | "tasksUpdatedAt" | "tasksTracking"> {
  const reverted = revertTaskToolState(
    { tasks: thread.tasks, tracking: thread.tasksTracking ?? null },
    retainedTurnIds ? new Set(retainedTurnIds) : undefined,
  );
  return {
    tasks: [...reverted.tasks],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    tasksTracking: reverted.tracking,
  };
}

// Runs for every thread event (including streaming deltas) against every
// thread the server has ever seen, so copy the array rather than map it.
function updateThread(
  threads: ReadonlyArray<OrchestrationThread>,
  threadId: ThreadId,
  patch: ThreadPatch,
): ReadonlyArray<OrchestrationThread> {
  const index = threads.findIndex((thread) => thread.id === threadId);
  if (index === -1) return threads;
  const next = threads.slice();
  next[index] = { ...threads[index]!, ...patch };
  return next;
}

function decodeForEvent<A>(
  schema: Schema.Decoder<A, never>,
  value: unknown,
  eventType: OrchestrationEvent["type"],
  field: string,
): Effect.Effect<A, OrchestrationProjectorDecodeError> {
  return Effect.try({
    try: () => Schema.decodeUnknownSync(schema)(value),
    catch: (error) => toProjectorDecodeError(`${eventType}:${field}`)(error as Schema.SchemaError),
  });
}

function retainThreadMessagesAfterRevert(
  messages: ReadonlyArray<OrchestrationMessage>,
  retainedTurnIds: ReadonlySet<string>,
  turnCount: number,
  verifiedMessageIds: ReadonlyArray<string> = [],
): ReadonlyArray<OrchestrationMessage> {
  const retainedMessageIds = new Set<string>(verifiedMessageIds);
  for (const message of messages) {
    if (message.role === "system") {
      retainedMessageIds.add(message.id);
      continue;
    }
    if (message.turnId !== null && retainedTurnIds.has(message.turnId)) {
      retainedMessageIds.add(message.id);
    }
  }

  const retainedUserCount = messages.filter(
    (message) => message.role === "user" && retainedMessageIds.has(message.id),
  ).length;
  const missingUserCount = Math.max(0, turnCount - retainedUserCount);
  if (missingUserCount > 0) {
    const fallbackUserMessages = messages
      .filter(
        (message) =>
          message.role === "user" &&
          !retainedMessageIds.has(message.id) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
      )
      .slice(0, missingUserCount);
    for (const message of fallbackUserMessages) {
      retainedMessageIds.add(message.id);
    }
  }

  const retainedAssistantCount = messages.filter(
    (message) => message.role === "assistant" && retainedMessageIds.has(message.id),
  ).length;
  const missingAssistantCount = Math.max(0, turnCount - retainedAssistantCount);
  if (missingAssistantCount > 0) {
    const fallbackAssistantMessages = messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          !retainedMessageIds.has(message.id) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
      )
      .slice(0, missingAssistantCount);
    for (const message of fallbackAssistantMessages) {
      retainedMessageIds.add(message.id);
    }
  }

  return messages.filter((message) => retainedMessageIds.has(message.id));
}

function retainThreadActivitiesAfterRevert(
  activities: ReadonlyArray<OrchestrationThread["activities"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["activities"][number]> {
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainThreadProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<OrchestrationThread["proposedPlans"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["proposedPlans"][number]> {
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

function compareThreadActivities(
  left: OrchestrationThread["activities"][number],
  right: OrchestrationThread["activities"][number],
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

export function createEmptyReadModel(nowIso: string): OrchestrationReadModel {
  return {
    snapshotSequence: 0,
    pinRevision: 0,
    projects: [],
    threads: [],
    planningWorkflows: [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
    updatedAt: nowIso,
  };
}

export function projectEvent(
  model: OrchestrationReadModel,
  event: OrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  const nextBase: OrchestrationReadModel = {
    ...model,
    snapshotSequence: event.sequence,
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "project.created":
      return decodeForEvent(ProjectCreatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existing = nextBase.projects.find((entry) => entry.id === payload.projectId);
          const nextProject = {
            id: payload.projectId,
            kind: payload.kind,
            title: payload.title,
            workspaceRoot: payload.workspaceRoot,
            defaultModel: payload.defaultModel,
            defaultModelSelection: payload.defaultModelSelection ?? null,
            defaultEnvMode: payload.defaultEnvMode,
            icon: payload.icon,
            scripts: payload.scripts,
            memories: [],
            skills: [],
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
          };

          return {
            ...nextBase,
            projects: existing
              ? nextBase.projects.map((entry) =>
                  entry.id === payload.projectId ? nextProject : entry,
                )
              : [...nextBase.projects, nextProject],
          };
        }),
      );

    case "project.meta-updated":
      return decodeForEvent(ProjectMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  ...(payload.title !== undefined ? { title: payload.title } : {}),
                  ...(payload.pinned !== undefined ? { pinned: payload.pinned } : {}),
                  ...(payload.archived !== undefined ? { archived: payload.archived } : {}),
                  ...(payload.workspaceRoot !== undefined
                    ? { workspaceRoot: payload.workspaceRoot }
                    : {}),
                  ...(payload.defaultModel !== undefined
                    ? { defaultModel: payload.defaultModel }
                    : {}),
                  ...(payload.defaultEnvMode !== undefined
                    ? { defaultEnvMode: payload.defaultEnvMode }
                    : {}),
                  ...(payload.icon !== undefined ? { icon: payload.icon } : {}),
                  ...(payload.scripts !== undefined ? { scripts: payload.scripts } : {}),
                  updatedAt: payload.updatedAt,
                }
              : project,
          ),
        })),
      );

    case "project.deleted":
      return decodeForEvent(ProjectDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  deletedAt: payload.deletedAt,
                  updatedAt: payload.deletedAt,
                }
              : project,
          ),
        })),
      );

    case "project.memory-saved":
      return decodeForEvent(ProjectMemorySavedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id !== payload.projectId
              ? project
              : {
                  ...project,
                  memories: project.memories.some((memory) => memory.id === payload.memory.id)
                    ? project.memories.map((memory) =>
                        memory.id === payload.memory.id ? payload.memory : memory,
                      )
                    : [...project.memories, payload.memory],
                  updatedAt: payload.memory.updatedAt,
                },
          ),
        })),
      );

    case "project.memory-updated":
      return decodeForEvent(ProjectMemoryUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id !== payload.projectId
              ? project
              : {
                  ...project,
                  memories: project.memories.some((memory) => memory.id === payload.memory.id)
                    ? project.memories.map((memory) =>
                        memory.id === payload.memory.id ? payload.memory : memory,
                      )
                    : [...project.memories, payload.memory],
                  updatedAt: payload.memory.updatedAt,
                },
          ),
        })),
      );

    case "project.memory-deleted":
      return decodeForEvent(ProjectMemoryDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id !== payload.projectId
              ? project
              : {
                  ...project,
                  memories: project.memories.map((memory) =>
                    memory.id === payload.memoryId
                      ? {
                          ...memory,
                          deletedAt: payload.deletedAt,
                          updatedAt: payload.deletedAt,
                        }
                      : memory,
                  ),
                  updatedAt: payload.deletedAt,
                },
          ),
        })),
      );

    case "project.skills-replaced":
      return decodeForEvent(
        ProjectSkillsReplacedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id !== payload.projectId
              ? project
              : {
                  ...project,
                  skills: payload.skills,
                  updatedAt: payload.updatedAt,
                },
          ),
        })),
      );

    case "project.workflow-created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ProjectWorkflowCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const workflow = yield* decodeForEvent(
          PlanningWorkflow,
          payload.workflow,
          event.type,
          "workflow",
        );
        const existing = nextBase.planningWorkflows.find((entry) => entry.id === workflow.id);
        return {
          ...nextBase,
          planningWorkflows: existing
            ? nextBase.planningWorkflows.map((entry) =>
                entry.id === workflow.id ? workflow : entry,
              )
            : [...nextBase.planningWorkflows, workflow],
        };
      });

    case "project.workflow-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ProjectWorkflowUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const workflow = yield* decodeForEvent(
          PlanningWorkflow,
          payload.workflow,
          event.type,
          "workflow",
        );
        return {
          ...nextBase,
          planningWorkflows: nextBase.planningWorkflows.some((entry) => entry.id === workflow.id)
            ? nextBase.planningWorkflows.map((entry) =>
                entry.id === workflow.id ? workflow : entry,
              )
            : [...nextBase.planningWorkflows, workflow],
        };
      });

    case "project.workflow-deleted":
      return decodeForEvent(
        ProjectWorkflowDeletedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          planningWorkflows: nextBase.planningWorkflows.map((workflow) =>
            workflow.id === payload.workflowId
              ? {
                  ...workflow,
                  deletedAt: payload.deletedAt,
                  updatedAt: payload.deletedAt,
                }
              : workflow,
          ),
        })),
      );

    case "project.code-review-workflow-created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ProjectCodeReviewWorkflowCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const workflow = yield* decodeForEvent(
          CodeReviewWorkflow,
          payload.workflow,
          event.type,
          "workflow",
        );
        const existing = nextBase.codeReviewWorkflows.find((entry) => entry.id === workflow.id);
        return {
          ...nextBase,
          codeReviewWorkflows: existing
            ? nextBase.codeReviewWorkflows.map((entry) =>
                entry.id === workflow.id ? workflow : entry,
              )
            : [...nextBase.codeReviewWorkflows, workflow],
        };
      });

    case "project.code-review-workflow-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ProjectCodeReviewWorkflowUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const workflow = yield* decodeForEvent(
          CodeReviewWorkflow,
          payload.workflow,
          event.type,
          "workflow",
        );
        return {
          ...nextBase,
          codeReviewWorkflows: nextBase.codeReviewWorkflows.some(
            (entry) => entry.id === workflow.id,
          )
            ? nextBase.codeReviewWorkflows.map((entry) =>
                entry.id === workflow.id ? workflow : entry,
              )
            : [...nextBase.codeReviewWorkflows, workflow],
        };
      });

    case "project.code-review-workflow-deleted":
      return decodeForEvent(
        ProjectCodeReviewWorkflowDeletedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          codeReviewWorkflows: nextBase.codeReviewWorkflows.map((workflow) =>
            workflow.id === payload.workflowId
              ? {
                  ...workflow,
                  deletedAt: payload.deletedAt,
                  updatedAt: payload.deletedAt,
                }
              : workflow,
          ),
        })),
      );

    case "project.investigation-workflow-created":
    case "project.debug-workflow-created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ProjectInvestigationWorkflowCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const workflow = yield* decodeForEvent(
          InvestigationWorkflow,
          payload.workflow,
          event.type,
          "workflow",
        );
        const existing = nextBase.investigationWorkflows.find((entry) => entry.id === workflow.id);
        return {
          ...nextBase,
          investigationWorkflows: existing
            ? nextBase.investigationWorkflows.map((entry) =>
                entry.id === workflow.id ? workflow : entry,
              )
            : [...nextBase.investigationWorkflows, workflow],
        };
      });

    case "project.investigation-workflow-upserted":
    case "project.debug-workflow-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ProjectInvestigationWorkflowUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const workflow = yield* decodeForEvent(
          InvestigationWorkflow,
          payload.workflow,
          event.type,
          "workflow",
        );
        return {
          ...nextBase,
          investigationWorkflows: nextBase.investigationWorkflows.some(
            (entry) => entry.id === workflow.id,
          )
            ? nextBase.investigationWorkflows.map((entry) =>
                entry.id === workflow.id ? workflow : entry,
              )
            : [...nextBase.investigationWorkflows, workflow],
        };
      });

    case "project.investigation-workflow-deleted":
    case "project.debug-workflow-deleted":
      return decodeForEvent(
        ProjectInvestigationWorkflowDeletedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          investigationWorkflows: nextBase.investigationWorkflows.map((workflow) =>
            workflow.id === payload.workflowId
              ? {
                  ...workflow,
                  deletedAt: payload.deletedAt,
                  updatedAt: payload.deletedAt,
                }
              : workflow,
          ),
        })),
      );

    case "thread.created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread: OrchestrationThread = yield* decodeForEvent(
          OrchestrationThread,
          {
            id: payload.threadId,
            projectId: payload.projectId,
            title: payload.title,
            model: payload.model,
            ...(payload.modelSelection !== undefined
              ? { modelSelection: payload.modelSelection }
              : {}),
            runtimeMode: payload.runtimeMode,
            interactionMode: payload.interactionMode,
            branch: payload.branch,
            worktreePath: payload.worktreePath,
            scratchPath: payload.scratchPath,
            ...(payload.sideChatOf ? { sideChatOf: payload.sideChatOf } : {}),
            latestTurn: null,
            archivedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            titleSource: payload.titleSource ?? "legacy",
            titleRevision: payload.titleRevision ?? 0,
            titleUpdatedAt: payload.titleUpdatedAt ?? null,
            titleRegeneration: null,
            createdAt: payload.createdAt,
            lastInteractionAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
            estimatedContextTokens: null,
            modelContextWindowTokens: estimateModelContextWindowTokens(payload.model),
            messages: [],
            proposedPlans: [],
            tasks: [],
            tasksTurnId: null,
            tasksUpdatedAt: null,
            tasksTracking: null,
            compaction: null,
            sessionNotes: null,
            ...(payload.scheduledOrigin ? { scheduledOrigin: payload.scheduledOrigin } : {}),
            ...(payload.pullRequest ? { pullRequests: [payload.pullRequest] } : {}),
            threadReferences: payload.threadReferences,
            activities: [],
            checkpoints: [],
            session: null,
          },
          event.type,
          "thread",
        );
        const existing = nextBase.threads.find((entry) => entry.id === thread.id);
        return {
          ...nextBase,
          threads: existing
            ? nextBase.threads.map((entry) => (entry.id === thread.id ? thread : entry))
            : [...nextBase.threads, thread],
        };
      });

    case "thread.deleted":
      return decodeForEvent(ThreadDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          ...(payload.pinRevision !== undefined ? { pinRevision: payload.pinRevision } : {}),
          threads: updateThread(nextBase.threads, payload.threadId, {
            deletedAt: payload.deletedAt,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            titleRegeneration: null,
            updatedAt: payload.deletedAt,
          }),
        })),
      );

    case "thread.meta-updated":
      return decodeForEvent(ThreadMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const currentThread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              ...(payload.title !== undefined ? { title: payload.title } : {}),
              ...(payload.titleState !== undefined ? { titleState: payload.titleState } : {}),
              ...(payload.titleSource !== undefined ? { titleSource: payload.titleSource } : {}),
              ...(payload.titleRevision !== undefined
                ? { titleRevision: payload.titleRevision }
                : {}),
              ...(payload.titleUpdatedAt !== undefined
                ? { titleUpdatedAt: payload.titleUpdatedAt }
                : {}),
              ...(payload.titleRegeneration !== undefined
                ? { titleRegeneration: payload.titleRegeneration }
                : {}),
              ...(payload.model !== undefined ? { model: payload.model } : {}),
              ...(payload.modelSelection !== undefined
                ? { modelSelection: payload.modelSelection }
                : {}),
              ...(payload.model !== undefined
                ? {
                    modelContextWindowTokens: estimateModelContextWindowTokens(
                      payload.model,
                      threadProviderName(currentThread),
                    ),
                  }
                : {}),
              ...(payload.branch !== undefined ? { branch: payload.branch } : {}),
              ...(payload.worktreePath !== undefined ? { worktreePath: payload.worktreePath } : {}),
              ...(payload.pullRequest || payload.pullRequestUnlinked
                ? {
                    pullRequests: updateThreadPullRequestLinks(currentThread?.pullRequests, {
                      link: payload.pullRequest,
                      unlink: payload.pullRequestUnlinked,
                    }),
                  }
                : {}),
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    case "thread.title-regeneration-started":
      return decodeForEvent(
        ThreadTitleRegenerationStartedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            ...(payload.titleState ? { titleState: payload.titleState } : {}),
            titleRegeneration: payload.titleRegeneration,
            updatedAt: event.occurredAt,
          }),
        })),
      );

    case "thread.title-regenerated":
      return decodeForEvent(
        ThreadTitleRegeneratedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            title: payload.title,
            titleState: payload.titleState ?? null,
            titleSource: payload.titleSource,
            titleRevision: payload.titleRevision,
            titleUpdatedAt: payload.titleUpdatedAt,
            titleRegeneration: null,
            updatedAt: payload.titleUpdatedAt,
          }),
        })),
      );

    case "thread.title-regeneration-failed":
      return decodeForEvent(
        ThreadTitleRegenerationFailedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const current = nextBase.threads.find((thread) => thread.id === payload.threadId);
          return {
            ...nextBase,
            threads:
              current?.titleRegeneration?.requestId === payload.requestId
                ? updateThread(nextBase.threads, payload.threadId, {
                    titleRegeneration: null,
                    updatedAt: payload.failedAt,
                  })
                : [...nextBase.threads],
          };
        }),
      );

    case "thread.title-regeneration-discarded":
      return decodeForEvent(
        ThreadTitleRegenerationDiscardedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.as(nextBase));

    case "thread.settled":
      return decodeForEvent(ThreadSettledPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            settledAt: payload.settledAt,
            settledBy: payload.settledBy,
            updatedAt: event.occurredAt,
          }),
        })),
      );
    case "thread.unsettled":
      return decodeForEvent(ThreadUnsettledPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            settledAt: null,
            settledBy: null,
            lastInteractionAt: event.occurredAt,
            updatedAt: event.occurredAt,
          }),
        })),
      );
    case "thread.auto-settle-changed":
      return decodeForEvent(
        ThreadAutoSettleChangedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            autoSettleDisabled: !payload.enabled,
            updatedAt: event.occurredAt,
          }),
        })),
      );
    case "thread.archived":
      return decodeForEvent(ThreadArchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          ...(payload.pinRevision !== undefined ? { pinRevision: payload.pinRevision } : {}),
          threads: updateThread(nextBase.threads, payload.threadId, {
            archivedAt: payload.archivedAt,
            settledAt: null,
            settledBy: null,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            titleRegeneration: null,
            updatedAt: event.occurredAt,
          }),
        })),
      );

    case "thread.unarchived":
      return decodeForEvent(ThreadUnarchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            archivedAt: null,
            updatedAt: event.occurredAt,
          }),
        })),
      );

    case "thread.pins-replaced":
    case "thread.legacy-pins-imported":
      return decodeForEvent(
        event.type === "thread.pins-replaced"
          ? ThreadPinsReplacedPayload
          : ThreadLegacyPinsImportedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const pinOrderByThreadId = new Map(
            payload.pinnedThreadIds.map((threadId, index) => [threadId, index] as const),
          );
          return {
            ...nextBase,
            pinRevision: payload.pinRevision,
            threads: nextBase.threads.map((thread) => {
              const pinOrderKey = pinOrderByThreadId.get(thread.id);
              return pinOrderKey === undefined
                ? thread.pinnedAt === null && thread.pinOrderKey === null
                  ? thread
                  : { ...thread, pinnedAt: null, pinOrderKey: null }
                : {
                    ...thread,
                    pinnedAt: thread.pinnedAt ?? payload.updatedAt,
                    pinOrderKey,
                    snoozedUntil: null,
                    snoozedAt: null,
                  };
            }),
          };
        }),
      );

    case "thread.snoozed":
      return decodeForEvent(ThreadSnoozedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          ...(payload.pinRevision !== undefined ? { pinRevision: payload.pinRevision } : {}),
          threads: updateThread(nextBase.threads, payload.threadId, {
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: payload.snoozedUntil,
            snoozedAt: payload.snoozedAt,
            updatedAt: event.occurredAt,
          }),
        })),
      );

    case "thread.unsnoozed":
      return decodeForEvent(ThreadUnsnoozedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt: payload.unsnoozedAt,
          }),
        })),
      );

    case "thread.runtime-mode-set":
      return decodeForEvent(ThreadRuntimeModeSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            runtimeMode: payload.runtimeMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.interaction-mode-set":
      return decodeForEvent(
        ThreadInteractionModeSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            interactionMode: payload.interactionMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.imported-messages-removed": {
      const { threadId, messageIds, estimatedContextTokens } = event.payload;
      const thread = nextBase.threads.find((entry) => entry.id === threadId);
      if (!thread) return Effect.succeed(nextBase);
      const removed = new Set(messageIds);
      const messages = thread.messages.filter((message) => !removed.has(message.id));
      return Effect.succeed({
        ...nextBase,
        threads: updateThread(nextBase.threads, threadId, {
          messages,
          estimatedContextTokens,
          lastInteractionAt: event.occurredAt,
          updatedAt: event.occurredAt,
        }),
      });
    }

    case "thread.message-sent":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          MessageSentPayloadSchema,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const message: OrchestrationMessage = yield* decodeForEvent(
          OrchestrationMessage,
          {
            id: payload.messageId,
            role: payload.role,
            text: payload.text,
            ...(payload.authorship !== undefined ? { authorship: payload.authorship } : {}),
            reasoningText: payload.reasoningText ?? (payload.role === "assistant" ? "" : undefined),
            ...(payload.skillCall !== undefined ? { skillCall: payload.skillCall } : {}),
            ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {}),
            turnId: payload.turnId,
            streaming: payload.streaming,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
          },
          event.type,
          "message",
        );

        const existingMessage = thread.messages.find((entry) => entry.id === message.id);
        const messages = existingMessage
          ? thread.messages.map((entry) =>
              entry.id === message.id
                ? {
                    ...entry,
                    ...(event.metadata.source === "agent-history-import"
                      ? { role: message.role, createdAt: message.createdAt }
                      : {}),
                    text: payload.replace
                      ? message.text
                      : message.streaming
                        ? `${entry.text}${message.text}`
                        : message.text.length > 0
                          ? message.text
                          : entry.text,
                    reasoningText: payload.replace
                      ? message.reasoningText
                      : message.streaming
                        ? `${entry.reasoningText ?? ""}${message.reasoningText ?? ""}`
                        : (message.reasoningText ?? "").length > 0
                          ? message.reasoningText
                          : entry.reasoningText,
                    streaming: message.streaming,
                    updatedAt: message.updatedAt,
                    turnId: message.turnId,
                    ...(message.authorship !== undefined ? { authorship: message.authorship } : {}),
                    ...(message.skillCall !== undefined ? { skillCall: message.skillCall } : {}),
                    ...(message.attachments !== undefined
                      ? { attachments: message.attachments }
                      : {}),
                  }
                : entry,
            )
          : [...thread.messages, message];
        const cappedMessages = messages.slice(-MAX_THREAD_MESSAGES);
        const nextMessage =
          cappedMessages.find((entry) => entry.id === message.id) ??
          thread.messages.find((entry) => entry.id === message.id) ??
          message;
        const hasProviderTokenUsage = thread.session?.tokenUsageSource === "provider";
        const shouldRecomputeFromMessages =
          !hasProviderTokenUsage && thread.estimatedContextTokens === null;
        let estimatedContextTokens = thread.estimatedContextTokens;
        let session = thread.session;
        if (!hasProviderTokenUsage) {
          const localEstimatedContextTokens =
            event.metadata.importedHistoryEstimatedTokens ??
            (shouldRecomputeFromMessages
              ? roughTokenEstimateFromCharacters(totalMessageCharacters(cappedMessages))
              : estimateContextTokensAfterMessageUpdate({
                  previousEstimatedContextTokens: thread.estimatedContextTokens,
                  previousMessageCharacters: existingMessage
                    ? messageCharacters(existingMessage)
                    : 0,
                  nextMessageCharacters: messageCharacters(nextMessage),
                }));
          estimatedContextTokens = localEstimatedContextTokens;
          session =
            thread.session !== null && thread.session.tokenUsageSource !== "estimated"
              ? {
                  ...thread.session,
                  estimatedContextTokens: localEstimatedContextTokens,
                  tokenUsageSource: "estimated" as const,
                }
              : thread.session !== null &&
                  thread.session.estimatedContextTokens !== localEstimatedContextTokens
                ? {
                    ...thread.session,
                    estimatedContextTokens: localEstimatedContextTokens,
                  }
                : thread.session;
        }
        const latestTurn =
          payload.role === "assistant" &&
          payload.turnId !== null &&
          thread.latestTurn?.turnId === payload.turnId &&
          thread.latestTurn.assistantMessageId !== payload.messageId
            ? {
                ...thread.latestTurn,
                assistantMessageId: payload.messageId,
              }
            : thread.latestTurn;

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            messages: cappedMessages,
            ...(session !== thread.session ? { session } : {}),
            ...(latestTurn !== thread.latestTurn ? { latestTurn } : {}),
            estimatedContextTokens,
            lastInteractionAt: event.occurredAt,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.turn-start-requested":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnStartRequestedPayload,
          event.payload,
          event.type,
          "payload",
        );
        if (payload.modelSelection === undefined && payload.model === undefined) {
          return nextBase;
        }
        const currentThread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            ...(payload.model !== undefined ? { model: payload.model } : {}),
            ...(payload.modelSelection !== undefined
              ? { modelSelection: payload.modelSelection }
              : {}),
            ...(payload.model !== undefined
              ? {
                  modelContextWindowTokens: estimateModelContextWindowTokens(
                    payload.model,
                    threadProviderName(currentThread),
                  ),
                }
              : {}),
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.tasks.updated":
      return decodeForEvent(ThreadTasksUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            tasks: payload.tasks,
            tasksTurnId: payload.turnId,
            tasksUpdatedAt: payload.updatedAt,
            // Omitted tracking (TodoWrite) leaves native Task tool state untouched.
            ...(payload.tracking !== undefined ? { tasksTracking: payload.tracking } : {}),
            lastInteractionAt: payload.updatedAt,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.compacted":
      return decodeForEvent(ThreadCompactedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          const freshSession = payload.compaction.freshSessionRecordId !== undefined;
          const session =
            thread?.session === null || thread?.session === undefined
              ? (thread?.session ?? null)
              : {
                  ...thread.session,
                  ...(freshSession
                    ? {
                        status: "stopped" as const,
                        activeTurnId: null,
                        capabilities: null,
                        modelContextWindowTokens: payload.compaction.modelContextWindowTokens,
                        updatedAt: event.occurredAt,
                      }
                    : {}),
                  estimatedContextTokens: payload.compaction.estimatedTokens,
                  tokenUsageSource: "estimated" as const,
                };
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              compaction: payload.compaction,
              ...(session !== thread?.session ? { session } : {}),
              estimatedContextTokens: payload.compaction.estimatedTokens,
              ...(freshSession
                ? { modelContextWindowTokens: payload.compaction.modelContextWindowTokens }
                : {}),
              lastInteractionAt: event.occurredAt,
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.session-notes-recorded":
      return decodeForEvent(
        ThreadSessionNotesRecordedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            sessionNotes: payload.sessionNotes,
            updatedAt: event.occurredAt,
          }),
        })),
      );

    case "thread.user-input-resolved":
      return Effect.succeed({
        ...nextBase,
        threads: nextBase.threads.map((thread) =>
          thread.id === event.payload.threadId
            ? {
                ...thread,
                pendingUserInputs: projectPendingUserInputs(thread.pendingUserInputs ?? [], event),
              }
            : thread,
        ),
      });
    case "thread.conversation-revert-requested":
    case "thread.rewind-draft-resolved":
    case "thread.turn-steer-requested":
    case "thread.turn-interrupt-requested":
    case "thread.approval-response-requested":
    case "thread.user-input-response-requested":
    case "thread.session-stop-requested":
    case "thread.checkpoint-revert-requested":
    case "thread.compact-requested":
      return Effect.succeed({
        ...nextBase,
        threads: updateThread(nextBase.threads, event.payload.threadId, {
          lastInteractionAt: event.occurredAt,
          updatedAt: event.occurredAt,
        }),
      });

    case "thread.session-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadSessionSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const session: OrchestrationSession = yield* decodeForEvent(
          OrchestrationSession,
          payload.session,
          event.type,
          "session",
        );
        const nextSession: OrchestrationSession = {
          ...session,
          ...(session.autoCompactThreshold !== undefined ||
          thread.session?.autoCompactThreshold !== undefined
            ? {
                autoCompactThreshold:
                  session.autoCompactThreshold !== undefined
                    ? session.autoCompactThreshold
                    : session.providerName === thread.session?.providerName &&
                        session.providerInstanceId === thread.session?.providerInstanceId
                      ? (thread.session?.autoCompactThreshold ?? null)
                      : null,
              }
            : {}),
          ...(session.extensionStatuses !== undefined ||
          thread.session?.extensionStatuses !== undefined
            ? {
                extensionStatuses:
                  session.status === "stopped"
                    ? []
                    : (session.extensionStatuses ??
                      (session.providerName === thread.session?.providerName &&
                      session.providerInstanceId === thread.session?.providerInstanceId
                        ? thread.session?.extensionStatuses
                        : undefined) ??
                      []),
              }
            : {}),
          usageLimit: session.usageLimit ?? null,
          ...(session.estimatedContextTokens === undefined &&
          thread.session?.estimatedContextTokens !== undefined
            ? { estimatedContextTokens: thread.session.estimatedContextTokens }
            : {}),
          ...(session.estimatedThinkingTokens === undefined &&
          thread.session?.estimatedThinkingTokens !== undefined
            ? { estimatedThinkingTokens: thread.session.estimatedThinkingTokens }
            : {}),
          ...(session.modelContextWindowTokens === undefined &&
          thread.session?.modelContextWindowTokens !== undefined
            ? { modelContextWindowTokens: thread.session.modelContextWindowTokens }
            : {}),
          ...(session.tokenUsageSource === undefined &&
          thread.session?.tokenUsageSource !== undefined
            ? { tokenUsageSource: thread.session.tokenUsageSource }
            : {}),
          ...(() => {
            const capabilities = mergeSessionCapabilities(
              thread.session?.capabilities,
              session.capabilities,
            );
            return capabilities !== undefined ? { capabilities } : {};
          })(),
          ...(session.workflowExecutionProfile === undefined &&
          session.activeTurnId !== null &&
          thread.session?.activeTurnId === session.activeTurnId &&
          thread.session.workflowExecutionProfile !== undefined
            ? { workflowExecutionProfile: thread.session.workflowExecutionProfile }
            : {}),
        };
        const latestTurn = projectLatestTurnSession(thread.latestTurn, {
          session: nextSession,
          settledTurnId: payload.settledTurnId,
          settledTurnOutcome: payload.settledTurnOutcome,
        });

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            session: nextSession,
            pendingUserInputs: projectPendingUserInputs(thread.pendingUserInputs ?? [], event),
            estimatedContextTokens:
              nextSession.estimatedContextTokens ?? thread.estimatedContextTokens ?? null,
            estimatedThinkingTokens:
              nextSession.estimatedThinkingTokens ?? thread.estimatedThinkingTokens ?? null,
            modelContextWindowTokens:
              nextSession.modelContextWindowTokens ?? thread.modelContextWindowTokens ?? null,
            latestTurn,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.proposed-plan-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadProposedPlanUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const proposedPlans = [
          ...thread.proposedPlans.filter((entry) => entry.id !== payload.proposedPlan.id),
          payload.proposedPlan,
        ]
          .toSorted(
            (left, right) =>
              left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
          )
          .slice(-MAX_THREAD_PROPOSED_PLANS);

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            proposedPlans,
            lastInteractionAt: event.occurredAt,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.turn-diff-completed":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnDiffCompletedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const assistantMessageId =
          resolveTurnAssistantMessage(thread.messages, payload.turnId)?.id ??
          (thread.latestTurn?.turnId === payload.turnId
            ? thread.latestTurn.assistantMessageId
            : null) ??
          payload.assistantMessageId;
        const checkpoint = yield* decodeForEvent(
          OrchestrationCheckpointSummary,
          {
            turnId: payload.turnId,
            checkpointTurnCount: payload.checkpointTurnCount,
            checkpointRef: payload.checkpointRef,
            status: payload.status,
            files: payload.files,
            assistantMessageId,
            completedAt: payload.completedAt,
            ...(payload.checkpointOverlappedAt
              ? { checkpointOverlappedAt: payload.checkpointOverlappedAt }
              : {}),
          },
          event.type,
          "checkpoint",
        );

        // Do not let a placeholder (status "missing") overwrite a checkpoint
        // that has already been captured with a real git ref (status "ready").
        // ProviderRuntimeIngestion may fire multiple turn.diff.updated events
        // per turn; without this guard later placeholders would clobber the
        // real capture dispatched by CheckpointReactor.
        const existing = thread.checkpoints.find((entry) => entry.turnId === checkpoint.turnId);
        if (existing && existing.status !== "missing" && checkpoint.status === "missing") {
          return nextBase;
        }

        const checkpoints = [
          ...thread.checkpoints.filter((entry) => entry.turnId !== checkpoint.turnId),
          checkpoint,
        ]
          .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
          .slice(-MAX_THREAD_CHECKPOINTS);
        const shouldPreserveRunningLatestTurn =
          thread.latestTurn?.turnId === payload.turnId &&
          (thread.latestTurn.state === "running" || thread.latestTurn.state === "interrupted");
        // A "missing" placeholder carries no outcome. Keep the state the session
        // already settled, matching ProjectionPipeline; otherwise a completed
        // turn reads as interrupted until the next restart.
        const settledLatestTurnState =
          payload.status === "missing" &&
          thread.latestTurn?.turnId === payload.turnId &&
          (thread.latestTurn.state === "completed" || thread.latestTurn.state === "error")
            ? thread.latestTurn.state
            : null;
        const nextLatestTurn = shouldPreserveRunningLatestTurn
          ? {
              ...thread.latestTurn,
              assistantMessageId,
            }
          : {
              turnId: payload.turnId,
              state: settledLatestTurnState ?? checkpointStatusToLatestTurnState(payload.status),
              requestedAt:
                thread.latestTurn?.turnId === payload.turnId
                  ? thread.latestTurn.requestedAt
                  : payload.completedAt,
              startedAt:
                thread.latestTurn?.turnId === payload.turnId
                  ? (thread.latestTurn.startedAt ?? payload.completedAt)
                  : payload.completedAt,
              completedAt: payload.completedAt,
              processingQuiescedAt:
                thread.latestTurn?.turnId === payload.turnId
                  ? thread.latestTurn.processingQuiescedAt
                  : null,
              assistantMessageId,
              ...((thread.latestTurn?.workflowExecutionProfile ??
              thread.session?.workflowExecutionProfile)
                ? {
                    workflowExecutionProfile:
                      thread.latestTurn?.workflowExecutionProfile ??
                      thread.session?.workflowExecutionProfile,
                  }
                : {}),
            };

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            checkpoints,
            latestTurn:
              thread.latestTurn && thread.latestTurn.turnId !== payload.turnId
                ? thread.latestTurn
                : nextLatestTurn,
            lastInteractionAt: event.occurredAt,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.turn-processing-quiesced":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnProcessingQuiescedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread?.latestTurn || thread.latestTurn.turnId !== payload.turnId) return nextBase;
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            latestTurn: {
              ...thread.latestTurn,
              processingQuiescedAt: payload.processingQuiescedAt,
            },
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.reverted":
      return decodeForEvent(ThreadRevertedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }

          if (payload.removedTurnIds) {
            const removed = new Set(payload.removedTurnIds);
            return {
              ...nextBase,
              threads: updateThread(nextBase.threads, payload.threadId, {
                ...reconcileNativeHistoryProjection(
                  thread,
                  removed,
                  new Set(payload.removedMessageIds ?? []),
                ),
                checkpoints: retainNativeTurnRows(thread.checkpoints, removed),
                pendingUserInputs: projectPendingUserInputs(thread.pendingUserInputs ?? [], event),
                session: thread.session
                  ? {
                      ...thread.session,
                      estimatedContextTokens: undefined,
                      tokenUsageSource: undefined,
                    }
                  : null,
                lastInteractionAt: event.occurredAt,
                updatedAt: event.occurredAt,
              }),
            };
          }

          const explicitRetainedTurnIds =
            payload.retainedTurnIds && new Set(payload.retainedTurnIds);
          const checkpoints = thread.checkpoints
            .filter((entry) =>
              explicitRetainedTurnIds
                ? explicitRetainedTurnIds.has(entry.turnId)
                : entry.checkpointTurnCount <= payload.turnCount,
            )
            .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
            .slice(-MAX_THREAD_CHECKPOINTS);
          const retainedTurnIds = new Set(
            payload.retainedTurnIds ?? checkpoints.map((checkpoint) => checkpoint.turnId),
          );
          const messages = retainThreadMessagesAfterRevert(
            thread.messages,
            retainedTurnIds,
            payload.turnCount,
            payload.retainedMessageIds,
          ).slice(-MAX_THREAD_MESSAGES);
          const proposedPlans = retainThreadProposedPlansAfterRevert(
            thread.proposedPlans,
            retainedTurnIds,
          ).slice(-200);
          const activities = retainThreadActivitiesAfterRevert(thread.activities, retainedTurnIds);

          const latestCheckpoint =
            (payload.retainedTurnIds
              ? checkpoints.find(
                  (checkpoint) => checkpoint.turnId === payload.retainedTurnIds!.at(-1),
                )
              : checkpoints.at(-1)) ?? null;
          const latestTurn =
            latestCheckpoint === null
              ? null
              : {
                  turnId: latestCheckpoint.turnId,
                  state: checkpointStatusToLatestTurnState(latestCheckpoint.status),
                  requestedAt: latestCheckpoint.completedAt,
                  startedAt: latestCheckpoint.completedAt,
                  completedAt: latestCheckpoint.completedAt,
                  processingQuiescedAt: null,
                  assistantMessageId: latestCheckpoint.assistantMessageId,
                };
          const session =
            thread.session === null
              ? null
              : {
                  ...thread.session,
                  estimatedContextTokens: undefined,
                  tokenUsageSource: undefined,
                };

          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              checkpoints,
              messages,
              proposedPlans,
              pendingUserInputs: projectPendingUserInputs(thread.pendingUserInputs ?? [], {
                ...event,
                type: "thread.reverted",
                payload: { ...payload, retainedTurnIds: [...retainedTurnIds] },
              }),
              // TodoWrite snapshots are cleared; native Task tool state drops and
              // suppresses tasks from discarded turns and bumps its generation.
              ...revertedTaskFields(thread, [...retainedTurnIds]),
              compaction: null,
              ...(session !== thread.session ? { session } : {}),
              estimatedContextTokens: null,
              activities,
              latestTurn,
              lastInteractionAt: event.occurredAt,
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.activity-appended":
      return decodeForEvent(
        ThreadActivityAppendedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }

          const activities = pendingActivityWindow(
            [
              ...thread.activities.filter((entry) => entry.id !== payload.activity.id),
              payload.activity,
            ].toSorted(compareThreadActivities),
            MAX_THREAD_ACTIVITIES,
          );
          // The live reasoning status is upserted often; it must not reorder
          // threads or mark them unread.
          const touchesRecency = payload.activity.kind !== REASONING_STATUS_ACTIVITY_KIND;

          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              activities,
              pendingUserInputs: projectPendingUserInputs(thread.pendingUserInputs ?? [], event),
              ...(touchesRecency
                ? { lastInteractionAt: event.occurredAt, updatedAt: event.occurredAt }
                : {}),
            }),
          };
        }),
      );

    case "thread.command-execution-recorded":
      return Effect.succeed(nextBase);

    case "thread.command-execution-output-appended":
    case "thread.command-execution-output-reconciled":
      return Effect.succeed(nextBase);

    case "thread.file-change-recorded":
    case "thread.usage-recorded":
      return Effect.succeed(nextBase);

    case "thread.message-reasoning-tokens-added":
      return decodeForEvent(
        ThreadMessageReasoningTokensAddedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread?.messages.some((entry) => entry.id === payload.messageId)) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              messages: thread.messages.map((entry) =>
                entry.id === payload.messageId
                  ? {
                      ...entry,
                      reasoningTokens: (entry.reasoningTokens ?? 0) + payload.tokens,
                      reasoningTokensEstimated:
                        (entry.reasoningTokensEstimated ?? false) || payload.estimated,
                    }
                  : entry,
              ),
            }),
          };
        }),
      );

    default: {
      const exhaustiveEvent: never = event;
      void exhaustiveEvent;
      // Schema decoding normally makes this unreachable. Keep replay tolerant
      // if a newer server has written an event this build does not understand.
      return Effect.succeed(nextBase);
    }
  }
}
