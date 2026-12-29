import { registerBrowserResourceReader } from "./lib/performanceCounters";
import {
  withHistoryCoverage,
  canHydrateThreadTail,
  tailEntityKeys,
  type ThreadDetailCoverage,
} from "./orchestration/detailCoverage";
import type { OrchestrationStartupSnapshot } from "@t3tools/contracts";
import { resolveProjectModel } from "./orchestrationState";
import { Fragment, type ReactNode, createElement, useEffect } from "react";
import {
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationThreadHistoryPage,
  type OrchestrationReadModel,
  type OrchestrationThreadTailDetails,
  type ProjectSkill,
  type RewindDraft,
  type ThreadReference,
  type ThreadSessionNotes,
} from "@t3tools/contracts";
import { create } from "zustand";
import {
  type ChatMessage,
  type CodeReviewWorkflow,
  type InvestigationWorkflow,
  type PlanningWorkflow,
  type Project,
  type Thread,
  type ThreadHistoryState,
  type TurnDiffSummary,
} from "./types";
import { Debouncer } from "@tanstack/react-pacer";
import { applyDomainEvent, createDomainEventBatch, taskItemsEqual } from "./applyDomainEvent";
import {
  areUnknownEqual,
  arraysShallowEqual,
  mapMessageAttachmentsFromReadModel,
  mapSessionFromReadModel,
  resolveThreadModel,
} from "./orchestrationState";
import { visibleThreadSessionError } from "./threadErrorDismissals";
import { createEmptyThreadHistoryState, ensureThreadHistoryState } from "./lib/threadHistory";

// ── State ────────────────────────────────────────────────────────────

export interface AppState {
  environmentSequences?: Readonly<Record<string, number>> | undefined;
  environmentSnapshots?: Readonly<Record<string, number>> | undefined;
  projects: Project[];
  threads: Thread[];
  planningWorkflows: PlanningWorkflow[];
  codeReviewWorkflows: CodeReviewWorkflow[];
  investigationWorkflows: InvestigationWorkflow[];
  threadsHydrated: boolean;
  lastAppliedSequence: number;
  backendGeneration?: number | undefined;
  backendIncarnation?: string | undefined;
  detailCoverageByThreadId?: ReadonlyMap<ThreadId, ThreadDetailCoverage>;
  pinRevision?: number;
  detailEventBufferByThreadId: Map<ThreadId, ThreadDetailEventBuffer>;
  /**
   * Per-thread flag for whether the "Changed files" directory tree is expanded
   * in the messages timeline. Defaults to `true` (expanded) when an entry is
   * missing, so the persisted payload only needs to record explicit `false`s.
   */
  changedFilesExpandedByThreadId: Record<ThreadId, boolean>;
  /**
   * Read order for rewind drafts. Startup snapshots and `getRewindDrafts`
   * both write drafts, and their responses can land out of order; each read
   * takes a ticket when it starts so an older read never overwrites a newer
   * one. Missing means no ticketed read has landed yet.
   */
  rewindDraftReads?: RewindDraftReadState | undefined;
}

export interface RewindDraftReadState {
  /** Ticket of the newest startup snapshot whose drafts were applied. */
  readonly snapshotTicket: number;
  /** Tickets of `getRewindDrafts` reads newer than `snapshotTicket`. */
  readonly ticketByThreadId: Readonly<Record<string, number>>;
}

let lastRewindDraftReadTicket = 0;

/** Takes a ticket for a draft read; call it before sending the request. */
export function nextRewindDraftReadTicket(): number {
  lastRewindDraftReadTicket += 1;
  return lastRewindDraftReadTicket;
}

const PERSISTED_STATE_KEY = "t3code:renderer-state:v8";
const MAX_VISITED_COMPLETION_CLOCK_SKEW_MS = 60_000;
const LEGACY_PERSISTED_STATE_KEYS = [
  "t3code:renderer-state:v7",
  "t3code:renderer-state:v6",
  "t3code:renderer-state:v5",
  "t3code:renderer-state:v4",
  "t3code:renderer-state:v3",
  "codething:renderer-state:v4",
  "codething:renderer-state:v3",
  "codething:renderer-state:v2",
  "codething:renderer-state:v1",
] as const;

function createInitialState(): AppState {
  return {
    projects: [],
    threads: [],
    planningWorkflows: [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
    threadsHydrated: false,
    lastAppliedSequence: 0,
    detailCoverageByThreadId: new Map(),
    rewindDraftReads: undefined,
    pinRevision: 0,
    detailEventBufferByThreadId: new Map(),
    changedFilesExpandedByThreadId: { ...persistedChangedFilesExpandedByThreadId },
  };
}

/** Reuse the normal reducers with one environment's entities and sequence at a time. */
export function updateEnvironment(
  state: AppState,
  environmentId: string,
  reducer: (scoped: AppState) => AppState,
): AppState {
  const local = environmentId === "local";
  if (local && !state.environmentSequences) return reducer(state);
  const belongs = (row: { environmentId?: string }) =>
    (row.environmentId ?? "local") === environmentId;
  const otherProjects = state.projects.filter((row) => !belongs(row));
  const otherThreads = state.threads.filter((row) => !belongs(row));
  const projects = state.projects.filter(belongs);
  const threads = state.threads.filter(belongs);
  const ownedThreads = new Set(threads.map((row) => row.id));
  const scopedEntries = <Value>(entries: ReadonlyMap<ThreadId, Value> | undefined) =>
    new Map([...(entries ?? [])].filter(([id]) => ownedThreads.has(id)));
  const scoped = {
    ...state,
    projects,
    threads,
    detailEventBufferByThreadId: scopedEntries(state.detailEventBufferByThreadId),
    detailCoverageByThreadId: scopedEntries(state.detailCoverageByThreadId),
    lastAppliedSequence: local
      ? state.lastAppliedSequence
      : (state.environmentSequences?.[environmentId] ?? 0),
    ...(!local
      ? { planningWorkflows: [], codeReviewWorkflows: [], investigationWorkflows: [] }
      : {}),
  };
  const next = reducer(scoped);
  if (next === scoped) return state;
  const occupiedProjects = new Set(otherProjects.map((row) => row.id));
  const occupiedThreads = new Set(otherThreads.map((row) => row.id));
  const nextProjects = local
    ? next.projects
    : next.projects
        .filter((row) => !occupiedProjects.has(row.id))
        .map((row) => (row.environmentId === environmentId ? row : { ...row, environmentId }));
  const projectIds = new Set(nextProjects.map((row) => row.id));
  const nextThreads = local
    ? next.threads
    : next.threads
        .filter((row) => !occupiedThreads.has(row.id) && projectIds.has(row.projectId))
        .map((row) => (row.environmentId === environmentId ? row : { ...row, environmentId }));
  const nextThreadIds = new Set(nextThreads.map((row) => row.id));
  const mergeRows = <Row extends { id: string }>(
    previous: Row[],
    owned: Row[],
    foreign: Row[],
  ): Row[] => {
    const byId = new Map([...foreign, ...owned].map((row) => [row.id, row]));
    const ordered = previous.flatMap((row) => {
      const current = byId.get(row.id);
      byId.delete(row.id);
      return current ? [current] : [];
    });
    ordered.push(...byId.values());
    return ordered.length === previous.length && ordered.every((row, i) => row === previous[i])
      ? previous
      : ordered;
  };
  const mergeEntries = <Value>(
    previous: ReadonlyMap<ThreadId, Value> | undefined,
    incoming: ReadonlyMap<ThreadId, Value> | undefined,
  ) => {
    const merged = new Map([
      ...[...(previous ?? [])].filter(([id]) => occupiedThreads.has(id) && !nextThreadIds.has(id)),
      ...[...(incoming ?? [])].filter(([id]) => nextThreadIds.has(id)),
    ]);
    return previous &&
      previous.size === merged.size &&
      [...merged].every(([id, value]) => previous.get(id) === value)
      ? previous
      : merged;
  };
  const mergedBuffers = mergeEntries(
    state.detailEventBufferByThreadId,
    next.detailEventBufferByThreadId,
  );
  const scopedDetails = {
    detailEventBufferByThreadId:
      mergedBuffers === state.detailEventBufferByThreadId
        ? state.detailEventBufferByThreadId
        : new Map(mergedBuffers),
    detailCoverageByThreadId: mergeEntries(
      state.detailCoverageByThreadId,
      next.detailCoverageByThreadId,
    ),
  };
  if (local) {
    return {
      ...next,
      ...scopedDetails,
      projects: mergeRows(
        state.projects,
        nextProjects,
        otherProjects.filter((row) => !projectIds.has(row.id)),
      ),
      threads: mergeRows(
        state.threads,
        nextThreads,
        otherThreads.filter((row) => !nextThreadIds.has(row.id) && !projectIds.has(row.projectId)),
      ),
    };
  }
  return {
    ...state,
    ...scopedDetails,
    projects: mergeRows(state.projects, nextProjects, otherProjects),
    threads: mergeRows(state.threads, nextThreads, otherThreads),
    environmentSequences: {
      ...state.environmentSequences,
      [environmentId]: next.lastAppliedSequence,
    },
  };
}

const persistedExpandedProjectCwds = new Set<string>();
const persistedCollapsedProjectCwds = new Set<string>();
const persistedProjectOrderCwds: string[] = [];
const persistedChangedFilesExpandedByThreadId: Record<string, boolean> = {};
const persistedLastVisitedAtByThreadId = new Map<string, string>();
let persistedProjectStateUsesLegacyShape = false;

interface ThreadDetailEventBuffer {
  readonly bytes?: number;
  readonly overflowSequence?: number | undefined;
  readonly events: ReadonlyArray<OrchestrationEvent>;
  readonly retainers: number;
}

// ── Persist helpers ──────────────────────────────────────────────────

function readPersistedState(): AppState {
  if (typeof window === "undefined") return createInitialState();
  try {
    const raw = window.localStorage.getItem(PERSISTED_STATE_KEY);
    if (!raw) return createInitialState();
    const parsed = JSON.parse(raw) as {
      collapsedProjectCwds?: string[];
      expandedProjectCwds?: string[];
      projectOrderCwds?: string[];
      changedFilesExpandedByThreadId?: Record<string, boolean>;
      lastVisitedAtByThreadId?: Record<string, unknown>;
    };
    persistedLastVisitedAtByThreadId.clear();
    if (parsed.lastVisitedAtByThreadId && typeof parsed.lastVisitedAtByThreadId === "object") {
      for (const [threadId, at] of Object.entries(parsed.lastVisitedAtByThreadId)) {
        if (threadId && typeof at === "string" && Number.isFinite(Date.parse(at))) {
          persistedLastVisitedAtByThreadId.set(threadId, at);
        }
      }
    }
    persistedCollapsedProjectCwds.clear();
    persistedExpandedProjectCwds.clear();
    persistedProjectOrderCwds.length = 0;
    persistedProjectStateUsesLegacyShape = !Array.isArray(parsed.collapsedProjectCwds);
    for (const key of Object.keys(persistedChangedFilesExpandedByThreadId)) {
      delete persistedChangedFilesExpandedByThreadId[key];
    }
    for (const cwd of parsed.collapsedProjectCwds ?? []) {
      if (typeof cwd === "string" && cwd.length > 0) {
        persistedCollapsedProjectCwds.add(cwd);
      }
    }
    for (const cwd of parsed.expandedProjectCwds ?? []) {
      if (typeof cwd === "string" && cwd.length > 0) {
        persistedExpandedProjectCwds.add(cwd);
      }
    }
    for (const cwd of parsed.projectOrderCwds ?? []) {
      if (typeof cwd === "string" && cwd.length > 0 && !persistedProjectOrderCwds.includes(cwd)) {
        persistedProjectOrderCwds.push(cwd);
      }
    }
    const persistedChangedFiles = parsed.changedFilesExpandedByThreadId;
    if (persistedChangedFiles && typeof persistedChangedFiles === "object") {
      for (const [threadId, expanded] of Object.entries(persistedChangedFiles)) {
        if (typeof threadId === "string" && threadId.length > 0 && expanded === false) {
          persistedChangedFilesExpandedByThreadId[threadId] = false;
        }
      }
    }
    return createInitialState();
  } catch {
    return createInitialState();
  }
}

let legacyKeysCleanedUp = false;

export function persistState(state: AppState): void {
  if (typeof window === "undefined") return;
  try {
    const changedFilesExpandedByThreadId: Record<string, boolean> = {};
    for (const [threadId, expanded] of Object.entries(state.changedFilesExpandedByThreadId)) {
      // Default is expanded; only record explicit collapse to keep the payload small.
      if (expanded === false) {
        changedFilesExpandedByThreadId[threadId] = false;
      }
    }
    // Startup renders before the authoritative snapshot arrives. Preserve loaded
    // receipts until then; once hydrated, deleted threads are naturally pruned.
    const lastVisitedAtByThreadId = state.threadsHydrated
      ? new Map<string, string>()
      : new Map(persistedLastVisitedAtByThreadId);
    for (const thread of state.threads) {
      if (thread.lastVisitedAt && Number.isFinite(Date.parse(thread.lastVisitedAt))) {
        lastVisitedAtByThreadId.set(thread.id, thread.lastVisitedAt);
      }
    }
    window.localStorage.setItem(
      PERSISTED_STATE_KEY,
      JSON.stringify({
        expandedProjectCwds: state.projects
          .filter((project) => project.expanded)
          .map((project) => project.cwd),
        collapsedProjectCwds: state.projects
          .filter((project) => !project.expanded)
          .map((project) => project.cwd),
        projectOrderCwds: state.projects.map((project) => project.cwd),
        changedFilesExpandedByThreadId,
        lastVisitedAtByThreadId: Object.fromEntries(lastVisitedAtByThreadId),
      }),
    );
    persistedLastVisitedAtByThreadId.clear();
    for (const [threadId, at] of lastVisitedAtByThreadId)
      persistedLastVisitedAtByThreadId.set(threadId, at);
    if (!legacyKeysCleanedUp) {
      legacyKeysCleanedUp = true;
      for (const legacyKey of LEGACY_PERSISTED_STATE_KEYS) {
        window.localStorage.removeItem(legacyKey);
      }
    }
  } catch {
    // Ignore quota/storage errors to avoid breaking chat UX.
  }
}
const debouncedPersistState = new Debouncer(persistState, { wait: 500 });

/** Explicit read actions persist independently of the streaming-state subscription. */
function persistReadStateChange(previous: AppState, next: AppState): AppState {
  if (next !== previous) {
    // Backend-incarnation resets discard thread data. Keep local read receipts
    // available for rehydration even before the debounced write reaches storage.
    for (const thread of next.threads) {
      if (thread.lastVisitedAt)
        persistedLastVisitedAtByThreadId.set(thread.id, thread.lastVisitedAt);
    }
    debouncedPersistState.maybeExecute(next);
  }
  return next;
}

// ── Pure helpers ──────────────────────────────────────────────────────

function updateThread(
  threads: Thread[],
  threadId: ThreadId,
  updater: (t: Thread) => Thread,
): Thread[] {
  let changed = false;
  const next = threads.map((t) => {
    if (t.id !== threadId) return t;
    const updated = updater(t);
    if (updated !== t) changed = true;
    return updated;
  });
  return changed ? next : threads;
}

function mapProjectsFromReadModel(
  incoming: OrchestrationReadModel["projects"],
  previous: Project[],
): Project[] {
  const previousById = new Map(previous.map((project) => [project.id, project] as const));
  const previousByCwd = new Map(previous.map((project) => [project.cwd, project] as const));
  const previousOrderById = new Map(previous.map((project, index) => [project.id, index] as const));
  const previousOrderByCwd = new Map(
    previous.map((project, index) => [project.cwd, index] as const),
  );
  const persistedOrderByCwd = new Map(
    persistedProjectOrderCwds.map((cwd, index) => [cwd, index] as const),
  );
  const usePersistedOrder = previous.length === 0;

  const mappedProjects = incoming.map((project) => {
    const existing = previousById.get(project.id) ?? previousByCwd.get(project.workspaceRoot);
    const skills = mapProjectSkillsFromReadModel(project.skills ?? [], existing?.skills);
    const persistedExpanded = persistedExpandedProjectCwds.has(project.workspaceRoot);
    const persistedCollapsed = persistedCollapsedProjectCwds.has(project.workspaceRoot);
    return {
      id: project.id,
      kind: project.kind,
      name: project.title,
      defaultModel: project.defaultModel,
      defaultModelSelection: project.defaultModelSelection,
      cwd: project.workspaceRoot,
      model:
        existing?.model ||
        resolveProjectModel(project.defaultModel, project.defaultModelSelection?.instanceId),
      createdAt: project.createdAt,
      defaultEnvMode: project.defaultEnvMode ?? null,
      pinned: project.pinned ?? false,
      archived: project.archived ?? false,
      icon: project.icon ?? null,
      expanded:
        existing?.expanded ??
        (persistedExpanded
          ? true
          : persistedCollapsed
            ? false
            : persistedProjectStateUsesLegacyShape && persistedExpandedProjectCwds.size > 0
              ? false
              : true),
      scripts: project.scripts.map((script) => ({ ...script })),
      memories: (project.memories ?? []).filter((memory) => memory.deletedAt === null),
      skills,
    } satisfies Project;
  });

  return mappedProjects
    .map((project, incomingIndex) => {
      const previousIndex =
        previousOrderById.get(project.id) ?? previousOrderByCwd.get(project.cwd);
      const persistedIndex = usePersistedOrder ? persistedOrderByCwd.get(project.cwd) : undefined;
      const orderIndex =
        previousIndex ??
        persistedIndex ??
        (usePersistedOrder ? persistedProjectOrderCwds.length : previous.length) + incomingIndex;
      return { project, incomingIndex, orderIndex };
    })
    .toSorted((a, b) => {
      const byOrder = a.orderIndex - b.orderIndex;
      if (byOrder !== 0) return byOrder;
      return a.incomingIndex - b.incomingIndex;
    })
    .map((entry) => entry.project);
}

function mapMessagesFromReadModel(
  incoming: OrchestrationReadModel["threads"][number]["messages"],
  previous: Thread["messages"],
  environmentId?: string,
): Thread["messages"] {
  const previousById = new Map(previous.map((message) => [message.id, message] as const));
  let reusedAll = incoming.length === previous.length;

  const next = incoming.map((message) => {
    const existing = previousById.get(message.id);
    const attachments = mapMessageAttachmentsFromReadModel(
      message.attachments,
      existing?.attachments,
      environmentId,
    );
    const completedAt = message.streaming ? undefined : message.updatedAt;
    if (
      existing &&
      existing.role === message.role &&
      existing.text === message.text &&
      existing.authorship === message.authorship &&
      existing.unsuccessfulTurn === message.unsuccessfulTurn &&
      existing.reasoningText === message.reasoningText &&
      existing.reasoningTokens === message.reasoningTokens &&
      existing.reasoningTokensEstimated === message.reasoningTokensEstimated &&
      areUnknownEqual(existing.skillCall, message.skillCall) &&
      (existing.turnId ?? null) === message.turnId &&
      existing.createdAt === message.createdAt &&
      existing.streaming === message.streaming &&
      existing.completedAt === completedAt &&
      existing.attachments === attachments
    ) {
      return existing;
    }
    reusedAll = false;
    return {
      id: message.id,
      role: message.role,
      text: message.text,
      ...(message.authorship !== undefined ? { authorship: message.authorship } : {}),
      ...(message.unsuccessfulTurn ? { unsuccessfulTurn: true } : {}),
      // The tail marks both errors and interruptions as unsuccessful. Only a known
      // error on this same reply can be repaired by a late successful settlement.
      ...(message.unsuccessfulTurn &&
      message.role === "assistant" &&
      existing?.turnErrorAt &&
      existing.turnId === message.turnId
        ? { turnErrorAt: existing.turnErrorAt }
        : {}),
      ...(message.reasoningText !== undefined ? { reasoningText: message.reasoningText } : {}),
      ...(message.reasoningTokens !== undefined
        ? { reasoningTokens: message.reasoningTokens }
        : {}),
      ...(message.reasoningTokensEstimated !== undefined
        ? { reasoningTokensEstimated: message.reasoningTokensEstimated }
        : {}),
      ...(message.skillCall !== undefined ? { skillCall: message.skillCall } : {}),
      ...(message.turnId !== null ? { turnId: message.turnId } : {}),
      createdAt: message.createdAt,
      streaming: message.streaming,
      ...(completedAt ? { completedAt } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    } satisfies ChatMessage;
  });

  return reusedAll && arraysShallowEqual(next, previous) ? previous : next;
}

function mapProposedPlansFromReadModel(
  incoming: OrchestrationReadModel["threads"][number]["proposedPlans"],
  previous: Thread["proposedPlans"],
): Thread["proposedPlans"] {
  const previousById = new Map(previous.map((plan) => [plan.id, plan] as const));
  let reusedAll = incoming.length === previous.length;

  const next = incoming.map((proposedPlan) => {
    const existing = previousById.get(proposedPlan.id);
    if (
      existing &&
      existing.turnId === proposedPlan.turnId &&
      existing.planMarkdown === proposedPlan.planMarkdown &&
      existing.implementedAt === proposedPlan.implementedAt &&
      existing.implementationThreadId === proposedPlan.implementationThreadId &&
      existing.createdAt === proposedPlan.createdAt &&
      existing.updatedAt === proposedPlan.updatedAt
    ) {
      return existing;
    }
    reusedAll = false;
    return {
      id: proposedPlan.id,
      turnId: proposedPlan.turnId,
      planMarkdown: proposedPlan.planMarkdown,
      implementedAt: proposedPlan.implementedAt,
      implementationThreadId: proposedPlan.implementationThreadId,
      createdAt: proposedPlan.createdAt,
      updatedAt: proposedPlan.updatedAt,
    };
  });

  return reusedAll && arraysShallowEqual(next, previous) ? previous : next;
}

function mapCheckpointFilesFromReadModel(
  incoming: OrchestrationReadModel["threads"][number]["checkpoints"][number]["files"],
  previous: TurnDiffSummary["files"],
): TurnDiffSummary["files"] {
  if (
    incoming.length === previous.length &&
    incoming.every((file, index) => {
      const existing = previous[index];
      return (
        existing !== undefined &&
        existing.path === file.path &&
        existing.kind === file.kind &&
        existing.additions === file.additions &&
        existing.deletions === file.deletions
      );
    })
  ) {
    return previous;
  }

  return incoming.map((file) => ({ ...file }));
}

function mapTurnDiffSummariesFromReadModel(
  incoming: OrchestrationReadModel["threads"][number]["checkpoints"],
  previous: Thread["turnDiffSummaries"],
): Thread["turnDiffSummaries"] {
  const previousByTurnId = new Map(previous.map((summary) => [summary.turnId, summary] as const));
  let reusedAll = incoming.length === previous.length;

  const next = incoming.map((checkpoint) => {
    const existing = previousByTurnId.get(checkpoint.turnId);
    const files = mapCheckpointFilesFromReadModel(checkpoint.files, existing?.files ?? []);
    if (
      existing &&
      existing.completedAt === checkpoint.completedAt &&
      existing.status === checkpoint.status &&
      existing.assistantMessageId === (checkpoint.assistantMessageId ?? undefined) &&
      existing.checkpointTurnCount === checkpoint.checkpointTurnCount &&
      existing.checkpointOverlappedAt === checkpoint.checkpointOverlappedAt &&
      existing.checkpointRef === checkpoint.checkpointRef &&
      existing.files === files
    ) {
      return existing;
    }
    reusedAll = false;
    return {
      turnId: checkpoint.turnId,
      completedAt: checkpoint.completedAt,
      status: checkpoint.status,
      assistantMessageId: checkpoint.assistantMessageId ?? undefined,
      checkpointTurnCount: checkpoint.checkpointTurnCount,
      checkpointOverlappedAt: checkpoint.checkpointOverlappedAt,
      checkpointRef: checkpoint.checkpointRef,
      files,
    };
  });

  return reusedAll && arraysShallowEqual(next, previous) ? previous : next;
}

function mapActivitiesFromReadModel(
  incoming: OrchestrationReadModel["threads"][number]["activities"],
  previous: Thread["activities"],
): Thread["activities"] {
  const previousById = new Map(previous.map((activity) => [activity.id, activity] as const));
  let reusedAll = incoming.length === previous.length;

  const next = incoming.map((activity) => {
    const existing = previousById.get(activity.id);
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
      return existing;
    }
    reusedAll = false;
    return { ...activity };
  });

  return reusedAll && arraysShallowEqual(next, previous) ? previous : next;
}

function mapCommandExecutionsFromReadModel(
  incoming: OrchestrationThreadTailDetails["commandExecutions"],
  previous: Thread["commandExecutions"],
): Thread["commandExecutions"] {
  const previousById = new Map(previous.map((execution) => [execution.id, execution] as const));
  let reusedAll = incoming.length === previous.length;

  const next = incoming.map((execution) => {
    const existing = previousById.get(execution.id);
    if (
      existing &&
      existing.turnId === execution.turnId &&
      existing.providerItemId === execution.providerItemId &&
      existing.command === execution.command &&
      (existing.cwd ?? undefined) === execution.cwd &&
      existing.title === execution.title &&
      existing.status === execution.status &&
      existing.detail === execution.detail &&
      existing.exitCode === execution.exitCode &&
      existing.startedAt === execution.startedAt &&
      existing.completedAt === execution.completedAt &&
      existing.updatedAt === execution.updatedAt &&
      existing.startedSequence === execution.startedSequence &&
      existing.lastUpdatedSequence === execution.lastUpdatedSequence
    ) {
      return existing;
    }
    reusedAll = false;
    return execution.cwd !== undefined ? { ...execution } : { ...execution, cwd: undefined };
  });

  return reusedAll && arraysShallowEqual(next, previous) ? previous : next;
}

function mapTasksFromReadModel(
  incoming: OrchestrationReadModel["threads"][number]["tasks"],
  previous: Thread["tasks"],
): Thread["tasks"] {
  const previousById = new Map(previous.map((task) => [task.id, task] as const));
  let reusedAll = incoming.length === previous.length;

  const next = incoming.map((task) => {
    const existing = previousById.get(task.id);
    if (existing && taskItemsEqual(existing, task)) {
      return existing;
    }
    reusedAll = false;
    return { ...task };
  });

  return reusedAll && arraysShallowEqual(next, previous) ? previous : next;
}

function mapProjectSkillsFromReadModel(
  incoming: ReadonlyArray<ProjectSkill>,
  previous: Project["skills"] | undefined,
): ProjectSkill[] {
  if (
    previous &&
    incoming.length === previous.length &&
    incoming.every((skill, index) => areUnknownEqual(skill, previous[index]))
  ) {
    return previous;
  }
  return incoming.map((skill) => ({
    ...skill,
    allowedTools: [...skill.allowedTools],
    paths: [...skill.paths],
  }));
}

function mapThreadSessionNotesFromReadModel(
  incoming: ThreadSessionNotes | null | undefined,
  previous: Thread["sessionNotes"],
): Thread["sessionNotes"] {
  if (incoming === null || incoming === undefined) {
    return null;
  }
  if (previous && areUnknownEqual(previous, incoming)) {
    return previous;
  }
  return { ...incoming };
}

function mapThreadReferencesFromReadModel(
  incoming: ReadonlyArray<ThreadReference> | undefined,
  previous: Thread["threadReferences"],
): ThreadReference[] {
  const nextIncoming = incoming ?? [];
  if (
    previous &&
    nextIncoming.length === previous.length &&
    nextIncoming.every((reference, index) => areUnknownEqual(reference, previous[index]))
  ) {
    return previous;
  }
  return nextIncoming.map((reference) => ({
    threadId: reference.threadId,
    relation: reference.relation,
    createdAt: reference.createdAt,
  }));
}

function mapLatestTurnFromReadModel(
  incoming: OrchestrationReadModel["threads"][number]["latestTurn"],
  previous: Thread["latestTurn"] | null | undefined,
): Thread["latestTurn"] | null {
  if (!incoming) {
    return null;
  }

  if (
    previous &&
    previous.turnId === incoming.turnId &&
    previous.state === incoming.state &&
    previous.requestedAt === incoming.requestedAt &&
    previous.startedAt === incoming.startedAt &&
    previous.completedAt === incoming.completedAt &&
    previous.assistantMessageId === incoming.assistantMessageId
  ) {
    return previous;
  }

  return incoming;
}

type ReadModelThread = OrchestrationReadModel["threads"][number];
type ThreadTailSource = {
  readonly messages: OrchestrationThreadTailDetails["messages"];
  readonly checkpoints: OrchestrationThreadTailDetails["checkpoints"];
  readonly activities: OrchestrationThreadTailDetails["activities"];
  readonly commandExecutions: OrchestrationThreadTailDetails["commandExecutions"];
  readonly tasks: OrchestrationThreadTailDetails["tasks"];
  readonly tasksTurnId: OrchestrationThreadTailDetails["tasksTurnId"];
  readonly tasksUpdatedAt: OrchestrationThreadTailDetails["tasksUpdatedAt"];
  readonly tasksTracking?: OrchestrationThreadTailDetails["tasksTracking"];
  readonly sessionNotes?: OrchestrationThreadTailDetails["sessionNotes"];
  readonly threadReferences?: OrchestrationThreadTailDetails["threadReferences"];
  readonly hasOlderMessages: OrchestrationThreadTailDetails["hasOlderMessages"];
  readonly hasOlderCheckpoints: OrchestrationThreadTailDetails["hasOlderCheckpoints"];
  readonly hasOlderActivities: OrchestrationThreadTailDetails["hasOlderActivities"];
  readonly hasOlderCommandExecutions: OrchestrationThreadTailDetails["hasOlderCommandExecutions"];
  readonly oldestLoadedMessageCursor: OrchestrationThreadTailDetails["oldestLoadedMessageCursor"];
  readonly oldestLoadedCheckpointTurnCount: OrchestrationThreadTailDetails["oldestLoadedCheckpointTurnCount"];
  readonly oldestLoadedActivityCursor: OrchestrationThreadTailDetails["oldestLoadedActivityCursor"];
  readonly oldestLoadedCommandExecutionCursor: OrchestrationThreadTailDetails["oldestLoadedCommandExecutionCursor"];
};

function mapThreadHistoryStateFromTail(
  incoming: Pick<
    ThreadTailSource,
    | "hasOlderMessages"
    | "hasOlderCheckpoints"
    | "hasOlderActivities"
    | "hasOlderCommandExecutions"
    | "oldestLoadedMessageCursor"
    | "oldestLoadedCheckpointTurnCount"
    | "oldestLoadedActivityCursor"
    | "oldestLoadedCommandExecutionCursor"
    | "activities"
  >,
  existing: Thread | undefined,
): ThreadHistoryState {
  const existingHistory = ensureThreadHistoryState(existing?.history);
  const generation = existingHistory.generation + 1;
  const hasOlderMessages = incoming.hasOlderMessages;
  const hasOlderCheckpoints = incoming.hasOlderCheckpoints;
  const hasOlderActivities = incoming.hasOlderActivities;
  const hasOlderCommandExecutions = incoming.hasOlderCommandExecutions;
  return {
    stage:
      hasOlderMessages || hasOlderCheckpoints || hasOlderActivities || hasOlderCommandExecutions
        ? "tail"
        : "complete",
    hasOlderMessages,
    hasNewerMessages: false,
    hasOlderCheckpoints,
    hasOlderActivities,
    hasNewerActivities: false,
    hasOlderCommandExecutions,
    oldestLoadedMessageCursor: incoming.oldestLoadedMessageCursor,
    newestLoadedMessageCursor: null,
    oldestLoadedCheckpointTurnCount: incoming.oldestLoadedCheckpointTurnCount,
    oldestLoadedActivityCursor: incoming.oldestLoadedActivityCursor,
    newestLoadedActivityCursor: incoming.activities.at(-1)
      ? {
          sequenceIsNull: incoming.activities.at(-1)!.sequence === undefined,
          sequence: incoming.activities.at(-1)!.sequence ?? null,
          createdAt: incoming.activities.at(-1)!.createdAt,
          activityId: incoming.activities.at(-1)!.id,
        }
      : null,
    oldestLoadedCommandExecutionCursor: incoming.oldestLoadedCommandExecutionCursor,
    generation,
  };
}

function preserveThreadDetailFields(
  existing: Thread | undefined,
): Pick<
  Thread,
  | "messages"
  | "activities"
  | "commandExecutions"
  | "turnDiffSummaries"
  | "detailsLoaded"
  | "tasks"
  | "tasksTurnId"
  | "tasksUpdatedAt"
  | "tasksTracking"
  | "sessionNotes"
  | "threadReferences"
  | "history"
> {
  if (existing?.detailsLoaded) {
    return {
      messages: existing.messages,
      activities: existing.activities,
      commandExecutions: existing.commandExecutions,
      turnDiffSummaries: existing.turnDiffSummaries,
      detailsLoaded: true,
      tasks: existing.tasks,
      tasksTurnId: existing.tasksTurnId,
      tasksUpdatedAt: existing.tasksUpdatedAt,
      tasksTracking: existing.tasksTracking ?? null,
      sessionNotes: existing.sessionNotes ?? null,
      threadReferences: existing.threadReferences ?? [],
      history: ensureThreadHistoryState(existing.history),
    };
  }

  return {
    messages: [],
    activities: [],
    commandExecutions: [],
    turnDiffSummaries: [],
    detailsLoaded: false,
    tasks: [],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    tasksTracking: null,
    sessionNotes: null,
    threadReferences: [],
    history: createEmptyThreadHistoryState(ensureThreadHistoryState(existing?.history).generation),
  };
}

function clearThreadDetailFields(
  existing?: Thread,
): Pick<
  Thread,
  | "messages"
  | "activities"
  | "commandExecutions"
  | "turnDiffSummaries"
  | "detailsLoaded"
  | "tasks"
  | "tasksTurnId"
  | "tasksUpdatedAt"
  | "tasksTracking"
  | "sessionNotes"
  | "threadReferences"
  | "history"
> {
  return {
    messages: [],
    activities: [],
    commandExecutions: [],
    turnDiffSummaries: [],
    detailsLoaded: false,
    tasks: [],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    tasksTracking: null,
    sessionNotes: null,
    threadReferences: [],
    history: createEmptyThreadHistoryState(
      ensureThreadHistoryState(existing?.history).generation + 1,
    ),
  };
}

function compareMessageToCursor(
  message: Pick<Thread["messages"][number], "createdAt" | "id">,
  cursor: NonNullable<ThreadHistoryState["oldestLoadedMessageCursor"]>,
): number {
  return (
    message.createdAt.localeCompare(cursor.createdAt) || message.id.localeCompare(cursor.messageId)
  );
}

function mergeMessagesFromTail(
  incomingMessages: ThreadTailSource["messages"],
  existing: Thread | undefined,
  oldestLoadedMessageCursor: ThreadTailSource["oldestLoadedMessageCursor"],
): { messages: Thread["messages"]; preservedOlderMessages: boolean } {
  const mappedTailMessages = mapMessagesFromReadModel(
    incomingMessages,
    existing?.messages ?? [],
    existing?.environmentId,
  );
  if (!existing?.detailsLoaded || oldestLoadedMessageCursor === null) {
    return { messages: mappedTailMessages, preservedOlderMessages: false };
  }

  const preservedOlderMessages = existing.messages.filter(
    (message) => compareMessageToCursor(message, oldestLoadedMessageCursor) < 0,
  );
  if (preservedOlderMessages.length === 0) {
    return { messages: mappedTailMessages, preservedOlderMessages: false };
  }

  const mergedMessages = [...preservedOlderMessages, ...mappedTailMessages];
  return {
    messages: arraysShallowEqual(mergedMessages, existing.messages)
      ? existing.messages
      : mergedMessages,
    preservedOlderMessages: true,
  };
}

function compareActivityToCursor(
  activity: Thread["activities"][number],
  cursor: NonNullable<ThreadHistoryState["oldestLoadedActivityCursor"]>,
): number {
  const activitySequence = activity.sequence;
  if (cursor.sequenceIsNull) {
    if (activitySequence !== undefined) return 1;
  } else {
    if (activitySequence === undefined) return -1;
    const sequenceOrder = activitySequence - (cursor.sequence ?? 0);
    if (sequenceOrder !== 0) return sequenceOrder;
  }
  return (
    activity.createdAt.localeCompare(cursor.createdAt) ||
    activity.id.localeCompare(cursor.activityId)
  );
}

function mergeActivitiesFromTail(
  incomingActivities: ThreadTailSource["activities"],
  existing: Thread | undefined,
  oldestLoadedActivityCursor: ThreadTailSource["oldestLoadedActivityCursor"],
): { activities: Thread["activities"]; preservedOlderActivities: boolean } {
  const mappedTailActivities = mapActivitiesFromReadModel(
    incomingActivities,
    existing?.activities ?? [],
  );
  if (!existing?.detailsLoaded || oldestLoadedActivityCursor === null) {
    return { activities: mappedTailActivities, preservedOlderActivities: false };
  }

  const incomingIds = new Set(mappedTailActivities.map((activity) => activity.id));
  const preservedOlderActivities = existing.activities.filter(
    (activity) =>
      !incomingIds.has(activity.id) &&
      compareActivityToCursor(activity, oldestLoadedActivityCursor) < 0,
  );
  if (preservedOlderActivities.length === 0) {
    return { activities: mappedTailActivities, preservedOlderActivities: false };
  }

  const mergedActivities = [...preservedOlderActivities, ...mappedTailActivities].toSorted(
    compareActivities,
  );
  return {
    activities: arraysShallowEqual(mergedActivities, existing.activities)
      ? existing.activities
      : mergedActivities,
    preservedOlderActivities: true,
  };
}

function mergeTurnDiffSummariesFromTail(
  incomingCheckpoints: ThreadTailSource["checkpoints"],
  existing: Thread | undefined,
  oldestLoadedCheckpointTurnCount: ThreadTailSource["oldestLoadedCheckpointTurnCount"],
): { turnDiffSummaries: Thread["turnDiffSummaries"]; preservedOlderCheckpoints: boolean } {
  const mappedTailCheckpoints = mapTurnDiffSummariesFromReadModel(
    incomingCheckpoints,
    existing?.turnDiffSummaries ?? [],
  );
  if (!existing?.detailsLoaded || oldestLoadedCheckpointTurnCount === null) {
    return { turnDiffSummaries: mappedTailCheckpoints, preservedOlderCheckpoints: false };
  }

  const preservedOlderCheckpoints = existing.turnDiffSummaries.filter(
    (summary) =>
      summary.checkpointTurnCount !== undefined &&
      summary.checkpointTurnCount < oldestLoadedCheckpointTurnCount,
  );
  if (preservedOlderCheckpoints.length === 0) {
    return { turnDiffSummaries: mappedTailCheckpoints, preservedOlderCheckpoints: false };
  }

  const mergedTurnDiffSummaries = [...preservedOlderCheckpoints, ...mappedTailCheckpoints];
  return {
    turnDiffSummaries: arraysShallowEqual(mergedTurnDiffSummaries, existing.turnDiffSummaries)
      ? existing.turnDiffSummaries
      : mergedTurnDiffSummaries,
    preservedOlderCheckpoints: true,
  };
}

function compareCommandExecutionToCursor(
  commandExecution: Thread["commandExecutions"][number],
  cursor: NonNullable<ThreadHistoryState["oldestLoadedCommandExecutionCursor"]>,
): number {
  return (
    commandExecution.startedAt.localeCompare(cursor.startedAt) ||
    commandExecution.startedSequence - cursor.startedSequence ||
    commandExecution.id.localeCompare(cursor.commandExecutionId)
  );
}

function mergeCommandExecutionsFromTail(
  incomingCommandExecutions: ThreadTailSource["commandExecutions"],
  existing: Thread | undefined,
  oldestLoadedCommandExecutionCursor: ThreadTailSource["oldestLoadedCommandExecutionCursor"],
): {
  commandExecutions: Thread["commandExecutions"];
  preservedOlderCommandExecutions: boolean;
} {
  const mappedTailCommandExecutions = mapCommandExecutionsFromReadModel(
    incomingCommandExecutions,
    existing?.commandExecutions ?? [],
  );
  if (!existing?.detailsLoaded || oldestLoadedCommandExecutionCursor === null) {
    return {
      commandExecutions: mappedTailCommandExecutions,
      preservedOlderCommandExecutions: false,
    };
  }

  const preservedOlderCommandExecutions = existing.commandExecutions.filter(
    (commandExecution) =>
      compareCommandExecutionToCursor(commandExecution, oldestLoadedCommandExecutionCursor) < 0,
  );
  if (preservedOlderCommandExecutions.length === 0) {
    return {
      commandExecutions: mappedTailCommandExecutions,
      preservedOlderCommandExecutions: false,
    };
  }

  const mergedCommandExecutions = [
    ...preservedOlderCommandExecutions,
    ...mappedTailCommandExecutions,
  ];
  return {
    commandExecutions: arraysShallowEqual(mergedCommandExecutions, existing.commandExecutions)
      ? existing.commandExecutions
      : mergedCommandExecutions,
    preservedOlderCommandExecutions: true,
  };
}

function mapThreadTailFieldsFromReadModel(
  incoming: ThreadTailSource,
  existing: Thread | undefined,
): Pick<
  Thread,
  | "messages"
  | "activities"
  | "commandExecutions"
  | "turnDiffSummaries"
  | "detailsLoaded"
  | "tasks"
  | "tasksTurnId"
  | "tasksUpdatedAt"
  | "tasksTracking"
  | "sessionNotes"
  | "threadReferences"
  | "history"
> {
  // Network decoding supplies these defaults. Keep the store boundary tolerant
  // as well because a pre-upgrade startup payload may already be cached and
  // native API test doubles do not pass through the wire decoder.
  const incomingActivities = incoming.activities ?? [];
  const incomingHasOlderActivities = incoming.hasOlderActivities ?? false;
  const incomingOldestLoadedActivityCursor = incoming.oldestLoadedActivityCursor ?? null;
  const { messages, preservedOlderMessages } = mergeMessagesFromTail(
    incoming.messages,
    existing,
    incoming.oldestLoadedMessageCursor,
  );
  const { activities, preservedOlderActivities } = mergeActivitiesFromTail(
    incomingActivities,
    existing,
    incomingOldestLoadedActivityCursor,
  );
  const { turnDiffSummaries, preservedOlderCheckpoints } = mergeTurnDiffSummariesFromTail(
    incoming.checkpoints,
    existing,
    incoming.oldestLoadedCheckpointTurnCount,
  );
  const { commandExecutions, preservedOlderCommandExecutions } = mergeCommandExecutionsFromTail(
    incoming.commandExecutions,
    existing,
    incoming.oldestLoadedCommandExecutionCursor,
  );
  const tasks = mapTasksFromReadModel(incoming.tasks, existing?.tasks ?? []);
  // Snapshots carry a fresh tracking object; keep the old one when unchanged
  // so threads are not rebuilt on every sync.
  const tasksTracking = areUnknownEqual(
    existing?.tasksTracking ?? null,
    incoming.tasksTracking ?? null,
  )
    ? (existing?.tasksTracking ?? null)
    : (incoming.tasksTracking ?? null);
  const sessionNotes = mapThreadSessionNotesFromReadModel(
    incoming.sessionNotes,
    existing?.sessionNotes,
  );
  const threadReferences = mapThreadReferencesFromReadModel(
    incoming.threadReferences,
    existing?.threadReferences,
  );
  const existingHistory = ensureThreadHistoryState(existing?.history);
  const hasOlderMessages =
    preservedOlderMessages && existingHistory.oldestLoadedMessageCursor !== null
      ? existingHistory.hasOlderMessages
      : incoming.hasOlderMessages;
  const hasOlderCheckpoints =
    preservedOlderCheckpoints && existingHistory.oldestLoadedCheckpointTurnCount !== null
      ? existingHistory.hasOlderCheckpoints
      : incoming.hasOlderCheckpoints;
  const hasOlderActivities =
    preservedOlderActivities && existingHistory.oldestLoadedActivityCursor !== null
      ? existingHistory.hasOlderActivities
      : incomingHasOlderActivities;
  const hasOlderCommandExecutions =
    preservedOlderCommandExecutions && existingHistory.oldestLoadedCommandExecutionCursor !== null
      ? existingHistory.hasOlderCommandExecutions
      : incoming.hasOlderCommandExecutions;
  const oldestLoadedMessageCursor =
    preservedOlderMessages && existingHistory.oldestLoadedMessageCursor !== null
      ? existingHistory.oldestLoadedMessageCursor
      : incoming.oldestLoadedMessageCursor;
  const oldestLoadedCheckpointTurnCount =
    preservedOlderCheckpoints && existingHistory.oldestLoadedCheckpointTurnCount !== null
      ? existingHistory.oldestLoadedCheckpointTurnCount
      : incoming.oldestLoadedCheckpointTurnCount;
  const oldestLoadedActivityCursor =
    preservedOlderActivities && existingHistory.oldestLoadedActivityCursor !== null
      ? existingHistory.oldestLoadedActivityCursor
      : incomingOldestLoadedActivityCursor;
  const oldestLoadedCommandExecutionCursor =
    preservedOlderCommandExecutions && existingHistory.oldestLoadedCommandExecutionCursor !== null
      ? existingHistory.oldestLoadedCommandExecutionCursor
      : incoming.oldestLoadedCommandExecutionCursor;
  const historyUnchanged =
    existing?.detailsLoaded === true &&
    existing.messages === messages &&
    existing.activities === activities &&
    existing.commandExecutions === commandExecutions &&
    existing.turnDiffSummaries === turnDiffSummaries &&
    existing.tasks === tasks &&
    existing.tasksTurnId === incoming.tasksTurnId &&
    existing.tasksUpdatedAt === incoming.tasksUpdatedAt &&
    (existing.tasksTracking ?? null) === tasksTracking &&
    existing.sessionNotes === sessionNotes &&
    existing.threadReferences === threadReferences &&
    existingHistory.hasOlderMessages === hasOlderMessages &&
    existingHistory.hasOlderCheckpoints === hasOlderCheckpoints &&
    existingHistory.hasOlderActivities === hasOlderActivities &&
    existingHistory.hasOlderCommandExecutions === hasOlderCommandExecutions &&
    areUnknownEqual(existingHistory.oldestLoadedMessageCursor, oldestLoadedMessageCursor) &&
    existingHistory.oldestLoadedCheckpointTurnCount === oldestLoadedCheckpointTurnCount &&
    areUnknownEqual(existingHistory.oldestLoadedActivityCursor, oldestLoadedActivityCursor) &&
    areUnknownEqual(
      existingHistory.oldestLoadedCommandExecutionCursor,
      oldestLoadedCommandExecutionCursor,
    );

  return {
    messages,
    activities,
    commandExecutions,
    turnDiffSummaries,
    detailsLoaded: true,
    tasks,
    tasksTurnId: incoming.tasksTurnId,
    tasksUpdatedAt: incoming.tasksUpdatedAt,
    tasksTracking,
    sessionNotes,
    threadReferences,
    history: historyUnchanged
      ? existingHistory
      : mapThreadHistoryStateFromTail(
          {
            hasOlderMessages,
            hasOlderCheckpoints,
            hasOlderActivities,
            hasOlderCommandExecutions,
            oldestLoadedMessageCursor,
            oldestLoadedCheckpointTurnCount,
            oldestLoadedActivityCursor,
            oldestLoadedCommandExecutionCursor,
            activities,
          },
          existing,
        ),
  };
}

function buildThreadFromReadModel(
  thread: ReadModelThread,
  existing: Thread | undefined,
  detailFields:
    | Pick<
        Thread,
        | "messages"
        | "activities"
        | "commandExecutions"
        | "turnDiffSummaries"
        | "detailsLoaded"
        | "tasks"
        | "tasksTurnId"
        | "tasksUpdatedAt"
        | "tasksTracking"
        | "sessionNotes"
        | "threadReferences"
        | "history"
      >
    | undefined,
  options?: {
    preserveExistingActivitiesWhenIncomingEmpty?: boolean;
    /** A newer `getRewindDrafts` read already landed for this thread. */
    keepExistingRewindDrafts?: boolean;
  },
): Thread {
  // Only projection snapshots carry drafts; the in-memory read model behind
  // `getSnapshot` leaves them undefined, which means "unknown", not "none".
  const rewindDrafts =
    options?.keepExistingRewindDrafts && existing
      ? existing.rewindDrafts
      : (thread.rewindDrafts ?? existing?.rewindDrafts);
  const model = resolveThreadModel({
    model: thread.model,
    sessionProviderName: thread.session?.providerName ?? null,
  });
  const session = mapSessionFromReadModel(thread.session, existing?.session);
  // A snapshot that omitted plans keeps whatever this client already loaded,
  // but stays flagged: the plans may have changed while it was disconnected,
  // so a view that renders them refreshes them through the thread tail.
  const proposedPlansOmitted = thread.proposedPlansOmitted === true;
  const keepExistingPlans = proposedPlansOmitted && existing !== undefined;
  const proposedPlans = keepExistingPlans
    ? existing.proposedPlans
    : mapProposedPlansFromReadModel(thread.proposedPlans, existing?.proposedPlans ?? []);
  const latestTurn = mapLatestTurnFromReadModel(thread.latestTurn, existing?.latestTurn);
  const activities = detailFields
    ? detailFields.activities
    : options?.preserveExistingActivitiesWhenIncomingEmpty &&
        thread.activities.length === 0 &&
        existing
      ? existing.activities
      : mapActivitiesFromReadModel(thread.activities, existing?.activities ?? []);
  const error = visibleThreadSessionError(thread.id, thread.session);
  // A thread this client has no receipt for counts as seen up to its last
  // activity, so history doesn't light up as unread. A failed latest turn is
  // the exception: it still needs someone, so it stays unseen.
  const lastVisitedAt =
    existing?.lastVisitedAt ??
    persistedLastVisitedAtByThreadId.get(thread.id) ??
    (thread.latestTurn?.state === "error"
      ? thread.latestTurn.requestedAt
      : thread.lastInteractionAt);
  const estimatedContextTokens = thread.estimatedContextTokens ?? null;
  const estimatedThinkingTokens = thread.estimatedThinkingTokens ?? null;
  const modelContextWindowTokens = thread.modelContextWindowTokens ?? null;
  const compaction = thread.compaction ?? null;
  const pinnedAt = thread.pinnedAt ?? null;
  const pinOrderKey = thread.pinOrderKey ?? null;
  const snoozedUntil = thread.snoozedUntil ?? null;
  const snoozedAt = thread.snoozedAt ?? null;
  const titleSource = thread.titleSource ?? "legacy";
  const titleRevision = thread.titleRevision ?? 0;
  const titleUpdatedAt = thread.titleUpdatedAt ?? null;
  const titleRegeneration = thread.titleRegeneration ?? null;
  const existingCompaction = existing?.compaction ?? null;
  const nextDetailFields = detailFields ?? preserveThreadDetailFields(existing);

  if (
    existing &&
    existing.codexThreadId === null &&
    existing.projectId === thread.projectId &&
    existing.title === thread.title &&
    existing.model === model &&
    areUnknownEqual(existing.modelSelection ?? null, thread.modelSelection ?? null) &&
    existing.runtimeMode === thread.runtimeMode &&
    existing.interactionMode === thread.interactionMode &&
    existing.session === session &&
    existing.messages === nextDetailFields.messages &&
    existing.commandExecutions === nextDetailFields.commandExecutions &&
    existing.proposedPlans === proposedPlans &&
    (existing.proposedPlansOmitted ?? false) === proposedPlansOmitted &&
    existing.error === error &&
    existing.createdAt === thread.createdAt &&
    areUnknownEqual(existing.scheduledOrigin ?? null, thread.scheduledOrigin ?? null) &&
    areUnknownEqual(existing.pullRequests ?? [], thread.pullRequests ?? []) &&
    existing.archivedAt === thread.archivedAt &&
    (existing.settledAt ?? null) === (thread.settledAt ?? null) &&
    (existing.settledBy ?? null) === (thread.settledBy ?? null) &&
    (existing.autoSettleDisabled ?? false) === (thread.autoSettleDisabled ?? false) &&
    (existing.pinnedAt ?? null) === pinnedAt &&
    (existing.pinOrderKey ?? null) === pinOrderKey &&
    (existing.snoozedUntil ?? null) === snoozedUntil &&
    (existing.snoozedAt ?? null) === snoozedAt &&
    JSON.stringify(existing.titleState) === JSON.stringify(thread.titleState) &&
    (existing.titleSource ?? "legacy") === titleSource &&
    (existing.titleRevision ?? 0) === titleRevision &&
    (existing.titleUpdatedAt ?? null) === titleUpdatedAt &&
    existing.titleRegeneration?.requestId === titleRegeneration?.requestId &&
    existing.titleRegeneration?.startedAt === titleRegeneration?.startedAt &&
    existing.lastInteractionAt === thread.lastInteractionAt &&
    existing.estimatedContextTokens === estimatedContextTokens &&
    existing.estimatedThinkingTokens === estimatedThinkingTokens &&
    existing.modelContextWindowTokens === modelContextWindowTokens &&
    existing.latestTurn === latestTurn &&
    existing.lastVisitedAt === lastVisitedAt &&
    existing.branch === thread.branch &&
    existing.worktreePath === thread.worktreePath &&
    (existing.scratchPath ?? null) === (thread.scratchPath ?? null) &&
    (existing.sideChatOf ?? null) === (thread.sideChatOf ?? null) &&
    existingCompaction === compaction &&
    existing.turnDiffSummaries === nextDetailFields.turnDiffSummaries &&
    existing.activities === activities &&
    areUnknownEqual(existing.pendingUserInputs, thread.pendingUserInputs) &&
    areUnknownEqual(existing.rewindDrafts, rewindDrafts) &&
    existing.detailsLoaded === nextDetailFields.detailsLoaded &&
    existing.tasks === nextDetailFields.tasks &&
    existing.tasksTurnId === nextDetailFields.tasksTurnId &&
    existing.tasksUpdatedAt === nextDetailFields.tasksUpdatedAt &&
    (existing.tasksTracking ?? null) === (nextDetailFields.tasksTracking ?? null) &&
    existing.sessionNotes === nextDetailFields.sessionNotes &&
    existing.threadReferences === nextDetailFields.threadReferences &&
    existing.history === nextDetailFields.history
  ) {
    return existing;
  }

  return {
    id: thread.id,
    codexThreadId: null,
    projectId: thread.projectId,
    title: thread.title,
    scheduledOrigin: thread.scheduledOrigin ?? null,
    ...(thread.pullRequests && thread.pullRequests.length > 0
      ? {
          pullRequests: areUnknownEqual(existing?.pullRequests ?? [], thread.pullRequests)
            ? existing!.pullRequests
            : thread.pullRequests,
        }
      : {}),
    model,
    ...(thread.modelSelection !== undefined ? { modelSelection: thread.modelSelection } : {}),
    runtimeMode: thread.runtimeMode,
    pendingUserInputs: thread.pendingUserInputs,
    rewindDrafts,
    interactionMode: thread.interactionMode,
    session,
    messages: nextDetailFields.messages,
    commandExecutions: nextDetailFields.commandExecutions,
    proposedPlans,
    ...(proposedPlansOmitted ? { proposedPlansOmitted: true } : {}),
    error,
    createdAt: thread.createdAt,
    archivedAt: thread.archivedAt,
    settledAt: thread.settledAt ?? null,
    settledBy: thread.settledBy ?? null,
    autoSettleDisabled: thread.autoSettleDisabled ?? false,
    pinnedAt,
    pinOrderKey,
    snoozedUntil,
    snoozedAt,
    ...(thread.titleState !== undefined ? { titleState: thread.titleState } : {}),
    titleSource,
    titleRevision,
    titleUpdatedAt,
    titleRegeneration,
    lastInteractionAt: thread.lastInteractionAt,
    estimatedContextTokens,
    estimatedThinkingTokens,
    modelContextWindowTokens,
    latestTurn,
    lastVisitedAt,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    scratchPath: thread.scratchPath ?? null,
    ...(thread.sideChatOf ? { sideChatOf: thread.sideChatOf } : {}),
    compaction,
    turnDiffSummaries: nextDetailFields.turnDiffSummaries,
    activities,
    detailsLoaded: nextDetailFields.detailsLoaded,
    tasks: nextDetailFields.tasks,
    tasksTurnId: nextDetailFields.tasksTurnId,
    tasksUpdatedAt: nextDetailFields.tasksUpdatedAt,
    tasksTracking: nextDetailFields.tasksTracking ?? null,
    sessionNotes: nextDetailFields.sessionNotes,
    threadReferences: nextDetailFields.threadReferences,
    history: nextDetailFields.history,
  };
}

// ── Pure state transition functions ────────────────────────────────────

export function beginThreadDetailLoad(state: AppState, threadId: ThreadId): AppState {
  const thread = state.threads.find((entry) => entry.id === threadId);
  if (!thread || thread.detailsLoaded) {
    return state;
  }

  const existing = state.detailEventBufferByThreadId.get(threadId);
  const detailEventBufferByThreadId = new Map(state.detailEventBufferByThreadId);
  detailEventBufferByThreadId.set(threadId, {
    ...existing,
    events: existing?.events ?? [],
    retainers: (existing?.retainers ?? 0) + 1,
  });
  return { ...state, detailEventBufferByThreadId };
}

export function clearThreadDetailBuffer(state: AppState, threadId: ThreadId): AppState {
  const existing = state.detailEventBufferByThreadId.get(threadId);
  if (!existing) {
    return state;
  }

  const detailEventBufferByThreadId = new Map(state.detailEventBufferByThreadId);
  if (existing.retainers <= 1) {
    detailEventBufferByThreadId.delete(threadId);
  } else {
    detailEventBufferByThreadId.set(threadId, {
      ...existing,
      retainers: existing.retainers - 1,
    });
  }
  return { ...state, detailEventBufferByThreadId };
}

export function dropThreadDetailBuffer(state: AppState, threadId: ThreadId): AppState {
  if (!state.detailEventBufferByThreadId.has(threadId)) {
    return state;
  }

  const detailEventBufferByThreadId = new Map(state.detailEventBufferByThreadId);
  detailEventBufferByThreadId.delete(threadId);
  return { ...state, detailEventBufferByThreadId };
}

export function invalidateThreadDetails(
  state: AppState,
  options?: { preserveThreadIds?: Iterable<ThreadId> },
): AppState {
  const preserveThreadIds = new Set(options?.preserveThreadIds ?? []);
  let threadsChanged = false;
  const threads = state.threads.map((thread) => {
    if (!thread.detailsLoaded || preserveThreadIds.has(thread.id)) {
      return thread;
    }

    threadsChanged = true;
    return {
      ...thread,
      ...clearThreadDetailFields(thread),
    };
  });

  if (
    !threadsChanged &&
    state.detailEventBufferByThreadId.size === 0 &&
    (state.detailCoverageByThreadId?.size ?? 0) === 0
  ) {
    return state;
  }

  return {
    ...state,
    threads: threadsChanged ? threads : state.threads,
    detailEventBufferByThreadId: new Map(),
    detailCoverageByThreadId: new Map(),
  };
}

/**
 * Drops the detail bodies of inactive threads to bound memory; they rehydrate
 * from the tail RPC when opened again, like threads never loaded. List-level
 * fields stay: activities (which drive status pills and are kept current for
 * unloaded threads) and thread references, so summaries do not change. The
 * history generation advances so in-flight backfills discard their results.
 */
export function evictThreadDetails(state: AppState, threadIds: Iterable<ThreadId>): AppState {
  const evictIds = new Set(threadIds);
  if (evictIds.size === 0) {
    return state;
  }
  let threadsChanged = false;
  const threads = state.threads.map((thread) => {
    if (!thread.detailsLoaded || !evictIds.has(thread.id)) {
      return thread;
    }
    threadsChanged = true;
    return {
      ...thread,
      messages: [],
      commandExecutions: [],
      turnDiffSummaries: [],
      detailsLoaded: false,
      tasks: [],
      tasksTurnId: null,
      tasksUpdatedAt: null,
      tasksTracking: null,
      sessionNotes: null,
      history: createEmptyThreadHistoryState(
        ensureThreadHistoryState(thread.history).generation + 1,
      ),
    };
  });
  if (!threadsChanged) {
    return state;
  }
  const detailCoverageByThreadId = new Map(state.detailCoverageByThreadId);
  for (const id of evictIds) detailCoverageByThreadId.delete(id);
  let nextState: AppState = { ...state, threads, detailCoverageByThreadId };
  for (const threadId of evictIds) {
    nextState = dropThreadDetailBuffer(nextState, threadId);
  }
  return nextState;
}

export function syncStartupSnapshot(
  state: AppState,
  readModel: OrchestrationStartupSnapshot,
  options?: { rewindDraftReadTicket?: number },
): AppState {
  if (readModel.snapshotSequence < state.lastAppliedSequence) {
    return state;
  }

  const projects = mapProjectsFromReadModel(
    readModel.projects.filter((project) => project.deletedAt === null),
    state.projects,
  );
  const ticket = options?.rewindDraftReadTicket;
  const newerDraftTickets = state.rewindDraftReads?.ticketByThreadId ?? {};
  const existingThreadById = new Map(state.threads.map((thread) => [thread.id, thread] as const));
  const nextThreads = readModel.threads
    .filter((thread) => thread.deletedAt === null)
    .map((thread) =>
      buildThreadFromReadModel(thread, existingThreadById.get(thread.id), undefined, {
        preserveExistingActivitiesWhenIncomingEmpty: true,
        keepExistingRewindDrafts:
          ticket !== undefined && (newerDraftTickets[thread.id] ?? 0) > ticket,
      }),
    );
  const rewindDraftReads =
    ticket === undefined
      ? state.rewindDraftReads
      : advanceSnapshotDraftTicket(state.rewindDraftReads, ticket);
  const threads = arraysShallowEqual(nextThreads, state.threads) ? state.threads : nextThreads;
  const retainedThreadIds = new Set(nextThreads.map((thread) => thread.id));
  return {
    ...state,
    projects,
    planningWorkflows: readModel.planningWorkflows.filter(
      (workflow) => workflow.deletedAt === null,
    ),
    codeReviewWorkflows: readModel.codeReviewWorkflows.filter(
      (workflow) => workflow.deletedAt === null,
    ),
    investigationWorkflows: readModel.investigationWorkflows.filter(
      (workflow) => workflow.deletedAt === null,
    ),
    threads,
    pinRevision: readModel.pinRevision ?? 0,
    threadsHydrated: true,
    detailCoverageByThreadId: new Map(
      [...(state.detailCoverageByThreadId ?? [])].filter(([id]) => retainedThreadIds.has(id)),
    ),
    lastAppliedSequence: Math.max(state.lastAppliedSequence, readModel.snapshotSequence),
    ...(rewindDraftReads ? { rewindDraftReads } : {}),
  };
}

/** Records an applied snapshot ticket and drops the per-thread reads it superseded. */
function advanceSnapshotDraftTicket(
  current: RewindDraftReadState | undefined,
  ticket: number,
): RewindDraftReadState {
  const snapshotTicket = Math.max(current?.snapshotTicket ?? 0, ticket);
  const ticketByThreadId = Object.fromEntries(
    Object.entries(current?.ticketByThreadId ?? {}).filter(
      ([, threadTicket]) => threadTicket > snapshotTicket,
    ),
  );
  return { snapshotTicket, ticketByThreadId };
}

export function syncThreadTailDetails(
  state: AppState,
  threadId: ThreadId,
  details: OrchestrationThreadTailDetails,
): AppState {
  // A lookup made before creation has no history to merge into the live thread.
  if (details.thread === null && details.detailSequence === 0) return state;
  const existingThread = state.threads.find((thread) => thread.id === threadId);
  if (!existingThread) {
    const thread = details.thread;
    if (
      !thread ||
      thread.id !== threadId ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      details.detailSequence < state.lastAppliedSequence
    ) {
      return state;
    }
    // Seed only missing metadata; normal tail hydration and buffered-event replay
    // still own the detail fields. Never overwrite a newer shell entry.
    return syncThreadTailDetails(
      {
        ...state,
        threads: [...state.threads, buildThreadFromReadModel(thread, undefined, undefined)],
      },
      threadId,
      details,
    );
  }
  const detailBuffer = state.detailEventBufferByThreadId.get(threadId);
  const bufferedEvents = detailBuffer?.events ?? [];
  const coverage = state.detailCoverageByThreadId?.get(threadId);
  if (!canHydrateThreadTail(state, threadId, details)) return state;

  const detailFields = mapThreadTailFieldsFromReadModel(details, existingThread);
  // Test doubles and cached pre-upgrade payloads may lack plans; leave them alone then.
  // The tail carries every plan, as the startup snapshot does, so none is dropped here.
  const proposedPlans =
    details.proposedPlans === undefined
      ? existingThread.proposedPlans
      : mapProposedPlansFromReadModel(
          details.proposedPlans.toSorted(
            (left, right) =>
              left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
          ),
          existingThread.proposedPlans,
        );
  const proposedPlansOmitted =
    details.proposedPlans === undefined && existingThread.proposedPlansOmitted === true;
  const threads = updateThread(state.threads, threadId, (thread) => {
    if (thread !== existingThread) {
      return thread;
    }
    if (
      thread.proposedPlans === proposedPlans &&
      (thread.proposedPlansOmitted ?? false) === proposedPlansOmitted &&
      thread.messages === detailFields.messages &&
      thread.commandExecutions === detailFields.commandExecutions &&
      thread.turnDiffSummaries === detailFields.turnDiffSummaries &&
      thread.activities === detailFields.activities &&
      thread.detailsLoaded === detailFields.detailsLoaded &&
      thread.tasks === detailFields.tasks &&
      thread.tasksTurnId === detailFields.tasksTurnId &&
      thread.tasksUpdatedAt === detailFields.tasksUpdatedAt &&
      (thread.tasksTracking ?? null) === (detailFields.tasksTracking ?? null) &&
      thread.sessionNotes === detailFields.sessionNotes &&
      thread.threadReferences === detailFields.threadReferences &&
      thread.history === detailFields.history
    ) {
      return thread;
    }
    const { proposedPlansOmitted: _omitted, ...rest } = thread;
    return {
      ...rest,
      proposedPlans,
      ...(proposedPlansOmitted ? { proposedPlansOmitted: true } : {}),
      messages: detailFields.messages,
      commandExecutions: detailFields.commandExecutions,
      turnDiffSummaries: detailFields.turnDiffSummaries,
      activities: detailFields.activities,
      detailsLoaded: detailFields.detailsLoaded,
      tasks: detailFields.tasks,
      tasksTurnId: detailFields.tasksTurnId,
      tasksUpdatedAt: detailFields.tasksUpdatedAt,
      tasksTracking: detailFields.tasksTracking ?? null,
      sessionNotes: detailFields.sessionNotes,
      threadReferences: detailFields.threadReferences,
      history: detailFields.history,
    };
  });

  const detailCoverageByThreadId = new Map(state.detailCoverageByThreadId);
  const replacedKeys = tailEntityKeys(details);
  const retainedKeys = tailEntityKeys({
    ...detailFields,
    checkpoints: detailFields.turnDiffSummaries,
  });
  detailCoverageByThreadId.set(threadId, {
    tailSequence: details.detailSequence,
    latestMutation: Math.max(coverage?.latestMutation ?? 0, details.detailSequence),
    // Tail merges retain already-backfilled rows. Keep newer coverage for
    // those rows, while replaced tail rows are covered by tailSequence.
    entities: new Map(
      [...(coverage?.entities ?? [])].filter(
        ([key, sequence]) =>
          sequence > details.detailSequence && !replacedKeys.has(key) && retainedKeys.has(key),
      ),
    ),
  });
  let nextState: AppState = { ...state, threads, detailCoverageByThreadId };
  nextState = dropThreadDetailBuffer(nextState, threadId);

  if (bufferedEvents.length === 0) {
    return nextState;
  }

  const dedupedBufferedEvents = Array.from(
    new Map(
      bufferedEvents
        .filter((event) => event.sequence > details.detailSequence)
        .map((event) => [event.sequence, event] as const),
    ).values(),
  ).toSorted((left, right) => left.sequence - right.sequence);

  for (const event of dedupedBufferedEvents) {
    nextState = applyDomainEvent(nextState, event);
  }
  return nextState;
}

function prependOlderMessages(
  existing: Thread["messages"],
  incoming: OrchestrationThreadHistoryPage["messages"],
  environmentId?: string,
): Thread["messages"] {
  if (incoming.length === 0) {
    return existing;
  }
  const existingIds = new Set(existing.map((message) => message.id));
  const nextIncoming = incoming.filter((message) => !existingIds.has(message.id));
  if (nextIncoming.length === 0) {
    return existing;
  }
  return [...mapMessagesFromReadModel(nextIncoming, [], environmentId), ...existing].toSorted(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
  );
}

function prependOlderTurnDiffSummaries(
  existing: Thread["turnDiffSummaries"],
  incoming: OrchestrationThreadHistoryPage["checkpoints"],
): Thread["turnDiffSummaries"] {
  if (incoming.length === 0) {
    return existing;
  }
  const existingTurnIds = new Set(existing.map((summary) => summary.turnId));
  const nextIncoming = incoming.filter((checkpoint) => !existingTurnIds.has(checkpoint.turnId));
  if (nextIncoming.length === 0) {
    return existing;
  }
  return [...mapTurnDiffSummariesFromReadModel(nextIncoming, []), ...existing].toSorted(
    (left, right) =>
      left.completedAt.localeCompare(right.completedAt) || left.turnId.localeCompare(right.turnId),
  );
}

function prependOlderCommandExecutions(
  existing: Thread["commandExecutions"],
  incoming: OrchestrationThreadHistoryPage["commandExecutions"],
): Thread["commandExecutions"] {
  if (incoming.length === 0) {
    return existing;
  }
  const existingIds = new Set(existing.map((execution) => execution.id));
  const nextIncoming = incoming.filter((execution) => !existingIds.has(execution.id));
  if (nextIncoming.length === 0) {
    return existing;
  }
  return [...mapCommandExecutionsFromReadModel(nextIncoming, []), ...existing].toSorted(
    (left, right) =>
      left.startedAt.localeCompare(right.startedAt) ||
      left.startedSequence - right.startedSequence ||
      left.id.localeCompare(right.id),
  );
}

function compareActivities(
  left: Thread["activities"][number],
  right: Thread["activities"][number],
): number {
  if (left.sequence === undefined && right.sequence !== undefined) return -1;
  if (left.sequence !== undefined && right.sequence === undefined) return 1;
  if (left.sequence !== undefined && right.sequence !== undefined) {
    const sequenceOrder = left.sequence - right.sequence;
    if (sequenceOrder !== 0) return sequenceOrder;
  }
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

function prependOlderActivities(
  existing: Thread["activities"],
  incoming: OrchestrationThreadHistoryPage["activities"],
): Thread["activities"] {
  if (incoming.length === 0) {
    return existing;
  }
  const existingIds = new Set(existing.map((activity) => activity.id));
  const nextIncoming = incoming.filter((activity) => !existingIds.has(activity.id));
  if (nextIncoming.length === 0) {
    return existing;
  }
  return [...mapActivitiesFromReadModel(nextIncoming, []), ...existing].toSorted(compareActivities);
}

export function prependOlderThreadHistoryPage(
  state: AppState,
  threadId: ThreadId,
  page: OrchestrationThreadHistoryPage,
  expectedGeneration: number,
  mode: "older" | "anchored" | "newer" = "older",
): AppState {
  const existingThread = state.threads.find((thread) => thread.id === threadId);
  if (!existingThread || !existingThread.detailsLoaded) {
    return state;
  }
  const existingHistory = ensureThreadHistoryState(existingThread.history);
  if (existingHistory.generation !== expectedGeneration) {
    return state;
  }

  const messages = prependOlderMessages(
    existingThread.messages,
    page.messages,
    existingThread.environmentId,
  );
  const turnDiffSummaries = prependOlderTurnDiffSummaries(
    existingThread.turnDiffSummaries,
    page.checkpoints,
  );
  const commandExecutions = prependOlderCommandExecutions(
    existingThread.commandExecutions,
    page.commandExecutions,
  );
  const activities = prependOlderActivities(existingThread.activities, page.activities);
  const hasOlderMessages =
    mode === "newer" ? existingHistory.hasOlderMessages : page.hasOlderMessages;
  const hasOlderCheckpoints =
    mode === "newer" ? existingHistory.hasOlderCheckpoints : page.hasOlderCheckpoints;
  const hasOlderActivities =
    mode === "newer" ? existingHistory.hasOlderActivities : page.hasOlderActivities;
  const hasNewerActivities =
    mode === "older"
      ? (existingHistory.hasNewerActivities ?? false)
      : (page.hasNewerActivities ?? false);
  const hasOlderCommandExecutions =
    mode === "newer" ? existingHistory.hasOlderCommandExecutions : page.hasOlderCommandExecutions;
  const hasNewerMessages =
    mode === "older"
      ? (existingHistory.hasNewerMessages ?? false)
      : (page.hasNewerMessages ?? false);
  const nextHistory: ThreadHistoryState = {
    ...existingHistory,
    stage:
      hasOlderMessages ||
      hasNewerMessages ||
      hasOlderCheckpoints ||
      hasOlderActivities ||
      hasNewerActivities ||
      hasOlderCommandExecutions
        ? "tail"
        : "complete",
    hasOlderMessages,
    hasNewerMessages,
    hasOlderCheckpoints,
    hasOlderActivities,
    hasNewerActivities,
    hasOlderCommandExecutions,
    oldestLoadedMessageCursor:
      mode === "newer" ? existingHistory.oldestLoadedMessageCursor : page.oldestLoadedMessageCursor,
    newestLoadedMessageCursor:
      mode === "older"
        ? (existingHistory.newestLoadedMessageCursor ?? null)
        : (page.newestLoadedMessageCursor ?? existingHistory.newestLoadedMessageCursor ?? null),
    oldestLoadedCheckpointTurnCount:
      mode === "newer"
        ? existingHistory.oldestLoadedCheckpointTurnCount
        : page.oldestLoadedCheckpointTurnCount,
    oldestLoadedActivityCursor:
      mode === "newer"
        ? existingHistory.oldestLoadedActivityCursor
        : page.oldestLoadedActivityCursor,
    newestLoadedActivityCursor:
      mode === "older"
        ? (existingHistory.newestLoadedActivityCursor ?? null)
        : (page.newestLoadedActivityCursor ?? existingHistory.newestLoadedActivityCursor ?? null),
    oldestLoadedCommandExecutionCursor:
      mode === "newer"
        ? existingHistory.oldestLoadedCommandExecutionCursor
        : page.oldestLoadedCommandExecutionCursor,
  };
  if (
    messages === existingThread.messages &&
    activities === existingThread.activities &&
    commandExecutions === existingThread.commandExecutions &&
    turnDiffSummaries === existingThread.turnDiffSummaries &&
    existingHistory.stage === nextHistory.stage &&
    existingHistory.hasOlderMessages === nextHistory.hasOlderMessages &&
    existingHistory.hasNewerMessages === nextHistory.hasNewerMessages &&
    existingHistory.hasOlderCheckpoints === nextHistory.hasOlderCheckpoints &&
    existingHistory.hasOlderActivities === nextHistory.hasOlderActivities &&
    existingHistory.hasNewerActivities === nextHistory.hasNewerActivities &&
    existingHistory.hasOlderCommandExecutions === nextHistory.hasOlderCommandExecutions &&
    existingHistory.oldestLoadedMessageCursor === nextHistory.oldestLoadedMessageCursor &&
    areUnknownEqual(
      existingHistory.newestLoadedMessageCursor,
      nextHistory.newestLoadedMessageCursor,
    ) &&
    existingHistory.oldestLoadedCheckpointTurnCount ===
      nextHistory.oldestLoadedCheckpointTurnCount &&
    areUnknownEqual(
      existingHistory.oldestLoadedActivityCursor,
      nextHistory.oldestLoadedActivityCursor,
    ) &&
    areUnknownEqual(
      existingHistory.newestLoadedActivityCursor,
      nextHistory.newestLoadedActivityCursor,
    ) &&
    existingHistory.oldestLoadedCommandExecutionCursor ===
      nextHistory.oldestLoadedCommandExecutionCursor
  ) {
    return state;
  }

  const threads = updateThread(state.threads, threadId, (thread) =>
    thread !== existingThread
      ? thread
      : {
          ...thread,
          messages,
          activities,
          commandExecutions,
          turnDiffSummaries,
          history: nextHistory,
        },
  );
  return withHistoryCoverage({ ...state, threads }, threadId, page, state);
}

export function prependOlderThreadActivitiesPage(
  state: AppState,
  threadId: ThreadId,
  page: OrchestrationThreadHistoryPage,
  expectedGeneration: number,
): AppState {
  const existingThread = state.threads.find((thread) => thread.id === threadId);
  if (!existingThread || !existingThread.detailsLoaded) {
    return state;
  }
  const existingHistory = ensureThreadHistoryState(existingThread.history);
  if (existingHistory.generation !== expectedGeneration) {
    return state;
  }

  const activities = prependOlderActivities(existingThread.activities, page.activities);
  const hasOlderActivities = page.hasOlderActivities;
  const oldestLoadedActivityCursor = page.oldestLoadedActivityCursor;
  const hasAnyOlderHistory =
    existingHistory.hasOlderMessages ||
    existingHistory.hasOlderCheckpoints ||
    hasOlderActivities ||
    existingHistory.hasOlderCommandExecutions;
  const stage =
    existingHistory.stage === "backfilling" || existingHistory.stage === "error"
      ? existingHistory.stage
      : hasAnyOlderHistory
        ? "tail"
        : "complete";
  const nextHistory: ThreadHistoryState = {
    ...existingHistory,
    stage,
    hasOlderActivities,
    oldestLoadedActivityCursor,
  };
  if (
    activities === existingThread.activities &&
    existingHistory.stage === nextHistory.stage &&
    existingHistory.hasOlderActivities === hasOlderActivities &&
    areUnknownEqual(existingHistory.oldestLoadedActivityCursor, oldestLoadedActivityCursor)
  ) {
    return state;
  }

  const threads = updateThread(state.threads, threadId, (thread) =>
    thread !== existingThread ? thread : { ...thread, activities, history: nextHistory },
  );
  return withHistoryCoverage({ ...state, threads }, threadId, page, state);
}

export function markThreadHistoryBackfilling(state: AppState, threadId: ThreadId): AppState {
  const threads = updateThread(state.threads, threadId, (thread) => {
    const history = ensureThreadHistoryState(thread.history);
    if (!thread.detailsLoaded || history.stage === "backfilling") {
      return thread;
    }
    return {
      ...thread,
      history: {
        ...history,
        stage: "backfilling",
      },
    };
  });
  return threads === state.threads ? state : { ...state, threads };
}

/** Release an interrupted request without losing its cursors or claiming full coverage. */
export function cancelThreadHistoryBackfill(
  state: AppState,
  threadId: ThreadId,
  expectedGeneration: number,
): AppState {
  const threads = updateThread(state.threads, threadId, (thread) => {
    const history = ensureThreadHistoryState(thread.history);
    if (
      !thread.detailsLoaded ||
      history.generation !== expectedGeneration ||
      history.stage !== "backfilling"
    )
      return thread;
    return { ...thread, history: { ...history, stage: "tail" } };
  });
  return threads === state.threads ? state : { ...state, threads };
}

export function markThreadHistoryComplete(
  state: AppState,
  threadId: ThreadId,
  expectedGeneration: number,
): AppState {
  const threads = updateThread(state.threads, threadId, (thread) => {
    const history = ensureThreadHistoryState(thread.history);
    if (!thread.detailsLoaded || history.generation !== expectedGeneration) {
      return thread;
    }
    const nextStage = history.hasOlderActivities ? "tail" : "complete";
    if (history.stage === nextStage) {
      return thread;
    }
    return {
      ...thread,
      history: {
        ...history,
        stage: nextStage,
      },
    };
  });
  return threads === state.threads ? state : { ...state, threads };
}

export function markThreadHistoryError(
  state: AppState,
  threadId: ThreadId,
  expectedGeneration: number,
): AppState {
  const threads = updateThread(state.threads, threadId, (thread) => {
    const history = ensureThreadHistoryState(thread.history);
    if (!thread.detailsLoaded || history.generation !== expectedGeneration) {
      return thread;
    }
    return {
      ...thread,
      history: {
        ...history,
        stage: "error",
      },
    };
  });
  return threads === state.threads ? state : { ...state, threads };
}

/**
 * @deprecated Use `syncThreadTailDetails`.
 */
export function syncThreadDetails(
  state: AppState,
  threadId: ThreadId,
  details: OrchestrationThreadTailDetails,
): AppState {
  return syncThreadTailDetails(state, threadId, details);
}

export function drainBufferedThreadDetailEvents(
  state: AppState,
  threadId: ThreadId,
  detailSequence: number,
): AppState {
  const buffer = state.detailEventBufferByThreadId.get(threadId);
  if (buffer?.overflowSequence !== undefined && buffer.overflowSequence > detailSequence)
    return state;
  const bufferedEvents = buffer?.events;
  const stateWithoutBuffer = dropThreadDetailBuffer(state, threadId);
  if (!bufferedEvents || bufferedEvents.length === 0) {
    return stateWithoutBuffer;
  }

  const dedupedBufferedEvents = Array.from(
    new Map(
      bufferedEvents
        .filter((event) => event.sequence > detailSequence)
        .map((event) => [event.sequence, event] as const),
    ).values(),
  ).toSorted((left, right) => left.sequence - right.sequence);

  let nextState = stateWithoutBuffer;
  for (const event of dedupedBufferedEvents) {
    nextState = applyDomainEvent(nextState, event);
  }
  return nextState;
}

/**
 * Replaces one thread's rewind drafts with a `getRewindDrafts` response.
 * Ignored when a read that started later (another draft read or a startup
 * snapshot) has already landed.
 */
export function setThreadRewindDrafts(
  state: AppState,
  threadId: ThreadId,
  drafts: ReadonlyArray<RewindDraft>,
  ticket: number,
): AppState {
  const reads = state.rewindDraftReads;
  const newestTicket = Math.max(reads?.snapshotTicket ?? 0, reads?.ticketByThreadId[threadId] ?? 0);
  if (ticket < newestTicket) return state;
  if (!state.threads.some((thread) => thread.id === threadId)) return state;
  const threads = updateThread(state.threads, threadId, (thread) =>
    areUnknownEqual(thread.rewindDrafts, drafts) ? thread : { ...thread, rewindDrafts: drafts },
  );
  return {
    ...state,
    threads,
    rewindDraftReads: {
      snapshotTicket: reads?.snapshotTicket ?? 0,
      ticketByThreadId: { ...reads?.ticketByThreadId, [threadId]: ticket },
    },
  };
}

/**
 * @deprecated Production hydration now uses `syncStartupSnapshot`.
 * Keep this full-sync path for tests and debug-only callers.
 */
export function syncServerReadModel(
  state: AppState,
  readModel: OrchestrationStartupSnapshot,
): AppState {
  const projects = mapProjectsFromReadModel(
    readModel.projects.filter((project) => project.deletedAt === null),
    state.projects,
  );
  const existingThreadById = new Map(state.threads.map((thread) => [thread.id, thread] as const));
  const nextThreads = readModel.threads
    .filter((thread) => thread.deletedAt === null)
    .map((thread) => {
      const existingThread = existingThreadById.get(thread.id);
      const detailFields = mapThreadTailFieldsFromReadModel(
        {
          messages: thread.messages,
          checkpoints: thread.checkpoints,
          activities: thread.activities,
          commandExecutions: existingThread?.commandExecutions ?? [],
          tasks: thread.tasks,
          tasksTurnId: thread.tasksTurnId,
          tasksUpdatedAt: thread.tasksUpdatedAt,
          tasksTracking: thread.tasksTracking ?? null,
          hasOlderMessages: false,
          hasOlderCheckpoints: false,
          hasOlderActivities: false,
          hasOlderCommandExecutions: ensureThreadHistoryState(existingThread?.history)
            .hasOlderCommandExecutions,
          oldestLoadedMessageCursor:
            thread.messages.length > 0
              ? {
                  createdAt: thread.messages[0]!.createdAt,
                  messageId: thread.messages[0]!.id,
                }
              : null,
          oldestLoadedCheckpointTurnCount: thread.checkpoints[0]?.checkpointTurnCount ?? null,
          oldestLoadedActivityCursor:
            thread.activities.length > 0
              ? {
                  sequenceIsNull: thread.activities[0]!.sequence === undefined,
                  sequence: thread.activities[0]!.sequence ?? null,
                  createdAt: thread.activities[0]!.createdAt,
                  activityId: thread.activities[0]!.id,
                }
              : null,
          oldestLoadedCommandExecutionCursor: ensureThreadHistoryState(existingThread?.history)
            .oldestLoadedCommandExecutionCursor,
          ...(thread.sessionNotes !== undefined ? { sessionNotes: thread.sessionNotes } : {}),
          ...(thread.threadReferences !== undefined
            ? { threadReferences: thread.threadReferences }
            : {}),
        },
        existingThread,
      );
      return buildThreadFromReadModel(
        thread,
        existingThread,
        existingThread?.detailsLoaded
          ? {
              ...detailFields,
              history: ensureThreadHistoryState(existingThread.history),
            }
          : detailFields,
      );
    });
  const threads = arraysShallowEqual(nextThreads, state.threads) ? state.threads : nextThreads;
  return {
    ...state,
    projects,
    planningWorkflows: readModel.planningWorkflows.filter(
      (workflow) => workflow.deletedAt === null,
    ),
    codeReviewWorkflows: readModel.codeReviewWorkflows.filter(
      (workflow) => workflow.deletedAt === null,
    ),
    investigationWorkflows: readModel.investigationWorkflows.filter(
      (workflow) => workflow.deletedAt === null,
    ),
    threads,
    pinRevision: readModel.pinRevision ?? 0,
    threadsHydrated: true,
    lastAppliedSequence: Math.max(state.lastAppliedSequence, readModel.snapshotSequence),
    // A full snapshot supersedes any in-flight detail fetch and its buffered deltas.
    detailEventBufferByThreadId: new Map(),
  };
}

export function markThreadVisited(
  state: AppState,
  threadId: ThreadId,
  visitedAt?: string,
): AppState {
  return markThreadsVisited(state, [threadId], visitedAt);
}

/** Batch read acknowledgement; retains individual completion-clock skew rules. */
export function markThreadsVisited(
  state: AppState,
  threadIds: readonly ThreadId[],
  visitedAt = new Date().toISOString(),
): AppState {
  if (!threadIds.length) return state;
  const selected = new Set(threadIds);
  let changed = false;
  const threads = state.threads.map((thread) => {
    if (!selected.has(thread.id)) return thread;
    const requestedVisitedAtMs = Date.parse(visitedAt);
    const completedAt = thread.latestTurn?.completedAt;
    const completedAtMs = completedAt ? Date.parse(completedAt) : NaN;
    const at =
      completedAt &&
      Number.isFinite(completedAtMs) &&
      Number.isFinite(requestedVisitedAtMs) &&
      completedAtMs > requestedVisitedAtMs &&
      completedAtMs - requestedVisitedAtMs <= MAX_VISITED_COMPLETION_CLOCK_SKEW_MS
        ? completedAt
        : visitedAt;
    const visitedAtMs = Date.parse(at);
    const previousVisitedAtMs = thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : NaN;
    if (
      Number.isFinite(previousVisitedAtMs) &&
      Number.isFinite(visitedAtMs) &&
      previousVisitedAtMs >= visitedAtMs
    )
      return thread;
    changed = true;
    return { ...thread, lastVisitedAt: at };
  });
  return changed ? { ...state, threads } : state;
}

export function markThreadUnread(state: AppState, threadId: ThreadId): AppState {
  const threads = updateThread(state.threads, threadId, (thread) => {
    if (!thread.latestTurn?.completedAt) return thread;
    const latestTurnCompletedAtMs = Date.parse(thread.latestTurn.completedAt);
    if (Number.isNaN(latestTurnCompletedAtMs)) return thread;
    const unreadVisitedAt = new Date(latestTurnCompletedAtMs - 1).toISOString();
    if (thread.lastVisitedAt === unreadVisitedAt) return thread;
    return { ...thread, lastVisitedAt: unreadVisitedAt };
  });
  return threads === state.threads ? state : { ...state, threads };
}

export function toggleProject(state: AppState, projectId: Project["id"]): AppState {
  return {
    ...state,
    projects: state.projects.map((p) => (p.id === projectId ? { ...p, expanded: !p.expanded } : p)),
  };
}

export function setProjectExpanded(
  state: AppState,
  projectId: Project["id"],
  expanded: boolean,
): AppState {
  let changed = false;
  const projects = state.projects.map((p) => {
    if (p.id !== projectId || p.expanded === expanded) return p;
    changed = true;
    return { ...p, expanded };
  });
  return changed ? { ...state, projects } : state;
}

export function reorderProjects(
  state: AppState,
  draggedProjectId: Project["id"],
  targetProjectId: Project["id"],
): AppState {
  if (draggedProjectId === targetProjectId) return state;
  const draggedIndex = state.projects.findIndex((project) => project.id === draggedProjectId);
  const targetIndex = state.projects.findIndex((project) => project.id === targetProjectId);
  if (draggedIndex < 0 || targetIndex < 0) return state;
  const projects = [...state.projects];
  const [draggedProject] = projects.splice(draggedIndex, 1);
  if (!draggedProject) return state;
  projects.splice(targetIndex, 0, draggedProject);
  return { ...state, projects };
}

export function setError(state: AppState, threadId: ThreadId, error: string | null): AppState {
  const threads = updateThread(state.threads, threadId, (t) => {
    if (t.error === error) return t;
    return { ...t, error };
  });
  return threads === state.threads ? state : { ...state, threads };
}

export function setChangedFilesExpandedForThread(
  state: AppState,
  threadId: ThreadId,
  expanded: boolean,
): AppState {
  const currentEntry = state.changedFilesExpandedByThreadId[threadId];
  const currentExpanded = currentEntry ?? true;
  if (currentExpanded === expanded) {
    return state;
  }
  const next = { ...state.changedFilesExpandedByThreadId };
  if (expanded) {
    delete next[threadId];
  } else {
    next[threadId] = false;
  }
  return { ...state, changedFilesExpandedByThreadId: next };
}

export function pruneChangedFilesExpandedForThreads(
  state: AppState,
  activeThreadIds: Iterable<ThreadId>,
): AppState {
  const activeSet = new Set(activeThreadIds);
  const currentEntries = Object.entries(state.changedFilesExpandedByThreadId);
  if (currentEntries.length === 0) return state;
  let changed = false;
  const next: Record<ThreadId, boolean> = {};
  for (const [threadId, expanded] of currentEntries) {
    if (activeSet.has(threadId as ThreadId)) {
      next[threadId as ThreadId] = expanded;
    } else {
      changed = true;
    }
  }
  return changed ? { ...state, changedFilesExpandedByThreadId: next } : state;
}

export function setThreadBranch(
  state: AppState,
  threadId: ThreadId,
  branch: string | null,
  worktreePath: string | null,
): AppState {
  const threads = updateThread(state.threads, threadId, (t) => {
    if (t.branch === branch && t.worktreePath === worktreePath) return t;
    const cwdChanged = t.worktreePath !== worktreePath;
    return {
      ...t,
      branch,
      worktreePath,
      ...(cwdChanged ? { session: null } : {}),
    };
  });
  return threads === state.threads ? state : { ...state, threads };
}

// ── Zustand store ────────────────────────────────────────────────────

interface AppStore extends AppState {
  invalidateThreadDetails: (options?: { preserveThreadIds?: Iterable<ThreadId> }) => void;
  evictThreadDetails: (threadIds: Iterable<ThreadId>) => void;
  syncServerReadModel: (readModel: OrchestrationStartupSnapshot) => void;
  setThreadRewindDrafts: (
    threadId: ThreadId,
    drafts: ReadonlyArray<RewindDraft>,
    ticket: number,
  ) => void;
  syncStartupSnapshot: (
    readModel: OrchestrationStartupSnapshot,
    options?: { rewindDraftReadTicket?: number },
  ) => void;
  syncThreadTailDetails: (threadId: ThreadId, details: OrchestrationThreadTailDetails) => void;
  prependOlderThreadHistoryPage: (
    threadId: ThreadId,
    page: OrchestrationThreadHistoryPage,
    expectedGeneration: number,
  ) => void;
  mergeAnchoredThreadHistoryPage: (
    threadId: ThreadId,
    page: OrchestrationThreadHistoryPage,
    expectedGeneration: number,
  ) => void;
  appendNewerThreadHistoryPage: (
    threadId: ThreadId,
    page: OrchestrationThreadHistoryPage,
    expectedGeneration: number,
  ) => void;
  prependOlderThreadActivitiesPage: (
    threadId: ThreadId,
    page: OrchestrationThreadHistoryPage,
    expectedGeneration: number,
  ) => void;
  markThreadHistoryBackfilling: (threadId: ThreadId) => void;
  cancelThreadHistoryBackfill: (threadId: ThreadId, expectedGeneration: number) => void;
  markThreadHistoryComplete: (threadId: ThreadId, expectedGeneration: number) => void;
  markThreadHistoryError: (threadId: ThreadId, expectedGeneration: number) => void;
  syncThreadDetails: (threadId: ThreadId, details: OrchestrationThreadTailDetails) => void;
  beginThreadDetailLoad: (threadId: ThreadId) => void;
  clearThreadDetailBuffer: (threadId: ThreadId) => void;
  resetThreadDetailBuffer: (threadId: ThreadId) => void;
  resetBackendState: (incarnation: string) => void;
  drainBufferedThreadDetailEvents: (threadId: ThreadId, detailSequence: number) => void;
  applyDomainEvent: (event: OrchestrationEvent) => void;
  applyDomainEventBatch: (events: ReadonlyArray<OrchestrationEvent>) => void;
  markThreadVisited: (threadId: ThreadId, visitedAt?: string) => void;
  markThreadsVisited: (threadIds: readonly ThreadId[], visitedAt?: string) => void;
  markThreadUnread: (threadId: ThreadId) => void;
  toggleProject: (projectId: Project["id"]) => void;
  setProjectExpanded: (projectId: Project["id"], expanded: boolean) => void;
  reorderProjects: (draggedProjectId: Project["id"], targetProjectId: Project["id"]) => void;
  setError: (threadId: ThreadId, error: string | null) => void;
  setThreadBranch: (threadId: ThreadId, branch: string | null, worktreePath: string | null) => void;
  setChangedFilesExpandedForThread: (threadId: ThreadId, expanded: boolean) => void;
  pruneChangedFilesExpandedForThreads: (activeThreadIds: Iterable<ThreadId>) => void;
}

export const useStore = create<AppStore>((set) => ({
  ...readPersistedState(),
  invalidateThreadDetails: (options) => set((state) => invalidateThreadDetails(state, options)),
  evictThreadDetails: (threadIds) => set((state) => evictThreadDetails(state, threadIds)),
  syncServerReadModel: (readModel) =>
    set((state) =>
      updateEnvironment(state, "local", (scoped) => syncServerReadModel(scoped, readModel)),
    ),
  setThreadRewindDrafts: (threadId, drafts, ticket) =>
    set((state) => setThreadRewindDrafts(state, threadId, drafts, ticket)),
  syncStartupSnapshot: (readModel, options) =>
    set((state) =>
      updateEnvironment(state, "local", (scoped) =>
        syncStartupSnapshot(scoped, readModel, options),
      ),
    ),
  syncThreadTailDetails: (threadId, details) =>
    set((state) => syncThreadTailDetails(state, threadId, details)),
  prependOlderThreadHistoryPage: (threadId, page, expectedGeneration) =>
    set((state) => prependOlderThreadHistoryPage(state, threadId, page, expectedGeneration)),
  mergeAnchoredThreadHistoryPage: (threadId, page, expectedGeneration) =>
    set((state) =>
      prependOlderThreadHistoryPage(state, threadId, page, expectedGeneration, "anchored"),
    ),
  appendNewerThreadHistoryPage: (threadId, page, expectedGeneration) =>
    set((state) =>
      prependOlderThreadHistoryPage(state, threadId, page, expectedGeneration, "newer"),
    ),
  prependOlderThreadActivitiesPage: (threadId, page, expectedGeneration) =>
    set((state) => prependOlderThreadActivitiesPage(state, threadId, page, expectedGeneration)),
  markThreadHistoryBackfilling: (threadId) =>
    set((state) => markThreadHistoryBackfilling(state, threadId)),
  cancelThreadHistoryBackfill: (threadId, expectedGeneration) =>
    set((state) => cancelThreadHistoryBackfill(state, threadId, expectedGeneration)),
  markThreadHistoryComplete: (threadId, expectedGeneration) =>
    set((state) => markThreadHistoryComplete(state, threadId, expectedGeneration)),
  markThreadHistoryError: (threadId, expectedGeneration) =>
    set((state) => markThreadHistoryError(state, threadId, expectedGeneration)),
  syncThreadDetails: (threadId, details) =>
    set((state) => syncThreadDetails(state, threadId, details)),
  beginThreadDetailLoad: (threadId) => set((state) => beginThreadDetailLoad(state, threadId)),
  clearThreadDetailBuffer: (threadId) => set((state) => clearThreadDetailBuffer(state, threadId)),
  resetThreadDetailBuffer: (threadId) =>
    set((state) => {
      const existing = state.detailEventBufferByThreadId.get(threadId);
      const buffers = new Map(state.detailEventBufferByThreadId);
      if (existing) buffers.set(threadId, { retainers: existing.retainers, events: [] });
      const threads = updateThread(state.threads, threadId, (thread) => ({
        ...thread,
        history: {
          ...ensureThreadHistoryState(thread.history),
          generation: ensureThreadHistoryState(thread.history).generation + 1,
        },
      }));
      return { ...state, threads, detailEventBufferByThreadId: buffers };
    }),
  resetBackendState: (incarnation) =>
    set((state) => ({
      ...createInitialState(),
      // Keep the current sidebar as the reconciliation seed. The fresh snapshot
      // replaces its backend fields while retaining order/expansion by cwd.
      projects: state.projects,
      threads: state.threads.filter((row) => row.environmentId && row.environmentId !== "local"),
      environmentSequences: state.environmentSequences,
      environmentSnapshots: state.environmentSnapshots,
      detailEventBufferByThreadId: new Map(
        [...state.detailEventBufferByThreadId].filter(([id]) =>
          state.threads.some(
            (thread) =>
              thread.id === id && thread.environmentId && thread.environmentId !== "local",
          ),
        ),
      ),
      detailCoverageByThreadId: new Map(
        [...(state.detailCoverageByThreadId ?? [])].filter(([id]) =>
          state.threads.some(
            (thread) =>
              thread.id === id && thread.environmentId && thread.environmentId !== "local",
          ),
        ),
      ),
      changedFilesExpandedByThreadId: state.changedFilesExpandedByThreadId,
      backendIncarnation: incarnation,
      backendGeneration: (state.backendGeneration ?? 0) + 1,
    })),
  drainBufferedThreadDetailEvents: (threadId, detailSequence) =>
    set((state) => drainBufferedThreadDetailEvents(state, threadId, detailSequence)),
  applyDomainEvent: (event) =>
    set((state) =>
      updateEnvironment(state, "local", (state) => {
        const nextState = applyDomainEvent(state, event);
        const nextLastAppliedSequence = Math.max(nextState.lastAppliedSequence, event.sequence);
        return nextLastAppliedSequence === nextState.lastAppliedSequence
          ? nextState
          : { ...nextState, lastAppliedSequence: nextLastAppliedSequence };
      }),
    ),
  applyDomainEventBatch: (events) =>
    set((state) =>
      updateEnvironment(state, "local", (state) => {
        if (events.length === 0) {
          return state;
        }
        // Hydration never moves this cursor. Only committed stream batches and
        // global snapshots can deduplicate an entire event across all entities.
        const batch = createDomainEventBatch();
        const committedBefore = state.lastAppliedSequence;
        let nextState: AppState = state;
        let maxSequence = committedBefore;
        for (const event of events) {
          if (event.sequence <= committedBefore) {
            continue;
          }
          nextState = applyDomainEvent(nextState, event, batch);
          if (event.sequence > maxSequence) {
            maxSequence = event.sequence;
          }
        }
        const nextLastAppliedSequence = Math.max(nextState.lastAppliedSequence, maxSequence);
        if (nextState === state && nextLastAppliedSequence === state.lastAppliedSequence) {
          return state;
        }
        return nextLastAppliedSequence === nextState.lastAppliedSequence
          ? nextState
          : { ...nextState, lastAppliedSequence: nextLastAppliedSequence };
      }),
    ),
  markThreadVisited: (threadId, visitedAt) =>
    set((state) => persistReadStateChange(state, markThreadVisited(state, threadId, visitedAt))),
  markThreadsVisited: (threadIds, visitedAt) =>
    set((state) => persistReadStateChange(state, markThreadsVisited(state, threadIds, visitedAt))),
  markThreadUnread: (threadId) =>
    set((state) => persistReadStateChange(state, markThreadUnread(state, threadId))),
  toggleProject: (projectId) => set((state) => toggleProject(state, projectId)),
  setProjectExpanded: (projectId, expanded) =>
    set((state) => setProjectExpanded(state, projectId, expanded)),
  reorderProjects: (draggedProjectId, targetProjectId) =>
    set((state) => reorderProjects(state, draggedProjectId, targetProjectId)),
  setError: (threadId, error) => set((state) => setError(state, threadId, error)),
  setThreadBranch: (threadId, branch, worktreePath) =>
    set((state) => setThreadBranch(state, threadId, branch, worktreePath)),
  setChangedFilesExpandedForThread: (threadId, expanded) =>
    set((state) => setChangedFilesExpandedForThread(state, threadId, expanded)),
  pruneChangedFilesExpandedForThreads: (activeThreadIds) =>
    set((state) => pruneChangedFilesExpandedForThreads(state, activeThreadIds)),
}));

// Persist state changes with debouncing to avoid localStorage thrashing
useStore.subscribe((state, previous) => {
  const projectsChanged =
    state.projects !== previous.projects &&
    (state.projects.length !== previous.projects.length ||
      state.projects.some(
        (project, index) =>
          project.cwd !== previous.projects[index]?.cwd ||
          project.expanded !== previous.projects[index]?.expanded,
      ));
  if (
    projectsChanged ||
    state.changedFilesExpandedByThreadId !== previous.changedFilesExpandedByThreadId
  )
    debouncedPersistState.maybeExecute(state);
});

// Flush pending writes synchronously before page unload to prevent data loss.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => {
    debouncedPersistState.flush();
  });
}

registerBrowserResourceReader("store", () => {
  const state = useStore.getState();
  const buffers = [...state.detailEventBufferByThreadId.values()];
  return {
    retainedThreads: state.threads.filter((thread) => thread.messages.length > 0).length,
    retainedMessages: state.threads.reduce((sum, thread) => sum + thread.messages.length, 0),
    hydrationBuffers: buffers.length,
    hydrationEvents: buffers.reduce((sum, buffer) => sum + buffer.events.length, 0),
    hydrationBytes: buffers.reduce((sum, buffer) => sum + (buffer.bytes ?? 0), 0),
    coverageThreads: state.detailCoverageByThreadId?.size ?? 0,
  };
});

export function StoreProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    persistState(useStore.getState());
  }, []);
  return createElement(Fragment, null, children);
}
