import * as Schema from "effect/Schema";
import { CommandId, EventId, MessageId } from "@t3tools/contracts";
import { planImportedSessionHistory } from "./importedSessionHistory";
import { roughTokenEstimateFromCharacters } from "@t3tools/shared/model";
import { answerMessageIdFor } from "@t3tools/shared/answerDelivery";
import { activeSteerTurnId } from "@t3tools/shared/providerRuntimeCapabilities";
import { mobilePlanAction } from "./mobilePlanAction.ts";
import {
  MAX_PINNED_THREADS,
  PROVIDER_DISPLAY_NAMES,
  SCRIPT_RUN_COMMAND_PATTERN,
  ProjectId,
  type ProviderKind,
  type WorkflowModelSlot,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { Effect } from "effect";
import { withEventBase } from "./eventBase.ts";
import { resolveRebindSessionTurn } from "./sessionRebind.ts";
import {
  decideWorkflowArchive,
  decideWorkflowDelete,
  requireAttachableWorkflowThreads,
  retainedWorkflowThreadIds,
  workflowEntries,
} from "./workflowArchiveLifecycle.ts";
import {
  documentWorkflowForThread,
  defaultDocumentReaderSlot,
  isDocumentWorkflow,
} from "@t3tools/shared/documentWorkflow";
import {
  SCRATCH_PROJECT_TITLE,
  isScratchProject,
  isScratchThreadFolder,
} from "@t3tools/shared/scratchProject";

import { canonicalJson } from "../canonicalJsonHash.ts";
import {
  OrchestrationCommandInvariantError,
  ThreadSettingsChangedError,
  ThreadTurnAlreadyActiveError,
} from "./Errors.ts";
import {
  listThreadsByProjectId,
  requireProject,
  requireProjectAbsent,
  requireThread,
  requireThreadArchived,
  requireThreadAbsent,
  requireThreadNotArchived,
} from "./commandInvariants.ts";
import { validateThreadTaskTracking, validateThreadTasks } from "./threadTasks.ts";
import {
  resolveWorkflowBehavior,
  documentWorkflowCreateInvariant,
  newRunStageRequiresReadOnlyProvider,
  READ_ONLY_WORKFLOW_LEGACY_TEMPLATE_MESSAGE,
  readOnlyStageLacksExecutionProfile,
  type WorkflowBehaviorStage,
  type WorkflowRunKind,
} from "./workflowBehavior.ts";
import {
  buildCodeReviewWorkflowRecord,
  buildInvestigationWorkflowRecord,
  buildPlanningWorkflowRecord,
  codeReviewCommandReviewers,
  investigationCommandInvestigators,
  planningCommandAuthors,
} from "./workflowRecordBuilders.ts";
import {
  codeReviewReviewers,
  investigationCrossReviewsError,
  investigationInvestigators,
  planningBranches,
  planReviewEdgesError,
  workflowMaxParticipants,
  workflowModelSlotsHaveDuplicate,
  type WorkflowActorKind,
} from "@t3tools/shared/workflowParticipants";
import {
  providerSupportsReadOnlyWorkflow,
  type WorkflowProviderSnapshot,
} from "@t3tools/shared/workflowProviders";

const nowIso = () => new Date().toISOString();
const DEFAULT_ASSISTANT_DELIVERY_MODE = "buffered" as const;
export const GLOBAL_PIN_AGGREGATE_ID = ProjectId.makeUnsafe("f5-global-pins");

type SessionSetInput = Extract<OrchestrationCommand, { type: "thread.session.set" }>["session"];

/**
 * An expired-login failure lasts only while session updates still concern it:
 * updates for the failed turn itself, or status refreshes that keep the same
 * error. A different turn, a new error (such as a later send that fails before
 * starting), a cleared error, or another provider account ends it. Ingestion
 * passes the failure explicitly when the failed turn completes.
 */
export function carryAuthFailure(
  next: SessionSetInput,
  previous: OrchestrationReadModel["threads"][number]["session"] | null | undefined,
): SessionSetInput["authFailure"] {
  if (next.authFailure !== undefined) return next.authFailure;
  const failure = previous?.authFailure;
  if (!failure) return null;
  if (next.lastError === null) return null;
  if ((next.providerInstanceId ?? failure.providerInstanceId) !== failure.providerInstanceId)
    return null;
  if (next.activeTurnId) return next.activeTurnId === failure.turnId ? failure : null;
  return (next.lastErrorId ?? null) === (previous?.lastErrorId ?? null) ? failure : null;
}

/** The scratch project is server-owned: its folder, actions, memories and skills stay fixed. */
function scratchProjectRefusal(commandType: string, what: string) {
  return new OrchestrationCommandInvariantError({
    commandType,
    detail: `The home for threads without a project cannot change ${what}.`,
  });
}

const requireNonScratchProject = Effect.fnUntraced(function* (
  readModel: OrchestrationReadModel,
  command: OrchestrationCommand,
  projectId: ProjectId,
  what: string,
) {
  const project = yield* requireProject({ readModel, command, projectId });
  if (isScratchProject(project)) return yield* scratchProjectRefusal(command.type, what);
  return project;
});

function unsupportedWorkflowBehaviorMessage(input: {
  readonly templateId: string;
  readonly templateVersion: number;
}): string | null {
  try {
    resolveWorkflowBehavior({
      runKind: "planning",
      templateId: input.templateId,
      templateVersion: input.templateVersion,
    });
    return null;
  } catch (cause) {
    return cause instanceof Error ? cause.message : "Unsupported planning workflow template.";
  }
}

const WORKFLOW_ACTOR_NOUNS: Record<WorkflowActorKind, string> = {
  planning: "authors",
  document: "authors",
  codeReview: "reviewers",
  investigation: "investigators",
};

const WORKFLOW_TYPE_NAMES: Record<WorkflowActorKind, string> = {
  planning: "Feature workflows",
  document: "Document workflows",
  codeReview: "Code review workflows",
  investigation: "Investigation workflows",
};

/** Rejects a roster larger than the workflow type allows. */
function workflowActorCountMessage(kind: WorkflowActorKind, count: number): string | null {
  const max = workflowMaxParticipants(kind);
  return count > max
    ? `${WORKFLOW_TYPE_NAMES[kind]} support up to ${max} ${WORKFLOW_ACTOR_NOUNS[kind]}.`
    : null;
}

/**
 * The first slot whose provider cannot run its stage's read-only workflow profile. Documents
 * check every slot (every document turn is read-only); other types check stages with a profile.
 */
function readOnlyWorkflowSlotMessage(input: {
  readonly runKind: WorkflowRunKind;
  readonly templateId: string;
  readonly templateVersion: number;
  readonly document: boolean;
  readonly slots: ReadonlyArray<{
    readonly slot: Pick<WorkflowModelSlot, "provider"> | null | undefined;
    readonly stage: WorkflowBehaviorStage;
  }>;
  readonly providerInstances: ReadonlyArray<WorkflowProviderSnapshot>;
}): string | null {
  let behavior: ReturnType<typeof resolveWorkflowBehavior> | null = null;
  try {
    behavior = resolveWorkflowBehavior(input);
  } catch {
    // Unsupported templates are reported by their own invariant.
  }
  for (const { slot, stage } of input.slots) {
    if (!slot) continue;
    if (!input.document && (!behavior || !newRunStageRequiresReadOnlyProvider(behavior, stage)))
      continue;
    if (providerSupportsReadOnlyWorkflow(slot.provider, input.providerInstances)) {
      if (behavior && readOnlyStageLacksExecutionProfile(behavior, stage, slot.provider)) {
        return READ_ONLY_WORKFLOW_LEGACY_TEMPLATE_MESSAGE;
      }
      continue;
    }
    return `${PROVIDER_DISPLAY_NAMES[slot.provider]} cannot enforce read-only ${
      input.document ? "document" : "workflow"
    } turns.`;
  }
  return null;
}

/**
 * An upsert keeps the stored roster: the actor count and, per position, the primary thread and
 * the slot's provider and model. Without a stored record (archive handling) nothing is compared.
 */
function workflowRosterChangeMessage(
  stored:
    | ReadonlyArray<{ readonly threadId: ThreadId; readonly slot: WorkflowModelSlot }>
    | undefined,
  next: ReadonlyArray<{ readonly threadId: ThreadId; readonly slot: WorkflowModelSlot }>,
): string | null {
  if (!stored) return null;
  if (stored.length !== next.length) return "Workflow upserts cannot add or remove actors.";
  for (const [index, actor] of next.entries()) {
    const previous = stored[index]!;
    if (
      previous.threadId !== actor.threadId ||
      previous.slot.provider !== actor.slot.provider ||
      previous.slot.model !== actor.slot.model
    ) {
      return "Workflow upserts cannot change an actor's thread or model.";
    }
  }
  return null;
}

function makeThreadUnsnoozedEvent(input: {
  readonly commandId: OrchestrationCommand["commandId"];
  readonly threadId: ThreadId;
  readonly occurredAt: string;
}): Omit<OrchestrationEvent, "sequence"> {
  return {
    ...withEventBase({
      aggregateKind: "thread",
      aggregateId: input.threadId,
      occurredAt: input.occurredAt,
      commandId: input.commandId,
    }),
    type: "thread.unsnoozed",
    payload: {
      threadId: input.threadId,
      unsnoozedAt: input.occurredAt,
    },
  };
}

const decideCommand = Effect.fn("decideOrchestrationCommand")(function* ({
  command,
  readModel,
  providerInstances = [],
  nativeRemovedMessageIds = [],
}: {
  readonly command: OrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  readonly nativeRemovedMessageIds?: readonly import("@t3tools/contracts").MessageId[];
  readonly providerInstances?: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "driver" | "runtimeCapabilities">
  >;
}): Effect.fn.Return<
  Omit<OrchestrationEvent, "sequence"> | ReadonlyArray<Omit<OrchestrationEvent, "sequence">>,
  OrchestrationCommandInvariantError | ThreadTurnAlreadyActiveError | ThreadSettingsChangedError
> {
  switch (command.type) {
    case "thread.import": {
      const project = yield* requireProject({ readModel, command, projectId: command.projectId });
      if (project.workspaceRoot !== command.expectedWorkspaceRoot)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The project directory changed before history import.",
        });
      if (command.worktreePath !== null || command.branch !== null)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Imported history cannot create a worktree or change branches.",
        });
      const existing = readModel.threads.find((thread) => thread.id === command.threadId);
      const { changed, removed, hasExtraMessages, noticeId, needsNotice } =
        planImportedSessionHistory(
          command.threadId,
          existing,
          command.messages,
          command.truncated ?? false,
        );
      const estimatedContextTokens = roughTokenEstimateFromCharacters(
        command.messages.reduce((total, message) => total + message.text.length, 0),
      );
      const occurredAt = command.messages.reduce(
        (latest, message) =>
          Date.parse(message.createdAt) > Date.parse(latest) ? message.createdAt : latest,
        existing?.lastInteractionAt ?? command.createdAt,
      );
      const messageEvents = changed.map(({ messageId, message, replace }, index) => ({
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
          metadata: {
            source: "agent-history-import",
            ...(index === changed.length - 1 && removed.length === 0
              ? { importedHistoryEstimatedTokens: estimatedContextTokens }
              : {}),
          },
        }),
        type: "thread.message-sent" as const,
        payload: {
          threadId: command.threadId,
          messageId,
          role: message.role,
          text: message.text,
          turnId: null,
          streaming: false,
          createdAt: message.createdAt,
          updatedAt: message.createdAt,
          ...(replace ? { replace: true as const } : {}),
        },
      }));
      if (existing) {
        // Decide in the orchestration queue so a concurrent first turn protects its history.
        if (
          existing.deletedAt ||
          existing.projectId !== project.id ||
          !existing.id.startsWith("import:") ||
          hasExtraMessages ||
          ((changed.length > 0 || removed.length > 0 || needsNotice) &&
            (existing.latestTurn !== null || existing.session !== null))
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The imported thread has changed in F5 or contains more history.",
          });
        }
      }
      const created = existing
        ? []
        : yield* decideCommand({
            command: { ...command, type: "thread.create" },
            readModel,
            providerInstances,
            nativeRemovedMessageIds,
          });
      const events: Array<Omit<OrchestrationEvent, "sequence">> = (
        Array.isArray(created) ? created : [created]
      ).map((event) =>
        event.type === "thread.created" && command.modelSelection
          ? { ...event, payload: { ...event.payload, modelSelection: command.modelSelection } }
          : event,
      );
      events.push(...messageEvents);
      if (removed.length > 0) {
        events.push({
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          }),
          type: "thread.imported-messages-removed",
          payload: {
            threadId: command.threadId,
            messageIds: removed,
            estimatedContextTokens,
          },
        });
      }
      if (needsNotice) {
        events.push({
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          }),
          type: "thread.activity-appended",
          payload: {
            threadId: command.threadId,
            activity: {
              id: noticeId,
              tone: "info",
              kind: "history-truncated",
              summary:
                "Imported history was truncated. The original session transcript is unchanged.",
              payload: null,
              turnId: null,
              createdAt: existing?.createdAt ?? command.createdAt,
            },
          },
        });
      }
      return events;
    }
    case "project.create": {
      yield* requireProjectAbsent({
        readModel,
        command,
        projectId: command.projectId,
      });

      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "project.created",
        payload: {
          projectId: command.projectId,
          kind: "standard",
          title: command.title,
          workspaceRoot: command.workspaceRoot,
          defaultModel: command.defaultModelSelection?.model ?? command.defaultModel ?? null,
          defaultModelSelection: command.defaultModelSelection ?? null,
          defaultEnvMode: command.defaultEnvMode ?? null,
          icon: command.icon ?? null,
          scripts: [],
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "project.scratch.create": {
      yield* requireProjectAbsent({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (readModel.projects.some((project) => isScratchProject(project) && !project.deletedAt))
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This profile already has a home for threads without a project.",
        });
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "project.created",
        payload: {
          projectId: command.projectId,
          kind: "scratch",
          title: SCRATCH_PROJECT_TITLE,
          workspaceRoot: command.workspaceRoot,
          defaultModel: null,
          defaultEnvMode: null,
          icon: { type: "lucide", glyph: "folder", color: "gray" },
          scripts: [],
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "project.meta.update": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (
        isScratchProject(project) &&
        (command.pinned !== undefined || command.archived !== undefined)
      )
        return yield* scratchProjectRefusal(command.type, "its visibility");
      if (
        isScratchProject(project) &&
        (command.workspaceRoot !== undefined || command.scripts !== undefined)
      )
        return yield* scratchProjectRefusal(command.type, "its folder or actions");
      if (command.scripts !== undefined) {
        const oldIds = new Set(
          readModel.projects
            .find((entry) => entry.id === command.projectId)
            ?.scripts.map((script) => script.id),
        );
        for (const script of command.scripts) {
          if (
            !oldIds.has(script.id) &&
            !Schema.is(SCRIPT_RUN_COMMAND_PATTERN)(`script.${script.id}.run`)
          ) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: `Invalid project script ID: ${script.id}`,
            });
          }
        }
      }
      const occurredAt = nowIso();
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.pinned !== undefined ? { pinned: command.pinned } : {}),
          ...(command.archived !== undefined ? { archived: command.archived } : {}),
          ...(command.workspaceRoot !== undefined ? { workspaceRoot: command.workspaceRoot } : {}),
          ...(command.defaultModel !== undefined ? { defaultModel: command.defaultModel } : {}),
          ...(command.defaultEnvMode !== undefined
            ? { defaultEnvMode: command.defaultEnvMode }
            : {}),
          ...(command.icon !== undefined ? { icon: command.icon } : {}),
          ...(command.scripts !== undefined ? { scripts: command.scripts } : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "project.delete": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (isScratchProject(project)) return yield* scratchProjectRefusal(command.type, "it");
      const activeChildThreadCount = listThreadsByProjectId(readModel, command.projectId).filter(
        (thread) => thread.deletedAt === null,
      ).length;
      if (activeChildThreadCount > 0) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is not empty and cannot be deleted while active threads still exist.`,
        });
      }
      const occurredAt = nowIso();
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.deleted",
        payload: {
          projectId: command.projectId,
          deletedAt: occurredAt,
        },
      };
    }

    case "project.memory.save": {
      yield* requireNonScratchProject(readModel, command, command.projectId, "memories");
      const existing = readModel.projects
        .find((project) => project.id === command.projectId)
        ?.memories.find((memory) => memory.id === command.memoryId && memory.deletedAt === null);
      if (existing) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project memory '${command.memoryId}' already exists.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "project.memory-saved",
        payload: {
          projectId: command.projectId,
          memory: {
            id: command.memoryId,
            projectId: command.projectId,
            scope: command.scope,
            type: command.memoryType,
            name: command.name,
            description: command.description,
            body: command.body,
            createdAt: command.createdAt,
            updatedAt: command.createdAt,
            deletedAt: null,
          },
        },
      };
    }

    case "project.memory.update": {
      yield* requireNonScratchProject(readModel, command, command.projectId, "memories");
      const existing = readModel.projects
        .find((project) => project.id === command.projectId)
        ?.memories.find((memory) => memory.id === command.memoryId && memory.deletedAt === null);
      if (!existing) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project memory '${command.memoryId}' does not exist.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.updatedAt,
          commandId: command.commandId,
        }),
        type: "project.memory-updated",
        payload: {
          projectId: command.projectId,
          memory: {
            ...existing,
            scope: command.scope,
            type: command.memoryType,
            name: command.name,
            description: command.description,
            body: command.body,
            updatedAt: command.updatedAt,
          },
        },
      };
    }

    case "project.memory.delete": {
      yield* requireNonScratchProject(readModel, command, command.projectId, "memories");
      const existing = readModel.projects
        .find((project) => project.id === command.projectId)
        ?.memories.find((memory) => memory.id === command.memoryId && memory.deletedAt === null);
      if (!existing) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project memory '${command.memoryId}' does not exist.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.deletedAt,
          commandId: command.commandId,
        }),
        type: "project.memory-deleted",
        payload: {
          projectId: command.projectId,
          memoryId: command.memoryId,
          deletedAt: command.deletedAt,
        },
      };
    }

    case "project.skills.replace": {
      yield* requireNonScratchProject(readModel, command, command.projectId, "skills");
      const mismatchedSkill = command.skills.find((skill) => skill.projectId !== command.projectId);
      if (mismatchedSkill) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Skill '${mismatchedSkill.id}' must belong to project '${command.projectId}'.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.updatedAt,
          commandId: command.commandId,
        }),
        type: "project.skills-replaced",
        payload: {
          projectId: command.projectId,
          skills: command.skills,
          updatedAt: command.updatedAt,
        },
      };
    }

    case "project.workflow.create": {
      const authors = planningCommandAuthors(command);
      yield* requireAttachableWorkflowThreads(
        readModel,
        command,
        authors.map((author) => author.threadId),
      );
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const existing = readModel.planningWorkflows.find(
        (entry) => entry.id === command.workflowId && entry.deletedAt === null,
      );
      if (existing) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Workflow '${command.workflowId}' already exists.`,
        });
      }
      const duplicateSlug = readModel.planningWorkflows.find(
        (entry) =>
          entry.projectId === command.projectId &&
          entry.slug === command.slug &&
          entry.deletedAt === null,
      );
      if (duplicateSlug) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Workflow slug '${command.slug}' already exists in project '${command.projectId}'.`,
        });
      }
      const templateId = command.templateId ?? "builtin.planning.dual";
      const templateVersion = command.templateVersion ?? 1;
      const unsupportedBehavior = unsupportedWorkflowBehaviorMessage({
        templateId,
        templateVersion,
      });
      if (unsupportedBehavior) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: unsupportedBehavior,
        });
      }
      const documentRun = isDocumentWorkflow(command);
      const authorCountMessage = workflowActorCountMessage(
        documentRun ? "document" : "planning",
        authors.length,
      );
      if (authorCountMessage)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: authorCountMessage,
        });
      if (documentRun && workflowModelSlotsHaveDuplicate(authors.map((author) => author.slot)))
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            authors.length === 2
              ? "Document workflows need two different author models."
              : "Document workflows need a different model for every author.",
        });
      const planningProviderMessage = readOnlyWorkflowSlotMessage({
        runKind: "planning",
        templateId,
        templateVersion,
        document: documentRun,
        slots: [
          ...authors.map((author) => ({ slot: author.slot, stage: "author" as const })),
          { slot: command.merge, stage: "merge" },
          { slot: command.readerSlot, stage: "plan-review" },
        ],
        providerInstances,
      });
      if (planningProviderMessage)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: planningProviderMessage,
        });
      const documentInvariant = documentWorkflowCreateInvariant(command);
      if (documentInvariant)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: documentInvariant,
        });
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "project.workflow-created",
        payload: {
          projectId: command.projectId,
          workflow: buildPlanningWorkflowRecord({
            workflowId: command.workflowId,
            projectId: command.projectId,
            title: command.title,
            slug: command.slug,
            templateId,
            templateVersion,
            requirementPrompt: command.requirementPrompt,
            plansDirectory: command.plansDirectory,
            selfReviewEnabled: command.selfReviewEnabled,
            documentType: command.documentType,
            readerReviewEnabled: command.readerReviewEnabled,
            readerPersona: command.readerPersona,
            readerSlot: command.readerReviewEnabled
              ? (command.readerSlot ??
                defaultDocumentReaderSlot(
                  authors.map((author) => author.slot),
                  command.merge,
                ))
              : command.readerSlot,
            authors,
            merge: command.merge,
            maxCostUsd: command.maxCostUsd ?? undefined,
            createdAt: command.createdAt,
          }),
        },
      };
    }

    case "project.workflow.delete": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const workflow = readModel.planningWorkflows.find(
        (entry) => entry.id === command.workflowId && entry.projectId === command.projectId,
      );
      if (!workflow || workflow.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Workflow '${command.workflowId}' does not exist.`,
        });
      }
      return yield* decideWorkflowDelete({
        entry: { kind: "planning", workflow },
        readModel,
        command,
        deleteThreads: command.deleteThreads,
        event: {
          ...withEventBase({
            aggregateKind: "project",
            aggregateId: command.projectId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "project.workflow-deleted",
          payload: {
            projectId: command.projectId,
            workflowId: command.workflowId,
            deletedAt: command.createdAt,
          },
        },
      });
    }

    case "project.code-review-workflow.create": {
      const reviewers = codeReviewCommandReviewers(command);
      yield* requireAttachableWorkflowThreads(
        readModel,
        command,
        reviewers.map((reviewer) => reviewer.threadId),
      );
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const existing = readModel.codeReviewWorkflows.find(
        (entry) => entry.id === command.workflowId && entry.deletedAt === null,
      );
      if (existing) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Code review workflow '${command.workflowId}' already exists.`,
        });
      }
      const duplicateSlug = readModel.codeReviewWorkflows.find(
        (entry) =>
          entry.projectId === command.projectId &&
          entry.slug === command.slug &&
          entry.deletedAt === null,
      );
      if (duplicateSlug) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Code review workflow slug '${command.slug}' already exists in project '${command.projectId}'.`,
        });
      }
      const codeReviewTemplateId = command.templateId ?? "builtin.code-review.dual";
      const codeReviewTemplateVersion = command.templateVersion ?? 1;
      const codeReviewInvariant =
        workflowActorCountMessage("codeReview", reviewers.length) ??
        readOnlyWorkflowSlotMessage({
          runKind: "codeReview",
          templateId: codeReviewTemplateId,
          templateVersion: codeReviewTemplateVersion,
          document: false,
          slots: [
            ...reviewers.map((reviewer) => ({
              slot: reviewer.slot,
              stage: "standalone-review" as const,
            })),
            { slot: command.consolidation, stage: "consolidation" },
          ],
          providerInstances,
        });
      if (codeReviewInvariant)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: codeReviewInvariant,
        });
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "project.code-review-workflow-created",
        payload: {
          projectId: command.projectId,
          workflow: buildCodeReviewWorkflowRecord({
            workflowId: command.workflowId,
            projectId: command.projectId,
            title: command.title,
            slug: command.slug,
            templateId: codeReviewTemplateId,
            templateVersion: codeReviewTemplateVersion,
            reviewPrompt: command.reviewPrompt,
            branch: command.branch,
            reviewers,
            consolidation: command.consolidation,
            maxCostUsd: command.maxCostUsd ?? undefined,
            pullRequest: command.pullRequest ?? null,
            autoPost: command.autoPost ?? false,
            createdAt: command.createdAt,
          }),
        },
      };
    }

    case "project.investigation-workflow.create":
    case "project.debug-workflow.create": {
      const investigators = investigationCommandInvestigators(command);
      yield* requireAttachableWorkflowThreads(
        readModel,
        command,
        investigators.map((investigator) => investigator.threadId),
      );
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const investigatorCountMessage = workflowActorCountMessage(
        "investigation",
        investigators.length,
      );
      if (investigatorCountMessage)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: investigatorCountMessage,
        });
      if (workflowModelSlotsHaveDuplicate(investigators.map((investigator) => investigator.slot))) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            investigators.length === 2
              ? "Investigation investigator models must be different."
              : "Investigation workflows need a different model for every investigator.",
        });
      }
      const investigationTemplateId = command.templateId ?? "builtin.investigation.dual";
      const investigationTemplateVersion = command.templateVersion ?? 1;
      const investigationProviderMessage = readOnlyWorkflowSlotMessage({
        runKind: "investigation",
        templateId: investigationTemplateId,
        templateVersion: investigationTemplateVersion,
        document: false,
        slots: [
          ...investigators.map((investigator) => ({
            slot: investigator.slot,
            stage: "investigation" as const,
          })),
          { slot: command.synthesis, stage: "synthesis" },
        ],
        providerInstances,
      });
      if (investigationProviderMessage)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: investigationProviderMessage,
        });
      const existing = readModel.investigationWorkflows.find(
        (entry) => entry.id === command.workflowId && entry.deletedAt === null,
      );
      if (existing) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Investigation workflow '${command.workflowId}' already exists.`,
        });
      }
      const duplicateSlug = readModel.investigationWorkflows.find(
        (entry) =>
          entry.projectId === command.projectId &&
          entry.slug === command.slug &&
          entry.deletedAt === null,
      );
      if (duplicateSlug) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Investigation workflow slug '${command.slug}' already exists in project '${command.projectId}'.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "project.investigation-workflow-created",
        payload: {
          projectId: command.projectId,
          workflow: buildInvestigationWorkflowRecord({
            workflowId: command.workflowId,
            projectId: command.projectId,
            title: command.title,
            slug: command.slug,
            templateId: investigationTemplateId,
            templateVersion: investigationTemplateVersion,
            problemPrompt: command.problemPrompt,
            branch: command.branch,
            selfReviewEnabled: command.selfReviewEnabled,
            investigators,
            synthesis: command.synthesis,
            maxCostUsd: command.maxCostUsd ?? undefined,
            createdAt: command.createdAt,
          }),
        },
      };
    }

    case "thread.create": {
      if (
        workflowEntries(readModel).some(
          (entry) =>
            entry.workflow.deletedAt === null &&
            entry.workflow.archivedAt !== null &&
            entry.threadIds.includes(command.threadId),
        )
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Restore the owning workflow before creating its thread.",
        });
      }
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      yield* requireThreadAbsent({
        readModel,
        command,
        threadId: command.threadId,
      });
      const scratchPath = command.scratchPath ?? null;
      if (command.sideChatOf) {
        const parent = readModel.threads.find(
          (thread) => thread.id === command.sideChatOf && thread.deletedAt === null,
        );
        if (
          !parent ||
          parent.projectId !== project.id ||
          parent.sideChatOf ||
          parent.worktreePath !== command.worktreePath ||
          parent.branch !== command.branch ||
          (parent.scratchPath ?? null) !== scratchPath
        )
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "A side chat needs a main thread in the same project.",
          });
      }
      if (isScratchProject(project)) {
        // The engine allocates the folder before dispatch; without one a scratch thread
        // would have no workspace of its own, so creation fails closed.
        if (
          scratchPath === null ||
          !isScratchThreadFolder(project.workspaceRoot, scratchPath) ||
          command.worktreePath !== null ||
          command.branch !== null
        )
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "A thread without a project needs its own folder and no branch or worktree.",
          });
      } else if (scratchPath !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Only threads without a project have a scratch folder.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.created",
        payload: {
          threadId: command.threadId,
          projectId: command.projectId,
          title: command.title,
          titleSource: "default",
          titleRevision: 0,
          titleUpdatedAt: command.createdAt,
          model: command.model,
          ...(command.sideChatOf && command.modelSelection
            ? { modelSelection: command.modelSelection }
            : {}),
          runtimeMode: command.runtimeMode,
          interactionMode: command.interactionMode,
          branch: command.branch,
          worktreePath: command.worktreePath,
          scratchPath,
          threadReferences: command.threadReferences ?? [],
          ...(command.sideChatOf ? { sideChatOf: command.sideChatOf } : {}),
          ...(command.scheduledOrigin ? { scheduledOrigin: command.scheduledOrigin } : {}),
          ...(command.pullRequest ? { pullRequest: command.pullRequest } : {}),
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.delete": {
      if (
        command.expectedArchivedAt !== undefined &&
        retainedWorkflowThreadIds(readModel).has(command.threadId)
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Delete the owning workflow before permanently purging its threads.",
        });
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.expectedArchivedAt !== undefined &&
        thread.archivedAt !== command.expectedArchivedAt
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' archive state changed before deletion.`,
        });
      }
      if (
        command.expectedWorktreePath !== undefined &&
        thread.worktreePath !== command.expectedWorktreePath
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' worktree path changed before deletion.`,
        });
      }
      const occurredAt = nowIso();
      const pinRevision = thread.pinnedAt != null ? (readModel.pinRevision ?? 0) + 1 : undefined;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.deleted",
        payload: {
          threadId: command.threadId,
          deletedAt: occurredAt,
          ...(pinRevision !== undefined ? { pinRevision } : {}),
        },
      };
    }

    case "thread.settle": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // The reason is shown to the user, so it names what to clear first.
      const blocker = thread.deletedAt
        ? "This thread was deleted."
        : (thread.pendingUserInputs?.length ?? 0) > 0
          ? "This thread is waiting on a question. Answer it before settling."
          : thread.session?.activeTurnId ||
              thread.latestTurn?.state === "running" ||
              (thread.latestTurn?.completedAt && thread.latestTurn.processingQuiescedAt === null) ||
              ["running", "starting"].includes(thread.session?.status ?? "")
            ? "This thread is still running. Stop it before settling."
            : thread.pinnedAt
              ? "This thread is pinned. Unpin it before settling."
              : thread.snoozedUntil &&
                  Date.parse(thread.snoozedUntil) > Date.parse(command.createdAt)
                ? "This thread is snoozed. Wake it before settling."
                : null;
      if (blocker !== null)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: blocker,
        });
      if (command.expectedUpdatedAt !== undefined && command.expectedUpdatedAt !== thread.updatedAt)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The thread changed before settlement. Retry with the current thread.",
        });
      if (command.settledBy === "auto" && thread.autoSettleDisabled)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Automatic settlement is disabled for this thread.",
        });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.settled",
        payload: {
          threadId: command.threadId,
          settledAt: command.settledAt ?? command.createdAt,
          settledBy: command.settledBy ?? "user",
        },
      };
    }
    case "thread.unsettle": {
      yield* requireThread({ readModel, command, threadId: command.threadId });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.unsettled",
        payload: { threadId: command.threadId, reason: command.reason ?? "user" },
      };
    }
    case "thread.auto-settle.set": {
      yield* requireThread({ readModel, command, threadId: command.threadId });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.auto-settle-changed",
        payload: { threadId: command.threadId, enabled: command.enabled },
      };
    }

    case "thread.archive": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (command.cleanupExpectation) {
        const expected = command.cleanupExpectation;
        if (
          thread.worktreePath !== expected.worktreePath ||
          thread.lastInteractionAt !== expected.lastInteractionAt ||
          (thread.session?.updatedAt ?? null) !== expected.sessionUpdatedAt ||
          (thread.session?.activeTurnId !== null && thread.session?.activeTurnId !== undefined) ||
          thread.session?.status === "starting" ||
          thread.session?.status === "running"
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail:
              "Conversation changed or started work before storage cleanup. Rescan before archiving.",
          });
        }
      }
      const pinRevision = thread.pinnedAt != null ? (readModel.pinRevision ?? 0) + 1 : undefined;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.archived",
        payload: {
          threadId: command.threadId,
          archivedAt: command.createdAt,
          ...(pinRevision !== undefined ? { pinRevision } : {}),
        },
      };
    }

    case "thread.unarchive": {
      if (
        workflowEntries(readModel).some(
          (entry) =>
            entry.workflow.deletedAt === null &&
            entry.workflow.archivedAt !== null &&
            entry.threadIds.includes(command.threadId),
        )
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Restore the owning workflow before unarchiving this thread.",
        });
      }
      yield* requireThreadArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.unarchived",
        payload: {
          threadId: command.threadId,
          unarchivedAt: command.createdAt,
        },
      };
    }

    case "thread.pins.replace": {
      const anchorThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (anchorThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Deleted thread '${command.threadId}' cannot anchor a pin update.`,
        });
      }
      const currentRevision = readModel.pinRevision ?? 0;
      if (command.expectedRevision !== currentRevision) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Pinned thread order changed (expected revision ${command.expectedRevision}, current revision ${currentRevision}).`,
        });
      }
      const uniqueIds = new Set(command.pinnedThreadIds);
      if (uniqueIds.size !== command.pinnedThreadIds.length) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Pinned thread order contains duplicate thread IDs.",
        });
      }
      for (const threadId of command.pinnedThreadIds) {
        const thread = yield* requireThread({ readModel, command, threadId });
        if (thread.archivedAt !== null || thread.deletedAt !== null) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `Archived or deleted thread '${threadId}' cannot be pinned.`,
          });
        }
      }
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: GLOBAL_PIN_AGGREGATE_ID,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.pins-replaced",
        payload: {
          threadId: command.threadId,
          pinnedThreadIds: command.pinnedThreadIds,
          pinRevision: currentRevision + 1,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.pins.import-legacy": {
      const anchorThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (anchorThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Deleted thread '${command.threadId}' cannot anchor a legacy pin import.`,
        });
      }
      const currentRevision = readModel.pinRevision ?? 0;
      if (command.expectedRevision !== currentRevision) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Pinned thread order changed (expected revision ${command.expectedRevision}, current revision ${currentRevision}).`,
        });
      }

      const currentPinnedThreadIds = readModel.threads
        .filter(
          (thread) =>
            thread.pinnedAt != null &&
            thread.pinOrderKey != null &&
            thread.archivedAt === null &&
            thread.deletedAt === null,
        )
        .toSorted(
          (left, right) =>
            (left.pinOrderKey ?? Number.MAX_SAFE_INTEGER) -
              (right.pinOrderKey ?? Number.MAX_SAFE_INTEGER) || left.id.localeCompare(right.id),
        )
        .slice(0, MAX_PINNED_THREADS)
        .map((thread) => thread.id);
      const nextPinnedThreadIds = [...currentPinnedThreadIds];
      const acceptedThreadIds: ThreadId[] = [];
      const overflowedThreadIds: ThreadId[] = [];
      const unknownThreadIds: ThreadId[] = [];
      const seenLegacyIds = new Set<ThreadId>();

      for (const threadId of command.legacyThreadIds) {
        if (seenLegacyIds.has(threadId)) continue;
        seenLegacyIds.add(threadId);
        const thread = readModel.threads.find((entry) => entry.id === threadId);
        if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) {
          unknownThreadIds.push(threadId);
          continue;
        }
        if (nextPinnedThreadIds.includes(threadId)) {
          acceptedThreadIds.push(threadId);
          continue;
        }
        if (nextPinnedThreadIds.length >= MAX_PINNED_THREADS) {
          overflowedThreadIds.push(threadId);
          continue;
        }
        nextPinnedThreadIds.push(threadId);
        acceptedThreadIds.push(threadId);
      }

      const changed =
        nextPinnedThreadIds.length !== currentPinnedThreadIds.length ||
        nextPinnedThreadIds.some((threadId, index) => threadId !== currentPinnedThreadIds[index]);
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: GLOBAL_PIN_AGGREGATE_ID,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.legacy-pins-imported",
        payload: {
          threadId: command.threadId,
          pinnedThreadIds: nextPinnedThreadIds,
          pinRevision: changed ? currentRevision + 1 : currentRevision,
          acceptedThreadIds,
          overflowedThreadIds,
          unknownThreadIds,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.snooze": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (thread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Deleted thread '${command.threadId}' cannot be snoozed.`,
        });
      }
      const snoozedUntilMs = Date.parse(command.until);
      const snoozedAtMs = Date.parse(command.createdAt);
      const maxSnoozedUntilMs = snoozedAtMs + 365 * 24 * 60 * 60 * 1_000;
      if (
        !Number.isFinite(snoozedUntilMs) ||
        !Number.isFinite(snoozedAtMs) ||
        snoozedUntilMs <= snoozedAtMs ||
        snoozedUntilMs > maxSnoozedUntilMs
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A snooze must end after it starts and no more than one year later.",
        });
      }
      const pinRevision = thread.pinnedAt != null ? (readModel.pinRevision ?? 0) + 1 : undefined;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.snoozed",
        payload: {
          threadId: command.threadId,
          snoozedUntil: command.until,
          snoozedAt: command.createdAt,
          ...(pinRevision !== undefined ? { pinRevision } : {}),
        },
      };
    }

    case "thread.unsnooze": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      if (thread.snoozedUntil === null) return [];
      if (
        command.expectedSnoozedUntil !== undefined &&
        thread.snoozedUntil !== command.expectedSnoozedUntil
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' snooze changed before wake-up.`,
        });
      }
      return makeThreadUnsnoozedEvent({
        commandId: command.commandId,
        threadId: command.threadId,
        occurredAt: command.createdAt,
      });
    }

    case "thread.meta.update": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        isScratchProject(readModel.projects.find((project) => project.id === thread.projectId)) &&
        (command.branch != null || command.worktreePath != null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Threads without a project cannot have a branch or worktree.",
        });
      }
      if (command.pullRequest !== undefined && command.pullRequestUnlink !== undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A metadata update cannot link and unlink a pull request at once.",
        });
      }
      if (
        command.expectedArchivedAt !== undefined &&
        thread.archivedAt !== command.expectedArchivedAt
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' archive state changed before metadata update.`,
        });
      }
      if (command.expectedBranch !== undefined && thread.branch !== command.expectedBranch) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' branch changed before metadata update.`,
        });
      }
      if (
        command.expectedWorktreePath !== undefined &&
        thread.worktreePath !== command.expectedWorktreePath
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' worktree path changed before metadata update.`,
        });
      }
      const occurredAt = nowIso();
      if (command.regenerateTitle === true) {
        if (thread.archivedAt !== null) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `Archived thread '${command.threadId}' cannot regenerate its title.`,
          });
        }
        return {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          }),
          type: "thread.title-regeneration-started",
          payload: {
            threadId: command.threadId,
            titleRegeneration: {
              requestId: command.commandId,
              startedAt: occurredAt,
            },
            expectedTitleRevision: thread.titleRevision ?? 0,
            origin: "explicit",
          },
        };
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(command.pullRequest ? { pullRequest: command.pullRequest } : {}),
          ...(command.pullRequestUnlink ? { pullRequestUnlinked: command.pullRequestUnlink } : {}),
          ...(command.title !== undefined
            ? {
                title: command.title,
                titleOrigin: command.titleOrigin ?? "host",
                titleSource: "manual" as const,
                titleState: null,
                titleRevision: (thread.titleRevision ?? 0) + 1,
                titleUpdatedAt: occurredAt,
                titleRegeneration: null,
              }
            : {}),
          ...(command.model !== undefined ? { model: command.model } : {}),
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(command.deferModelSwitch ? { deferModelSwitch: true as const } : {}),
          ...(command.branch !== undefined ? { branch: command.branch } : {}),
          ...(command.worktreePath !== undefined ? { worktreePath: command.worktreePath } : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.title.generation.start": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        thread.archivedAt !== null ||
        (command.trigger === "auto-refine"
          ? thread.titleSource !== "generated" ||
            !thread.titleState?.needsRefinement ||
            thread.titleState.refinementCount >= 2 ||
            ![1, 3].includes(command.refinementTurn ?? 0) ||
            thread.titleState.lastRefinedTurn >= (command.refinementTurn ?? 0) ||
            thread.titleRegeneration != null
          : thread.titleSource !== "default") ||
        (thread.titleRevision ?? 0) !== command.expectedTitleRevision
      ) {
        return {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.title-regeneration-discarded",
          payload: {
            threadId: command.threadId,
            requestId: command.commandId,
            reason: "The automatic title request was superseded before it started.",
            discardedAt: command.createdAt,
          },
        };
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.title-regeneration-started",
        payload: {
          threadId: command.threadId,
          titleRegeneration: {
            requestId: command.commandId,
            startedAt: command.createdAt,
          },
          expectedTitleRevision: command.expectedTitleRevision,
          origin: command.trigger ?? "first-turn",
          ...(command.trigger === "auto-refine"
            ? {
                refinementTurn: command.refinementTurn,
                titleState: {
                  needsRefinement: true,
                  refinementCount: (thread.titleState?.refinementCount ?? 0) + 1,
                  lastRefinedTurn: command.refinementTurn ?? 0,
                },
              }
            : {}),
          ...(command.titleSourceText !== undefined
            ? { titleSourceText: command.titleSourceText }
            : {}),
          ...(command.titleGenerationModel !== undefined
            ? { titleGenerationModel: command.titleGenerationModel }
            : {}),
          ...(command.titleGenerationModelSelection !== undefined
            ? { titleGenerationModelSelection: command.titleGenerationModelSelection }
            : {}),
        },
      };
    }

    case "thread.title.regeneration.complete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const isCurrent =
        thread.archivedAt === null &&
        thread.titleRegeneration?.requestId === command.requestId &&
        (thread.titleRevision ?? 0) === command.expectedTitleRevision;
      if (!isCurrent) {
        return {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.title-regeneration-discarded",
          payload: {
            threadId: command.threadId,
            requestId: command.requestId,
            reason: "A newer title change superseded this generated result.",
            discardedAt: command.createdAt,
          },
        };
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.title-regenerated",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          title: command.title,
          titleSource: "generated",
          titleState: {
            needsRefinement: command.needsRefinement ?? false,
            refinementCount: thread.titleState?.refinementCount ?? 0,
            lastRefinedTurn: command.refinementTurn ?? thread.titleState?.lastRefinedTurn ?? 0,
          },
          titleRevision: (thread.titleRevision ?? 0) + 1,
          titleUpdatedAt: command.createdAt,
        },
      };
    }

    case "thread.title.regeneration.fail": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const isCurrent =
        thread.titleRegeneration?.requestId === command.requestId &&
        (thread.titleRevision ?? 0) === command.expectedTitleRevision;
      if (!isCurrent) {
        return {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.title-regeneration-discarded",
          payload: {
            threadId: command.threadId,
            requestId: command.requestId,
            reason: "A newer title change superseded this failed request.",
            discardedAt: command.createdAt,
          },
        };
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.title-regeneration-failed",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          reason: command.reason,
          failedAt: command.createdAt,
        },
      };
    }

    case "thread.runtime-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = nowIso();
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.runtime-mode-set",
        payload: {
          threadId: command.threadId,
          runtimeMode: command.runtimeMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.interaction-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = nowIso();
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.interaction-mode-set",
        payload: {
          threadId: command.threadId,
          interactionMode: command.interactionMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.turn.steer":
    case "thread.turn.start": {
      const changed = () => new ThreadSettingsChangedError({ threadId: command.threadId });
      if (
        workflowEntries(readModel).some(
          (entry) =>
            entry.workflow.deletedAt === null &&
            entry.workflow.archivedAt !== null &&
            entry.threadIds.includes(command.threadId),
        )
      ) {
        if (command.requireCurrentSettings === true) return yield* changed();
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Restore the owning workflow before starting a turn.",
        });
      }
      if (
        command.requireCurrentSettings === true &&
        readModel.threads.some(
          (thread) => thread.id === command.threadId && thread.archivedAt !== null,
        )
      )
        return yield* changed();
      const targetThread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const steering = command.type === "thread.turn.steer";
      const plan = command.implementationRevision ? mobilePlanAction(targetThread) : null;
      if (
        command.implementationRevision &&
        (steering ||
          command.interactionMode !== "default" ||
          plan?.revision !== command.implementationRevision ||
          command.sourceProposedPlan?.planId !== plan.plan.id ||
          command.sourceProposedPlan.threadId !== targetThread.id ||
          workflowEntries(readModel).some(
            ({ workflow, threadIds }) =>
              workflow.deletedAt === null && threadIds.includes(targetThread.id),
          ))
      )
        return yield* changed();
      if (steering && command.freshContext)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A fresh session cannot steer an active turn.",
        });
      if (
        steering &&
        (targetThread.session?.activeTurnId !== command.expectedTurnId ||
          (command.requireCurrentSettings === true &&
            activeSteerTurnId(targetThread) !== command.expectedTurnId) ||
          targetThread.interactionMode !== command.interactionMode ||
          targetThread.runtimeMode !== command.runtimeMode ||
          (command.model !== undefined && targetThread.model !== command.model) ||
          (command.modelSelection !== undefined &&
            JSON.stringify(targetThread.modelSelection) !== JSON.stringify(command.modelSelection)))
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The active turn, model, or mode changed before steering.",
        });
      }
      // Checked with acceptance so a later model or access change cannot be reverted.
      if (
        command.requireCurrentSettings === true &&
        (targetThread.runtimeMode !== command.runtimeMode ||
          (!plan && targetThread.interactionMode !== command.interactionMode) ||
          (command.model !== undefined && targetThread.model !== command.model) ||
          ((command.model !== undefined || command.modelSelection !== undefined) &&
            canonicalJson(targetThread.modelSelection) !== canonicalJson(command.modelSelection)))
      ) {
        return yield* changed();
      }
      const threadIsBusy =
        targetThread.latestTurn?.state === "running" ||
        targetThread.session?.status === "starting" ||
        targetThread.session?.status === "running" ||
        targetThread.session?.activeTurnId != null;
      if (threadIsBusy && !steering && command.dispatchSource === "next-turn-queue") {
        return yield* new ThreadTurnAlreadyActiveError({
          threadId: command.threadId,
          activeTurnId: targetThread.session?.activeTurnId ?? null,
          sessionStatus: targetThread.session?.status ?? null,
        });
      }
      if (threadIsBusy) {
        yield* Effect.logWarning("turn start on a busy thread", {
          threadId: command.threadId,
          commandId: command.commandId,
          activeTurnId: targetThread.session?.activeTurnId ?? null,
          sessionStatus: targetThread.session?.status ?? null,
        });
      }
      const queueSourced = command.dispatchSource === "next-turn-queue";
      const continuation = command.presentation === "continuation";
      const restoreQueuedSettings = queueSourced && !continuation;
      const effectiveModel = continuation ? targetThread.model : command.model;
      const effectiveModelSelection = continuation
        ? targetThread.modelSelection
        : command.modelSelection;
      const effectiveWorkflowExecutionProfile = continuation
        ? (targetThread.latestTurn?.workflowExecutionProfile ??
          targetThread.session?.workflowExecutionProfile)
        : command.workflowExecutionProfile;
      const effectiveRuntimeMode = restoreQueuedSettings
        ? command.runtimeMode
        : targetThread.runtimeMode;
      const effectiveInteractionMode = restoreQueuedSettings
        ? command.interactionMode
        : targetThread.interactionMode;
      const settingEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      if (targetThread.snoozedUntil != null && !queueSourced) {
        settingEvents.push(
          makeThreadUnsnoozedEvent({
            commandId: command.commandId,
            threadId: command.threadId,
            occurredAt: command.createdAt,
          }),
        );
      }
      if (restoreQueuedSettings && effectiveRuntimeMode !== targetThread.runtimeMode) {
        settingEvents.push({
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.runtime-mode-set",
          payload: {
            threadId: command.threadId,
            runtimeMode: effectiveRuntimeMode,
            updatedAt: command.createdAt,
          },
        });
      }
      if (restoreQueuedSettings && effectiveInteractionMode !== targetThread.interactionMode) {
        settingEvents.push({
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.interaction-mode-set",
          payload: {
            threadId: command.threadId,
            interactionMode: effectiveInteractionMode,
            updatedAt: command.createdAt,
          },
        });
      }
      const modelSelectionChanged =
        command.modelSelection !== undefined &&
        JSON.stringify(command.modelSelection) !== JSON.stringify(targetThread.modelSelection);
      if (
        restoreQueuedSettings &&
        ((command.model !== undefined && command.model !== targetThread.model) ||
          modelSelectionChanged)
      ) {
        settingEvents.push({
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.meta-updated",
          payload: {
            threadId: command.threadId,
            ...(command.model !== undefined ? { model: command.model } : {}),
            ...(command.modelSelection !== undefined
              ? { modelSelection: command.modelSelection }
              : {}),
            updatedAt: command.createdAt,
          },
        });
      }
      const sourceProposedPlan = command.sourceProposedPlan;
      const sourceThread = sourceProposedPlan
        ? yield* requireThread({
            readModel,
            command,
            threadId: sourceProposedPlan.threadId,
          })
        : null;
      const sourcePlan =
        sourceProposedPlan && sourceThread
          ? sourceThread.proposedPlans.find((entry) => entry.id === sourceProposedPlan.planId)
          : null;
      if (sourceProposedPlan && !sourcePlan) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan.planId}' does not exist on thread '${sourceProposedPlan.threadId}'.`,
        });
      }
      if (sourceThread && sourceThread.projectId !== targetThread.projectId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan?.planId}' belongs to thread '${sourceThread.id}' in a different project.`,
        });
      }
      const documentWorkflow = documentWorkflowForThread(
        readModel.planningWorkflows,
        command.threadId,
      );
      const selectedInstanceId =
        effectiveModelSelection?.instanceId ?? targetThread.modelSelection?.instanceId;
      const selectedDriver = providerInstances.find(
        (instance) => instance.instanceId === selectedInstanceId,
      )?.driver;
      const documentTurnProviders = (
        [
          command.provider,
          selectedDriver,
          !selectedInstanceId && !command.provider ? targetThread.session?.providerName : undefined,
        ] as ReadonlyArray<string | null | undefined>
      ).filter((provider): provider is ProviderKind => provider != null);
      const selectedInstance = providerInstances.find(
        (instance) => instance.instanceId === selectedInstanceId,
      );
      const unsupportedDocumentProvider = documentWorkflow
        ? documentTurnProviders.find((provider) =>
            // A selected Antigravity instance answers for itself, not the default instance.
            provider === "antigravity" && selectedInstance
              ? selectedInstance.runtimeCapabilities?.readOnlyWorkflowTurns !== true
              : !providerSupportsReadOnlyWorkflow(provider, providerInstances),
          )
        : undefined;
      if (unsupportedDocumentProvider)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `${PROVIDER_DISPLAY_NAMES[unsupportedDocumentProvider]} cannot enforce read-only document turns.`,
        });
      const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          ...(command.message.skillCall !== undefined
            ? { skillCall: command.message.skillCall }
            : {}),
          attachments: command.message.attachments,
          turnId: steering ? command.expectedTurnId! : null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const turnStartRequestedEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: userMessageEvent.eventId,
        type: steering ? "thread.turn-steer-requested" : "thread.turn-start-requested",
        payload: {
          ...(steering ? { expectedTurnId: command.expectedTurnId! } : {}),
          ...(steering && command.expectedSessionGeneration !== undefined
            ? { expectedSessionGeneration: command.expectedSessionGeneration }
            : {}),
          ...(command.presentation ? { presentation: command.presentation } : {}),
          ...(command.freshContext ? { freshContext: true } : {}),
          ...(command.continuationRequestId
            ? { continuationRequestId: command.continuationRequestId }
            : {}),
          threadId: command.threadId,
          messageId: command.message.messageId,
          ...(command.provider !== undefined ? { provider: command.provider } : {}),
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(effectiveModelSelection !== undefined
            ? { modelSelection: effectiveModelSelection }
            : {}),
          ...(command.titleGenerationModel !== undefined
            ? { titleGenerationModel: command.titleGenerationModel }
            : {}),
          ...(command.titleGenerationModelSelection !== undefined
            ? { titleGenerationModelSelection: command.titleGenerationModelSelection }
            : {}),
          ...(command.titleSourceText !== undefined
            ? { titleSourceText: command.titleSourceText }
            : {}),
          ...(command.modelOptions !== undefined ? { modelOptions: command.modelOptions } : {}),
          ...(command.providerOptions !== undefined
            ? { providerOptions: command.providerOptions }
            : {}),
          assistantDeliveryMode: command.assistantDeliveryMode ?? DEFAULT_ASSISTANT_DELIVERY_MODE,
          runtimeMode: effectiveRuntimeMode,
          interactionMode: effectiveInteractionMode,
          ...(command.expectedLocalCheckout !== undefined
            ? { expectedLocalCheckout: command.expectedLocalCheckout }
            : {}),
          ...(effectiveWorkflowExecutionProfile !== undefined
            ? { workflowExecutionProfile: effectiveWorkflowExecutionProfile }
            : documentWorkflow
              ? { workflowExecutionProfile: "attended-readonly" as const }
              : {}),
          ...(sourceProposedPlan !== undefined ? { sourceProposedPlan } : {}),
          createdAt: command.createdAt,
        },
      };
      return [
        ...settingEvents,
        userMessageEvent,
        turnStartRequestedEvent as Omit<OrchestrationEvent, "sequence">,
      ];
    }

    case "thread.turn.interrupt": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.turn-interrupt-requested",
        payload: {
          threadId: command.threadId,
          ...(command.turnId !== undefined ? { turnId: command.turnId } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.approval.respond": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const requested: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        }),
        type: "thread.approval-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          decision: command.decision,
          createdAt: command.createdAt,
        },
      };
      // The database resolves an approval when the answer is accepted. Persist
      // the same closing fact for live models, history and reconnect replay.
      return [
        requested,
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
            metadata: { requestId: command.requestId },
          }),
          type: "thread.activity-appended",
          payload: {
            threadId: command.threadId,
            activity: {
              id: EventId.makeUnsafe("approval-answer:" + command.commandId),
              turnId: null,
              tone: "info",
              kind: "approval.response-submitted",
              summary: "Approval answer submitted",
              payload: { requestId: command.requestId, decision: command.decision },
              createdAt: command.createdAt,
            },
          },
        },
      ];
    }

    case "thread.user-input.dismiss":
    case "thread.user-input.respond": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const pending = thread.pendingUserInputs?.find(
        (input) => input.requestId === command.requestId,
      );
      if (thread.pendingUserInputs !== undefined && !pending)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This question was already answered or dismissed.",
        });
      // Form/URL answers must never become event rows; they use the private RPC.
      if (pending?.elicitation)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Answer this request from its form; its values are delivered privately.",
        });
      const dismissed = command.type === "thread.user-input.dismiss";
      const answers = dismissed ? {} : command.answers;
      const attachments = dismissed ? [] : (command.attachments ?? []);
      const base = withEventBase({
        aggregateKind: "thread",
        aggregateId: thread.id,
        commandId: command.commandId,
        occurredAt: command.createdAt,
      });
      const queueCommand =
        pending?.responseMode === "message" && !dismissed
          ? {
              type: "thread.turn.start" as const,
              commandId: CommandId.makeUnsafe(`answer-delivery:${command.commandId}`),
              threadId: thread.id,
              message: {
                messageId: MessageId.makeUnsafe(answerMessageIdFor(command.commandId)),
                role: "user" as const,
                text: JSON.stringify(answers),
                attachments,
              },
              model: thread.model,
              ...(thread.modelSelection ? { modelSelection: thread.modelSelection } : {}),
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              ...(thread.session?.activeTurnId
                ? { expectedTurnId: thread.session.activeTurnId }
                : {}),
              createdAt: command.createdAt,
            }
          : undefined;
      const resolved: Omit<OrchestrationEvent, "sequence"> = {
        ...base,
        type: "thread.user-input-resolved",
        payload: {
          threadId: thread.id,
          requestId: command.requestId,
          resolution: dismissed ? "dismissed" : "answered",
          answers,
          attachments,
          ...(queueCommand
            ? { command: queueCommand, deliveryQueueItemId: queueCommand.commandId }
            : {}),
          createdAt: command.createdAt,
        },
      };
      if (pending?.responseMode === "message") {
        // No provider resolution follows a message-mode answer, so record the
        // timeline's Q&A row here. Attachments stay on the delivered message.
        const answerMessageId = queueCommand?.message.messageId;
        const resolvedActivity: Omit<OrchestrationEvent, "sequence"> = {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: thread.id,
            commandId: command.commandId,
            occurredAt: command.createdAt,
            metadata: { requestId: command.requestId },
          }),
          type: "thread.activity-appended",
          payload: {
            threadId: thread.id,
            activity: {
              id: EventId.makeUnsafe(`user-input-resolved:${command.commandId}`),
              tone: "info",
              kind: "user-input.resolved",
              summary: dismissed ? "User input dismissed" : "User input submitted",
              payload: {
                requestId: command.requestId,
                resolution: dismissed ? "dismissed" : "answered",
                answers,
                ...(answerMessageId ? { answerMessageId } : {}),
              },
              turnId: pending.turnId,
              createdAt: command.createdAt,
            },
          },
        };
        return [resolved, resolvedActivity];
      }
      return [
        resolved,
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: thread.id,
            commandId: command.commandId,
            occurredAt: command.createdAt,
          }),
          type: "thread.user-input-response-requested" as const,
          payload: {
            attachments,
            threadId: thread.id,
            requestId: command.requestId,
            answers,
            createdAt: command.createdAt,
          },
        },
      ];
    }

    case "thread.rewind-draft.resolve":
      yield* requireThread({ readModel, command, threadId: command.threadId });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          commandId: command.commandId,
          occurredAt: command.createdAt,
        }),
        type: "thread.rewind-draft-resolved",
        payload: {
          operationId: command.operationId,
          threadId: command.threadId,
          ...(command.intent !== undefined ? { intent: command.intent } : {}),
        },
      };
    case "thread.conversation.revert": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      if (thread.session?.activeTurnId || thread.latestTurn?.state === "running")
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Interrupt the current turn before rewinding.",
        });
      if (
        command.expectedRevision !== undefined &&
        command.expectedRevision !== readModel.snapshotSequence
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The conversation changed before rewinding.",
        });
      if (
        command.expectedLatestMessageId !== undefined &&
        thread.messages.at(-1)?.id !== command.expectedLatestMessageId
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "New messages arrived after you chose to revert. Review them and try again.",
        });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: thread.id,
          commandId: command.commandId,
          occurredAt: command.createdAt,
        }),
        type: "thread.conversation-revert-requested",
        payload: command,
      };
    }
    case "thread.checkpoint.revert": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.checkpoint-revert-requested",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.stop": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.session-stop-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.set": {
      const previous = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const session = command.rebindLiveSession
        ? resolveRebindSessionTurn(previous, command.session)
        : command.session;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        }),
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          session: {
            ...session,
            usageLimit:
              session.usageLimit !== undefined
                ? session.usageLimit
                : previous.session?.lastErrorId === session.lastErrorId &&
                    (!session.activeTurnId ||
                      session.activeTurnId === previous.session?.usageLimit?.turnId)
                  ? (previous.session?.usageLimit ?? null)
                  : null,
            authFailure: carryAuthFailure(session, previous.session),
          },
          ...(command.settledTurnId !== undefined ? { settledTurnId: command.settledTurnId } : {}),
          ...(command.usageFact !== undefined ? { usageFact: command.usageFact } : {}),
        },
      };
    }

    case "thread.usage.record": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        }),
        type: "thread.usage-recorded",
        payload: {
          threadId: command.threadId,
          usageFact: command.usageFact,
        },
      };
    }

    case "thread.message.assistant.moderate":
    case "thread.message.assistant.reconcile": {
      // The interactive send_to_user tool also uses reconcile to insert a completed
      // message only while its captured turn still matches the thread.
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const existing = thread.messages.find((message) => message.id === command.messageId);
      if (
        command.type === "thread.message.assistant.reconcile" &&
        command.requireRunningTurn &&
        (thread.archivedAt ||
          thread.latestTurn?.state !== "running" ||
          thread.latestTurn.turnId !== command.turnId)
      )
        return [];
      if (command.type === "thread.message.assistant.moderate") {
        if (
          existing &&
          (existing.role !== "assistant" ||
            (command.turnId !== undefined && existing.turnId !== command.turnId))
        )
          return [];
      } else if (
        thread.latestTurn?.turnId !== command.turnId ||
        (existing?.text ?? null) !== command.expectedText ||
        (existing?.reasoningText ?? "") !== command.expectedReasoningText ||
        (existing && (existing.role !== "assistant" || existing.turnId !== command.turnId))
      )
        return [];
      if (
        existing &&
        !existing.streaming &&
        existing.text === command.text &&
        (existing.reasoningText ?? "") ===
          (command.type === "thread.message.assistant.moderate"
            ? command.clearReasoning
              ? ""
              : (existing.reasoningText ?? "") + command.reasoningSuffix
            : command.reasoningText)
      )
        return [];
      return [
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.message-sent",
          payload: {
            threadId: command.threadId,
            messageId: command.messageId,
            role: "assistant",
            text: command.text,
            ...(command.type === "thread.message.assistant.moderate"
              ? {
                  replace: true as const,
                  reasoningText: command.clearReasoning
                    ? ""
                    : (existing?.reasoningText ?? "") + command.reasoningSuffix,
                }
              : command.reasoningText
                ? { reasoningText: command.reasoningText }
                : {}),
            turnId: command.turnId ?? existing?.turnId ?? null,
            streaming: false,
            createdAt: existing?.createdAt ?? command.createdAt,
            updatedAt: command.createdAt,
          },
        },
      ];
    }

    case "thread.message.assistant.delta": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const thread = readModel.threads.find((entry) => entry.id === command.threadId);
      const existingMessage = thread?.messages.find((entry) => entry.id === command.messageId);
      if (existingMessage?.role === "assistant" && existingMessage.streaming === false) {
        // The message has already been marked complete (usually by snapshot
        // reconciliation). Drop the delta rather than reopen the message, but
        // log it so legitimate late deltas from a reconnected stream or an
        // out-of-order event remain observable in operator logs.
        yield* Effect.logWarning("decider dropped late assistant delta on completed message", {
          threadId: command.threadId,
          messageId: command.messageId,
          deltaLength: command.delta.length,
        });
        return [];
      }
      const messageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: command.delta,
          ...(command.reasoningDelta && command.reasoningDelta.length > 0
            ? { reasoningText: command.reasoningDelta }
            : {}),
          turnId: command.turnId ?? null,
          streaming: true,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const wakesSnoozedThread = targetThread.snoozedUntil != null && existingMessage === undefined;
      return wakesSnoozedThread
        ? [
            makeThreadUnsnoozedEvent({
              commandId: command.commandId,
              threadId: command.threadId,
              occurredAt: command.createdAt,
            }),
            messageEvent,
          ]
        : messageEvent;
    }

    case "thread.message.assistant.complete": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const existingMessage = targetThread.messages.find((entry) => entry.id === command.messageId);
      const messageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: "",
          turnId: command.turnId ?? null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const wakesSnoozedThread = targetThread.snoozedUntil != null && existingMessage === undefined;
      return wakesSnoozedThread
        ? [
            makeThreadUnsnoozedEvent({
              commandId: command.commandId,
              threadId: command.threadId,
              occurredAt: command.createdAt,
            }),
            messageEvent,
          ]
        : messageEvent;
    }

    case "thread.message.reasoning-tokens.add": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const existing = thread.messages.find((message) => message.id === command.messageId);
      if (!existing || existing.role !== "assistant") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Assistant message '${command.messageId}' does not exist on thread '${command.threadId}'.`,
        });
      }
      // Counts are metadata, so they still apply after the message completes.
      if (command.tokens === 0) return [];
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-reasoning-tokens-added",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          turnId: command.turnId,
          tokens: command.tokens,
          estimated: command.estimated,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.proposed-plan.upsert": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: command.proposedPlan,
        },
      };
    }

    case "thread.turn.diff.complete": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const existing = readModel.threads
        .find((thread) => thread.id === command.threadId)
        ?.checkpoints.find((checkpoint) => checkpoint.turnId === command.turnId);
      if (command.status === "missing" && existing && existing.status !== "missing") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A placeholder cannot replace a captured checkpoint.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.turn-diff-completed",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          checkpointTurnCount: command.checkpointTurnCount,
          checkpointRef: command.checkpointRef,
          status: command.status,
          files: command.files,
          assistantMessageId: command.assistantMessageId ?? null,
          completedAt: command.completedAt,
          ...(command.checkpointOverlappedAt
            ? { checkpointOverlappedAt: command.checkpointOverlappedAt }
            : {}),
        },
      };
    }

    case "thread.turn.processing.quiesce": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.turn-processing-quiesced",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          processingQuiescedAt: command.processingQuiescedAt,
        },
      };
    }

    case "thread.native-history.reconcile": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      if (
        thread.deletedAt ||
        thread.archivedAt ||
        thread.session?.providerName !== "pi" ||
        thread.session.providerInstanceId !== command.providerInstanceId ||
        thread.session.status !== "running" ||
        thread.session.activeTurnId !== command.expectedTurnId ||
        thread.latestTurn?.turnId !== command.expectedTurnId ||
        command.removedTurnIds.includes(command.expectedTurnId)
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The native history owner changed before reconciliation.",
        });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.reverted",
        payload: {
          threadId: command.threadId,
          turnCount: Math.max(
            0,
            ...thread.checkpoints.map((checkpoint) => checkpoint.checkpointTurnCount),
          ),
          removedTurnIds: [...new Set(command.removedTurnIds)],
          removedMessageIds: [...new Set(nativeRemovedMessageIds)],
          nativeTurnId: command.expectedTurnId,
        },
      };
    }

    case "thread.revert.complete": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.reverted",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
          ...(command.operationId ? { operationId: command.operationId } : {}),
          ...(command.retainedMessageIds ? { retainedMessageIds: command.retainedMessageIds } : {}),
          ...(command.retainedTurnIds ? { retainedTurnIds: command.retainedTurnIds } : {}),
        },
      };
    }

    case "thread.activity.append": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const requestId =
        typeof command.activity.payload === "object" &&
        command.activity.payload !== null &&
        "requestId" in command.activity.payload &&
        typeof (command.activity.payload as { requestId?: unknown }).requestId === "string"
          ? ((command.activity.payload as { requestId: string })
              .requestId as OrchestrationEvent["metadata"]["requestId"])
          : undefined;
      const activityEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          ...(requestId !== undefined ? { metadata: { requestId } } : {}),
        }),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: command.activity,
        },
      };
      const wakesSnoozedThread =
        targetThread.snoozedUntil != null &&
        (command.activity.kind === "approval.requested" ||
          command.activity.kind === "user-input.requested");
      return wakesSnoozedThread
        ? [
            makeThreadUnsnoozedEvent({
              commandId: command.commandId,
              threadId: command.threadId,
              occurredAt: command.createdAt,
            }),
            activityEvent,
          ]
        : activityEvent;
    }

    case "thread.tasks.update": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });

      const taskValidationError =
        validateThreadTasks(command.tasks) ??
        (command.tracking ? validateThreadTaskTracking(command.tracking) : null);
      if (taskValidationError) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: taskValidationError,
        });
      }
      // Fence native Task tool updates computed before a revert advanced the
      // generation; the caller recomputes from the current snapshot.
      if (
        command.expectedTrackingGeneration !== undefined &&
        (thread.tasksTracking?.generation ?? 0) !== command.expectedTrackingGeneration
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Stale task tracking generation ${command.expectedTrackingGeneration}; current is ${thread.tasksTracking?.generation ?? 0}.`,
        });
      }

      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.tasks.updated",
        payload: {
          threadId: command.threadId,
          tasks: command.tasks,
          turnId: command.turnId ?? null,
          ...(command.tracking !== undefined ? { tracking: command.tracking } : {}),
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.compact.request": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });

      const hasDirection = command.direction !== undefined;
      const hasPivotMessageId = command.pivotMessageId !== undefined;
      if (hasDirection !== hasPivotMessageId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Partial compaction requires both direction and pivotMessageId.",
        });
      }

      if (command.pivotMessageId !== undefined) {
        const pivotExists = thread.messages.some(
          (message) => message.id === command.pivotMessageId,
        );
        if (!pivotExists) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `Pivot message '${command.pivotMessageId}' does not exist on thread '${command.threadId}'.`,
          });
        }
      }

      if (
        thread.session?.activeTurnId !== null &&
        thread.session?.activeTurnId !== undefined &&
        thread.session.status === "running"
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Interrupt the current turn before compacting the conversation.",
        });
      }

      if (thread.session?.status === "starting") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Wait for the provider session to finish starting before compacting.",
        });
      }

      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.compact-requested",
        payload: {
          threadId: command.threadId,
          trigger: command.trigger,
          direction: command.direction ?? null,
          pivotMessageId: command.pivotMessageId ?? null,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.compacted.record": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const { compaction } = command;
      // Usage can arrive while native compaction is in flight. Use the latest
      // projection at commit time, falling back to the pre-compaction estimate.
      const nativeRecovery = compaction.kind === "native" && compaction.trigger === "automatic";
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.compacted",
        payload: {
          threadId: command.threadId,
          compaction: nativeRecovery
            ? {
                ...compaction,
                estimatedTokens: thread.estimatedContextTokens || compaction.estimatedTokens,
              }
            : compaction,
        },
      };
    }

    case "thread.session-notes.record": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.session-notes-recorded",
        payload: {
          threadId: command.threadId,
          sessionNotes: command.sessionNotes,
        },
      };
    }

    case "thread.command-execution.record": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.command-execution-recorded",
        payload: {
          threadId: command.threadId,
          commandExecution: command.commandExecution,
        },
      };
    }

    case "thread.command-execution.output.append": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.command-execution-output-appended",
        payload: {
          threadId: command.threadId,
          commandExecutionId: command.commandExecutionId,
          chunk: command.chunk,
          updatedAt: command.updatedAt,
        },
      };
    }

    case "thread.command-execution.output.reconcile": {
      // Output is not in the read model: the projection applies the
      // replacement only while the row's last update is the expected one.
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.command-execution-output-reconciled",
        payload: {
          threadId: command.threadId,
          commandExecutionId: command.commandExecutionId,
          expectedLastUpdatedSequence: command.expectedLastUpdatedSequence,
          output: command.output,
          outputTruncated: command.outputTruncated,
          updatedAt: command.updatedAt,
        },
      };
    }

    case "thread.file-change.record": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.file-change-recorded",
        payload: {
          threadId: command.threadId,
          fileChange: command.fileChange,
        },
      };
    }

    case "project.workflow.archive":
    case "project.workflow.unarchive": {
      yield* requireProject({ readModel, command, projectId: command.projectId });
      const entry = workflowEntries(readModel).find(
        (entry) =>
          entry.kind === command.workflowKind &&
          entry.workflow.id === command.workflowId &&
          entry.workflow.projectId === command.projectId &&
          entry.workflow.deletedAt === null,
      );
      if (!entry)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Workflow does not exist.",
        });
      return yield* decideWorkflowArchive({
        entry,
        readModel,
        command,
        occurredAt: command.createdAt,
        operation: command.type === "project.workflow.archive" ? "archive" : "unarchive",
      });
    }

    case "project.workflow.upsert": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (command.workflow.id === undefined || command.workflow.projectId !== command.projectId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Workflow project id must match the enclosing project aggregate.",
        });
      }
      const nextBranches = planningBranches(command.workflow);
      const storedPlanning = readModel.planningWorkflows.find(
        (entry) => entry.id === command.workflow.id,
      );
      const planningUpsertError =
        (nextBranches.length === 2 &&
        (nextBranches[0]!.branchId !== "a" || nextBranches[1]!.branchId !== "b")
          ? "Workflow branches must preserve branch ids 'a' and 'b'."
          : null) ??
        planReviewEdgesError(command.workflow) ??
        workflowRosterChangeMessage(
          storedPlanning &&
            planningBranches(storedPlanning).map((branch) => ({
              threadId: branch.authorThreadId,
              slot: branch.authorSlot,
            })),
          nextBranches.map((branch) => ({
            threadId: branch.authorThreadId,
            slot: branch.authorSlot,
          })),
        );
      if (planningUpsertError) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: planningUpsertError,
        });
      }
      return yield* decideWorkflowArchive({
        entry: { kind: "planning", workflow: command.workflow },
        readModel,
        command,
        occurredAt: command.createdAt,
        operation: "preserve",
      });
    }

    case "project.code-review-workflow.upsert": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (command.workflow.id === undefined || command.workflow.projectId !== command.projectId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Workflow project id must match the enclosing project aggregate.",
        });
      }
      const storedCodeReview = readModel.codeReviewWorkflows.find(
        (entry) => entry.id === command.workflow.id,
      );
      const codeReviewUpsertError = workflowRosterChangeMessage(
        storedCodeReview &&
          codeReviewReviewers(storedCodeReview).map(({ reviewer }) => ({
            threadId: reviewer.threadId,
            slot: reviewer.slot,
          })),
        codeReviewReviewers(command.workflow).map(({ reviewer }) => ({
          threadId: reviewer.threadId,
          slot: reviewer.slot,
        })),
      );
      if (codeReviewUpsertError) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: codeReviewUpsertError,
        });
      }
      return yield* decideWorkflowArchive({
        entry: { kind: "codeReview", workflow: command.workflow },
        readModel,
        command,
        occurredAt: command.updatedAt,
        operation: "preserve",
      });
    }

    case "project.code-review-workflow.delete": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const workflow = readModel.codeReviewWorkflows.find(
        (entry) => entry.id === command.workflowId && entry.projectId === command.projectId,
      );
      if (!workflow || workflow.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Code review workflow '${command.workflowId}' does not exist.`,
        });
      }
      return yield* decideWorkflowDelete({
        entry: { kind: "codeReview", workflow },
        readModel,
        command,
        deleteThreads: command.deleteThreads,
        event: {
          ...withEventBase({
            aggregateKind: "project",
            aggregateId: command.projectId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "project.code-review-workflow-deleted",
          payload: {
            projectId: command.projectId,
            workflowId: command.workflowId,
            deletedAt: command.createdAt,
          },
        },
      });
    }

    case "project.investigation-workflow.upsert":
    case "project.debug-workflow.upsert": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (command.workflow.id === undefined || command.workflow.projectId !== command.projectId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Workflow project id must match the enclosing project aggregate.",
        });
      }
      const storedInvestigation = readModel.investigationWorkflows.find(
        (entry) => entry.id === command.workflow.id,
      );
      const investigationUpsertError =
        investigationCrossReviewsError(command.workflow) ??
        workflowRosterChangeMessage(
          storedInvestigation &&
            investigationInvestigators(storedInvestigation).map(({ investigator }) => ({
              threadId: investigator.investigationThreadId,
              slot: investigator.slot,
            })),
          investigationInvestigators(command.workflow).map(({ investigator }) => ({
            threadId: investigator.investigationThreadId,
            slot: investigator.slot,
          })),
        );
      if (investigationUpsertError) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: investigationUpsertError,
        });
      }
      return yield* decideWorkflowArchive({
        entry: { kind: "investigation", workflow: command.workflow },
        readModel,
        command,
        occurredAt: command.updatedAt,
        operation: "preserve",
      });
    }

    case "project.investigation-workflow.delete":
    case "project.debug-workflow.delete": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const workflow = readModel.investigationWorkflows.find(
        (entry) => entry.id === command.workflowId && entry.projectId === command.projectId,
      );
      if (!workflow || workflow.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Investigation workflow '${command.workflowId}' does not exist.`,
        });
      }
      return yield* decideWorkflowDelete({
        entry: { kind: "investigation", workflow },
        readModel,
        command,
        deleteThreads: command.deleteThreads,
        event: {
          ...withEventBase({
            aggregateKind: "project",
            aggregateId: command.projectId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "project.investigation-workflow-deleted",
          payload: {
            projectId: command.projectId,
            workflowId: command.workflowId,
            deletedAt: command.createdAt,
          },
        },
      });
    }

    default: {
      command satisfies never;
      const fallback = command as never as { type: string };
      return yield* new OrchestrationCommandInvariantError({
        commandType: fallback.type,
        detail: `Unknown command type: ${fallback.type}`,
      });
    }
  }
});

/** Wake is part of the same accepted command and replay stream as the new work. */
export const decideOrchestrationCommand = Effect.fn("decideOrchestrationCommand")(function* (
  input: Parameters<typeof decideCommand>[0],
) {
  const result = yield* decideCommand(input);
  const events = Array.isArray(result) ? result : [result];
  const command = input.command;
  if (!("threadId" in command)) return result;
  const thread = input.readModel.threads.find((thread) => thread.id === command.threadId);
  if (
    !thread?.settledAt ||
    !events.some(
      (event) =>
        event.type === "thread.message-sent" ||
        event.type === "thread.turn-start-requested" ||
        event.type === "thread.unsnoozed" ||
        (event.type === "thread.session-set" &&
          (event.payload.session.activeTurnId ||
            ["starting", "running"].includes(event.payload.session.status))),
    )
  )
    return result;
  const event = events[0]!;
  const wake: Omit<OrchestrationEvent, "sequence"> = {
    ...withEventBase({
      aggregateKind: "thread",
      aggregateId: command.threadId,
      commandId: command.commandId,
      occurredAt: event.occurredAt,
    }),
    type: "thread.unsettled",
    payload: {
      threadId: command.threadId,
      reason: events.some((event) => event.type === "thread.unsnoozed") ? "wake" : "activity",
    },
  };
  return [wake, ...events];
});
