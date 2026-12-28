import { messageAttachmentSources } from "./lib/streamingTextRevision";
import { createTimelineEntryCache, deriveTimelineEntries } from "./session-logic";
import { createTimelineRowCache, buildTimelineRows } from "./components/chat/MessagesTimeline";
import { summarizeInvestigationWorkflow } from "@t3tools/shared/workflowSummary";
import {
  ApprovalRequestId,
  CheckpointRef,
  CommandId,
  EventId,
  InvestigationWorkflowId,
  MessageId,
  OrchestrationProposedPlanId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vitest";
import { roughTokenEstimateFromCharacters } from "@t3tools/shared/model";

import { applyDomainEvent, createDomainEventBatch } from "./applyDomainEvent";
import type { AppState } from "./store";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type Project, type Thread } from "./types";

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: ProjectId.makeUnsafe("project-1"),
    name: "Project",
    cwd: "/tmp/project",
    model: "gpt-5-codex",
    createdAt: "2026-04-01T09:00:00.000Z",
    expanded: true,
    scripts: [],
    memories: [],
    ...overrides,
  };
}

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
    proposedPlans: [],
    error: null,
    createdAt: "2026-04-01T09:00:00.000Z",
    archivedAt: null,
    lastInteractionAt: "2026-04-01T09:00:00.000Z",
    estimatedContextTokens: null,
    estimatedThinkingTokens: null,
    modelContextWindowTokens: null,
    latestTurn: null,
    lastVisitedAt: "2026-04-01T09:00:00.000Z",
    branch: null,
    worktreePath: null,
    turnDiffSummaries: [],
    activities: [],
    detailsLoaded: true,
    tasks: [],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    ...overrides,
  };
}

function makeInvestigationWorkflow(now = "2026-04-01T09:05:00.000Z") {
  return {
    id: InvestigationWorkflowId.makeUnsafe("investigation-workflow-1"),
    projectId: ProjectId.makeUnsafe("project-1"),
    title: "Investigation workflow",
    slug: "investigation-workflow",
    problemPrompt: "Investigate checkout timeouts",
    branch: null,
    selfReviewEnabled: false,
    investigatorA: {
      label: "Investigator A",
      slot: { provider: "codex", model: "gpt-5-codex" },
      investigationThreadId: ThreadId.makeUnsafe("investigator-a"),
      investigationStatus: "completed",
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
      investigationStatus: "completed",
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
  } satisfies import("@t3tools/contracts").InvestigationWorkflow;
}

function makeState(overrides: Partial<AppState> = {}): AppState {
  return {
    projects: [makeProject()],
    planningWorkflows: [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
    threads: [makeThread()],
    threadsHydrated: true,
    lastAppliedSequence: 0,
    detailEventBufferByThreadId: new Map(),
    changedFilesExpandedByThreadId: {},
    ...overrides,
  };
}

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

describe("applyDomainEvent", () => {
  it("updates the import summary before thread details load and ignores covered removals", () => {
    const thread = makeThread({ detailsLoaded: false, estimatedContextTokens: 50 });
    const state = makeState({ threads: [thread] });
    const event = makeEvent("thread.imported-messages-removed", {
      threadId: thread.id,
      messageIds: [MessageId.makeUnsafe("import:thread-1:1")],
      estimatedContextTokens: 20,
    });

    expect(applyDomainEvent(state, event).threads[0]).toMatchObject({
      estimatedContextTokens: 20,
      lastInteractionAt: event.occurredAt,
      messages: thread.messages,
    });
    const covered = {
      ...state,
      detailCoverageByThreadId: new Map([
        [thread.id, { tailSequence: event.sequence, latestMutation: 0, entities: new Map() }],
      ]),
    };
    expect(applyDomainEvent(covered, event).threads[0]).toBe(thread);
  });

  it("replaces an imported message slot's role and timestamp in live state", () => {
    const { id: threadId } = makeThread();
    const messageId = MessageId.makeUnsafe("import:thread-1:0");
    const first = "2026-04-01T09:00:00.000Z";
    const updated = "2026-04-02T09:00:00.000Z";
    const before = applyDomainEvent(
      makeState(),
      makeEvent(
        "thread.message-sent",
        {
          threadId,
          messageId,
          role: "user",
          text: "Old slot",
          turnId: null,
          streaming: false,
          createdAt: first,
          updatedAt: first,
        },
        { metadata: { source: "agent-history-import" } },
      ),
    );
    const after = applyDomainEvent(
      before,
      makeEvent(
        "thread.message-sent",
        {
          threadId,
          messageId,
          role: "assistant",
          text: "New slot",
          turnId: null,
          streaming: false,
          replace: true,
          createdAt: updated,
          updatedAt: updated,
        },
        {
          sequence: 2,
          metadata: { source: "agent-history-import", importedHistoryEstimatedTokens: 11 },
        },
      ),
    );
    expect(after.threads[0]?.messages).toEqual([
      expect.objectContaining({
        id: messageId,
        role: "assistant",
        text: "New slot",
        createdAt: updated,
      }),
    ]);
    expect(after.threads[0]?.estimatedContextTokens).toBe(11);
  });
  it("clears moderated text and reasoning in both live state and batch estimates", () => {
    const at = "2026-04-01T09:05:00.000Z";
    const state = makeState({
      threads: [
        makeThread({
          messages: [
            {
              id: MessageId.makeUnsafe("moderated"),
              role: "assistant",
              text: "provisional",
              reasoningText: "suppressed reasoning",
              createdAt: at,
              streaming: true,
            },
          ],
        }),
      ],
    });
    const event = makeEvent("thread.message-sent", {
      threadId: ThreadId.makeUnsafe("thread-1"),
      messageId: MessageId.makeUnsafe("moderated"),
      role: "assistant",
      text: "",
      reasoningText: "",
      replace: true,
      turnId: null,
      streaming: false,
      createdAt: at,
      updatedAt: at,
    });
    const next = applyDomainEvent(state, event);
    expect(next.threads[0]?.messages[0]).toMatchObject({
      text: "",
      reasoningText: "",
      streaming: false,
    });
  });
  it("applies revisioned pin ordering and snooze lifecycle events", () => {
    const threadOne = makeThread({ id: ThreadId.makeUnsafe("thread-1") });
    const threadTwo = makeThread({ id: ThreadId.makeUnsafe("thread-2") });
    const pinned = applyDomainEvent(
      makeState({ threads: [threadOne, threadTwo], pinRevision: 0 }),
      makeEvent("thread.pins-replaced", {
        threadId: threadOne.id,
        pinnedThreadIds: [threadTwo.id, threadOne.id],
        pinRevision: 1,
        updatedAt: "2026-04-01T09:05:00.000Z",
      }),
    );
    expect(pinned.pinRevision).toBe(1);
    expect(pinned.threads.find((thread) => thread.id === threadTwo.id)?.pinOrderKey).toBe(0);
    expect(pinned.threads.find((thread) => thread.id === threadOne.id)?.pinOrderKey).toBe(1);

    const snoozed = applyDomainEvent(
      pinned,
      makeEvent(
        "thread.snoozed",
        {
          threadId: threadOne.id,
          snoozedAt: "2026-04-01T09:06:00.000Z",
          snoozedUntil: "2026-04-01T12:00:00.000Z",
          pinRevision: 2,
        },
        { sequence: 2 },
      ),
    );
    expect(snoozed.pinRevision).toBe(2);
    expect(snoozed.threads.find((thread) => thread.id === threadOne.id)).toMatchObject({
      pinnedAt: null,
      pinOrderKey: null,
      snoozedUntil: "2026-04-01T12:00:00.000Z",
    });

    const awake = applyDomainEvent(
      snoozed,
      makeEvent(
        "thread.unsnoozed",
        { threadId: threadOne.id, unsnoozedAt: "2026-04-01T09:07:00.000Z" },
        { sequence: 3 },
      ),
    );
    expect(awake.threads.find((thread) => thread.id === threadOne.id)).toMatchObject({
      snoozedUntil: null,
      snoozedAt: null,
    });
  });

  it("tracks correlated title regeneration state", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const requestId = CommandId.makeUnsafe("command-title-regenerate");
    const pending = applyDomainEvent(
      makeState({
        threads: [
          makeThread({
            title: "Old title",
            titleSource: "manual",
            titleRevision: 2,
            titleUpdatedAt: "2026-04-01T09:00:00.000Z",
            titleRegeneration: null,
          }),
        ],
      }),
      makeEvent("thread.title-regeneration-started", {
        threadId,
        titleRegeneration: {
          requestId,
          startedAt: "2026-04-01T09:05:00.000Z",
        },
        expectedTitleRevision: 2,
        origin: "explicit",
      }),
    );
    expect(pending.threads[0]?.titleRegeneration?.requestId).toBe(requestId);

    const completed = applyDomainEvent(
      pending,
      makeEvent(
        "thread.title-regenerated",
        {
          threadId,
          requestId,
          title: "Current title",
          titleSource: "generated",
          titleRevision: 3,
          titleUpdatedAt: "2026-04-01T09:06:00.000Z",
        },
        { sequence: 2 },
      ),
    );
    expect(completed.threads[0]).toMatchObject({
      title: "Current title",
      titleSource: "generated",
      titleRevision: 3,
      titleRegeneration: null,
    });
  });

  it("links PRs newest first and removes an unlinked PR", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const pr = (number: number) => ({
      provider: "github" as const,
      host: "github.com",
      repository: "o/r",
      number,
      title: `PR ${number}`,
      url: `https://github.com/o/r/pull/${number}`,
    });
    const meta = (
      payload: Omit<
        Extract<OrchestrationEvent, { type: "thread.meta-updated" }>["payload"],
        "threadId" | "updatedAt"
      >,
      sequence: number,
    ) =>
      makeEvent(
        "thread.meta-updated",
        { threadId, updatedAt: "2026-04-01T09:05:00.000Z", ...payload },
        { sequence },
      );
    let state = applyDomainEvent(makeState(), meta({ pullRequest: pr(1) }, 1));
    state = applyDomainEvent(state, meta({ pullRequest: pr(2) }, 2));
    state = applyDomainEvent(state, meta({ pullRequest: pr(1) }, 3));
    expect(state.threads[0]?.pullRequests?.map((link) => link.number)).toEqual([1, 2]);

    state = applyDomainEvent(state, meta({ pullRequestUnlinked: pr(2) }, 4));
    expect(state.threads[0]?.pullRequests?.map((link) => link.number)).toEqual([1]);

    const unchanged = applyDomainEvent(state, meta({ pullRequestUnlinked: pr(9) }, 5));
    expect(unchanged.threads).toBe(state.threads);
  });

  it("marks newly created threads as detail-ready", () => {
    const next = applyDomainEvent(
      makeState({ threads: [] }),
      makeEvent("thread.created", {
        threadId: ThreadId.makeUnsafe("thread-created"),
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Created thread",
        model: "gpt-5-codex",
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        threadReferences: [],
        createdAt: "2026-04-01T09:00:00.000Z",
        updatedAt: "2026-04-01T09:00:00.000Z",
      }),
    );

    expect(next.threads[0]?.detailsLoaded).toBe(true);
    expect(next.threads[0]?.messages).toEqual([]);
  });

  it("merges assistant deltas without settling an active turn when its item completes", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const turnId = TurnId.makeUnsafe("turn-1");
    const messageId = MessageId.makeUnsafe("assistant-1");
    const initialState = makeState({
      threads: [
        makeThread({
          session: {
            provider: "codex",
            status: "running",
            orchestrationStatus: "running",
            activeTurnId: turnId,
            createdAt: "2026-04-01T09:04:00.000Z",
            updatedAt: "2026-04-01T09:04:00.000Z",
          },
        }),
      ],
    });

    const afterStart = applyDomainEvent(
      initialState,
      makeEvent("thread.message-sent", {
        threadId,
        messageId,
        role: "assistant",
        text: "Hel",
        reasoningText: "thi",
        attachments: undefined,
        turnId,
        streaming: true,
        createdAt: "2026-04-01T09:04:01.000Z",
        updatedAt: "2026-04-01T09:04:01.000Z",
      }),
    );
    const afterComplete = applyDomainEvent(
      afterStart,
      makeEvent(
        "thread.message-sent",
        {
          threadId,
          messageId,
          role: "assistant",
          text: "Hello",
          reasoningText: "thinking",
          attachments: undefined,
          turnId,
          streaming: false,
          createdAt: "2026-04-01T09:04:01.000Z",
          updatedAt: "2026-04-01T09:04:02.000Z",
        },
        {
          sequence: 2,
          occurredAt: "2026-04-01T09:05:02.000Z",
        },
      ),
    );

    expect(afterComplete.threads[0]?.messages).toEqual([
      {
        id: messageId,
        role: "assistant",
        text: "Hello",
        reasoningText: "thinking",
        turnId,
        createdAt: "2026-04-01T09:04:01.000Z",
        completedAt: "2026-04-01T09:04:02.000Z",
        streaming: false,
      },
    ]);
    expect(afterComplete.threads[0]?.latestTurn).toEqual({
      turnId,
      state: "running",
      requestedAt: "2026-04-01T09:04:01.000Z",
      startedAt: "2026-04-01T09:04:01.000Z",
      completedAt: null,
      assistantMessageId: messageId,
    });
    expect(afterComplete.threads[0]?.lastInteractionAt).toBe("2026-04-01T09:05:02.000Z");
    const failed = applyDomainEvent(
      afterComplete,
      makeEvent("thread.session-set", {
        threadId,
        settledTurnId: turnId,
        session: {
          threadId,
          providerName: "codex",
          status: "error",
          activeTurnId: null,
          lastError: "Host exited",
          runtimeMode: "full-access",
          updatedAt: "2026-04-01T09:06:00.000Z",
        },
      }),
    );
    expect(failed.threads[0]?.latestTurn?.state).toBe("error");
  });

  it("estimates thread token usage from message traffic when the provider does not report it", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const next = applyDomainEvent(
      makeState({
        threads: [
          makeThread({
            session: {
              provider: "codex",
              status: "running",
              orchestrationStatus: "running",
              createdAt: "2026-04-01T09:04:00.000Z",
              updatedAt: "2026-04-01T09:04:00.000Z",
            },
          }),
        ],
      }),
      makeEvent("thread.message-sent", {
        threadId,
        messageId: MessageId.makeUnsafe("user-1"),
        role: "user",
        text: "Hello there",
        reasoningText: undefined,
        attachments: undefined,
        turnId: null,
        streaming: false,
        createdAt: "2026-04-01T09:04:01.000Z",
        updatedAt: "2026-04-01T09:04:01.000Z",
      }),
    );

    expect(next.threads[0]?.estimatedContextTokens).toBe(
      roughTokenEstimateFromCharacters("Hello there".length),
    );
    expect(next.threads[0]?.session?.tokenUsageSource).toBe("estimated");
  });

  it("preserves automated authorship when a live message is updated", () => {
    const payload = {
      threadId: ThreadId.makeUnsafe("thread-1"),
      messageId: MessageId.makeUnsafe("automated-message"),
      role: "user" as const,
      text: "scheduled prompt",
      turnId: null,
      streaming: false,
      createdAt: "2026-04-01T09:04:01.000Z",
      updatedAt: "2026-04-01T09:04:01.000Z",
    };
    const sent = applyDomainEvent(
      makeState(),
      makeEvent("thread.message-sent", { ...payload, authorship: "automation" }),
    );
    expect(sent.threads[0]?.messages[0]?.authorship).toBe("automation");
    const updated = applyDomainEvent(
      sent,
      makeEvent("thread.message-sent", { ...payload, text: "updated prompt" }),
    );
    expect(updated.threads[0]?.messages[0]?.authorship).toBe("automation");
    expect(updated.threads[0]?.messages[0]?.text).toBe("updated prompt");
  });

  it("maps skill call metadata from live message events", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const messageId = MessageId.makeUnsafe("user-skill-1");

    const next = applyDomainEvent(
      makeState(),
      makeEvent("thread.message-sent", {
        threadId,
        messageId,
        role: "user",
        text: "$review target",
        skillCall: { name: "review" },
        attachments: undefined,
        turnId: null,
        streaming: false,
        createdAt: "2026-04-01T09:04:01.000Z",
        updatedAt: "2026-04-01T09:04:01.000Z",
      }),
    );

    expect(next.threads[0]?.messages[0]?.skillCall).toEqual({ name: "review" });
  });

  it("accumulates reasoning tokens on an assistant message and keeps them across deltas", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const messageId = MessageId.makeUnsafe("assistant:reasoning-1");
    const turnId = TurnId.makeUnsafe("turn-1");
    const sent = applyDomainEvent(
      makeState(),
      makeEvent("thread.message-sent", {
        threadId,
        messageId,
        role: "assistant",
        text: "Hello",
        reasoningText: "Considering",
        turnId,
        streaming: true,
        createdAt: "2026-04-01T09:04:01.000Z",
        updatedAt: "2026-04-01T09:04:01.000Z",
      }),
    );
    const reported = applyDomainEvent(
      sent,
      makeEvent(
        "thread.message-reasoning-tokens-added",
        {
          threadId,
          messageId,
          turnId,
          tokens: 400,
          estimated: false,
          updatedAt: "2026-04-01T09:04:02.000Z",
        },
        { sequence: 2 },
      ),
    );
    const estimated = applyDomainEvent(
      reported,
      makeEvent(
        "thread.message-reasoning-tokens-added",
        {
          threadId,
          messageId,
          turnId,
          tokens: 100,
          estimated: true,
          updatedAt: "2026-04-01T09:04:03.000Z",
        },
        { sequence: 3 },
      ),
    );
    const completed = applyDomainEvent(
      estimated,
      makeEvent(
        "thread.message-sent",
        {
          threadId,
          messageId,
          role: "assistant",
          text: "",
          turnId,
          streaming: false,
          createdAt: "2026-04-01T09:04:04.000Z",
          updatedAt: "2026-04-01T09:04:04.000Z",
        },
        { sequence: 4 },
      ),
    );

    expect(reported.threads[0]?.messages[0]).toMatchObject({
      reasoningTokens: 400,
      reasoningTokensEstimated: false,
    });
    expect(completed.threads[0]?.messages[0]).toMatchObject({
      text: "Hello",
      reasoningTokens: 500,
      reasoningTokensEstimated: true,
      streaming: false,
    });
  });

  it("ignores reasoning tokens for unknown messages", () => {
    const state = makeState();
    const next = applyDomainEvent(
      state,
      makeEvent("thread.message-reasoning-tokens-added", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        messageId: MessageId.makeUnsafe("missing"),
        turnId: TurnId.makeUnsafe("turn-1"),
        tokens: 10,
        estimated: false,
        updatedAt: "2026-04-01T09:04:02.000Z",
      }),
    );

    expect(next.threads).toBe(state.threads);
  });

  it("reuses live messages when skill call metadata is unchanged", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const messageId = MessageId.makeUnsafe("user-skill-reuse");
    const initialThread = makeThread({
      messages: [
        {
          id: messageId,
          role: "user",
          text: "$review target",
          skillCall: { name: "review" },
          createdAt: "2026-04-01T09:04:01.000Z",
          completedAt: "2026-04-01T09:04:01.000Z",
          streaming: false,
        },
      ],
    });
    const initialState = makeState({ threads: [initialThread] });

    const next = applyDomainEvent(
      initialState,
      makeEvent("thread.message-sent", {
        threadId,
        messageId,
        role: "user",
        text: "$review target",
        skillCall: { name: "review" },
        attachments: undefined,
        turnId: null,
        streaming: false,
        createdAt: "2026-04-01T09:04:01.000Z",
        updatedAt: "2026-04-01T09:04:01.000Z",
      }),
    );

    expect(next.threads[0]?.messages).toBe(initialThread.messages);
  });

  it("updates live messages when skill call metadata changes", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const messageId = MessageId.makeUnsafe("user-skill-flip");
    const initialThread = makeThread({
      messages: [
        {
          id: messageId,
          role: "user",
          text: "$review target",
          createdAt: "2026-04-01T09:04:01.000Z",
          completedAt: "2026-04-01T09:04:01.000Z",
          streaming: false,
        },
      ],
    });
    const initialState = makeState({ threads: [initialThread] });

    const next = applyDomainEvent(
      initialState,
      makeEvent("thread.message-sent", {
        threadId,
        messageId,
        role: "user",
        text: "$review target",
        skillCall: { name: "review" },
        attachments: undefined,
        turnId: null,
        streaming: false,
        createdAt: "2026-04-01T09:04:01.000Z",
        updatedAt: "2026-04-01T09:04:01.000Z",
      }),
    );

    expect(next.threads[0]?.messages).not.toBe(initialThread.messages);
    expect(next.threads[0]?.messages[0]?.skillCall).toEqual({ name: "review" });
  });

  it("preserves hidden-context baseline when estimated token usage is updated from message traffic", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const next = applyDomainEvent(
      makeState({
        threads: [
          makeThread({
            estimatedContextTokens: 1_500,
            session: {
              provider: "codex",
              status: "running",
              orchestrationStatus: "running",
              createdAt: "2026-04-01T09:04:00.000Z",
              updatedAt: "2026-04-01T09:04:00.000Z",
              tokenUsageSource: "estimated",
            },
          }),
        ],
      }),
      makeEvent("thread.message-sent", {
        threadId,
        messageId: MessageId.makeUnsafe("user-2"),
        role: "user",
        text: "Hello there",
        reasoningText: undefined,
        attachments: undefined,
        turnId: null,
        streaming: false,
        createdAt: "2026-04-01T09:04:02.000Z",
        updatedAt: "2026-04-01T09:04:02.000Z",
      }),
    );

    expect(next.threads[0]?.estimatedContextTokens).toBe(
      1_500 + roughTokenEstimateFromCharacters("Hello there".length),
    );
    expect(next.threads[0]?.session?.tokenUsageSource).toBe("estimated");
  });

  it("does not downgrade provider-reported token usage when a new message is sent", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const next = applyDomainEvent(
      makeState({
        threads: [
          makeThread({
            estimatedContextTokens: 157_823,
            modelContextWindowTokens: 258_400,
            session: {
              provider: "codex",
              status: "ready",
              orchestrationStatus: "ready",
              createdAt: "2026-04-01T09:04:00.000Z",
              updatedAt: "2026-04-01T09:04:00.000Z",
              tokenUsageSource: "provider",
            },
          }),
        ],
      }),
      makeEvent("thread.message-sent", {
        threadId,
        messageId: MessageId.makeUnsafe("user-provider-usage-1"),
        role: "user",
        text: "Hello there",
        reasoningText: undefined,
        attachments: undefined,
        turnId: null,
        streaming: false,
        createdAt: "2026-04-01T09:04:03.000Z",
        updatedAt: "2026-04-01T09:04:03.000Z",
      }),
    );

    expect(next.threads[0]?.estimatedContextTokens).toBe(157_823);
    expect(next.threads[0]?.modelContextWindowTokens).toBe(258_400);
    expect(next.threads[0]?.session?.tokenUsageSource).toBe("provider");
  });

  it.each(["ready", "error", "stopped"] as const)(
    "settles the live turn when a session becomes %s",
    (status) => {
      const threadId = ThreadId.makeUnsafe("thread-1"),
        turnId = TurnId.makeUnsafe("turn-1");
      const state = makeState({
        threads: [
          makeThread({
            messages: [
              {
                id: MessageId.makeUnsafe("partial"),
                role: "assistant",
                text: "Visible text",
                createdAt: "2026-04-01T09:01:00.000Z",
                streaming: false,
                turnId,
              },
            ],
            latestTurn: {
              turnId,
              state: "running",
              requestedAt: "2026-04-01T09:00:00.000Z",
              startedAt: null,
              completedAt: null,
              assistantMessageId: null,
            },
          }),
        ],
      });
      const payload = {
        threadId,
        settledTurnId: turnId,
        session: {
          threadId,
          status,
          providerName: "muse",
          runtimeMode: "auto-accept-edits",
          activeTurnId: null,
          lastError: status === "error" ? "Host exited" : null,
          updatedAt: "2026-04-01T09:06:00.000Z",
        },
      } as const;
      const next = applyDomainEvent(state, makeEvent("thread.session-set", payload));
      expect(next.threads[0]?.latestTurn).toMatchObject({
        state: status === "ready" ? "completed" : status === "error" ? "error" : "interrupted",
        completedAt: payload.session.updatedAt,
      });
      const subsequent = applyDomainEvent(
        next,
        makeEvent("thread.session-set", {
          threadId,
          session: {
            ...payload.session,
            status: "running",
            activeTurnId: TurnId.makeUnsafe("turn-2"),
          },
        }),
      );
      expect(subsequent.threads[0]?.messages[0]?.unsuccessfulTurn).toBe(
        status === "ready" ? undefined : true,
      );
      const unrelated = applyDomainEvent(
        state,
        makeEvent("thread.session-set", {
          ...payload,
          settledTurnId: TurnId.makeUnsafe("old-turn"),
        }),
      );
      expect(unrelated.threads[0]?.latestTurn).toBe(state.threads[0]?.latestTurn);

      // A named success in the same provider session can arrive after turn 2 finishes.
      const ready = { ...payload.session, status: "ready" as const, lastError: null };
      const finished = applyDomainEvent(
        subsequent,
        makeEvent("thread.session-set", {
          ...payload,
          session: ready,
          settledTurnId: TurnId.makeUnsafe("turn-2"),
        }),
      );
      const stale = applyDomainEvent(
        finished,
        makeEvent("thread.session-set", {
          ...payload,
          session: { ...ready, updatedAt: "2026-04-01T09:05:00.000Z" },
        }),
      );
      expect(stale.threads[0]?.messages).toBe(finished.threads[0]?.messages);
      const recovered = applyDomainEvent(
        finished,
        makeEvent(
          "thread.session-set",
          {
            ...payload,
            session: ready,
          },
          { sequence: 10 },
        ),
      );
      expect(recovered.threads[0]?.latestTurn).toBe(finished.threads[0]?.latestTurn);
      expect(recovered.threads[0]?.messages[0]?.unsuccessfulTurn).toBe(
        status === "error" ? false : subsequent.threads[0]?.messages[0]?.unsuccessfulTurn,
      );
      if (status === "error")
        expect(recovered.detailCoverageByThreadId?.get(threadId)?.outcomeSequence).toBe(10);
    },
  );

  it.each(["ready", "missing"] as const)(
    "repairs a failed reply across a %s checkpoint and successful settlement",
    (status) => {
      const threadId = ThreadId.makeUnsafe("thread-1");
      const turnId = TurnId.makeUnsafe("recovering");
      const at = "2026-04-01T09:00:00.000Z";
      const id = MessageId.makeUnsafe("reply");
      const thread = makeThread({
        id: threadId,
        messages: [
          { id, role: "assistant", text: "Answer", createdAt: at, streaming: false, turnId },
        ],
        latestTurn: {
          turnId,
          state: "running",
          requestedAt: at,
          startedAt: at,
          completedAt: null,
          assistantMessageId: id,
        },
      });
      const settle = (status: "error" | "ready", sequence: number) =>
        makeEvent(
          "thread.session-set",
          {
            threadId,
            settledTurnId: turnId,
            session: {
              threadId,
              status,
              providerName: "codex",
              runtimeMode: "auto-accept-edits",
              activeTurnId: null,
              lastError: status === "error" ? "Transient" : null,
              updatedAt: at,
            },
          },
          { sequence },
        );
      const batch = createDomainEventBatch();
      const failed = applyDomainEvent(makeState({ threads: [thread] }), settle("error", 1), batch);
      expect(failed.threads[0]?.messages[0]?.unsuccessfulTurn).toBe(true);
      const repaired = applyDomainEvent(
        failed,
        makeEvent(
          "thread.turn-diff-completed",
          {
            threadId,
            turnId,
            checkpointTurnCount: 1,
            checkpointRef: CheckpointRef.makeUnsafe("refs/f5/checkpoint/1"),
            status,
            files: [],
            assistantMessageId: id,
            completedAt: at,
          },
          { sequence: 2 },
        ),
        batch,
      );
      expect(repaired.threads[0]?.messages[0]?.unsuccessfulTurn).toBe(status === "missing");
      const settled = applyDomainEvent(repaired, settle("ready", 3), batch);
      expect(settled.threads[0]?.latestTurn?.state).toBe("completed");
      expect(settled.threads[0]?.messages[0]?.unsuccessfulTurn).toBe(false);
      expect(settled.detailCoverageByThreadId?.get(threadId)?.outcomeSequence).toBe(
        status === "ready" ? 2 : 3,
      );
    },
  );

  it("updates the mapped session state and thread error", () => {
    const turnId = TurnId.makeUnsafe("turn-2");
    const next = applyDomainEvent(
      makeState(),
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: turnId,
          lastError: "boom",
          estimatedContextTokens: 45_000,
          modelContextWindowTokens: 1_050_000,
          tokenUsageSource: "provider",
          updatedAt: "2026-04-01T09:06:00.000Z",
        },
      }),
    );

    expect(next.threads[0]?.session).toEqual({
      provider: "codex",
      providerInstanceId: null,
      status: "running",
      orchestrationStatus: "running",
      activeTurnId: turnId,
      createdAt: "2026-04-01T09:06:00.000Z",
      updatedAt: "2026-04-01T09:06:00.000Z",
      lastError: "boom",
      usageLimit: null,
      tokenUsageSource: "provider",
    });
    expect(next.threads[0]?.error).toBe("boom");
    expect(next.threads[0]?.estimatedContextTokens).toBe(45_000);
    expect(next.threads[0]?.modelContextWindowTokens).toBe(1_050_000);
    expect(next.threads[0]?.latestTurn?.turnId).toBe(turnId);
  });

  for (const detailsLoaded of [true, false])
    it(`drops questions from discarded turns when thread details are ${detailsLoaded ? "loaded" : "unloaded"}`, () => {
      const pending = (turnId: string) => ({
        requestId: ApprovalRequestId.makeUnsafe(`question:${turnId}`),
        turnId: TurnId.makeUnsafe(turnId),
        createdAt: "2026-04-01T09:00:00.000Z",
        responseMode: "message" as const,
        questions: [],
      });
      const kept = pending("kept-turn");
      const state = makeState({
        threads: [
          makeThread({ detailsLoaded, pendingUserInputs: [kept, pending("discarded-turn")] }),
        ],
      });
      const next = applyDomainEvent(
        state,
        makeEvent("thread.reverted", {
          threadId: ThreadId.makeUnsafe("thread-1"),
          turnCount: 1,
          retainedTurnIds: [TurnId.makeUnsafe("kept-turn")],
        }),
      );
      expect(next.threads[0]?.pendingUserInputs).toEqual([kept]);
    });

  it("clears blocking questions on an otherwise unchanged terminal session event", () => {
    const event = makeEvent("thread.session-set", {
      threadId: ThreadId.makeUnsafe("thread-1"),
      session: {
        threadId: ThreadId.makeUnsafe("thread-1"),
        status: "ready",
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: "2026-04-01T09:06:00.000Z",
      },
    });
    const initial = applyDomainEvent(makeState(), event);
    const pending = {
      requestId: ApprovalRequestId.makeUnsafe("blocking-question"),
      turnId: null,
      createdAt: "2026-04-01T09:06:00.000Z",
      questions: [],
    };
    const state = {
      ...initial,
      threads: initial.threads.map((thread) => ({ ...thread, pendingUserInputs: [pending] })),
    };
    expect(applyDomainEvent(state, event).threads[0]?.pendingUserInputs).toEqual([]);
  });

  it("preserves token usage source across session updates that omit token metadata", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const afterUsage = applyDomainEvent(
      makeState(),
      makeEvent("thread.session-set", {
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          estimatedContextTokens: 45_000,
          tokenUsageSource: "provider",
          updatedAt: "2026-04-01T09:06:00.000Z",
        },
      }),
    );

    const afterStatusOnly = applyDomainEvent(
      afterUsage,
      makeEvent("thread.session-set", {
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: TurnId.makeUnsafe("turn-2"),
          lastError: null,
          updatedAt: "2026-04-01T09:06:05.000Z",
        },
      }),
    );

    expect(afterStatusOnly.threads[0]?.estimatedContextTokens).toBe(45_000);
    expect(afterStatusOnly.threads[0]?.session?.tokenUsageSource).toBe("provider");
  });

  it("updates estimatedContextTokens from thread.compacted and marks them as locally estimated", () => {
    const next = applyDomainEvent(
      makeState({
        threads: [
          makeThread({
            session: {
              provider: "codex",
              status: "ready",
              orchestrationStatus: "ready",
              createdAt: "2026-04-01T09:04:00.000Z",
              updatedAt: "2026-04-01T09:04:00.000Z",
              tokenUsageSource: "provider",
            },
          }),
        ],
      }),
      makeEvent("thread.compacted", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        compaction: {
          summary: "Compacted context",
          trigger: "manual",
          estimatedTokens: 1_200,
          modelContextWindowTokens: 400_000,
          createdAt: "2026-04-01T09:07:00.000Z",
          direction: null,
          pivotMessageId: null,
          fromTurnCount: 1,
          toTurnCount: 2,
        },
      }),
    );

    expect(next.threads[0]?.estimatedContextTokens).toBe(1_200);
    expect(next.threads[0]?.session?.tokenUsageSource).toBe("estimated");
    expect(next.threads[0]?.lastInteractionAt).toBe("2026-04-01T09:05:00.000Z");
  });

  it("sanitizes transport-only thread.session-set errors", () => {
    const next = applyDomainEvent(
      makeState(),
      makeEvent("thread.session-set", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "Failed to send WebSocket request.",
          updatedAt: "2026-04-01T09:06:00.000Z",
        },
      }),
    );

    expect(next.threads[0]?.session?.lastError).toBeUndefined();
    expect(next.threads[0]?.error).toBeNull();
  });

  it("upserts activities in sequence order", () => {
    const initialState = makeState({
      threads: [
        makeThread({
          activities: [
            {
              id: EventId.makeUnsafe("activity-2"),
              tone: "tool",
              kind: "tool.completed",
              summary: "Second",
              payload: {},
              turnId: TurnId.makeUnsafe("turn-1"),
              sequence: 2,
              createdAt: "2026-04-01T09:02:00.000Z",
            },
          ],
        }),
      ],
    });

    const next = applyDomainEvent(
      initialState,
      makeEvent("thread.activity-appended", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        activity: {
          id: EventId.makeUnsafe("activity-1"),
          tone: "tool",
          kind: "tool.started",
          summary: "First",
          payload: {},
          turnId: TurnId.makeUnsafe("turn-1"),
          sequence: 1,
          createdAt: "2026-04-01T09:01:00.000Z",
        },
      }),
    );

    expect(next.threads[0]?.activities.map((activity) => activity.id)).toEqual([
      EventId.makeUnsafe("activity-1"),
      EventId.makeUnsafe("activity-2"),
    ]);
  });

  it("keeps thread recency when the live reasoning status is upserted", () => {
    const initialState = makeState({
      threads: [makeThread({ lastInteractionAt: "2026-04-01T09:00:00.000Z" })],
    });
    const next = applyDomainEvent(
      initialState,
      makeEvent("thread.activity-appended", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        activity: {
          id: EventId.makeUnsafe("reasoning-status:thread-1:turn-1"),
          tone: "info",
          kind: "reasoning.status",
          summary: "Thinking",
          payload: { state: "active" },
          turnId: TurnId.makeUnsafe("turn-1"),
          createdAt: "2026-04-01T09:05:00.000Z",
        },
      }),
    );
    expect(next.threads[0]?.activities.map((activity) => activity.kind)).toEqual([
      "reasoning.status",
    ]);
    expect(next.threads[0]?.lastInteractionAt).toBe("2026-04-01T09:00:00.000Z");
  });

  it("replaces thread tasks from the event payload", () => {
    const next = applyDomainEvent(
      makeState({
        threads: [
          makeThread({
            tasks: [
              {
                id: "task-1",
                content: "Old",
                activeForm: "Old",
                status: "pending",
              },
            ],
          }),
        ],
      }),
      makeEvent("thread.tasks.updated", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        tasks: [
          {
            id: "task-2",
            content: "Run lint",
            activeForm: "Running lint",
            status: "in_progress",
          },
        ],
        turnId: TurnId.makeUnsafe("turn-2"),
        updatedAt: "2026-04-01T09:07:00.000Z",
      }),
    );

    expect(next.threads[0]?.tasks).toEqual([
      {
        id: "task-2",
        content: "Run lint",
        activeForm: "Running lint",
        status: "in_progress",
      },
    ]);
    expect(next.threads[0]?.tasksTurnId).toBe(TurnId.makeUnsafe("turn-2"));
    expect(next.threads[0]?.tasksUpdatedAt).toBe("2026-04-01T09:07:00.000Z");
    expect(next.threads[0]?.lastInteractionAt).toBe("2026-04-01T09:07:00.000Z");
  });

  it("uses verified delivery message bindings when reverting retried turns", () => {
    const thread = makeThread();
    const messages = ["abandoned", "accepted", "later"].map((id, index) => ({
      id: MessageId.makeUnsafe(id),
      role: "user" as const,
      text: id,
      attachments: [],
      createdAt: `2026-10-22T12:00:0${index}.000Z`,
      updatedAt: `2026-10-22T12:00:0${index}.000Z`,
      streaming: false,
    }));
    const next = applyDomainEvent(
      makeState({ threads: [{ ...thread, messages }] }),
      makeEvent("thread.reverted", {
        threadId: thread.id,
        turnCount: 1,
        retainedTurnIds: [TurnId.makeUnsafe("retried-turn")],
        retainedMessageIds: [MessageId.makeUnsafe("accepted")],
      }),
    );
    expect(next.threads[0]?.messages.map((message) => message.id)).toEqual(["accepted"]);
  });

  it("applies native task tracking and keeps retained-turn tasks across a revert", () => {
    const turn1 = TurnId.makeUnsafe("turn-1");
    const turn2 = TurnId.makeUnsafe("turn-2");
    const tracking = {
      version: 1 as const,
      source: "claude-task-tools" as const,
      nativeSessionId: "native-1",
      generation: 0,
      syncState: "synced" as const,
      pendingCalls: [
        { nativeCallId: "late", toolName: "TaskUpdate" as const, generation: 0, turnId: turn2 },
      ],
      invalidatedCallIds: [],
      handledCallIds: ["c1", "c2"],
      provenance: [
        { taskId: "1", nativeCallId: "c1", turnId: turn1 },
        { taskId: "2", nativeCallId: "c2", turnId: turn2 },
      ],
      suppressedTaskIds: [],
    };
    const updated = applyDomainEvent(
      makeState({ threads: [makeThread()] }),
      makeEvent("thread.tasks.updated", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        tasks: [
          { id: "1", content: "Keep", activeForm: "Keep", status: "in_progress", owner: "main" },
          { id: "2", content: "Drop", activeForm: "Drop", status: "in_progress", blockedBy: ["1"] },
        ],
        tracking,
        turnId: turn2,
        updatedAt: "2026-04-01T09:07:00.000Z",
      }),
    );
    expect(updated.threads[0]?.tasksTracking).toEqual(tracking);
    expect(updated.threads[0]?.tasks[1]?.blockedBy).toEqual(["1"]);

    const reverted = applyDomainEvent(
      updated,
      makeEvent("thread.reverted", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnCount: 1,
        retainedTurnIds: [turn1],
      }),
    );
    expect(reverted.threads[0]?.tasks.map((task) => task.id)).toEqual(["1"]);
    expect(reverted.threads[0]?.tasksTracking).toMatchObject({
      generation: 1,
      syncState: "sync-required",
      pendingCalls: [],
      invalidatedCallIds: ["late"],
      suppressedTaskIds: ["2"],
    });

    // Without retainedTurnIds, retained checkpoints decide, as for messages.
    const withCheckpoints = {
      ...updated,
      threads: updated.threads.map((thread) => ({
        ...thread,
        turnDiffSummaries: [turn1, turn2].map((turnId, index) => ({
          turnId,
          completedAt: `2026-04-01T09:0${index + 1}:40.000Z`,
          status: "ready" as const,
          checkpointTurnCount: index + 1,
          checkpointRef: `checkpoint-${index + 1}` as never,
          files: [],
        })),
      })),
    };
    const legacy = applyDomainEvent(
      withCheckpoints,
      makeEvent("thread.reverted", { threadId: ThreadId.makeUnsafe("thread-1"), turnCount: 1 }),
    );
    expect(legacy.threads[0]?.tasks.map((task) => task.id)).toEqual(["1"]);
    expect(legacy.threads[0]?.tasksTracking?.suppressedTaskIds).toEqual(["2"]);
  });

  it("upserts proposed plans and keeps the thread recency current", () => {
    const next = applyDomainEvent(
      makeState(),
      makeEvent("thread.proposed-plan-upserted", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        proposedPlan: {
          id: "plan-1",
          turnId: TurnId.makeUnsafe("turn-1"),
          planMarkdown: "# Plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-04-01T09:03:00.000Z",
          updatedAt: "2026-04-01T09:03:30.000Z",
        },
      }),
    );

    expect(next.threads[0]?.proposedPlans).toEqual([
      {
        id: "plan-1",
        turnId: TurnId.makeUnsafe("turn-1"),
        planMarkdown: "# Plan",
        implementedAt: null,
        implementationThreadId: null,
        createdAt: "2026-04-01T09:03:00.000Z",
        updatedAt: "2026-04-01T09:03:30.000Z",
      },
    ]);
    expect(next.threads[0]?.lastInteractionAt).toBe("2026-04-01T09:05:00.000Z");
  });

  it("updates project and workflow collections incrementally", () => {
    const workflow = {
      id: "workflow-1",
      projectId: ProjectId.makeUnsafe("project-2"),
      updatedAt: "2026-04-01T09:10:00.000Z",
    } as unknown as import("@t3tools/contracts").PlanningWorkflow;
    const created = applyDomainEvent(
      makeState({ projects: [], threads: [] }),
      makeEvent("project.created", {
        projectId: ProjectId.makeUnsafe("project-2"),
        title: "New Project",
        workspaceRoot: "/tmp/new-project",
        defaultModel: "gpt-5-codex",
        scripts: [],
        createdAt: "2026-04-01T09:09:00.000Z",
        updatedAt: "2026-04-01T09:09:00.000Z",
      }),
    );
    const withWorkflow = applyDomainEvent(
      created,
      makeEvent(
        "project.workflow-upserted",
        {
          projectId: ProjectId.makeUnsafe("project-2"),
          workflow,
        },
        {
          sequence: 2,
        },
      ),
    );
    const afterDelete = applyDomainEvent(
      withWorkflow,
      makeEvent(
        "project.workflow-deleted",
        {
          projectId: ProjectId.makeUnsafe("project-2"),
          workflowId: "workflow-1" as never,
          deletedAt: "2026-04-01T09:11:00.000Z",
        },
        {
          sequence: 3,
        },
      ),
    );

    expect(created.projects.map((project) => project.id)).toEqual([
      ProjectId.makeUnsafe("project-2"),
    ]);
    expect(withWorkflow.planningWorkflows.map((entry) => entry.id)).toEqual(["workflow-1"]);
    expect(afterDelete.planningWorkflows).toEqual([]);
  });

  it("applies legacy debug workflow events to investigation workflows", () => {
    const workflow = makeInvestigationWorkflow();
    const next = applyDomainEvent(
      makeState(),
      makeEvent(
        "project.debug-workflow-upserted" as never,
        {
          projectId: ProjectId.makeUnsafe("project-1"),
          workflow,
        } as never,
      ),
    );

    expect(next.investigationWorkflows).toEqual([summarizeInvestigationWorkflow(workflow)]);
  });

  it("applies revert by pruning reverted-turn data and clearing tasks", () => {
    const turn1 = TurnId.makeUnsafe("turn-1");
    const turn2 = TurnId.makeUnsafe("turn-2");
    const initialState = makeState({
      threads: [
        makeThread({
          messages: [
            {
              id: MessageId.makeUnsafe("system-1"),
              role: "system",
              text: "System",
              createdAt: "2026-04-01T09:00:00.000Z",
              streaming: false,
            },
            {
              id: MessageId.makeUnsafe("user-1"),
              role: "user",
              text: "First",
              turnId: turn1,
              createdAt: "2026-04-01T09:01:00.000Z",
              streaming: false,
            },
            {
              id: MessageId.makeUnsafe("assistant-1"),
              role: "assistant",
              text: "Answer 1",
              turnId: turn1,
              createdAt: "2026-04-01T09:01:30.000Z",
              completedAt: "2026-04-01T09:01:40.000Z",
              streaming: false,
            },
            {
              id: MessageId.makeUnsafe("user-2"),
              role: "user",
              text: "Second",
              turnId: turn2,
              createdAt: "2026-04-01T09:02:00.000Z",
              streaming: false,
            },
            {
              id: MessageId.makeUnsafe("assistant-2"),
              role: "assistant",
              text: "Answer 2",
              turnId: turn2,
              createdAt: "2026-04-01T09:02:30.000Z",
              completedAt: "2026-04-01T09:02:40.000Z",
              streaming: false,
            },
          ],
          proposedPlans: [
            {
              id: "plan-1",
              turnId: turn1,
              planMarkdown: "# Plan 1",
              implementedAt: null,
              implementationThreadId: null,
              createdAt: "2026-04-01T09:01:10.000Z",
              updatedAt: "2026-04-01T09:01:20.000Z",
            },
            {
              id: "plan-2",
              turnId: turn2,
              planMarkdown: "# Plan 2",
              implementedAt: null,
              implementationThreadId: null,
              createdAt: "2026-04-01T09:02:10.000Z",
              updatedAt: "2026-04-01T09:02:20.000Z",
            },
          ],
          turnDiffSummaries: [
            {
              turnId: turn1,
              completedAt: "2026-04-01T09:01:40.000Z",
              status: "ready",
              assistantMessageId: MessageId.makeUnsafe("assistant-1"),
              checkpointTurnCount: 1,
              checkpointRef: "checkpoint-1" as never,
              files: [],
            },
            {
              turnId: turn2,
              completedAt: "2026-04-01T09:02:40.000Z",
              status: "ready",
              assistantMessageId: MessageId.makeUnsafe("assistant-2"),
              checkpointTurnCount: 2,
              checkpointRef: "checkpoint-2" as never,
              files: [],
            },
          ],
          activities: [
            {
              id: EventId.makeUnsafe("activity-1"),
              tone: "tool",
              kind: "tool.completed",
              summary: "Turn 1",
              payload: {},
              turnId: turn1,
              createdAt: "2026-04-01T09:01:35.000Z",
            },
            {
              id: EventId.makeUnsafe("activity-2"),
              tone: "tool",
              kind: "tool.completed",
              summary: "Turn 2",
              payload: {},
              turnId: turn2,
              createdAt: "2026-04-01T09:02:35.000Z",
            },
          ],
          commandExecutions: [
            {
              id: "command-1" as Thread["commandExecutions"][number]["id"],
              threadId: ThreadId.makeUnsafe("thread-1"),
              turnId: turn1,
              providerItemId: null,
              command: "pwd",
              title: null,
              status: "completed",
              detail: null,
              exitCode: 0,
              startedAt: "2026-04-01T09:01:20.000Z",
              completedAt: "2026-04-01T09:01:21.000Z",
              updatedAt: "2026-04-01T09:01:21.000Z",
              startedSequence: 1,
              lastUpdatedSequence: 2,
            },
            {
              id: "command-2" as Thread["commandExecutions"][number]["id"],
              threadId: ThreadId.makeUnsafe("thread-1"),
              turnId: turn2,
              providerItemId: null,
              command: "ls",
              title: null,
              status: "completed",
              detail: null,
              exitCode: 0,
              startedAt: "2026-04-01T09:02:20.000Z",
              completedAt: "2026-04-01T09:02:21.000Z",
              updatedAt: "2026-04-01T09:02:21.000Z",
              startedSequence: 3,
              lastUpdatedSequence: 4,
            },
          ],
          tasks: [
            {
              id: "task-1",
              content: "Finish turn 2",
              activeForm: "Finishing turn 2",
              status: "in_progress",
            },
          ],
          latestTurn: {
            turnId: turn2,
            state: "completed",
            requestedAt: "2026-04-01T09:02:00.000Z",
            startedAt: "2026-04-01T09:02:00.000Z",
            completedAt: "2026-04-01T09:02:40.000Z",
            assistantMessageId: MessageId.makeUnsafe("assistant-2"),
          },
          estimatedContextTokens: 33_000,
        }),
      ],
    });

    const next = applyDomainEvent(
      initialState,
      makeEvent("thread.reverted", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnCount: 1,
      }),
    );

    expect(next.threads[0]?.messages.map((message) => message.id)).toEqual([
      MessageId.makeUnsafe("system-1"),
      MessageId.makeUnsafe("user-1"),
      MessageId.makeUnsafe("assistant-1"),
    ]);
    expect(next.threads[0]?.proposedPlans.map((plan) => plan.id)).toEqual(["plan-1"]);
    expect(next.threads[0]?.activities.map((activity) => activity.id)).toEqual([
      EventId.makeUnsafe("activity-1"),
    ]);
    expect(next.threads[0]?.commandExecutions.map((execution) => execution.id)).toEqual([
      "command-1" as Thread["commandExecutions"][number]["id"],
    ]);
    expect(next.threads[0]?.tasks).toEqual([]);
    expect(next.threads[0]?.estimatedContextTokens).toBeNull();
    expect(next.threads[0]?.latestTurn).toEqual({
      turnId: turn1,
      state: "completed",
      requestedAt: "2026-04-01T09:01:40.000Z",
      startedAt: "2026-04-01T09:01:40.000Z",
      completedAt: "2026-04-01T09:01:40.000Z",
      assistantMessageId: MessageId.makeUnsafe("assistant-1"),
    });
    const noGit = applyDomainEvent(
      {
        ...initialState,
        threads: initialState.threads.map((thread) => ({ ...thread, turnDiffSummaries: [] })),
      },
      makeEvent("thread.reverted", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnCount: 1,
        retainedTurnIds: [turn1],
      }),
    );
    expect(noGit.threads[0]?.messages).toEqual(next.threads[0]?.messages);
    expect(noGit.threads[0]?.activities).toEqual(next.threads[0]?.activities);
    expect(noGit.threads[0]?.proposedPlans).toEqual(next.threads[0]?.proposedPlans);
    expect(noGit.threads[0]?.commandExecutions).toEqual(next.threads[0]?.commandExecutions);
  });

  it("ignores stale command execution recorded events", () => {
    const commandExecutionId = "command-1" as Thread["commandExecutions"][number]["id"];
    const initialState = makeState({
      threads: [
        makeThread({
          commandExecutions: [
            {
              id: commandExecutionId,
              threadId: ThreadId.makeUnsafe("thread-1"),
              turnId: TurnId.makeUnsafe("turn-1"),
              providerItemId: null,
              command: "bun run lint",
              title: null,
              status: "completed",
              detail: null,
              exitCode: 0,
              startedAt: "2026-04-01T09:01:00.000Z",
              completedAt: "2026-04-01T09:01:05.000Z",
              updatedAt: "2026-04-01T09:01:05.000Z",
              startedSequence: 1,
              lastUpdatedSequence: 5,
            },
          ],
        }),
      ],
    });

    const next = applyDomainEvent(
      initialState,
      makeEvent(
        "thread.command-execution-recorded",
        {
          threadId: ThreadId.makeUnsafe("thread-1"),
          commandExecution: {
            id: commandExecutionId,
            turnId: TurnId.makeUnsafe("turn-1"),
            providerItemId: null,
            command: "bun run lint",
            title: null,
            status: "running",
            detail: null,
            exitCode: null,
            startedAt: "2026-04-01T09:01:00.000Z",
            completedAt: null,
            updatedAt: "2026-04-01T09:01:04.000Z",
          },
        },
        {
          sequence: 4,
        },
      ),
    );

    expect(next).toBe(initialState);
  });

  it("keeps a command description when a later record omits it", () => {
    const commandExecutionId = "command-1" as Thread["commandExecutions"][number]["id"];
    const recordCommand = (input: {
      readonly sequence: number;
      readonly description?: string;
      readonly status: "running" | "completed";
    }) =>
      makeEvent(
        "thread.command-execution-recorded",
        {
          threadId: ThreadId.makeUnsafe("thread-1"),
          commandExecution: {
            id: commandExecutionId,
            turnId: TurnId.makeUnsafe("turn-1"),
            providerItemId: null,
            command: "df -h",
            ...(input.description ? { description: input.description } : {}),
            title: "Command run",
            status: input.status,
            detail: null,
            exitCode: null,
            startedAt: "2026-04-01T09:01:00.000Z",
            completedAt: input.status === "completed" ? "2026-04-01T09:01:05.000Z" : null,
            updatedAt: "2026-04-01T09:01:05.000Z",
          },
        },
        { sequence: input.sequence },
      );

    const started = applyDomainEvent(
      makeState({ threads: [makeThread({ commandExecutions: [] })] }),
      recordCommand({ sequence: 1, description: "Check free disk space", status: "running" }),
    );
    const completed = applyDomainEvent(
      started,
      recordCommand({ sequence: 2, status: "completed" }),
    );

    expect(started.threads[0]?.commandExecutions[0]?.description).toBe("Check free disk space");
    expect(completed.threads[0]?.commandExecutions[0]?.description).toBe("Check free disk space");
    expect(completed.threads[0]?.commandExecutions[0]?.status).toBe("completed");
  });

  it("buffers thread.message-sent while details are loading and the buffer is retained", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const turnId = TurnId.makeUnsafe("turn-1");
    const initialState = makeState({
      threads: [
        makeThread({
          detailsLoaded: false,
        }),
      ],
      detailEventBufferByThreadId: new Map([[threadId, { events: [], retainers: 1 }]]),
    });

    const next = applyDomainEvent(
      initialState,
      makeEvent("thread.message-sent", {
        threadId,
        messageId: MessageId.makeUnsafe("assistant-1"),
        role: "assistant",
        text: "Hello",
        reasoningText: undefined,
        attachments: undefined,
        turnId,
        streaming: false,
        createdAt: "2026-04-01T09:04:01.000Z",
        updatedAt: "2026-04-01T09:04:02.000Z",
      }),
    );

    // The gated message handler leaves thread.messages untouched; the event is
    // queued in the detail buffer for replay after syncThreadDetails resolves.
    expect(next.threads[0]?.messages).toEqual([]);
    expect(next.detailEventBufferByThreadId.get(threadId)?.events).toHaveLength(1);
    expect(next.detailEventBufferByThreadId.get(threadId)?.events[0]?.type).toBe(
      "thread.message-sent",
    );
  });

  it("drops live thread.message-sent events when no detail fetch is in flight", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const next = applyDomainEvent(
      makeState({
        threads: [
          makeThread({
            detailsLoaded: false,
          }),
        ],
      }),
      makeEvent("thread.message-sent", {
        threadId,
        messageId: MessageId.makeUnsafe("assistant-early"),
        role: "assistant",
        text: "Hello early",
        reasoningText: undefined,
        attachments: undefined,
        turnId: null,
        streaming: false,
        createdAt: "2026-04-01T09:04:01.000Z",
        updatedAt: "2026-04-01T09:04:02.000Z",
      }),
    );

    // No buffer + details not loaded → detail mutations are dropped; the next
    // detail fetch/replay will rehydrate state from the read model.
    expect(next.threads[0]?.messages).toEqual([]);
    expect(next.detailEventBufferByThreadId.size).toBe(0);
  });

  it("clears unloaded thread token usage immediately on thread.reverted", () => {
    const next = applyDomainEvent(
      makeState({
        threads: [
          makeThread({
            detailsLoaded: false,
            estimatedContextTokens: 12_345,
            session: {
              provider: "codex",
              status: "ready",
              orchestrationStatus: "ready",
              createdAt: "2026-04-01T09:04:00.000Z",
              updatedAt: "2026-04-01T09:04:00.000Z",
              tokenUsageSource: "provider",
            },
          }),
        ],
      }),
      makeEvent("thread.reverted", {
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnCount: 0,
      }),
    );

    expect(next.threads[0]?.estimatedContextTokens).toBeNull();
    expect(next.threads[0]?.session?.tokenUsageSource).toBeUndefined();
  });

  it("drops unloaded detail mutations when no detail fetch is in flight", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const turnId = TurnId.makeUnsafe("turn-1");
    const initialState = makeState({
      threads: [
        makeThread({
          detailsLoaded: false,
          tasks: [
            {
              id: "task-stale",
              content: "Stale task",
              activeForm: "Stale task",
              status: "pending",
            },
          ],
        }),
      ],
    });

    const next = applyDomainEvent(
      initialState,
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
        turnId,
        updatedAt: "2026-04-01T09:07:00.000Z",
      }),
    );

    expect(next.threads[0]?.tasks).toEqual(initialState.threads[0]?.tasks);
    expect(next.threads[0]?.tasksTurnId).toBeNull();
    expect(next.threads[0]?.tasksUpdatedAt).toBeNull();
    expect(next.threads[0]?.lastInteractionAt).toBe("2026-04-01T09:07:00.000Z");
    expect(next.detailEventBufferByThreadId.size).toBe(0);
  });
});

it("keeps the actual same-turn reply when a synthetic checkpoint arrives", () => {
  const turnId = TurnId.makeUnsafe("turn-final");
  const replyId = MessageId.makeUnsafe("actual-final");
  const thread = makeThread({
    messages: [
      {
        id: replyId,
        turnId,
        role: "assistant",
        text: "Final reply",
        streaming: false,
        createdAt: "2026-04-01T09:00:00.000Z",
      },
    ],
    latestTurn: {
      turnId,
      state: "completed",
      requestedAt: "2026-04-01T09:00:00.000Z",
      startedAt: "2026-04-01T09:00:00.000Z",
      completedAt: "2026-04-01T09:01:00.000Z",
      assistantMessageId: replyId,
    },
  });
  const next = applyDomainEvent(
    makeState({ threads: [thread] }),
    makeEvent("thread.turn-diff-completed", {
      threadId: thread.id,
      turnId,
      checkpointTurnCount: 1,
      checkpointRef: CheckpointRef.makeUnsafe("refs/f5/checkpoint/1"),
      status: "ready",
      files: [],
      assistantMessageId: MessageId.makeUnsafe("assistant:toolu_missing"),
      completedAt: "2026-04-01T09:02:00.000Z",
    }),
  );
  expect(next.threads[0]?.latestTurn?.assistantMessageId).toBe(replyId);
  expect(next.threads[0]?.turnDiffSummaries[0]?.assistantMessageId).toBe(replyId);
});

it.each([false, true])(
  "preserves the newer turn when a late checkpoint arrives (overlap marker %s)",
  (overlapped) => {
    const at = "2026-04-01T09:00:00.000Z";
    const old = TurnId.makeUnsafe("old-turn");
    const thread = makeThread({
      latestTurn: {
        turnId: TurnId.makeUnsafe("new-turn"),
        state: "running",
        requestedAt: at,
        startedAt: at,
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const next = applyDomainEvent(
      makeState({ threads: [thread] }),
      makeEvent("thread.turn-diff-completed", {
        threadId: thread.id,
        turnId: old,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("refs/f5/checkpoint/1"),
        status: overlapped ? "ready" : "missing",
        files: [],
        assistantMessageId: null,
        completedAt: at,
        ...(overlapped ? { checkpointOverlappedAt: at } : {}),
      }),
    );
    expect(next.threads[0]?.latestTurn).toEqual(thread.latestTurn);
    expect(next.threads[0]?.turnDiffSummaries[0]?.turnId).toBe(old);
  },
);

it.each(["running", "interrupted"] as const)(
  "keeps %s turn state when its checkpoint arrives",
  (state) => {
    const thread = makeThread({
      latestTurn: {
        turnId: TurnId.makeUnsafe("turn-1"),
        state,
        requestedAt: "2026-04-01T09:00:00.000Z",
        startedAt: "2026-04-01T09:00:00.000Z",
        completedAt: state === "running" ? null : "2026-04-01T09:01:00.000Z",
        assistantMessageId: null,
      },
    });
    const next = applyDomainEvent(
      makeState({ threads: [thread] }),
      makeEvent("thread.turn-diff-completed", {
        threadId: thread.id,
        turnId: TurnId.makeUnsafe("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.makeUnsafe("refs/f5/checkpoint/1"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: "2026-04-01T09:02:00.000Z",
      }),
    );
    expect(next.threads[0]?.latestTurn?.state).toBe(state);
    expect(next.threads[0]?.latestTurn?.completedAt).toBe(thread.latestTurn?.completedAt);
  },
);

it("removes only identified native rewind turns while preserving the active turn and unrelated history", () => {
  const now = "2026-10-19T00:00:00.000Z";
  const ids = ["other-provider", "kept-pi", "removed-pi", "native-command"].map((id) =>
    TurnId.make(id),
  );
  const latestTurn = {
    turnId: ids[3]!,
    state: "running" as const,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    assistantMessageId: null,
  };
  const thread = makeThread({
    latestTurn,
    messages: ids.map((turnId, index) => ({
      id: MessageId.make(`native-${index}`),
      role: "assistant" as const,
      text: turnId,
      turnId,
      streaming: false,
      createdAt: now,
    })),
    activities: ids.map((turnId, index) => ({
      id: EventId.make(`native-${index}`),
      kind: "tool.completed",
      tone: "tool" as const,
      summary: turnId,
      turnId,
      payload: {},
      createdAt: now,
    })),
  });
  thread.messages.push({
    id: MessageId.make("user-removed"),
    role: "user",
    text: "Removed prompt",
    turnId: null,
    streaming: false,
    createdAt: now,
  });
  thread.messages.push({
    id: MessageId.make("user-unlocated"),
    role: "user",
    text: "Preserve unlocated",
    turnId: null,
    streaming: false,
    createdAt: now,
  });
  const event = makeEvent("thread.reverted", {
    threadId: thread.id,
    turnCount: 0,
    nativeTurnId: ids[3]!,
    removedTurnIds: [ids[2]!],
    removedMessageIds: [MessageId.make("user-removed")],
  });
  const next = applyDomainEvent(makeState({ threads: [thread] }), event).threads[0]!;
  expect(next.messages.map((message) => message.turnId)).toEqual([ids[0], ids[1], ids[3], null]);
  expect(next.messages.at(-1)?.id).toBe("user-unlocated");
  expect(next.activities.map((activity) => activity.turnId)).toEqual([ids[0], ids[1], ids[3]]);
  expect(next.latestTurn).toBe(latestTurn);
  expect(applyDomainEvent(makeState({ threads: [next] }), event).threads[0]?.messages).toEqual(
    next.messages,
  );
});

describe("streaming batch and timeline work", () => {
  it("replaces the streaming plan and thought label while reusing other rows", () => {
    const createdAt = "2026-04-01T09:00:00.000Z";
    const messages = [
      {
        id: MessageId.makeUnsafe("user"),
        role: "user" as const,
        text: "Make a plan",
        streaming: false,
        createdAt,
      },
    ];
    const plan = {
      id: OrchestrationProposedPlanId.makeUnsafe("plan"),
      turnId: TurnId.makeUnsafe("turn"),
      planMarkdown: "First",
      createdAt,
      updatedAt: createdAt,
      implementedAt: null,
      implementationThreadId: null,
    };
    const entryCache = createTimelineEntryCache();
    const rowCache = createTimelineRowCache();
    const build = (markdown: string, thought: string) =>
      buildTimelineRows({
        timelineEntries: deriveTimelineEntries(
          messages,
          [{ ...plan, planMarkdown: markdown }],
          [],
          undefined,
          entryCache,
        ),
        completionDividerBeforeEntryId: null,
        completionSummary: null,
        isWorking: true,
        activeTurnStartedAt: createdAt,
        liveActivity: { kind: "thinking", detail: thought },
        expandMcpToolCalls: false,
        cache: rowCache,
      });
    const before = build("First", "Reading");
    const after = build("First, then second", "Writing");
    expect(after.find((row) => row.kind === "message")).toBe(
      before.find((row) => row.kind === "message"),
    );
    expect(after.find((row) => row.kind === "proposed-plan")?.proposedPlan.planMarkdown).toBe(
      "First, then second",
    );
    expect(after.at(-1)).toMatchObject({ kind: "working", activity: "Thinking: Writing" });
    expect(entryCache.structuralDerivations).toBe(1);
    expect(rowCache.structuralDerivations).toBe(1);
  });

  it("copies the thread collection once and reuses timeline structure for text-only updates", () => {
    const fixed = {
      id: MessageId.makeUnsafe("fixed"),
      role: "user" as const,
      text: "Earlier question",
      streaming: false,
      createdAt: "2026-04-01T09:00:00.000Z",
    };
    const original = makeState({ threads: [makeThread({ messages: [fixed] })] });
    const attachments = messageAttachmentSources(original.threads[0]!.messages);
    const id = MessageId.makeUnsafe("streaming");
    const event = (text: string, sequence: number) =>
      makeEvent(
        "thread.message-sent",
        {
          threadId: original.threads[0]!.id,
          messageId: id,
          role: "assistant",
          text,
          turnId: null,
          streaming: true,
          createdAt: "2026-04-01T09:04:00.000Z",
          updatedAt: "2026-04-01T09:04:00.000Z",
        },
        { sequence },
      );
    const batch = createDomainEventBatch();
    let state = applyDomainEvent(original, event("A", 1), batch);
    const owned = state.threads;
    expect(owned).not.toBe(original.threads);
    const plans: [] = [],
      work: [] = [],
      commands: [] = [];
    const entries = createTimelineEntryCache();
    const rows = createTimelineRowCache();
    const derive = () =>
      deriveTimelineEntries(state.threads[0]!.messages, plans, work, commands, entries);
    const build = () =>
      buildTimelineRows({
        timelineEntries: derive(),
        completionDividerBeforeEntryId: null,
        completionSummary: null,
        isWorking: false,
        activeTurnStartedAt: null,
        liveActivity: null,
        expandMcpToolCalls: false,
        cache: rows,
      });
    const fixedRow = build()[0];
    for (let index = 2; index < 20; index++) {
      state = applyDomainEvent(state, event("a", index), batch);
      expect(state.threads).toBe(owned);
      const rendered = build();
      expect(rendered[1]?.kind === "message" && rendered[1].message.text.length).toBe(index);
      expect(rendered[0]).toBe(fixedRow);
      expect(messageAttachmentSources(state.threads[0]!.messages)).toBe(attachments);
    }
    expect(original.threads[0]?.messages).toEqual([fixed]);
    expect(entries.structuralDerivations).toBe(1);
    expect(rows.structuralDerivations).toBe(1);
    expect(entries.contentUpdates).toBe(18);
    expect(rows.contentUpdates).toBe(18);
    expect(state.detailCoverageByThreadId?.get(original.threads[0]!.id)?.latestMutation).toBe(19);
    // History replacement gets a fresh structural identity and invalidates caches.
    state = {
      ...state,
      threads: [
        {
          ...state.threads[0]!,
          messages: state.threads[0]!.messages.map((message) => ({
            ...message,
            text: "replacement",
          })),
        },
      ],
    };
    build();
    expect(entries.structuralDerivations).toBe(2);
    expect(rows.structuralDerivations).toBe(2);
  });
});
