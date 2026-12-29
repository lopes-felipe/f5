import { applyDomainEvent } from "./applyDomainEvent";
import { QueryClient } from "@tanstack/react-query";
import * as nativeApi from "./nativeApi";
import {
  fetchAndSyncThreadDetail,
  clearInFlightOrchestrationRpcRequests,
} from "./lib/orchestrationReactQuery";
import { createOrchestrationEventRouter } from "./orchestration/eventRouter";
import {
  CommandId,
  DEFAULT_MODEL_BY_PROVIDER,
  InvestigationWorkflowId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationThreadTailDetails,
  type RewindDraft,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  beginThreadDetailLoad,
  clearThreadDetailBuffer,
  drainBufferedThreadDetailEvents,
  invalidateThreadDetails,
  markThreadUnread,
  markThreadVisited,
  markThreadsVisited,
  persistState,
  prependOlderThreadActivitiesPage,
  pruneChangedFilesExpandedForThreads,
  reorderProjects,
  setChangedFilesExpandedForThread,
  setThreadRewindDrafts,
  syncServerReadModel,
  syncStartupSnapshot,
  syncThreadDetails,
  syncThreadTailDetails,
  updateEnvironment,
  prependOlderThreadHistoryPage,
  useStore,
  type AppState,
} from "./store";
import { hasUnseenCompletion, resolveThreadStatusForThread } from "./threadStatus";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type Thread } from "./types";
import { createEmptyThreadHistoryState, ensureThreadHistoryState } from "./lib/threadHistory";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

type OrchestrationGetThreadDetailsResult = OrchestrationThreadTailDetails;

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ThreadId.makeUnsafe("thread-1"),
    codexThreadId: null,
    projectId: ProjectId.makeUnsafe("project-1"),
    title: "Thread",
    model: "gpt-5-codex",
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    session: null,
    messages: [],
    commandExecutions: [],
    turnDiffSummaries: [],
    activities: [],
    detailsLoaded: true,
    history: createEmptyThreadHistoryState(),
    proposedPlans: [],
    compaction: null,
    tasks: [],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    sessionNotes: null,
    threadReferences: [],
    error: null,
    createdAt: "2026-02-13T00:00:00.000Z",
    archivedAt: null,
    lastInteractionAt: "2026-02-13T00:00:00.000Z",
    estimatedContextTokens: null,
    estimatedThinkingTokens: null,
    modelContextWindowTokens: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  };
}

function makeState(thread: Thread): AppState {
  return {
    projects: [
      {
        id: ProjectId.makeUnsafe("project-1"),
        name: "Project",
        cwd: "/tmp/project",
        model: "gpt-5-codex",
        createdAt: "2026-02-13T00:00:00.000Z",
        expanded: true,
        scripts: [],
        memories: [],
      },
    ],
    planningWorkflows: [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
    threads: [thread],
    threadsHydrated: true,
    lastAppliedSequence: 0,
    detailEventBufferByThreadId: new Map(),
    changedFilesExpandedByThreadId: {},
  };
}

it("keeps local rows and cursors when reconciling an environment with the same path", () => {
  const localThread = makeThread();
  const local = { ...makeState(localThread), lastAppliedSequence: 11 };
  const environmentId = "a".repeat(32);
  const projectId = ProjectId.makeUnsafe("remote-project");
  const thread = makeThread({ id: ThreadId.makeUnsafe("remote-thread"), projectId });
  const remote = updateEnvironment(local, environmentId, (scoped) => ({
    ...scoped,
    projects: [{ ...local.projects[0]!, id: projectId }],
    threads: [thread],
    lastAppliedSequence: 8,
  }));
  expect(remote.projects.map((project) => [project.cwd, project.environmentId])).toEqual([
    ["/tmp/project", undefined],
    ["/tmp/project", environmentId],
  ]);
  expect(remote.threads).toEqual([localThread, { ...thread, environmentId }]);
  expect(remote.lastAppliedSequence).toBe(11);
  expect(remote.environmentSequences).toEqual({ [environmentId]: 8 });
  const refreshed = updateEnvironment(remote, "local", (scoped) => ({
    ...scoped,
    lastAppliedSequence: 12,
  }));
  expect(refreshed.threads).toEqual(remote.threads);
  expect(refreshed.environmentSequences).toEqual({ [environmentId]: 8 });
});

function makeReadModelThread(overrides: Partial<OrchestrationReadModel["threads"][number]>) {
  return {
    id: ThreadId.makeUnsafe("thread-1"),
    projectId: ProjectId.makeUnsafe("project-1"),
    title: "Thread",
    model: "gpt-5.3-codex",
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: "2026-02-27T00:00:00.000Z",
    archivedAt: null,
    lastInteractionAt: "2026-02-27T00:00:00.000Z",
    updatedAt: "2026-02-27T00:00:00.000Z",
    deletedAt: null,
    estimatedContextTokens: null,
    estimatedThinkingTokens: null,
    modelContextWindowTokens: null,
    messages: [],
    activities: [],
    proposedPlans: [],
    tasks: [],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    compaction: null,
    checkpoints: [],
    session: null,
    ...overrides,
  } satisfies OrchestrationReadModel["threads"][number];
}

function makeReadModel(thread: OrchestrationReadModel["threads"][number]): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: "2026-02-27T00:00:00.000Z",
    projects: [
      {
        id: ProjectId.makeUnsafe("project-1"),
        title: "Project",
        workspaceRoot: "/tmp/project",
        defaultModel: "gpt-5.3-codex",
        createdAt: "2026-02-27T00:00:00.000Z",
        updatedAt: "2026-02-27T00:00:00.000Z",
        deletedAt: null,
        scripts: [],
        memories: [],
      },
    ],
    planningWorkflows: [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
    threads: [thread],
  };
}

function makeReadModelProject(
  overrides: Partial<OrchestrationReadModel["projects"][number]>,
): OrchestrationReadModel["projects"][number] {
  return {
    id: ProjectId.makeUnsafe("project-1"),
    title: "Project",
    workspaceRoot: "/tmp/project",
    defaultModel: "gpt-5.3-codex",
    createdAt: "2026-02-27T00:00:00.000Z",
    updatedAt: "2026-02-27T00:00:00.000Z",
    deletedAt: null,
    scripts: [],
    memories: [],
    ...overrides,
  };
}

function makeReadModelInvestigationWorkflow(
  overrides: Partial<OrchestrationReadModel["investigationWorkflows"][number]> = {},
): OrchestrationReadModel["investigationWorkflows"][number] {
  const now = "2026-02-27T00:00:00.000Z";
  return {
    id: InvestigationWorkflowId.makeUnsafe("investigation-workflow-1"),
    projectId: ProjectId.makeUnsafe("project-1"),
    title: "Investigation workflow",
    slug: "investigation-workflow",
    problemPrompt: "Investigate the issue",
    branch: null,
    selfReviewEnabled: false,
    investigatorA: {
      label: "Investigator A",
      slot: { provider: "codex", model: "gpt-5-codex" },
      investigationThreadId: ThreadId.makeUnsafe("investigator-a"),
      investigationStatus: "running",
      investigationTurnId: null,
      investigationMessageId: null,
      crossReviewThreadId: null,
      crossReviewStatus: "not_started",
      crossReviewTurnId: null,
      crossReviewMessageId: null,
      selfReviewThreadId: null,
      selfReviewStatus: "not_started",
      selfReviewTurnId: null,
      selfReviewMessageId: null,
      error: null,
      updatedAt: now,
    },
    investigatorB: {
      label: "Investigator B",
      slot: { provider: "claudeAgent", model: "claude-sonnet-4-6" },
      investigationThreadId: ThreadId.makeUnsafe("investigator-b"),
      investigationStatus: "running",
      investigationTurnId: null,
      investigationMessageId: null,
      crossReviewThreadId: null,
      crossReviewStatus: "not_started",
      crossReviewTurnId: null,
      crossReviewMessageId: null,
      selfReviewThreadId: null,
      selfReviewStatus: "not_started",
      selfReviewTurnId: null,
      selfReviewMessageId: null,
      error: null,
      updatedAt: now,
    },
    synthesis: {
      slot: { provider: "codex", model: "gpt-5-codex" },
      threadId: null,
      status: "not_started",
      pinnedTurnId: null,
      pinnedAssistantMessageId: null,
      error: null,
      updatedAt: now,
    },
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeThreadDetails(
  overrides: Partial<OrchestrationGetThreadDetailsResult> = {},
): OrchestrationGetThreadDetailsResult {
  return {
    threadId: ThreadId.makeUnsafe("thread-1"),
    messages: [],
    checkpoints: [],
    activities: [],
    commandExecutions: [],
    proposedPlans: [],
    tasks: [],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    sessionNotes: null,
    threadReferences: [],
    hasOlderMessages: false,
    hasOlderCheckpoints: false,
    hasOlderActivities: false,
    hasOlderCommandExecutions: false,
    oldestLoadedMessageCursor: null,
    oldestLoadedCheckpointTurnCount: null,
    oldestLoadedActivityCursor: null,
    oldestLoadedCommandExecutionCursor: null,
    detailSequence: 1,
    ...overrides,
  };
}

describe("unlisted thread detail hydration", () => {
  const threadId = ThreadId.makeUnsafe("thread-1");
  const emptyState = () => ({ ...makeState(makeThread()), threads: [] });

  it("opens a thread from detail before it appears in the shell", () => {
    const details = makeThreadDetails({
      thread: makeReadModelThread({ title: "Just created" }),
      messages: [
        {
          id: MessageId.makeUnsafe("detail-message"),
          role: "user",
          text: "Hello",
          turnId: null,
          streaming: false,
          createdAt: "2026-01-02T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
        },
      ],
    });
    const state = syncThreadTailDetails(emptyState(), threadId, details);
    expect(state.threads).toHaveLength(1);
    expect(state.threads[0]).toMatchObject({
      id: threadId,
      title: "Just created",
      detailsLoaded: true,
    });
    expect(state.threads[0]?.messages.map((message) => message.id)).toEqual(["detail-message"]);
  });

  it.each([
    undefined,
    null,
    makeReadModelThread({ deletedAt: "2026-01-02T00:00:00Z" }),
    makeReadModelThread({ archivedAt: "2026-01-02T00:00:00Z" }),
    makeReadModelThread({ id: ThreadId.makeUnsafe("another-thread") }),
  ])("does not seed missing, removed, or mismatched threads: %j", (thread) => {
    const state = emptyState();
    expect(syncThreadTailDetails(state, threadId, makeThreadDetails({ thread }))).toBe(state);
  });

  it("does not resurrect a thread from a tail older than the shell", () => {
    const state = { ...emptyState(), lastAppliedSequence: 3 };
    expect(
      syncThreadTailDetails(
        state,
        threadId,
        makeThreadDetails({ thread: makeReadModelThread({}) }),
      ),
    ).toBe(state);
  });

  it("preserves newer shell metadata when an earlier detail request finishes", () => {
    const state = makeState(makeThread({ title: "Newer shell title" }));
    const next = syncThreadTailDetails(
      state,
      threadId,
      makeThreadDetails({ thread: makeReadModelThread({ title: "Earlier title" }) }),
    );
    expect(next.threads[0]?.title).toBe("Newer shell title");
  });

  it("leaves a newly listed thread unloaded when a pre-creation read finishes", () => {
    const state = makeState(makeThread({ detailsLoaded: false }));
    const missing = makeThreadDetails({ thread: null, detailSequence: 0 });
    expect(syncThreadTailDetails(state, threadId, missing)).toBe(state);
    expect(
      syncThreadTailDetails(state, threadId, makeThreadDetails({})).threads[0]?.detailsLoaded,
    ).toBe(true);
  });
});

function makeEvent<TType extends OrchestrationEvent["type"]>(
  type: TType,
  payload: Extract<OrchestrationEvent, { type: TType }>["payload"],
  overrides: Partial<OrchestrationEvent> = {},
): OrchestrationEvent {
  return {
    sequence: 1,
    eventId: EventId.makeUnsafe(`event-${type}`),
    aggregateKind: type.startsWith("project.") ? "project" : "thread",
    aggregateId:
      "projectId" in payload
        ? (payload.projectId ?? ProjectId.makeUnsafe("project-1"))
        : "threadId" in payload
          ? payload.threadId
          : ThreadId.makeUnsafe("thread-1"),
    occurredAt: "2026-04-01T09:05:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type,
    payload,
    ...overrides,
  } as OrchestrationEvent;
}

describe("store pure functions", () => {
  it("markThreadVisited clamps to a near-future completed turn timestamp", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-25T12:00:00.000Z"));
    try {
      const latestTurnCompletedAt = "2026-02-25T12:00:30.000Z";
      const initialState = makeState(
        makeThread({
          latestTurn: {
            turnId: TurnId.makeUnsafe("turn-1"),
            state: "completed",
            requestedAt: "2026-02-25T11:59:00.000Z",
            startedAt: "2026-02-25T11:59:30.000Z",
            completedAt: latestTurnCompletedAt,
            assistantMessageId: null,
          },
          lastVisitedAt: "2026-02-25T11:59:00.000Z",
        }),
      );

      const next = markThreadVisited(initialState, ThreadId.makeUnsafe("thread-1"));

      expect(next.threads[0]?.lastVisitedAt).toBe(latestTurnCompletedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it("markThreadVisited does not clamp far-future completed turn timestamps", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-25T12:00:00.000Z"));
    try {
      const initialState = makeState(
        makeThread({
          latestTurn: {
            turnId: TurnId.makeUnsafe("turn-1"),
            state: "completed",
            requestedAt: "2026-02-25T12:28:00.000Z",
            startedAt: "2026-02-25T12:28:30.000Z",
            completedAt: "2026-02-25T12:30:00.000Z",
            assistantMessageId: null,
          },
          lastVisitedAt: "2026-02-25T11:59:00.000Z",
        }),
      );

      const next = markThreadVisited(initialState, ThreadId.makeUnsafe("thread-1"));

      expect(next.threads[0]?.lastVisitedAt).toBe("2026-02-25T12:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("markThreadVisited keeps the requested timestamp when completion is in the past", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-25T12:00:00.000Z"));
    try {
      const initialState = makeState(
        makeThread({
          latestTurn: {
            turnId: TurnId.makeUnsafe("turn-1"),
            state: "completed",
            requestedAt: "2026-02-25T11:58:00.000Z",
            startedAt: "2026-02-25T11:58:30.000Z",
            completedAt: "2026-02-25T11:59:00.000Z",
            assistantMessageId: null,
          },
          lastVisitedAt: "2026-02-25T11:57:00.000Z",
        }),
      );

      const next = markThreadVisited(initialState, ThreadId.makeUnsafe("thread-1"));

      expect(next.threads[0]?.lastVisitedAt).toBe("2026-02-25T12:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("markThreadUnread moves lastVisitedAt before completion for a completed thread", () => {
    const latestTurnCompletedAt = "2026-02-25T12:30:00.000Z";
    const initialState = makeState(
      makeThread({
        latestTurn: {
          turnId: TurnId.makeUnsafe("turn-1"),
          state: "completed",
          requestedAt: "2026-02-25T12:28:00.000Z",
          startedAt: "2026-02-25T12:28:30.000Z",
          completedAt: latestTurnCompletedAt,
          assistantMessageId: null,
        },
        lastVisitedAt: "2026-02-25T12:35:00.000Z",
      }),
    );

    const next = markThreadUnread(initialState, ThreadId.makeUnsafe("thread-1"));

    const updatedThread = next.threads[0];
    expect(updatedThread).toBeDefined();
    expect(updatedThread?.lastVisitedAt).toBe("2026-02-25T12:29:59.999Z");
    expect(Date.parse(updatedThread?.lastVisitedAt ?? "")).toBeLessThan(
      Date.parse(latestTurnCompletedAt),
    );
  });

  it("markThreadUnread does not change a thread without a completed turn", () => {
    const initialState = makeState(
      makeThread({
        latestTurn: null,
        lastVisitedAt: "2026-02-25T12:35:00.000Z",
      }),
    );

    const next = markThreadUnread(initialState, ThreadId.makeUnsafe("thread-1"));

    expect(next).toEqual(initialState);
  });

  it("reorderProjects moves a project to a target index", () => {
    const project1 = ProjectId.makeUnsafe("project-1");
    const project2 = ProjectId.makeUnsafe("project-2");
    const project3 = ProjectId.makeUnsafe("project-3");
    const state: AppState = {
      projects: [
        {
          id: project1,
          name: "Project 1",
          cwd: "/tmp/project-1",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
          createdAt: "2026-02-27T00:00:00.000Z",
          expanded: true,
          scripts: [],
          memories: [],
        },
        {
          id: project2,
          name: "Project 2",
          cwd: "/tmp/project-2",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
          createdAt: "2026-02-27T00:00:00.000Z",
          expanded: true,
          scripts: [],
          memories: [],
        },
        {
          id: project3,
          name: "Project 3",
          cwd: "/tmp/project-3",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
          createdAt: "2026-02-27T00:00:00.000Z",
          expanded: true,
          scripts: [],
          memories: [],
        },
      ],
      planningWorkflows: [],
      codeReviewWorkflows: [],
      investigationWorkflows: [],
      threads: [],
      threadsHydrated: true,
      lastAppliedSequence: 0,
      detailEventBufferByThreadId: new Map(),
      changedFilesExpandedByThreadId: {},
    };

    const next = reorderProjects(state, project1, project3);

    expect(next.projects.map((project) => project.id)).toEqual([project2, project3, project1]);
  });

  it("persistState records collapsed project CWDs explicitly", () => {
    const localStorage = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage });

    const collapsedProjectId = ProjectId.makeUnsafe("project-collapsed");
    const expandedProjectId = ProjectId.makeUnsafe("project-expanded");
    const state: AppState = {
      projects: [
        {
          id: collapsedProjectId,
          name: "Collapsed project",
          cwd: "/tmp/project-collapsed",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
          createdAt: "2026-02-27T00:00:00.000Z",
          expanded: false,
          scripts: [],
          memories: [],
        },
        {
          id: expandedProjectId,
          name: "Expanded project",
          cwd: "/tmp/project-expanded",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
          createdAt: "2026-02-27T00:00:00.000Z",
          expanded: true,
          scripts: [],
          memories: [],
        },
      ],
      planningWorkflows: [],
      codeReviewWorkflows: [],
      investigationWorkflows: [],
      threads: [],
      threadsHydrated: true,
      lastAppliedSequence: 0,
      detailEventBufferByThreadId: new Map(),
      changedFilesExpandedByThreadId: {},
    };

    persistState(state);

    const persisted = JSON.parse(localStorage.getItem("t3code:renderer-state:v8") ?? "{}") as {
      collapsedProjectCwds?: string[];
      expandedProjectCwds?: string[];
    };
    expect(persisted.collapsedProjectCwds).toEqual(["/tmp/project-collapsed"]);
    expect(persisted.expandedProjectCwds).toEqual(["/tmp/project-expanded"]);
  });
});

function makeRewindDraft(overrides: Partial<RewindDraft> = {}): RewindDraft {
  return {
    operationId: CommandId.makeUnsafe("rewind-op-1"),
    targetMessageId: MessageId.makeUnsafe("message-1"),
    restoreFiles: false,
    error: null,
    text: "try again",
    attachments: [],
    state: "completed",
    ...overrides,
  };
}

describe("setThreadRewindDrafts", () => {
  it("replaces one thread's drafts", () => {
    const state = makeState(makeThread({ rewindDrafts: [] }));
    const draft = makeRewindDraft();

    const next = setThreadRewindDrafts(state, ThreadId.makeUnsafe("thread-1"), [draft], 1);

    expect(next.threads[0]?.rewindDrafts).toEqual([draft]);
  });

  it("keeps the thread object when the drafts are unchanged", () => {
    const draft = makeRewindDraft();
    const thread = makeThread({ rewindDrafts: [draft] });

    const next = setThreadRewindDrafts(
      makeState(thread),
      ThreadId.makeUnsafe("thread-1"),
      [{ ...draft }],
      1,
    );

    expect(next.threads[0]).toBe(thread);
  });

  it("ignores unknown threads", () => {
    const state = makeState(makeThread());

    const next = setThreadRewindDrafts(
      state,
      ThreadId.makeUnsafe("missing"),
      [makeRewindDraft()],
      1,
    );

    expect(next).toBe(state);
  });

  it("drops a draft read that started before the newest one", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const newer = makeRewindDraft({ state: "completed" });
    const older = makeRewindDraft({ state: "provider-pending" });

    const afterNewer = setThreadRewindDrafts(makeState(makeThread()), threadId, [newer], 2);
    const next = setThreadRewindDrafts(afterNewer, threadId, [older], 1);

    expect(next.threads[0]?.rewindDrafts).toEqual([newer]);
  });
});

describe("rewind draft read order across startup snapshots", () => {
  const threadId = ThreadId.makeUnsafe("thread-1");
  const pending = makeRewindDraft({ state: "provider-pending" });
  const completed = makeRewindDraft({ state: "completed" });

  it("keeps a newer draft read when an older startup snapshot lands after it", () => {
    const initial = makeState(makeThread({ rewindDrafts: [pending] }));
    // The snapshot request starts first, then the revert lands and ChatView
    // reads the drafts. The snapshot response arrives last.
    const snapshotTicket = 1;
    const afterDraftRead = setThreadRewindDrafts(initial, threadId, [completed], 2);

    const next = syncStartupSnapshot(
      afterDraftRead,
      makeReadModel(makeReadModelThread({ rewindDrafts: [pending] })),
      { rewindDraftReadTicket: snapshotTicket },
    );

    expect(next.threads[0]?.rewindDrafts).toEqual([completed]);
  });

  it("drops a draft read that lands after a newer startup snapshot", () => {
    const initial = makeState(makeThread({ rewindDrafts: [pending] }));
    const afterSnapshot = syncStartupSnapshot(
      initial,
      makeReadModel(makeReadModelThread({ rewindDrafts: [completed] })),
      { rewindDraftReadTicket: 2 },
    );

    const next = setThreadRewindDrafts(afterSnapshot, threadId, [pending], 1);

    expect(next.threads[0]?.rewindDrafts).toEqual([completed]);
  });

  it("applies snapshot drafts again once a newer snapshot supersedes the draft read", () => {
    const initial = makeState(makeThread({ rewindDrafts: [] }));
    const afterDraftRead = setThreadRewindDrafts(initial, threadId, [completed], 1);

    const next = syncStartupSnapshot(
      afterDraftRead,
      makeReadModel(makeReadModelThread({ rewindDrafts: [] })),
      { rewindDraftReadTicket: 2 },
    );

    expect(next.threads[0]?.rewindDrafts).toEqual([]);
    expect(next.rewindDraftReads).toEqual({ snapshotTicket: 2, ticketByThreadId: {} });
  });
});

describe("store read model sync", () => {
  it("syncs active investigation workflows from full read model snapshots", () => {
    const initialState = makeState(makeThread());
    const activeInvestigationWorkflow = makeReadModelInvestigationWorkflow();
    const deletedInvestigationWorkflow = makeReadModelInvestigationWorkflow({
      id: InvestigationWorkflowId.makeUnsafe("investigation-workflow-deleted"),
      slug: "investigation-workflow-deleted",
      deletedAt: "2026-02-27T00:10:00.000Z",
    });
    const readModel = {
      ...makeReadModel(makeReadModelThread({})),
      investigationWorkflows: [activeInvestigationWorkflow, deletedInvestigationWorkflow],
    };

    const next = syncServerReadModel(initialState, readModel);

    expect(next.investigationWorkflows).toEqual([activeInvestigationWorkflow]);
  });

  it("preserves server-owned model slugs without an active session", () => {
    const initialState = makeState(makeThread());
    const readModel = makeReadModel(
      makeReadModelThread({
        model: "unsupported-provider-model",
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]?.model).toBe("unsupported-provider-model");
  });

  it("seeds lastVisitedAt from lastInteractionAt for newly hydrated threads", () => {
    const initialState: AppState = {
      projects: [],
      planningWorkflows: [],
      codeReviewWorkflows: [],
      investigationWorkflows: [],
      threads: [],
      threadsHydrated: false,
      lastAppliedSequence: 0,
      detailEventBufferByThreadId: new Map(),
      changedFilesExpandedByThreadId: {},
    };
    const readModel = makeReadModel(
      makeReadModelThread({
        lastInteractionAt: "2026-02-27T00:05:00.000Z",
        updatedAt: "2026-02-27T00:10:00.000Z",
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]?.lastVisitedAt).toBe("2026-02-27T00:05:00.000Z");
  });

  it("maps token usage metadata from the read model and reuses the existing thread when unchanged", () => {
    const initialThread = makeThread({
      model: "gpt-5.4",
      estimatedContextTokens: 45_000,
      modelContextWindowTokens: 1_050_000,
      createdAt: "2026-02-27T00:00:00.000Z",
      lastInteractionAt: "2026-02-27T00:00:00.000Z",
      lastVisitedAt: "2026-02-27T00:00:00.000Z",
    });
    const initialState = makeState(initialThread);
    const readModel = makeReadModel(
      makeReadModelThread({
        model: "gpt-5.4",
        estimatedContextTokens: 45_000,
        modelContextWindowTokens: 1_050_000,
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]).toBe(initialThread);
    expect(next.threads[0]?.estimatedContextTokens).toBe(45_000);
    expect(next.threads[0]?.modelContextWindowTokens).toBe(1_050_000);
  });

  it("maps the live thinking-token estimate from the read model", () => {
    const initialThread = makeThread({
      model: "claude-sonnet-4-6",
      estimatedThinkingTokens: null,
      createdAt: "2026-02-27T00:00:00.000Z",
      lastInteractionAt: "2026-02-27T00:00:00.000Z",
      lastVisitedAt: "2026-02-27T00:00:00.000Z",
    });
    const initialState = makeState(initialThread);
    const readModel = makeReadModel(
      makeReadModelThread({
        model: "claude-sonnet-4-6",
        estimatedThinkingTokens: 3_200,
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]?.estimatedThinkingTokens).toBe(3_200);
  });

  it("keeps known rewind drafts when a read model omits them", () => {
    const draft = makeRewindDraft();
    const initialThread = makeThread({
      model: "gpt-5.3-codex",
      createdAt: "2026-02-27T00:00:00.000Z",
      lastInteractionAt: "2026-02-27T00:00:00.000Z",
      lastVisitedAt: "2026-02-27T00:00:00.000Z",
      rewindDrafts: [draft],
    });

    const next = syncServerReadModel(
      makeState(initialThread),
      makeReadModel(makeReadModelThread({})),
    );

    expect(next.threads[0]?.rewindDrafts).toEqual([draft]);
  });

  it("clears rewind drafts when a read model reports none", () => {
    const initialThread = makeThread({ rewindDrafts: [makeRewindDraft()] });

    const next = syncServerReadModel(
      makeState(initialThread),
      makeReadModel(makeReadModelThread({ rewindDrafts: [] })),
    );

    expect(next.threads[0]?.rewindDrafts).toEqual([]);
  });

  it("preserves the current project order when syncing incoming read model updates", () => {
    const project1 = ProjectId.makeUnsafe("project-1");
    const project2 = ProjectId.makeUnsafe("project-2");
    const project3 = ProjectId.makeUnsafe("project-3");
    const initialState: AppState = {
      projects: [
        {
          id: project2,
          name: "Project 2",
          cwd: "/tmp/project-2",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
          createdAt: "2026-02-27T00:00:00.000Z",
          expanded: true,
          scripts: [],
          memories: [],
        },
        {
          id: project1,
          name: "Project 1",
          cwd: "/tmp/project-1",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
          createdAt: "2026-02-27T00:00:00.000Z",
          expanded: true,
          scripts: [],
          memories: [],
        },
      ],
      planningWorkflows: [],
      codeReviewWorkflows: [],
      investigationWorkflows: [],
      threads: [],
      threadsHydrated: true,
      lastAppliedSequence: 0,
      detailEventBufferByThreadId: new Map(),
      changedFilesExpandedByThreadId: {},
    };
    const readModel: OrchestrationReadModel = {
      snapshotSequence: 2,
      updatedAt: "2026-02-27T00:00:00.000Z",
      projects: [
        makeReadModelProject({
          id: project1,
          title: "Project 1",
          workspaceRoot: "/tmp/project-1",
        }),
        makeReadModelProject({
          id: project2,
          title: "Project 2",
          workspaceRoot: "/tmp/project-2",
        }),
        makeReadModelProject({
          id: project3,
          title: "Project 3",
          workspaceRoot: "/tmp/project-3",
        }),
      ],
      planningWorkflows: [],
      codeReviewWorkflows: [],
      investigationWorkflows: [],
      threads: [],
    };

    const next = syncServerReadModel(initialState, readModel);

    expect(next.projects.map((project) => project.id)).toEqual([project2, project1, project3]);
  });

  it("maps archivedAt from the read model", () => {
    const initialState = makeState(makeThread());
    const readModel = makeReadModel(
      makeReadModelThread({
        archivedAt: "2026-03-10T09:00:00.000Z",
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]?.archivedAt).toBe("2026-03-10T09:00:00.000Z");
  });

  it("maps assistant reasoning text from the read model", () => {
    const initialState = makeState(makeThread());
    const readModel = makeReadModel(
      makeReadModelThread({
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-1"),
            role: "assistant",
            text: "final answer",
            reasoningText: "private chain summary",
            turnId: null,
            streaming: false,
            createdAt: "2026-03-10T09:00:00.000Z",
            updatedAt: "2026-03-10T09:00:01.000Z",
          },
        ],
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]?.messages[0]?.reasoningText).toBe("private chain summary");
  });

  it("maps user skill call metadata from the read model", () => {
    const initialState = makeState(makeThread());
    const readModel = makeReadModel(
      makeReadModelThread({
        messages: [
          {
            id: MessageId.makeUnsafe("user-skill-1"),
            role: "user",
            text: "$review target",
            skillCall: { name: "review" },
            turnId: null,
            streaming: false,
            createdAt: "2026-03-10T09:00:00.000Z",
            updatedAt: "2026-03-10T09:00:01.000Z",
          },
        ],
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]?.messages[0]?.skillCall).toEqual({ name: "review" });
  });

  it("updates authorship from refreshed read models even when the message text is unchanged", () => {
    const message = {
      id: MessageId.makeUnsafe("automated-message"),
      role: "user" as const,
      text: "scheduled prompt",
      turnId: null,
      streaming: false,
      createdAt: "2026-03-10T09:00:00.000Z",
      updatedAt: "2026-03-10T09:00:01.000Z",
    };
    const initial = syncServerReadModel(
      makeState(makeThread()),
      makeReadModel(makeReadModelThread({ messages: [message] })),
    );
    const next = syncServerReadModel(
      initial,
      makeReadModel(makeReadModelThread({ messages: [{ ...message, authorship: "automation" }] })),
    );
    expect(next.threads[0]?.messages[0]?.authorship).toBe("automation");
  });

  it("maps persisted thread tasks from the read model", () => {
    const initialState = makeState(makeThread());
    const readModel = makeReadModel(
      makeReadModelThread({
        tasks: [
          {
            id: "task-1",
            content: "Run tests",
            activeForm: "Running tests",
            status: "in_progress",
          },
        ],
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]?.tasks).toEqual([
      {
        id: "task-1",
        content: "Run tests",
        activeForm: "Running tests",
        status: "in_progress",
      },
    ]);
  });

  it("reuses thread object references when the incoming snapshot is unchanged", () => {
    const initialThread = makeThread({
      model: "gpt-5.3-codex",
      createdAt: "2026-02-27T00:00:00.000Z",
      lastInteractionAt: "2026-02-27T00:00:00.000Z",
      latestTurn: {
        turnId: TurnId.makeUnsafe("turn-1"),
        state: "completed",
        requestedAt: "2026-03-10T09:00:00.000Z",
        startedAt: "2026-03-10T09:00:00.000Z",
        completedAt: "2026-03-10T09:00:01.000Z",
        assistantMessageId: MessageId.makeUnsafe("assistant-1"),
      },
      session: {
        provider: "codex",
        providerInstanceId: null,
        status: "ready",
        orchestrationStatus: "ready",
        activeTurnId: undefined,
        createdAt: "2026-03-10T09:00:02.000Z",
        updatedAt: "2026-03-10T09:00:02.000Z",
      },
      messages: [
        {
          id: MessageId.makeUnsafe("assistant-1"),
          role: "assistant",
          text: "final answer",
          reasoningText: "reasoning",
          createdAt: "2026-03-10T09:00:00.000Z",
          completedAt: "2026-03-10T09:00:01.000Z",
          streaming: false,
          attachments: [
            {
              type: "image",
              id: "attachment-1",
              name: "diagram.png",
              mimeType: "image/png",
              sizeBytes: 123,
              previewUrl: "/attachments/attachment-1",
              sourceUrl: "/attachments/attachment-1",
            },
          ],
        },
      ],
      proposedPlans: [
        {
          id: "plan-1",
          turnId: TurnId.makeUnsafe("turn-1"),
          planMarkdown: "# Plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-03-10T09:00:00.000Z",
          updatedAt: "2026-03-10T09:00:01.000Z",
        },
      ],
      turnDiffSummaries: [
        {
          turnId: TurnId.makeUnsafe("turn-1"),
          completedAt: "2026-03-10T09:00:01.000Z",
          status: "ready",
          assistantMessageId: MessageId.makeUnsafe("assistant-1"),
          checkpointTurnCount: 1,
          checkpointRef: "checkpoint-1" as Thread["turnDiffSummaries"][number]["checkpointRef"],
          files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 0 }],
        },
      ],
      activities: [
        {
          id: EventId.makeUnsafe("activity-1"),
          tone: "tool",
          kind: "tool.completed",
          summary: "Ran command",
          payload: { itemType: "command_execution", command: "bun run lint" },
          turnId: TurnId.makeUnsafe("turn-1"),
          createdAt: "2026-03-10T09:00:00.500Z",
        },
      ],
      tasks: [
        {
          id: "task-1",
          content: "Run tests",
          activeForm: "Running tests",
          status: "in_progress",
        },
      ],
      lastVisitedAt: "2026-03-10T09:00:03.000Z",
    });
    const initialState = makeState(initialThread);
    const readModel = makeReadModel(
      makeReadModelThread({
        latestTurn: {
          turnId: TurnId.makeUnsafe("turn-1"),
          state: "completed",
          requestedAt: "2026-03-10T09:00:00.000Z",
          startedAt: "2026-03-10T09:00:00.000Z",
          completedAt: "2026-03-10T09:00:01.000Z",
          assistantMessageId: MessageId.makeUnsafe("assistant-1"),
        },
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-03-10T09:00:02.000Z",
        },
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-1"),
            role: "assistant",
            text: "final answer",
            reasoningText: "reasoning",
            attachments: [
              {
                type: "image",
                id: "attachment-1",
                name: "diagram.png",
                mimeType: "image/png",
                sizeBytes: 123,
              },
            ],
            turnId: null,
            streaming: false,
            createdAt: "2026-03-10T09:00:00.000Z",
            updatedAt: "2026-03-10T09:00:01.000Z",
          },
        ],
        proposedPlans: [
          {
            id: "plan-1",
            turnId: TurnId.makeUnsafe("turn-1"),
            planMarkdown: "# Plan",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: "2026-03-10T09:00:00.000Z",
            updatedAt: "2026-03-10T09:00:01.000Z",
          },
        ],
        checkpoints: [
          {
            turnId: TurnId.makeUnsafe("turn-1"),
            checkpointTurnCount: 1,
            checkpointRef:
              "checkpoint-1" as OrchestrationReadModel["threads"][number]["checkpoints"][number]["checkpointRef"],
            status: "ready",
            files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 0 }],
            assistantMessageId: MessageId.makeUnsafe("assistant-1"),
            completedAt: "2026-03-10T09:00:01.000Z",
          },
        ],
        activities: [
          {
            id: EventId.makeUnsafe("activity-1"),
            tone: "tool",
            kind: "tool.completed",
            summary: "Ran command",
            payload: { itemType: "command_execution", command: "bun run lint" },
            turnId: TurnId.makeUnsafe("turn-1"),
            createdAt: "2026-03-10T09:00:00.500Z",
          },
        ],
        tasks: [
          {
            id: "task-1",
            content: "Run tests",
            activeForm: "Running tests",
            status: "in_progress",
          },
        ],
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]).toBe(initialThread);
    expect(next.threads[0]?.messages).toBe(initialThread.messages);
    expect(next.threads[0]?.activities).toBe(initialThread.activities);
    expect(next.threads[0]?.turnDiffSummaries).toBe(initialThread.turnDiffSummaries);
    expect(next.threads[0]?.proposedPlans).toBe(initialThread.proposedPlans);
    expect(next.threads[0]?.tasks).toBe(initialThread.tasks);
  });

  it("reuses unchanged nested collections when only one message updates", () => {
    const initialThread = makeThread({
      messages: [
        {
          id: MessageId.makeUnsafe("assistant-1"),
          role: "assistant",
          text: "old answer",
          createdAt: "2026-03-10T09:00:00.000Z",
          completedAt: "2026-03-10T09:00:01.000Z",
          streaming: false,
        },
      ],
      activities: [
        {
          id: EventId.makeUnsafe("activity-1"),
          tone: "tool",
          kind: "tool.completed",
          summary: "Ran command",
          payload: { itemType: "command_execution", command: "bun run lint" },
          turnId: TurnId.makeUnsafe("turn-1"),
          createdAt: "2026-03-10T09:00:00.500Z",
        },
      ],
      tasks: [
        {
          id: "task-1",
          content: "Run tests",
          activeForm: "Running tests",
          status: "in_progress",
        },
      ],
    });
    const initialState = makeState(initialThread);
    const readModel = makeReadModel(
      makeReadModelThread({
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-1"),
            role: "assistant",
            text: "new answer",
            turnId: null,
            streaming: false,
            createdAt: "2026-03-10T09:00:00.000Z",
            updatedAt: "2026-03-10T09:00:02.000Z",
          },
        ],
        activities: [
          {
            id: EventId.makeUnsafe("activity-1"),
            tone: "tool",
            kind: "tool.completed",
            summary: "Ran command",
            payload: { itemType: "command_execution", command: "bun run lint" },
            turnId: TurnId.makeUnsafe("turn-1"),
            createdAt: "2026-03-10T09:00:00.500Z",
          },
        ],
        tasks: [
          {
            id: "task-1",
            content: "Run tests",
            activeForm: "Running tests",
            status: "in_progress",
          },
        ],
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]).not.toBe(initialThread);
    expect(next.threads[0]?.messages).not.toBe(initialThread.messages);
    expect(next.threads[0]?.activities).toBe(initialThread.activities);
    expect(next.threads[0]?.tasks).toBe(initialThread.tasks);
  });

  it("sanitizes transport-only session errors from snapshot sync", () => {
    const initialState = makeState(makeThread());
    const readModel = makeReadModel(
      makeReadModelThread({
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "WebSocket connection closed.",
          updatedAt: "2026-03-10T09:00:00.000Z",
        },
      }),
    );

    const next = syncServerReadModel(initialState, readModel);

    expect(next.threads[0]?.session?.lastError).toBeUndefined();
    expect(next.threads[0]?.error).toBeNull();
  });

  it("syncStartupSnapshot clears unloaded thread details", () => {
    const turnId = TurnId.makeUnsafe("turn-1");
    const initialState = makeState(
      makeThread({
        detailsLoaded: false,
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-stale"),
            role: "assistant",
            text: "stale",
            createdAt: "2026-03-10T09:00:00.000Z",
            completedAt: "2026-03-10T09:00:01.000Z",
            streaming: false,
          },
        ],
        turnDiffSummaries: [
          {
            turnId,
            completedAt: "2026-03-10T09:00:01.000Z",
            status: "ready",
            assistantMessageId: MessageId.makeUnsafe("assistant-stale"),
            checkpointTurnCount: 1,
            checkpointRef: "checkpoint-1" as Thread["turnDiffSummaries"][number]["checkpointRef"],
            files: [],
          },
        ],
        tasks: [
          {
            id: "task-stale",
            content: "Stale task",
            activeForm: "Stale task",
            status: "pending",
          },
        ],
        tasksTurnId: turnId,
        tasksUpdatedAt: "2026-03-10T09:00:02.000Z",
      }),
    );

    const next = syncStartupSnapshot(initialState, makeReadModel(makeReadModelThread({})));

    expect(next.threads[0]?.detailsLoaded).toBe(false);
    expect(next.threads[0]?.messages).toEqual([]);
    expect(next.threads[0]?.turnDiffSummaries).toEqual([]);
    expect(next.threads[0]?.tasks).toEqual([]);
    expect(next.threads[0]?.tasksTurnId).toBeNull();
    expect(next.threads[0]?.tasksUpdatedAt).toBeNull();
  });

  it("syncStartupSnapshot preserves previously loaded thread details", () => {
    const turnId = TurnId.makeUnsafe("turn-1");
    const existingThread = makeThread({
      detailsLoaded: true,
      messages: [
        {
          id: MessageId.makeUnsafe("assistant-1"),
          role: "assistant",
          text: "persisted",
          createdAt: "2026-03-10T09:00:00.000Z",
          completedAt: "2026-03-10T09:00:01.000Z",
          streaming: false,
        },
      ],
      turnDiffSummaries: [
        {
          turnId,
          completedAt: "2026-03-10T09:00:01.000Z",
          status: "ready",
          assistantMessageId: MessageId.makeUnsafe("assistant-1"),
          checkpointTurnCount: 1,
          checkpointRef: "checkpoint-1" as Thread["turnDiffSummaries"][number]["checkpointRef"],
          files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 0 }],
        },
      ],
      tasks: [
        {
          id: "task-1",
          content: "Run tests",
          activeForm: "Running tests",
          status: "in_progress",
        },
      ],
      tasksTurnId: turnId,
      tasksUpdatedAt: "2026-03-10T09:00:02.000Z",
      sessionNotes: {
        title: "Session",
        currentState: "Working",
        taskSpecification: "Implement lazy loading",
        filesAndFunctions: "store.ts",
        workflow: "default",
        errorsAndCorrections: "none",
        codebaseAndSystemDocumentation: "notes",
        learnings: "learned",
        keyResults: "done",
        worklog: "started",
        updatedAt: "2026-03-10T09:00:02.000Z",
        sourceLastInteractionAt: "2026-03-10T09:00:02.000Z",
      },
      threadReferences: [
        {
          threadId: ThreadId.makeUnsafe("thread-related"),
          relation: "research",
          createdAt: "2026-03-10T09:00:03.000Z",
        },
      ],
    });
    const initialState = makeState(existingThread);

    const next = syncStartupSnapshot(initialState, makeReadModel(makeReadModelThread({})));

    expect(next.threads[0]?.detailsLoaded).toBe(true);
    expect(next.threads[0]?.messages).toBe(existingThread.messages);
    expect(next.threads[0]?.turnDiffSummaries).toBe(existingThread.turnDiffSummaries);
    expect(next.threads[0]?.tasks).toBe(existingThread.tasks);
    expect(next.threads[0]?.sessionNotes).toBe(existingThread.sessionNotes);
    expect(next.threads[0]?.threadReferences).toBe(existingThread.threadReferences);
  });

  it("syncStartupSnapshot ignores stale snapshots that would drop newer activities", () => {
    const existingActivity = {
      id: EventId.makeUnsafe("activity-file-change"),
      createdAt: "2026-03-10T09:00:03.000Z",
      kind: "tool.completed" as const,
      summary: "File change",
      tone: "tool" as const,
      turnId: TurnId.makeUnsafe("turn-1"),
      sequence: 10,
      payload: {
        itemType: "file_change",
        changedFiles: ["inline-diff-demo.txt"],
      },
    };
    const initialState = {
      ...makeState(
        makeThread({
          activities: [existingActivity],
          lastInteractionAt: "2026-03-10T09:00:03.000Z",
        }),
      ),
      lastAppliedSequence: 10,
    } satisfies AppState;

    const staleSnapshot = {
      ...makeReadModel(
        makeReadModelThread({
          activities: [],
          lastInteractionAt: "2026-03-10T09:00:01.000Z",
        }),
      ),
      snapshotSequence: 7,
    } satisfies OrchestrationReadModel;

    const next = syncStartupSnapshot(initialState, staleSnapshot);

    expect(next).toBe(initialState);
    expect(next.threads[0]?.activities).toBe(initialState.threads[0]?.activities);
    expect(next.lastAppliedSequence).toBe(10);
  });

  it("invalidateThreadDetails clears loaded non-visible thread details and preserves the active thread", () => {
    const visibleThreadId = ThreadId.makeUnsafe("thread-visible");
    const staleThreadId = ThreadId.makeUnsafe("thread-stale");
    const visibleThread = makeThread({
      id: visibleThreadId,
      detailsLoaded: true,
      messages: [
        {
          id: MessageId.makeUnsafe("assistant-visible"),
          role: "assistant",
          text: "visible",
          createdAt: "2026-03-10T09:00:00.000Z",
          completedAt: "2026-03-10T09:00:01.000Z",
          streaming: false,
        },
      ],
    });
    const staleThread = makeThread({
      id: staleThreadId,
      detailsLoaded: true,
      messages: [
        {
          id: MessageId.makeUnsafe("assistant-stale"),
          role: "assistant",
          text: "stale",
          createdAt: "2026-03-10T09:00:00.000Z",
          completedAt: "2026-03-10T09:00:01.000Z",
          streaming: false,
        },
      ],
      tasks: [
        {
          id: "task-stale",
          content: "Stale task",
          activeForm: "Stale task",
          status: "pending",
        },
      ],
    });
    const initialState = {
      ...makeState(visibleThread),
      threads: [visibleThread, staleThread],
      detailEventBufferByThreadId: new Map([[staleThreadId, { events: [], retainers: 1 }]]),
    } satisfies AppState;

    const next = invalidateThreadDetails(initialState, {
      preserveThreadIds: [visibleThreadId],
    });

    expect(next.threads[0]?.detailsLoaded).toBe(true);
    expect(next.threads[0]?.messages).toBe(visibleThread.messages);
    expect(next.threads[1]?.detailsLoaded).toBe(false);
    expect(next.threads[1]?.messages).toEqual([]);
    expect(next.threads[1]?.tasks).toEqual([]);
    expect(next.detailEventBufferByThreadId.size).toBe(0);
  });

  it("syncThreadDetails merges thread detail fields without advancing the stream cursor", () => {
    const turnId = TurnId.makeUnsafe("turn-1");
    const initialState = makeState(
      makeThread({
        detailsLoaded: false,
        messages: [],
        turnDiffSummaries: [],
        tasks: [],
        tasksTurnId: null,
        tasksUpdatedAt: null,
        sessionNotes: null,
        threadReferences: [],
      }),
    );
    const details = makeThreadDetails({
      messages: [
        {
          id: MessageId.makeUnsafe("assistant-1"),
          role: "assistant",
          text: "loaded",
          turnId,
          streaming: false,
          createdAt: "2026-03-10T09:00:00.000Z",
          updatedAt: "2026-03-10T09:00:01.000Z",
        },
      ],
      checkpoints: [
        {
          turnId,
          checkpointTurnCount: 1,
          checkpointRef:
            "checkpoint-1" as OrchestrationGetThreadDetailsResult["checkpoints"][number]["checkpointRef"],
          status: "ready",
          files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 0 }],
          assistantMessageId: MessageId.makeUnsafe("assistant-1"),
          completedAt: "2026-03-10T09:00:01.000Z",
        },
      ],
      tasks: [
        {
          id: "task-1",
          content: "Run tests",
          activeForm: "Running tests",
          status: "in_progress",
        },
      ],
      tasksTurnId: turnId,
      tasksUpdatedAt: "2026-03-10T09:00:02.000Z",
      sessionNotes: {
        title: "Session",
        currentState: "Working",
        taskSpecification: "Implement lazy loading",
        filesAndFunctions: "store.ts",
        workflow: "default",
        errorsAndCorrections: "none",
        codebaseAndSystemDocumentation: "notes",
        learnings: "learned",
        keyResults: "done",
        worklog: "started",
        updatedAt: "2026-03-10T09:00:02.000Z",
        sourceLastInteractionAt: "2026-03-10T09:00:02.000Z",
      },
      threadReferences: [
        {
          threadId: ThreadId.makeUnsafe("thread-related"),
          relation: "research",
          createdAt: "2026-03-10T09:00:03.000Z",
        },
      ],
      detailSequence: 9,
    });

    const next = syncThreadDetails(initialState, ThreadId.makeUnsafe("thread-1"), details);

    expect(next.threads[0]?.detailsLoaded).toBe(true);
    expect(next.threads[0]?.messages[0]?.text).toBe("loaded");
    expect(next.threads[0]?.turnDiffSummaries[0]?.checkpointTurnCount).toBe(1);
    expect(next.threads[0]?.tasks).toEqual(details.tasks);
    expect(next.threads[0]?.tasksTurnId).toBe(turnId);
    expect(next.threads[0]?.sessionNotes).toEqual(details.sessionNotes);
    expect(next.threads[0]?.threadReferences).toEqual(details.threadReferences);
    expect(next.lastAppliedSequence).toBe(initialState.lastAppliedSequence);
  });

  it("syncThreadTailDetails can preserve the global sequence cursor for partial warms", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const initialState = {
      ...makeState(
        makeThread({
          id: threadId,
          detailsLoaded: false,
          messages: [],
          turnDiffSummaries: [],
          tasks: [],
          tasksTurnId: null,
          tasksUpdatedAt: null,
        }),
      ),
      lastAppliedSequence: 10,
      detailEventBufferByThreadId: new Map([
        [
          threadId,
          {
            retainers: 1,
            events: [],
          },
        ],
      ]),
    } satisfies AppState;

    const next = syncThreadTailDetails(
      initialState,
      threadId,
      makeThreadDetails({
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-partial"),
            role: "assistant",
            text: "partial warm",
            turnId: null,
            streaming: false,
            createdAt: "2026-04-01T09:03:00.000Z",
            updatedAt: "2026-04-01T09:03:01.000Z",
          },
        ],
        detailSequence: 20,
      }),
    );

    expect(next.lastAppliedSequence).toBe(10);
    expect(next.detailEventBufferByThreadId.has(threadId)).toBe(false);
    expect(next.threads[0]?.detailsLoaded).toBe(true);
    expect(next.threads[0]?.messages[0]?.text).toBe("partial warm");
  });

  it("drainBufferedThreadDetailEvents discards stale events and applies newer ones in order", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const turnId = TurnId.makeUnsafe("turn-1");
    const initialState = {
      ...makeState(
        makeThread({
          detailsLoaded: true,
          messages: [],
          tasks: [],
          tasksTurnId: null,
          tasksUpdatedAt: null,
        }),
      ),
      detailEventBufferByThreadId: new Map([
        [
          threadId,
          {
            retainers: 1,
            events: [
              makeEvent(
                "thread.message-sent",
                {
                  threadId,
                  messageId: MessageId.makeUnsafe("assistant-stale"),
                  role: "assistant",
                  text: "stale",
                  reasoningText: undefined,
                  attachments: undefined,
                  turnId,
                  streaming: false,
                  createdAt: "2026-04-01T09:04:01.000Z",
                  updatedAt: "2026-04-01T09:04:01.000Z",
                },
                { sequence: 5 },
              ),
              makeEvent(
                "thread.message-sent",
                {
                  threadId,
                  messageId: MessageId.makeUnsafe("assistant-fresh"),
                  role: "assistant",
                  text: "fresh",
                  reasoningText: undefined,
                  attachments: undefined,
                  turnId,
                  streaming: false,
                  createdAt: "2026-04-01T09:04:02.000Z",
                  updatedAt: "2026-04-01T09:04:03.000Z",
                },
                { sequence: 6, occurredAt: "2026-04-01T09:05:06.000Z" },
              ),
            ],
          },
        ],
      ]),
    } satisfies AppState;

    const next = drainBufferedThreadDetailEvents(initialState, threadId, 5);

    expect(next.detailEventBufferByThreadId.has(threadId)).toBe(false);
    expect(next.threads[0]?.messages.map((message) => message.id)).toEqual([
      MessageId.makeUnsafe("assistant-fresh"),
    ]);
    expect(next.threads[0]?.lastInteractionAt).toBe("2026-04-01T09:05:06.000Z");
  });

  it("syncThreadDetails ignores stale detail payloads once a newer watermark was applied", () => {
    const initialState = {
      ...makeState(
        makeThread({
          detailsLoaded: true,
          messages: [
            {
              id: MessageId.makeUnsafe("assistant-current"),
              role: "assistant",
              text: "current",
              createdAt: "2026-04-01T09:04:00.000Z",
              completedAt: "2026-04-01T09:04:01.000Z",
              streaming: false,
            },
          ],
        }),
      ),
      lastAppliedSequence: 10,
      detailCoverageByThreadId: new Map([
        [
          ThreadId.makeUnsafe("thread-1"),
          { tailSequence: 0, latestMutation: 10, entities: new Map() },
        ],
      ]),
    } satisfies AppState;

    const next = syncThreadDetails(
      initialState,
      ThreadId.makeUnsafe("thread-1"),
      makeThreadDetails({
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-stale"),
            role: "assistant",
            text: "stale",
            turnId: null,
            streaming: false,
            createdAt: "2026-04-01T09:03:00.000Z",
            updatedAt: "2026-04-01T09:03:01.000Z",
          },
        ],
        detailSequence: 9,
      }),
    );

    expect(next).toEqual(initialState);
  });

  it("syncThreadDetails ignores stale tail payloads for an unloaded thread without a detail buffer", () => {
    const initialState = {
      ...makeState(
        makeThread({
          detailsLoaded: false,
          messages: [],
          turnDiffSummaries: [],
          tasks: [],
          tasksTurnId: null,
          tasksUpdatedAt: null,
        }),
      ),
      lastAppliedSequence: 10,
      detailCoverageByThreadId: new Map([
        [
          ThreadId.makeUnsafe("thread-1"),
          { tailSequence: 0, latestMutation: 10, entities: new Map() },
        ],
      ]),
    } satisfies AppState;

    const next = syncThreadDetails(
      initialState,
      ThreadId.makeUnsafe("thread-1"),
      makeThreadDetails({
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-stale-hidden"),
            role: "assistant",
            text: "stale hidden preload",
            turnId: null,
            streaming: false,
            createdAt: "2026-04-01T09:03:00.000Z",
            updatedAt: "2026-04-01T09:03:01.000Z",
          },
        ],
        detailSequence: 9,
      }),
    );

    expect(next).toEqual(initialState);
  });

  it("syncThreadDetails preserves already-backfilled history when a fresh tail sync arrives", () => {
    const initialState = {
      ...makeState(
        makeThread({
          detailsLoaded: true,
          messages: [
            {
              id: MessageId.makeUnsafe("assistant-older"),
              role: "assistant",
              text: "older",
              createdAt: "2026-04-01T09:02:00.000Z",
              completedAt: "2026-04-01T09:02:01.000Z",
              streaming: false,
            },
            {
              id: MessageId.makeUnsafe("assistant-tail"),
              role: "assistant",
              text: "tail",
              createdAt: "2026-04-01T09:04:00.000Z",
              completedAt: "2026-04-01T09:04:01.000Z",
              streaming: false,
            },
          ],
          turnDiffSummaries: [
            {
              turnId: TurnId.makeUnsafe("turn-older"),
              completedAt: "2026-04-01T09:02:01.000Z",
              status: "ready",
              assistantMessageId: MessageId.makeUnsafe("assistant-older"),
              checkpointTurnCount: 1,
              checkpointRef:
                "checkpoint-older" as Thread["turnDiffSummaries"][number]["checkpointRef"],
              files: [],
            },
            {
              turnId: TurnId.makeUnsafe("turn-tail"),
              completedAt: "2026-04-01T09:04:01.000Z",
              status: "ready",
              assistantMessageId: MessageId.makeUnsafe("assistant-tail"),
              checkpointTurnCount: 2,
              checkpointRef:
                "checkpoint-tail" as Thread["turnDiffSummaries"][number]["checkpointRef"],
              files: [],
            },
          ],
          history: {
            stage: "complete",
            hasOlderMessages: false,
            hasOlderCheckpoints: false,
            hasOlderActivities: false,
            hasOlderCommandExecutions: false,
            oldestLoadedMessageCursor: {
              createdAt: "2026-04-01T09:02:00.000Z",
              messageId: MessageId.makeUnsafe("assistant-older"),
            },
            oldestLoadedCheckpointTurnCount: 1,
            oldestLoadedActivityCursor: null,
            oldestLoadedCommandExecutionCursor: null,
            generation: 1,
          },
        }),
      ),
      lastAppliedSequence: 10,
    } satisfies AppState;

    const next = syncThreadDetails(
      initialState,
      ThreadId.makeUnsafe("thread-1"),
      makeThreadDetails({
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-tail"),
            role: "assistant",
            text: "tail",
            turnId: TurnId.makeUnsafe("turn-tail"),
            streaming: false,
            createdAt: "2026-04-01T09:04:00.000Z",
            updatedAt: "2026-04-01T09:04:01.000Z",
          },
        ],
        checkpoints: [
          {
            turnId: TurnId.makeUnsafe("turn-tail"),
            checkpointTurnCount: 2,
            checkpointRef:
              "checkpoint-tail" as OrchestrationGetThreadDetailsResult["checkpoints"][number]["checkpointRef"],
            status: "ready",
            files: [],
            assistantMessageId: MessageId.makeUnsafe("assistant-tail"),
            completedAt: "2026-04-01T09:04:01.000Z",
          },
        ],
        hasOlderMessages: true,
        hasOlderCheckpoints: true,
        hasOlderCommandExecutions: false,
        oldestLoadedMessageCursor: {
          createdAt: "2026-04-01T09:04:00.000Z",
          messageId: MessageId.makeUnsafe("assistant-tail"),
        },
        oldestLoadedCheckpointTurnCount: 2,
        oldestLoadedCommandExecutionCursor: null,
        detailSequence: 12,
      }),
    );

    expect(next.threads[0]?.messages.map((message) => message.id)).toEqual([
      MessageId.makeUnsafe("assistant-older"),
      MessageId.makeUnsafe("assistant-tail"),
    ]);
    expect(next.threads[0]?.turnDiffSummaries.map((summary) => summary.turnId)).toEqual([
      TurnId.makeUnsafe("turn-older"),
      TurnId.makeUnsafe("turn-tail"),
    ]);
    expect(next.threads[0]?.history).toMatchObject({
      stage: "complete",
      hasOlderMessages: false,
      hasOlderCheckpoints: false,
      hasOlderCommandExecutions: false,
      oldestLoadedMessageCursor: {
        createdAt: "2026-04-01T09:02:00.000Z",
        messageId: MessageId.makeUnsafe("assistant-older"),
      },
      oldestLoadedCheckpointTurnCount: 1,
      oldestLoadedCommandExecutionCursor: null,
      generation: 2,
    });
    expect(next.lastAppliedSequence).toBe(10);
  });

  it("prepends older activities and preserves them across a fresh tail sync", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const tailActivityId = EventId.makeUnsafe("activity-tail");
    const olderActivityId = EventId.makeUnsafe("activity-older");
    const initialState = makeState(
      makeThread({
        id: threadId,
        activities: [
          {
            id: tailActivityId,
            tone: "info",
            kind: "runtime.note",
            summary: "tail",
            payload: {},
            turnId: null,
            sequence: 2,
            createdAt: "2026-04-01T09:02:00.000Z",
          },
        ],
        history: {
          stage: "tail",
          hasOlderMessages: false,
          hasOlderCheckpoints: false,
          hasOlderActivities: true,
          hasOlderCommandExecutions: false,
          oldestLoadedMessageCursor: null,
          oldestLoadedCheckpointTurnCount: null,
          oldestLoadedActivityCursor: {
            sequenceIsNull: false,
            sequence: 2,
            createdAt: "2026-04-01T09:02:00.000Z",
            activityId: tailActivityId,
          },
          oldestLoadedCommandExecutionCursor: null,
          generation: 1,
        },
      }),
    );

    const withOlder = prependOlderThreadActivitiesPage(
      initialState,
      threadId,
      {
        threadId,
        messages: [],
        checkpoints: [],
        activities: [
          {
            id: olderActivityId,
            tone: "tool",
            kind: "tool.completed",
            summary: "older",
            payload: {},
            turnId: null,
            createdAt: "2026-04-01T09:01:00.000Z",
          },
        ],
        commandExecutions: [],
        hasOlderMessages: false,
        hasOlderCheckpoints: false,
        hasOlderActivities: false,
        hasOlderCommandExecutions: false,
        oldestLoadedMessageCursor: null,
        oldestLoadedCheckpointTurnCount: null,
        oldestLoadedActivityCursor: {
          sequenceIsNull: true,
          sequence: null,
          createdAt: "2026-04-01T09:01:00.000Z",
          activityId: olderActivityId,
        },
        oldestLoadedCommandExecutionCursor: null,
        detailSequence: 3,
      },
      1,
    );
    const refreshed = syncThreadTailDetails(
      withOlder,
      threadId,
      makeThreadDetails({
        activities: initialState.threads[0]!.activities,
        hasOlderActivities: true,
        oldestLoadedActivityCursor: ensureThreadHistoryState(initialState.threads[0]!.history)
          .oldestLoadedActivityCursor,
        detailSequence: 4,
      }),
    );

    expect(refreshed.threads[0]?.activities.map((activity) => activity.id)).toEqual([
      olderActivityId,
      tailActivityId,
    ]);
    expect(refreshed.threads[0]?.history).toMatchObject({
      stage: "complete",
      hasOlderActivities: false,
      oldestLoadedActivityCursor: {
        sequenceIsNull: true,
        activityId: olderActivityId,
      },
    });
  });

  it("preserves loaded resolved approvals and deduplicates pending cards on tail refresh", () => {
    const row = (id: string, sequence: number, kind: string, requestId?: string) => ({
      id: EventId.makeUnsafe(id),
      sequence,
      kind,
      tone: "info" as const,
      summary: id,
      payload: requestId ? { requestId } : {},
      turnId: null,
      createdAt: "2026-04-01T09:00:00.000Z",
    });
    const requested = row("requested", 1, "approval.requested", "done");
    const resolved = row("resolved", 2, "approval.resolved", "done");
    const pending = row("pending", 0, "approval.requested", "open");
    const tail = row("tail", 4, "runtime.note");
    const thread = makeThread({
      detailsLoaded: true,
      activities: [pending, requested, resolved, tail],
    });
    const details = makeThreadDetails({
      activities: [pending, tail],
      detailSequence: 10,
      hasOlderActivities: true,
      oldestLoadedActivityCursor: {
        sequenceIsNull: false,
        sequence: 4,
        createdAt: tail.createdAt,
        activityId: tail.id,
      },
    });
    const refreshed = syncThreadTailDetails(makeState(thread), thread.id, details);
    expect(refreshed.threads[0]!.activities.map((activity) => activity.id)).toEqual([
      pending.id,
      requested.id,
      resolved.id,
      tail.id,
    ]);
    const answer = row("answer", 5, "approval.resolved", "open");
    const closed = syncThreadTailDetails(refreshed, thread.id, {
      ...details,
      activities: [tail, answer],
      detailSequence: 11,
    });
    expect(closed.threads[0]!.activities.map((activity) => activity.id)).toEqual([
      pending.id,
      requested.id,
      resolved.id,
      tail.id,
      answer.id,
    ]);
  });
  it("beginThreadDetailLoad retains an existing buffer until all owners release it", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const initialState = {
      ...makeState(
        makeThread({
          detailsLoaded: false,
        }),
      ),
    } satisfies AppState;

    const first = beginThreadDetailLoad(initialState, threadId);
    expect(first.detailEventBufferByThreadId.get(threadId)?.retainers).toBe(1);
    expect(first.detailEventBufferByThreadId.get(threadId)?.events).toEqual([]);

    const second = beginThreadDetailLoad(first, threadId);
    expect(second.detailEventBufferByThreadId.get(threadId)?.retainers).toBe(2);

    const afterOneClear = clearThreadDetailBuffer(second, threadId);
    expect(afterOneClear.detailEventBufferByThreadId.get(threadId)?.retainers).toBe(1);

    const afterSecondClear = clearThreadDetailBuffer(afterOneClear, threadId);
    expect(afterSecondClear.detailEventBufferByThreadId.has(threadId)).toBe(false);
  });

  it("syncThreadDetails replays buffered live events in the same transition", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const turnId = TurnId.makeUnsafe("turn-1");
    const initialState = {
      ...makeState(
        makeThread({
          detailsLoaded: false,
          messages: [],
        }),
      ),
      detailEventBufferByThreadId: new Map([
        [
          threadId,
          {
            retainers: 1,
            events: [
              makeEvent(
                "thread.message-sent",
                {
                  threadId,
                  messageId: MessageId.makeUnsafe("assistant-live"),
                  role: "assistant",
                  text: "live",
                  reasoningText: undefined,
                  attachments: undefined,
                  turnId,
                  streaming: false,
                  createdAt: "2026-04-01T09:04:02.000Z",
                  updatedAt: "2026-04-01T09:04:03.000Z",
                },
                { sequence: 10, occurredAt: "2026-04-01T09:05:10.000Z" },
              ),
            ],
          },
        ],
      ]),
      lastAppliedSequence: 10,
    } satisfies AppState;

    const next = syncThreadDetails(
      initialState,
      threadId,
      makeThreadDetails({
        messages: [
          {
            id: MessageId.makeUnsafe("assistant-loaded"),
            role: "assistant",
            text: "loaded",
            turnId,
            streaming: false,
            createdAt: "2026-04-01T09:04:00.000Z",
            updatedAt: "2026-04-01T09:04:01.000Z",
          },
        ],
        detailSequence: 9,
      }),
    );

    expect(next.detailEventBufferByThreadId.has(threadId)).toBe(false);
    expect(next.threads[0]?.detailsLoaded).toBe(true);
    expect(next.threads[0]?.messages.map((message) => message.id)).toEqual([
      MessageId.makeUnsafe("assistant-loaded"),
      MessageId.makeUnsafe("assistant-live"),
    ]);
    expect(next.threads[0]?.lastInteractionAt).toBe("2026-04-01T09:05:10.000Z");
  });

  it("drainBufferedThreadDetailEvents clears the buffer even when the thread was deleted", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const initialState = {
      projects: makeState(makeThread()).projects,
      planningWorkflows: [],
      codeReviewWorkflows: [],
      investigationWorkflows: [],
      threads: [],
      threadsHydrated: true,
      lastAppliedSequence: 0,
      changedFilesExpandedByThreadId: {},
      detailEventBufferByThreadId: new Map([
        [
          threadId,
          {
            retainers: 1,
            events: [
              makeEvent("thread.tasks.updated", {
                threadId,
                tasks: [
                  {
                    id: "task-1",
                    content: "Run lint",
                    activeForm: "Running lint",
                    status: "in_progress",
                  },
                ],
                turnId: TurnId.makeUnsafe("turn-1"),
                updatedAt: "2026-04-01T09:07:00.000Z",
              }),
            ],
          },
        ],
      ]),
    } satisfies AppState;

    const next = drainBufferedThreadDetailEvents(initialState, threadId, 0);

    expect(next.threads).toEqual([]);
    expect(next.detailEventBufferByThreadId.has(threadId)).toBe(false);
  });
});

describe("changed-files expansion state", () => {
  it("defaults to expanded when no entry is present", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const state = makeState(makeThread({ id: threadId }));
    expect(state.changedFilesExpandedByThreadId[threadId]).toBeUndefined();
  });

  it("setChangedFilesExpandedForThread records an explicit collapse", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const state = makeState(makeThread({ id: threadId }));
    const next = setChangedFilesExpandedForThread(state, threadId, false);
    expect(next.changedFilesExpandedByThreadId[threadId]).toBe(false);
  });

  it("setChangedFilesExpandedForThread removes the key when re-expanding", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const state: AppState = {
      ...makeState(makeThread({ id: threadId })),
      changedFilesExpandedByThreadId: { [threadId]: false },
    };
    const next = setChangedFilesExpandedForThread(state, threadId, true);
    expect(next.changedFilesExpandedByThreadId[threadId]).toBeUndefined();
    expect(Object.keys(next.changedFilesExpandedByThreadId)).toHaveLength(0);
  });

  it("setChangedFilesExpandedForThread is a no-op when value matches current", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const state = makeState(makeThread({ id: threadId }));
    const next = setChangedFilesExpandedForThread(state, threadId, true);
    expect(next).toBe(state);
  });

  it("pruneChangedFilesExpandedForThreads drops entries for inactive thread ids", () => {
    const active = ThreadId.makeUnsafe("thread-active");
    const stale = ThreadId.makeUnsafe("thread-stale");
    const state: AppState = {
      ...makeState(makeThread({ id: active })),
      changedFilesExpandedByThreadId: {
        [active]: false,
        [stale]: false,
      },
    };
    const next = pruneChangedFilesExpandedForThreads(state, [active]);
    expect(next.changedFilesExpandedByThreadId[active]).toBe(false);
    expect(next.changedFilesExpandedByThreadId[stale]).toBeUndefined();
  });

  it("pruneChangedFilesExpandedForThreads is a no-op when all entries are active", () => {
    const active = ThreadId.makeUnsafe("thread-active");
    const state: AppState = {
      ...makeState(makeThread({ id: active })),
      changedFilesExpandedByThreadId: { [active]: false },
    };
    const next = pruneChangedFilesExpandedForThreads(state, [active]);
    expect(next).toBe(state);
  });
});

describe("useStore.applyDomainEventBatch", () => {
  function makeMessageSentEvent(options: {
    sequence: number;
    threadId: ThreadId;
    messageId: MessageId;
    turnId: TurnId;
    text: string;
    streaming: boolean;
    createdAt?: string;
    updatedAt?: string;
  }): OrchestrationEvent {
    const occurredAt = options.updatedAt ?? "2026-04-01T09:04:02.000Z";
    return {
      sequence: options.sequence,
      eventId: EventId.makeUnsafe(`event-msg-${options.sequence}`),
      aggregateKind: "thread",
      aggregateId: options.threadId,
      occurredAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "thread.message-sent",
      payload: {
        threadId: options.threadId,
        messageId: options.messageId,
        role: "assistant",
        text: options.text,
        attachments: undefined,
        turnId: options.turnId,
        streaming: options.streaming,
        createdAt: options.createdAt ?? "2026-04-01T09:04:01.000Z",
        updatedAt: occurredAt,
      },
    } as OrchestrationEvent;
  }

  function seedStoreForBatchTest(threadId: ThreadId, turnId: TurnId) {
    const thread = makeThread({
      id: threadId,
      session: {
        provider: "codex",
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: turnId,
        createdAt: "2026-04-01T09:04:00.000Z",
        updatedAt: "2026-04-01T09:04:00.000Z",
      },
    });
    useStore.setState(makeState(thread));
  }

  it("applies a streaming burst followed by completion in a single commit", () => {
    const threadId = ThreadId.makeUnsafe("thread-batch-1");
    const turnId = TurnId.makeUnsafe("turn-batch-1");
    const messageId = MessageId.makeUnsafe("assistant-batch-1");
    seedStoreForBatchTest(threadId, turnId);

    let commitCount = 0;
    const unsubscribe = useStore.subscribe(() => {
      commitCount += 1;
    });

    const events: OrchestrationEvent[] = [
      makeMessageSentEvent({
        sequence: 1,
        threadId,
        messageId,
        turnId,
        text: "Hel",
        streaming: true,
      }),
      makeMessageSentEvent({
        sequence: 2,
        threadId,
        messageId,
        turnId,
        text: "lo",
        streaming: true,
      }),
      makeMessageSentEvent({
        sequence: 3,
        threadId,
        messageId,
        turnId,
        text: "Hello world",
        streaming: false,
        updatedAt: "2026-04-01T09:04:05.000Z",
      }),
    ];

    useStore.getState().applyDomainEventBatch(events);
    unsubscribe();

    // One notification for the whole batch — this is the core guarantee.
    expect(commitCount).toBe(1);

    const state = useStore.getState();
    expect(state.lastAppliedSequence).toBe(3);
    const thread = state.threads.find((t) => t.id === threadId);
    expect(thread?.messages).toHaveLength(1);
    expect(thread?.messages[0]?.text).toBe("Hello world");
    expect(thread?.messages[0]?.streaming).toBe(false);
  });

  it("advances lastAppliedSequence to the last event's sequence and matches the per-event path", () => {
    const threadId = ThreadId.makeUnsafe("thread-batch-2");
    const turnId = TurnId.makeUnsafe("turn-batch-2");
    const messageId = MessageId.makeUnsafe("assistant-batch-2");

    const events: OrchestrationEvent[] = [
      makeMessageSentEvent({
        sequence: 10,
        threadId,
        messageId,
        turnId,
        text: "A",
        streaming: true,
      }),
      makeMessageSentEvent({
        sequence: 11,
        threadId,
        messageId,
        turnId,
        text: "B",
        streaming: true,
      }),
      makeMessageSentEvent({
        sequence: 12,
        threadId,
        messageId,
        turnId,
        text: "ABC",
        streaming: false,
        updatedAt: "2026-04-01T09:04:10.000Z",
      }),
    ];

    // Apply via batch.
    seedStoreForBatchTest(threadId, turnId);
    useStore.getState().applyDomainEventBatch(events);
    const batchedState = useStore.getState();
    const batchedThread = batchedState.threads.find((t) => t.id === threadId);

    // Apply via per-event path.
    seedStoreForBatchTest(threadId, turnId);
    for (const event of events) {
      useStore.getState().applyDomainEvent(event);
    }
    const perEventState = useStore.getState();
    const perEventThread = perEventState.threads.find((t) => t.id === threadId);

    expect(batchedState.lastAppliedSequence).toBe(12);
    expect(batchedState.lastAppliedSequence).toBe(perEventState.lastAppliedSequence);
    expect(batchedThread?.messages).toEqual(perEventThread?.messages);
  });

  it("is a no-op for an empty batch", () => {
    const threadId = ThreadId.makeUnsafe("thread-batch-3");
    const turnId = TurnId.makeUnsafe("turn-batch-3");
    seedStoreForBatchTest(threadId, turnId);
    const before = useStore.getState();
    useStore.getState().applyDomainEventBatch([]);
    const after = useStore.getState();
    expect(after).toBe(before);
  });
});

describe("persistent thread read acknowledgements", () => {
  const completion = {
    turnId: TurnId.makeUnsafe("completed-turn"),
    state: "completed" as const,
    requestedAt: "2026-03-01T09:00:00.000Z",
    startedAt: "2026-03-01T09:00:01.000Z",
    completedAt: "2026-03-01T09:01:00.000Z",
    assistantMessageId: null,
  };
  async function reload(localStorage: Storage) {
    vi.stubGlobal("window", { localStorage, addEventListener: () => {} });
    vi.resetModules();
    const reloaded = await import("./store");
    // StoreProvider writes before the initial server snapshot has arrived.
    reloaded.persistState(reloaded.useStore.getState());
    return reloaded;
  }
  it("keeps an unflushed acknowledgement through a backend-incarnation reset", () => {
    const id = ThreadId.makeUnsafe("incarnation-read-receipt");
    const localStorage = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage });
    useStore.setState(
      makeState(
        makeThread({ id, latestTurn: completion, lastVisitedAt: "2026-03-01T09:00:00.000Z" }),
      ),
    );
    useStore.getState().markThreadsVisited([id], "2026-03-01T09:02:00.000Z");
    useStore.getState().resetBackendState("replacement-read-receipt");
    expect(useStore.getState().threads).toHaveLength(0);
    useStore.getState().syncServerReadModel(
      makeReadModel(
        makeReadModelThread({
          id,
          latestTurn: completion,
          lastInteractionAt: "2026-03-01T09:00:00.000Z",
        }),
      ),
    );
    expect(useStore.getState().threads[0]?.lastVisitedAt).toBe("2026-03-01T09:02:00.000Z");
    expect(hasUnseenCompletion(useStore.getState().threads[0]!)).toBe(false);
  });
  it("keeps a failure this client never saw unseen while history stays read", async () => {
    const reloaded = await reload(createLocalStorageStub());
    const failedId = ThreadId.makeUnsafe("never-opened-failure");
    const snapshot = makeReadModel(
      makeReadModelThread({
        latestTurn: completion,
        lastInteractionAt: "2026-03-01T09:01:30.000Z",
      }),
    );
    const hydrated = reloaded.syncServerReadModel(reloaded.useStore.getState(), {
      ...snapshot,
      threads: [
        ...snapshot.threads,
        makeReadModelThread({
          id: failedId,
          latestTurn: { ...completion, state: "error" },
          lastInteractionAt: "2026-03-01T09:01:30.000Z",
        }),
      ],
    });
    const [completed, failed] = hydrated.threads;
    expect(resolveThreadStatusForThread(completed!)).toBe("none");
    expect(resolveThreadStatusForThread(failed!)).toBe("failed");
    const visited = reloaded.markThreadVisited(hydrated, failedId, "2026-03-01T09:02:00.000Z");
    expect(resolveThreadStatusForThread(visited.threads[1]!)).toBe("none");
  });
  it("restores read state after a fresh renderer load and still notices later completions", async () => {
    const localStorage = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage });
    const state = makeState(
      makeThread({ latestTurn: completion, lastVisitedAt: "2026-03-01T09:00:00.000Z" }),
    );
    persistState(markThreadVisited(state, state.threads[0]!.id, "2026-03-01T09:02:00.000Z"));
    const reloaded = await reload(localStorage);
    const snapshot = makeReadModel(
      makeReadModelThread({
        latestTurn: completion,
        lastInteractionAt: "2026-03-01T09:00:00.000Z",
      }),
    );
    const hydrated = reloaded.syncServerReadModel(reloaded.useStore.getState(), snapshot);
    expect(hydrated.threads[0]!.lastVisitedAt).toBe("2026-03-01T09:02:00.000Z");
    expect(hasUnseenCompletion(hydrated.threads[0]!)).toBe(false);
    const later = reloaded.syncServerReadModel(
      hydrated,
      makeReadModel(
        makeReadModelThread({
          latestTurn: {
            ...completion,
            turnId: TurnId.makeUnsafe("later-turn"),
            completedAt: "2026-03-01T10:00:00.000Z",
          },
        }),
      ),
    );
    expect(hasUnseenCompletion(later.threads[0]!)).toBe(true);
  });
  it("preserves an explicit mark-unread across reload", async () => {
    const localStorage = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage });
    const state = makeState(
      makeThread({ latestTurn: completion, lastVisitedAt: "2026-03-01T09:02:00.000Z" }),
    );
    persistState(markThreadUnread(state, state.threads[0]!.id));
    const reloaded = await reload(localStorage);
    const hydrated = reloaded.syncServerReadModel(
      reloaded.useStore.getState(),
      makeReadModel(
        makeReadModelThread({
          latestTurn: completion,
          lastInteractionAt: "2026-03-01T10:00:00.000Z",
        }),
      ),
    );
    expect(hasUnseenCompletion(hydrated.threads[0]!)).toBe(true);
  });
  it("acknowledges a batch in one state update without touching other threads", () => {
    const first = makeThread({ latestTurn: completion, lastVisitedAt: "2026-03-01T09:00:00.000Z" });
    const second = makeThread({ id: ThreadId.makeUnsafe("second"), latestTurn: completion });
    const untouched = makeThread({
      id: ThreadId.makeUnsafe("other-project"),
      latestTurn: completion,
    });
    const state = { ...makeState(first), threads: [first, second, untouched] };
    const updated = markThreadsVisited(state, [first.id, second.id], "2026-03-01T09:02:00.000Z");
    expect(updated.threads.slice(0, 2).every((thread) => !hasUnseenCompletion(thread))).toBe(true);
    expect(updated.threads[2]).toBe(untouched);
    expect(hasUnseenCompletion(updated.threads[2]!)).toBe(true);
    expect(markThreadsVisited(updated, [], "2026-03-01T09:02:00.000Z")).toBe(updated);
  });
});

describe("stream and detail coverage separation", () => {
  const a = ThreadId.makeUnsafe("thread-1"),
    b = ThreadId.makeUnsafe("thread-2");
  const at = "2026-10-19T12:00:00.000Z";
  const messageId = MessageId.makeUnsafe("active");
  const delta = (sequence: number, threadId = a, text = "!") => ({
    ...makeEvent("thread.message-sent", {
      threadId,
      messageId,
      text,
      role: "assistant",
      turnId: null,
      streaming: true,
      createdAt: at,
      updatedAt: at,
    }),
    sequence,
  });
  const details = (sequence: number, text = "hello!") =>
    makeThreadDetails({
      detailSequence: sequence,
      messages: [
        {
          id: messageId,
          text,
          role: "assistant",
          turnId: null,
          streaming: true,
          createdAt: at,
          updatedAt: at,
        },
      ],
    });
  afterEach(() =>
    useStore.setState({
      detailCoverageByThreadId: new Map(),
      backendGeneration: undefined,
      backendIncarnation: undefined,
    }),
  );
  it.each([true, false])(
    "keeps stopped replies ineligible across a stale tail (named=%s)",
    (named) => {
      const turnId = TurnId.makeUnsafe("turn-stopped");
      const stale = makeThreadDetails({
        detailSequence: 10,
        messages: [{ ...details(10).messages[0]!, turnId, streaming: false }],
      });
      let state = syncThreadTailDetails(
        makeState(
          makeThread({
            latestTurn: {
              turnId,
              state: "running",
              requestedAt: at,
              startedAt: at,
              completedAt: null,
              assistantMessageId: messageId,
            },
          }),
        ),
        a,
        stale,
      );
      state = beginThreadDetailLoad(state, a);
      if (named)
        state = applyDomainEvent(
          state,
          makeEvent(
            "thread.turn-interrupt-requested",
            { threadId: a, turnId, createdAt: at },
            { sequence: 11 },
          ),
        );
      const session = {
        threadId: a,
        providerName: "codex",
        runtimeMode: "full-access",
        updatedAt: at,
        lastError: null,
      } as const;
      state = applyDomainEvent(
        state,
        makeEvent(
          "thread.session-set",
          {
            threadId: a,
            settledTurnId: turnId,
            settledTurnOutcome: "interrupted",
            session: { ...session, status: "ready", activeTurnId: null },
          },
          { sequence: 12 },
        ),
      );
      state = applyDomainEvent(
        state,
        makeEvent(
          "thread.session-set",
          {
            threadId: a,
            session: { ...session, status: "running", activeTurnId: TurnId.makeUnsafe("next") },
          },
          { sequence: 13 },
        ),
      );
      expect(syncThreadTailDetails(state, a, stale).threads[0]?.messages[0]?.unsuccessfulTurn).toBe(
        true,
      );
    },
  );
  it.each([true, false])(
    "retains live error evidence only for the same turn on tail refresh (same: %s)",
    (same) => {
      const turnId = TurnId.makeUnsafe("failed");
      const reply = {
        id: messageId,
        role: "assistant" as const,
        text: "Original",
        createdAt: at,
        updatedAt: at,
        turnId,
        streaming: false,
        unsuccessfulTurn: true,
      };
      const state = makeState(
        makeThread({
          messages: [{ ...reply, turnErrorAt: at }],
          latestTurn: {
            turnId: TurnId.makeUnsafe("newer"),
            state: "completed",
            requestedAt: at,
            startedAt: at,
            completedAt: at,
            assistantMessageId: null,
          },
        }),
      );
      const refreshed = syncThreadTailDetails(
        state,
        a,
        makeThreadDetails({
          detailSequence: 11,
          messages: [
            { ...reply, text: "Updated", turnId: same ? turnId : TurnId.makeUnsafe("different") },
          ],
        }),
      );
      const message = refreshed.threads[0]!.messages[0]!;
      expect(message.text).toBe("Updated");
      expect(message.turnErrorAt).toBe(same ? at : undefined);
      const repaired = applyDomainEvent(
        refreshed,
        makeEvent(
          "thread.session-set",
          {
            threadId: a,
            settledTurnId: message.turnId!,
            session: {
              threadId: a,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: at,
            },
          },
          { sequence: 12 },
        ),
      );
      expect(repaired.threads[0]?.messages[0]?.unsuccessfulTurn).toBe(!same);
      expect(repaired.threads[0]?.latestTurn).toBe(refreshed.threads[0]?.latestTurn);
    },
  );

  it("rejects a stale error tail after a successful repair and a new turn", () => {
    const turnId = TurnId.makeUnsafe("repaired");
    const reply = { ...details(10).messages[0]!, turnId, streaming: false };
    let state = syncThreadTailDetails(
      makeState(
        makeThread({
          latestTurn: {
            turnId,
            state: "running",
            requestedAt: at,
            startedAt: at,
            completedAt: null,
            assistantMessageId: messageId,
          },
        }),
      ),
      a,
      makeThreadDetails({ detailSequence: 10, messages: [reply] }),
    );
    state = beginThreadDetailLoad(state, a);
    for (const [sequence, status] of [
      [11, "error"],
      [12, "ready"],
      [13, "running"],
    ] as const) {
      state = applyDomainEvent(
        state,
        makeEvent(
          "thread.session-set",
          {
            threadId: a,
            ...(status !== "running" && { settledTurnId: turnId }),
            session: {
              threadId: a,
              providerName: "codex",
              runtimeMode: "full-access",
              updatedAt: at,
              lastError: status === "error" ? "failed" : null,
              status,
              activeTurnId: status === "running" ? TurnId.makeUnsafe("next") : null,
            },
          },
          { sequence },
        ),
      );
    }
    expect(state.threads[0]?.messages[0]?.unsuccessfulTurn).toBe(false);
    expect(
      syncThreadTailDetails(
        state,
        a,
        makeThreadDetails({
          detailSequence: 11,
          messages: [{ ...reply, unsuccessfulTurn: true }],
        }),
      ),
    ).toBe(state);
    expect(
      syncThreadTailDetails(
        state,
        a,
        makeThreadDetails({
          detailSequence: 12,
          messages: [{ ...reply, text: "fresh" }],
        }),
      ).threads[0]?.messages[0]?.text,
    ).toBe("fresh");
  });
  it("bounds pending hydration events and rejects a truncated tail until a fresh read covers overflow", () => {
    useStore.setState({
      ...makeState(makeThread({ id: a, detailsLoaded: false })),
      detailCoverageByThreadId: new Map(),
      lastAppliedSequence: 0,
    });
    useStore.getState().beginThreadDetailLoad(a);
    for (let sequence = 1; sequence <= 2_002; sequence++)
      useStore.getState().applyDomainEvent(delta(sequence));
    const buffer = useStore.getState().detailEventBufferByThreadId.get(a)!;
    expect(buffer.events).toHaveLength(0);
    expect(buffer.bytes).toBe(0);
    expect(buffer.overflowSequence).toBe(2_002);
    useStore.getState().beginThreadDetailLoad(a);
    expect(useStore.getState().detailEventBufferByThreadId.get(a)?.overflowSequence).toBe(2_002);
    expect(useStore.getState().detailEventBufferByThreadId.get(a)?.retainers).toBe(2);
    const before = useStore.getState();
    useStore.getState().syncThreadTailDetails(a, details(2_001, "stale"));
    expect(useStore.getState()).toBe(before);
    useStore.getState().syncThreadTailDetails(a, details(2_002, "complete fresh tail"));
    expect(useStore.getState().threads[0]?.messages[0]?.text).toBe("complete fresh tail");
    expect(useStore.getState().lastAppliedSequence).toBe(2_002);
    useStore.getState().clearThreadDetailBuffer(a);
    useStore.getState().clearThreadDetailBuffer(a);
    expect(useStore.getState().detailEventBufferByThreadId.has(a)).toBe(false);
  });
  it("applies the hydration byte ceiling without retaining a partial buffer", () => {
    const initial = makeState(makeThread({ id: a, detailsLoaded: false }));
    initial.detailEventBufferByThreadId = new Map([
      [a, { events: [], retainers: 1, bytes: 32 * 1024 * 1024 - 1 }],
    ]);
    const next = applyDomainEvent(initial, delta(1));
    expect(next.detailEventBufferByThreadId.get(a)).toMatchObject({
      events: [],
      bytes: 0,
      overflowSequence: 1,
      retainers: 1,
    });
    expect(syncThreadTailDetails(next, a, details(0, "stale"))).toBe(next);
    expect(syncThreadTailDetails(next, a, details(1, "fresh")).threads[0]?.messages[0]?.text).toBe(
      "fresh",
    );
  });
  it("A's tail at 120 cannot swallow B's event at 119, while duplicate A deltas are suppressed", async () => {
    useStore.setState({
      ...makeState(makeThread({ id: a })),
      threads: [makeThread({ id: a }), makeThread({ id: b })],
      lastAppliedSequence: 118,
      detailCoverageByThreadId: new Map(),
    });
    const router = createOrchestrationEventRouter({
      api: {
        readSnapshot: async () => ({
          sequence: 118,
          provisional: false,
          merge: () => {},
          finish: async () => {},
        }),
      },
      actions: {
        applyBatch: (events) => useStore.getState().applyDomainEventBatch(events),
        applyEvent: (event) => useStore.getState().applyDomainEvent(event),
        onGap: vi.fn(),
        onResynchronizing: vi.fn(),
        onSynchronized: vi.fn(),
        onRecoveryError: vi.fn(),
        repairThreads: vi.fn(),
        logPoison: vi.fn(),
      },
      scheduler: {
        raf: () => 1,
        cancelRaf: vi.fn(),
        setTimeout: () => 2,
        clearTimeout: vi.fn(),
        queueMicrotask,
      },
      now: () => 0,
    });
    await router.syncSnapshot();
    useStore.getState().syncThreadTailDetails(a, details(120));
    expect(useStore.getState().lastAppliedSequence).toBe(118);
    router.receive(delta(119, b));
    router.receive(delta(120));
    router.flushPending();
    expect(useStore.getState().threads.find((thread) => thread.id === b)?.messages[0]?.text).toBe(
      "!",
    );
    expect(useStore.getState().threads[0]?.messages[0]?.text).toBe("hello!");
    expect(useStore.getState().lastAppliedSequence).toBe(120);
    expect(router.committedSequence).toBe(120);
    router.dispose();
  });
  it("tail coverage does not suppress summary or session events", () => {
    useStore.setState({ ...makeState(makeThread()), detailCoverageByThreadId: new Map() });
    useStore.getState().syncThreadTailDetails(a, details(120));
    useStore.getState().applyDomainEventBatch([
      {
        ...makeEvent("thread.meta-updated", { threadId: a, title: "new title", updatedAt: at }),
        sequence: 119,
      },
    ]);
    expect(useStore.getState().threads[0]?.title).toBe("new title");
  });
  it("history coverage only covers inserted rows, including overlapping pages", () => {
    const state = syncThreadTailDetails(makeState(makeThread()), a, details(118, "hello"));
    const older = {
      ...details(120),
      messages: [{ ...details(120).messages[0]!, id: MessageId.makeUnsafe("old"), text: "old" }],
    };
    let next = prependOlderThreadHistoryPage(
      state,
      a,
      older,
      state.threads[0]!.history!.generation,
    );
    next = prependOlderThreadHistoryPage(next, a, older, next.threads[0]!.history!.generation);
    useStore.setState(next);
    useStore.getState().applyDomainEventBatch([delta(119)]);
    expect(useStore.getState().threads[0]?.messages.find((row) => row.id === messageId)?.text).toBe(
      "hello!",
    );
    expect(useStore.getState().threads[0]?.messages.filter((row) => row.id === "old")).toHaveLength(
      1,
    );
    expect(useStore.getState().lastAppliedSequence).toBe(119);
  });
  it("a tail preserves newer coverage of backfilled rows it did not replace", () => {
    const state = syncThreadTailDetails(makeState(makeThread()), a, details(118, "hello"));
    const oldId = MessageId.makeUnsafe("older-row");
    const older = {
      ...details(120),
      messages: [
        {
          ...details(120).messages[0]!,
          id: oldId,
          text: "old",
          createdAt: "2026-10-19T11:00:00.000Z",
        },
      ],
    };
    const paged = prependOlderThreadHistoryPage(
      state,
      a,
      older,
      state.threads[0]!.history!.generation,
    );
    const tailed = syncThreadTailDetails(paged, a, {
      ...details(119, "hello!"),
      oldestLoadedMessageCursor: { createdAt: at, messageId },
    });
    useStore.setState(tailed);
    const oldDelta = delta(120);
    if (oldDelta.type !== "thread.message-sent") throw new Error("Expected a message delta.");
    useStore
      .getState()
      .applyDomainEventBatch([{ ...oldDelta, payload: { ...oldDelta.payload, messageId: oldId } }]);
    expect(useStore.getState().threads[0]?.messages.find((row) => row.id === oldId)?.text).toBe(
      "old",
    );
    const staleOverlap = syncThreadTailDetails(paged, a, {
      ...details(119),
      messages: older.messages,
    });
    expect(staleOverlap).toBe(paged);
  });
  it("eviction and backend replacement release coverage and permit a lower-head snapshot", () => {
    useStore.setState(syncThreadTailDetails(makeState(makeThread()), a, details(120)));
    useStore.getState().evictThreadDetails([a]);
    expect(useStore.getState().detailCoverageByThreadId?.size).toBe(0);
    useStore.getState().syncThreadTailDetails(a, details(1, "reopened"));
    expect(useStore.getState().threads[0]?.messages[0]?.text).toBe("reopened");
    useStore.getState().resetBackendState("replacement");
    expect(useStore.getState().lastAppliedSequence).toBe(0);
    expect(useStore.getState().threads).toEqual([]);
    expect(useStore.getState().detailCoverageByThreadId?.size ?? 0).toBe(0);
  });
  it("backend replacement keeps in-session sidebar preferences through a lower-head snapshot", () => {
    const state = makeState(makeThread());
    const first = { ...state.projects[0]!, expanded: false };
    const second = {
      ...first,
      id: ProjectId.makeUnsafe("second"),
      cwd: "/tmp/second",
      expanded: true,
    };
    useStore.setState({
      ...state,
      projects: [second, first],
      changedFilesExpandedByThreadId: { [a]: false },
    });
    useStore.getState().resetBackendState("new-backend");
    expect(useStore.getState().threads).toEqual([]);
    const snapshot = {
      ...makeReadModel(makeReadModelThread({})),
      snapshotSequence: 1,
      projects: [
        makeReadModelProject({ id: first.id, workspaceRoot: first.cwd, title: "New title" }),
        makeReadModelProject({ id: second.id, workspaceRoot: second.cwd }),
      ],
    };
    useStore.getState().syncServerReadModel(snapshot);
    expect(useStore.getState().projects.map((project) => [project.cwd, project.expanded])).toEqual([
      [second.cwd, true],
      [first.cwd, false],
    ]);
    expect(useStore.getState().projects[1]?.name).toBe("New title");
    expect(useStore.getState().changedFilesExpandedByThreadId[a]).toBe(false);
  });
  it("ignores an old backend's late tail reply and keeps new hydration owners", async () => {
    clearInFlightOrchestrationRpcRequests();
    useStore.setState({
      ...makeState(makeThread({ detailsLoaded: false })),
      detailCoverageByThreadId: new Map(),
    });
    let resolve!: (value: OrchestrationThreadTailDetails) => void;
    const api = {
      orchestration: {
        getThreadTailDetails: vi.fn(
          () =>
            new Promise<OrchestrationThreadTailDetails>((done) => {
              resolve = done;
            }),
        ),
      },
    };
    const spy = vi
      .spyOn(nativeApi, "ensureNativeApi")
      .mockReturnValue(api as unknown as ReturnType<typeof nativeApi.ensureNativeApi>);
    const queryClient = new QueryClient();
    try {
      const pending = fetchAndSyncThreadDetail(queryClient, a, {
        signal: new AbortController().signal,
      });
      useStore.getState().resetBackendState("replacement");
      useStore.setState({ threads: [makeThread({ detailsLoaded: false })] });
      useStore.getState().beginThreadDetailLoad(a);
      resolve(details(120));
      expect(await pending).toBeNull();
      expect(useStore.getState().threads[0]?.messages).toEqual([]);
      expect(useStore.getState().detailEventBufferByThreadId.get(a)?.retainers).toBe(1);
      expect(queryClient.getQueryCache().getAll()).toEqual([]);
    } finally {
      spy.mockRestore();
      queryClient.clear();
      clearInFlightOrchestrationRpcRequests();
    }
  });
  it("clearing a poisoned buffer preserves its owners and visible messages", () => {
    const state = syncThreadTailDetails(makeState(makeThread()), a, details(120));
    useStore.setState({
      ...state,
      detailEventBufferByThreadId: new Map([[a, { retainers: 2, events: [delta(121)] }]]),
    });
    const messages = useStore.getState().threads[0]!.messages;
    useStore.getState().resetThreadDetailBuffer(a);
    expect(useStore.getState().detailEventBufferByThreadId.get(a)).toEqual({
      retainers: 2,
      events: [],
    });
    expect(useStore.getState().threads[0]!.messages).toBe(messages);
  });
});

describe("archived plans omitted from the startup snapshot", () => {
  const threadId = ThreadId.makeUnsafe("thread-1");
  const plan = (
    id: string,
    markdown: string,
    updatedAt = "2026-04-01T09:00:00.000Z",
  ): Thread["proposedPlans"][number] => ({
    id,
    turnId: null,
    planMarkdown: markdown,
    implementedAt: null,
    implementationThreadId: null,
    createdAt: `2026-04-01T09:00:0${id.slice(-1)}.000Z`,
    updatedAt,
  });
  const archived = "2026-04-02T00:00:00.000Z";
  const upsert = (proposedPlan: ReturnType<typeof plan>, sequence: number) =>
    makeEvent("thread.proposed-plan-upserted", { threadId, proposedPlan }, { sequence });

  it("flags an unknown archived thread and keeps plans this client already loaded", () => {
    const omitted = makeReadModel(
      makeReadModelThread({ archivedAt: archived, proposedPlans: [], proposedPlansOmitted: true }),
    );
    const fresh = syncStartupSnapshot({ ...makeState(makeThread()), threads: [] }, omitted);
    expect(fresh.threads[0]?.proposedPlansOmitted).toBe(true);

    const loaded = makeState(
      makeThread({ archivedAt: archived, proposedPlans: [plan("p1", "# One")] }),
    );
    const kept = syncStartupSnapshot(loaded, omitted).threads[0]!;
    expect(kept.proposedPlans.map((entry) => entry.id)).toEqual(["p1"]);
    // Kept plans may be stale after a reconnect, so they stay flagged for refresh.
    expect(kept.proposedPlansOmitted).toBe(true);
  });

  it("refreshes cached plans that another window changed while this one was disconnected", () => {
    const loaded = syncThreadTailDetails(
      makeState(makeThread({ archivedAt: archived, detailsLoaded: false })),
      threadId,
      makeThreadDetails({ proposedPlans: [plan("p1", "# Before")], detailSequence: 4 }),
    );
    expect(loaded.threads[0]?.proposedPlansOmitted).toBeUndefined();
    const reconnected = syncStartupSnapshot(
      loaded,
      makeReadModel(
        makeReadModelThread({
          archivedAt: archived,
          proposedPlans: [],
          proposedPlansOmitted: true,
        }),
      ),
    );
    expect(reconnected.threads[0]?.proposedPlans[0]?.planMarkdown).toBe("# Before");
    expect(reconnected.threads[0]?.proposedPlansOmitted).toBe(true);
    const refreshed = syncThreadTailDetails(
      reconnected,
      threadId,
      makeThreadDetails({
        proposedPlans: [plan("p1", "# After", "2026-04-03T00:00:00.000Z")],
        detailSequence: 12,
      }),
    );
    expect(refreshed.threads[0]?.proposedPlans[0]?.planMarkdown).toBe("# After");
    expect(refreshed.threads[0]?.proposedPlansOmitted).toBeUndefined();
  });

  it("keeps every plan a tail carries, beyond the live retention cap", () => {
    const plans = Array.from({ length: 201 }, (_, index) => ({
      ...plan(`p${index}`, `# ${index}`),
      createdAt: new Date(Date.UTC(2026, 3, 1, 9, 0, index)).toISOString(),
    }));
    const next = syncThreadTailDetails(
      makeState(makeThread({ proposedPlans: plans, detailsLoaded: false })),
      threadId,
      makeThreadDetails({ proposedPlans: plans.toReversed() }),
    );
    expect(next.threads[0]?.proposedPlans).toHaveLength(201);
    expect(next.threads[0]?.proposedPlans[0]?.id).toBe("p0");
  });

  it("fills plans from tail details, sorted, and clears the flag", () => {
    const state = makeState(
      makeThread({ archivedAt: archived, detailsLoaded: false, proposedPlansOmitted: true }),
    );
    const next = syncThreadTailDetails(
      state,
      threadId,
      makeThreadDetails({ proposedPlans: [plan("p2", "# Two"), plan("p1", "# One")] }),
    );
    expect(next.threads[0]?.proposedPlans.map((entry) => entry.id)).toEqual(["p1", "p2"]);
    expect(next.threads[0]?.proposedPlansOmitted).toBeUndefined();
  });

  it("keeps an upsert that arrives while the tail hydrates", () => {
    const state: AppState = {
      ...makeState(
        makeThread({ archivedAt: archived, detailsLoaded: false, proposedPlansOmitted: true }),
      ),
      detailEventBufferByThreadId: new Map([[threadId, { retainers: 1, events: [] }]]),
    };
    // Implementing the plan lands after the tail's read.
    const implemented = { ...plan("p1", "# One"), implementedAt: "2026-04-03T00:00:00.000Z" };
    const buffered = applyDomainEvent(state, upsert(implemented, 9));
    const next = syncThreadTailDetails(
      buffered,
      threadId,
      makeThreadDetails({ proposedPlans: [plan("p1", "# One")], detailSequence: 5 }),
    );
    expect(next.threads[0]?.proposedPlans[0]?.implementedAt).toBe("2026-04-03T00:00:00.000Z");
  });

  it("keeps an upsert that arrived during a hydration that then failed", () => {
    const state: AppState = {
      ...makeState(makeThread({ detailsLoaded: false, proposedPlans: [plan("p1", "# One")] })),
      detailEventBufferByThreadId: new Map([[threadId, { retainers: 1, events: [] }]]),
    };
    const implemented = { ...plan("p1", "# One"), implementedAt: "2026-04-03T00:00:00.000Z" };
    const buffered = applyDomainEvent(state, upsert(implemented, 9));
    expect(buffered.detailEventBufferByThreadId.get(threadId)?.events).toHaveLength(1);
    const failed = clearThreadDetailBuffer(buffered, threadId);
    expect(failed.threads[0]?.proposedPlans[0]?.implementedAt).toBe("2026-04-03T00:00:00.000Z");
  });

  it("ignores an upsert already covered by a newer tail", () => {
    const loaded = syncThreadTailDetails(
      makeState(makeThread({ detailsLoaded: false })),
      threadId,
      makeThreadDetails({ proposedPlans: [plan("p1", "# New")], detailSequence: 8 }),
    );
    const next = applyDomainEvent(loaded, upsert(plan("p1", "# Old"), 6));
    expect(next.threads[0]?.proposedPlans[0]?.planMarkdown).toBe("# New");
  });

  it("still applies upserts to a live thread whose details are not loaded", () => {
    const state = makeState(makeThread({ detailsLoaded: false }));
    const next = applyDomainEvent(state, upsert(plan("p1", "# Live"), 3));
    expect(next.threads[0]?.proposedPlans.map((entry) => entry.planMarkdown)).toEqual(["# Live"]);
  });

  it("does not report plan-ready from omitted plans", () => {
    const turnId = TurnId.makeUnsafe("turn-1");
    const thread = makeThread({
      interactionMode: "plan",
      latestTurn: {
        turnId,
        state: "completed",
        requestedAt: "2026-04-01T09:00:00.000Z",
        startedAt: "2026-04-01T09:00:00.000Z",
        completedAt: "2026-04-01T09:00:05.000Z",
        assistantMessageId: null,
      },
      proposedPlans: [{ ...plan("p1", "# Plan"), turnId }],
    });
    expect(resolveThreadStatusForThread(thread)).toBe("plan-ready");
    expect(
      resolveThreadStatusForThread({ ...thread, archivedAt: archived, proposedPlansOmitted: true }),
    ).not.toBe("plan-ready");
  });
});
