import {
  canRepairErroredTurnFromSuccessfulSettlement,
  projectLatestTurnSession,
} from "@t3tools/shared/turnStateTransitions";
import { pendingActivityWindow } from "@t3tools/shared/pendingActivityWindow";
import { resolveTurnAssistantMessage } from "@t3tools/shared/turnAssistantMessage";
import { updateThreadPullRequestLinks } from "@t3tools/shared/sourceControl";
import { recordMessageAppend, recordMessageListChange } from "./lib/streamingTextRevision";
import { detailEntityKey, detailEventIsCovered } from "./orchestration/detailCoverage";
import {
  reconcileNativeHistoryProjection,
  retainNativeTurnRows,
} from "@t3tools/shared/nativeHistoryReconciliation";
import {
  summarizePlanningWorkflow,
  summarizeCodeReviewWorkflow,
  summarizeInvestigationWorkflow,
} from "@t3tools/shared/workflowSummary";
import { resolveProjectModel } from "./orchestrationState";
import { revertTaskToolState } from "@t3tools/shared/claudeTaskToolProjection";
import { projectPendingUserInputs } from "@t3tools/shared/pendingUserInputs";
import { REASONING_STATUS_ACTIVITY_KIND } from "@t3tools/shared/orchestrationActivityPayload";
import {
  type OrchestrationEvent,
  type PlanningWorkflowSummary as PlanningWorkflow,
  type ProjectMemory,
} from "@t3tools/contracts";
import {
  estimateModelContextWindowTokens,
  estimateContextTokensAfterMessageUpdate,
  estimateMessageContextCharacters,
  roughTokenEstimateFromCharacters,
} from "@t3tools/shared/model";

import {
  MAX_THREAD_ACTIVITIES,
  MAX_THREAD_CHECKPOINTS,
  MAX_THREAD_MESSAGES,
  MAX_THREAD_PROPOSED_PLANS,
  areUnknownEqual,
  arraysShallowEqual,
  checkpointStatusToLatestTurnState,
  compareThreadActivities,
  mapMessageAttachmentsFromReadModel,
  mapSessionFromReadModel,
  resolveThreadModel,
  retainThreadActivitiesAfterRevert,
  retainThreadMessagesAfterRevert,
  retainThreadProposedPlansAfterRevert,
} from "./orchestrationState";
import { visibleThreadSessionError } from "./threadErrorDismissals";
import { compareCommandExecutions } from "./lib/commandExecutions";
import type { AppState } from "./store";
import type {
  ChatMessage,
  CodeReviewWorkflow,
  InvestigationWorkflow,
  Project,
  Thread,
  TurnDiffSummary,
} from "./types";

function updateThreadCollection(
  threads: Thread[],
  threadId: Thread["id"],
  updater: (thread: Thread) => Thread,
  batch?: DomainEventBatch,
): Thread[] {
  if (batch) {
    const index = threads.findIndex((thread) => thread.id === threadId);
    if (index < 0) return threads;
    const previous = threads[index]!;
    const next = updater(previous);
    if (previous === next) return threads;
    const result = batch.owned.has(threads) ? threads : threads.slice();
    batch.owned.add(result);
    batch.changed = true;
    result[index] = next;
    return result;
  }
  let changed = false;
  const nextThreads = threads.map((thread) => {
    if (thread.id !== threadId) {
      return thread;
    }
    const nextThread = updater(thread);
    if (nextThread !== thread) {
      changed = true;
    }
    return nextThread;
  });
  return changed ? nextThreads : threads;
}

function updateProject(
  projects: Project[],
  projectId: Project["id"],
  updater: (project: Project) => Project,
): Project[] {
  let changed = false;
  const nextProjects = projects.map((project) => {
    if (project.id !== projectId) {
      return project;
    }
    const nextProject = updater(project);
    if (nextProject !== project) {
      changed = true;
    }
    return nextProject;
  });
  return changed ? nextProjects : projects;
}

function mapScripts(
  scripts: ReadonlyArray<Project["scripts"][number]>,
  previous: Project["scripts"],
): Project["scripts"] {
  if (
    scripts.length === previous.length &&
    scripts.every(
      (script, index) =>
        previous[index] !== undefined &&
        previous[index]!.id === script.id &&
        previous[index]!.name === script.name &&
        previous[index]!.command === script.command &&
        previous[index]!.icon === script.icon &&
        previous[index]!.runOnWorktreeCreate === script.runOnWorktreeCreate,
    )
  ) {
    return previous;
  }
  return scripts.map((script) => ({ ...script }));
}

function mapProjectSkills(
  skills: ReadonlyArray<NonNullable<Project["skills"]>[number]>,
  previous: Project["skills"] | undefined,
): NonNullable<Project["skills"]> {
  if (
    previous &&
    skills.length === previous.length &&
    skills.every((skill, index) => areUnknownEqual(skill, previous[index]))
  ) {
    return previous;
  }
  return skills.map((skill) => ({
    ...skill,
    allowedTools: [...skill.allowedTools],
    paths: [...skill.paths],
  }));
}

function mapThreadSessionNotes(
  sessionNotes: Thread["sessionNotes"],
  previous: Thread["sessionNotes"],
): Thread["sessionNotes"] {
  if (sessionNotes === null || sessionNotes === undefined) {
    return null;
  }
  if (previous && areUnknownEqual(previous, sessionNotes)) {
    return previous;
  }
  return { ...sessionNotes };
}

function upsertProjectMemory(memories: ProjectMemory[], memory: ProjectMemory): ProjectMemory[] {
  if (memory.deletedAt !== null) {
    return memories.filter((entry) => entry.id !== memory.id);
  }
  const existingIndex = memories.findIndex((entry) => entry.id === memory.id);
  if (existingIndex < 0) {
    return [...memories, memory];
  }
  const existing = memories[existingIndex];
  if (existing && areUnknownEqual(existing, memory)) {
    return memories;
  }
  const nextMemories = [...memories];
  nextMemories[existingIndex] = memory;
  return nextMemories;
}

function upsertPlanningWorkflow(
  workflows: PlanningWorkflow[],
  workflow: PlanningWorkflow,
): PlanningWorkflow[] {
  const existingIndex = workflows.findIndex((entry) => entry.id === workflow.id);
  if (existingIndex < 0) {
    return [...workflows, workflow];
  }
  const existing = workflows[existingIndex];
  if (existing && areUnknownEqual(existing, workflow)) {
    return workflows;
  }
  const nextWorkflows = [...workflows];
  nextWorkflows[existingIndex] = workflow;
  return nextWorkflows;
}

function upsertCodeReviewWorkflow(
  workflows: CodeReviewWorkflow[],
  workflow: CodeReviewWorkflow,
): CodeReviewWorkflow[] {
  const existingIndex = workflows.findIndex((entry) => entry.id === workflow.id);
  if (existingIndex < 0) {
    return [...workflows, workflow];
  }
  const existing = workflows[existingIndex];
  if (existing && areUnknownEqual(existing, workflow)) {
    return workflows;
  }
  const nextWorkflows = [...workflows];
  nextWorkflows[existingIndex] = workflow;
  return nextWorkflows;
}

function upsertInvestigationWorkflow(
  workflows: InvestigationWorkflow[],
  workflow: InvestigationWorkflow,
): InvestigationWorkflow[] {
  const existingIndex = workflows.findIndex((entry) => entry.id === workflow.id);
  if (existingIndex < 0) {
    return [...workflows, workflow];
  }
  const existing = workflows[existingIndex];
  if (existing && areUnknownEqual(existing, workflow)) {
    return workflows;
  }
  const nextWorkflows = [...workflows];
  nextWorkflows[existingIndex] = workflow;
  return nextWorkflows;
}

function upsertMessage(
  messages: Thread["messages"],
  payload: Extract<OrchestrationEvent, { type: "thread.message-sent" }>["payload"],
  imported: boolean,
  latestTurn: Thread["latestTurn"],
  environmentId?: string,
): Thread["messages"] {
  const existingIndex = messages.findIndex((entry) => entry.id === payload.messageId);
  const existing = existingIndex >= 0 ? messages[existingIndex] : undefined;
  const authorship = payload.authorship ?? existing?.authorship;
  const attachments = mapMessageAttachmentsFromReadModel(
    payload.attachments,
    existing?.attachments,
    environmentId,
  );
  const { text: nextText, reasoningText: nextReasoningText } = mergeMessageText(existing, payload);
  const completedAt = payload.streaming ? undefined : payload.updatedAt;

  if (
    existing &&
    existing.role === payload.role &&
    existing.text === nextText &&
    existing.authorship === authorship &&
    existing.reasoningText === nextReasoningText &&
    areUnknownEqual(existing.skillCall, payload.skillCall) &&
    (existing.turnId ?? null) === payload.turnId &&
    existing.createdAt === payload.createdAt &&
    existing.streaming === payload.streaming &&
    existing.completedAt === completedAt &&
    existing.attachments === attachments
  ) {
    return messages;
  }

  const nextMessage: ChatMessage = {
    id: payload.messageId,
    role: payload.role,
    text: nextText,
    ...(authorship !== undefined ? { authorship } : {}),
    ...(existing?.unsuccessfulTurn ||
    (payload.role === "assistant" &&
      payload.turnId === latestTurn?.turnId &&
      (latestTurn.state === "interrupted" || latestTurn.state === "error"))
      ? { unsuccessfulTurn: true }
      : {}),
    ...(existing?.turnErrorAt
      ? { turnErrorAt: existing.turnErrorAt }
      : payload.role === "assistant" &&
          latestTurn?.state === "error" &&
          payload.turnId === latestTurn.turnId &&
          latestTurn.completedAt
        ? { turnErrorAt: latestTurn.completedAt }
        : {}),
    ...(nextReasoningText !== undefined ? { reasoningText: nextReasoningText } : {}),
    ...(existing?.reasoningTokens !== undefined
      ? { reasoningTokens: existing.reasoningTokens }
      : {}),
    ...(existing?.reasoningTokensEstimated !== undefined
      ? { reasoningTokensEstimated: existing.reasoningTokensEstimated }
      : {}),
    ...(payload.skillCall !== undefined ? { skillCall: payload.skillCall } : {}),
    ...(payload.turnId !== null ? { turnId: payload.turnId } : {}),
    createdAt: imported ? payload.createdAt : (existing?.createdAt ?? payload.createdAt),
    streaming: payload.streaming,
    ...(completedAt ? { completedAt } : {}),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
  };

  if (existing && payload.streaming) {
    recordMessageAppend(existing, nextMessage, payload.text, payload.reasoningText ?? "");
  }
  if (existingIndex < 0) {
    const next = [...messages, nextMessage].slice(-MAX_THREAD_MESSAGES);
    recordMessageListChange(messages, next, existing, nextMessage);
    return next;
  }

  const nextMessages = [...messages];
  nextMessages[existingIndex] = nextMessage;
  recordMessageListChange(messages, nextMessages, existing, nextMessage);
  return arraysShallowEqual(nextMessages, messages) ? messages : nextMessages;
}

function addMessageReasoningTokens(
  messages: Thread["messages"],
  payload: Extract<
    OrchestrationEvent,
    { type: "thread.message-reasoning-tokens-added" }
  >["payload"],
): Thread["messages"] {
  const existingIndex = messages.findIndex((entry) => entry.id === payload.messageId);
  const existing = existingIndex >= 0 ? messages[existingIndex] : undefined;
  if (!existing || payload.tokens === 0) return messages;
  const nextMessage: ChatMessage = {
    ...existing,
    reasoningTokens: (existing.reasoningTokens ?? 0) + payload.tokens,
    reasoningTokensEstimated: (existing.reasoningTokensEstimated ?? false) || payload.estimated,
  };
  // Empty suffixes carry the text revisions over, so rendered markdown is kept.
  recordMessageAppend(existing, nextMessage, "", "");
  const nextMessages = [...messages];
  nextMessages[existingIndex] = nextMessage;
  recordMessageListChange(messages, nextMessages, existing, nextMessage);
  return nextMessages;
}

function markTurnMessages(
  messages: Thread["messages"],
  turnId: string,
  unsuccessfulTurn: boolean,
  turnErrorAt?: string,
) {
  return messages.map((message) =>
    message.role === "assistant" && message.turnId === turnId
      ? { ...message, unsuccessfulTurn, turnErrorAt }
      : message,
  );
}

function messageCharacters(message: Pick<ChatMessage, "text" | "reasoningText" | "attachments">) {
  return estimateMessageContextCharacters({
    text: message.text,
    reasoningText: message.reasoningText,
    attachmentNames: message.attachments?.map((attachment) => attachment.name),
  });
}

function totalMessageCharacters(messages: ReadonlyArray<ChatMessage>): number {
  return messages.reduce((sum, message) => sum + messageCharacters(message), 0);
}

function updateLatestTurnFromMessage(
  thread: Thread,
  payload: Extract<OrchestrationEvent, { type: "thread.message-sent" }>["payload"],
): Thread["latestTurn"] {
  if (payload.turnId === null || payload.role !== "assistant") {
    return thread.latestTurn;
  }

  const shouldTrackTurn =
    thread.latestTurn?.turnId === payload.turnId ||
    thread.session?.activeTurnId === payload.turnId ||
    thread.latestTurn === null;
  if (!shouldTrackTurn) {
    return thread.latestTurn;
  }

  const previous = thread.latestTurn?.turnId === payload.turnId ? thread.latestTurn : null;
  // Item completion does not settle its still-active provider turn.
  if (previous && thread.session?.activeTurnId === payload.turnId) {
    return previous.assistantMessageId === payload.messageId
      ? previous
      : { ...previous, assistantMessageId: payload.messageId };
  }
  const nextState = payload.streaming
    ? previous?.state === "interrupted"
      ? "interrupted"
      : previous?.state === "error"
        ? "error"
        : "running"
    : previous?.state === "interrupted"
      ? "interrupted"
      : previous?.state === "error"
        ? "error"
        : "completed";
  const nextLatestTurn = {
    turnId: payload.turnId,
    state: nextState,
    requestedAt: previous?.requestedAt ?? payload.createdAt,
    startedAt: previous?.startedAt ?? payload.createdAt,
    completedAt: payload.streaming ? (previous?.completedAt ?? null) : payload.updatedAt,
    assistantMessageId: payload.messageId,
  } satisfies NonNullable<Thread["latestTurn"]>;

  if (
    previous &&
    previous.state === nextLatestTurn.state &&
    previous.requestedAt === nextLatestTurn.requestedAt &&
    previous.startedAt === nextLatestTurn.startedAt &&
    previous.completedAt === nextLatestTurn.completedAt &&
    previous.assistantMessageId === nextLatestTurn.assistantMessageId
  ) {
    return previous;
  }

  return nextLatestTurn;
}

function upsertProposedPlan(
  proposedPlans: Thread["proposedPlans"],
  proposedPlan: Extract<
    OrchestrationEvent,
    { type: "thread.proposed-plan-upserted" }
  >["payload"]["proposedPlan"],
): Thread["proposedPlans"] {
  const existingIndex = proposedPlans.findIndex((entry) => entry.id === proposedPlan.id);
  const existing = existingIndex >= 0 ? proposedPlans[existingIndex] : undefined;
  if (
    existing &&
    existing.turnId === proposedPlan.turnId &&
    existing.planMarkdown === proposedPlan.planMarkdown &&
    existing.implementedAt === proposedPlan.implementedAt &&
    existing.implementationThreadId === proposedPlan.implementationThreadId &&
    existing.createdAt === proposedPlan.createdAt &&
    existing.updatedAt === proposedPlan.updatedAt
  ) {
    return proposedPlans;
  }

  const nextPlan = {
    id: proposedPlan.id,
    turnId: proposedPlan.turnId,
    planMarkdown: proposedPlan.planMarkdown,
    implementedAt: proposedPlan.implementedAt,
    implementationThreadId: proposedPlan.implementationThreadId,
    createdAt: proposedPlan.createdAt,
    updatedAt: proposedPlan.updatedAt,
  } satisfies Thread["proposedPlans"][number];

  const nextProposedPlans =
    existingIndex < 0
      ? [...proposedPlans, nextPlan]
      : proposedPlans.map((entry, index) => (index === existingIndex ? nextPlan : entry));

  const orderedProposedPlans = nextProposedPlans
    .toSorted(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    )
    .slice(-MAX_THREAD_PROPOSED_PLANS);
  return arraysShallowEqual(orderedProposedPlans, proposedPlans)
    ? proposedPlans
    : orderedProposedPlans;
}

function upsertTurnDiffSummary(
  turnDiffSummaries: Thread["turnDiffSummaries"],
  payload: Extract<OrchestrationEvent, { type: "thread.turn-diff-completed" }>["payload"],
): Thread["turnDiffSummaries"] | null {
  const existingIndex = turnDiffSummaries.findIndex((entry) => entry.turnId === payload.turnId);
  const existing = existingIndex >= 0 ? turnDiffSummaries[existingIndex] : undefined;
  if (existing && existing.status !== "missing" && payload.status === "missing") {
    return null;
  }

  const sameFiles =
    existing?.files.length === payload.files.length &&
    payload.files.every(
      (file, index) =>
        existing?.files[index] !== undefined &&
        existing.files[index]!.path === file.path &&
        existing.files[index]!.kind === file.kind &&
        existing.files[index]!.additions === file.additions &&
        existing.files[index]!.deletions === file.deletions,
    );
  const nextSummary: TurnDiffSummary =
    existing &&
    existing.completedAt === payload.completedAt &&
    existing.status === payload.status &&
    existing.assistantMessageId === (payload.assistantMessageId ?? undefined) &&
    existing.checkpointTurnCount === payload.checkpointTurnCount &&
    existing.checkpointOverlappedAt === payload.checkpointOverlappedAt &&
    existing.checkpointRef === payload.checkpointRef &&
    sameFiles
      ? existing
      : {
          turnId: payload.turnId,
          completedAt: payload.completedAt,
          status: payload.status,
          assistantMessageId: payload.assistantMessageId ?? undefined,
          checkpointTurnCount: payload.checkpointTurnCount,
          checkpointOverlappedAt: payload.checkpointOverlappedAt,
          checkpointRef: payload.checkpointRef,
          files: sameFiles ? (existing?.files ?? []) : payload.files.map((file) => ({ ...file })),
        };

  const nextTurnDiffSummaries =
    existingIndex < 0
      ? [...turnDiffSummaries, nextSummary]
      : turnDiffSummaries.map((entry, index) => (index === existingIndex ? nextSummary : entry));

  const orderedTurnDiffSummaries = nextTurnDiffSummaries
    .toSorted((left, right) => (left.checkpointTurnCount ?? 0) - (right.checkpointTurnCount ?? 0))
    .slice(-MAX_THREAD_CHECKPOINTS);
  return arraysShallowEqual(orderedTurnDiffSummaries, turnDiffSummaries)
    ? turnDiffSummaries
    : orderedTurnDiffSummaries;
}

function idListsEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

/** Whether a task can be reused as-is; shared with snapshot hydration. */
export function taskItemsEqual(
  existing: Thread["tasks"][number],
  task: Thread["tasks"][number],
): boolean {
  return (
    existing.content === task.content &&
    existing.activeForm === task.activeForm &&
    existing.status === task.status &&
    existing.description === task.description &&
    existing.owner === task.owner &&
    idListsEqual(existing.blocks, task.blocks) &&
    idListsEqual(existing.blockedBy, task.blockedBy)
  );
}

function mergeTasks(
  previous: Thread["tasks"],
  nextTasks: Extract<OrchestrationEvent, { type: "thread.tasks.updated" }>["payload"]["tasks"],
): Thread["tasks"] {
  const previousById = new Map(previous.map((task) => [task.id, task] as const));
  let reusedAll = previous.length === nextTasks.length;

  const merged = nextTasks.map((task) => {
    const existing = previousById.get(task.id);
    if (existing && taskItemsEqual(existing, task)) {
      return existing;
    }
    reusedAll = false;
    return { ...task };
  });

  return reusedAll && arraysShallowEqual(merged, previous) ? previous : merged;
}

function upsertActivity(
  activities: Thread["activities"],
  activity: Extract<
    OrchestrationEvent,
    { type: "thread.activity-appended" }
  >["payload"]["activity"],
): Thread["activities"] {
  const existingIndex = activities.findIndex((entry) => entry.id === activity.id);
  const existing = existingIndex >= 0 ? activities[existingIndex] : undefined;
  if (
    existing &&
    existing.tone === activity.tone &&
    existing.kind === activity.kind &&
    existing.summary === activity.summary &&
    existing.turnId === activity.turnId &&
    existing.sequence === activity.sequence &&
    existing.createdAt === activity.createdAt &&
    areUnknownEqual(existing.payload, activity.payload)
  ) {
    return activities;
  }

  const nextActivity = existing ? { ...existing, ...activity } : { ...activity };
  const nextActivities =
    existingIndex < 0
      ? [...activities, nextActivity]
      : activities.map((entry, index) => (index === existingIndex ? nextActivity : entry));

  const orderedActivities = pendingActivityWindow(
    nextActivities.toSorted(compareThreadActivities),
    MAX_THREAD_ACTIVITIES,
  );
  return arraysShallowEqual(orderedActivities, activities) ? activities : orderedActivities;
}

function upsertCommandExecution(
  commandExecutions: Thread["commandExecutions"],
  event: Extract<OrchestrationEvent, { type: "thread.command-execution-recorded" }>,
): Thread["commandExecutions"] {
  const existingIndex = commandExecutions.findIndex(
    (entry) => entry.id === event.payload.commandExecution.id,
  );
  const existing = existingIndex >= 0 ? commandExecutions[existingIndex] : undefined;
  if (existing && event.sequence <= existing.lastUpdatedSequence) {
    return commandExecutions;
  }
  const nextCwd = event.payload.commandExecution.cwd ?? existing?.cwd;
  const nextDescription = event.payload.commandExecution.description ?? existing?.description;
  const nextCommandExecution = {
    id: event.payload.commandExecution.id,
    threadId: event.payload.threadId,
    turnId: event.payload.commandExecution.turnId,
    providerItemId: event.payload.commandExecution.providerItemId,
    command: event.payload.commandExecution.command,
    ...(nextCwd !== undefined ? { cwd: nextCwd } : {}),
    ...(nextDescription !== undefined ? { description: nextDescription } : {}),
    title: event.payload.commandExecution.title,
    status: event.payload.commandExecution.status,
    detail: event.payload.commandExecution.detail,
    exitCode: event.payload.commandExecution.exitCode,
    startedAt: event.payload.commandExecution.startedAt,
    completedAt: event.payload.commandExecution.completedAt,
    updatedAt: event.payload.commandExecution.updatedAt,
    startedSequence: existing?.startedSequence ?? event.sequence,
    lastUpdatedSequence: event.sequence,
  } satisfies Thread["commandExecutions"][number];

  if (
    existing &&
    existing.threadId === nextCommandExecution.threadId &&
    existing.turnId === nextCommandExecution.turnId &&
    existing.providerItemId === nextCommandExecution.providerItemId &&
    existing.command === nextCommandExecution.command &&
    (existing.cwd ?? undefined) === nextCommandExecution.cwd &&
    (existing.description ?? undefined) === nextCommandExecution.description &&
    existing.title === nextCommandExecution.title &&
    existing.status === nextCommandExecution.status &&
    existing.detail === nextCommandExecution.detail &&
    existing.exitCode === nextCommandExecution.exitCode &&
    existing.startedAt === nextCommandExecution.startedAt &&
    existing.completedAt === nextCommandExecution.completedAt &&
    existing.updatedAt === nextCommandExecution.updatedAt &&
    existing.startedSequence === nextCommandExecution.startedSequence &&
    existing.lastUpdatedSequence === nextCommandExecution.lastUpdatedSequence
  ) {
    return commandExecutions;
  }

  const nextCommandExecutions =
    existingIndex < 0
      ? [...commandExecutions, nextCommandExecution]
      : commandExecutions.map((entry, index) =>
          index === existingIndex ? nextCommandExecution : entry,
        );
  const orderedCommandExecutions = nextCommandExecutions.toSorted(compareCommandExecutions);
  return arraysShallowEqual(orderedCommandExecutions, commandExecutions)
    ? commandExecutions
    : orderedCommandExecutions;
}

function retainThreadCommandExecutionsAfterRevert(
  commandExecutions: Thread["commandExecutions"],
  retainedTurnIds: ReadonlySet<string>,
): Thread["commandExecutions"] {
  const retained = commandExecutions.filter((commandExecution) =>
    retainedTurnIds.has(commandExecution.turnId),
  );
  return retained.length === commandExecutions.length ? commandExecutions : retained;
}

function removeById<T extends { id: string }>(entries: T[], id: string): T[] {
  const nextEntries = entries.filter((entry) => entry.id !== id);
  return nextEntries.length === entries.length ? entries : nextEntries;
}

function enqueueThreadDetailEvent(
  state: AppState,
  threadId: Thread["id"],
  event: OrchestrationEvent,
): AppState {
  const existingBuffer = state.detailEventBufferByThreadId.get(threadId);
  const existing = existingBuffer?.events;
  if (!existing || !existingBuffer) {
    return state;
  }

  const detailEventBufferByThreadId = new Map(state.detailEventBufferByThreadId);
  const bytes = existingBuffer.bytes ?? 0;
  const eventBytes = new TextEncoder().encode(JSON.stringify(event)).byteLength;
  if (
    existingBuffer.overflowSequence !== undefined ||
    existing.length >= 2_000 ||
    bytes + eventBytes > 32 * 1024 * 1024
  ) {
    // A truncated buffer cannot be replayed. Its watermark fences outstanding
    // hydration and makes the RPC path request a fresh, complete tail instead.
    detailEventBufferByThreadId.set(threadId, {
      ...existingBuffer,
      events: [],
      bytes: 0,
      overflowSequence: Math.max(existingBuffer.overflowSequence ?? 0, event.sequence),
    });
  } else
    detailEventBufferByThreadId.set(threadId, {
      ...existingBuffer,
      bytes: bytes + eventBytes,
      events: [...existing, event],
    });
  return { ...state, detailEventBufferByThreadId };
}

function gateThreadDetailMutations(
  state: AppState,
  threadId: Thread["id"],
  event: OrchestrationEvent,
): { state: AppState; applyDetailMutations: boolean } {
  if (detailEventIsCovered(state, threadId, event)) return { state, applyDetailMutations: false };
  const thread = state.threads.find((entry) => entry.id === threadId);
  if (!thread || thread.detailsLoaded) {
    return { state, applyDetailMutations: true };
  }
  if (!state.detailEventBufferByThreadId.has(threadId)) {
    return { state, applyDetailMutations: false };
  }
  return {
    state: enqueueThreadDetailEvent(state, threadId, event),
    applyDetailMutations: false,
  };
}

/** An owned array is private to one synchronous Zustand update, never the input state. */
interface DomainEventBatch {
  readonly owned: WeakSet<Thread[]>;
  changed: boolean;
}
export function createDomainEventBatch(): DomainEventBatch {
  return { owned: new WeakSet(), changed: false };
}

export function applyDomainEvent(
  state: AppState,
  event: OrchestrationEvent,
  batch?: DomainEventBatch,
): AppState {
  if (batch) batch.changed = false;
  // A batch can update its owned thread array in place. Capture the prior turn first.
  const previousThread =
    (event.type === "thread.turn-diff-completed" && event.payload.status === "ready") ||
    (event.type === "thread.session-set" &&
      event.payload.session.status === "ready" &&
      event.payload.settledTurnId)
      ? state.threads.find((thread) => thread.id === event.payload.threadId)
      : null;
  const previousTurn = previousThread?.latestTurn;
  let next = reduceDomainEvent(state, event, batch);
  if (next === state && batch?.changed) next = { ...state };
  if (event.aggregateKind !== "thread") return next;
  const threadId = event.aggregateId as Thread["id"];
  const key = detailEntityKey(event);
  // These settlements also change assistant rows, but are not replayed by the detail buffer.
  const changesOutcome =
    (event.type === "thread.turn-diff-completed" &&
      previousTurn?.state === "error" &&
      previousTurn.turnId === event.payload.turnId) ||
    (event.type === "thread.turn-interrupt-requested" && event.payload.turnId !== undefined) ||
    (event.type === "thread.session-set" &&
      (event.payload.settledTurnOutcome === "interrupted" ||
        (previousThread &&
          previousThread.messages !==
            next.threads.find((thread) => thread.id === threadId)?.messages) ||
        event.payload.session.status === "error" ||
        event.payload.session.status === "stopped"));
  if (next === state && state.threads.find((thread) => thread.id === threadId)?.detailsLoaded)
    return state;
  if (
    !changesOutcome &&
    key === null &&
    event.type !== "thread.deleted" &&
    event.type !== "thread.reverted"
  )
    return next;
  const coverage = new Map(next.detailCoverageByThreadId);
  if (event.type === "thread.deleted" || event.type === "thread.reverted")
    coverage.delete(threadId);
  else if (next.threads.some((thread) => thread.id === threadId)) {
    const existing = coverage.get(threadId);
    coverage.set(threadId, {
      ...existing,
      ...(changesOutcome && {
        outcomeSequence: Math.max(existing?.outcomeSequence ?? 0, event.sequence),
      }),
      tailSequence: existing?.tailSequence ?? 0,
      entities: existing?.entities ?? new Map(),
      latestMutation: Math.max(existing?.latestMutation ?? 0, event.sequence),
    });
  }
  next = { ...next, detailCoverageByThreadId: coverage };
  return next;
}

function reduceDomainEvent(
  state: AppState,
  event: OrchestrationEvent,
  batch?: DomainEventBatch,
): AppState {
  const updateThread = (threads: Thread[], id: Thread["id"], update: (thread: Thread) => Thread) =>
    updateThreadCollection(threads, id, update, batch);
  switch (event.type) {
    case "project.created": {
      const existingIndex = state.projects.findIndex(
        (project) => project.id === event.payload.projectId,
      );
      if (existingIndex >= 0) {
        return state;
      }
      const nextProject: Project = {
        id: event.payload.projectId,
        kind: event.payload.kind,
        name: event.payload.title,
        cwd: event.payload.workspaceRoot,
        model: resolveProjectModel(
          event.payload.defaultModel,
          event.payload.defaultModelSelection?.instanceId,
        ),
        createdAt: event.payload.createdAt,
        expanded: true,
        defaultEnvMode: event.payload.defaultEnvMode ?? null,
        icon: event.payload.icon ?? null,
        scripts: mapScripts(event.payload.scripts, []),
        memories: [],
        skills: [],
      };
      const projects = [...state.projects, nextProject];
      return projects === state.projects ? state : { ...state, projects };
    }

    case "project.meta-updated": {
      const projects = updateProject(state.projects, event.payload.projectId, (project) => {
        const model =
          event.payload.defaultModel !== undefined
            ? resolveProjectModel(
                event.payload.defaultModel,
                event.payload.defaultModelSelection?.instanceId,
              )
            : project.model;
        const scripts =
          event.payload.scripts !== undefined
            ? mapScripts(event.payload.scripts, project.scripts)
            : project.scripts;
        const defaultEnvMode =
          event.payload.defaultEnvMode !== undefined
            ? event.payload.defaultEnvMode
            : project.defaultEnvMode;
        const icon = event.payload.icon !== undefined ? event.payload.icon : project.icon;
        const pinned = event.payload.pinned ?? project.pinned;
        const archived = event.payload.archived ?? project.archived;
        if (
          (event.payload.title ?? project.name) === project.name &&
          (event.payload.workspaceRoot ?? project.cwd) === project.cwd &&
          model === project.model &&
          defaultEnvMode === project.defaultEnvMode &&
          icon === project.icon &&
          pinned === project.pinned &&
          archived === project.archived &&
          scripts === project.scripts
        ) {
          return project;
        }
        return {
          ...project,
          ...(event.payload.title !== undefined ? { name: event.payload.title } : {}),
          ...(event.payload.workspaceRoot !== undefined
            ? { cwd: event.payload.workspaceRoot }
            : {}),
          ...(model !== project.model ? { model } : {}),
          ...(defaultEnvMode !== project.defaultEnvMode ? { defaultEnvMode } : {}),
          ...(icon !== project.icon ? { icon } : {}),
          ...(pinned !== project.pinned ? { pinned } : {}),
          ...(archived !== project.archived ? { archived } : {}),
          ...(scripts !== project.scripts ? { scripts } : {}),
        };
      });
      return projects === state.projects ? state : { ...state, projects };
    }

    case "project.deleted": {
      const projects = removeById(state.projects, event.payload.projectId);
      return projects === state.projects ? state : { ...state, projects };
    }

    case "project.skills-replaced": {
      const projects = updateProject(state.projects, event.payload.projectId, (project) => {
        const skills = mapProjectSkills(event.payload.skills, project.skills);
        return skills === project.skills ? project : { ...project, skills };
      });
      return projects === state.projects ? state : { ...state, projects };
    }

    case "project.memory-saved":
    case "project.memory-updated": {
      const projects = updateProject(state.projects, event.payload.projectId, (project) => {
        const memories = upsertProjectMemory(project.memories, event.payload.memory);
        return memories === project.memories ? project : { ...project, memories };
      });
      return projects === state.projects ? state : { ...state, projects };
    }

    case "project.memory-deleted": {
      const projects = updateProject(state.projects, event.payload.projectId, (project) => {
        const memories = project.memories.filter((memory) => memory.id !== event.payload.memoryId);
        return memories.length === project.memories.length ? project : { ...project, memories };
      });
      return projects === state.projects ? state : { ...state, projects };
    }

    case "project.workflow-created":
    case "project.workflow-upserted": {
      const planningWorkflows = upsertPlanningWorkflow(
        state.planningWorkflows,
        summarizePlanningWorkflow(event.payload.workflow),
      );
      return planningWorkflows === state.planningWorkflows
        ? state
        : { ...state, planningWorkflows };
    }

    case "project.workflow-deleted": {
      const planningWorkflows = removeById(state.planningWorkflows, event.payload.workflowId);
      return planningWorkflows === state.planningWorkflows
        ? state
        : { ...state, planningWorkflows };
    }

    case "project.code-review-workflow-created":
    case "project.code-review-workflow-upserted": {
      const codeReviewWorkflows = upsertCodeReviewWorkflow(
        state.codeReviewWorkflows,
        summarizeCodeReviewWorkflow(event.payload.workflow),
      );
      return codeReviewWorkflows === state.codeReviewWorkflows
        ? state
        : { ...state, codeReviewWorkflows };
    }

    case "project.code-review-workflow-deleted": {
      const codeReviewWorkflows = removeById(state.codeReviewWorkflows, event.payload.workflowId);
      return codeReviewWorkflows === state.codeReviewWorkflows
        ? state
        : { ...state, codeReviewWorkflows };
    }

    case "project.investigation-workflow-created":
    case "project.investigation-workflow-upserted":
    case "project.debug-workflow-created":
    case "project.debug-workflow-upserted": {
      const investigationWorkflows = upsertInvestigationWorkflow(
        state.investigationWorkflows,
        summarizeInvestigationWorkflow(event.payload.workflow),
      );
      return investigationWorkflows === state.investigationWorkflows
        ? state
        : { ...state, investigationWorkflows };
    }

    case "project.investigation-workflow-deleted":
    case "project.debug-workflow-deleted": {
      const investigationWorkflows = removeById(
        state.investigationWorkflows,
        event.payload.workflowId,
      );
      return investigationWorkflows === state.investigationWorkflows
        ? state
        : { ...state, investigationWorkflows };
    }

    case "thread.created": {
      const existingIndex = state.threads.findIndex(
        (thread) => thread.id === event.payload.threadId,
      );
      if (existingIndex >= 0) {
        return state;
      }
      const nextThread: Thread = {
        id: event.payload.threadId,
        codexThreadId: null,
        projectId: event.payload.projectId,
        title: event.payload.title,
        scheduledOrigin: event.payload.scheduledOrigin ?? null,
        ...(event.payload.pullRequest ? { pullRequests: [event.payload.pullRequest] } : {}),
        model: resolveThreadModel({
          model: event.payload.model,
          sessionProviderName: null,
        }),
        ...(event.payload.modelSelection !== undefined
          ? { modelSelection: event.payload.modelSelection }
          : {}),
        runtimeMode: event.payload.runtimeMode,
        interactionMode: event.payload.interactionMode,
        session: null,
        messages: [],
        commandExecutions: [],
        proposedPlans: [],
        error: null,
        createdAt: event.payload.createdAt,
        archivedAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        snoozedUntil: null,
        snoozedAt: null,
        titleSource: event.payload.titleSource ?? "legacy",
        titleRevision: event.payload.titleRevision ?? 0,
        titleUpdatedAt: event.payload.titleUpdatedAt ?? null,
        titleRegeneration: null,
        lastInteractionAt: event.payload.createdAt,
        estimatedContextTokens: null,
        estimatedThinkingTokens: null,
        modelContextWindowTokens: estimateModelContextWindowTokens(event.payload.model),
        latestTurn: null,
        lastVisitedAt: event.payload.createdAt,
        branch: event.payload.branch,
        worktreePath: event.payload.worktreePath,
        scratchPath: event.payload.scratchPath,
        compaction: null,
        turnDiffSummaries: [],
        activities: [],
        detailsLoaded: true,
        tasks: [],
        tasksTurnId: null,
        tasksUpdatedAt: null,
        tasksTracking: null,
        sessionNotes: null,
        threadReferences: [...(event.payload.threadReferences ?? [])],
        ...(event.payload.sideChatOf ? { sideChatOf: event.payload.sideChatOf } : {}),
        history: {
          stage: "complete",
          hasOlderMessages: false,
          hasOlderCheckpoints: false,
          hasOlderActivities: false,
          hasOlderCommandExecutions: false,
          oldestLoadedMessageCursor: null,
          oldestLoadedCheckpointTurnCount: null,
          oldestLoadedActivityCursor: null,
          oldestLoadedCommandExecutionCursor: null,
          generation: 0,
        },
      };
      const threads = [...state.threads, nextThread];
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.deleted": {
      const threads = removeById(state.threads, event.payload.threadId);
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.settled": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => ({
        ...thread,
        settledAt: event.payload.settledAt,
        settledBy: event.payload.settledBy,
      }));
      return threads === state.threads ? state : { ...state, threads };
    }
    case "thread.unsettled": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => ({
        ...thread,
        settledAt: null,
        settledBy: null,
        lastInteractionAt: event.occurredAt,
      }));
      return threads === state.threads ? state : { ...state, threads };
    }
    case "thread.auto-settle-changed": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => ({
        ...thread,
        autoSettleDisabled: !event.payload.enabled,
      }));
      return threads === state.threads ? state : { ...state, threads };
    }
    case "thread.archived": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) =>
        thread.archivedAt === event.payload.archivedAt &&
        (thread.pinnedAt ?? null) === null &&
        (thread.snoozedUntil ?? null) === null &&
        thread.titleRegeneration === null
          ? thread
          : {
              ...thread,
              archivedAt: event.payload.archivedAt,
              settledAt: null,
              settledBy: null,
              pinnedAt: null,
              pinOrderKey: null,
              snoozedUntil: null,
              snoozedAt: null,
              titleRegeneration: null,
            },
      );
      const pinRevision = event.payload.pinRevision ?? state.pinRevision ?? 0;
      return threads === state.threads && pinRevision === state.pinRevision
        ? state
        : { ...state, threads, pinRevision };
    }

    case "thread.unarchived": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) =>
        thread.archivedAt === null ? thread : { ...thread, archivedAt: null },
      );
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.pins-replaced":
    case "thread.legacy-pins-imported": {
      const pinOrderByThreadId = new Map(
        event.payload.pinnedThreadIds.map((threadId, index) => [threadId, index] as const),
      );
      let changed = false;
      const threads = state.threads.map((thread) => {
        const pinOrderKey = pinOrderByThreadId.get(thread.id);
        if (pinOrderKey === undefined) {
          if ((thread.pinnedAt ?? null) === null && (thread.pinOrderKey ?? null) === null) {
            return thread;
          }
          changed = true;
          return { ...thread, pinnedAt: null, pinOrderKey: null };
        }
        const pinnedAt = thread.pinnedAt ?? event.payload.updatedAt;
        if (
          thread.pinnedAt === pinnedAt &&
          thread.pinOrderKey === pinOrderKey &&
          (thread.snoozedUntil ?? null) === null &&
          (thread.snoozedAt ?? null) === null
        ) {
          return thread;
        }
        changed = true;
        return {
          ...thread,
          pinnedAt,
          pinOrderKey,
          snoozedUntil: null,
          snoozedAt: null,
        };
      });
      return !changed && state.pinRevision === event.payload.pinRevision
        ? state
        : { ...state, threads, pinRevision: event.payload.pinRevision };
    }

    case "thread.snoozed": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) =>
        (thread.pinnedAt ?? null) === null &&
        (thread.pinOrderKey ?? null) === null &&
        thread.snoozedUntil === event.payload.snoozedUntil &&
        thread.snoozedAt === event.payload.snoozedAt
          ? thread
          : {
              ...thread,
              pinnedAt: null,
              pinOrderKey: null,
              snoozedUntil: event.payload.snoozedUntil,
              snoozedAt: event.payload.snoozedAt,
            },
      );
      const pinRevision = event.payload.pinRevision ?? state.pinRevision ?? 0;
      if (threads === state.threads && pinRevision === state.pinRevision) return state;
      return {
        ...state,
        threads,
        pinRevision,
      };
    }

    case "thread.unsnoozed": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) =>
        (thread.snoozedUntil ?? null) === null && (thread.snoozedAt ?? null) === null
          ? thread
          : { ...thread, snoozedUntil: null, snoozedAt: null },
      );
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.meta-updated": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => {
        const model =
          event.payload.model !== undefined
            ? resolveThreadModel({
                model: event.payload.model,
                sessionProviderName: thread.session?.provider ?? null,
              })
            : thread.model;
        const modelContextWindowTokens =
          event.payload.model !== undefined
            ? estimateModelContextWindowTokens(event.payload.model, thread.session?.provider)
            : thread.modelContextWindowTokens;
        const modelSelection =
          event.payload.modelSelection !== undefined
            ? event.payload.modelSelection
            : thread.modelSelection;
        const pullRequests =
          event.payload.pullRequest || event.payload.pullRequestUnlinked
            ? updateThreadPullRequestLinks(thread.pullRequests, {
                link: event.payload.pullRequest,
                unlink: event.payload.pullRequestUnlinked,
              })
            : thread.pullRequests;
        if (
          pullRequests === thread.pullRequests &&
          (event.payload.title ?? thread.title) === thread.title &&
          (event.payload.titleSource ?? thread.titleSource) === thread.titleSource &&
          (event.payload.titleRevision ?? thread.titleRevision) === thread.titleRevision &&
          (event.payload.titleUpdatedAt ?? thread.titleUpdatedAt) === thread.titleUpdatedAt &&
          (event.payload.titleRegeneration === undefined ||
            event.payload.titleRegeneration?.requestId === thread.titleRegeneration?.requestId) &&
          model === thread.model &&
          areUnknownEqual(modelSelection ?? null, thread.modelSelection ?? null) &&
          modelContextWindowTokens === thread.modelContextWindowTokens &&
          (event.payload.branch ?? thread.branch) === thread.branch &&
          (event.payload.worktreePath ?? thread.worktreePath) === thread.worktreePath
        ) {
          return thread;
        }
        return {
          ...thread,
          ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
          ...(event.payload.titleSource !== undefined
            ? { titleSource: event.payload.titleSource }
            : {}),
          ...(event.payload.titleState !== undefined
            ? { titleState: event.payload.titleState }
            : {}),
          ...(event.payload.titleRevision !== undefined
            ? { titleRevision: event.payload.titleRevision }
            : {}),
          ...(event.payload.titleUpdatedAt !== undefined
            ? { titleUpdatedAt: event.payload.titleUpdatedAt }
            : {}),
          ...(event.payload.titleRegeneration !== undefined
            ? { titleRegeneration: event.payload.titleRegeneration }
            : {}),
          ...(model !== thread.model ? { model } : {}),
          ...(!areUnknownEqual(modelSelection ?? null, thread.modelSelection ?? null)
            ? { modelSelection }
            : {}),
          ...(modelContextWindowTokens !== thread.modelContextWindowTokens
            ? { modelContextWindowTokens }
            : {}),
          ...(event.payload.branch !== undefined ? { branch: event.payload.branch } : {}),
          ...(event.payload.worktreePath !== undefined
            ? { worktreePath: event.payload.worktreePath }
            : {}),
          ...(pullRequests !== thread.pullRequests ? { pullRequests } : {}),
        };
      });
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.title-regeneration-started": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => ({
        ...thread,
        ...(event.payload.titleState ? { titleState: event.payload.titleState } : {}),
        titleRegeneration: event.payload.titleRegeneration,
      }));
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.title-regenerated": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => ({
        ...thread,
        title: event.payload.title,
        titleState: event.payload.titleState ?? null,
        titleSource: event.payload.titleSource,
        titleRevision: event.payload.titleRevision,
        titleUpdatedAt: event.payload.titleUpdatedAt,
        titleRegeneration: null,
      }));
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.title-regeneration-failed": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) =>
        thread.titleRegeneration?.requestId === event.payload.requestId
          ? { ...thread, titleRegeneration: null }
          : thread,
      );
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.title-regeneration-discarded":
      return state;

    case "thread.runtime-mode-set": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) =>
        thread.runtimeMode === event.payload.runtimeMode
          ? thread
          : { ...thread, runtimeMode: event.payload.runtimeMode },
      );
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.interaction-mode-set": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) =>
        thread.interactionMode === event.payload.interactionMode
          ? thread
          : { ...thread, interactionMode: event.payload.interactionMode },
      );
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.message-reasoning-tokens-added": {
      const detailGate = gateThreadDetailMutations(state, event.payload.threadId, event);
      if (!detailGate.applyDetailMutations) return detailGate.state;
      const threads = updateThread(detailGate.state.threads, event.payload.threadId, (thread) => {
        const messages = addMessageReasoningTokens(thread.messages, event.payload);
        return messages === thread.messages ? thread : { ...thread, messages };
      });
      return threads === detailGate.state.threads
        ? detailGate.state
        : { ...detailGate.state, threads };
    }

    case "thread.imported-messages-removed": {
      const { threadId, messageIds, estimatedContextTokens } = event.payload;
      if (detailEventIsCovered(state, threadId, event)) return state;
      const detailGate = gateThreadDetailMutations(state, threadId, event);
      const removed = new Set(messageIds);
      const threads = updateThread(detailGate.state.threads, threadId, (thread) => ({
        ...thread,
        messages: detailGate.applyDetailMutations
          ? thread.messages.filter((message) => !removed.has(message.id))
          : thread.messages,
        estimatedContextTokens,
        lastInteractionAt: event.occurredAt,
      }));
      return { ...detailGate.state, threads };
    }

    case "thread.message-sent": {
      const detailGate = gateThreadDetailMutations(state, event.payload.threadId, event);
      const threads = updateThread(detailGate.state.threads, event.payload.threadId, (thread) => {
        const existingMessage = thread.messages.find(
          (message) => message.id === event.payload.messageId,
        );
        const attachmentsForEstimate = mapMessageAttachmentsFromReadModel(
          event.payload.attachments,
          existingMessage?.attachments,
        );
        const nextMessageForEstimate: ChatMessage = {
          id: event.payload.messageId,
          role: event.payload.role,
          ...mergeMessageText(existingMessage, event.payload),
          ...(event.payload.reasoningText === undefined &&
          existingMessage?.reasoningText !== undefined
            ? { reasoningText: existingMessage.reasoningText }
            : {}),
          ...(event.payload.turnId !== null ? { turnId: event.payload.turnId } : {}),
          createdAt: existingMessage?.createdAt ?? event.payload.createdAt,
          streaming: event.payload.streaming,
          ...(event.payload.streaming ? {} : { completedAt: event.payload.updatedAt }),
          ...(attachmentsForEstimate?.length ? { attachments: attachmentsForEstimate } : {}),
        };
        const messages = detailGate.applyDetailMutations
          ? upsertMessage(
              thread.messages,
              event.payload,
              event.metadata.source === "agent-history-import",
              thread.latestTurn,
              thread.environmentId,
            )
          : thread.messages;
        const latestTurn = updateLatestTurnFromMessage(thread, event.payload);
        const nextMessage =
          messages.find((message) => message.id === event.payload.messageId) ??
          nextMessageForEstimate;
        const hasProviderTokenUsage = thread.session?.tokenUsageSource === "provider";
        const shouldRecomputeFromMessages =
          !hasProviderTokenUsage && thread.estimatedContextTokens === null;
        const nextEstimatedContextTokens = hasProviderTokenUsage
          ? thread.estimatedContextTokens
          : (event.metadata.importedHistoryEstimatedTokens ??
            (shouldRecomputeFromMessages && detailGate.applyDetailMutations
              ? roughTokenEstimateFromCharacters(totalMessageCharacters(messages))
              : estimateContextTokensAfterMessageUpdate({
                  previousEstimatedContextTokens: thread.estimatedContextTokens,
                  previousMessageCharacters: existingMessage
                    ? messageCharacters(existingMessage)
                    : 0,
                  nextMessageCharacters: messageCharacters(nextMessage),
                  fallbackTotalCharacters: detailGate.applyDetailMutations
                    ? totalMessageCharacters(messages)
                    : undefined,
                })));
        const nextSession = hasProviderTokenUsage
          ? thread.session
          : thread.session &&
              nextEstimatedContextTokens !== null &&
              (thread.session.tokenUsageSource !== "estimated" ||
                nextEstimatedContextTokens !== thread.estimatedContextTokens)
            ? { ...thread.session, tokenUsageSource: "estimated" as const }
            : thread.session;
        if (
          messages === thread.messages &&
          latestTurn === thread.latestTurn &&
          nextEstimatedContextTokens === thread.estimatedContextTokens &&
          nextSession === thread.session &&
          thread.lastInteractionAt === event.occurredAt
        ) {
          return thread;
        }
        return {
          ...thread,
          ...(messages !== thread.messages ? { messages } : {}),
          ...(latestTurn !== thread.latestTurn ? { latestTurn } : {}),
          ...(nextSession !== thread.session ? { session: nextSession } : {}),
          ...(nextEstimatedContextTokens !== thread.estimatedContextTokens
            ? { estimatedContextTokens: nextEstimatedContextTokens }
            : {}),
          lastInteractionAt: event.occurredAt,
        };
      });
      return threads === detailGate.state.threads
        ? detailGate.state
        : { ...detailGate.state, threads };
    }

    case "thread.turn-start-requested": {
      if (event.payload.model === undefined && event.payload.modelSelection === undefined) {
        return state;
      }
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => ({
        ...thread,
        ...(event.payload.model !== undefined ? { model: event.payload.model } : {}),
        ...(event.payload.modelSelection !== undefined
          ? { modelSelection: event.payload.modelSelection }
          : {}),
        updatedAt: event.occurredAt,
      }));
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.user-input-resolved":
      return {
        ...state,
        threads: state.threads.map((thread) =>
          thread.id === event.payload.threadId
            ? {
                ...thread,
                pendingUserInputs: projectPendingUserInputs(thread.pendingUserInputs ?? [], event),
              }
            : thread,
        ),
      };
    case "thread.conversation-revert-requested":
    case "thread.rewind-draft-resolved":
    case "thread.turn-steer-requested":
      return state;
    case "thread.turn-interrupt-requested": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => {
        const latestTurn =
          event.payload.turnId !== undefined &&
          (thread.latestTurn?.turnId === event.payload.turnId ||
            thread.session?.activeTurnId === event.payload.turnId)
            ? {
                turnId: event.payload.turnId,
                state: "interrupted" as const,
                requestedAt: thread.latestTurn?.requestedAt ?? event.payload.createdAt,
                startedAt: thread.latestTurn?.startedAt ?? event.payload.createdAt,
                completedAt: thread.latestTurn?.completedAt ?? event.payload.createdAt,
                assistantMessageId: thread.latestTurn?.assistantMessageId ?? null,
              }
            : thread.latestTurn;
        if (latestTurn === thread.latestTurn && thread.lastInteractionAt === event.occurredAt) {
          return thread;
        }
        return {
          ...thread,
          ...(latestTurn !== thread.latestTurn && latestTurn
            ? {
                latestTurn,
                messages: markTurnMessages(thread.messages, latestTurn.turnId, true),
              }
            : {}),
          lastInteractionAt: event.occurredAt,
        };
      });
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.approval-response-requested":
    case "thread.user-input-response-requested":
    case "thread.checkpoint-revert-requested":
    case "thread.session-stop-requested":
    case "thread.compact-requested": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) =>
        thread.lastInteractionAt === event.occurredAt
          ? thread
          : { ...thread, lastInteractionAt: event.occurredAt },
      );
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.reverted": {
      const detailGate = gateThreadDetailMutations(state, event.payload.threadId, event);
      const threads = updateThread(detailGate.state.threads, event.payload.threadId, (thread) => {
        const pendingUserInputs = projectPendingUserInputs(thread.pendingUserInputs ?? [], {
          ...event,
          payload: {
            ...event.payload,
            retainedTurnIds:
              event.payload.retainedTurnIds ??
              thread.turnDiffSummaries
                .filter(
                  (summary) =>
                    summary.checkpointTurnCount !== undefined &&
                    summary.checkpointTurnCount <= event.payload.turnCount,
                )
                .map((summary) => summary.turnId),
          },
        });
        if (!detailGate.applyDetailMutations) {
          const nextSession =
            thread.session?.tokenUsageSource === undefined
              ? thread.session
              : (() => {
                  const { tokenUsageSource: _tokenUsageSource, ...session } = thread.session;
                  return session;
                })();
          if (
            thread.estimatedContextTokens === null &&
            thread.estimatedThinkingTokens === null &&
            nextSession === thread.session &&
            pendingUserInputs.length === (thread.pendingUserInputs?.length ?? 0) &&
            thread.lastInteractionAt === event.occurredAt
          ) {
            return thread;
          }
          return {
            ...thread,
            pendingUserInputs,
            ...(nextSession !== thread.session ? { session: nextSession } : {}),
            estimatedContextTokens: null,
            estimatedThinkingTokens: null,
            lastInteractionAt: event.occurredAt,
          };
        }
        if (event.payload.removedTurnIds) {
          const removed = new Set(event.payload.removedTurnIds);
          return {
            ...thread,
            ...reconcileNativeHistoryProjection(
              thread,
              removed,
              new Set(event.payload.removedMessageIds ?? []),
            ),
            pendingUserInputs,
            turnDiffSummaries: retainNativeTurnRows(thread.turnDiffSummaries, removed),
            commandExecutions: retainNativeTurnRows(thread.commandExecutions, removed),
            estimatedThinkingTokens: null,
            session: thread.session
              ? (() => {
                  const { tokenUsageSource: _source, ...session } = thread.session;
                  return session;
                })()
              : null,
            lastInteractionAt: event.occurredAt,
          };
        }
        const explicitRetainedTurnIds =
          event.payload.retainedTurnIds && new Set(event.payload.retainedTurnIds);
        const turnDiffSummaries = thread.turnDiffSummaries
          .filter((summary) =>
            explicitRetainedTurnIds
              ? explicitRetainedTurnIds.has(summary.turnId)
              : summary.checkpointTurnCount !== undefined &&
                summary.checkpointTurnCount <= event.payload.turnCount,
          )
          .toSorted(
            (left, right) => (left.checkpointTurnCount ?? 0) - (right.checkpointTurnCount ?? 0),
          )
          .slice(-MAX_THREAD_CHECKPOINTS);
        const retainedTurnIds = new Set(
          event.payload.retainedTurnIds ?? turnDiffSummaries.map((summary) => summary.turnId),
        );
        const messages = retainThreadMessagesAfterRevert(
          thread.messages,
          retainedTurnIds,
          event.payload.turnCount,
          event.payload.retainedMessageIds,
        ).slice(-MAX_THREAD_MESSAGES);
        const proposedPlans = retainThreadProposedPlansAfterRevert(
          thread.proposedPlans,
          retainedTurnIds,
        ).slice(-MAX_THREAD_PROPOSED_PLANS);
        const commandExecutions = retainThreadCommandExecutionsAfterRevert(
          thread.commandExecutions,
          retainedTurnIds,
        );
        const activities = pendingActivityWindow(
          retainThreadActivitiesAfterRevert(thread.activities, retainedTurnIds),
          MAX_THREAD_ACTIVITIES,
        );
        const latestRetainedTurnId = event.payload.retainedTurnIds?.at(-1);
        const latestTurnSummary =
          (event.payload.retainedTurnIds
            ? turnDiffSummaries.find((summary) => summary.turnId === latestRetainedTurnId)
            : turnDiffSummaries.at(-1)) ?? null;
        const latestTurnStatus =
          latestTurnSummary?.status === "missing" || latestTurnSummary?.status === "error"
            ? latestTurnSummary.status
            : "ready";
        const latestTurn =
          latestTurnSummary === null
            ? null
            : {
                turnId: latestTurnSummary.turnId,
                state: checkpointStatusToLatestTurnState(latestTurnStatus),
                requestedAt: latestTurnSummary.completedAt,
                startedAt: latestTurnSummary.completedAt,
                completedAt: latestTurnSummary.completedAt,
                assistantMessageId: latestTurnSummary.assistantMessageId ?? null,
              };
        if (
          turnDiffSummaries === thread.turnDiffSummaries &&
          messages === thread.messages &&
          proposedPlans === thread.proposedPlans &&
          commandExecutions === thread.commandExecutions &&
          activities === thread.activities &&
          latestTurn === thread.latestTurn &&
          thread.estimatedContextTokens === null &&
          thread.tasks.length === 0 &&
          thread.tasksTurnId === null &&
          thread.tasksUpdatedAt === null &&
          !thread.tasksTracking &&
          thread.lastInteractionAt === event.occurredAt
        ) {
          return thread;
        }
        // Same rule as the server projector, using the same retained-turn
        // fallback as messages and activities.
        const revertedTasks = revertTaskToolState(
          { tasks: thread.tasks, tracking: thread.tasksTracking ?? null },
          retainedTurnIds,
        );
        return {
          ...thread,
          pendingUserInputs,
          turnDiffSummaries,
          messages,
          commandExecutions,
          proposedPlans,
          tasks: [...revertedTasks.tasks],
          tasksTurnId: null,
          tasksUpdatedAt: null,
          tasksTracking: revertedTasks.tracking,
          compaction: null,
          ...(thread.session?.tokenUsageSource !== undefined
            ? {
                session: (() => {
                  const { tokenUsageSource: _tokenUsageSource, ...session } = thread.session;
                  return session;
                })(),
              }
            : {}),
          estimatedContextTokens: null,
          estimatedThinkingTokens: null,
          activities,
          latestTurn,
          lastInteractionAt: event.occurredAt,
        };
      });
      return threads === detailGate.state.threads
        ? detailGate.state
        : { ...detailGate.state, threads };
    }

    case "thread.session-set": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => {
        const session = mapSessionFromReadModel(event.payload.session, thread.session);
        const nextEstimatedContextTokens =
          event.payload.session.estimatedContextTokens ?? thread.estimatedContextTokens;
        const nextEstimatedThinkingTokens =
          event.payload.session.estimatedThinkingTokens ?? thread.estimatedThinkingTokens;
        const nextModelContextWindowTokens =
          event.payload.session.modelContextWindowTokens ?? thread.modelContextWindowTokens;
        const latestTurn = projectLatestTurnSession(thread.latestTurn, event.payload);
        // Item finalization and turn settlement can arrive in either order.
        // Keep this evidence on historical rows when another turn starts.
        const unsuccessful = latestTurn?.state === "error" || latestTurn?.state === "interrupted";
        const repaired = latestTurn?.state === "completed" && thread.latestTurn?.state === "error";
        let messages = thread.messages;
        const { settledTurnId, settledTurnOutcome } = event.payload;
        if (latestTurn && latestTurn !== thread.latestTurn && (unsuccessful || repaired)) {
          messages = markTurnMessages(
            messages,
            latestTurn.turnId,
            unsuccessful,
            latestTurn.state === "error" ? (latestTurn.completedAt ?? undefined) : undefined,
          );
        } else if (
          settledTurnId &&
          settledTurnId !== latestTurn?.turnId &&
          !settledTurnOutcome &&
          event.payload.session.status === "ready"
        ) {
          // Same-generation completions can arrive after a newer turn has finished.
          const error = messages.find((m) => m.turnId === settledTurnId && m.turnErrorAt);
          if (
            error?.turnErrorAt &&
            canRepairErroredTurnFromSuccessfulSettlement(
              { turnId: settledTurnId, state: "error", completedAt: error.turnErrorAt },
              settledTurnId,
              event.payload.session.updatedAt,
            )
          )
            messages = markTurnMessages(messages, settledTurnId, false);
        }
        const error = visibleThreadSessionError(event.payload.threadId, event.payload.session);
        const pendingUserInputs = projectPendingUserInputs(thread.pendingUserInputs ?? [], event);
        if (
          pendingUserInputs.length === (thread.pendingUserInputs ?? []).length &&
          session === thread.session &&
          latestTurn === thread.latestTurn &&
          messages === thread.messages &&
          error === thread.error &&
          nextEstimatedContextTokens === thread.estimatedContextTokens &&
          nextEstimatedThinkingTokens === thread.estimatedThinkingTokens &&
          nextModelContextWindowTokens === thread.modelContextWindowTokens
        ) {
          return thread;
        }
        return {
          ...thread,
          ...(session !== thread.session ? { session } : {}),
          messages,
          pendingUserInputs,
          ...(latestTurn !== thread.latestTurn ? { latestTurn } : {}),
          ...(error !== thread.error ? { error } : {}),
          ...(nextEstimatedContextTokens !== thread.estimatedContextTokens
            ? { estimatedContextTokens: nextEstimatedContextTokens }
            : {}),
          ...(nextEstimatedThinkingTokens !== thread.estimatedThinkingTokens
            ? { estimatedThinkingTokens: nextEstimatedThinkingTokens }
            : {}),
          ...(nextModelContextWindowTokens !== thread.modelContextWindowTokens
            ? { modelContextWindowTokens: nextModelContextWindowTokens }
            : {}),
        };
      });
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.proposed-plan-upserted": {
      // Plans are detail entities: an older tail must not overwrite a newer
      // plan. Unlike turn diffs, a thread without loaded details still applies
      // upserts, because its plans came with the startup snapshot. While its
      // tail hydrates, the upsert is applied now and also buffered for replay
      // over the tail, so a failed or cancelled hydration does not lose it.
      const detailGate = gateThreadDetailMutations(state, event.payload.threadId, event);
      const applyPlan = !detailEventIsCovered(state, event.payload.threadId, event);
      const threads = updateThread(detailGate.state.threads, event.payload.threadId, (thread) => {
        const proposedPlans = applyPlan
          ? upsertProposedPlan(thread.proposedPlans, event.payload.proposedPlan)
          : thread.proposedPlans;
        if (
          proposedPlans === thread.proposedPlans &&
          thread.lastInteractionAt === event.occurredAt
        ) {
          return thread;
        }
        return {
          ...thread,
          ...(proposedPlans !== thread.proposedPlans ? { proposedPlans } : {}),
          lastInteractionAt: event.occurredAt,
        };
      });
      return threads === detailGate.state.threads
        ? detailGate.state
        : { ...detailGate.state, threads };
    }

    case "thread.turn-diff-completed": {
      const detailGate = gateThreadDetailMutations(state, event.payload.threadId, event);
      const threads = updateThread(detailGate.state.threads, event.payload.threadId, (thread) => {
        const assistantMessageId =
          resolveTurnAssistantMessage(thread.messages, event.payload.turnId)?.id ??
          (thread.latestTurn?.turnId === event.payload.turnId
            ? thread.latestTurn.assistantMessageId
            : null) ??
          event.payload.assistantMessageId;
        const turnDiffSummaries = detailGate.applyDetailMutations
          ? upsertTurnDiffSummary(thread.turnDiffSummaries, {
              ...event.payload,
              assistantMessageId,
            })
          : thread.turnDiffSummaries;
        if (turnDiffSummaries === null) {
          return thread;
        }
        const previousTurn = thread.latestTurn;
        if (previousTurn && previousTurn.turnId !== event.payload.turnId) {
          return turnDiffSummaries === thread.turnDiffSummaries
            ? thread
            : { ...thread, turnDiffSummaries };
        }
        const preserveTurn =
          previousTurn?.turnId === event.payload.turnId &&
          (previousTurn.state === "running" ||
            previousTurn.state === "interrupted" ||
            event.payload.status === "missing");
        const latestTurn = preserveTurn
          ? {
              ...previousTurn,
              assistantMessageId: assistantMessageId ?? previousTurn.assistantMessageId,
            }
          : ({
              turnId: event.payload.turnId,
              state: checkpointStatusToLatestTurnState(event.payload.status),
              requestedAt:
                previousTurn?.turnId === event.payload.turnId
                  ? previousTurn.requestedAt
                  : event.payload.completedAt,
              startedAt:
                previousTurn?.turnId === event.payload.turnId
                  ? (previousTurn.startedAt ?? event.payload.completedAt)
                  : event.payload.completedAt,
              completedAt: event.payload.completedAt,
              assistantMessageId,
            } satisfies NonNullable<Thread["latestTurn"]>);
        if (
          turnDiffSummaries === thread.turnDiffSummaries &&
          thread.latestTurn?.turnId === latestTurn.turnId &&
          thread.latestTurn?.state === latestTurn.state &&
          thread.latestTurn?.requestedAt === latestTurn.requestedAt &&
          thread.latestTurn?.startedAt === latestTurn.startedAt &&
          thread.latestTurn?.completedAt === latestTurn.completedAt &&
          thread.latestTurn?.assistantMessageId === latestTurn.assistantMessageId &&
          thread.lastInteractionAt === event.occurredAt
        ) {
          return thread;
        }
        return {
          ...thread,
          ...(turnDiffSummaries !== thread.turnDiffSummaries ? { turnDiffSummaries } : {}),
          // The checkpoint can repair the turn before the successful session settlement.
          ...(previousTurn?.state === "error" && latestTurn.state === "completed"
            ? { messages: markTurnMessages(thread.messages, latestTurn.turnId, false) }
            : {}),
          latestTurn,
          lastInteractionAt: event.occurredAt,
        };
      });
      return threads === detailGate.state.threads
        ? detailGate.state
        : { ...detailGate.state, threads };
    }

    case "thread.turn-processing-quiesced": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => {
        if (!thread.latestTurn || thread.latestTurn.turnId !== event.payload.turnId) return thread;
        if (thread.latestTurn.processingQuiescedAt === event.payload.processingQuiescedAt) {
          return thread;
        }
        return {
          ...thread,
          latestTurn: {
            ...thread.latestTurn,
            processingQuiescedAt: event.payload.processingQuiescedAt,
          },
        };
      });
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.activity-appended": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => {
        const activities = detailEventIsCovered(state, event.payload.threadId, event)
          ? thread.activities
          : upsertActivity(thread.activities, event.payload.activity);
        // The live reasoning status must not reorder threads or mark them unread.
        const lastInteractionAt =
          event.payload.activity.kind === REASONING_STATUS_ACTIVITY_KIND
            ? thread.lastInteractionAt
            : event.occurredAt;
        if (activities === thread.activities && thread.lastInteractionAt === lastInteractionAt) {
          return thread;
        }
        return {
          ...thread,
          ...(activities !== thread.activities ? { activities } : {}),
          pendingUserInputs: projectPendingUserInputs(thread.pendingUserInputs ?? [], event),
          lastInteractionAt,
        };
      });
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.tasks.updated": {
      const detailGate = gateThreadDetailMutations(state, event.payload.threadId, event);
      const threads = updateThread(detailGate.state.threads, event.payload.threadId, (thread) => {
        const tasks = detailGate.applyDetailMutations
          ? mergeTasks(thread.tasks, event.payload.tasks)
          : thread.tasks;
        const tasksTracking =
          detailGate.applyDetailMutations && event.payload.tracking !== undefined
            ? event.payload.tracking
            : thread.tasksTracking;
        if (
          tasks === thread.tasks &&
          tasksTracking === thread.tasksTracking &&
          (!detailGate.applyDetailMutations || thread.tasksTurnId === event.payload.turnId) &&
          (!detailGate.applyDetailMutations || thread.tasksUpdatedAt === event.payload.updatedAt) &&
          thread.lastInteractionAt === event.payload.updatedAt
        ) {
          return thread;
        }
        return {
          ...thread,
          ...(tasks !== thread.tasks ? { tasks } : {}),
          ...(tasksTracking !== thread.tasksTracking ? { tasksTracking } : {}),
          ...(detailGate.applyDetailMutations && thread.tasksTurnId !== event.payload.turnId
            ? { tasksTurnId: event.payload.turnId }
            : {}),
          ...(detailGate.applyDetailMutations && thread.tasksUpdatedAt !== event.payload.updatedAt
            ? { tasksUpdatedAt: event.payload.updatedAt }
            : {}),
          lastInteractionAt: event.payload.updatedAt,
        };
      });
      return threads === detailGate.state.threads
        ? detailGate.state
        : { ...detailGate.state, threads };
    }

    case "thread.compacted": {
      const threads = updateThread(state.threads, event.payload.threadId, (thread) => {
        const nextEstimatedContextTokens =
          event.payload.compaction?.estimatedTokens ?? thread.estimatedContextTokens;
        const nextSession =
          thread.session && thread.session.tokenUsageSource !== "estimated"
            ? { ...thread.session, tokenUsageSource: "estimated" as const }
            : thread.session;
        if (
          thread.lastInteractionAt === event.occurredAt &&
          nextEstimatedContextTokens === thread.estimatedContextTokens &&
          nextSession === thread.session
        ) {
          return thread;
        }
        return {
          ...thread,
          compaction: event.payload.compaction,
          ...(nextEstimatedContextTokens !== thread.estimatedContextTokens
            ? { estimatedContextTokens: nextEstimatedContextTokens }
            : {}),
          ...(nextSession !== thread.session ? { session: nextSession } : {}),
          lastInteractionAt: event.occurredAt,
        };
      });
      return threads === state.threads ? state : { ...state, threads };
    }

    case "thread.session-notes-recorded": {
      const detailGate = gateThreadDetailMutations(state, event.payload.threadId, event);
      if (!detailGate.applyDetailMutations) {
        return detailGate.state;
      }
      const threads = updateThread(detailGate.state.threads, event.payload.threadId, (thread) => {
        const sessionNotes = mapThreadSessionNotes(event.payload.sessionNotes, thread.sessionNotes);
        return sessionNotes === thread.sessionNotes ? thread : { ...thread, sessionNotes };
      });
      return threads === detailGate.state.threads
        ? detailGate.state
        : { ...detailGate.state, threads };
    }

    case "thread.command-execution-recorded": {
      const detailGate = gateThreadDetailMutations(state, event.payload.threadId, event);
      if (!detailGate.applyDetailMutations) {
        return detailGate.state;
      }
      const threads = updateThread(detailGate.state.threads, event.payload.threadId, (thread) => {
        const commandExecutions = upsertCommandExecution(thread.commandExecutions, event);
        return commandExecutions === thread.commandExecutions
          ? thread
          : { ...thread, commandExecutions };
      });
      return threads === detailGate.state.threads
        ? detailGate.state
        : { ...detailGate.state, threads };
    }

    case "thread.command-execution-output-appended":
    case "thread.command-execution-output-reconciled":
    case "thread.file-change-recorded":
    case "thread.usage-recorded":
      return state;
  }

  const exhaustiveEvent: never = event;
  void exhaustiveEvent;
  return state;
}
import { mergeMessageText } from "@t3tools/shared/messageMerge";
