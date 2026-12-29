import { writePullRequestReferenceDrag } from "../lib/pullRequestReference";
import {
  assistantResponseContextMatches,
  serializeAssistantResponseContext,
} from "@t3tools/shared/assistantResponseContext";

function quotedAssistantText(prompt: string) {
  return assistantResponseContextMatches(prompt)
    .filter((match) => match.record.kind === "quote")
    .map((match) => match.record.text)
    .join("\n");
}
import { F5_THREAD_REFERENCE_MIME, writeThreadReferenceDrag } from "../lib/threadReferenceDrag";
import { endPanelTabDrag, readActivePanelTabDrag, startPanelTabDrag } from "../lib/panelTabDrag";
import { promptLinkScheme } from "./promptLinks/copyPromptLink";
import { waitForTimelineLayout } from "../test/timeline";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { projectSettingsQueryOptions } from "../lib/projectSettingsQuery";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { resetProtocolStateForTests, setServerBootstrap } from "../protocolState";
import { ensureNativeApi, resetNativeApiForTests } from "../nativeApi";
import { getWsConnectionState, resetWsConnectionStateForTests } from "../wsConnectionState";
import { serverBootstrapFixture as baseServerBootstrapFixture } from "../test/serverBootstrap";
// Production CSS is part of the behavior under test because row height depends on it.
import "../index.css";

import {
  AGENTS_WS_METHODS,
  ScheduledTaskId,
  ScheduledTaskRunId,
  BOOTSTRAP_THREAD_DELETED_ERROR_CODE,
  BOOTSTRAP_THREAD_NOT_CREATED_ERROR_CODE,
  NATIVE_OPERATION_WS_METHODS,
  USAGE_WS_METHODS,
  CommandId,
  DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  ORCHESTRATION_WS_CHANNELS,
  ORCHESTRATION_WS_METHODS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  PR_HUB_WS_METHODS,
  type OrchestrationFileChange,
  type OrchestrationGetThreadCommandExecutionResult,
  type OrchestrationGetThreadFileChangeResult,
  type OrchestrationGetThreadFileChangesResult,
  type OrchestrationCommandExecution,
  type OrchestrationEvent,
  type OrchestrationGetThreadCommandExecutionsResult,
  MessageId,
  type OrchestrationReadModel,
  type ProjectId,
  type ProjectScript,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerConfig,
  ThreadId,
  type ThreadWorkspaceStatus,
  TurnId,
  type WsWelcomePayload,
  WS_CHANNELS,
  WS_METHODS,
  OrchestrationSessionStatus,
} from "@t3tools/contracts";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { HttpResponse, http, ws } from "msw";
import { noAuthStatusHandler } from "../test/browserAuth";
import { setupWorker } from "msw/browser";
import type { ReactNode } from "react";
import type {} from "@vitest/browser-playwright"; // Types cdp() as a Playwright CDPSession.
import { cdp, page, userEvent } from "vitest/browser";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { timelineScrollAnchors } from "./chat/timelineScrollAnchors";
import { toastManager } from "./ui/toast";
import { render } from "vitest-browser-react";

import { type ComposerImageAttachment, useComposerDraftStore } from "../composerDraftStore";
import { useFreshSessionStore } from "../freshSessionStore";
import { resetThreadModelOptionsSeedsForTests } from "../threadModelOptionsSeeds";
import {
  clearAllPendingTurnDispatchArtifacts,
  usePendingTurnDispatchStore,
} from "../pendingTurnDispatchStore";
import { parsePersistedAppSettings } from "../appSettings";
import { appendAttachedFilesToPrompt } from "../lib/attachedFiles";
import { orchestrationQueryKeys } from "../lib/orchestrationReactQuery";
import { resetLiveThreadWarmSchedulerForTests } from "../lib/threadPreload";
import {
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  type TerminalContextDraft,
} from "../lib/terminalContext";
import { isMacPlatform } from "../lib/utils";
import { useModelPreferencesStore } from "../modelPreferencesStore";
import { useNextTurnQueueStore } from "../nextTurnQueueStore";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { useRecoveryStateStore } from "../recoveryStateStore";
import { useTerminalStateStore } from "../terminalStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { getRouter } from "../router";
import { useStore } from "../store";
import { useWorkflowCreateDialogStore } from "../workflowCreateDialogStore";
import { reconcileDraftThreadsAfterStartupSnapshot } from "../orchestration/syncController";
import { createTestServerProvider } from "../testServerProvider";
import { createPlanningWorkflow, createDocumentReaderPass } from "../test/workflowFixtures";
import {
  F5_FILE_MENTION_MIME,
  workspaceIdentityForRoot,
  writeFileTreeDragMention,
} from "./fileTreeDragMention";
import { createComposerMention } from "../composer-editor-mentions";
import { useComposerMentionHistoryStore } from "../composerMentionHistoryStore";
import { usePendingUserInputDraftStore } from "../pendingUserInputDraftStore";
import { useLocalDraftErrorStore } from "../localDraftErrorStore";
import { requestComposerFocus, useComposerFocusRequestStore } from "../composerFocusRequestStore";

vi.mock("./DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => children ?? null,
}));

// Counts commits inside the timeline and composer subtrees for the render isolation tests.
// The timeline wrapper is memoized like the real component, so it renders exactly when the
// real one would; the composer wrapper is not, because the real composer is not memoized.
const renderCommits = vi.hoisted(() => ({ timeline: 0, composer: 0 }));

vi.mock("./chat/MessagesTimeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/MessagesTimeline")>();
  const { Profiler, createElement, memo } = await import("react");
  const Timeline = actual.MessagesTimeline;
  const ProfiledTimeline = memo(function ProfiledMessagesTimeline(
    props: Parameters<typeof Timeline>[0],
  ) {
    return createElement(
      Profiler,
      {
        id: "timeline",
        onRender: () => {
          renderCommits.timeline += 1;
        },
      },
      createElement(Timeline, props),
    );
  });
  return { ...actual, MessagesTimeline: ProfiledTimeline };
});

vi.mock("./chat/composer/ChatComposer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/composer/ChatComposer")>();
  const { Profiler, createElement } = await import("react");
  const Composer = actual.ChatComposer;
  function ProfiledChatComposer(props: Parameters<typeof Composer>[0]) {
    return createElement(
      Profiler,
      {
        id: "composer",
        onRender: () => {
          renderCommits.composer += 1;
        },
      },
      createElement(Composer, props),
    );
  }
  return { ...actual, ChatComposer: ProfiledChatComposer };
});

const sidebarRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("./Sidebar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./Sidebar")>();
  const { createElement } = await import("react");
  const Sidebar = actual.default;
  function CountedSidebar() {
    sidebarRenders.count += 1;
    return createElement(Sidebar);
  }
  return { ...actual, default: CountedSidebar };
});

// Counts renders of the right panel tab strip, not of the surface below it. The strip renders
// the tab menu on every render, so the unmemoized menu stands in for the strip.
const tabStripRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("./RightPanelTabMenu", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./RightPanelTabMenu")>();
  const { createElement } = await import("react");
  const Menu = actual.RightPanelTabMenu;
  function CountedRightPanelTabMenu(props: Parameters<typeof Menu>[0]) {
    tabStripRenders.count += 1;
    return createElement(Menu, props);
  }
  return { ...actual, RightPanelTabMenu: CountedRightPanelTabMenu };
});

const redesignBootstrapFixture = {
  ...baseServerBootstrapFixture,
  capabilities: [...baseServerBootstrapFixture.capabilities, "composer-redesign"],
};

let serverBootstrapFixture = baseServerBootstrapFixture;

// Set both before mounting so a late WebSocket welcome cannot reset the limit.
function setTestInputLimit(maxInputChars: number) {
  serverBootstrapFixture = {
    ...serverBootstrapFixture,
    sendLimits: { ...serverBootstrapFixture.sendLimits, maxInputChars },
  };
  setServerBootstrap(serverBootstrapFixture);
}

const THREAD_ID = "thread-browser-test" as ThreadId;
const UUID_ROUTE_RE = /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROJECT_ID = "project-1" as ProjectId;
const NOW_ISO = "2026-03-04T12:00:00.000Z";
const BASE_TIME_MS = Date.parse(NOW_ISO);
const ATTACHMENT_SVG = "<svg xmlns='http://www.w3.org/2000/svg' width='120' height='300'></svg>";
const APP_SETTINGS_STORAGE_KEY = "t3code:app-settings:v1";

interface WsRequestEnvelope {
  id: string;
  body: {
    _tag: string;
    [key: string]: unknown;
  };
}

interface TestWsClient {
  send: (data: string) => void;
  close: () => void;
}

type WsRequestResolution =
  | { type: "result"; result: unknown }
  | { type: "error"; message: string; code?: string }
  | { type: "close" };

type MaybePromise<T> = T | Promise<T>;

interface TestFixture {
  snapshot: OrchestrationReadModel;
  serverConfig: ServerConfig;
  threadCommandExecutionsByThreadId: Record<string, OrchestrationGetThreadCommandExecutionsResult>;
  threadFileChangesByThreadId: Record<string, OrchestrationGetThreadFileChangesResult>;
  threadFileChangeById: Record<string, Record<string, OrchestrationFileChange>>;
  welcome: WsWelcomePayload;
  resolveWsRequest?: (
    body: WsRequestEnvelope["body"],
    client: TestWsClient,
  ) => MaybePromise<WsRequestResolution | null | undefined>;
}

let fixture: TestFixture;
const wsRequests: WsRequestEnvelope["body"][] = [];
const wsLink = ws.link(/ws(s)?:\/\/.*/);

interface ViewportSpec {
  name: string;
  width: number;
  height: number;
}

const DEFAULT_VIEWPORT: ViewportSpec = {
  name: "desktop",
  width: 960,
  height: 1_100,
};

interface UserRowMeasurement {
  measuredRowHeightPx: number;
  timelineWidthMeasuredPx: number;
}

interface TimelineRowMeasurement extends UserRowMeasurement {
  rowBottomPx: number;
  rowTopPx: number;
  nextRowTopPx: number | null;
}

interface MountedChatView {
  cleanup: () => Promise<void>;
  measureUserRow: (targetMessageId: MessageId) => Promise<UserRowMeasurement>;
  measureTimelineRow: (options: {
    rowSelector: string;
    nextRowSelector?: string;
    // When true, don't scroll to the top before searching for the row. The
    // caller is responsible for ensuring the row is within the initial view
    // (e.g. placed near the end of the timeline so LegendList's
    // initialScrollAtEnd renders it). Useful to avoid flakes when the
    // scroll-up dance doesn't trigger re-virtualization reliably across test
    // runs.
    scrollToTop?: boolean;
  }) => Promise<TimelineRowMeasurement>;
  setViewport: (viewport: ViewportSpec) => Promise<void>;
  router: ReturnType<typeof getRouter>;
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

function isPromiseLike<T>(value: MaybePromise<T> | null | undefined): value is Promise<T> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function isoAt(offsetSeconds: number): string {
  return new Date(BASE_TIME_MS + offsetSeconds * 1_000).toISOString();
}

function createBaseServerConfig(): ServerConfig {
  return {
    cwd: "/repo/project",
    keybindingsConfigPath: "/repo/project/.t3code-keybindings.json",
    keybindings: [],
    customKeybindings: [],
    issues: [],
    providers: [createTestServerProvider("codex", { checkedAt: NOW_ISO })],
    availableEditors: [],
  };
}

function createModKeybinding(
  command: ServerConfig["keybindings"][number]["command"],
  key: string,
  options?: {
    shiftKey?: boolean;
    whenAst?: ServerConfig["keybindings"][number]["whenAst"];
  },
): ServerConfig["keybindings"][number] {
  return {
    command,
    shortcut: {
      key,
      metaKey: false,
      ctrlKey: false,
      shiftKey: options?.shiftKey ?? false,
      altKey: false,
      modKey: true,
    },
    ...(options?.whenAst ? { whenAst: options.whenAst } : {}),
  };
}

function dispatchAgentsShortcut(target: HTMLElement) {
  const useMetaForMod = isMacPlatform(navigator.platform);
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "B",
      metaKey: useMetaForMod,
      ctrlKey: !useMetaForMod,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function createUserMessage(options: {
  id: MessageId;
  text: string;
  offsetSeconds: number;
  attachments?: Array<{
    type: "image";
    id: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
  }>;
}) {
  return {
    id: options.id,
    role: "user" as const,
    text: options.text,
    ...(options.attachments ? { attachments: options.attachments } : {}),
    turnId: null,
    streaming: false,
    createdAt: isoAt(options.offsetSeconds),
    updatedAt: isoAt(options.offsetSeconds + 1),
  };
}

function createAssistantMessage(options: {
  id: MessageId;
  text: string;
  offsetSeconds: number;
  reasoningText?: string;
  streaming?: boolean;
}) {
  return {
    id: options.id,
    role: "assistant" as const,
    text: options.text,
    ...(options.reasoningText ? { reasoningText: options.reasoningText } : {}),
    turnId: null,
    streaming: options.streaming ?? false,
    createdAt: isoAt(options.offsetSeconds),
    updatedAt: isoAt(options.offsetSeconds + 1),
  };
}

function createCommandExecution(
  overrides: Partial<OrchestrationCommandExecution> = {},
): OrchestrationCommandExecution {
  return {
    id: "command-execution-1" as OrchestrationCommandExecution["id"],
    threadId: THREAD_ID,
    turnId: TurnId.makeUnsafe("turn-command-browser-test"),
    providerItemId: null,
    command: "/bin/zsh -lc 'echo hello'",
    title: null,
    status: "completed",
    detail: null,
    exitCode: 0,
    output: "hello",
    outputTruncated: false,
    startedAt: isoAt(10),
    completedAt: isoAt(11),
    updatedAt: isoAt(11),
    startedSequence: 1,
    lastUpdatedSequence: 2,
    ...overrides,
  };
}

function createThreadActivity(options: {
  id: string;
  createdAt: string;
  kind: string;
  summary: string;
  tone?: OrchestrationReadModel["threads"][number]["activities"][number]["tone"];
  payload?: Record<string, unknown>;
  turnId?: OrchestrationReadModel["threads"][number]["activities"][number]["turnId"];
  sequence?: number;
}): OrchestrationReadModel["threads"][number]["activities"][number] {
  return {
    id: options.id as OrchestrationReadModel["threads"][number]["activities"][number]["id"],
    createdAt: options.createdAt,
    kind: options.kind,
    summary: options.summary,
    tone: options.tone ?? "tool",
    payload: options.payload ?? {},
    turnId: options.turnId ?? null,
    ...(options.sequence !== undefined ? { sequence: options.sequence } : {}),
  };
}

function createTerminalContext(input: {
  id: string;
  terminalLabel: string;
  lineStart: number;
  lineEnd: number;
  text: string;
}): TerminalContextDraft {
  return {
    id: input.id,
    threadId: THREAD_ID,
    terminalId: `terminal-${input.id}`,
    terminalLabel: input.terminalLabel,
    lineStart: input.lineStart,
    lineEnd: input.lineEnd,
    text: input.text,
    createdAt: NOW_ISO,
  };
}

function createComposerImageAttachment(input: {
  id: string;
  name: string;
}): ComposerImageAttachment {
  const file = new File([ATTACHMENT_SVG], input.name, {
    type: "image/svg+xml",
  });

  return {
    type: "image",
    id: input.id,
    name: input.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: URL.createObjectURL(file),
    file,
  };
}

function createSnapshotForTargetUser(options: {
  targetMessageId: MessageId;
  targetText: string;
  targetAttachmentCount?: number;
  tasks?: OrchestrationReadModel["threads"][number]["tasks"];
  sessionStatus?: OrchestrationSessionStatus;
  fillerPairCount?: number;
  targetPairIndex?: number;
}): OrchestrationReadModel {
  const messages: Array<OrchestrationReadModel["threads"][number]["messages"][number]> = [];
  const fillerPairCount = options.fillerPairCount ?? 22;
  const targetPairIndex = options.targetPairIndex ?? 3;

  for (let index = 0; index < fillerPairCount; index += 1) {
    const isTarget = index === targetPairIndex;
    const userId = `msg-user-${index}` as MessageId;
    const assistantId = `msg-assistant-${index}` as MessageId;
    const attachments =
      isTarget && (options.targetAttachmentCount ?? 0) > 0
        ? Array.from({ length: options.targetAttachmentCount ?? 0 }, (_, attachmentIndex) => ({
            type: "image" as const,
            id: `attachment-${attachmentIndex + 1}`,
            name: `attachment-${attachmentIndex + 1}.png`,
            mimeType: "image/png",
            sizeBytes: 128,
          }))
        : undefined;

    messages.push(
      createUserMessage({
        id: isTarget ? options.targetMessageId : userId,
        text: isTarget ? options.targetText : `filler user message ${index}`,
        offsetSeconds: messages.length * 3,
        ...(attachments ? { attachments } : {}),
      }),
    );
    messages.push(
      createAssistantMessage({
        id: assistantId,
        text: `assistant filler ${index}`,
        offsetSeconds: messages.length * 3,
      }),
    );
  }

  return {
    snapshotSequence: 1,
    projects: [
      {
        id: PROJECT_ID,
        title: "Project",
        workspaceRoot: "/repo/project",
        defaultModel: "gpt-5",
        scripts: [],
        memories: [],
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    planningWorkflows: [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
    threads: [
      {
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Browser test thread",
        model: "gpt-5",
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: "main",
        worktreePath: null,
        latestTurn: null,
        archivedAt: null,
        createdAt: NOW_ISO,
        lastInteractionAt: NOW_ISO,
        updatedAt: NOW_ISO,
        deletedAt: null,
        messages,
        activities: [],
        proposedPlans: [],
        tasks: options.tasks ?? [],
        tasksTurnId: null,
        tasksUpdatedAt: null,
        compaction: null,
        checkpoints: [],
        session: {
          threadId: THREAD_ID,
          status: options.sessionStatus ?? "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW_ISO,
        },
      },
    ],
    updatedAt: NOW_ISO,
  };
}

function buildFixture(snapshot: OrchestrationReadModel): TestFixture {
  return {
    snapshot,
    serverConfig: createBaseServerConfig(),
    threadCommandExecutionsByThreadId: {
      [THREAD_ID]: {
        threadId: THREAD_ID,
        executions: [],
        latestSequence: 0,
        isFullSync: true,
      },
    },
    threadFileChangesByThreadId: {
      [THREAD_ID]: {
        threadId: THREAD_ID,
        fileChanges: [],
        latestSequence: 0,
        isFullSync: true,
      },
    },
    threadFileChangeById: {
      [THREAD_ID]: {},
    },
    welcome: {
      cwd: "/repo/project",
      projectName: "Project",
      bootstrapProjectId: PROJECT_ID,
      bootstrapThreadId: THREAD_ID,
    },
  };
}

function addThreadToSnapshot(
  snapshot: OrchestrationReadModel,
  threadId: ThreadId,
): OrchestrationReadModel {
  return {
    ...snapshot,
    snapshotSequence: snapshot.snapshotSequence + 1,
    threads: [
      ...snapshot.threads,
      {
        id: threadId,
        projectId: PROJECT_ID,
        title: "New thread",
        model: "gpt-5",
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: "main",
        worktreePath: null,
        latestTurn: null,
        archivedAt: null,
        createdAt: NOW_ISO,
        lastInteractionAt: NOW_ISO,
        updatedAt: NOW_ISO,
        deletedAt: null,
        messages: [],
        activities: [],
        proposedPlans: [],
        tasks: [],
        tasksTurnId: null,
        tasksUpdatedAt: null,
        compaction: null,
        checkpoints: [],
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW_ISO,
        },
      },
    ],
  };
}

function createDraftOnlySnapshot(): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-draft-target" as MessageId,
    targetText: "draft thread",
  });
  return {
    ...snapshot,
    threads: [],
  };
}

function createSnapshotWithLongProposedPlan(): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-plan-target" as MessageId,
    targetText: "plan thread",
  });
  const planMarkdown = [
    "# Ship plan mode follow-up",
    "",
    "- Step 1: capture the thread-open trace",
    "- Step 2: identify the main-thread bottleneck",
    "- Step 3: keep collapsed cards cheap",
    "- Step 4: render the full markdown only on demand",
    "- Step 5: preserve export and save actions",
    "- Step 6: add regression coverage",
    "- Step 7: verify route transitions stay responsive",
    "- Step 8: confirm no server-side work changed",
    "- Step 9: confirm short plans still render normally",
    "- Step 10: confirm long plans stay collapsed by default",
    "- Step 11: confirm preview text is still useful",
    "- Step 12: confirm plan follow-up flow still works",
    "- Step 13: confirm timeline virtualization still behaves",
    "- Step 14: confirm theme styling still looks correct",
    "- Step 15: confirm save dialog behavior is unchanged",
    "- Step 16: confirm download behavior is unchanged",
    "- Step 17: confirm code fences do not parse until expand",
    "- Step 18: confirm preview truncation ends cleanly",
    "- Step 19: confirm markdown links still open in editor after expand",
    "- Step 20: confirm deep hidden detail only appears after expand",
    "",
    "```ts",
    "export const hiddenPlanImplementationDetail = 'deep hidden detail only after expand';",
    "```",
  ].join("\n");

  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            proposedPlans: [
              {
                id: "plan-browser-test",
                turnId: null,
                planMarkdown,
                implementedAt: null,
                implementationThreadId: null,
                createdAt: isoAt(1_000),
                updatedAt: isoAt(1_001),
              },
            ],
            updatedAt: isoAt(1_001),
          })
        : thread,
    ),
  };
}

function createPlanFollowUpSnapshot(): OrchestrationReadModel {
  const snapshot = createSnapshotWithLongProposedPlan();
  return {
    ...snapshot,
    updatedAt: isoAt(1_010),
    threads: snapshot.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            interactionMode: "plan" as const,
            latestTurn: {
              turnId: TurnId.makeUnsafe("turn-plan-follow-up"),
              state: "completed" as const,
              requestedAt: isoAt(1_000),
              startedAt: isoAt(1_001),
              completedAt: isoAt(1_002),
              assistantMessageId: null,
            },
            session: thread.session
              ? Object.assign({}, thread.session, {
                  status: "ready" as const,
                  activeTurnId: null,
                  updatedAt: isoAt(1_010),
                })
              : null,
            updatedAt: isoAt(1_010),
          })
        : thread,
    ),
  };
}

function createWorkflowImplementation(
  overrides: Partial<
    NonNullable<OrchestrationReadModel["planningWorkflows"][number]["implementation"]>
  > = {},
): NonNullable<OrchestrationReadModel["planningWorkflows"][number]["implementation"]> {
  return {
    implementationSlot: { provider: "codex", model: "gpt-5" },
    threadId: "workflow-implementation-thread" as ThreadId,
    implementationTurnId: null,
    revisionTurnId: null,
    codeReviewEnabled: true,
    codeReviews: [],
    status: "implementing",
    error: null,
    retryCount: 0,
    lastRetryAt: null,
    updatedAt: isoAt(1_011),
    ...overrides,
  };
}

function createMergeWorkflowPlanFollowUpSnapshot(options?: {
  approvedPlanId?: string | null;
  implementation?: OrchestrationReadModel["planningWorkflows"][number]["implementation"];
}): OrchestrationReadModel {
  const snapshot = createPlanFollowUpSnapshot();
  return {
    ...snapshot,
    planningWorkflows: [
      createPlanningWorkflow({
        projectId: PROJECT_ID,
        now: NOW_ISO,
        title: "Merge workflow",
        branchA: {
          status: "revised",
          planTurnId: TurnId.makeUnsafe("branch-a-plan-turn"),
        },
        branchB: {
          status: "revised",
          planTurnId: TurnId.makeUnsafe("branch-b-plan-turn"),
        },
        merge: {
          threadId: THREAD_ID,
          outputFilePath: "plans/merge-workflow-merged.md",
          turnId: TurnId.makeUnsafe("turn-plan-follow-up"),
          approvedPlanId: options?.approvedPlanId ?? "plan-browser-test",
          status: "manual_review",
          updatedAt: isoAt(1_010),
        },
        implementation: options?.implementation ?? null,
      }),
    ],
  };
}

function createSnapshotWithCodexRuntimeSkills(): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-codex-runtime-skills" as MessageId,
    targetText: "codex runtime skills target",
  });

  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            activities: [
              ...thread.activities,
              createThreadActivity({
                id: "activity-runtime-configured-codex",
                createdAt: isoAt(24),
                kind: "runtime.configured",
                summary: "Codex runtime configured",
                payload: {
                  model: "gpt-5.4",
                  slashCommands: [
                    {
                      name: "review",
                      description: "Review the current diff",
                    },
                  ],
                },
              }),
            ],
          })
        : thread,
    ),
  };
}

function createSnapshotWithRichAssistantTarget(): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-assistant-context" as MessageId,
    targetText: "rich assistant context",
  });
  const targetAssistantMessageId = "msg-assistant-rich-target" as MessageId;
  const targetTurnId =
    "turn-rich-assistant-target" as OrchestrationReadModel["threads"][number]["checkpoints"][number]["turnId"];
  const assistantMarkdown = [
    "## 9. UX Patterns Worth Porting (MEDIUM VALUE)",
    "",
    "### 9.1 Plan Mode",
    "",
    "A dedicated mode where the agent only reads and plans but does not make changes.",
    "",
    "- `EnterPlanModeTool` and `ExitPlanModeTool` drive the mode change",
    "- The mode should prevent writes while still allowing inspection",
    "- The user should be able to review the plan before execution",
    "",
    "---",
    "",
    "### 9.2 Brief Mode",
    "",
    "Controls output verbosity:",
    "",
    "- Brief mode keeps explanations minimal",
    "- Proactive mode allows autonomous follow-up work",
  ].join("\n");
  const reasoningMarkdown = [
    "The user wants a merged implementation plan.",
    "",
    "## Plan synthesis",
    "",
    "- Read each candidate plan",
    "- Identify overlaps",
    "- Keep only the highest-value parts",
  ].join("\n");

  // Keep both measured rows in the initial rendered window, as the nested
  // work-group fixture does. Scrolling to the top virtualizes the next row out.
  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            messages: thread.messages.map((message) =>
              message.id === ("msg-assistant-20" as MessageId)
                ? createAssistantMessage({
                    id: targetAssistantMessageId,
                    text: assistantMarkdown,
                    reasoningText: reasoningMarkdown,
                    offsetSeconds: 123,
                  })
                : message,
            ),
            checkpoints: [
              {
                turnId: targetTurnId,
                checkpointTurnCount: 1,
                checkpointRef:
                  "checkpoint-rich-assistant-target" as OrchestrationReadModel["threads"][number]["checkpoints"][number]["checkpointRef"],
                status: "ready",
                files: [
                  {
                    path: "apps/web/src/components/chat/MessagesTimeline.tsx",
                    kind: "modified",
                    additions: 18,
                    deletions: 6,
                  },
                  {
                    path: "apps/web/src/components/timelineHeight.ts",
                    kind: "modified",
                    additions: 42,
                    deletions: 8,
                  },
                  {
                    path: "apps/web/src/index.css",
                    kind: "modified",
                    additions: 14,
                    deletions: 0,
                  },
                ],
                assistantMessageId: targetAssistantMessageId,
                completedAt: isoAt(124),
              },
            ],
          })
        : thread,
    ),
  };
}

function createSnapshotWithNestedWorkGroupTarget(): OrchestrationReadModel {
  const snapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-work-context" as MessageId,
    targetText: "work group context",
  });

  // Place the work-group activities near the END of the timeline so
  // LegendList's `initialScrollAtEnd` renders them in the first paint. The
  // alternative (placing them at index ~7 and scrolling up) was flaky across
  // test runs because LegendList sometimes ignores direct `scrollTop` writes
  // after a previous instance was unmounted in the same session.
  // Timeline entries after this override, in order:
  //   …fillers…, asst-20 (isoAt 123), activity-subagent-target (isoAt 124),
  //   activity-file-change-support (isoAt 125), user-21 (isoAt 126),
  //   asst-21 (isoAt 129).
  // The test asserts that the (rich) activity-subagent-target row sits fully
  // above msg-user-21, which is the "next row" after skipping the sibling
  // activity rendered inside the same nested work-group.
  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            activities: [
              createThreadActivity({
                id: "activity-subagent-target",
                createdAt: isoAt(124),
                kind: "tool.completed",
                summary: "Subagent task",
                payload: {
                  itemType: "collab_agent_tool_call",
                  subagentType: "Explore",
                  subagentModel: "gpt-5-mini",
                  subagentPrompt: [
                    "## Explore the renderer",
                    "",
                    "- Inspect the assistant message row",
                    "- Confirm how virtualization reserves height",
                  ].join("\n"),
                  subagentResult: [
                    "### Findings",
                    "",
                    "- Rich markdown is taller than the estimate",
                    "- The next row can overlap before remeasurement",
                  ].join("\n"),
                },
                sequence: 1,
              }),
              createThreadActivity({
                id: "activity-file-change-support",
                createdAt: isoAt(125),
                kind: "tool.completed",
                summary: "File change",
                payload: {
                  itemType: "file_change",
                  changedFiles: [
                    "apps/web/src/components/chat/MessagesTimeline.tsx",
                    "apps/web/src/components/ChatView.browser.tsx",
                  ],
                  detail: "Updated virtualization regression coverage",
                },
                sequence: 2,
              }),
            ],
          })
        : thread,
    ),
  };
}

function createSnapshotWithHistoricalFileChange(options?: {
  includeLaterUserMessage?: boolean;
  activityChangedFiles?: readonly string[];
}): OrchestrationReadModel {
  const base = createSnapshotForTargetUser({
    targetMessageId: "msg-user-historical-file-change" as MessageId,
    targetText: "historical file change target",
    fillerPairCount: 22,
    targetPairIndex: 19,
  });
  const historicalTurnId = TurnId.makeUnsafe("turn-historical-file-change");
  const nextTurnId = TurnId.makeUnsafe("turn-after-historical-file-change");
  const includeLaterUserMessage = options?.includeLaterUserMessage ?? false;
  const activityChangedFiles = options?.activityChangedFiles ?? ["/repo/project/REMOTE.md"];
  const updatedAt = includeLaterUserMessage ? isoAt(139) : isoAt(121);

  return {
    ...base,
    snapshotSequence: includeLaterUserMessage ? 2 : 1,
    updatedAt,
    threads: base.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            messages: [
              ...thread.messages,
              {
                ...createUserMessage({
                  id: "msg-user-edit-file" as MessageId,
                  text: "no, let me show you. edit a file",
                  offsetSeconds: 90,
                }),
                turnId: historicalTurnId,
              },
              {
                ...createAssistantMessage({
                  id: "msg-assistant-switch-file" as MessageId,
                  text: "I’m switching back to a simple sample file change.",
                  offsetSeconds: 97,
                }),
                turnId: historicalTurnId,
              },
              {
                ...createAssistantMessage({
                  id: "msg-assistant-remote-file" as MessageId,
                  text: "`REMOTE.md` is clean. I’m adding a single obvious test-only line near the top.",
                  offsetSeconds: 104,
                }),
                turnId: historicalTurnId,
              },
              {
                ...createAssistantMessage({
                  id: "msg-assistant-check-file" as MessageId,
                  text: "The edit is in place. I’m checking the diff to confirm it’s only that one-line addition.",
                  offsetSeconds: 112,
                }),
                turnId: historicalTurnId,
              },
              {
                ...createAssistantMessage({
                  id: "msg-assistant-file-summary" as MessageId,
                  text: "Added a minimal sample file change in REMOTE.md by inserting Sample inline diff change.",
                  offsetSeconds: 121,
                }),
                turnId: historicalTurnId,
              },
              ...(includeLaterUserMessage
                ? ([
                    {
                      ...createUserMessage({
                        id: "msg-user-after-file-change" as MessageId,
                        text: "ok, another one now",
                        offsetSeconds: 139,
                      }),
                      turnId: nextTurnId,
                    },
                  ] satisfies OrchestrationReadModel["threads"][number]["messages"])
                : []),
            ],
            activities: [
              createThreadActivity({
                id: "activity-remote-file-change",
                createdAt: isoAt(108),
                turnId: historicalTurnId,
                kind: "tool.completed",
                summary: "File change",
                payload: {
                  itemType: "file_change",
                  status: "completed",
                  changedFiles: [...activityChangedFiles],
                },
              }),
            ],
            checkpoints: [
              ...thread.checkpoints,
              {
                turnId: historicalTurnId,
                checkpointTurnCount: 2,
                checkpointRef:
                  "checkpoint-historical-file-change" as OrchestrationReadModel["threads"][number]["checkpoints"][number]["checkpointRef"],
                status: "ready",
                files: [
                  {
                    path: "REMOTE.md",
                    kind: "modified",
                    additions: 2,
                    deletions: 0,
                  },
                ],
                assistantMessageId: "msg-assistant-file-summary" as MessageId,
                completedAt: isoAt(121),
              },
            ],
            latestTurn: includeLaterUserMessage
              ? {
                  turnId: nextTurnId,
                  state: "running" as const,
                  requestedAt: isoAt(139),
                  startedAt: isoAt(139),
                  completedAt: null,
                  assistantMessageId: null,
                }
              : {
                  turnId: historicalTurnId,
                  state: "completed" as const,
                  requestedAt: isoAt(90),
                  startedAt: isoAt(97),
                  completedAt: isoAt(121),
                  assistantMessageId: "msg-assistant-file-summary" as MessageId,
                },
            session: thread.session
              ? Object.assign({}, thread.session, {
                  status: includeLaterUserMessage ? ("running" as const) : ("ready" as const),
                  activeTurnId: includeLaterUserMessage ? nextTurnId : null,
                  updatedAt,
                })
              : null,
            lastInteractionAt: updatedAt,
            updatedAt,
          })
        : thread,
    ),
  };
}

function createSnapshotWithSettlingInlineFileChange(options?: {
  settled?: boolean;
}): OrchestrationReadModel {
  const base = createSnapshotForTargetUser({
    targetMessageId: "msg-user-inline-settling-target" as MessageId,
    targetText: "inline settling target",
  });
  const turnId = TurnId.makeUnsafe("turn-inline-settling");
  const settled = options?.settled ?? false;
  // Keep this row near the end of the long browser-test timeline so LegendList
  // renders it before the test explicitly scrolls to it.
  const fileChangeOffsetSeconds = 130;
  const updatedAt = settled ? isoAt(fileChangeOffsetSeconds + 16) : isoAt(fileChangeOffsetSeconds);

  return {
    ...base,
    snapshotSequence: settled ? 2 : 1,
    updatedAt,
    threads: base.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            messages: [
              ...thread.messages,
              {
                ...createAssistantMessage({
                  id: "msg-assistant-inline-settling-start" as MessageId,
                  text: "I’m editing `.docs/ci.md` now with the same minimal one-line addition.",
                  offsetSeconds: 57,
                }),
                turnId,
              },
              ...(settled
                ? ([
                    {
                      ...createAssistantMessage({
                        id: "msg-assistant-inline-settling-check" as MessageId,
                        text: "The sample edit is in place. I’m checking the diff and the line number.",
                        offsetSeconds: 67,
                      }),
                      turnId,
                    },
                    {
                      ...createAssistantMessage({
                        id: "msg-assistant-inline-settling-summary" as MessageId,
                        text: "Added another minimal sample file change in .docs/ci.md by inserting Sample inline diff change.",
                        offsetSeconds: 73,
                      }),
                      turnId,
                    },
                  ] satisfies OrchestrationReadModel["threads"][number]["messages"])
                : []),
            ],
            activities: [
              createThreadActivity({
                id: "activity-inline-settling-file-change",
                createdAt: isoAt(fileChangeOffsetSeconds),
                turnId,
                kind: "tool.completed",
                summary: "File change",
                payload: {
                  itemType: "file_change",
                  status: "completed",
                  changedFiles: ["/repo/project/.docs/ci.md"],
                },
              }),
            ],
            checkpoints: [
              ...thread.checkpoints,
              {
                turnId,
                checkpointTurnCount: 2,
                checkpointRef:
                  "checkpoint-inline-settling" as OrchestrationReadModel["threads"][number]["checkpoints"][number]["checkpointRef"],
                status: "ready",
                files: [
                  {
                    path: ".docs/ci.md",
                    kind: "modified",
                    additions: 2,
                    deletions: 0,
                  },
                ],
                assistantMessageId: "msg-assistant-inline-settling-summary" as MessageId,
                completedAt: isoAt(fileChangeOffsetSeconds),
              },
            ],
            latestTurn: settled
              ? {
                  turnId,
                  state: "completed" as const,
                  requestedAt: isoAt(50),
                  startedAt: isoAt(57),
                  completedAt: isoAt(fileChangeOffsetSeconds),
                  assistantMessageId: "msg-assistant-inline-settling-summary" as MessageId,
                }
              : {
                  turnId,
                  state: "running" as const,
                  requestedAt: isoAt(50),
                  startedAt: isoAt(57),
                  completedAt: null,
                  assistantMessageId: null,
                },
            session: thread.session
              ? Object.assign({}, thread.session, {
                  status: settled ? ("ready" as const) : ("running" as const),
                  activeTurnId: settled ? null : turnId,
                  updatedAt,
                })
              : null,
            lastInteractionAt: updatedAt,
            updatedAt,
          })
        : thread,
    ),
  };
}

function persistAppSettings(value: Record<string, unknown>) {
  localStorage.setItem(
    APP_SETTINGS_STORAGE_KEY,
    JSON.stringify({
      ...parsePersistedAppSettings(null),
      ...value,
    }),
  );
}

function createThreadCommandExecutionsResult(
  threadId: ThreadId,
  executions: ReadonlyArray<OrchestrationCommandExecution>,
): OrchestrationGetThreadCommandExecutionsResult {
  return {
    threadId,
    executions: [...executions],
    latestSequence: executions.reduce(
      (highestSequence, execution) => Math.max(highestSequence, execution.lastUpdatedSequence),
      0,
    ),
    isFullSync: true,
  };
}

function createThreadFileChangesResult(
  threadId: ThreadId,
  fileChanges: ReadonlyArray<OrchestrationGetThreadFileChangesResult["fileChanges"][number]>,
): OrchestrationGetThreadFileChangesResult {
  return {
    threadId,
    fileChanges: [...fileChanges],
    latestSequence: fileChanges.reduce(
      (highestSequence, fileChange) => Math.max(highestSequence, fileChange.lastUpdatedSequence),
      0,
    ),
    isFullSync: true,
  };
}

function createThreadTailDetailsResult(threadId: ThreadId) {
  const thread = fixture.snapshot.threads.find((entry) => entry.id === threadId);
  const commandExecutions = fixture.threadCommandExecutionsByThreadId[threadId]?.executions ?? [];
  return {
    threadId,
    messages: thread?.messages ?? [],
    checkpoints: thread?.checkpoints ?? [],
    activities: thread?.activities ?? [],
    commandExecutions,
    tasks: thread?.tasks ?? [],
    tasksTurnId: thread?.tasksTurnId ?? null,
    tasksUpdatedAt: thread?.tasksUpdatedAt ?? null,
    sessionNotes: null,
    threadReferences: [],
    hasOlderMessages: false,
    hasOlderCheckpoints: false,
    hasOlderCommandExecutions: false,
    oldestLoadedMessageCursor:
      thread?.messages[0] === undefined
        ? null
        : {
            createdAt: thread.messages[0].createdAt,
            messageId: thread.messages[0].id,
          },
    oldestLoadedCheckpointTurnCount: thread?.checkpoints[0]?.checkpointTurnCount ?? null,
    oldestLoadedCommandExecutionCursor:
      commandExecutions[0] === undefined
        ? null
        : {
            startedAt: commandExecutions[0].startedAt,
            startedSequence: commandExecutions[0].startedSequence,
            commandExecutionId: commandExecutions[0].id,
          },
    detailSequence: fixture.snapshot.snapshotSequence,
  };
}

const uploadedFiles = new Map<string, import("@t3tools/contracts").AttachmentUpload>();

function resolveWsRpc(body: WsRequestEnvelope["body"]): unknown {
  const tag = body._tag;
  if (tag === WS_METHODS.worktreesGetTransition) return null;
  if (tag === WS_METHODS.worktreesList) return { projects: [] };
  if (tag === WS_METHODS.attachmentsGetUploads)
    return (body.uploadIds as string[]).map((id) => uploadedFiles.get(id) ?? null);
  if (tag === AGENTS_WS_METHODS.getSnapshot) {
    return { entries: [], generatedAt: NOW_ISO };
  }
  if (tag === NATIVE_OPERATION_WS_METHODS.list) return [];
  // The prompt cache indicator's history: a thread with no recorded turns.
  if (tag === USAGE_WS_METHODS.getThreadTurns) {
    return { turns: [], firstTurnId: null, earlierTurnCount: 0 };
  }
  // `null` means the provider history is complete; `{}` would show the recovery banner.
  if (tag === NATIVE_OPERATION_WS_METHODS.historyRecovery) return null;
  // The chat header lists the conversation's automations from the shared task list.
  if (tag === WS_METHODS.scheduledTasksList) return { tasks: [], revision: 0 };
  if (tag === WS_METHODS.scheduledTasksFindRunForTurn) return { runId: null };
  if (tag === WS_METHODS.nextTurnQueueSummary) {
    return { threads: [] };
  }
  if (tag === ORCHESTRATION_WS_METHODS.getRewindDrafts) {
    return { threadId: typeof body.threadId === "string" ? body.threadId : THREAD_ID, drafts: [] };
  }
  if (tag === WS_METHODS.nextTurnQueueList) {
    const threadId = typeof body.threadId === "string" ? body.threadId : THREAD_ID;
    return {
      threadId,
      items: [],
      revision: 0,
      paused: false,
      holds: [],
      wait: null,
      maxItems: 20,
      quarantinedCount: 0,
    };
  }
  if (tag === WS_METHODS.nextTurnQueueSubmit) {
    return {
      disposition: "started",
      submissionId: body.submissionId,
      sequence: fixture.snapshot.snapshotSequence + 1,
    };
  }
  if (tag === ORCHESTRATION_WS_METHODS.getSnapshot) {
    return fixture.snapshot;
  }
  if (tag === ORCHESTRATION_WS_METHODS.getStartupSnapshot) {
    const detailThreadId =
      typeof body.detailThreadId === "string" ? (body.detailThreadId as ThreadId) : null;
    const threadTailDetails =
      detailThreadId && fixture.snapshot.threads.some((thread) => thread.id === detailThreadId)
        ? createThreadTailDetailsResult(detailThreadId)
        : null;
    return {
      snapshot: fixture.snapshot,
      threadTailDetails,
    };
  }
  if (tag === ORCHESTRATION_WS_METHODS.getThreadTailDetails) {
    const threadId = typeof body.threadId === "string" ? body.threadId : THREAD_ID;
    return createThreadTailDetailsResult(threadId as ThreadId);
  }
  if (tag === ORCHESTRATION_WS_METHODS.getThreadHistoryPage) {
    const threadId = typeof body.threadId === "string" ? body.threadId : THREAD_ID;
    return {
      threadId: threadId as ThreadId,
      messages: [],
      checkpoints: [],
      commandExecutions: [],
      hasOlderMessages: false,
      hasOlderCheckpoints: false,
      hasOlderCommandExecutions: false,
      oldestLoadedMessageCursor: null,
      oldestLoadedCheckpointTurnCount: null,
      oldestLoadedCommandExecutionCursor: null,
      detailSequence: fixture.snapshot.snapshotSequence,
    };
  }
  if (tag === ORCHESTRATION_WS_METHODS.getThreadCommandExecutions) {
    const threadId = typeof body.threadId === "string" ? body.threadId : THREAD_ID;
    return (
      fixture.threadCommandExecutionsByThreadId[threadId] ??
      createThreadCommandExecutionsResult(threadId as ThreadId, [])
    );
  }
  if (tag === ORCHESTRATION_WS_METHODS.getThreadCommandExecution) {
    const threadId = typeof body.threadId === "string" ? body.threadId : THREAD_ID;
    const commandExecutionId =
      typeof body.commandExecutionId === "string" ? body.commandExecutionId : "";
    const executions = fixture.threadCommandExecutionsByThreadId[threadId]?.executions ?? [];
    const commandExecution =
      (executions.find((execution) => execution.id === commandExecutionId) as
        | OrchestrationCommandExecution
        | undefined) ?? null;
    return {
      commandExecution,
    } satisfies OrchestrationGetThreadCommandExecutionResult;
  }
  if (tag === ORCHESTRATION_WS_METHODS.getThreadFileChanges) {
    const threadId = typeof body.threadId === "string" ? body.threadId : THREAD_ID;
    return (
      fixture.threadFileChangesByThreadId[threadId] ??
      createThreadFileChangesResult(threadId as ThreadId, [])
    );
  }
  if (tag === ORCHESTRATION_WS_METHODS.getThreadFileChange) {
    const threadId = typeof body.threadId === "string" ? body.threadId : THREAD_ID;
    const fileChangeId = typeof body.fileChangeId === "string" ? body.fileChangeId : "";
    return {
      fileChange: fixture.threadFileChangeById[threadId]?.[fileChangeId] ?? null,
    } satisfies OrchestrationGetThreadFileChangeResult;
  }
  if (tag === PR_HUB_WS_METHODS.getOverview) {
    return {
      status: "ok",
      viewerLogin: null,
      host: "github.com",
      counts: { needs_you: 0 },
      coverage: [],
      revision: "0",
      lastPolledAt: null,
    };
  }
  if (tag === WS_METHODS.projectsCloneList) return [];
  if (tag === WS_METHODS.serverGetProjectSettings) {
    const project = fixture.snapshot.projects.find((p) => p.id === body.projectId);
    return resolveProjectSettings({
      projectId: body.projectId as ProjectId,
      global: fixture.serverConfig.settings,
      legacyEnvMode: project?.defaultEnvMode ?? null,
    });
  }
  if (tag === WS_METHODS.serverMigrateClientSetting)
    return { applied: true, currentValue: body.value };
  if (tag === WS_METHODS.serverGetConfig) {
    return fixture.serverConfig;
  }
  if (tag === WS_METHODS.gitListBranches) {
    return {
      isRepo: true,
      hasOriginRemote: true,
      branches: [
        {
          name: "main",
          current: true,
          isDefault: true,
          worktreePath: null,
        },
      ],
    };
  }
  if (tag === WS_METHODS.gitStatus) {
    return {
      branch: "main",
      hasWorkingTreeChanges: false,
      workingTree: {
        files: [],
        insertions: 0,
        deletions: 0,
      },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    };
  }
  if (tag === WS_METHODS.projectsListEntries || tag === WS_METHODS.projectsListDirectory) {
    const entries = [
      { path: "src", kind: "directory" },
      { path: "src/index.ts", kind: "file", parentPath: "src" },
      { path: "README.md", kind: "file" },
    ].filter(
      (entry) =>
        tag === WS_METHODS.projectsListEntries || (entry.parentPath ?? "") === body.relativePath,
    );
    return { entries, truncated: false, totalEntries: entries.length };
  }
  if (tag === WS_METHODS.projectsSearchEntries) {
    return {
      entries: [],
      truncated: false,
    };
  }
  if (tag === WS_METHODS.projectsAuthorizeEntry) {
    return {
      relativePath: typeof body.relativePath === "string" ? body.relativePath : "",
      kind: body.kind === "directory" ? "directory" : "file",
    };
  }
  if (tag === WS_METHODS.terminalOpen) {
    return {
      threadId: typeof body.threadId === "string" ? body.threadId : THREAD_ID,
      terminalId: typeof body.terminalId === "string" ? body.terminalId : "default",
      cwd: typeof body.cwd === "string" ? body.cwd : "/repo/project",
      status: "running",
      pid: 123,
      history: "",
      exitCode: null,
      exitSignal: null,
      updatedAt: NOW_ISO,
    };
  }
  if (tag === WS_METHODS.storageGetDiskSpace) {
    return {
      level: "ok",
      checkedAt: NOW_ISO,
      lowThresholdBytes: 0,
      criticalThresholdBytes: 0,
      volumes: [],
      reclaimable: [],
    };
  }
  return {};
}

const worker = setupWorker(
  noAuthStatusHandler,
  wsLink.addEventListener("connection", ({ client }) => {
    client.send(
      JSON.stringify({
        type: "push",
        sequence: 1,
        channel: WS_CHANNELS.serverWelcome,
        data: { ...fixture.welcome, bootstrap: serverBootstrapFixture },
      }),
    );
    client.addEventListener("message", (event) => {
      const rawData = event.data;
      if (typeof rawData !== "string") return;
      let request: WsRequestEnvelope;
      try {
        request = JSON.parse(rawData) as WsRequestEnvelope;
      } catch {
        return;
      }
      const method = request.body?._tag;
      if (typeof method !== "string") return;
      wsRequests.push(request.body);

      const sendError = (error: unknown) => {
        client.send(
          JSON.stringify({
            id: request.id,
            error: {
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      };

      const sendResolution = (resolution: WsRequestResolution | null | undefined) => {
        if (resolution?.type === "close") {
          client.close();
          return;
        }
        if (resolution?.type === "error") {
          client.send(
            JSON.stringify({
              id: request.id,
              error: {
                message: resolution.message,
                ...(resolution.code ? { code: resolution.code } : {}),
              },
            }),
          );
          return;
        }
        client.send(
          JSON.stringify({
            id: request.id,
            result: resolution?.type === "result" ? resolution.result : resolveWsRpc(request.body),
          }),
        );
      };

      let resolution: MaybePromise<WsRequestResolution | null | undefined>;
      try {
        resolution = fixture.resolveWsRequest?.(request.body, client);
      } catch (error) {
        sendError(error);
        return;
      }

      if (isPromiseLike(resolution)) {
        void resolution.then(sendResolution).catch(sendError);
        return;
      }

      sendResolution(resolution);
    });
  }),
  http.post("*/api/attachments/uploads", async ({ request }) => {
    const bytes = await request.arrayBuffer();
    const upload = {
      uploadId: crypto.randomUUID(),
      draftThreadId: ThreadId.makeUnsafe(new URL(request.url).searchParams.get("threadId")!),
      kind: "file" as const,
      name: decodeURIComponent(request.headers.get("X-F5-File-Name")!),
      mimeType: request.headers.get("Content-Type") || "application/octet-stream",
      sizeBytes: bytes.byteLength,
      contentHash: "fixture-sha256",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    uploadedFiles.set(upload.uploadId, upload);
    return HttpResponse.json(upload, { status: 201 });
  }),
  http.get("*/attachments/:attachmentId", () =>
    HttpResponse.text(ATTACHMENT_SVG, {
      headers: {
        "Content-Type": "image/svg+xml",
      },
    }),
  ),
  http.get("*/api/project-favicon", () => new HttpResponse(null, { status: 204 })),
);

async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

async function waitForLayout(): Promise<void> {
  await nextFrame();
  await nextFrame();
  await nextFrame();
}

function composerTransitions(form: HTMLElement): CSSTransition[] {
  return form
    .getAnimations({ subtree: true })
    .filter((animation): animation is CSSTransition => animation instanceof CSSTransition);
}

/** Waits until the composer's transitions have settled. */
async function waitForComposerTransitions(form: HTMLElement): Promise<void> {
  await nextFrame();
  await Promise.all(
    composerTransitions(form).map((transition) => {
      transition.play();
      return transition.finished.catch(() => undefined);
    }),
  );
  await nextFrame();
}

/**
 * Seeks the composer's transitions while CDP holds the animation clock, then waits
 * until that frame's observers (the dock's end pin) have run.
 * The transition must still exist: callers inspecting an early frame should
 * hold the animation clock before triggering a change on a slow runner.
 */
async function seekComposerTransitions(form: HTMLElement, fraction: number): Promise<void> {
  for (const transition of composerTransitions(form)) {
    // Keep playState running: production uses it to clip the resizing editor,
    // and a queued transitionrun must not observe an artificially paused state.
    transition.currentTime = Number(transition.effect!.getComputedTiming().duration) * fraction;
  }
  await nextFrame();
  await nextFrame();
}

async function setReducedMotion(value: "reduce" | "no-preference"): Promise<void> {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value }],
  });
}

async function setViewport(viewport: ViewportSpec): Promise<void> {
  await page.viewport(viewport.width, viewport.height);
  await waitForLayout();
}

async function waitForProductionStyles(): Promise<void> {
  await vi.waitFor(
    () => {
      expect(
        getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
      ).not.toBe("");
      expect(getComputedStyle(document.body).marginTop).toBe("0px");
    },
    {
      timeout: 4_000,
      interval: 16,
    },
  );
}

async function waitForElement<T extends Element>(
  query: () => T | null,
  errorMessage: string,
  timeout = 8_000,
): Promise<T> {
  let element: T | null = null;
  await vi.waitFor(
    () => {
      element = query();
      expect(element, errorMessage).toBeTruthy();
    },
    {
      timeout,
      interval: 16,
    },
  );
  if (!element) {
    throw new Error(errorMessage);
  }
  return element;
}

async function waitForURL(
  router: ReturnType<typeof getRouter>,
  predicate: (pathname: string) => boolean,
  errorMessage: string,
): Promise<string> {
  let pathname = "";
  await vi.waitFor(
    () => {
      pathname = router.state.location.pathname;
      expect(predicate(pathname), errorMessage).toBe(true);
    },
    { timeout: 8_000, interval: 16 },
  );
  return pathname;
}

async function waitForComposerEditor(timeout?: number): Promise<HTMLElement> {
  return waitForElement(
    () => document.querySelector<HTMLElement>('[contenteditable="true"]'),
    "Unable to find composer editor.",
    timeout,
  );
}

async function waitForComposerShell(): Promise<HTMLElement> {
  return waitForElement(
    () => document.querySelector<HTMLElement>('[data-chat-composer-shell="true"]'),
    "Unable to find composer shell.",
  );
}

async function waitForSendButton(timeout?: number): Promise<HTMLButtonElement> {
  return waitForElement(
    () => document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]'),
    "Unable to find send button.",
    timeout,
  );
}

function getDispatchCommandRequests(
  type?: string,
): Array<WsRequestEnvelope["body"] & { command?: unknown }> {
  return wsRequests.filter((request) => {
    if (
      request._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand &&
      request._tag !== WS_METHODS.nextTurnQueueSubmit
    ) {
      return false;
    }
    if (!type) {
      return true;
    }
    return (request.command as { type?: unknown } | undefined)?.type === type;
  }) as Array<WsRequestEnvelope["body"] & { command?: unknown }>;
}

function getSubmittedTurnCommand(body: WsRequestEnvelope["body"]):
  | {
      type?: unknown;
      commandId?: string;
      message?: { messageId?: MessageId; text?: string };
    }
  | undefined {
  if (
    body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand &&
    body._tag !== WS_METHODS.nextTurnQueueSubmit
  ) {
    return undefined;
  }
  const command = body.command as
    | {
        type?: unknown;
        commandId?: string;
        message?: { messageId?: MessageId; text?: string };
      }
    | undefined;
  return command?.type === "thread.turn.start" ? command : undefined;
}

function getStartImplementationRequests(): WsRequestEnvelope["body"][] {
  return wsRequests.filter(
    (request) => request._tag === ORCHESTRATION_WS_METHODS.startImplementation,
  );
}

async function waitForButtonByText(text: string, timeout?: number): Promise<HTMLButtonElement> {
  return waitForElement(
    () =>
      Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === text,
      ) as HTMLButtonElement | null,
    `Unable to find ${text} button.`,
    timeout,
  );
}

async function waitForButtonContainingText(text: string): Promise<HTMLButtonElement> {
  return waitForElement(
    () =>
      Array.from(document.querySelectorAll("button")).find((button) =>
        button.textContent?.includes(text),
      ) as HTMLButtonElement | null,
    `Unable to find button containing ${text}.`,
  );
}

/** Resolves once the Agent/Plan toggle group shows `expectedLabel` as the pressed mode. */
async function waitForPressedInteractionMode(
  expectedLabel: "Agent" | "Plan",
): Promise<HTMLButtonElement> {
  return waitForElement(() => {
    const group = document.querySelector('[data-composer-control="interactionMode"]');
    const pressed = Array.from(group?.querySelectorAll("button") ?? []).filter(
      (button) => button.getAttribute("aria-pressed") === "true",
    );
    // The group must never be empty or hold two modes at once.
    if (pressed.length !== 1) return null;
    return pressed[0]?.textContent?.trim() === expectedLabel
      ? (pressed[0] as HTMLButtonElement)
      : null;
  }, `Expected ${expectedLabel} to be the only pressed interaction mode.`);
}

async function waitForImagesToLoad(scope: ParentNode): Promise<void> {
  const images = Array.from(scope.querySelectorAll("img"));
  if (images.length === 0) {
    return;
  }
  await Promise.all(
    images.map(
      (image) =>
        new Promise<void>((resolve) => {
          if (image.complete) {
            resolve();
            return;
          }
          image.addEventListener("load", () => resolve(), { once: true });
          image.addEventListener("error", () => resolve(), { once: true });
        }),
    ),
  );
  await waitForLayout();
}

async function measureTimelineRow(options: {
  host: HTMLElement;
  rowSelector: string;
  nextRowSelector?: string;
  scrollToTop?: boolean;
}): Promise<TimelineRowMeasurement> {
  const { host, nextRowSelector, rowSelector, scrollToTop = true } = options;

  // LegendList renders the scroll container inline with overflow:auto. Find
  // the nearest scrollable ancestor of any timeline-root element. We
  // intentionally require `[data-timeline-root]` to be present: the thread
  // route briefly renders a loading skeleton while `getThreadTailDetails` resolves,
  // and that skeleton uses an `overscroll-y-contain` container too. Matching it
  // before the timeline mounts would race the skeleton-to-timeline swap and
  // make us search for message rows in an empty container until the timeout.
  const scrollContainer = await waitForElement(() => {
    const anyTimelineRoot = host.querySelector<HTMLElement>('[data-timeline-root="true"]');
    if (!anyTimelineRoot) {
      return null;
    }
    let node: HTMLElement | null = anyTimelineRoot.parentElement;
    while (node) {
      const { overflowY, overflow } = window.getComputedStyle(node);
      if (overflowY === "auto" || overflowY === "scroll" || overflow === "auto") {
        return node;
      }
      node = node.parentElement;
    }
    return anyTimelineRoot.closest<HTMLElement>("div.overscroll-y-contain");
  }, "Unable to find ChatView message scroll container.");

  let row: HTMLElement | null = null;
  await vi.waitFor(
    async () => {
      if (scrollToTop) {
        // LegendList mounts with `initialScrollAtEnd`, which can ignore direct
        // scrollTop writes until it sees the element stretch past the viewport.
        // Using scrollTo with an animated behavior ensures the scroll is driven
        // through the browser's scroll mechanism so the list re-virtualizes.
        scrollContainer.scrollTo({ top: 0, behavior: "auto" });
        scrollContainer.scrollTop = 0;
        scrollContainer.dispatchEvent(new Event("scroll"));
      }
      await waitForLayout();
      row = host.querySelector<HTMLElement>(rowSelector);
      expect(row, "Unable to locate targeted user message row.").toBeTruthy();
    },
    {
      timeout: 8_000,
      interval: 16,
    },
  );

  await waitForImagesToLoad(row!);
  if (scrollToTop) {
    scrollContainer.scrollTop = 0;
    scrollContainer.dispatchEvent(new Event("scroll"));
  }
  await nextFrame();

  const timelineRoot =
    row!.closest<HTMLElement>('[data-timeline-root="true"]') ??
    host.querySelector<HTMLElement>('[data-timeline-root="true"]');
  if (!(timelineRoot instanceof HTMLElement)) {
    throw new Error("Unable to locate timeline root container.");
  }

  let timelineWidthMeasuredPx = 0;
  let measuredRowHeightPx = 0;
  let rowBottomPx = 0;
  let rowTopPx = 0;
  let nextRowTopPx: number | null = null;
  await vi.waitFor(
    async () => {
      if (scrollToTop) {
        scrollContainer.scrollTop = 0;
        scrollContainer.dispatchEvent(new Event("scroll"));
      }
      await nextFrame();
      const measuredRow = host.querySelector<HTMLElement>(rowSelector);
      expect(measuredRow, "Unable to measure targeted user row height.").toBeTruthy();
      timelineWidthMeasuredPx = timelineRoot.getBoundingClientRect().width;
      measuredRowHeightPx = measuredRow!.getBoundingClientRect().height;
      rowTopPx = measuredRow!.getBoundingClientRect().top;
      rowBottomPx = measuredRow!.getBoundingClientRect().bottom;
      if (nextRowSelector) {
        const nextRow = host.querySelector<HTMLElement>(nextRowSelector);
        expect(nextRow, "Unable to measure the row following the target row.").toBeTruthy();
        nextRowTopPx = nextRow!.getBoundingClientRect().top;
      }
      expect(timelineWidthMeasuredPx, "Unable to measure timeline width.").toBeGreaterThan(0);
      expect(measuredRowHeightPx, "Unable to measure targeted user row height.").toBeGreaterThan(0);
    },
    {
      timeout: 4_000,
      interval: 16,
    },
  );

  return {
    measuredRowHeightPx,
    timelineWidthMeasuredPx,
    rowBottomPx,
    rowTopPx,
    nextRowTopPx,
  };
}

async function measureUserRow(options: {
  host: HTMLElement;
  targetMessageId: MessageId;
}): Promise<UserRowMeasurement> {
  const measurement = await measureTimelineRow({
    host: options.host,
    rowSelector: `[data-message-id="${options.targetMessageId}"][data-message-role="user"]`,
  });
  return {
    measuredRowHeightPx: measurement.measuredRowHeightPx,
    timelineWidthMeasuredPx: measurement.timelineWidthMeasuredPx,
  };
}

function isElementVisibleWithinContainer(element: HTMLElement, container: HTMLElement): boolean {
  const elementRect = element.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  return elementRect.bottom > containerRect.top && elementRect.top < containerRect.bottom;
}

async function waitForTimelineRowVisible(rowSelector: string, message: string): Promise<void> {
  await vi.waitFor(
    () => {
      const scrollContainer = document.querySelector<HTMLElement>(
        '[data-slot="messages-scroll-container"]',
      );
      const row = document.querySelector<HTMLElement>(rowSelector);
      expect(scrollContainer, "Messages scroll container must be present.").toBeTruthy();
      expect(row, "Target timeline row must be rendered.").toBeTruthy();
      expect(isElementVisibleWithinContainer(row!, scrollContainer!), message).toBe(true);
    },
    { timeout: 8_000, interval: 16 },
  );
}

/**
 * LegendList finishes its initial scroll to the end asynchronously, over a
 * few frames after mount. A test that scrolls before then races that scroll,
 * which a user never does, so wait until the scroll position and content
 * height hold still.
 */
async function waitForTimelineScrollToSettle(): Promise<void> {
  await waitForElement(
    () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
    "Messages scroll container must mount before settling.",
  );
  await waitForTimelineLayout(() =>
    document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
  );
}

async function scrollTimelineRowIntoView(rowSelector: string): Promise<void> {
  await waitForTimelineScrollToSettle();
  await vi.waitFor(
    async () => {
      const scrollContainer = document.querySelector<HTMLElement>(
        '[data-slot="messages-scroll-container"]',
      );
      const row = document.querySelector<HTMLElement>(rowSelector);
      expect(scrollContainer, "Messages scroll container must be present.").toBeTruthy();
      expect(row, "Target timeline row must be rendered.").toBeTruthy();
      row!.scrollIntoView({ block: "center" });
      scrollContainer!.dispatchEvent(new Event("scroll"));
      await waitForLayout();
      expect(isElementVisibleWithinContainer(row!, scrollContainer!)).toBe(true);
    },
    { timeout: 8_000, interval: 16 },
  );
}

async function mountChatView(options: {
  viewport: ViewportSpec;
  snapshot: OrchestrationReadModel;
  configureFixture?: (fixture: TestFixture) => void;
  /** Starts on the thread with this query string, e.g. `?diff=1`. */
  initialSearch?: string;
}): Promise<MountedChatView> {
  fixture = buildFixture(options.snapshot);
  options.configureFixture?.(fixture);
  await setViewport(options.viewport);
  await waitForProductionStyles();

  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.inset = "0";
  host.style.width = "100vw";
  host.style.height = "100vh";
  host.style.display = "grid";
  host.style.overflow = "hidden";
  document.body.append(host);

  const router = getRouter(
    createMemoryHistory({
      initialEntries: [`/${THREAD_ID}${options.initialSearch ?? ""}`],
    }),
  );

  // Load the lazy route before starting the first composer assertion's timeout.
  await router.load();
  const screen = await render(<RouterProvider router={router} />, {
    container: host,
  });

  await waitForLayout();

  return {
    cleanup: async () => {
      await screen.unmount();
      host.remove();
    },
    measureTimelineRow: async (options: {
      rowSelector: string;
      nextRowSelector?: string;
      scrollToTop?: boolean;
    }) => measureTimelineRow({ host, ...options }),
    measureUserRow: async (targetMessageId: MessageId) => measureUserRow({ host, targetMessageId }),
    setViewport: async (viewport: ViewportSpec) => {
      await setViewport(viewport);
      await waitForProductionStyles();
    },
    router,
  };
}

describe("ChatView timeline (full app)", () => {
  it.each([false, true])(
    "answers timeline approvals while blocking turn sends (arrives during typing: %s)",
    async (duringTyping) => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: MessageId.makeUnsafe("approval-user"),
        targetText: "Start work",
        fillerPairCount: 1,
      });
      const approval = createThreadActivity({
        id: "approval-row",
        createdAt: isoAt(201),
        kind: "approval.requested",
        summary: "Permission requested",
        tone: "approval",
        payload: {
          requestId: "timeline-request",
          requestKind: "command",
          detail: "cat /private/data",
          presentation: { decisionReason: "Outside workspace", blockedPath: "/private/data" },
        },
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: duringTyping
          ? snapshot
          : {
              ...snapshot,
              threads: snapshot.threads.map((thread) => ({
                ...thread,
                messages: [],
                activities: [approval],
              })),
            },
      });
      try {
        if (duringTyping) {
          const editor = await waitForComposerEditor();
          await page.elementLocator(editor).fill("Keep this draft");
          useStore.setState((state) => ({
            threads: state.threads.map((thread) =>
              thread.id === THREAD_ID ? { ...thread, activities: [approval] } : thread,
            ),
          }));
          await waitForLayout();
          expect(
            page.getByRole("button", { name: "Approve once", exact: true }).all(),
          ).toHaveLength(0);
        }
        await expect
          .element(page.getByRole("button", { name: "Approval pending · Jump to request" }))
          .toBeVisible();
        await page.getByRole("button", { name: "Approval pending · Jump to request" }).click();
        await expect.element(page.getByText("Reason: Outside workspace")).toBeVisible();
        expect(document.querySelector('[contenteditable="true"]')).toBeNull();
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
        await page.getByRole("button", { name: "Approve once", exact: true }).click();
        await vi.waitFor(() =>
          expect(getDispatchCommandRequests("thread.approval.respond")).toContainEqual(
            expect.objectContaining({
              command: expect.objectContaining({
                requestId: "timeline-request",
                decision: "accept",
              }),
            }),
          ),
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("opens a side chat beside the main thread with an independent composer", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: MessageId.makeUnsafe("side-main-message"),
      targetText: "Main conversation",
    });
    const childId = ThreadId.makeUnsafe("fork-side-chat-browser");
    const source = snapshot.threads[0]!;
    const child = {
      ...source,
      id: childId,
      title: "Hidden side conversation",
      sideChatOf: THREAD_ID,
      messages: [],
      activities: [],
      session: null,
      latestTurn: null,
    };
    const mounted = await mountChatView({
      viewport: { name: "side-chat", width: 1440, height: 1000 },
      snapshot: { ...snapshot, threads: [...snapshot.threads, child] },
    });
    try {
      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Main draft");
      useComposerDraftStore.getState().setPrompt(childId, "Child draft");
      useRightPanelStore.getState().openSideChat(THREAD_ID, childId, "Side chat");
      const editorOf = (id: ThreadId) =>
        document.querySelector<HTMLElement>(
          '[data-chat-thread="' + id + '"] [data-testid="composer-editor"]',
        );
      await vi.waitFor(() => {
        expect(editorOf(THREAD_ID)?.textContent).toBe("Main draft");
        expect(editorOf(childId)?.textContent).toBe("Child draft");
      });
      await page.elementLocator(editorOf(childId)!).fill("Changed child draft");
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[childId]?.prompt).toBe(
          "Changed child draft",
        ),
      );
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
        "Main draft",
      );
      expect(document.querySelector('a[href="/' + childId + '"]')).toBeNull();
      useRightPanelStore.getState().closeSurface(THREAD_ID, "side:" + childId);
      await vi.waitFor(() => expect(editorOf(childId)).toBeNull());
      expect(editorOf(THREAD_ID)?.textContent).toBe("Main draft");
    } finally {
      useRightPanelStore.setState({ byThreadId: {} });
      await mounted.cleanup();
    }
  });

  it.each([
    { refused: false, pending: false },
    { refused: true, pending: false },
    { refused: false, pending: true },
  ])(
    "sends /btw to the child (refused=$refused, pending answer=$pending)",
    async ({ refused, pending }) => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: MessageId.makeUnsafe("side-chat-context"),
        targetText: "Main conversation",
      });
      const parent = snapshot.threads[0]!;
      const prompt = "/btw Review this file";
      const filePath = "/repo/project/src/example.ts";
      const image = createComposerImageAttachment({ id: "side-chat-image", name: "example.svg" });
      const original = pending ? "Main draft before the question" : prompt;
      useComposerDraftStore.getState().setPrompt(THREAD_ID, original);
      useComposerDraftStore.getState().addFilePaths(THREAD_ID, [filePath]);
      useComposerDraftStore.getState().addImage(THREAD_ID, image);
      let childId: ThreadId | undefined;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: [
            {
              ...parent,
              ...(pending
                ? {
                    activities: [
                      createThreadActivity({
                        id: "side-pending-question",
                        createdAt: isoAt(201),
                        kind: "user-input.requested",
                        summary: "Answer",
                        payload: {
                          requestId: "side-pending-request",
                          questions: [
                            {
                              id: "answer",
                              header: "Answer",
                              question: "Respond",
                              options: [],
                              initialAnswer: prompt,
                              optional: true,
                            },
                          ],
                        },
                      }),
                    ],
                  }
                : {}),
              session: {
                ...parent.session!,
                capabilities: {
                  generation: 1,
                  discovery: "discovered",
                  checkedAt: NOW_ISO,
                  actions: [],
                },
              },
            },
          ],
        },
        configureFixture: (next) => {
          next.resolveWsRequest = (body) => {
            if (body._tag === NATIVE_OPERATION_WS_METHODS.fork) {
              const operationId = String(body.operationId);
              const target = ThreadId.makeUnsafe("fork-" + operationId);
              childId = target;
              useStore.setState((state) => {
                const main = state.threads.find((thread) => thread.id === THREAD_ID)!;
                return {
                  threads: [
                    ...state.threads,
                    {
                      ...main,
                      id: target,
                      sideChatOf: THREAD_ID,
                      session: null,
                      messages: [],
                      activities: [],
                      latestTurn: null,
                    },
                  ],
                };
              });
              return {
                type: "result",
                result: {
                  threadId: THREAD_ID,
                  operationId,
                  generation: 1,
                  command: { kind: "fork" },
                  state: "completed",
                  createdAt: NOW_ISO,
                  updatedAt: NOW_ISO,
                },
              };
            }
            if (refused && body._tag === WS_METHODS.nextTurnQueueSubmit)
              return { type: "result", result: { disposition: "rejected", detail: "Try again" } };
            return null;
          };
        },
      });
      try {
        if (pending) {
          const editor = await waitForComposerEditor();
          await vi.waitFor(() => expect(editor.textContent).toBe(prompt));
          await page.getByRole("button", { name: "Submit answers", exact: true }).click();
        } else {
          await page.getByRole("button", { name: "Send message", exact: true }).click();
        }
        await vi.waitFor(
          () =>
            expect(getDispatchCommandRequests("thread.turn.start")).toEqual([
              expect.objectContaining({
                command: expect.objectContaining({
                  threadId: childId,
                  message: expect.objectContaining({
                    text: pending
                      ? "Review this file"
                      : appendAttachedFilesToPrompt("Review this file", ["src/example.ts"]),
                    attachments: pending ? [] : [expect.objectContaining({ type: "upload" })],
                  }),
                }),
              }),
            ]),
          { timeout: 8_000, interval: 16 },
        );
        const readDraft = () => useComposerDraftStore.getState().draftsByThreadId[THREAD_ID];
        await vi.waitFor(() => {
          expect(readDraft()?.prompt ?? "").toBe(refused || pending ? original : "");
          expect(readDraft()?.filePaths ?? []).toEqual(refused || pending ? [filePath] : []);
          expect(readDraft()?.images.map(({ id }) => id) ?? []).toEqual(
            refused || pending ? [image.id] : [],
          );
        });
        const submission = getDispatchCommandRequests("thread.turn.start")[0]?.command as {
          message: { attachments: Array<{ uploadId: string }> };
        };
        if (!pending)
          expect(
            uploadedFiles.get(submission.message.attachments[0]!.uploadId)?.draftThreadId,
          ).toBe(childId);
        expect(getDispatchCommandRequests("thread.user-input.respond")).toHaveLength(0);
      } finally {
        useRightPanelStore.setState({ byThreadId: {} });
        await mounted.cleanup();
      }
    },
  );
  it.each(["sidebar row", "New thread", "palette"] as const)(
    "focuses the composer after navigating with $0 and accepts typing",
    async (source) => {
      const destination = ThreadId.makeUnsafe("focus-destination");
      const snapshot = addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.makeUnsafe("focus-navigation"),
          targetText: "Navigation focus",
        }),
        destination,
      );
      const mounted = await mountChatView({
        viewport: { ...DEFAULT_VIEWPORT, width: 1600 },
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) =>
            thread.id === destination
              ? {
                  ...thread,
                  title: "Focus destination",
                  lastInteractionAt: new Date().toISOString(),
                }
              : thread,
          ),
        },
      });
      try {
        await waitForComposerEditor();
        if (source === "sidebar row") {
          await page.getByText("Focus destination", { exact: true }).click();
        } else if (source === "New thread") {
          await page.getByTestId("sidebar-new-thread").click();
        } else {
          useCommandPaletteStore.getState().setOpen(true);
          // Filter first: the list is virtualized, so a thread below the actions may not
          // be rendered until the query narrows it.
          const paletteInput = await vi.waitFor(() => {
            const input = document.querySelector<HTMLInputElement>(
              '[data-testid="command-palette"] input',
            );
            if (!input) throw new Error("Command palette input should render.");
            return input;
          });
          await page.elementLocator(paletteInput).fill("Focus destination");
          await page.getByRole("option", { name: /Focus destination/ }).click();
        }
        await waitForURL(
          mounted.router,
          source === "New thread"
            ? (path) => UUID_ROUTE_RE.test(path)
            : (path) => path === "/focus-destination",
          "Thread navigation should finish.",
        );
        const editor = await waitForComposerEditor();
        await expect.element(page.elementLocator(editor)).toHaveFocus();
        await userEvent.keyboard("Typed after navigation");
        await vi.waitFor(() =>
          expect(
            useComposerDraftStore.getState().draftsByThreadId[
              mounted.router.state.location.pathname.slice(1) as ThreadId
            ]?.prompt,
          ).toBe("Typed after navigation"),
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("focuses search when the add-project intent opens the real palette submenu", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-palette-add-project-focus" as MessageId,
        targetText: "Palette focus regression",
      }),
    });
    try {
      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
      useCommandPaletteStore.getState().openAddProject();
      const back = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-testid="command-palette"] button[aria-label="Back"]',
          ),
        "Add-project submenu should render its Back button.",
      );
      await expect.element(page.elementLocator(back)).toBeVisible();
      const input = await waitForElement(
        () => document.querySelector<HTMLInputElement>('[data-testid="command-palette"] input'),
        "Add-project search should render.",
      );
      await expect.element(page.elementLocator(input)).toHaveFocus();
    } finally {
      useCommandPaletteStore.getState().setOpen(false);
      await mounted.cleanup();
    }
  });
  it.each(["message", "plan"] as const)(
    "finds and reveals an unloaded older %s without changing the draft or sending",
    async (kind) => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "find-current" as MessageId,
        targetText: "Current conversation",
        fillerPairCount: 25,
        targetPairIndex: 24,
      });
      const oldMessage = {
        ...snapshot.threads[0]!.messages[0]!,
        id: "find-unloaded" as MessageId,
        turnId: null,
        text: "Needle in older history",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      };
      const plan = {
        id: "find-unloaded-plan",
        turnId: null,
        planMarkdown:
          "# An older plan\n\n" +
          "Other plan paragraph.\n\n".repeat(40) +
          "Needle near the end of the expanded plan.",
        implementedAt: null,
        implementationThreadId: null,
        createdAt: "2025-02-01T00:00:00.000Z",
        updatedAt: "2025-02-01T00:00:00.000Z",
      };
      const requests: string[] = [];
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Keep this draft");
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (next) => {
          next.serverConfig = {
            ...next.serverConfig,
            keybindings: [createModKeybinding("chat.find", "f")],
          };
          next.resolveWsRequest = (body) => {
            requests.push(body._tag);
            if (body._tag === ORCHESTRATION_WS_METHODS.searchThread)
              return {
                type: "result",
                result: {
                  totalMatches: 1,
                  activeIndex: 0,
                  match: {
                    entryId: kind === "message" ? oldMessage.id : plan.id,
                    kind,
                    occurrence: 0,
                    snippet: "Needle",
                    ...(kind === "plan" ? { plan } : {}),
                  },
                },
              };
            if (body._tag === ORCHESTRATION_WS_METHODS.getThreadHistoryPage)
              return {
                type: "result",
                result: {
                  threadId: THREAD_ID,
                  messages: [oldMessage],
                  checkpoints: [],
                  activities: [],
                  commandExecutions: [],
                  hasOlderMessages: false,
                  hasNewerMessages: true,
                  hasOlderCheckpoints: false,
                  hasOlderActivities: false,
                  hasOlderCommandExecutions: false,
                  oldestLoadedMessageCursor: {
                    createdAt: oldMessage.createdAt,
                    messageId: oldMessage.id,
                  },
                  newestLoadedMessageCursor: {
                    createdAt: oldMessage.createdAt,
                    messageId: oldMessage.id,
                  },
                  oldestLoadedCheckpointTurnCount: null,
                  oldestLoadedActivityCursor: null,
                  oldestLoadedCommandExecutionCursor: null,
                  detailSequence: 1,
                },
              };
            return null;
          };
        },
      });
      try {
        const editor = await waitForComposerEditor();
        for (const scope of ["terminal", "preview"]) {
          const pane = document.createElement("div");
          const input = document.createElement("textarea");
          if (scope === "terminal") input.className = "xterm-helper-textarea";
          else pane.dataset.findScope = "preview";
          pane.append(input);
          document.body.append(pane);
          input.focus();
          const key = new KeyboardEvent("keydown", {
            key: "f",
            metaKey: /Mac/.test(navigator.platform),
            ctrlKey: !/Mac/.test(navigator.platform),
            bubbles: true,
            cancelable: true,
          });
          input.dispatchEvent(key);
          expect(key.defaultPrevented).toBe(false);
          expect(document.querySelector('input[aria-label="Find in thread"]')).toBeNull();
          pane.remove();
        }
        editor.focus();
        editor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "f",
            metaKey: /Mac/.test(navigator.platform),
            ctrlKey: !/Mac/.test(navigator.platform),
            bubbles: true,
            cancelable: true,
          }),
        );
        await page.getByRole("textbox", { name: "Find in thread" }).fill("Needle");
        await expect.element(page.getByRole("status").filter({ hasText: "1 of 1" })).toBeVisible();
        await waitForTimelineRowVisible(
          `[data-timeline-row-id="${kind === "message" ? oldMessage.id : plan.id}"]`,
          "The search result should be visible in the timeline",
        );
        await vi.waitFor(() =>
          expect([...(CSS.highlights.get("f5-thread-find-active") ?? [])][0]?.toString()).toBe(
            "Needle",
          ),
        );
        if (kind === "plan") {
          await expect
            .element(page.getByText("Needle near the end of the expanded plan.", { exact: true }))
            .toBeVisible();
          await expect
            .element(page.getByRole("button", { name: "Expand plan" }))
            .not.toBeInTheDocument();
        }
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          "Keep this draft",
        );
        expect(requests).not.toContain(WS_METHODS.nextTurnQueueSubmit);
        expect(requests).not.toContain(ORCHESTRATION_WS_METHODS.dispatchCommand);
        expect(
          requests.filter((method) => method === ORCHESTRATION_WS_METHODS.getThreadHistoryPage),
        ).toHaveLength(kind === "message" ? 1 : 0);
        await page.getByRole("button", { name: "Close find" }).click();
        await expect
          .element(page.getByRole("textbox", { name: "Find in thread" }))
          .not.toBeInTheDocument();
        await vi.waitFor(() => expect(document.activeElement).toBe(editor));
      } finally {
        await mounted.cleanup();
      }
    },
  );
  it("keeps the full find count while painting only the nearby matches of a long message", async () => {
    const targetMessageId = "find-long-message" as MessageId;
    const nearbyMessageId = "msg-user-2";
    const targetText =
      "alternate " + Array.from({ length: 3_000 }, () => "needle ".repeat(10)).join("\n");
    const snapshot = createSnapshotForTargetUser({ targetMessageId, targetText });
    const thread = snapshot.threads[0]!;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: [
          {
            ...thread,
            messages: thread.messages.map((message) =>
              message.id === nearbyMessageId ? { ...message, text: "A nearby needle" } : message,
            ),
          },
        ],
      },
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          keybindings: [createModKeybinding("chat.find", "f")],
        };
        next.resolveWsRequest = (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.searchThread
            ? {
                type: "result",
                result: {
                  totalMatches: body.query === "needle" ? 30_001 : 1,
                  activeIndex: 0,
                  match: {
                    entryId: targetMessageId,
                    kind: "message",
                    occurrence: 0,
                    snippet: body.query,
                  },
                },
              }
            : null;
      },
    });
    try {
      const editor = await waitForComposerEditor();
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          metaKey: /Mac/.test(navigator.platform),
          ctrlKey: !/Mac/.test(navigator.platform),
          bubbles: true,
          cancelable: true,
        }),
      );
      const search = page.getByRole("textbox", { name: "Find in thread" });
      await search.fill("needle");
      await expect
        .element(page.getByRole("status").filter({ hasText: "1 of 30001" }))
        .toBeVisible();
      const highlights = () => [...(CSS.highlights.get("f5-thread-find") ?? [])] as Range[];
      const active = () => [...(CSS.highlights.get("f5-thread-find-active") ?? [])][0] as Range;
      const rowId = (range: Range) =>
        range.startContainer.parentElement?.closest<HTMLElement>("[data-timeline-row-id]")?.dataset
          .timelineRowId;
      const scroller = document.querySelector<HTMLElement>(
        '[data-slot="messages-scroll-container"]',
      )!;
      await vi.waitFor(
        () => {
          expect(active()?.toString()).toBe("needle");
          const firstRect = active().getBoundingClientRect();
          const viewport = scroller.getBoundingClientRect();
          expect(firstRect.top).toBeGreaterThanOrEqual(viewport.top);
          expect(firstRect.bottom).toBeLessThanOrEqual(viewport.bottom);
          expect(highlights().some((range) => rowId(range) === nearbyMessageId)).toBe(true);
        },
        { timeout: 5_000 },
      );
      const first = active();
      const nearby = highlights().find((range) => rowId(range) === nearbyMessageId)!;
      const initial = highlights().find((range) => rowId(range) === targetMessageId)!;
      const viewport = scroller.getBoundingClientRect();
      expect(highlights().length).toBeLessThan(5_000);

      scroller.scrollTop += viewport.height * 5;
      await vi.waitFor(() => {
        expect(highlights().length).toBeGreaterThan(0);
        expect(highlights()).not.toContain(initial);
        expect(highlights()).not.toContain(nearby);
        expect(initial.getBoundingClientRect().bottom).toBeLessThan(viewport.top - viewport.height);
      });
      expect(highlights().length).toBeLessThan(5_000);
      expect(active()).toBe(first);

      await search.fill("alternate");
      await vi.waitFor(() => {
        expect(active()?.toString()).toBe("alternate");
        expect(highlights()).toHaveLength(0);
      });
      await page.getByRole("button", { name: "Close find" }).click();
      await vi.waitFor(() => {
        expect(CSS.highlights.has("f5-thread-find")).toBe(false);
        expect(CSS.highlights.has("f5-thread-find-active")).toBe(false);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  beforeAll(async () => {
    fixture = buildFixture(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-bootstrap" as MessageId,
        targetText: "bootstrap",
      }),
    );
    await worker.start({
      onUnhandledRequest: "bypass",
      quiet: true,
      serviceWorker: {
        url: "/mockServiceWorker.js",
      },
    });
  });

  afterAll(async () => {
    await worker.stop();
  });

  beforeEach(async () => {
    serverBootstrapFixture = baseServerBootstrapFixture;
    setServerBootstrap(serverBootstrapFixture);
    await setViewport(DEFAULT_VIEWPORT);
    localStorage.clear();
    useLocalDraftErrorStore.getState().reset();
    useComposerMentionHistoryStore.setState({ entries: [] });
    usePendingUserInputDraftStore.setState({
      answersByThreadId: {},
      questionIndexByThreadId: {},
      asyncDraftsByThreadId: {},
    });
    resetThreadModelOptionsSeedsForTests();
    document.body.innerHTML = "";
    wsRequests.length = 0;
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
      promptStashes: [],
    });
    useModelPreferencesStore.setState({
      lastProvider: null,
      lastModelByProvider: {},
      lastModelOptions: null,
      lastWorkflowProviderBySlot: {},
    });
    useRecoveryStateStore.setState({
      recoveryEpoch: 0,
      lastCompletedAt: null,
    });
    usePendingTurnDispatchStore.setState({
      pendingByThreadId: {},
    });
    useCommandPaletteStore.setState({
      open: false,
      openIntent: null,
    });
    // Earlier tests' panel choices on the shared thread ID would otherwise
    // count as the user's and keep wide-window auto-docking off.
    useRightPanelStore.setState({
      byThreadId: {},
      userActionRevisionByThreadId: {},
      autoDockByThreadId: {},
    });
    // Clearing localStorage does not reset the persisted store's in-memory
    // state. A terminal opened by an earlier fixture can otherwise mount and
    // take focus in an unrelated test using the same thread ID.
    useTerminalStateStore.setState({ terminalStateByThreadId: {} });
    useNextTurnQueueStore.setState({ byThreadId: {}, summary: { threads: [] } });
    clearAllPendingTurnDispatchArtifacts();
    useStore.setState({
      projects: [],
      threads: [],
      planningWorkflows: [],
      codeReviewWorkflows: [],
      investigationWorkflows: [],
      threadsHydrated: false,
      // Prevent cross-test leakage: a previous test's snapshot bumps
      // `lastAppliedSequence` and may leave buffered detail events on this
      // shared zustand store singleton, which can make the next test's fresh
      // snapshot look stale (skipping the details sync) and starve the route
      // of the data it needs to mount the timeline.
      lastAppliedSequence: 0,
      detailEventBufferByThreadId: new Map(),
      changedFilesExpandedByThreadId: {},
    });
    resetLiveThreadWarmSchedulerForTests();
    // Each snapshot represents a fresh test thread, despite reusing its ID.
    // The module-level anchor survives localStorage/Zustand resets and can put
    // later fixtures at a previous test's historical position instead of the tail.
    timelineScrollAnchors.set(THREAD_ID, { rowId: null, top: 0, scroll: 0, atEnd: true });
  });

  afterEach(() => {
    resetNativeApiForTests();
    resetWsConnectionStateForTests();
    useRightPanelStore.setState({ byThreadId: {} });
    document.body.innerHTML = "";
  });

  it.each(["missing-codex", "unprobed-codex", "disabled-selection"] as const)(
    "sends with a usable provider for a draft with %s",
    async (scenario) => {
      useComposerDraftStore.getState().setProjectDraftThreadId(PROJECT_ID, THREAD_ID, {
        runtimeMode: "full-access",
        branch: "main",
        envMode: "local",
      });
      if (scenario === "disabled-selection") {
        useComposerDraftStore.getState().setProvider(THREAD_ID, "codex");
        useComposerDraftStore
          .getState()
          .setProviderInstance(THREAD_ID, ProviderInstanceId.make("codex"));
        useComposerDraftStore.getState().setModel(THREAD_ID, "gpt-5");
      }
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (next) => {
          next.serverConfig = {
            ...next.serverConfig,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providers: {
                ...DEFAULT_SERVER_SETTINGS.providers,
                codex: {
                  ...DEFAULT_SERVER_SETTINGS.providers.codex,
                  enabled: scenario !== "disabled-selection",
                },
              },
            },
            providers: [
              createTestServerProvider("codex", {
                status: scenario === "unprobed-codex" ? "warning" : "error",
                enabled: scenario !== "disabled-selection",
                installed: false,
              }),
              createTestServerProvider("claudeAgent", {
                models: [
                  {
                    slug: "claude-fable-5",
                    name: "Claude Fable 5",
                    isCustom: false,
                    capabilities: null,
                  },
                ],
              }),
            ],
          };
        },
      });
      try {
        useComposerDraftStore.getState().setPrompt(THREAD_ID, "Use the available provider");
        const send = await waitForSendButton();
        await vi.waitFor(() => expect(send.disabled).toBe(false));
        send.click();
        await vi.waitFor(() => {
          const command = getDispatchCommandRequests("thread.turn.start")[0]?.command as
            | { provider?: string; modelSelection?: { instanceId: string; model: string } }
            | undefined;
          expect(command?.provider).toBe("claudeAgent");
          expect(command?.modelSelection).toMatchObject({
            instanceId: "claudeAgent",
            model: "claude-fable-5",
          });
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it.each([
    ["claudeAgent", "claude-opus-5-5", "effort", "high"],
    ["claudeAgent", "claude-opus-5-5", "effort", "medium"],
    ["codex", "gpt-6-luna", "reasoningEffort", "high"],
    ["codex", "gpt-6-luna", "reasoningEffort", "medium"],
  ] as const)(
    "shows High in a fresh %s draft and preserves %s %s %s on Enter",
    async (provider, model, optionId, chosen) => {
      const draft = useComposerDraftStore.getState();
      draft.setProjectDraftThreadId(PROJECT_ID, THREAD_ID, {
        runtimeMode: "full-access",
        envMode: "local",
      });
      draft.setProvider(THREAD_ID, provider);
      draft.setProviderInstance(THREAD_ID, ProviderInstanceId.make(provider));
      draft.setModel(THREAD_ID, model);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (next) => {
          next.serverConfig = {
            ...next.serverConfig,
            providers: [
              createTestServerProvider(provider, {
                models: [
                  {
                    slug: model,
                    name: model,
                    isCustom: false,
                    capabilities: {
                      source: "reported",
                      supportsEffort: true,
                      optionDescriptors: [
                        {
                          id: optionId,
                          label: "Reasoning",
                          type: "select",
                          currentValue: "medium",
                          options: [
                            { id: "low", label: "Low" },
                            { id: "medium", label: "Medium", isDefault: true },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              }),
            ],
          };
        },
      });
      try {
        const control = () => document.querySelector('[data-composer-control="effort"]');
        await waitForComposerEditor();
        await vi.waitFor(() => expect(control()?.getAttribute("data-effort-level")).toBe("high"), {
          timeout: 8_000,
        });
        if (chosen === "medium") {
          (control() as HTMLElement).click();
          await page.getByRole("menuitemradio", { name: /^Medium/ }).click();
        }
        await vi.waitFor(() => expect(control()?.getAttribute("data-effort-level")).toBe(chosen));
        useComposerDraftStore.getState().setPrompt(THREAD_ID, "oi");
        const send = await waitForSendButton();
        await vi.waitFor(() => expect(send.disabled).toBe(false));
        (await waitForComposerEditor()).focus();
        await userEvent.keyboard("{Enter}");
        await vi.waitFor(() =>
          expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
        );
        const command = getSubmittedTurnCommand(
          getDispatchCommandRequests("thread.turn.start")[0]!,
        ) as {
          modelSelection?: { options?: unknown };
        };
        expect(command.modelSelection?.options).toContainEqual({ id: optionId, value: chosen });
        await vi.waitFor(() => expect(control()?.getAttribute("data-effort-level")).toBe(chosen));
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("keeps a providerless draft editable and prevents dispatch", async () => {
    useComposerDraftStore.getState().setProjectDraftThreadId(PROJECT_ID, THREAD_ID);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (next) => {
        next.serverConfig = { ...next.serverConfig, providers: [] };
      },
    });
    try {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Keep my draft");
      await vi.waitFor(() => expect(document.body.textContent).toContain("No provider available"));
      const send = await waitForSendButton();
      expect(send.disabled).toBe(true);
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
        "Keep my draft",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([true, false])(
    "switches a started thread's provider only with context handoff (capability: %s)",
    async (handoff) => {
      serverBootstrapFixture = handoff
        ? {
            ...baseServerBootstrapFixture,
            capabilities: [...baseServerBootstrapFixture.capabilities, "provider-context-handoff"],
          }
        : baseServerBootstrapFixture;
      setServerBootstrap(serverBootstrapFixture);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-handoff-target" as MessageId,
          targetText: "Remember the plan",
          fillerPairCount: 2,
          targetPairIndex: 0,
        }),
        configureFixture: (next) => {
          next.serverConfig = {
            ...next.serverConfig,
            providers: [
              createTestServerProvider("codex", { checkedAt: NOW_ISO }),
              createTestServerProvider("claudeAgent", {
                models: [
                  {
                    slug: "claude-fable-5",
                    name: "Claude Fable 5",
                    isCustom: false,
                    capabilities: null,
                  },
                ],
              }),
            ],
          };
        },
      });
      try {
        await vi.waitFor(() => expect(document.body.textContent).toContain("Remember the plan"));
        const drafts = useComposerDraftStore.getState();
        drafts.setProvider(THREAD_ID, "claudeAgent");
        drafts.setProviderInstance(THREAD_ID, ProviderInstanceId.makeUnsafe("claudeAgent"));
        drafts.setModel(THREAD_ID, "claude-fable-5");
        drafts.setPrompt(THREAD_ID, "Continue with Claude");
        if (handoff)
          await vi.waitFor(() =>
            expect(document.body.textContent).toContain(
              "The conversation so far will be handed off",
            ),
          );
        const send = await waitForSendButton();
        await vi.waitFor(() => expect(send.disabled).toBe(false));
        expect(document.body.textContent?.includes("Switching to")).toBe(handoff);
        send.click();
        await vi.waitFor(() => {
          const command = getDispatchCommandRequests("thread.turn.start")[0]?.command as
            | { modelSelection?: { instanceId: string } }
            | undefined;
          expect(command?.modelSelection?.instanceId).toBe(handoff ? "claudeAgent" : "codex");
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("keeps a started thread's unavailable provider instead of handing off to another", async () => {
    serverBootstrapFixture = {
      ...baseServerBootstrapFixture,
      capabilities: [...baseServerBootstrapFixture.capabilities, "provider-context-handoff"],
    };
    setServerBootstrap(serverBootstrapFixture);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-unavailable-target" as MessageId,
        targetText: "Remember the plan",
        fillerPairCount: 2,
        targetPairIndex: 0,
      }),
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providers: {
              ...DEFAULT_SERVER_SETTINGS.providers,
              codex: { ...DEFAULT_SERVER_SETTINGS.providers.codex, enabled: false },
            },
          },
          providers: [
            createTestServerProvider("codex", { enabled: false }),
            createTestServerProvider("claudeAgent", {
              models: [
                {
                  slug: "claude-fable-5",
                  name: "Claude Fable 5",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            }),
          ],
        };
      },
    });
    try {
      await vi.waitFor(() => expect(document.body.textContent).toContain("Remember the plan"));
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Keep going");
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("It is turned off in Settings."),
      );
      expect(document.body.textContent).not.toContain("Switching to");
      const send = await waitForSendButton();
      expect(send.disabled).toBe(true);
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("runs the local usage command without an available provider", async () => {
    useComposerDraftStore.getState().setProjectDraftThreadId(PROJECT_ID, THREAD_ID);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (next) => {
        next.serverConfig = { ...next.serverConfig, providers: [] };
        next.resolveWsRequest = (body) =>
          body._tag === "usage.getAccounts" ? { type: "result", result: [] } : null;
      },
    });
    try {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "/usage-limits");
      const send = await waitForSendButton();
      await vi.waitFor(() => expect(send.disabled).toBe(false));
      send.click();
      await vi.waitFor(() =>
        expect(wsRequests).toContainEqual(
          expect.objectContaining({ _tag: "usage.getAccounts", refresh: "none" }),
        ),
      );
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "").toBe(""),
      );
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["enabled", "disabled", "deleted"] as const)(
    "keeps a started legacy thread on its native instance when it is %s",
    async (availability) => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "native-instance-user" as MessageId,
          targetText: "Existing native context",
          fillerPairCount: 0,
        }),
        configureFixture: (next) => {
          next.serverConfig = {
            ...next.serverConfig,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providers: {
                ...DEFAULT_SERVER_SETTINGS.providers,
                codex: {
                  ...DEFAULT_SERVER_SETTINGS.providers.codex,
                  enabled: availability === "enabled",
                },
              },
              providerInstances: {
                [ProviderInstanceId.make("codex_sibling")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                },
              },
            },
            providers: [
              ...(availability === "deleted"
                ? []
                : [createTestServerProvider("codex", { enabled: availability === "enabled" })]),
              createTestServerProvider("codex", {
                instanceId: ProviderInstanceId.make("codex_sibling"),
              }),
            ],
          };
        },
      });
      try {
        useComposerDraftStore.getState().setPrompt(THREAD_ID, "Continue existing context");
        const send = await waitForSendButton();
        await vi.waitFor(() => expect(send.disabled).toBe(availability !== "enabled"));
        if (availability !== "enabled") {
          expect(document.body.textContent).toContain("No provider available");
          const editor = await waitForComposerEditor();
          editor
            .closest("form")!
            .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
          expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
          expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
            "Continue existing context",
          );
        }
      } finally {
        await mounted.cleanup();
      }
    },
  );

  describe("composer redesign", () => {
    beforeEach(() => {
      serverBootstrapFixture = redesignBootstrapFixture;
      setServerBootstrap(serverBootstrapFixture);
    });

    async function composerScrollFixture() {
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_ID, "Keep this draft and its selection\nSecond line\nThird line");
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "collapse-target" as MessageId,
          targetText: "Reading anchor",
          fillerPairCount: 40,
        }),
      });
      const editor = await waitForComposerEditor();
      const form = editor.closest("form")!;
      const timeline = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
        "Timeline missing",
      );
      await vi.waitFor(() =>
        expect(timeline.scrollHeight).toBeGreaterThan(timeline.clientHeight + 100),
      );
      timeline.scrollTop = timeline.scrollHeight / 2;
      timeline.dispatchEvent(new Event("scroll"));
      await waitForLayout();
      const wheel = (deltaY = -30, target: Element = timeline) =>
        target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY }));
      return { mounted, editor, form, timeline, wheel };
    }

    it("scroll-collapses without remounting the editor or moving the reading anchor; blur does nothing", async () => {
      const { mounted, editor, form, timeline, wheel } = await composerScrollFixture();
      try {
        editor.focus();
        const selection = window.getSelection()!;
        const text = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT).nextNode()!;
        selection.setBaseAndExtent(text, 2, text, 8);
        await waitForLayout();
        // Mark the reader's upward intent before positioning the virtual list.
        // A bare scrollTop assignment can race with the pending tail pin.
        timeline.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
        timeline.scrollTop = (timeline.scrollHeight - timeline.clientHeight) / 2;
        timeline.dispatchEvent(new Event("scroll"));
        await waitForLayout();
        expect(timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop).toBeGreaterThan(
          200,
        );
        const expandedHeight = form.getBoundingClientRect().height;
        const scrollTop = timeline.scrollTop;
        const anchor = Array.from(
          timeline.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
        ).find((row) => row.getBoundingClientRect().top >= timeline.getBoundingClientRect().top)!;
        const anchorTop = anchor.getBoundingClientRect().top;
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        await waitForLayout();
        expect(form.getBoundingClientRect().height).toBeLessThan(expandedHeight);
        expect(await waitForComposerEditor()).toBe(editor);
        expect(selection.toString()).toBe("ep thi");
        expect(Math.abs(timeline.scrollTop - scrollTop)).toBeLessThanOrEqual(2);
        expect(Math.abs(anchor.getBoundingClientRect().top - anchorTop)).toBeLessThanOrEqual(2);
        wheel(); // A fresh momentum event immediately before editing.
        editor.dispatchEvent(
          new InputEvent("beforeinput", { bubbles: true, inputType: "insertText", data: "x" }),
        );
        wheel(); // Momentum from the gesture cannot immediately hide typing.
        await waitForLayout();
        expect(form.dataset.composerCollapsed).toBe("false");
        expect(Math.abs(anchor.getBoundingClientRect().top - anchorTop)).toBeLessThanOrEqual(2);
        editor.blur();
        await waitForLayout();
        expect(form.dataset.composerCollapsed).toBe("false");
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toContain(
          "Keep this draft",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps the composer expanded during IME and leaves open model menus usable at rest", async () => {
      const { mounted, editor, form, wheel } = await composerScrollFixture();
      try {
        editor.focus();
        editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        wheel();
        await waitForLayout();
        expect(form.dataset.composerCollapsed).toBe("false");
        editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 150));
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        window.dispatchEvent(new Event("focus"));
        editor.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        await waitForLayout();
        expect(form.dataset.composerCollapsed).toBe("true");
        const modelButton = form.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
        expect(modelButton).toBeTruthy();
        await page.elementLocator(modelButton!).click();
        const menu = await waitForElement(
          () =>
            document.querySelector<HTMLElement>(
              '[data-slot="popover-popup"], [data-slot="menu-popup"]',
            ),
          "Model menu missing",
        );
        wheel();
        await waitForLayout();
        expect(menu.isConnected).toBe(true);
        editor.dispatchEvent(
          new InputEvent("beforeinput", { bubbles: true, inputType: "insertText", data: "x" }),
        );
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("false"));
        await new Promise((resolve) => setTimeout(resolve, 150));
        wheel();
        await waitForLayout();
        expect(menu.isConnected).toBe(true);
        expect(form.dataset.composerCollapsed).toBe("false");
        await userEvent.keyboard("{Escape}");
        editor.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, clipboardData: new DataTransfer() }),
        );
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("false"));
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps the legacy expanded layout without the composer redesign capability", async () => {
      const { mounted, form, wheel } = await composerScrollFixture();
      try {
        setServerBootstrap(baseServerBootstrapFixture);
        await waitForLayout();
        wheel();
        await waitForLayout();
        expect(form.dataset.composerCollapsed).toBe("false");
      } finally {
        await mounted.cleanup();
      }
    });

    it("expands a different draft after leaving a scroll-collapsed thread", async () => {
      const { mounted, form, wheel } = await composerScrollFixture();
      try {
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        await vi.waitFor(() =>
          expect(mounted.router.options.context.queryClient.isFetching()).toBe(0),
        );
        const draftId = "phase-ten-other-draft" as ThreadId;
        useComposerDraftStore.setState((state) => ({
          draftThreadsByThreadId: {
            ...state.draftThreadsByThreadId,
            [draftId]: {
              projectId: PROJECT_ID,
              createdAt: NOW_ISO,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              envMode: "local",
            },
          },
        }));
        useComposerDraftStore.getState().setPrompt(draftId, "A separate draft");
        await mounted.router.navigate({ to: "/$threadId", params: { threadId: draftId } });
        await vi.waitFor(() =>
          expect(document.querySelector('[data-testid="composer-editor"]')?.textContent).toContain(
            "A separate draft",
          ),
        );
        expect(
          document.querySelector<HTMLFormElement>("[data-chat-composer-form]")!.dataset
            .composerCollapsed,
        ).toBe("false");
        await vi.waitFor(() =>
          expect(mounted.router.options.context.queryClient.isFetching()).toBe(0),
        );
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toContain(
          "Keep this draft",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps the last message visible through collapse and expansion at the end", async () => {
      const { mounted, editor, form, timeline, wheel } = await composerScrollFixture();
      try {
        timeline.scrollTop = timeline.scrollHeight;
        timeline.dispatchEvent(new Event("scroll"));
        await waitForLayout();
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        await waitForComposerTransitions(form);
        expect(
          timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight,
        ).toBeLessThanOrEqual(2);
        let previousHeight = form.getBoundingClientRect().height;
        // Hold time so a slow runner can't finish or skip the expansion before it is seeked.
        await cdp().send("Animation.enable");
        await cdp().send("Animation.setPlaybackRate", { playbackRate: 0 });
        editor.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("false"));
        await vi.waitFor(() => expect(form.hasAttribute("data-composer-resizing")).toBe(true));
        for (const fraction of [0.05, 0.15, 0.5]) {
          await seekComposerTransitions(form, fraction);
          expect(form.getBoundingClientRect().height).toBeGreaterThan(previousHeight);
          previousHeight = form.getBoundingClientRect().height;
          expect(
            timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight,
          ).toBeLessThanOrEqual(2);
        }
        await cdp().send("Animation.setPlaybackRate", { playbackRate: 1 });
        await waitForComposerTransitions(form);
        expect(
          timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight,
        ).toBeLessThanOrEqual(2);
      } finally {
        await cdp().send("Animation.setPlaybackRate", { playbackRate: 1 });
        await mounted.cleanup();
      }
    });

    it("animates the same editor to one line and back", async () => {
      const { mounted, editor, form, wheel } = await composerScrollFixture();
      const transitioned: string[] = [];
      const onTransitionRun = (event: TransitionEvent) => {
        if (event.target === editor) transitioned.push(event.propertyName);
      };
      editor.addEventListener("transitionrun", onTransitionRun);
      try {
        const expandedHeight = editor.getBoundingClientRect().height;
        const lineHeight = parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.625;
        expect(expandedHeight).toBeGreaterThan(lineHeight * 2);
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        await waitForComposerTransitions(form);
        expect(transitioned).toContain("height");
        expect(Math.abs(editor.getBoundingClientRect().height - lineHeight)).toBeLessThanOrEqual(1);
        expect(await waitForComposerEditor()).toBe(editor);
        transitioned.length = 0;
        editor.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("false"));
        await waitForComposerTransitions(form);
        expect(transitioned).toContain("height");
        expect(
          Math.abs(editor.getBoundingClientRect().height - expandedHeight),
        ).toBeLessThanOrEqual(1);
      } finally {
        editor.removeEventListener("transitionrun", onTransitionRun);
        await mounted.cleanup();
      }
    });

    it("expands a draft taller than the editor cap gradually, without a transient scrollbar", async () => {
      const { mounted, editor, form, wheel } = await composerScrollFixture();
      try {
        useComposerDraftStore.getState().setPrompt(THREAD_ID, "A long draft line\n".repeat(60));
        await vi.waitFor(() => expect(editor.scrollHeight).toBeGreaterThan(400));
        expect(Math.abs(editor.getBoundingClientRect().height - 200)).toBeLessThanOrEqual(1);
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        await waitForComposerTransitions(form);
        // Hold time before expanding; on a slow runner the transition can finish
        // while the collapsed state is polled, leaving nothing to seek.
        await cdp().send("Animation.enable");
        await cdp().send("Animation.setPlaybackRate", { playbackRate: 0 });
        editor.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("false"));
        // Let transitionrun mark the running animation before seeking it.
        await vi.waitFor(() => expect(form.hasAttribute("data-composer-resizing")).toBe(true));
        await seekComposerTransitions(form, 0.05);
        // Animating toward the uncapped draft height would already be clamped at 200px.
        const early = editor.getBoundingClientRect().height;
        expect(early).toBeGreaterThan(30);
        expect(early).toBeLessThan(190);
        expect(form.hasAttribute("data-composer-resizing")).toBe(true);
        expect(getComputedStyle(editor).overflowY).toBe("hidden");
        await seekComposerTransitions(form, 0.5);
        expect(editor.getBoundingClientRect().height).toBeGreaterThan(early);
        await cdp().send("Animation.setPlaybackRate", { playbackRate: 1 });
        await waitForComposerTransitions(form);
        expect(Math.abs(editor.getBoundingClientRect().height - 200)).toBeLessThanOrEqual(1);
        expect(form.hasAttribute("data-composer-resizing")).toBe(false);
        expect(getComputedStyle(editor).overflowY).toBe("auto");
      } finally {
        await cdp().send("Animation.setPlaybackRate", { playbackRate: 1 });
        await mounted.cleanup();
      }
    });

    it("snaps without transitions or the attachment fade under reduced motion", async () => {
      await setReducedMotion("reduce");
      const { mounted, editor, form, wheel } = await composerScrollFixture();
      try {
        useComposerDraftStore.getState().setFilePaths(THREAD_ID, ["/repo/project/notes.md"]);
        await waitForLayout();
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        const button = page.getByRole("button", { name: "1 attachment", exact: true }).element();
        const tray = form.querySelector<HTMLElement>("[data-composer-attachment-tray]")!;
        expect([editor, tray, button].flatMap((element) => element.getAnimations())).toEqual([]);
        expect(form.hasAttribute("data-composer-resizing")).toBe(false);
        const lineHeight = parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.625;
        expect(Math.abs(editor.getBoundingClientRect().height - lineHeight)).toBeLessThanOrEqual(1);
        expect(tray.getBoundingClientRect().height).toBe(0);
      } finally {
        await setReducedMotion("no-preference");
        await mounted.cleanup();
      }
    });

    it("reserves conversation space with long tasks, a tall draft, and an open terminal", async () => {
      // Measures the task drawer in the tray, which the compact layout replaces with a chip.
      persistAppSettings({ compactChatLayout: false });
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "A tall draft line\n".repeat(30));
      useTerminalStateStore.getState().setTerminalHeight(THREAD_ID, 200);
      useTerminalStateStore.getState().setTerminalOpen(THREAD_ID, true);
      const mounted = await mountChatView({
        viewport: { name: "small", width: 760, height: 600 },
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "tasks-scroll" as MessageId,
          targetText: "Task drawer",
          tasks: Array.from({ length: 60 }, (_, i) => ({
            id: `task-${i}`,
            content: `Task ${i}`,
            activeForm: `Working on ${i}`,
            status: i === 0 ? ("in_progress" as const) : ("pending" as const),
          })),
        }),
      });
      try {
        const editor = await waitForComposerEditor();
        const dock = document.querySelector<HTMLElement>("[data-composer-state-drawers]")!;
        const taskPanel = dock.querySelector<HTMLElement>("[data-composer-task-drawer]")!;
        const toggle = taskPanel.querySelector<HTMLButtonElement>("button")!;
        if (toggle.getAttribute("aria-expanded") !== "true")
          await page.elementLocator(toggle).click();
        const contents = taskPanel.querySelector<HTMLElement>("[id^=thread-task-panel] > div")!;
        await vi.waitFor(() =>
          expect(contents.scrollHeight).toBeGreaterThan(contents.clientHeight),
        );
        await vi.waitFor(() =>
          expect(contents.parentElement!.clientHeight).toBeGreaterThanOrEqual(
            contents.clientHeight,
          ),
        );
        expect(getComputedStyle(taskPanel).backdropFilter).toBe("none");
        expect(getComputedStyle(taskPanel).backgroundColor).toBe(
          getComputedStyle(dock).backgroundColor,
        );
        expect(dock.getBoundingClientRect().height).toBeLessThanOrEqual(
          window.innerHeight * 0.45 + 1,
        );
        contents.scrollTop = contents.scrollHeight;
        expect(contents.scrollTop).toBeGreaterThan(0);
        const inputBar = document.querySelector<HTMLElement>("[data-composer-input-bar]")!;
        const column = inputBar.parentElement!;
        const timeline = document.querySelector<HTMLElement>(
          '[data-slot="messages-scroll-container"]',
        )!;
        expect(inputBar.clientHeight).toBeLessThanOrEqual(column.clientHeight * 0.55 + 1);
        expect(timeline.clientHeight).toBeGreaterThanOrEqual(column.clientHeight * 0.3);
        expect(inputBar.scrollHeight).toBeGreaterThan(inputBar.clientHeight);
        inputBar.scrollTop = inputBar.scrollHeight;
        expect(editor.getBoundingClientRect().bottom).toBeLessThan(window.innerHeight);
        await page.elementLocator(toggle).click();
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
      } finally {
        useTerminalStateStore.getState().setTerminalOpen(THREAD_ID, false);
        await mounted.cleanup();
      }
    });

    it("ignores nested pane scrolling, zoom, and timeline selections before accumulating a gesture", async () => {
      const { mounted, form, timeline, wheel } = await composerScrollFixture();
      const pane = document.createElement("pre");
      try {
        pane.style.cssText = "height: 30px; overflow-y: auto; overscroll-behavior-y: contain";
        pane.textContent = "Nested output\n".repeat(30);
        timeline.append(pane);
        wheel(-50, pane);
        await waitForLayout();
        expect(form.dataset.composerCollapsed).toBe("false");
        pane.remove();
        timeline.dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, deltaY: -50, ctrlKey: true }),
        );
        await waitForLayout();
        expect(form.dataset.composerCollapsed).toBe("false");
        const row = timeline.querySelector("[data-timeline-row-id]")!;
        window.getSelection()!.selectAllChildren(row);
        wheel(-50);
        await waitForLayout();
        expect(form.dataset.composerCollapsed).toBe("false");
        window.getSelection()!.removeAllRanges();
        wheel(-12);
        // Both deltas must belong to the same 120 ms gesture, including on
        // loaded CI runners where waiting for layout can exceed that interval.
        expect(form.dataset.composerCollapsed).toBe("false");
        wheel(-12);
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
      } finally {
        pane.remove();
        await mounted.cleanup();
      }
    });

    it("keeps command suggestions reachable inside the bounded composer", async () => {
      const { mounted, editor } = await composerScrollFixture();
      try {
        await page.elementLocator(editor).fill("/");
        const menu = await waitForElement(
          () => document.querySelector<HTMLElement>("[data-composer-command-drawer]"),
          "Command suggestions missing",
        );
        const inputBar = document.querySelector<HTMLElement>("[data-composer-input-bar]")!;
        menu.scrollIntoView({ block: "nearest" });
        await waitForLayout();
        expect(menu.getBoundingClientRect().top).toBeGreaterThanOrEqual(
          inputBar.getBoundingClientRect().top - 1,
        );
        expect(menu.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          inputBar.getBoundingClientRect().bottom + 1,
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("points the editor at the highlighted suggestion for screen readers", async () => {
      const { mounted, editor } = await composerScrollFixture();
      try {
        expect(editor.getAttribute("aria-label")).toBe("Message");
        expect(editor.getAttribute("aria-haspopup")).toBe("listbox");
        expect(editor.hasAttribute("aria-activedescendant")).toBe(false);
        await page.elementLocator(editor).fill("/");
        const list = page.getByRole("listbox", { name: "Commands" });
        await expect.element(list).toBeVisible();
        await vi.waitFor(() => {
          const activeId = editor.getAttribute("aria-activedescendant");
          expect(editor.getAttribute("aria-controls")).toBe(list.element().id);
          const option = activeId ? document.getElementById(activeId) : null;
          expect(option?.getAttribute("role")).toBe("option");
          expect(option?.getAttribute("aria-selected")).toBe("true");
          expect(list.element().contains(option)).toBe(true);
        });
        await page.elementLocator(editor).fill("");
        await vi.waitFor(() => expect(editor.hasAttribute("aria-activedescendant")).toBe(false));
      } finally {
        await mounted.cleanup();
      }
    });

    it("labels a single hidden attachment and links its expansion control to the tray", async () => {
      const { mounted, form, wheel } = await composerScrollFixture();
      try {
        useComposerDraftStore.getState().setFilePaths(THREAD_ID, ["/repo/project/notes.md"]);
        await waitForLayout();
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        const button = page.getByRole("button", { name: "1 attachment", exact: true });
        await expect.element(button).toHaveAttribute("aria-expanded", "false");
        const trayId = button.element().getAttribute("aria-controls")!;
        expect(document.getElementById(trayId)?.hasAttribute("data-composer-attachment-tray")).toBe(
          true,
        );
        const tray = document.getElementById(trayId)!;
        await waitForComposerTransitions(form);
        expect(getComputedStyle(tray).visibility).toBe("hidden");
        expect(tray.getBoundingClientRect().height).toBe(0);
        // Hold time before the click. Playwright and React can take longer than
        // 180ms on CI; seeking after a transition finished otherwise does nothing.
        await cdp().send("Animation.enable");
        await cdp().send("Animation.setPlaybackRate", { playbackRate: 0 });
        await button.click();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("false"));
        // Early in expansion the chips are full size inside a short tray; they
        // must stay clipped to it rather than paint over the editor.
        await seekComposerTransitions(form, 0.05);
        expect(tray.getBoundingClientRect().height).toBeLessThan(tray.scrollHeight);
        expect(getComputedStyle(tray).overflow).toBe("clip");
        await cdp().send("Animation.setPlaybackRate", { playbackRate: 1 });
        await waitForComposerTransitions(form);
        expect(getComputedStyle(tray).visibility).toBe("visible");
        expect(tray.getBoundingClientRect().height).toBeGreaterThan(0);
      } finally {
        await cdp().send("Animation.setPlaybackRate", { playbackRate: 1 });
        await mounted.cleanup();
      }
    });

    it("keeps keyboard focus in the composer after expanding hidden attachments", async () => {
      const { mounted, form, wheel } = await composerScrollFixture();
      try {
        useComposerDraftStore.getState().setFilePaths(THREAD_ID, ["/repo/project/notes.md"]);
        await waitForLayout();
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        page.getByRole("button", { name: "1 attachment", exact: true }).element().focus();
        await userEvent.keyboard("{Enter}");
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("false"));
        await vi.waitFor(() => {
          expect(document.activeElement).not.toBe(document.body);
          expect(form.contains(document.activeElement)).toBe(true);
        });
      } finally {
        await mounted.cleanup();
      }
    });

    it("expands a resting composer when an attachment validation error arrives", async () => {
      const { mounted, form, wheel } = await composerScrollFixture();
      const image = createComposerImageAttachment({
        id: "invalid-attachment",
        name: "too-large.svg",
      });
      try {
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        useComposerDraftStore
          .getState()
          .addImage(THREAD_ID, { ...image, sizeBytes: Number.MAX_SAFE_INTEGER });
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("false"));
        await expect
          .element(
            page
              .getByRole("alert")
              .filter({ hasText: "An attachment exceeds the server size limit." }),
          )
          .toBeVisible();
        wheel();
        await waitForLayout();
        expect(form.dataset.composerCollapsed).toBe("false");
      } finally {
        URL.revokeObjectURL(image.previewUrl);
        await mounted.cleanup();
      }
    });

    it("expands when history is removed without changing the timeline viewport", async () => {
      const { mounted, form, wheel } = await composerScrollFixture();
      try {
        wheel();
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("true"));
        useStore.setState((state) => ({
          threads: state.threads.map((thread) =>
            thread.id === THREAD_ID
              ? { ...thread, messages: [], activities: [], turns: [] }
              : thread,
          ),
        }));
        await vi.waitFor(() => expect(form.dataset.composerCollapsed).toBe("false"));
      } finally {
        await mounted.cleanup();
      }
    });

    it("never collapses an empty conversation without scrollable history", async () => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "empty-scroll" as MessageId,
        targetText: "",
        fillerPairCount: 0,
      });
      const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
      try {
        const editor = await waitForComposerEditor();
        const timeline = document.querySelector<HTMLElement>(
          '[data-slot="messages-scroll-container"]',
        )!;
        timeline.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
        await waitForLayout();
        expect(editor.closest("form")!.dataset.composerCollapsed).toBe("false");
      } finally {
        await mounted.cleanup();
      }
    });
  });

  it.each([
    ["Changed editor text", false],
    ["", false],
    ["Answer after disabling providers", true],
  ] as const)(
    "keeps a provider editor prefill editable and restores the original composer draft: %s",
    async (answer, disableProviders) => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "editor-user" as MessageId,
        targetText: "Ask me",
      });
      const question = createThreadActivity({
        id: "editor-question",
        createdAt: isoAt(201),
        kind: "user-input.requested",
        summary: "Edit",
        payload: {
          requestId: "editor-request",
          questions: [
            {
              id: "editor",
              header: "Edit",
              question: "Edit draft",
              options: [],
              initialAnswer: "Provider prefilled draft",
              optional: true,
            },
          ],
        },
      });
      const withQuestion = {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({ ...thread, activities: [question] })),
      };
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: withQuestion,
        configureFixture: (next) => {
          useComposerDraftStore.getState().setPrompt(THREAD_ID, "Keep original composer draft");
          if (disableProviders) next.serverConfig = { ...next.serverConfig, providers: [] };
        },
      });
      try {
        const editor = await waitForComposerEditor();
        await vi.waitFor(() => expect(editor.textContent).toContain("Provider prefilled draft"));
        expect(
          wsRequests.some(
            (request) =>
              (request.command as { type?: string } | undefined)?.type === "thread.turn.start",
          ),
        ).toBe(false);
        // Clearing can remove a single character when fill's select-all lands before the editor
        // settles its selection, so fill until the editor holds the answer. One fill can take
        // most of the default 1 s on a loaded runner, so allow several attempts.
        await vi.waitFor(
          async () => {
            await page.elementLocator(editor).fill(answer);
            expect(editor.textContent).toBe(answer);
          },
          { timeout: 8_000, interval: 100 },
        );
        await page.getByRole("button", { name: "Submit answers", exact: true }).click();
        await vi.waitFor(() =>
          expect(wsRequests).toContainEqual(
            expect.objectContaining({
              command: expect.objectContaining({
                type: "thread.user-input.respond",
                answers: { editor: answer },
              }),
            }),
          ),
        );
        const resolved = createThreadActivity({
          id: "editor-resolved",
          createdAt: isoAt(202),
          kind: "user-input.resolved",
          summary: "Answered",
          payload: { requestId: "editor-request", answers: { editor: answer } },
        });
        useStore.getState().syncServerReadModel({
          ...withQuestion,
          threads: withQuestion.threads.map((thread) => ({
            ...thread,
            activities: [question, resolved],
          })),
        });
        await vi.waitFor(() =>
          expect(editor.textContent).toContain("Keep original composer draft"),
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("does not skip unanswered questions when Enter submits the composer", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "unanswered-user" as MessageId,
      targetText: "Ask me",
    });
    const question = createThreadActivity({
      id: "unanswered",
      createdAt: isoAt(201),
      kind: "user-input.requested",
      summary: "Questions",
      payload: {
        requestId: "unanswered-request",
        questions: [
          { id: "name", header: "Name", question: "Enter a name", options: [] },
          { id: "detail", header: "Detail", question: "Enter a detail", options: [] },
        ],
      },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({ ...thread, activities: [question] })),
      },
    });
    try {
      const editor = page.elementLocator(await waitForComposerEditor());
      await editor.click();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText("Enter a name", { exact: true })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Next question", exact: true }))
        .toBeDisabled();
      await editor.fill("Ada");
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText("Enter a detail", { exact: true })).toBeVisible();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText("Enter a detail", { exact: true })).toBeVisible();
      expect(getDispatchCommandRequests("thread.user-input.respond")).toHaveLength(0);
      await editor.fill("A detail");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() =>
        expect(wsRequests).toContainEqual(
          expect.objectContaining({
            command: expect.objectContaining({
              type: "thread.user-input.respond",
              answers: { name: "Ada", detail: "A detail" },
            }),
          }),
        ),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("submits a form with required free text and an empty optional field", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "form-user" as MessageId,
      targetText: "Ask me",
    });
    const question = createThreadActivity({
      id: "form",
      createdAt: isoAt(201),
      kind: "user-input.requested",
      summary: "Form",
      payload: {
        requestId: "form-request",
        questions: [
          { id: "name", header: "Name", question: "Enter a name", options: [] },
          {
            id: "description",
            header: "Description",
            question: "Optional description",
            options: [],
            optional: true,
          },
        ],
      },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({ ...thread, activities: [question] })),
      },
    });
    try {
      await expect.element(page.getByText("Enter a name", { exact: true })).toBeVisible();
      await page.elementLocator(await waitForComposerEditor()).fill("Ada");
      await page.getByRole("button", { name: "Next question", exact: true }).click();
      await expect.element(page.getByText("Optional description", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Submit answers", exact: true }).click();
      await vi.waitFor(() =>
        expect(wsRequests).toContainEqual(
          expect.objectContaining({
            command: expect.objectContaining({
              type: "thread.user-input.respond",
              answers: { name: "Ada", description: "" },
            }),
          }),
        ),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["option", "dismissal"])("preserves typed question text after %s", async (resolution) => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "question-user" as MessageId,
      targetText: "Ask me",
    });
    const question = createThreadActivity({
      id: "question",
      createdAt: isoAt(201),
      kind: "user-input.requested",
      summary: "Question",
      payload: {
        requestId: "question-request",
        questions: [
          {
            id: "choice",
            header: "Choice",
            question: "Which approach?",
            options: [{ label: "Use option", description: "Use the suggested approach" }],
          },
        ],
      },
    });
    const withQuestion = {
      ...snapshot,
      threads: snapshot.threads.map((thread) => ({ ...thread, activities: [question] })),
    };
    const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot: withQuestion });
    try {
      await expect.element(page.getByText("Which approach?", { exact: true })).toBeVisible();
      const editor = await waitForComposerEditor();
      await page.elementLocator(editor).fill("Keep my typed answer");
      if (resolution === "option") {
        await page.getByRole("button", { name: /Use option/ }).click();
      } else {
        const dismissed = createThreadActivity({
          id: "dismissed",
          createdAt: isoAt(202),
          kind: "user-input.resolved",
          summary: "Dismissed",
          payload: { requestId: "question-request", resolution: "dismissed" },
        });
        useStore.getState().syncServerReadModel({
          ...withQuestion,
          threads: withQuestion.threads.map((thread) => ({
            ...thread,
            activities: [question, dismissed],
          })),
        });
      }
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toContain(
          "Keep my typed answer",
        ),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders an explicitly picked file as a chip in a custom question answer", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "question-user" as MessageId,
      targetText: "Ask me",
    });
    const question = createThreadActivity({
      id: "question",
      createdAt: isoAt(201),
      kind: "user-input.requested",
      summary: "Question",
      payload: {
        requestId: "question-request",
        questions: [
          {
            id: "choice",
            header: "Choice",
            question: "Which approach?",
            options: [{ label: "Use option", description: "Use the suggested approach" }],
          },
        ],
      },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({ ...thread, activities: [question] })),
      },
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) =>
          body._tag === WS_METHODS.projectsSearchEntries
            ? {
                type: "result",
                result: {
                  // The picker rejects results for an older query. Only expose this
                  // file after the debounced search matches the editor's current query.
                  entries:
                    body.query === "src/a"
                      ? [{ path: "src/a.ts", kind: "file", parentPath: "src" }]
                      : [],
                  truncated: false,
                },
              }
            : undefined;
      },
    });
    try {
      await expect.element(page.getByText("Which approach?", { exact: true })).toBeVisible();
      const editor = await waitForComposerEditor();
      await page.elementLocator(editor).fill("Use @src/a");
      await page.getByText("a.ts", { exact: true }).click();
      await vi.waitFor(() =>
        expect(
          usePendingUserInputDraftStore.getState().answersByThreadId[THREAD_ID]?.[
            "question-request"
          ]?.choice,
        ).toMatchObject({
          customAnswer: "Use @src/a.ts ",
          mentions: [expect.objectContaining({ path: "src/a.ts" })],
        }),
      );
      await vi.waitFor(() =>
        expect(editor.querySelectorAll("[data-composer-mention-chip]")).toHaveLength(1),
      );
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.mentions ?? []).toEqual(
        [],
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a typed question answer and position after leaving the thread", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "question-user" as MessageId,
      targetText: "Ask me",
    });
    const question = createThreadActivity({
      id: "question",
      createdAt: isoAt(201),
      kind: "user-input.requested",
      summary: "Question",
      payload: {
        requestId: "question-request",
        questions: [
          {
            id: "first",
            header: "First",
            question: "Which approach?",
            options: [{ label: "Use option", description: "Use the suggested approach" }],
          },
          {
            id: "second",
            header: "Second",
            question: "Anything else?",
            options: [{ label: "Nothing", description: "No more input" }],
          },
        ],
      },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({ ...thread, activities: [question] })),
      },
    });
    try {
      await page.getByText("Use option", { exact: true }).click();
      await expect.element(page.getByText("Anything else?", { exact: true })).toBeVisible();
      const editor = await waitForComposerEditor();
      await page.elementLocator(editor).click();
      const chat = editor.closest("[data-chat-view-thread-id]")!;
      const beforeAnswer = chat.getAttribute("data-render-count");
      await page.elementLocator(editor).fill("Keep this answer");
      await vi.waitFor(() => expect(editor.textContent).toContain("Keep this answer"));
      expect(chat.getAttribute("data-render-count")).toBe(beforeAnswer);

      await mounted.router.navigate({ to: "/" });
      await vi.waitFor(() => expect(mounted.router.state.location.pathname).toBe("/"));
      await expect
        .element(page.getByText("Anything else?", { exact: true }))
        .not.toBeInTheDocument();
      await mounted.router.navigate({ to: "/$threadId", params: { threadId: THREAD_ID } });

      await expect.element(page.getByText("Anything else?", { exact: true })).toBeVisible();
      await vi.waitFor(async () =>
        expect((await waitForComposerEditor()).textContent).toContain("Keep this answer"),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("carries an answer dismissed while away into the composer once, then drops it", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "question-user" as MessageId,
      targetText: "Ask me",
    });
    const question = createThreadActivity({
      id: "question",
      createdAt: isoAt(201),
      kind: "user-input.requested",
      summary: "Question",
      payload: {
        requestId: "dismiss-request",
        questions: [
          {
            id: "only",
            header: "Only",
            question: "Which approach?",
            options: [{ label: "Use option", description: "Use the suggested approach" }],
          },
        ],
      },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({ ...thread, activities: [question] })),
      },
    });
    try {
      await expect.element(page.getByText("Which approach?", { exact: true })).toBeVisible();
      const editor = await waitForComposerEditor();
      await page.elementLocator(editor).fill("Dismissed answer");
      await vi.waitFor(() => expect(editor.textContent).toContain("Dismissed answer"));

      await mounted.router.navigate({ to: "/" });
      // Home lists the waiting thread with its question, so wait for the thread's composer to go.
      await vi.waitFor(() =>
        expect(document.querySelector('[data-chat-composer-shell="true"]')).toBeNull(),
      );
      const dismissal = createThreadActivity({
        id: "question-dismissed",
        createdAt: isoAt(202),
        kind: "user-input.resolved",
        summary: "User input dismissed because its turn ended",
        payload: { requestId: "dismiss-request", resolution: "dismissed" },
      });
      useStore.setState((state) => ({
        threads: state.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                activities: [...thread.activities, dismissal],
                pendingUserInputs: thread.pendingUserInputs?.filter(
                  (input) => input.requestId !== "dismiss-request",
                ),
              }
            : thread,
        ),
      }));
      await mounted.router.navigate({ to: "/$threadId", params: { threadId: THREAD_ID } });

      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          "Dismissed answer",
        ),
      );
      expect(usePendingUserInputDraftStore.getState().answersByThreadId[THREAD_ID]).toBeUndefined();
      // Later activity re-runs the effect; the answer must not be carried twice.
      const later = createThreadActivity({
        id: "later",
        createdAt: isoAt(203),
        kind: "task.progress",
        summary: "Later",
      });
      useStore.setState((state) => ({
        threads: state.threads.map((thread) =>
          thread.id === THREAD_ID
            ? { ...thread, activities: [...thread.activities, later] }
            : thread,
        ),
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
        "Dismissed answer",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("focuses the composer and shows tool-free completion timing before checkpoints arrive", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "focus-completion-question" as MessageId,
        targetText: "Question",
      }),
    });
    const outside = document.createElement("button");
    outside.textContent = "Outside composer";
    document.body.append(outside);
    try {
      const editor = await waitForComposerEditor();
      const turnId = TurnId.makeUnsafe("focus-completion");
      useStore.setState((state) => ({
        threads: state.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                session: null,
                latestTurn: {
                  turnId,
                  state: "running",
                  requestedAt: isoAt(190),
                  startedAt: isoAt(200),
                  completedAt: null,
                  assistantMessageId: null,
                },
              }
            : thread,
        ),
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      outside.focus();
      expect(document.activeElement).toBe(outside);
      useStore.setState((state) => ({
        threads: state.threads.map((thread) =>
          thread.id === THREAD_ID && thread.latestTurn
            ? {
                ...thread,
                latestTurn: { ...thread.latestTurn, state: "completed", completedAt: isoAt(247) },
                messages: [
                  ...thread.messages,
                  {
                    id: MessageId.makeUnsafe("completed-user"),
                    role: "user",
                    text: "Last question",
                    turnId,
                    createdAt: isoAt(190),
                    streaming: false,
                  },
                  {
                    id: MessageId.makeUnsafe("completed-answer"),
                    role: "assistant",
                    text: "Latest answer without tools",
                    turnId,
                    createdAt: isoAt(233),
                    completedAt: isoAt(244),
                    streaming: false,
                    reasoningTokens: 285,
                  },
                ],
              }
            : thread,
        ),
      }));
      await vi.waitFor(() => expect(document.activeElement).toBe(editor));
      await expect.element(page.getByText("Worked for 57s", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText("57s • Tokens: Not reported", { exact: true }))
        .toBeVisible();
      const tokens = document.querySelector<HTMLElement>(
        '[data-message-id="completed-answer"] [data-slot="assistant-message-meta"] [tabindex="0"]',
      )!;
      await page.elementLocator(tokens).hover();
      await expect.element(page.getByRole("row", { name: "Reasoning 285" })).toBeVisible();
    } finally {
      outside.remove();
      await mounted.cleanup();
    }
  });

  const dormantWorkspace = { kind: "dormant", path: "/wt/gone", branch: "fix/gone" } as const;
  const branchInUse = {
    kind: "attention",
    reason: "branch_in_use",
    message:
      "fix/gone is checked out in the project folder, so this thread's worktree cannot be restored on it.",
    actions: ["attach", "newWorktree"],
  } as const;

  /** A thread whose worktree folder is not on disk; the queue snapshot carries its status. */
  const mountMissingWorktree = (
    archived: boolean,
    options: {
      workspace?: ThreadWorkspaceStatus;
      recover?: () => MaybePromise<WsRequestResolution>;
      sessionStatus?: OrchestrationSessionStatus;
    } = {},
  ) => {
    let workspace: ThreadWorkspaceStatus = options.workspace ?? dormantWorkspace;
    let revision = 0;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-missing-worktree" as MessageId,
      targetText: "Missing worktree",
      ...(options.sessionStatus ? { sessionStatus: options.sessionStatus } : {}),
    });
    const snapshot = Object.assign({}, base, {
      threads: base.threads.map((thread) =>
        thread.id === THREAD_ID
          ? Object.assign({}, thread, {
              worktreePath: "/wt/gone",
              branch: "fix/gone",
              archivedAt: archived ? NOW_ISO : null,
            })
          : thread,
      ),
    });
    return mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) => {
          if (body._tag === WS_METHODS.gitListBranches)
            return {
              type: "result",
              result: {
                isRepo: false,
                worktreeMissing: true,
                hasOriginRemote: false,
                branches: [],
              },
            };
          if (body._tag === WS_METHODS.nextTurnQueueList)
            return {
              type: "result",
              result: {
                threadId: THREAD_ID,
                items: [],
                revision: ++revision,
                paused: false,
                holds: [],
                wait: null,
                maxItems: 20,
                quarantinedCount: 0,
                workspace,
              },
            };
          if (body._tag === WS_METHODS.worktreesRecover) {
            const answer = options.recover?.();
            if (answer) return answer;
            // The server did what was asked; the queue reports the new status next.
            workspace = {
              kind: "ready",
              location: "worktree",
              path: "/wt/new",
              branch: "t3code/1",
            };
            return { type: "result", result: workspace };
          }
          return null;
        };
      },
    });
  };
  const workspaceCards = () => page.getByRole("region", { name: "Workspace status" });
  const recoverRequests = () =>
    wsRequests.filter((request) => request._tag === WS_METHODS.worktreesRecover);

  it("says a cleaned-up worktree restores on send, and asks for nothing", async () => {
    const mounted = await mountMissingWorktree(false);
    try {
      await expect
        .element(page.getByText("Worktree restores on send", { exact: true }))
        .toHaveAttribute(
          "title",
          "This thread's worktree was cleaned up. Your next message restores it.",
        );
      await expect
        .element(page.getByRole("button", { name: "Initialize Git" }))
        .not.toBeInTheDocument();
      // Nothing to decide: no card, no recovery buttons, and no recovery request.
      expect(workspaceCards().elements()).toHaveLength(0);
      for (const name of ["Recreate worktree", "Continue in Local", "Try again"])
        expect(page.getByRole("button", { name, exact: true }).elements()).toHaveLength(0);
      expect(recoverRequests()).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("labels an archived thread's missing worktree as removed", async () => {
    const mounted = await mountMissingWorktree(true);
    try {
      await expect
        .element(page.getByText("Worktree removed", { exact: true }))
        .toHaveAttribute(
          "title",
          "This thread's worktree was removed. Unarchive the thread and send a message to restore it.",
        );
    } finally {
      await mounted.cleanup();
    }
  });

  it("asks once, in the composer, when only the user can decide where the thread continues", async () => {
    const mounted = await mountMissingWorktree(false, { workspace: branchInUse });
    try {
      await expect.element(workspaceCards()).toHaveTextContent(branchInUse.message);
      // The card is the only workspace surface, and its buttons are the server's actions.
      expect(workspaceCards().elements()).toHaveLength(1);
      expect(
        [...workspaceCards().element().querySelectorAll("button")].map((button) =>
          button.textContent?.trim(),
        ),
      ).toEqual(["Continue there", "New worktree"]);
      await workspaceCards().getByRole("button", { name: "New worktree" }).click();
      await vi.waitFor(() =>
        expect(recoverRequests().at(-1)).toMatchObject({
          threadId: THREAD_ID,
          action: "newWorktree",
        }),
      );
      // The status the queue reports afterwards needs nothing, so the card goes away.
      await vi.waitFor(() => expect(workspaceCards().elements()).toHaveLength(0));
    } finally {
      await mounted.cleanup();
    }
  });

  it("holds the workspace actions while the session is running", async () => {
    const mounted = await mountMissingWorktree(false, {
      workspace: branchInUse,
      sessionStatus: "running",
    });
    try {
      await expect
        .element(workspaceCards().getByRole("button", { name: "Continue there" }))
        .toBeDisabled();
      await expect
        .element(workspaceCards().getByRole("button", { name: "New worktree" }))
        .toBeDisabled();
      await expect
        .element(workspaceCards().getByText("Available after the current turn finishes."))
        .toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("reports a failed recovery on the card and stays ready for another try", async () => {
    const mounted = await mountMissingWorktree(false, {
      workspace: {
        kind: "attention",
        reason: "restore_failed",
        message: "The worktree could not be restored.",
        actions: ["retry", "useProjectFolder"],
      },
      recover: () => ({ type: "error", message: "Branch fix/gone is locked." }),
    });
    try {
      const retry = workspaceCards().getByRole("button", { name: "Try again" });
      await retry.click();
      await vi.waitFor(() => expect(recoverRequests().at(-1)).toMatchObject({ action: "restore" }));
      await expect
        .element(workspaceCards().getByRole("alert"))
        .toHaveTextContent("Branch fix/gone is locked.");
      await expect.element(retry).toBeEnabled();
      await expect
        .element(workspaceCards().getByRole("button", { name: "Continue in Local" }))
        .toBeEnabled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("cancels background file-change reads when the thread unmounts without an unhandled rejection", async () => {
    persistAppSettings({ showFileChangeDiffsInline: true });
    const response = createDeferred<WsRequestResolution>();
    const unhandled: unknown[] = [];
    const onRejection = (event: PromiseRejectionEvent) => unhandled.push(event.reason);
    window.addEventListener("unhandledrejection", onRejection);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-pending-file-changes" as MessageId,
        targetText: "Pending file changes",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.getThreadFileChanges ? response.promise : null;
      },
    });
    const queryClient = mounted.router.options.context.queryClient;
    const queryKey = orchestrationQueryKeys.threadFileChanges(THREAD_ID);
    try {
      await waitForComposerEditor();
      await vi.waitFor(() => {
        expect(
          wsRequests.some((body) => body._tag === ORCHESTRATION_WS_METHODS.getThreadFileChanges),
        ).toBe(true);
        expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe("fetching");
      });
    } finally {
      await mounted.cleanup();
      response.resolve({ type: "result", result: createThreadFileChangesResult(THREAD_ID, []) });
      await new Promise((resolve) => setTimeout(resolve, 50));
      window.removeEventListener("unhandledrejection", onRejection);
    }
    expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe("idle");
    expect(unhandled).toEqual([]);
  });

  it("renders a startup thread skeleton for deep links until the snapshot resolves", async () => {
    const targetText = "deep link startup content";
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-deep-link-startup" as MessageId,
      targetText,
      fillerPairCount: 1,
      targetPairIndex: 0,
    });
    const startupResponse = createDeferred<WsRequestResolution>();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.getStartupSnapshot) {
            return startupResponse.promise;
          }
          return null;
        };
      },
    });

    try {
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="startup-thread-skeleton"]'),
        "Startup thread skeleton should render before the deep-linked thread hydrates.",
      );
      expect(document.body.textContent).not.toContain(targetText);

      startupResponse.resolve({
        type: "result",
        result: {
          snapshot,
          threadTailDetails: createThreadTailDetailsResult(THREAD_ID),
        },
      });

      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="startup-thread-skeleton"]')).toBeNull();
        expect(document.body.textContent).toContain(targetText);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders startup-bundled history without a follow-up thread-details RPC", async () => {
    const targetText = "startup bundled history";
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-startup-bundle" as MessageId,
        targetText,
        fillerPairCount: 2,
        targetPairIndex: 0,
      }),
    });

    try {
      await expect.element(page.getByText(targetText)).toBeInTheDocument();
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.getStartupSnapshot &&
            request.detailThreadId === THREAD_ID,
        ),
      ).toBe(true);
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.getThreadTailDetails &&
            request.threadId === THREAD_ID,
        ),
      ).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("starts each chat's work log on the persisted mode and every category", async () => {
    persistAppSettings({ workLogMode: "diagnostics" });
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-hook-worklog" as MessageId,
      targetText: "hook-heavy worklog",
      fillerPairCount: 2,
      targetPairIndex: 1,
    });
    const snapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        thread.id !== THREAD_ID
          ? thread
          : {
              ...thread,
              activities: [
                createThreadActivity({
                  id: "activity-hook-success",
                  createdAt: isoAt(100),
                  kind: "hook.completed",
                  summary: "Successful hook row",
                  tone: "info",
                  payload: {
                    hookId: "hook-success",
                    hookEvent: "postToolUse",
                    rawStatus: "completed",
                  },
                }),
                createThreadActivity({
                  id: "activity-tool-row",
                  createdAt: isoAt(101),
                  kind: "tool.completed",
                  summary: "Read file tool",
                  payload: {
                    itemType: "dynamic_tool_call",
                    providerItemId: "read-tool-1",
                  },
                }),
                createThreadActivity({
                  id: "activity-hook-blocked",
                  createdAt: isoAt(102),
                  kind: "hook.completed",
                  summary: "Blocked hook row",
                  tone: "error",
                  payload: {
                    hookId: "hook-blocked",
                    hookEvent: "preToolUse",
                    rawStatus: "blocked",
                  },
                }),
              ],
            },
      ),
    };
    const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });

    try {
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Successful hook row");
        expect(document.body.textContent).toContain("Blocked hook row");
        // Each chat's filter starts on every category; the chat can narrow its own.
        const pressed = document.querySelector('[data-slot="work-log-filter"] [data-pressed]');
        expect(pressed?.textContent).toBe("All");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("leaves Alt+arrows to text fields and jumps between work log issues elsewhere", async () => {
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-issue-keys" as MessageId,
      targetText: "issue keys",
      fillerPairCount: 2,
      targetPairIndex: 1,
    });
    const snapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        thread.id !== THREAD_ID
          ? thread
          : {
              ...thread,
              activities: [
                createThreadActivity({
                  id: "activity-issue-key-failure",
                  createdAt: isoAt(100),
                  kind: "runtime.error",
                  summary: "Issue key failure",
                  tone: "error",
                  payload: { message: "Stream closed" },
                }),
              ],
            },
      ),
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (next) => {
        next.serverConfig = { ...next.serverConfig, keybindings: DEFAULT_RESOLVED_KEYBINDINGS };
      },
    });
    const altArrowUp = (target: Element) => {
      const event = new KeyboardEvent("keydown", {
        key: "ArrowUp",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    try {
      const editor = await waitForComposerEditor();
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Issue key failure");
      });
      editor.focus();
      // In the composer, Option+Up keeps moving the caret.
      expect(altArrowUp(editor)).toBe(false);
      editor.blur();
      const timeline = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
        "Timeline missing",
      );
      expect(altArrowUp(timeline)).toBe(true);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the loading skeleton visible until the first chat message arrives", async () => {
    const hiddenPlanTitle = "Hidden startup plan";
    const hiddenWorkSummary = "Hidden startup worklog";
    const firstMessageText = "first loaded chat message";
    const tailResponse = createDeferred<WsRequestResolution>();
    const startupSnapshot = (() => {
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-thread-load-placeholder" as MessageId,
        targetText: "placeholder",
        fillerPairCount: 0,
      });
      const thread = baseSnapshot.threads[0];
      if (!thread) {
        throw new Error("Expected the startup snapshot to include the active thread.");
      }
      return {
        ...baseSnapshot,
        threads: [
          Object.assign({}, thread, {
            proposedPlans: [
              {
                id: "plan-thread-load-placeholder",
                turnId: null,
                planMarkdown: `# ${hiddenPlanTitle}\n\nThis should stay hidden until the first message arrives.`,
                implementedAt: null,
                implementationThreadId: null,
                createdAt: isoAt(1),
                updatedAt: isoAt(2),
              },
            ],
            activities: [
              createThreadActivity({
                id: "activity-thread-load-placeholder",
                createdAt: isoAt(3),
                kind: "tool.completed",
                summary: hiddenWorkSummary,
                payload: {
                  itemType: "file_change",
                  changedFiles: ["apps/web/src/components/ChatView.tsx"],
                },
              }),
            ],
          }),
        ],
      };
    })();

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: startupSnapshot,
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.getStartupSnapshot) {
            return {
              type: "result",
              result: {
                snapshot: nextFixture.snapshot,
                threadTailDetails: null,
              },
            };
          }
          if (body._tag === ORCHESTRATION_WS_METHODS.getThreadTailDetails) {
            return tailResponse.promise;
          }
          return null;
        };
      },
    });

    try {
      await vi.waitFor(() => {
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.getThreadTailDetails &&
              request.threadId === THREAD_ID,
          ),
        ).toBe(true);

        const thread = useStore.getState().threads.find((entry) => entry.id === THREAD_ID);
        expect(thread?.detailsLoaded).toBe(false);
        expect(thread?.messages).toEqual([]);
        expect(thread?.proposedPlans).toHaveLength(1);
        expect(thread?.activities).toHaveLength(1);
      });

      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Loading thread details...");
      });
      expect(document.body.textContent).not.toContain(hiddenPlanTitle);
      expect(document.body.textContent).not.toContain(hiddenWorkSummary);
      expect(document.body.textContent).not.toContain("Send a message to start the conversation.");
      const timeline = document.querySelector('[data-slot="messages-scroll-container"]');
      expect(timeline).not.toBeNull();
      const editor = page.getByRole("textbox", { name: "Message", exact: true });
      await editor.fill("Draft while messages load");
      const send = page.getByRole("button", { name: /send message/i });
      await expect.element(send).toBeDisabled();

      fixture.snapshot = {
        ...fixture.snapshot,
        snapshotSequence: 2,
        threads: fixture.snapshot.threads.map((thread) =>
          thread.id !== THREAD_ID
            ? thread
            : {
                ...thread,
                messages: [
                  createAssistantMessage({
                    id: "msg-assistant-thread-load-placeholder" as MessageId,
                    text: firstMessageText,
                    offsetSeconds: 10,
                  }),
                ],
                lastInteractionAt: isoAt(10),
                updatedAt: isoAt(10),
              },
        ),
      };
      tailResponse.resolve({
        type: "result",
        result: createThreadTailDetailsResult(THREAD_ID),
      });

      await vi.waitFor(() => {
        expect(document.body.textContent).toContain(firstMessageText);
        expect(document.body.textContent).toContain(hiddenPlanTitle);
        expect(document.body.textContent).toContain(hiddenWorkSummary);
        expect(document.body.textContent).not.toContain("Loading thread details...");
      });
      expect(document.querySelector('[data-slot="messages-scroll-container"]')).toBe(timeline);
      await expect.element(send).toBeEnabled();
    } finally {
      await mounted.cleanup();
    }
  });

  // Regression: rich assistant rows (reasoning + changed-files preview) used
  // to require a dedicated non-virtualized region because the virtualizer
  // mis-estimated their heights. LegendList measures rows itself, so we now
  // only assert that adjacent rows don't overlap.
  it("keeps rich assistant rows from overlapping the next row", async () => {
    persistAppSettings({ showReasoningExpanded: true });
    const snapshot = createSnapshotWithRichAssistantTarget();
    const targetMessageId = "msg-assistant-rich-target" as MessageId;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
    });

    try {
      const measurement = await mounted.measureTimelineRow({
        rowSelector: `[data-message-id="${targetMessageId}"][data-message-role="assistant"]`,
        nextRowSelector: '[data-message-id="msg-user-21"][data-message-role="user"]',
        scrollToTop: false,
      });

      expect(measurement.measuredRowHeightPx).toBeGreaterThan(0);
      expect(
        measurement.nextRowTopPx,
        "Unable to measure the row after the rich assistant row.",
      ).not.toBeNull();
      expect(measurement.nextRowTopPx!).toBeGreaterThanOrEqual(measurement.rowBottomPx - 1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps nested work-group rows from overlapping the next row", async () => {
    // The target group sits in a finished turn; measure it expanded.
    persistAppSettings({ collapseCompletedWorkLogs: false });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithNestedWorkGroupTarget(),
    });

    try {
      const measurement = await mounted.measureTimelineRow({
        rowSelector: '[data-timeline-row-id="activity-subagent-target"]',
        nextRowSelector: '[data-message-id="msg-user-21"][data-message-role="user"]',
        // The activities are placed near the end of the timeline so
        // initialScrollAtEnd renders them on first paint — no scroll-up dance
        // needed. That dance is the source of the cross-test flake this
        // targeted arrangement sidesteps.
        scrollToTop: false,
      });

      expect(
        measurement.nextRowTopPx,
        "Unable to measure the row after the work-group row.",
      ).not.toBeNull();
      expect(measurement.nextRowTopPx!).toBeGreaterThanOrEqual(measurement.rowBottomPx - 1);
      expect(measurement.measuredRowHeightPx).toBeGreaterThan(220);
    } finally {
      await mounted.cleanup();
    }
  });

  it("refreshes completed command transcripts when late output arrives through a domain event", async () => {
    persistAppSettings({
      showAgentCommandTranscripts: true,
      alwaysExpandAgentCommandTranscripts: true,
      showReasoningExpanded: true,
    });
    let connectedClient: TestWsClient | null = null;
    // Place the command row AFTER every filler message (createSnapshotForTargetUser
    // produces 22 user+assistant pairs with the last assistant at isoAt(129)) so
    // LegendList's initialScrollAtEnd keeps the row inside the rendered window.
    // Earlier timestamps put the row above the viewport, which virtualizes it out.
    const initialExecution = createCommandExecution({
      id: "command-late-output" as OrchestrationCommandExecution["id"],
      command: "/bin/zsh -lc 'pwd'",
      output: "",
      startedAt: isoAt(200),
      completedAt: isoAt(201),
      updatedAt: isoAt(201),
      startedSequence: 1,
      lastUpdatedSequence: 2,
    });
    const commandRowSelector =
      '[data-timeline-row-id="command-late-output"][data-timeline-row-kind="command"]';
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-late-output" as MessageId,
          targetText: "show command transcripts",
        }),
        snapshotSequence: initialExecution.lastUpdatedSequence,
      },
      configureFixture: (nextFixture) => {
        nextFixture.threadCommandExecutionsByThreadId[THREAD_ID] =
          createThreadCommandExecutionsResult(THREAD_ID, [initialExecution]);
        nextFixture.resolveWsRequest = (_body, client) => {
          connectedClient = client;
          return null;
        };
      },
    });

    try {
      const row = await waitForElement(
        () => document.querySelector<HTMLElement>(commandRowSelector),
        "Unable to find the command transcript row.",
      );
      await vi.waitFor(() => {
        expect(row.textContent).toContain("(no output)");
      });
      await vi.waitFor(() => {
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.getThreadCommandExecution &&
              request.commandExecutionId === initialExecution.id,
          ),
        ).toBe(true);
      });

      fixture.threadCommandExecutionsByThreadId[THREAD_ID] = createThreadCommandExecutionsResult(
        THREAD_ID,
        [
          createCommandExecution({
            ...initialExecution,
            output: "/repo/project\n",
            updatedAt: isoAt(202),
            lastUpdatedSequence: 3,
          }),
        ],
      );

      const domainEvent = {
        sequence: 3,
        eventId: EventId.makeUnsafe("event-command-late-output"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(202),
        commandId: CommandId.makeUnsafe("cmd-command-late-output"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.command-execution-output-appended",
        payload: {
          threadId: THREAD_ID,
          commandExecutionId: initialExecution.id,
          chunk: "/repo/project\n",
          updatedAt: isoAt(202),
        },
      } satisfies Extract<OrchestrationEvent, { type: "thread.command-execution-output-appended" }>;

      await vi.waitFor(() => {
        expect(connectedClient).not.toBeNull();
      });
      if (connectedClient === null) {
        throw new Error("Expected the test WebSocket client to be connected.");
      }
      const activeClient: TestWsClient = connectedClient;
      activeClient.send(
        JSON.stringify({
          type: "push",
          sequence: 2,
          channel: ORCHESTRATION_WS_CHANNELS.domainEvent,
          data: domainEvent,
        }),
      );

      await vi.waitFor(() => {
        const refreshedRow = document.querySelector<HTMLElement>(commandRowSelector);
        expect(refreshedRow?.textContent).toContain("/repo/project");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("enables the reverted prompt panel once the draft is read after a revert lands", async () => {
    let connectedClient: TestWsClient | null = null;
    let revertLanded = false;
    const operationId = CommandId.makeUnsafe("rewind-op-landed");
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-revert-landed" as MessageId,
      targetText: "revert me",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...baseSnapshot,
        snapshotSequence: 1,
        threads: baseSnapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? { ...thread, rewindDrafts: [] } : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body, client) => {
          connectedClient = client;
          if (body._tag !== ORCHESTRATION_WS_METHODS.getRewindDrafts) return null;
          return {
            type: "result",
            result: {
              threadId: THREAD_ID,
              drafts: revertLanded
                ? [
                    {
                      operationId,
                      targetMessageId: "msg-user-revert-landed",
                      restoreFiles: false,
                      error: null,
                      text: "revert me, but better",
                      attachments: [],
                      state: "completed",
                    },
                  ]
                : [],
            },
          };
        };
      },
    });

    try {
      await vi.waitFor(() => {
        expect(connectedClient).not.toBeNull();
      });
      if (connectedClient === null) {
        throw new Error("Expected the test WebSocket client to be connected.");
      }
      const activeClient: TestWsClient = connectedClient;
      revertLanded = true;
      activeClient.send(
        JSON.stringify({
          type: "push",
          sequence: 2,
          channel: ORCHESTRATION_WS_CHANNELS.domainEvent,
          data: {
            sequence: 2,
            eventId: EventId.makeUnsafe("event-revert-landed"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            occurredAt: isoAt(300),
            commandId: CommandId.makeUnsafe("cmd-revert-landed"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.reverted",
            payload: { threadId: THREAD_ID, operationId, turnCount: 999 },
          } satisfies Extract<OrchestrationEvent, { type: "thread.reverted" }>,
        }),
      );

      const editButton = await waitForElement(
        () =>
          Array.from(
            document.querySelectorAll<HTMLButtonElement>('[data-slot="rewind-draft-panel"] button'),
          ).find((button) => button.textContent?.trim() === "Edit in composer") ?? null,
        "Unable to find the reverted prompt panel.",
      );
      await vi.waitFor(() => {
        expect(editButton.disabled).toBe(false);
      });
      expect(document.querySelector('[data-slot="rewind-draft-panel"]')?.textContent).toContain(
        "revert me, but better",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("warms an unloaded background thread when a live assistant event arrives after startup", async () => {
    const backgroundThreadIds = Array.from({ length: 10 }, (_, index) =>
      ThreadId.makeUnsafe(`thread-background-live-${index}`),
    );
    const targetThreadId = backgroundThreadIds.at(-1)!;
    let snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-background-live-target" as MessageId,
      targetText: "keep background threads current",
      fillerPairCount: 2,
      targetPairIndex: 0,
    });

    snapshot = backgroundThreadIds.reduce(
      (currentSnapshot, threadId) => addThreadToSnapshot(currentSnapshot, threadId),
      snapshot,
    );
    snapshot = {
      ...snapshot,
      snapshotSequence: 1,
      threads: snapshot.threads.map((thread, index) =>
        index === 0
          ? thread
          : {
              ...thread,
              title: `Background thread ${index}`,
              lastInteractionAt: isoAt(300 - index),
              updatedAt: isoAt(300 - index),
            },
      ),
    };

    let connectedClient: TestWsClient | null = null;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (_body, client) => {
          connectedClient = client;
          return null;
        };
      },
    });

    try {
      await vi.waitFor(() => {
        const thread = useStore.getState().threads.find((entry) => entry.id === targetThreadId);
        expect(thread).toBeTruthy();
        expect(thread?.detailsLoaded).toBe(false);
        expect(thread?.messages).toEqual([]);
      });

      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.getThreadTailDetails &&
            request.threadId === targetThreadId,
        ),
      ).toBe(false);

      fixture.snapshot = {
        ...fixture.snapshot,
        snapshotSequence: 2,
        threads: fixture.snapshot.threads.map((thread) =>
          thread.id !== targetThreadId
            ? thread
            : {
                ...thread,
                messages: [
                  createAssistantMessage({
                    id: "msg-assistant-background-live" as MessageId,
                    text: "background live delta",
                    offsetSeconds: 240,
                    streaming: true,
                  }),
                ],
                lastInteractionAt: isoAt(240),
                updatedAt: isoAt(240),
              },
        ),
      };

      await vi.waitFor(() => {
        expect(connectedClient).not.toBeNull();
      });
      if (connectedClient === null) {
        throw new Error("Expected the test WebSocket client to be connected.");
      }
      const client = connectedClient as TestWsClient;

      client.send(
        JSON.stringify({
          type: "push",
          sequence: 2,
          channel: ORCHESTRATION_WS_CHANNELS.domainEvent,
          data: {
            sequence: 2,
            eventId: EventId.makeUnsafe("event-background-live-message"),
            aggregateKind: "thread",
            aggregateId: targetThreadId,
            occurredAt: isoAt(240),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.message-sent",
            payload: {
              threadId: targetThreadId,
              messageId: "msg-assistant-background-live" as MessageId,
              role: "assistant",
              text: "background live delta",
              reasoningText: undefined,
              attachments: undefined,
              turnId: TurnId.makeUnsafe("turn-background-live"),
              streaming: true,
              createdAt: isoAt(240),
              updatedAt: isoAt(241),
            },
          } satisfies Extract<OrchestrationEvent, { type: "thread.message-sent" }>,
        }),
      );

      await vi.waitFor(() => {
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.getThreadTailDetails &&
              request.threadId === targetThreadId,
          ),
        ).toBe(true);

        const thread = useStore.getState().threads.find((entry) => entry.id === targetThreadId);
        expect(thread?.detailsLoaded).toBe(true);
        expect(thread?.messages.map((message) => message.text)).toEqual(["background live delta"]);
        expect(thread?.messages[0]?.streaming).toBe(true);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers a project picker in the header and composer only for unsent drafts", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });
    const draft = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
    });
    try {
      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-project-picker="crumb"]')).not.toBeNull();
          expect(document.querySelector('[data-project-picker="chip"]')).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
      // Fan-out holds the promotion lock without setting pendingTurnDispatch.
      const store = useComposerDraftStore.getState();
      store.setDraftThreadContext(THREAD_ID, { promoting: true });
      await vi.waitFor(() => expect(document.querySelector("[data-project-picker]")).toBeNull());
      store.setDraftThreadContext(THREAD_ID, { promoting: false });
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-project-picker]")).toHaveLength(2),
      );
    } finally {
      await draft.cleanup();
    }

    useComposerDraftStore.setState({
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
    const sent = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-picker-target" as MessageId,
        targetText: "already sent",
      }),
    });
    try {
      await vi.waitFor(
        () => {
          expect(document.querySelector('[aria-label^="Project actions for"]')).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(document.querySelector("[data-project-picker]")).toBeNull();
    } finally {
      await sent.cleanup();
    }
  });

  it("opens the project cwd for draft threads without a worktree path", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode"],
        };
      },
    });

    try {
      const openButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "Open",
          ) as HTMLButtonElement | null,
        "Unable to find Open button.",
      );
      openButton.click();

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.shellOpenInEditor,
          );
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.shellOpenInEditor,
            cwd: "/repo/project",
            editor: "vscode",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("lists project files for draft threads before the first message is sent", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
    });

    try {
      await page.getByRole("button", { name: "Toggle workspace files" }).click();

      await vi.waitFor(
        () => {
          expect(
            wsRequests.some(
              (request) =>
                request._tag === WS_METHODS.projectsListDirectory &&
                request.cwd === "/repo/project",
            ),
          ).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );

      await waitForElement(
        () =>
          Array.from(document.querySelectorAll("p")).find(
            (element) =>
              element.textContent === "Project" &&
              element.nextElementSibling?.textContent?.includes("2 files"),
          ) ?? null,
        "Unable to find project file browser header.",
      );
      expect(document.body.textContent).not.toContain(
        "Workspace files are unavailable for this thread.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  describe("file reference previews", () => {
    it.each(["/tmp/screenshot.png", "/tmp/report.pdf"])(
      "keeps the editor/viewer handoff for external media %s",
      async (filePath) => {
        const base = createSnapshotForTargetUser({
          targetMessageId: "msg-media" as MessageId,
          targetText: "Open media",
          fillerPairCount: 1,
          targetPairIndex: 0,
        });
        const snapshot = {
          ...base,
          threads: base.threads.map((thread) => ({
            ...thread,
            messages: [
              createAssistantMessage({
                id: "msg-media-ref" as MessageId,
                text: `[media](${filePath})`,
                offsetSeconds: 1,
              }),
            ],
          })),
        };
        const mounted = await mountChatView({
          viewport: { name: "wide", width: 1600, height: 1000 },
          snapshot,
          configureFixture(next) {
            next.serverConfig = { ...next.serverConfig, availableEditors: ["vscode"] };
          },
        });
        try {
          await page.getByRole("link", { name: filePath.split("/").at(-1)!, exact: true }).click();
          await expect
            .poll(() => wsRequests.find((body) => body._tag === WS_METHODS.shellOpenInEditor))
            .toMatchObject({ cwd: filePath, editor: "vscode" });
          expect(wsRequests.some((body) => body._tag === WS_METHODS.projectsReadFile)).toBe(false);
        } finally {
          await mounted.cleanup();
        }
      },
    );

    it("resolves a legacy absolute reference to its persisted non-UUID attachment before external fallback", async () => {
      const base = createSnapshotForTargetUser({
        targetMessageId: "msg-legacy" as MessageId,
        targetText: "Open attachment",
        fillerPairCount: 1,
        targetPairIndex: 0,
      });
      const snapshot = {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          messages: [
            {
              ...createUserMessage({
                id: "msg-legacy-upload" as MessageId,
                text: "saved attachment",
                offsetSeconds: 0,
              }),
              attachments: [
                {
                  type: "image" as const,
                  id: "screenshot.png",
                  name: "screenshot.png",
                  mimeType: "image/png",
                  sizeBytes: 128,
                  sourceUrl: "/attachments/screenshot.png",
                  previewUrl: "/attachments/screenshot.png",
                },
              ],
            },
            createAssistantMessage({
              id: "msg-legacy-ref" as MessageId,
              text: "[saved screenshot](/old-profile/attachments/screenshot.png)",
              offsetSeconds: 1,
            }),
          ],
        })),
      };
      const mounted = await mountChatView({
        viewport: { name: "wide", width: 1600, height: 1000 },
        snapshot,
        configureFixture(next) {
          next.resolveWsRequest = (body) =>
            body._tag === WS_METHODS.projectsIssueAssetUrl
              ? {
                  type: "result",
                  result: [
                    {
                      relativePath: "screenshot.png",
                      url: "/attachments/screenshot.png",
                      expiresAt: "2099-01-01T00:00:00Z",
                    },
                  ],
                }
              : undefined;
        },
      });
      try {
        await page.getByRole("link", { name: "screenshot.png", exact: true }).click();
        await expect.element(page.getByRole("dialog")).toBeVisible();
        await expect
          .poll(() => wsRequests.find((body) => body._tag === WS_METHODS.projectsIssueAssetUrl))
          .toMatchObject({
            identity: { kind: "attachments" },
            files: [{ relativePath: "screenshot.png", grant: "file" }],
          });
        expect(wsRequests.some((body) => body._tag === WS_METHODS.projectsReadFile)).toBe(false);
        expect(wsRequests.some((body) => body._tag === WS_METHODS.shellOpenInEditor)).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });
    it("reports editor failures when panel previews are disabled", async () => {
      persistAppSettings({ openFileLinksInPanel: false });
      const base = createSnapshotForTargetUser({
        targetMessageId: "msg-editor-fallback" as MessageId,
        targetText: "Open the export",
        fillerPairCount: 1,
        targetPairIndex: 0,
      });
      const snapshot = {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          messages: [
            createAssistantMessage({
              id: "msg-editor-reference" as MessageId,
              text: "[report.json](/tmp/export/report.json)",
              offsetSeconds: 1,
            }),
          ],
        })),
      };
      const mounted = await mountChatView({
        viewport: { name: "wide", width: 1600, height: 1000 },
        snapshot,
        configureFixture: (next) => {
          next.serverConfig = { ...next.serverConfig, availableEditors: ["vscode"] };
          next.resolveWsRequest = (body) =>
            body._tag === WS_METHODS.shellOpenInEditor
              ? { type: "error", message: "Editor launch failed" }
              : undefined;
        },
      });
      try {
        await page.getByRole("link", { name: "report.json", exact: true }).click();
        await expect
          .element(page.getByText("/tmp/export/report.json: Editor launch failed", { exact: true }))
          .toBeVisible();
        expect(wsRequests.some((body) => body._tag === WS_METHODS.projectsReadFile)).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it.each([
      {
        name: "external JSON",
        filePath: "/tmp/natura-imagens-categorias/imagens.json",
        cwd: "/tmp/natura-imagens-categorias",
        relativePath: "imagens.json",
        error: null,
      },
      {
        name: "workspace JSON",
        filePath: "agente/skills/discovery.json",
        cwd: "/repo/project",
        relativePath: "agente/skills/discovery.json",
        error: null,
      },
      {
        name: "missing external file",
        filePath: "/tmp/export/missing.json",
        cwd: "/tmp/export",
        relativePath: "missing.json",
        error: "File not found: missing.json",
      },
      {
        name: "unreadable external file",
        filePath: "/tmp/export/private.json",
        cwd: "/tmp/export",
        relativePath: "private.json",
        error: "Failed to read file: Permission denied",
      },
    ])(
      "opens $name in the right panel with content or a visible error",
      async ({ filePath, cwd, relativePath, error }) => {
        const baseSnapshot = createSnapshotForTargetUser({
          targetMessageId: "msg-file-reference" as MessageId,
          targetText: "Save the image metadata",
          fillerPairCount: 1,
          targetPairIndex: 0,
        });
        const snapshot = {
          ...baseSnapshot,
          threads: baseSnapshot.threads.map((thread) => ({
            ...thread,
            messages: [
              createAssistantMessage({
                id: "msg-assistant-reference" as MessageId,
                text: `Saved the [links and dimensions of the eight images](${filePath}).`,
                offsetSeconds: 1,
              }),
            ],
          })),
        };
        const mounted = await mountChatView({
          viewport: { name: "wide", width: 1600, height: 1000 },
          snapshot,
          configureFixture: (next) => {
            next.resolveWsRequest = (body) => {
              if (body._tag !== WS_METHODS.projectsReadFile) return;
              return error
                ? { type: "error", message: error }
                : {
                    type: "result",
                    result: {
                      relativePath,
                      contents: '{"previewRegression":8}',
                      byteLength: 23,
                      truncated: false,
                      contentSha256: "preview-hash",
                    },
                  };
            };
          },
        });
        try {
          await page.getByRole("link", { name: filePath.split("/").at(-1)!, exact: true }).click();
          await expect
            .poll(() => wsRequests.find((body) => body._tag === WS_METHODS.projectsReadFile))
            .toMatchObject({ cwd, relativePath });
          await expect
            .poll(
              () =>
                selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID)
                  .activeSurfaceId,
            )
            .toBe(`file:${filePath}`);
          if (error) {
            await expect.element(page.getByRole("alert").filter({ hasText: error })).toBeVisible();
            await expect
              .element(page.getByRole("button", { name: "Retry", exact: true }))
              .toBeVisible();
          } else {
            await expect
              .poll(() => {
                const surface = document.querySelector(".file-view-surface");
                return [
                  surface?.textContent,
                  ...Array.from(surface?.querySelectorAll("*") ?? []).map(
                    (node) => node.shadowRoot?.textContent,
                  ),
                ].join(" ");
              })
              .toContain("previewRegression");
            if (filePath.startsWith("/tmp/")) {
              await expect
                .element(page.getByRole("button", { name: "Edit file", exact: true }))
                .toBeDisabled();
              await expect
                .element(page.getByText("Read-only preview", { exact: true }))
                .toBeVisible();
            }
          }
          expect(wsRequests.some((body) => body._tag === WS_METHODS.shellOpenInEditor)).toBe(false);
        } finally {
          await mounted.cleanup();
        }
      },
    );
  });

  describe("header Diff toggle", () => {
    const WIDE_VIEWPORT: ViewportSpec = { name: "wide", width: 1_600, height: 1_000 };
    const rightPanel = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID);

    async function mountWithBranchRangeDiff(configureFixture?: (fixture: TestFixture) => void) {
      const mounted = await mountChatView({
        viewport: WIDE_VIEWPORT,
        configureFixture: (fixture) => configureFixture?.(fixture),
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-diff-toggle" as MessageId,
          targetText: "diff toggle",
        }),
      });
      await mounted.router.navigate({
        to: "/$threadId",
        params: { threadId: THREAD_ID },
        search: { diff: "1", diffScope: "branch-range", diffBaseRef: "main" },
      });
      await vi.waitFor(() => expect(rightPanel().activeSurfaceId).toBe("diff"), {
        timeout: 8_000,
        interval: 16,
      });
      return mounted;
    }

    it("keeps text editing in real diff search while allowing app navigation shortcuts", async () => {
      const mounted = await mountWithBranchRangeDiff((fixture) => {
        fixture.serverConfig = {
          ...fixture.serverConfig,
          keybindings: [
            createModKeybinding("chat.find", "f"),
            createModKeybinding("commandPalette.toggle", "k"),
          ],
        };
        fixture.resolveWsRequest = (body) =>
          body._tag === WS_METHODS.reviewPreviewDiff
            ? {
                type: "result",
                result: {
                  kind: "success",
                  source: { kind: "branch-range" },
                  baseRef: "main",
                  baseCommit: null,
                  headCommit: null,
                  diffHash: "find-regression",
                  truncated: false,
                  truncationReason: null,
                  patch:
                    "diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-before\n+needle\n",
                },
              }
            : null;
      });
      try {
        const root = await waitForElement(
          () => document.querySelector<HTMLElement>(".diff-render-surface"),
          "The actual diff viewer should mount beside ChatView.",
        );
        const shortcut = (key: string) =>
          new KeyboardEvent("keydown", {
            key,
            metaKey: /Mac/.test(navigator.platform),
            ctrlKey: !/Mac/.test(navigator.platform),
            bubbles: true,
            composed: true,
            cancelable: true,
          });
        root.focus();
        root.dispatchEvent(shortcut("f"));
        const search = page.getByPlaceholder("Search", { exact: true });
        await search.fill("needle");
        expect(document.querySelector('input[aria-label="Find in thread"]')).toBeNull();
        search.element().dispatchEvent(shortcut("f"));
        await expect.poll(() => search.element().matches(":focus")).toBe(true);
        search.element().dispatchEvent(shortcut("k"));
        await expect.poll(() => useCommandPaletteStore.getState().open).toBe(true);
        useCommandPaletteStore.getState().setOpen(false);
        await search.fill("needle");
        await userEvent.keyboard("{Escape}");
        const composer = await waitForComposerEditor();
        await page.getByTestId("composer-editor").click();
        composer.dispatchEvent(shortcut("f"));
        await expect.element(page.getByRole("textbox", { name: "Find in thread" })).toBeVisible();
      } finally {
        await mounted.cleanup();
      }
    });

    it("brings a background Diff to front without resetting its scope", async () => {
      const mounted = await mountWithBranchRangeDiff();

      try {
        useRightPanelStore.getState().open(THREAD_ID, "agents");
        await page
          .getByRole("button", { name: "Toggle diff panel, open in background", exact: true })
          .click();

        await vi.waitFor(
          () => {
            expect(rightPanel().activeSurfaceId).toBe("diff");
            expect(mounted.router.state.location.search).toMatchObject({
              diff: "1",
              diffScope: "branch-range",
              diffBaseRef: "main",
            });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("brings Diff in front of an open file tab and clears the file view", async () => {
      const mounted = await mountWithBranchRangeDiff();

      try {
        await mounted.router.navigate({
          to: "/$threadId",
          params: { threadId: THREAD_ID },
          search: (previous) => ({ ...previous, fileViewPath: "README.md" }),
        });
        await vi.waitFor(() => expect(rightPanel().activeSurfaceId).toBe("file:README.md"), {
          timeout: 8_000,
          interval: 16,
        });

        // DOM click: the file panel keeps settling its layout, which fails pointer stability checks.
        (
          await waitForElement(
            () =>
              document.querySelector<HTMLButtonElement>(
                '[aria-label="Toggle diff panel, open in background"]',
              ),
            "Unable to find the background Diff toggle.",
          )
        ).click();

        await vi.waitFor(
          () => {
            expect(rightPanel().activeSurfaceId).toBe("diff");
            const search = mounted.router.state.location.search as Record<string, unknown>;
            expect(search.fileViewPath).toBeUndefined();
            expect(search).toMatchObject({ diff: "1", diffScope: "branch-range" });
          },
          { timeout: 8_000, interval: 16 },
        );
        // The route sync must not pull the file tab back in front afterwards.
        await waitForLayout();
        expect(rightPanel().activeSurfaceId).toBe("diff");
      } finally {
        await mounted.cleanup();
      }
    });
  });

  it("opens the project cwd with VS Code Insiders when it is the only available editor", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode-insiders"],
        };
      },
    });

    try {
      const openButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "Open",
          ) as HTMLButtonElement | null,
        "Unable to find Open button.",
      );
      await vi.waitFor(() => {
        expect(openButton.disabled).toBe(false);
      });
      openButton.click();

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.shellOpenInEditor,
          );
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.shellOpenInEditor,
            cwd: "/repo/project",
            editor: "vscode-insiders",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("filters the open picker menu and opens VSCodium from the menu", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode-insiders", "vscodium"],
        };
      },
    });

    try {
      const menuButton = await waitForElement(
        () => document.querySelector('button[aria-label="Copy options"]'),
        "Unable to find Open picker button.",
      );
      (menuButton as HTMLButtonElement).click();

      await waitForElement(
        () =>
          Array.from(document.querySelectorAll('[data-slot="menu-item"]')).find((item) =>
            item.textContent?.includes("VS Code Insiders"),
          ) ?? null,
        "Unable to find VS Code Insiders menu item.",
      );

      expect(
        Array.from(document.querySelectorAll('[data-slot="menu-item"]')).some((item) =>
          item.textContent?.includes("Zed"),
        ),
      ).toBe(false);

      const vscodiumItem = await waitForElement(
        () =>
          Array.from(document.querySelectorAll('[data-slot="menu-item"]')).find((item) =>
            item.textContent?.includes("VSCodium"),
          ) ?? null,
        "Unable to find VSCodium menu item.",
      );
      (vscodiumItem as HTMLElement).click();

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.shellOpenInEditor,
          );
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.shellOpenInEditor,
            cwd: "/repo/project",
            editor: "vscodium",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("falls back to the first installed editor when the stored favorite is unavailable", async () => {
    localStorage.setItem("t3code:last-editor", JSON.stringify("vscodium"));
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode-insiders"],
        };
      },
    });

    try {
      const openButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "Open",
          ) as HTMLButtonElement | null,
        "Unable to find Open button.",
      );
      await vi.waitFor(() => {
        expect(openButton.disabled).toBe(false);
      });
      openButton.click();

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.shellOpenInEditor,
          );
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.shellOpenInEditor,
            cwd: "/repo/project",
            editor: "vscode-insiders",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the project cwd with IntelliJ IDEA when it is the only available editor", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["idea"],
        };
      },
    });

    try {
      const openButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "Open",
          ) as HTMLButtonElement | null,
        "Unable to find Open button.",
      );
      await vi.waitFor(() => {
        expect(openButton.disabled).toBe(false);
      });
      openButton.click();

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.shellOpenInEditor,
          );
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.shellOpenInEditor,
            cwd: "/repo/project",
            editor: "idea",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { isRepo: true, send: "Enter" },
    { isRepo: false, send: "button" },
    { isRepo: true, send: "edit after sending" },
    { isRepo: true, send: "/clear" },
    { isRepo: true, send: "/plan" },
    { isRepo: true, send: "/usage-limits" },
    { isRepo: true, send: "worktree to local" },
    { isRepo: true, send: "changed base branch" },
  ])("opens before project settings and handles $send (git: $isRepo)", async ({ isRepo, send }) => {
    const settings = createDeferred<WsRequestResolution>();
    const branches = createDeferred<WsRequestResolution>();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-new-thread-default" as MessageId,
        targetText: "Existing conversation",
      }),
      configureFixture: (next) => {
        next.resolveWsRequest = (body) => {
          if (body._tag === WS_METHODS.serverGetProjectSettings) return settings.promise;
          if (body._tag === USAGE_WS_METHODS.getAccounts) return { type: "result", result: [] };
          if (
            (!isRepo || send === "changed base branch") &&
            body._tag === WS_METHODS.gitListBranches
          )
            return branches.promise;
          return null;
        };
      },
    });
    try {
      if (send === "worktree to local") {
        mounted.router.options.context.queryClient.setQueryData(
          projectSettingsQueryOptions(PROJECT_ID).queryKey,
          resolveProjectSettings({
            projectId: PROJECT_ID,
            checkedIn: { defaultThreadEnvMode: "worktree" },
            sourceFile: "f5.json",
          }),
          { updatedAt: 1 },
        );
      }
      await page.getByTestId("new-thread-button").click();
      const readDraft = () =>
        useComposerDraftStore.getState().getDraftThreadByProjectId(PROJECT_ID);
      await vi.waitFor(() => expect(readDraft()?.threadId).toBeDefined());
      const draftId = readDraft()!.threadId;
      await vi.waitFor(() => expect(mounted.router.state.location.pathname).toBe(`/${draftId}`));
      const editor = await waitForComposerEditor();
      expect(readDraft()?.envMode).toBe(send === "worktree to local" ? "worktree" : "local");
      const localCommand = send.startsWith("/");
      if (send === "changed base branch")
        useComposerDraftStore.getState().setDraftThreadContext(draftId, { branch: "old-base" });
      useComposerDraftStore
        .getState()
        .setPrompt(draftId, localCommand ? send : "Continue in the right workspace");
      const sendButton = await waitForSendButton();
      await vi.waitFor(() => expect(sendButton.disabled).toBe(false));
      if (send === "Enter" || send === "/clear") {
        editor.focus();
        await userEvent.keyboard("{Enter}");
      } else {
        sendButton.click();
      }
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
      if (localCommand) {
        await vi.waitFor(() => {
          if (send === "/clear")
            expect(useFreshSessionStore.getState().arms[draftId]).toBeDefined();
          if (send === "/plan") expect(readDraft()?.interactionMode).toBe("plan");
          if (send === "/usage-limits")
            expect(wsRequests).toContainEqual(
              expect.objectContaining({ _tag: USAGE_WS_METHODS.getAccounts }),
            );
          expect(useComposerDraftStore.getState().draftsByThreadId[draftId]?.prompt ?? "").toBe("");
        });
      }
      if (send === "edit after sending")
        useComposerDraftStore.getState().setPrompt(draftId, "Edited while settings load");

      settings.resolve({
        type: "result",
        result: resolveProjectSettings({
          projectId: PROJECT_ID,
          checkedIn: { defaultThreadEnvMode: send === "worktree to local" ? "local" : "worktree" },
          sourceFile: "t3.json",
        }),
      });
      if (!isRepo || send === "changed base branch") {
        await vi.waitFor(() =>
          expect(useComposerDraftStore.getState().getDraftThread(draftId)?.envMode).toBe(
            "worktree",
          ),
        );
        if (send === "changed base branch")
          useComposerDraftStore.getState().setDraftThreadContext(draftId, { branch: "new-base" });
        branches.resolve({
          type: "result",
          result: { isRepo, hasOriginRemote: false, branches: [] },
        });
      }
      if (localCommand) {
        await vi.waitFor(() => expect(readDraft()?.envMode).toBe("worktree"));
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
        return;
      }
      if (send === "worktree to local") {
        await expect
          .element(
            page.getByText(
              "The project default changed to the local checkout. Review the workspace and send again.",
            ),
          )
          .toBeVisible();
        expect(readDraft()?.envMode).toBe("local");
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
        return;
      }
      if (send === "edit after sending") {
        await expect
          .element(
            page.getByText("Draft changed while preparing this message. Review it and send again."),
          )
          .toBeVisible();
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
        expect(useComposerDraftStore.getState().draftsByThreadId[draftId]?.prompt).toBe(
          "Edited while settings load",
        );
        return;
      }
      await vi.waitFor(
        () => {
          const requests = getDispatchCommandRequests("thread.turn.start");
          expect(requests).toHaveLength(1);
          const command = requests[0]?.command as {
            threadId?: ThreadId;
            bootstrap?: { prepareWorktree?: unknown };
          };
          expect(command?.threadId).toBe(draftId);
          const bootstrap = command.bootstrap;
          if (isRepo)
            expect(bootstrap?.prepareWorktree).toMatchObject({
              baseBranch: send === "changed base branch" ? "new-base" : "main",
            });
          else expect(bootstrap?.prepareWorktree).toBeUndefined();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("blocks Enter and Send while a draft worktree pick checks inventory", async () => {
    const inventory = createDeferred<WsRequestResolution>();
    const worktreePath = "/repo/worktrees/ready";
    useComposerDraftStore.getState().setProjectDraftThreadId(PROJECT_ID, THREAD_ID, {
      envMode: "local",
      branch: "main",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (next) => {
        next.resolveWsRequest = (body) => {
          if (body._tag === WS_METHODS.worktreesList) return inventory.promise;
          if (body._tag === WS_METHODS.gitListBranches)
            return {
              type: "result",
              result: {
                isRepo: true,
                hasOriginRemote: true,
                branches: [
                  { name: "main", current: true, isDefault: true, worktreePath: null },
                  { name: "ready", current: false, isDefault: false, worktreePath },
                ],
              },
            };
          return null;
        };
      },
    });
    try {
      const editor = await waitForComposerEditor();
      await page.getByLabelText("Workspace: Local · main", { exact: true }).click();
      await page.getByRole("option", { name: /^ready/ }).click();
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Continue in the selected worktree");
      await vi.waitFor(() => expect(editor.textContent).toBe("Continue in the selected worktree"));
      editor.focus();
      await userEvent.keyboard("{Enter}");
      await expect
        .element(page.getByText("The workspace is still being selected.", { exact: false }))
        .toBeVisible();
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);

      inventory.resolve({
        type: "result",
        result: {
          projects: [
            {
              projectId: PROJECT_ID,
              name: "Project",
              workspaceRoot: "/repo/project",
              error: null,
              entries: [{ path: worktreePath, canonicalPath: worktreePath, linkedThreads: [] }],
            },
          ],
        },
      });
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().getDraftThread(THREAD_ID)?.worktreePath).toBe(
          worktreePath,
        ),
      );
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await vi.waitFor(() =>
        expect(getDispatchCommandRequests("thread.turn.start")[0]?.command).toMatchObject({
          bootstrap: { createThread: { worktreePath } },
        }),
      );
    } finally {
      inventory.resolve({ type: "result", result: { projects: [] } });
      await mounted.cleanup();
    }
  });

  it("dispatches a single bootstrap turn-start for a draft worktree first send", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          envMode: "worktree",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });

    const baseSnapshot = createDraftOnlySnapshot();
    const snapshot = Object.assign({}, baseSnapshot, {
      projects: baseSnapshot.projects.map((project) =>
        project.id === PROJECT_ID
          ? Object.assign({}, project, {
              scripts: [
                {
                  id: "setup",
                  name: "Setup",
                  command: "bun install",
                  icon: "configure",
                  runOnWorktreeCreate: true,
                },
              ],
            })
          : project,
      ),
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Ship it");

      const sendButton = await waitForSendButton();
      await vi.waitFor(
        () => {
          expect(sendButton.disabled).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
      sendButton.click();

      await vi.waitFor(
        () => {
          // First sends go through the durable queue, bootstrap included.
          const dispatchRequests = getDispatchCommandRequests();
          expect(dispatchRequests).toHaveLength(1);
          expect(dispatchRequests[0]?._tag).toBe(WS_METHODS.nextTurnQueueSubmit);

          const dispatchCommand = dispatchRequests[0]?.command as
            | {
                type?: unknown;
                titleGenerationModel?: unknown;
                titleGenerationModelSelection?: Record<string, unknown>;
                bootstrap?: {
                  createThread?: Record<string, unknown>;
                  prepareWorktree?: Record<string, unknown>;
                  runSetupScript?: unknown;
                };
              }
            | undefined;
          expect(dispatchCommand?.type).toBe("thread.turn.start");
          expect(dispatchCommand?.titleGenerationModel).toBe(
            DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
          );
          expect(dispatchCommand?.titleGenerationModelSelection).toMatchObject({
            instanceId: "codex",
            model: DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
          });

          const bootstrap = dispatchCommand?.bootstrap;
          expect(bootstrap?.createThread).toMatchObject({
            projectId: PROJECT_ID,
            title: "New thread",
          });
          expect(bootstrap?.prepareWorktree).toMatchObject({
            projectCwd: "/repo/project",
            baseBranch: "main",
          });
          // The server names the placeholder branch from the first message.
          expect(bootstrap?.prepareWorktree?.branch).toBeUndefined();
          expect(bootstrap?.runSetupScript).toBe(true);

          expect(
            dispatchRequests.some((request) => {
              const command = request.command as { type?: unknown } | undefined;
              return command?.type === "thread.create" || command?.type === "thread.meta.update";
            }),
          ).toBe(false);
          expect(wsRequests.some((request) => request._tag === WS_METHODS.gitCreateWorktree)).toBe(
            false,
          );
          expect(wsRequests.some((request) => request._tag === WS_METHODS.terminalWrite)).toBe(
            false,
          );
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("starts a local draft in a new worktree from the picker and creates it only at send", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: { [PROJECT_ID]: THREAD_ID },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          keybindings: [
            createModKeybinding("composer.envMode", "e", { shiftKey: true }),
            createModKeybinding("composer.branch", "b", { shiftKey: true }),
          ],
        };
      },
    });
    const useMetaForMod = isMacPlatform(navigator.platform);
    const pressMod = (key: string) =>
      userEvent.keyboard(
        useMetaForMod
          ? `{Meta>}{Shift>}${key}{/Shift}{/Meta}`
          : `{Control>}{Shift>}${key}{/Shift}{/Control}`,
      );
    try {
      const editor = await waitForComposerEditor();
      const trigger = page.getByLabelText("Workspace: Local · main", { exact: true });
      await expect.element(trigger).toBeVisible();

      // Both the workspace and the branch command open the same picker.
      for (const key of ["E", "B"]) {
        await userEvent.click(editor);
        await pressMod(key);
        await expect.element(page.getByPlaceholder("Search branches and worktrees…")).toBeVisible();
        await userEvent.keyboard("{Escape}");
        await expect
          .element(page.getByPlaceholder("Search branches and worktrees…"))
          .not.toBeInTheDocument();
      }

      await trigger.click();
      await page.getByRole("option", { name: /^main\s*default/ }).click();
      await expect
        .element(page.getByLabelText("Workspace: New worktree · from main", { exact: true }))
        .toBeVisible();
      expect(page.getByRole("dialog").elements()).toHaveLength(0);

      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Ship it");
      const sendButton = await waitForSendButton();
      await vi.waitFor(() => expect(sendButton.disabled).toBe(false), {
        timeout: 8_000,
        interval: 16,
      });
      sendButton.click();

      await vi.waitFor(
        () => {
          const dispatchRequests = getDispatchCommandRequests();
          expect(dispatchRequests).toHaveLength(1);
          const command = dispatchRequests[0]?.command as
            | { bootstrap?: { prepareWorktree?: Record<string, unknown> } }
            | undefined;
          expect(command?.bootstrap?.prepareWorktree).toMatchObject({
            projectCwd: "/repo/project",
            baseBranch: "main",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
      for (const tag of [
        WS_METHODS.gitCheckout,
        WS_METHODS.gitCreateWorktree,
        WS_METHODS.gitPrepareWorktree,
      ]) {
        expect(wsRequests.some((request) => request._tag === tag)).toBe(false);
      }
    } finally {
      await mounted.cleanup();
    }
  });

  describe("project folders that are not git repositories", () => {
    const nestedRepositories = (count: number) =>
      Array.from({ length: count }, (_, index) => {
        const relativePath = `repo-${String(index).padStart(3, "0")}`;
        return { path: `/repo/project/${relativePath}`, relativePath };
      });

    const mountNonGitDraft = (
      repositoryCount: number,
      options: {
        optedIn?: boolean;
        repositories?: () => MaybePromise<WsRequestResolution>;
        dispatch?: () => WsRequestResolution | null;
      } = {},
    ) => {
      // The thread-mode default is a worktree; it must not apply here.
      useComposerDraftStore.setState({
        draftThreadsByThreadId: {
          [THREAD_ID]: {
            projectId: PROJECT_ID,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            envMode: "worktree",
            ...(options.optedIn ? { plainWorktreeOptIn: true as const } : {}),
          },
        },
        projectDraftThreadIdByProjectId: { [PROJECT_ID]: THREAD_ID },
      });
      return mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (next) => {
          next.resolveWsRequest = (body) => {
            if (body._tag === WS_METHODS.gitListBranches)
              return {
                type: "result",
                result: { isRepo: false, hasOriginRemote: false, branches: [] },
              };
            if (body._tag === WS_METHODS.projectsListRepositories)
              return (
                options.repositories?.() ?? {
                  type: "result",
                  result: nestedRepositories(repositoryCount),
                }
              );
            if (
              body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ||
              body._tag === WS_METHODS.nextTurnQueueSubmit
            )
              return options.dispatch?.() ?? null;
            return null;
          };
        },
      });
    };

    const sendPrompt = async (text: string) => {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, text);
      const sendButton = await waitForSendButton();
      await vi.waitFor(() => expect(sendButton.disabled).toBe(false), {
        timeout: 8_000,
        interval: 16,
      });
      sendButton.click();
    };

    const firstBootstrap = () =>
      (
        getDispatchCommandRequests()[0]?.command as
          | { bootstrap?: { prepareWorktree?: Record<string, unknown> } }
          | undefined
      )?.bootstrap;

    it("starts a folder of repositories in the project folder despite a worktree default", async () => {
      const mounted = await mountNonGitDraft(109);
      try {
        await waitForComposerEditor();
        await expect
          .element(page.getByLabelText("Workspace: Local", { exact: true }))
          .toBeVisible();
        expect(page.getByRole("button", { name: "Use project folder" }).elements()).toHaveLength(0);

        await sendPrompt("Run in place");
        await vi.waitFor(
          () => {
            expect(getDispatchCommandRequests()).toHaveLength(1);
            expect(firstBootstrap()?.prepareWorktree).toBeUndefined();
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("blocks a worktree with no repositories, then sends the picked ones", async () => {
      const mounted = await mountNonGitDraft(109);
      try {
        await waitForComposerEditor();
        await page.getByLabelText("Workspace: Local", { exact: true }).click();
        await page.getByRole("radio", { name: "New worktree" }).click();
        await expect
          .element(
            page.getByLabelText("Workspace: New worktree · pick repositories", { exact: true }),
          )
          .toBeVisible();
        await userEvent.keyboard("{Escape}");

        await sendPrompt("Needs repositories");
        await expect
          .element(page.getByText("Select at least one repository for the new worktree."))
          .toBeVisible();
        expect(getDispatchCommandRequests()).toHaveLength(0);

        await page
          .getByLabelText("Workspace: New worktree · pick repositories", { exact: true })
          .click();
        const repositories = page.getByRole("group", { name: "Repositories" });
        await repositories.getByText("repo-003").click();
        await repositories.getByText("repo-042").click();
        await expect
          .element(page.getByLabelText("Workspace: New worktree · 2 repos", { exact: true }))
          .toBeVisible();
        await userEvent.keyboard("{Escape}");

        await sendPrompt("Now with repositories");
        await vi.waitFor(
          () => {
            expect(getDispatchCommandRequests()).toHaveLength(1);
            expect(firstBootstrap()?.prepareWorktree).toMatchObject({
              projectCwd: "/repo/project",
              baseBranch: "HEAD",
              repositoryPaths: ["repo-003", "repo-042"],
            });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps a restored worktree choice while the folder's repositories are still listed", async () => {
      let release: (() => void) | undefined;
      const listed = new Promise<void>((resolve) => {
        release = resolve;
      });
      const mounted = await mountNonGitDraft(3, {
        optedIn: true,
        repositories: async () => {
          await listed;
          return { type: "result", result: nestedRepositories(3) };
        },
      });
      try {
        await waitForComposerEditor();
        await expect
          .element(
            page.getByLabelText("Workspace: New worktree · finding repositories", {
              exact: true,
            }),
          )
          .toBeVisible();

        await sendPrompt("Isolated run");
        await expect
          .element(
            page.getByText("Still finding this folder's repositories. Try again in a moment."),
          )
          .toBeVisible();
        expect(getDispatchCommandRequests()).toHaveLength(0);

        release?.();
        await expect
          .element(page.getByLabelText("Workspace: New worktree · 3 repos", { exact: true }))
          .toBeVisible();
        await sendPrompt("Isolated run");
        await vi.waitFor(
          () => {
            expect(getDispatchCommandRequests()).toHaveLength(1);
            // No saved choice and three repositories: the server includes all of them.
            expect(firstBootstrap()?.prepareWorktree).toMatchObject({ baseBranch: "HEAD" });
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        release?.();
        await mounted.cleanup();
      }
    });

    it("offers Send in Local when worktree isolation is unavailable, and sends in the folder", async () => {
      let attempts = 0;
      const mounted = await mountNonGitDraft(2, {
        optedIn: true,
        dispatch: () =>
          ++attempts === 1
            ? {
                type: "error",
                message: "Worktree isolation unavailable: unsupported",
                code: BOOTSTRAP_THREAD_NOT_CREATED_ERROR_CODE,
              }
            : null,
      });
      try {
        await waitForComposerEditor();
        await expect
          .element(page.getByLabelText("Workspace: New worktree · 2 repos", { exact: true }))
          .toBeVisible();
        await sendPrompt("Try a worktree");
        const fallback = page.getByRole("button", { name: "Send in Local" });
        await expect.element(fallback).toBeVisible();
        await fallback.click();
        await vi.waitFor(
          () => {
            const requests = getDispatchCommandRequests();
            expect(requests).toHaveLength(2);
            const retried = requests[1]?.command as
              | { bootstrap?: { prepareWorktree?: unknown } }
              | undefined;
            expect(retried?.bootstrap?.prepareWorktree).toBeUndefined();
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("runs a plain folder without repositories in place with no workspace control", async () => {
      const mounted = await mountNonGitDraft(0);
      try {
        await waitForComposerEditor();
        await sendPrompt("Plain folder");
        await vi.waitFor(
          () => {
            expect(getDispatchCommandRequests()).toHaveLength(1);
            expect(firstBootstrap()?.prepareWorktree).toBeUndefined();
          },
          { timeout: 8_000, interval: 16 },
        );
        expect(page.getByLabelText(/^Workspace:/).elements()).toHaveLength(0);
        expect(
          page.getByText("Select a base branch before sending in New worktree mode.").elements(),
        ).toHaveLength(0);
      } finally {
        await mounted.cleanup();
      }
    });
  });

  it.each([
    {
      alias: "opus-5[1m]",
      slug: "claude-opus-5",
      label: "falls back to inherit before Claude Code 2.1.220",
      version: "2.1.219",
      includeOpus5: false,
      selectedInstanceId: "claudeAgent",
      defaultIncludesOpus5: false,
      expectedSubagentModel: "inherit",
    },
    {
      alias: "opus-5[1m]",
      slug: "claude-opus-5",
      label: "canonicalizes the alias once Opus 5 is available",
      version: "2.1.220",
      includeOpus5: true,
      selectedInstanceId: "claudeAgent",
      defaultIncludesOpus5: true,
      expectedSubagentModel: "claude-opus-5",
    },
    {
      alias: "opus-5[1m]",
      slug: "claude-opus-5",
      label: "uses the selected older Claude instance instead of the upgraded default",
      version: "2.1.219",
      includeOpus5: false,
      selectedInstanceId: "claude_legacy",
      defaultIncludesOpus5: true,
      expectedSubagentModel: "inherit",
    },
    {
      alias: "opus",
      slug: "claude-opus-5-5",
      label: "canonicalizes bare opus to Opus 5.5 after upgrade",
      version: "2.1.280",
      includeOpus5: true,
      selectedInstanceId: "claudeAgent",
      defaultIncludesOpus5: true,
      expectedSubagentModel: "claude-opus-5-5",
    },
    {
      alias: "opus",
      slug: "claude-opus-5-5",
      label: "keeps bare opus gated before Opus 5.5 support",
      version: "2.1.279",
      includeOpus5: false,
      selectedInstanceId: "claudeAgent",
      defaultIncludesOpus5: false,
      expectedSubagentModel: "inherit",
    },
  ])("dispatches a safe Claude subagent model: $label", async (testCase) => {
    persistAppSettings({
      claudeProjectSettings: {
        [PROJECT_ID]: {
          subagentsEnabled: true,
          subagentModel: testCase.alias,
        },
      },
      providerModelPreferences: {
        claudeAgent: {
          hiddenModels: [testCase.slug],
          modelOrder: [],
        },
      },
    });
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [testCase.selectedInstanceId]: {
                driver: createTestServerProvider("claudeAgent").driver,
                enabled: true,
              },
            },
          },
          providers: [
            createTestServerProvider("claudeAgent", {
              version: testCase.defaultIncludesOpus5
                ? testCase.slug === "claude-opus-5-5"
                  ? "2.1.280"
                  : "2.1.220"
                : testCase.version,
              models: [
                ...(testCase.defaultIncludesOpus5
                  ? [
                      {
                        slug: testCase.slug,
                        name:
                          testCase.slug === "claude-opus-5-5" ? "Claude Opus 5.5" : "Claude Opus 5",
                        isCustom: false,
                        capabilities: null,
                      },
                    ]
                  : []),
                {
                  slug: "claude-fable-5",
                  name: "Claude Fable 5",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            }),
            ...(testCase.selectedInstanceId === "claudeAgent"
              ? []
              : [
                  createTestServerProvider("claudeAgent", {
                    instanceId: ProviderInstanceId.make(testCase.selectedInstanceId),
                    version: testCase.version,
                    models: [
                      ...(testCase.includeOpus5
                        ? [
                            {
                              slug: testCase.slug,
                              name:
                                testCase.slug === "claude-opus-5-5"
                                  ? "Claude Opus 5.5"
                                  : "Claude Opus 5",
                              isCustom: false,
                              capabilities: null,
                            },
                          ]
                        : []),
                      {
                        slug: "claude-fable-5",
                        name: "Claude Fable 5",
                        isCustom: false,
                        capabilities: null,
                      },
                    ],
                  }),
                ]),
          ],
        };
      },
    });

    try {
      const composerDraftStore = useComposerDraftStore.getState();
      composerDraftStore.setProvider(THREAD_ID, "claudeAgent");
      composerDraftStore.setProviderInstance(
        THREAD_ID,
        ProviderInstanceId.make(testCase.selectedInstanceId),
      );
      composerDraftStore.setModel(THREAD_ID, "claude-fable-5");
      composerDraftStore.setPrompt(THREAD_ID, "Dispatch with safe subagents");

      const sendButton = await waitForSendButton();
      await vi.waitFor(() => {
        expect(sendButton.disabled).toBe(false);
      });
      sendButton.click();

      await vi.waitFor(
        () => {
          const dispatchRequest = getDispatchCommandRequests("thread.turn.start")[0];
          const command = dispatchRequest?.command as
            | {
                type?: unknown;
                provider?: unknown;
                providerOptions?: {
                  claudeAgent?: {
                    subagentsEnabled?: unknown;
                    subagentModel?: unknown;
                  };
                };
              }
            | undefined;
          expect(command?.type).toBe("thread.turn.start");
          expect(command?.provider).toBe("claudeAgent");
          expect(command?.providerOptions?.claudeAgent).toMatchObject({
            subagentsEnabled: true,
            subagentModel: testCase.expectedSubagentModel,
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders a collapsible task panel when the thread has tracked tasks", async () => {
    // The collapsible drawer is the classic layout; the compact one shows a chip.
    persistAppSettings({ tasksPanelAutoOpen: true, compactChatLayout: false });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-task-panel" as MessageId,
        targetText: "task panel target",
        tasks: [
          {
            id: "task-1",
            content: "Inspect the current implementation",
            activeForm: "Inspecting the current implementation",
            status: "completed",
          },
          {
            id: "task-2",
            content: "Implement the task panel",
            activeForm: "Implementing the task panel",
            status: "in_progress",
          },
          {
            id: "task-3",
            content: "Run bun typecheck",
            activeForm: "Running bun typecheck",
            status: "pending",
          },
        ],
      }),
    });

    try {
      const taskPanelButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find((button) =>
            button.textContent?.includes("Task list"),
          ) as HTMLButtonElement | null,
        "Unable to find the task panel toggle.",
      );

      expect(taskPanelButton.getAttribute("aria-expanded")).toBe("true");
      expect(taskPanelButton.textContent).toContain("1 active · 1 pending · 1 done");
      // The panel is attached to the composer, not the top of the timeline.
      expect(taskPanelButton.closest("[data-slot='composer-tray']")).not.toBeNull();
      expect(taskPanelButton.closest("[data-slot='messages-scroll-container']")).toBeNull();
      expect(document.body.textContent).toContain("Implementing the task panel");

      taskPanelButton.click();
      await waitForLayout();

      expect(taskPanelButton.getAttribute("aria-expanded")).toBe("false");

      const nextSnapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-task-panel" as MessageId,
        targetText: "task panel target",
        tasks: [
          {
            id: "task-1",
            content: "Inspect the current implementation",
            activeForm: "Inspecting the current implementation",
            status: "completed",
          },
          {
            id: "task-2",
            content: "Implement the task panel",
            activeForm: "Implemented the task panel",
            status: "completed",
          },
          {
            id: "task-3",
            content: "Run bun typecheck",
            activeForm: "Running bun typecheck",
            status: "in_progress",
          },
        ],
      });
      fixture.snapshot = nextSnapshot;
      useStore.getState().syncServerReadModel(nextSnapshot);
      await waitForLayout();

      expect(taskPanelButton.getAttribute("aria-expanded")).toBe("false");
    } finally {
      await mounted.cleanup();
    }
  });

  it("docks the composer with notices in its tray, the meter in its footer, and the last message clear", async () => {
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-dock-target" as MessageId,
      targetText: "dock target",
    });
    const snapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              estimatedContextTokens: 38_000,
              modelContextWindowTokens: 200_000,
              session: thread.session
                ? { ...thread.session, lastError: "Provider crashed during the turn" }
                : thread.session,
            }
          : thread,
      ),
    };
    const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });

    try {
      const composerForm = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-chat-composer-form="true"]'),
        "Composer form should render.",
      );
      await vi.waitFor(
        () => {
          expect(
            document.querySelector(
              '[data-chat-composer-footer="true"] [data-slot="context-meter"]',
            ),
          ).not.toBeNull();
          const notices = document.querySelector<HTMLElement>(
            '[data-slot="composer-tray"] [data-slot="thread-notice-stack"]',
          );
          expect(notices?.textContent).toContain("Provider crashed during the turn");
          // The tray sits directly on the composer's top edge.
          const tray = document.querySelector<HTMLElement>('[data-slot="composer-tray"]')!;
          expect(
            Math.abs(
              tray.getBoundingClientRect().bottom - composerForm.getBoundingClientRect().top,
            ),
          ).toBeLessThan(2);
        },
        { timeout: 8_000, interval: 16 },
      );

      await vi.waitFor(
        () => {
          const lastMessage = document.querySelector<HTMLElement>(
            '[data-message-id="msg-assistant-21"]',
          );
          const dock = document.querySelector<HTMLElement>('[data-slot="composer-dock"]');
          expect(lastMessage, "Last message should render at the end.").not.toBeNull();
          expect(dock).not.toBeNull();
          expect(lastMessage!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
            dock!.getBoundingClientRect().top + 1,
          );
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("folds non-critical notices into chips and the runtime row into the header in the compact layout", async () => {
    persistAppSettings({ compactChatLayout: true });
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-compact-target" as MessageId,
      targetText: "compact target",
    });
    const snapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              session: thread.session
                ? { ...thread.session, lastError: "Provider crashed during the turn" }
                : thread.session,
            }
          : thread,
      ),
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) =>
          body._tag === WS_METHODS.storageGetDiskSpace
            ? {
                type: "result",
                result: {
                  level: "low",
                  checkedAt: NOW_ISO,
                  lowThresholdBytes: 10 * 1024 ** 3,
                  criticalThresholdBytes: 2 * 1024 ** 3,
                  volumes: [
                    {
                      path: "/data",
                      roles: ["userdata"],
                      freeBytes: 8 * 1024 ** 3,
                      totalBytes: 500 * 1024 ** 3,
                      level: "low",
                    },
                  ],
                  reclaimable: [],
                },
              }
            : null;
      },
    });

    try {
      await vi.waitFor(
        () => {
          const strip = document.querySelector<HTMLElement>('[data-slot="composer-status-strip"]');
          expect(strip?.querySelector('[data-status-chip="low-disk-space"]')).not.toBeNull();
          // The thread error needs the user, so it stays inline in the tray.
          const notices = document.querySelector<HTMLElement>(
            '[data-slot="composer-tray"] [data-slot="thread-notice-stack"]',
          );
          expect(notices?.textContent).toContain("Provider crashed during the turn");
          expect(notices?.textContent).not.toContain("Low disk space");
        },
        { timeout: 8_000, interval: 16 },
      );

      await vi.waitFor(() => {
        const headerControls = document.querySelector<HTMLElement>(
          '[data-slot="header-runtime-controls"]',
        );
        expect(
          headerControls?.querySelector('[data-slot="native-runtime-controls"]'),
        ).not.toBeNull();
        // Only the header copy remains; the separate runtime row is gone.
        expect(document.querySelectorAll('[data-slot="native-runtime-controls"]')).toHaveLength(1);
      });
      await page.getByRole("button", { name: "Runtime details", exact: true }).click();
      await expect.element(page.getByRole("dialog", { name: "Runtime details" })).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the queue chip and focuses its panel from the command palette", async () => {
    persistAppSettings({ compactChatLayout: true });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-queue-palette" as MessageId,
        targetText: "queue palette target",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) =>
          body._tag === WS_METHODS.nextTurnQueueList
            ? {
                type: "result",
                result: {
                  threadId: THREAD_ID,
                  revision: 1,
                  paused: false,
                  holds: [],
                  wait: null,
                  maxItems: 20,
                  quarantinedCount: 0,
                  items: [
                    {
                      itemId: "queue-palette-item",
                      threadId: THREAD_ID,
                      submissionId: "queue-palette-submission",
                      position: 0,
                      status: "queued",
                      command: {
                        type: "thread.turn.start",
                        commandId: "queue-palette-command",
                        threadId: THREAD_ID,
                        message: {
                          messageId: "queue-palette-message",
                          role: "user",
                          text: "Queued from the palette test",
                          attachments: [],
                        },
                        runtimeMode: "full-access",
                        interactionMode: "default",
                        createdAt: NOW_ISO,
                      },
                      attemptCount: 0,
                      notBefore: null,
                      dispatchStartedAt: null,
                      lastErrorCode: null,
                      lastErrorDetail: null,
                      createdAt: NOW_ISO,
                      updatedAt: NOW_ISO,
                    },
                  ],
                },
              }
            : null;
      },
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-status-chip="queue"]')).not.toBeNull();
          expect(document.getElementById("next-turn-queue-panel")).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      useCommandPaletteStore.getState().setOpen(true);
      await page.getByTestId("command-palette").getByText("Focus queued turns").click();

      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-testid="command-palette"]')).toBeNull();
          expect(document.activeElement?.id).toBe("next-turn-queue-panel");
        },
        { timeout: 4_000, interval: 16 },
      );
      await expect
        .element(page.getByText("Queued from the palette test", { exact: true }))
        .toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("focuses the composer when Home hands off a focus request for this thread", async () => {
    requestComposerFocus(THREAD_ID);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-focus-handoff" as MessageId,
        targetText: "focus handoff",
      }),
    });

    try {
      const composerEditor = await waitForComposerEditor();
      await vi.waitFor(() => {
        expect(composerEditor.contains(document.activeElement)).toBe(true);
        expect(useComposerFocusRequestStore.getState().request).toBeNull();
      });
      expect(
        wsRequests.some((request) => JSON.stringify(request).includes("thread.turn.start")),
      ).toBe(false);
    } finally {
      useComposerFocusRequestStore.setState({ request: null });
      await mounted.cleanup();
    }
  });

  it("toggles plan mode with Shift+Tab only while the composer is focused", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-target-hotkey" as MessageId,
        targetText: "hotkey target",
      }),
    });

    try {
      await waitForPressedInteractionMode("Agent");
      const initialComposerShell = await waitForComposerShell();
      expect(initialComposerShell.className).toContain("border-border");
      expect(initialComposerShell.className).toContain("focus-within:border-ring");
      expect(initialComposerShell.className).not.toContain("border-warning/40");

      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await waitForLayout();

      await waitForPressedInteractionMode("Agent");

      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );

      await vi.waitFor(
        async () => {
          await waitForPressedInteractionMode("Plan");
          const composerShell = await waitForComposerShell();
          expect(composerShell.className).toContain("border-warning/40");
          expect(composerShell.className).toContain("focus-within:border-warning/70");
        },
        { timeout: 8_000, interval: 16 },
      );

      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );

      await vi.waitFor(
        async () => {
          await waitForPressedInteractionMode("Agent");
          const composerShell = await waitForComposerShell();
          expect(composerShell.className).toContain("border-border");
          expect(composerShell.className).toContain("focus-within:border-ring");
          expect(composerShell.className).not.toContain("border-warning/40");
        },
        { timeout: 8_000, interval: 16 },
      );

      // Pressing the active mode must not empty the group; pressing the other switches.
      (await waitForPressedInteractionMode("Agent")).click();
      await waitForLayout();
      await waitForPressedInteractionMode("Agent");
      const planToggle = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-composer-control="interactionMode"] button',
        ),
      ).find((button) => button.textContent?.trim() === "Plan");
      planToggle?.click();
      await waitForPressedInteractionMode("Plan");
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps backspaced terminal context pills removed when a new one is added", async () => {
    const removedLabel = "Terminal 1 lines 1-2";
    const addedLabel = "Terminal 2 lines 9-10";
    useComposerDraftStore.getState().addTerminalContext(
      THREAD_ID,
      createTerminalContext({
        id: "ctx-removed",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "bun i\nno changes",
      }),
    );

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-terminal-pill-backspace" as MessageId,
        targetText: "terminal pill backspace target",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(removedLabel);
        },
        { timeout: 8_000, interval: 16 },
      );

      const composerEditor = await waitForComposerEditor();
      await userEvent.click(composerEditor);
      await userEvent.keyboard("{End}{Backspace}");

      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]).toBeUndefined();
          expect(document.body.textContent).not.toContain(removedLabel);
        },
        { timeout: 8_000, interval: 16 },
      );

      useComposerDraftStore.getState().addTerminalContext(
        THREAD_ID,
        createTerminalContext({
          id: "ctx-added",
          terminalLabel: "Terminal 2",
          lineStart: 9,
          lineEnd: 10,
          text: "git status\nOn branch main",
        }),
      );

      await vi.waitFor(
        () => {
          const draft = useComposerDraftStore.getState().draftsByThreadId[THREAD_ID];
          expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-added"]);
          expect(document.body.textContent).toContain(addedLabel);
          expect(document.body.textContent).not.toContain(removedLabel);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("waits for welcome limits before enabling send, then sends normally", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_ID, "Send after welcome");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-waiting" as MessageId,
        targetText: "waiting",
      }),
    });
    try {
      await waitForSendButton();
      resetProtocolStateForTests();
      const connecting = await waitForElement<HTMLButtonElement>(
        () =>
          Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
            button.textContent?.includes("Connecting"),
          ) ?? null,
        "Waiting for connecting button",
      );
      expect(connecting.disabled).toBe(true);
      const editor = page.getByRole("textbox", { name: "Message", exact: true });
      await editor.fill("Typed while reconnecting");
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          "Typed while reconnecting",
        ),
      );
      connecting.click();
      setServerBootstrap(serverBootstrapFixture);
      const button = await waitForSendButton();
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      button.click();
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "").toBe(""),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("disables send when the composer only contains an expired terminal pill", async () => {
    const expiredLabel = "Terminal 1 line 4";
    useComposerDraftStore.getState().addTerminalContext(
      THREAD_ID,
      createTerminalContext({
        id: "ctx-expired-only",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 4,
        text: "",
      }),
    );

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-expired-pill-disabled" as MessageId,
        targetText: "expired pill disabled target",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(expiredLabel);
        },
        { timeout: 8_000, interval: 16 },
      );

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(true);
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders composer file chips from draft state and removes them", async () => {
    const filePath = "/repo/project/apps/web/src/components/draft-file-attachment.tsx";
    useComposerDraftStore.getState().addFilePaths(THREAD_ID, [filePath]);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-file-chip-target" as MessageId,
        targetText: "file chip target",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent ?? "").toContain("draft-file-attachment.tsx");
        },
        { timeout: 8_000, interval: 16 },
      );

      const removeButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find((button) =>
            button.getAttribute("aria-label")?.includes("draft-file-attachment.tsx"),
          ) as HTMLButtonElement | null,
        "Unable to find the draft file attachment remove button.",
      );
      await removeButton.click();

      await vi.waitFor(
        () => {
          expect(
            useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.filePaths ?? [],
          ).toEqual([]);
          expect(document.body.textContent ?? "").not.toContain("draft-file-attachment.tsx");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("steps reasoning effort with custom bindings without sending or changing other traits", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_ID, "Keep this draft");
    useComposerDraftStore
      .getState()
      .setModelOptions(THREAD_ID, { codex: { reasoningEffort: "low", fastMode: true } });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-effort-step" as MessageId,
        targetText: "Effort target",
      }),
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          keybindings: [
            createModKeybinding("composer.effortUp", "arrowup"),
            createModKeybinding("composer.effortDown", "arrowdown"),
          ],
        };
      },
    });
    try {
      const editor = await waitForComposerEditor();
      await userEvent.click(editor);
      const useMetaForMod = isMacPlatform(navigator.platform);
      await userEvent.keyboard(
        useMetaForMod ? "{Meta>}{ArrowUp}{/Meta}" : "{Control>}{ArrowUp}{/Control}",
      );
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.modelOptions?.codex,
        ).toMatchObject({ reasoningEffort: "medium", fastMode: true }),
      );
      await vi.waitFor(() =>
        expect(getDispatchCommandRequests("thread.meta.update")).toContainEqual(
          expect.objectContaining({
            command: expect.objectContaining({
              threadId: THREAD_ID,
              modelSelection: expect.objectContaining({
                options: expect.arrayContaining([{ id: "reasoningEffort", value: "medium" }]),
              }),
            }),
          }),
        ),
      );
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowUp",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(
        useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.modelOptions?.codex
          ?.reasoningEffort,
      ).toBe("medium");
      await userEvent.keyboard(
        useMetaForMod ? "{Meta>}{ArrowDown}{/Meta}" : "{Control>}{ArrowDown}{/Control}",
      );
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.modelOptions?.codex
            ?.reasoningEffort,
        ).toBe("low"),
      );
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
        "Keep this draft",
      );
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("applies favorite presets by number and cycles them with their pinned efforts", async () => {
    persistAppSettings({
      favorites: [
        { provider: "codex", model: "gpt-5.4", effort: "low" },
        { provider: "codex", model: "gpt-5.5", effort: "xhigh" },
      ],
    });
    useComposerDraftStore.getState().setPrompt(THREAD_ID, "Keep this draft");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-favorite-presets" as MessageId,
        targetText: "Favorite presets target",
      }),
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          keybindings: [
            {
              command: "model.favorite.1",
              shortcut: {
                key: "1",
                metaKey: false,
                ctrlKey: true,
                shiftKey: false,
                altKey: false,
                modKey: false,
              },
              whenAst: { type: "not", node: { type: "identifier", name: "modelPickerOpen" } },
            },
            {
              command: "model.favorite.next",
              shortcut: {
                key: "arrowright",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: true,
                modKey: true,
              },
            },
          ],
        };
      },
    });
    const draft = () => useComposerDraftStore.getState().draftsByThreadId[THREAD_ID];
    const useMetaForMod = isMacPlatform(navigator.platform);
    const next = useMetaForMod
      ? "{Meta>}{Alt>}{ArrowRight}{/Alt}{/Meta}"
      : "{Control>}{Alt>}{ArrowRight}{/Alt}{/Control}";
    try {
      const editor = await waitForComposerEditor();
      await userEvent.click(editor);
      await userEvent.keyboard("{Control>}1{/Control}");
      await vi.waitFor(() => {
        expect(draft()?.model).toBe("gpt-5.4");
        expect(draft()?.modelOptions?.codex).toMatchObject({ reasoningEffort: "low" });
      });
      await vi.waitFor(() => expect(document.body.textContent ?? "").toContain("· low (1/2)"));

      await userEvent.keyboard(next);
      await vi.waitFor(() => {
        expect(draft()?.model).toBe("gpt-5.5");
        expect(draft()?.modelOptions?.codex).toMatchObject({ reasoningEffort: "xhigh" });
      });

      await userEvent.keyboard(next);
      await vi.waitFor(() => {
        expect(draft()?.model).toBe("gpt-5.4");
        expect(draft()?.modelOptions?.codex).toMatchObject({ reasoningEffort: "low" });
      });
      expect(draft()?.prompt).toBe("Keep this draft");
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends an explicit Codex effort for an untouched draft", async () => {
    // The draft stores no effort; the turn must still name the shown one so a
    // session reporting another default cannot substitute it.
    useComposerDraftStore.getState().setPrompt(THREAD_ID, "explicit effort");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-explicit-effort" as MessageId,
        targetText: "explicit effort target",
      }),
    });
    try {
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
      );
      const command = getSubmittedTurnCommand(
        getDispatchCommandRequests("thread.turn.start")[0]!,
      ) as { modelSelection?: { instanceId?: string; options?: unknown } } | undefined;
      expect(command?.modelSelection?.instanceId).toBe("codex");
      expect(command?.modelSelection?.options).toContainEqual({
        id: "reasoningEffort",
        value: "high",
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { model: "gpt-5.4", source: "draft", reset: false, unscoped: false },
    { model: "5.4", source: "draft", reset: false, unscoped: false },
    { model: "gpt-5.4", source: "project", reset: false, unscoped: false },
    { model: "5.4", source: "project", reset: true, unscoped: false },
    { model: "gpt-5.5", source: "draft", reset: false, unscoped: false },
    { model: "gpt-5.5", source: "draft", reset: false, unscoped: true },
  ])(
    "keeps $source effort visible and dispatchable on same-driver fallback from $model (reset=$reset, unscoped=$unscoped)",
    async ({ model, source, reset, unscoped }) => {
      useComposerDraftStore.setState({
        draftThreadsByThreadId: {
          [THREAD_ID]: {
            projectId: PROJECT_ID,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "main",
            worktreePath: null,
            envMode: "local",
          },
        },
        projectDraftThreadIdByProjectId: { [PROJECT_ID]: THREAD_ID },
      });
      const fallback = ProviderInstanceId.make("codex_work");
      const snapshot = createDraftOnlySnapshot();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          projects: snapshot.projects.map((project) => ({
            ...project,
            defaultModelSelection: {
              instanceId: unscoped ? fallback : ProviderInstanceId.make("codex"),
              model: source === "draft" ? "gpt-5.4" : model,
              options: [{ id: "reasoningEffort", value: "low" }],
            },
          })),
        },
        configureFixture: (fixture) => {
          const stock = createTestServerProvider("codex", {
            models: ["gpt-5.4", "gpt-5.5"].map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Effort",
                    type: "select",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High", isDefault: true },
                    ],
                  },
                ],
              },
            })),
          });
          fixture.serverConfig = {
            ...fixture.serverConfig,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                [stock.instanceId]: { driver: stock.driver, enabled: false },
                [fallback]: { driver: stock.driver, enabled: true },
              },
            },
            providers: [
              { ...stock, enabled: false },
              { ...stock, instanceId: fallback },
            ],
          };
        },
      });
      try {
        const draft = useComposerDraftStore.getState();
        draft.setProvider(THREAD_ID, "codex");
        if (!unscoped) draft.setProviderInstance(THREAD_ID, ProviderInstanceId.make("codex"));
        draft.setModel(THREAD_ID, model);
        if (source === "draft") {
          draft.setModelOptions(THREAD_ID, { codex: { reasoningEffort: "low" } });
        }
        draft.setPrompt(THREAD_ID, "Keep my effort");
        const send = await waitForSendButton();
        await vi.waitFor(() =>
          expect(
            document
              .querySelector('[data-composer-control="effort"]')
              ?.getAttribute("data-effort-level"),
          ).toBe("low"),
        );
        if (reset) {
          // The default effort choice intentionally clears the stored options.
          draft.setModelOptions(THREAD_ID, null);
          await vi.waitFor(() =>
            expect(
              document
                .querySelector('[data-composer-control="effort"]')
                ?.getAttribute("data-effort-level"),
            ).toBe("high"),
          );
        }
        await vi.waitFor(() => expect(send.disabled).toBe(false));
        send.click();
        await vi.waitFor(() =>
          expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
        );
        const command = getSubmittedTurnCommand(
          getDispatchCommandRequests("thread.turn.start")[0]!,
        ) as {
          modelSelection?: { instanceId: string; model: string; options?: unknown };
        };
        expect(command.modelSelection).toMatchObject({
          instanceId: fallback,
          model: model === "5.4" ? "gpt-5.4" : model,
        });
        expect(command.modelSelection?.options).toContainEqual({
          id: "reasoningEffort",
          value: reset ? "high" : "low",
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  // Upstream ports and scheduled tasks create threads on the server, so only
  // the thread's selection knows the chosen effort.
  async function mountThreadWithSavedLowEffort() {
    useComposerDraftStore.getState().setPrompt(THREAD_ID, "follow up");
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-thread-effort" as MessageId,
      targetText: "thread effort target",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          model: "gpt-5.4",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        })),
      },
    });
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.modelOptions?.codex
          ?.reasoningEffort,
      ).toBe("low"),
    );
    return mounted;
  }

  async function sendAndReadCodexEffort() {
    (await waitForSendButton()).click();
    await vi.waitFor(() => expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1));
    const command = getSubmittedTurnCommand(getDispatchCommandRequests("thread.turn.start")[0]!) as
      | {
          modelSelection?: { options?: ReadonlyArray<{ id: string; value: unknown }> };
          modelOptions?: { codex?: { reasoningEffort?: string } };
        }
      | undefined;
    return {
      selection: command?.modelSelection?.options?.find((option) => option.id === "reasoningEffort")
        ?.value,
      modelOptions: command?.modelOptions?.codex?.reasoningEffort,
    };
  }

  it("keeps the effort of a thread created without a local draft", async () => {
    const mounted = await mountThreadWithSavedLowEffort();
    try {
      expect(await sendAndReadCodexEffort()).toEqual({ selection: "low", modelOptions: "low" });
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the model's default effort picked after seeding a thread's effort", async () => {
    const mounted = await mountThreadWithSavedLowEffort();
    try {
      // Clearing an explicit selection restores the implicit composer default (High).
      useComposerDraftStore.getState().setModelOptions(THREAD_ID, null);
      expect(await sendAndReadCodexEffort()).toEqual({ selection: "high", modelOptions: "high" });
      expect(
        useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.modelOptions ?? null,
      ).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends literal handles and quoted paths without workspace authorization", async () => {
    const prompt = 'Use @creditornot/wolt-auth and @scope/package with @"src/main.ts" please ';
    useComposerDraftStore.getState().setPrompt(THREAD_ID, prompt);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-literal-at" as MessageId,
        targetText: "literal at target",
      }),
    });
    try {
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
      );
      expect(
        wsRequests.filter((request) => request._tag === WS_METHODS.projectsAuthorizeEntry),
      ).toEqual([]);
      const command = getSubmittedTurnCommand(getDispatchCommandRequests("thread.turn.start")[0]!);
      expect(command?.message?.text).toBe(prompt.trim());
    } finally {
      await mounted.cleanup();
    }
  });

  it("drops a linked PR as a context chip and sends only after explicit submission", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-pr-drag" as MessageId,
        targetText: "PR target",
      }),
    });
    try {
      const transfer = new DataTransfer();
      const url = "https://github.com/org/repo/pull/7";
      const raw = `[PR #7](${url})`;
      expect(writePullRequestReferenceDrag(transfer, url)).toBe(true);
      (await waitForComposerShell()).dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
        }),
      );
      await vi.waitFor(() => {
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          `${raw} `,
        );
        expect(document.querySelector("[data-composer-pr-reference]")?.textContent).toBe(
          "org/repo#7",
        );
      });
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
      expect(
        wsRequests.filter((request) => request._tag === WS_METHODS.projectsAuthorizeEntry),
      ).toEqual([]);
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
      );
      const command = getSubmittedTurnCommand(getDispatchCommandRequests("thread.turn.start")[0]!);
      expect(command?.message?.text).toBe(raw);
      expect(
        wsRequests.filter((request) => request._tag === WS_METHODS.projectsAuthorizeEntry),
      ).toEqual([]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("drops dragged threads as reference chips and keeps the canonical text through send", async () => {
    const toast = vi.spyOn(toastManager, "add");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-thread-drag" as MessageId,
        targetText: "Thread target",
      }),
    });
    const dropThreads = async (threads: Array<{ threadId: string; title: string }>) => {
      const transfer = new DataTransfer();
      expect(writeThreadReferenceDrag(transfer, threads)).toBe(true);
      (await waitForComposerShell()).dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
    };
    const promptOf = () => useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt;
    try {
      await dropThreads([{ threadId: THREAD_ID, title: "Self" }]);
      await vi.waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({ type: "info", title: "A thread can't reference itself." }),
        ),
      );
      expect(promptOf() ?? "").toBe("");

      await dropThreads([
        { threadId: "source-a", title: "Source A" },
        { threadId: "source-b", title: "Source B" },
      ]);
      const first = `[Source A](${promptLinkScheme}://thread/source-a)`;
      const second = `[Source B](${promptLinkScheme}://thread/source-b)`;
      await vi.waitFor(() => {
        expect(promptOf()).toBe(`${first} ${second} `);
        expect(document.querySelectorAll("[data-composer-thread-reference]")).toHaveLength(2);
      });

      // A thread already referenced is not added twice.
      await dropThreads([{ threadId: "source-a", title: "Source A" }]);
      expect(promptOf()).toBe(`${first} ${second} `);

      // The cap counts references already in the prompt.
      await dropThreads(
        Array.from({ length: 10 }, (_, index) => ({ threadId: `extra-${index}`, title: "Extra" })),
      );
      await vi.waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({ title: "Up to 10 thread references per message." }),
        ),
      );
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-composer-thread-reference]")).toHaveLength(10),
      );
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);

      const expected = promptOf()!.trim();
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
      );
      const command = getSubmittedTurnCommand(getDispatchCommandRequests("thread.turn.start")[0]!);
      expect(command?.message?.text).toBe(expected);
    } finally {
      toast.mockRestore();
      await mounted.cleanup();
    }
  });

  it("pastes copied thread links as context chips without sending", async () => {
    const toast = vi.spyOn(toastManager, "add");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-thread-link-paste" as MessageId,
        targetText: "Thread target",
      }),
    });
    const paste = async (id: string) => {
      const transfer = new DataTransfer();
      transfer.setData("text/plain", `${promptLinkScheme}://thread/${id}`);
      (await waitForComposerEditor()).dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }),
      );
    };
    const promptOf = () => useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt;
    try {
      (await waitForComposerEditor()).focus();
      await paste("source-a");
      await vi.waitFor(() => {
        expect(promptOf()).toBe(`[Thread](${promptLinkScheme}://thread/source-a) `);
        expect(document.querySelectorAll("[data-composer-thread-reference]")).toHaveLength(1);
      });
      const previous = promptOf();
      await paste("source-a");
      await paste(THREAD_ID);
      await waitForLayout();
      await vi.waitFor(() => {
        expect(promptOf()).toBe(previous);
        expect(document.querySelectorAll("[data-composer-thread-reference]")).toHaveLength(1);
        expect(
          (document.querySelector('[data-testid="composer-editor"]')?.textContent ?? "").includes(
            "://",
          ),
        ).toBe(false);
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "info",
            title: "A thread can't reference itself.",
          }),
        );
      });
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      toast.mockRestore();
      await mounted.cleanup();
    }
  });

  it.each(
    [
      { name: "in the middle", start: 6, end: 6, expected: "Before [Thread](LINK) selected After" },
      {
        name: "over a forward selection",
        start: 7,
        end: 15,
        expected: "Before [Thread](LINK) After",
      },
      {
        name: "over a backward selection",
        start: 15,
        end: 7,
        expected: "Before [Thread](LINK) After",
      },
    ].flatMap((testCase) => [false, true].map((windowFocus) => ({ ...testCase, windowFocus }))),
  )(
    "pastes a thread link $name (window focus=$windowFocus)",
    async ({ start, end, expected, windowFocus }) => {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Before selected After");
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-link-selection" as MessageId,
          targetText: "Target",
        }),
      });
      try {
        const editor = await waitForComposerEditor();
        editor.focus();
        await waitForLayout();
        const text = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT).nextNode()!;
        window.getSelection()!.setBaseAndExtent(text, start, text, end);
        if (windowFocus) {
          window.dispatchEvent(new Event("focus"));
          await waitForLayout();
        }
        const transfer = new DataTransfer();
        const link = `${promptLinkScheme}://thread/source-a`;
        transfer.setData("text/plain", link);
        editor.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }),
        );
        await vi.waitFor(() => {
          expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
            expected.replace("LINK", link),
          );
          expect(document.querySelectorAll("[data-composer-thread-reference]")).toHaveLength(1);
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("counts thread references after replacing the selected draft", async () => {
    const links = Array.from(
      { length: 10 },
      (_, i) => `[Thread](${promptLinkScheme}://thread/source-${i})`,
    ).join(" ");
    useComposerDraftStore.getState().setPrompt(THREAD_ID, links);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-link-limit" as MessageId,
        targetText: "Target",
      }),
    });
    try {
      const editor = await waitForComposerEditor();
      await vi.waitFor(() =>
        expect(editor.querySelectorAll("[data-composer-thread-reference]")).toHaveLength(10),
      );
      editor.focus();
      await userEvent.keyboard(
        isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
      );
      await waitForLayout();
      const transfer = new DataTransfer();
      transfer.setData("text/plain", `${promptLinkScheme}://thread/source-0`);
      editor.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }),
      );
      await vi.waitFor(() => {
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          `[Thread](${promptLinkScheme}://thread/source-0) `,
        );
        expect(editor.querySelectorAll("[data-composer-thread-reference]")).toHaveLength(1);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([false, true])("copies the thread reference shortcut with a PR: %s", async (withPr) => {
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const url = "https://github.com/example/repo/pull/123";
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-copy-shortcut" as MessageId,
        targetText: "Target",
      }),
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          keybindings: [createModKeybinding("thread.copyReference", "y")],
        };
        next.resolveWsRequest = (body) =>
          body._tag === WS_METHODS.gitStatus
            ? {
                type: "result",
                result: {
                  branch: "main",
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: withPr
                    ? {
                        url,
                        number: 123,
                        title: "PR",
                        state: "open",
                        baseBranch: "main",
                        headBranch: "feature",
                      }
                    : null,
                },
              }
            : null;
      },
    });
    try {
      await waitForComposerEditor();
      const mac = isMacPlatform(navigator.platform);
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "y",
          metaKey: mac,
          ctrlKey: !mac,
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.waitFor(() =>
        expect(copy).toHaveBeenCalledWith(
          withPr ? url : `${promptLinkScheme}://thread/${THREAD_ID}`,
        ),
      );
    } finally {
      copy.mockRestore();
      await mounted.cleanup();
    }
  });

  it.each(["Thread ID", "Thread link"])(
    "copies %s separately from the thread menu",
    async (label) => {
      const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-copy-menu" as MessageId,
          targetText: "Target",
        }),
      });
      try {
        await waitForComposerEditor();
        await page.getByRole("button", { name: "Thread actions", exact: true }).click();
        await page.getByRole("menuitem", { name: "Copy", exact: true }).hover();
        await page.getByRole("menuitem", { name: label, exact: true }).click();
        await vi.waitFor(() =>
          expect(copy).toHaveBeenCalledWith(
            label === "Thread ID" ? THREAD_ID : `${promptLinkScheme}://thread/${THREAD_ID}`,
          ),
        );
      } finally {
        copy.mockRestore();
        await mounted.cleanup();
      }
    },
  );

  it("refuses an invalid thread drag payload", async () => {
    const toast = vi.spyOn(toastManager, "add");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-thread-drag-invalid" as MessageId,
        targetText: "Thread target",
      }),
    });
    try {
      const transfer = new DataTransfer();
      transfer.setData(F5_THREAD_REFERENCE_MIME, JSON.stringify({ version: 2, threads: [] }));
      (await waitForComposerShell()).dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
      await vi.waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "error",
            title: "Unable to add the thread reference to chat.",
          }),
        ),
      );
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "").toBe("");
    } finally {
      toast.mockRestore();
      await mounted.cleanup();
    }
  });

  it("inserts an authorized internal file drag and reauthorizes the mention before send", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-internal-file-drag" as MessageId,
        targetText: "internal file drag target",
      }),
    });

    try {
      const transfer = new DataTransfer();
      writeFileTreeDragMention(transfer, {
        projectId: PROJECT_ID,
        workspaceIdentity: workspaceIdentityForRoot(PROJECT_ID, "/repo/project"),
        relativePath: "src/index.ts",
      });
      (await waitForComposerShell()).dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
        }),
      );

      await vi.waitFor(() => {
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          "@src/index.ts ",
        );
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.mentions).toEqual([
          expect.objectContaining({ path: "src/index.ts", start: 0, end: 13 }),
        ]);
      });
      expect(
        wsRequests.filter((request) => request._tag === WS_METHODS.projectsAuthorizeEntry),
      ).toContainEqual(
        expect.objectContaining({
          cwd: "/repo/project",
          relativePath: "src/index.ts",
          kind: "file",
        }),
      );

      (await waitForSendButton()).click();
      await vi.waitFor(() => {
        const authorizationRequests = wsRequests.filter(
          (request) => request._tag === WS_METHODS.projectsAuthorizeEntry,
        );
        expect(authorizationRequests.length).toBeGreaterThanOrEqual(2);
        expect(authorizationRequests).toContainEqual(
          expect.objectContaining({
            cwd: "/repo/project",
            relativePath: "src/index.ts",
          }),
        );
      });
      await vi.waitFor(() => {
        expect(useComposerMentionHistoryStore.getState().entries).toEqual([
          expect.objectContaining({
            threadId: THREAD_ID,
            promptLength: "@src/index.ts".length,
            mentions: [expect.objectContaining({ path: "src/index.ts", start: 0, end: 13 })],
          }),
        ]);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["length", "dispatch"])(
    "does not retain mention history after %s rejection",
    async (rejection) => {
      if (rejection === "length") setTestInputLimit(10);
      const prompt = "Read @src/main.ts and investigate";
      const mentions = [createComposerMention("src/main.ts", 5)];
      useComposerDraftStore.getState().setPrompt(THREAD_ID, prompt, mentions);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "rejection-user" as MessageId,
          targetText: "Previous message",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.resolveWsRequest = (body) =>
            rejection === "dispatch" && getSubmittedTurnCommand(body)
              ? { type: "error", message: "Test admission rejected" }
              : undefined;
        },
      });
      try {
        const sendButton = await waitForSendButton();
        sendButton.click();
        await expect
          .element(
            page
              .getByText(
                rejection === "length"
                  ? /exceeds the 10 character provider input limit/
                  : /Test admission rejected/,
              )
              .first(),
          )
          .toBeVisible();
        expect(useComposerMentionHistoryStore.getState().entries).toEqual([]);
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.mentions).toEqual(
          mentions,
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("uploads a picked PDF before sending and persists only its upload reference", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "picked-file" as MessageId,
        targetText: "existing",
        fillerPairCount: 1,
        targetPairIndex: 0,
      }),
    });
    try {
      await waitForComposerShell();
      const input = document.querySelector<HTMLInputElement>('input[aria-label="Attach files"]');
      expect(input).not.toBeNull();
      const transfer = new DataTransfer();
      transfer.items.add(new File(["%PDF-1.7\nfixture"], "notes.pdf", { type: "application/pdf" }));
      input!.files = transfer.files;
      input!.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() => {
        const saved =
          useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.persistedAttachments;
        expect(saved).toEqual([
          expect.objectContaining({ name: "notes.pdf", dataUrl: "", uploadId: expect.any(String) }),
        ]);
      });
      const send = await waitForSendButton();
      await vi.waitFor(() => expect(send.disabled).toBe(false));
      send.click();
      await vi.waitFor(() => {
        const dispatch = getDispatchCommandRequests("thread.turn.start");
        expect(dispatch).toHaveLength(1);
        expect(dispatch[0]?.command).toMatchObject({
          message: { attachments: [{ type: "upload", uploadId: expect.any(String) }] },
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers Attach files in the + menu rather than as a separate footer button", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "attach-menu" as MessageId,
        targetText: "existing",
        fillerPairCount: 1,
        targetPairIndex: 0,
      }),
    });
    try {
      await waitForComposerShell();
      const footer = document.querySelector<HTMLElement>('[data-chat-composer-footer="true"]')!;
      expect(
        Array.from(footer.querySelectorAll("button")).some((button) =>
          /attach files/i.test(button.getAttribute("aria-label") ?? button.textContent ?? ""),
        ),
      ).toBe(false);
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await expect
        .element(page.getByRole("menuitem", { name: "Attach files…", exact: true }))
        .toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers Compact conversation at every composer width", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "compact-entry" as MessageId,
        targetText: "existing",
        fillerPairCount: 1,
        targetPairIndex: 0,
      }),
    });
    const compactItem = page.getByRole("menuitem", { name: "Compact conversation", exact: true });
    try {
      await waitForComposerShell();
      // Wide: the + menu carries it.
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await expect.element(compactItem).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(compactItem).not.toBeInTheDocument();

      // Compact: the controls menu carries it, and the + menu does not repeat it.
      await mounted.setViewport({ name: "narrow", width: 560, height: 1_100 });
      const more = page.getByRole("button", { name: "More composer controls" });
      await expect.element(more).toBeVisible();
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await expect
        .element(page.getByRole("menuitem", { name: "Attach files…", exact: true }))
        .toBeVisible();
      expect(compactItem.elements()).toHaveLength(0);
      await userEvent.keyboard("{Escape}");
      await more.click();
      await expect.element(compactItem).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends file-only drafts with workspace-relative attachment paths and a filename title fallback", async () => {
    const absoluteFilePath = "/repo/project/apps/web/src/components/file-only-send.tsx";
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });
    useComposerDraftStore.getState().addFilePaths(THREAD_ID, [absoluteFilePath]);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
    });

    try {
      const sendButton = await waitForSendButton();
      await vi.waitFor(
        () => {
          expect(sendButton.disabled).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
      sendButton.click();

      await vi.waitFor(
        () => {
          const dispatchRequests = getDispatchCommandRequests("thread.turn.start");
          expect(dispatchRequests).toHaveLength(1);

          const dispatchCommand = dispatchRequests[0]?.command as
            | {
                message?: { text?: string };
                titleSourceText?: string;
              }
            | undefined;
          expect(dispatchCommand?.titleSourceText).toBe("file-only-send.tsx");
          expect(dispatchCommand?.message?.text).toBe(
            appendAttachedFilesToPrompt("", ["apps/web/src/components/file-only-send.tsx"]),
          );
          expect(dispatchCommand?.message?.text).not.toContain(absoluteFilePath);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps absolute attachment paths for file-only drafts outside the workspace", async () => {
    const absoluteFilePath = "/outside/repo/external-notes.md";
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });
    useComposerDraftStore.getState().addFilePaths(THREAD_ID, [absoluteFilePath]);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
    });

    try {
      const sendButton = await waitForSendButton();
      await vi.waitFor(
        () => {
          expect(sendButton.disabled).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
      sendButton.click();

      await vi.waitFor(
        () => {
          const dispatchRequests = getDispatchCommandRequests("thread.turn.start");
          expect(dispatchRequests).toHaveLength(1);

          const dispatchCommand = dispatchRequests[0]?.command as
            | {
                message?: { text?: string };
                titleSourceText?: string;
              }
            | undefined;
          expect(dispatchCommand?.titleSourceText).toBe("external-notes.md");
          expect(dispatchCommand?.message?.text).toBe(
            appendAttachedFilesToPrompt("", [absoluteFilePath]),
          );
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends $PATH on Enter without opening skills for Claude", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: "currency-user" as MessageId,
      targetText: "Hello",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [createTestServerProvider("claudeAgent", { checkedAt: NOW_ISO })],
        };
      },
      snapshot: {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          model: "claude-sonnet-4-6",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          },
          session: thread.session
            ? {
                ...thread.session,
                providerName: "claudeAgent",
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              }
            : null,
        })),
      },
    });
    try {
      const editor = await waitForComposerEditor();
      await page.elementLocator(editor).fill("$PATH");
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe("$PATH"),
      );
      await vi.waitFor(async () => expect((await waitForSendButton()).disabled).toBe(false));
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.waitFor(() =>
        expect(getDispatchCommandRequests("thread.turn.start")).toContainEqual(
          expect.objectContaining({
            command: expect.objectContaining({
              message: expect.objectContaining({ text: "$PATH" }),
            }),
          }),
        ),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("queues the exact Claude /compact command during a running turn", async () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const model = "claude-sonnet-4-6";
    const idle = createSnapshotForTargetUser({
      targetMessageId: "compact-while-running" as MessageId,
      targetText: "Existing conversation",
      fillerPairCount: 1,
      targetPairIndex: 0,
    });
    const snapshot = {
      ...idle,
      threads: idle.threads.map((thread) => ({
        ...thread,
        model,
        modelSelection: { instanceId, model },
        session: {
          ...thread.session!,
          providerName: "claudeAgent" as const,
          providerInstanceId: instanceId,
        },
      })),
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (fixture) => {
        fixture.serverConfig = {
          ...fixture.serverConfig,
          providers: [
            createTestServerProvider("claudeAgent", {
              checkedAt: NOW_ISO,
              models: [
                { slug: model, name: "Claude Sonnet 4.6", isCustom: false, capabilities: null },
              ],
              slashCommands: [
                { name: "autocompact", description: "Configure automatic compaction" },
                { name: "compact", description: "Compact this conversation" },
              ],
            }),
          ],
        };
      },
    });
    try {
      const editor = page.getByTestId("composer-editor");
      const compact = page.getByRole("option", { name: /^\/compact\b/ });
      const autoCompact = page.getByRole("option", { name: /^\/autocompact\b/ });
      await editor.fill("/compa");
      await expect.element(autoCompact).toHaveAttribute("aria-selected", "true");
      await userEvent.keyboard("{ArrowDown}");
      await expect.element(compact).toHaveAttribute("aria-selected", "true");
      await userEvent.keyboard("c");
      await expect.element(editor).toHaveTextContent(/^\/compac$/);
      await expect.element(compact).toHaveAttribute("aria-selected", "true");
      // Clearing can leave a character when fill's select-all lands before the editor settles
      // its selection, so clear until the editor is empty.
      await vi.waitFor(
        async () => {
          await editor.fill("");
          expect(editor.element().textContent).toBe("");
        },
        { timeout: 8_000, interval: 100 },
      );
      await expect.element(compact).not.toBeInTheDocument();
      await editor.fill("/compa");
      await expect.element(compact).toBeVisible();

      useStore.getState().syncServerReadModel({
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          session: {
            ...thread.session,
            status: "running",
            activeTurnId: TurnId.makeUnsafe("compact-running-turn"),
          },
        })),
      });
      await expect
        .element(page.getByRole("button", { name: "Stop generation", exact: true }))
        .toBeVisible();
      await expect.element(compact).toBeVisible();
      await userEvent.keyboard("ct");
      await expect.element(editor).toHaveTextContent(/^\/compact$/);
      await expect.element(compact).toHaveAttribute("aria-selected", "true");
      await userEvent.keyboard("{Enter}");
      await expect.element(editor).toHaveTextContent(/^\/compact\s*$/);
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(getDispatchCommandRequests("thread.turn.start")).toContainEqual(
          expect.objectContaining({
            _tag: WS_METHODS.nextTurnQueueSubmit,
            intent: "auto",
            command: expect.objectContaining({
              message: expect.objectContaining({ text: "/compact" }),
            }),
          }),
        );
      });
      expect(getDispatchCommandRequests("thread.compact.request")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("inserts a Codex skill mid-prompt with dollar syntax", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithCodexRuntimeSkills(),
    });
    try {
      const editor = await waitForComposerEditor();
      await page.elementLocator(editor).fill("Please use $rev");
      await vi.waitFor(() => expect(document.body.textContent).toContain("/review"));
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          "Please use $review ",
        ),
      );
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("searches slash skills mid-message without offering commands or opening on paths", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithCodexRuntimeSkills(),
    });

    try {
      const editor = await waitForComposerEditor();
      await page.elementLocator(editor).fill("Please run /rev");
      const list = page.getByRole("listbox", { name: "Commands" });
      await expect.element(list).toBeVisible();
      await vi.waitFor(() => {
        const options = [...list.element().querySelectorAll('[role="option"]')].map(
          (option) => option.textContent ?? "",
        );
        expect(options.some((label) => label.includes("review"))).toBe(true);
        expect(options.some((label) => /\bplan\b|\bmodel\b/i.test(label))).toBe(false);
      });

      await page.elementLocator(editor).fill("Look in /Users/me/project");
      await vi.waitFor(() =>
        expect(document.querySelector("[data-composer-command-drawer]")).toBeNull(),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("inserts an MCP prompt for review and sends a chosen MCP resource's text with the message", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-mcp-composer" as MessageId,
        targetText: "mcp composer",
      }),
      configureFixture: (current) => {
        current.resolveWsRequest = (body) => {
          if (body._tag === WS_METHODS.mcpListComposerPrompts)
            return {
              type: "result",
              result: {
                servers: [
                  {
                    serverName: "docs",
                    prompts: [
                      {
                        name: "summarize",
                        title: "Summarize a topic",
                        arguments: [{ name: "topic", required: true }],
                      },
                    ],
                  },
                ],
              },
            };
          if (body._tag === WS_METHODS.mcpCompleteComposerPrompt)
            return { type: "result", result: { values: ["release notes"] } };
          if (body._tag === WS_METHODS.mcpGetComposerPrompt)
            return {
              type: "result",
              result: {
                text: `Summarize ${(body as { arguments?: { topic?: string } }).arguments?.topic}`,
                omitted: 0,
              },
            };
          if (body._tag === WS_METHODS.mcpListComposerResources)
            return {
              type: "result",
              result: {
                servers: [
                  {
                    serverName: "docs",
                    resources: [{ uri: "doc://guide", name: "guide", title: "Style guide" }],
                    truncated: false,
                  },
                ],
              },
            };
          if (body._tag === WS_METHODS.mcpReadComposerResource)
            return {
              type: "result",
              result: {
                contents: [
                  {
                    kind: "text",
                    uri: "doc://guide",
                    // Larger than a whole message: cut to fit instead of blocking the send.
                    text: `Use short sentences.\n${"x".repeat(150_000)}`,
                    truncated: false,
                  },
                ],
                omitted: 0,
              },
            };
          return null;
        };
      },
    });

    try {
      const editor = await waitForComposerEditor();
      await page.elementLocator(editor).fill("/docs:sum");
      const commands = page.getByRole("listbox", { name: "Commands" });
      await expect.element(commands.getByText("/docs:summarize")).toBeVisible();
      await commands.getByText("/docs:summarize").click();

      const dialog = page.getByRole("dialog", { name: "/docs:summarize" });
      await expect.element(dialog).toBeVisible();
      await dialog.getByLabelText(/topic/).fill("release notes");
      await vi.waitFor(() =>
        expect(wsRequests).toContainEqual(
          expect.objectContaining({
            _tag: WS_METHODS.mcpCompleteComposerPrompt,
            serverName: "docs",
            argument: "topic",
          }),
        ),
      );
      await dialog.getByRole("button", { name: "Insert prompt" }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      // The prompt is put in the composer for review, never sent.
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          "Summarize release notes",
        ),
      );
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);

      await page.elementLocator(editor).fill("Follow @sty");
      const files = page.getByRole("listbox", { name: "Files and folders" });
      await expect.element(files.getByText("Style guide")).toBeVisible();
      await files.getByText("Style guide").click();
      await expect.element(page.getByText("docs: Style guide", { exact: true })).toBeVisible();

      const sendButton = await waitForSendButton();
      await vi.waitFor(() => expect(sendButton.disabled).toBe(false));
      sendButton.click();
      await vi.waitFor(
        () => {
          const command = getDispatchCommandRequests("thread.turn.start")[0]?.command as
            | { message?: { text?: string } }
            | undefined;
          expect(command?.message?.text).toContain(
            "Follow [@docs: Style guide](mcp-resource://docs/",
          );
          const text = command?.message?.text ?? "";
          expect(text).toContain(
            "MCP resource doc://guide from docs:\n```\nUse short sentences.\n",
          );
          expect(text).toContain("[Truncated: the rest did not fit in the message.]");
          expect(text.length).toBeLessThanOrEqual(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("rewrites Codex runtime slash skills to dollar syntax when sending", async () => {
    const typedPrompt = "/review current diff";

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithCodexRuntimeSkills(),
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, typedPrompt);

      const sendButton = await waitForSendButton();
      await vi.waitFor(
        () => {
          expect(sendButton.disabled).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
      sendButton.click();

      await vi.waitFor(
        () => {
          const dispatchRequests = getDispatchCommandRequests("thread.turn.start");
          expect(dispatchRequests).toHaveLength(1);

          const dispatchCommand = dispatchRequests[0]?.command as
            | {
                message?: { text?: string; skillCall?: unknown };
                titleSourceText?: string;
              }
            | undefined;
          expect(dispatchCommand?.titleSourceText).toBe(typedPrompt);
          expect(dispatchCommand?.message?.text).toBe("$review current diff");
          expect(dispatchCommand?.message?.skillCall).toEqual({ name: "review" });
          expect(document.querySelector('[aria-label="/review"]')).not.toBeNull();
          expect(document.body.textContent).toContain("current diff");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("warns when sending text while omitting expired terminal pills", async () => {
    const expiredLabel = "Terminal 1 line 4";
    useComposerDraftStore.getState().addTerminalContext(
      THREAD_ID,
      createTerminalContext({
        id: "ctx-expired-send-warning",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 4,
        text: "",
      }),
    );
    useComposerDraftStore
      .getState()
      .setPrompt(THREAD_ID, `yoo${INLINE_TERMINAL_CONTEXT_PLACEHOLDER}waddup`);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-expired-pill-warning" as MessageId,
        targetText: "expired pill warning target",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(expiredLabel);
        },
        { timeout: 8_000, interval: 16 },
      );

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(
            "Expired terminal context omitted from message",
          );
          expect(document.body.textContent).not.toContain(expiredLabel);
          expect(document.body.textContent).toContain("yoowaddup");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("stops the active turn from the running stop button", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-stop-button-cursor" as MessageId,
        targetText: "stop button cursor target",
        sessionStatus: "running",
      }),
    });

    try {
      const stopButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
        "Unable to find stop generation button.",
      );

      expect(getComputedStyle(stopButton).cursor).toBe("pointer");
      stopButton.click();
      await vi.waitFor(() => {
        expect(getDispatchCommandRequests("thread.turn.interrupt")).toHaveLength(1);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([false, true])(
    "regenerates the active title only when idle (pending: %s)",
    async (pending) => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: MessageId.makeUnsafe("title-shortcut"),
        targetText: "Regenerate title shortcut",
        fillerPairCount: 1,
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) => ({
            ...thread,
            titleRegeneration: pending
              ? { requestId: "pending-title" as never, startedAt: isoAt(201) }
              : null,
          })),
        },
        configureFixture: (next) => {
          next.serverConfig = {
            ...next.serverConfig,
            keybindings: [createModKeybinding("thread.regenerateTitle", "y")],
          };
        },
      });
      try {
        const thread = await waitForElement(
          () =>
            getWsConnectionState().synchronized
              ? document.querySelector(`[data-chat-thread="${THREAD_ID}"]`)
              : null,
          "Waiting for the active thread to synchronize",
          25_000,
        );
        const useMetaForMod = isMacPlatform(navigator.platform);
        const pressShortcut = () => {
          const shortcut = new KeyboardEvent("keydown", {
            key: "y",
            metaKey: useMetaForMod,
            ctrlKey: !useMetaForMod,
            bubbles: true,
            cancelable: true,
          });
          thread.dispatchEvent(shortcut);
          expect(shortcut.defaultPrevented).toBe(true);
        };
        pressShortcut();
        pressShortcut();
        // Wait for a later command on the same connection before counting the shortcut writes.
        await ensureNativeApi().orchestration.dispatchCommand({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe("title-shortcut-test-marker"),
          threadId: THREAD_ID,
          title: "Title shortcut test marker",
        });
        expect(getDispatchCommandRequests("thread.meta.update")).toMatchObject([
          ...(pending ? [] : [{ command: { threadId: THREAD_ID, regenerateTitle: true } }]),
          { command: { threadId: THREAD_ID, title: "Title shortcut test marker" } },
        ]);
      } finally {
        await mounted.cleanup();
      }
    },
    60_000,
  );

  it("keeps bare shortcuts away from a steered working ribbon", async () => {
    const plainKeybinding = (
      command: ServerConfig["keybindings"][number]["command"],
      key: string,
    ): ServerConfig["keybindings"][number] => ({
      ...createModKeybinding(command, key),
      shortcut: { ...createModKeybinding(command, key).shortcut, modKey: false },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-working-ribbon" as MessageId,
        targetText: "working ribbon target",
        sessionStatus: "running",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            plainKeybinding("thread.stop", "escape"),
            plainKeybinding("diff.toggle", "arrowright"),
          ],
        };
      },
    });

    try {
      const grabButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>("[data-working-ribbon-grab]"),
        "Unable to find the working label.",
      );
      const stage = () => document.querySelector<HTMLElement>('[data-slot="working-ribbon"]');
      const locationBefore = mounted.router.state.location.href;

      await userEvent.click(grabButton);
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(stage());
      });
      // Selected after the click: a mousedown outside the sidebar clears it.
      useThreadSelectionStore.getState().toggleThread(THREAD_ID);
      await userEvent.keyboard("{ArrowRight>3/}");
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(stage()).toBeNull();
        expect(document.activeElement).toBe(grabButton);
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(getDispatchCommandRequests("thread.turn.interrupt")).toHaveLength(0);
      expect(mounted.router.state.location.href).toBe(locationBefore);
      expect(useThreadSelectionStore.getState().hasSelection()).toBe(true);

      // Without the ribbon the same bare Escape stops the turn.
      grabButton.blur();
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(getDispatchCommandRequests("thread.turn.interrupt")).toHaveLength(1);
      });
    } finally {
      useThreadSelectionStore.getState().clearSelection();
      await mounted.cleanup();
    }
  });

  it("keeps the new thread selected after clicking the new-thread button", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-new-thread-test" as MessageId,
        targetText: "new thread selection test",
      }),
    });

    try {
      // Wait for the sidebar to render with the project.
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();

      await newThreadButton.click();

      // The route should change to a new draft thread ID.
      const newThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID.",
      );
      const newThreadId = newThreadPath.slice(1) as ThreadId;

      // The composer editor should be present for the new draft thread.
      await waitForComposerEditor();

      // Simulate the snapshot sync arriving from the server after the draft
      // thread has been promoted to a server thread (thread.create + turn.start
      // succeeded). The snapshot now includes the new thread, and the sync
      // should clear the draft without disrupting the route.
      const { syncServerReadModel } = useStore.getState();
      syncServerReadModel(addThreadToSnapshot(fixture.snapshot, newThreadId));

      // Clear the draft now that the server thread exists (mirrors EventRouter behavior).
      useComposerDraftStore.getState().clearDraftThread(newThreadId);

      // The route should still be on the new thread — not redirected away.
      await waitForURL(
        mounted.router,
        (path) => path === newThreadPath,
        "New thread should remain selected after snapshot sync clears the draft.",
      );

      // The empty thread view and composer should still be visible.
      await expect
        .element(page.getByText("Send a message to start the conversation."))
        .toBeInTheDocument();
      await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("restarts an idle agent session from the command palette and rescans providers", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-restart-session" as MessageId,
        targetText: "restart session test",
      }),
    });
    try {
      useCommandPaletteStore.getState().setOpen(true);
      const paletteInput = await waitForElement(
        () => document.querySelector<HTMLInputElement>('[data-testid="command-palette"] input'),
        "Command palette input should render.",
      );
      await page.elementLocator(paletteInput).fill("restart agent");
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="command-palette"]')?.textContent).toContain(
          "Restart agent session",
        ),
      );
      await page.getByText("Restart agent session").click();
      await vi.waitFor(() => {
        expect(getDispatchCommandRequests("thread.session.stop")).toEqual([
          expect.objectContaining({
            command: expect.objectContaining({ type: "thread.session.stop", threadId: THREAD_ID }),
          }),
        ]);
        expect(
          wsRequests.some((request) => request._tag === WS_METHODS.serverRefreshProviders),
        ).toBe(true);
      });
    } finally {
      useCommandPaletteStore.getState().setOpen(false);
      await mounted.cleanup();
    }
  });

  it("opens and closes the Agents panel with the default shortcut", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-agents-shortcut" as MessageId,
        targetText: "agents shortcut test",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
        };
      },
    });

    try {
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      const panel = () =>
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID);

      dispatchAgentsShortcut(composerEditor);
      await vi.waitFor(() => {
        expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "agents" });
      });

      dispatchAgentsShortcut(composerEditor);
      await vi.waitFor(() => {
        expect(panel().surfaces.some((surface) => surface.id === "agents")).toBe(false);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("records the Agents shortcut in the Add action dialog", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-record-agents-shortcut" as MessageId,
      targetText: "record shortcut test",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        projects: snapshot.projects.map((project) => ({
          ...project,
          scripts: [
            { id: "test", name: "Test", command: "ls", icon: "test", runOnWorktreeCreate: false },
          ],
        })),
      },
      configureFixture: (fixture) => {
        fixture.serverConfig = {
          ...fixture.serverConfig,
          keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
        };
      },
    });

    try {
      await page.getByRole("button", { name: "Script actions" }).click();
      await page.getByRole("menuitem", { name: "Add action" }).click();
      const recorder = await waitForElement(
        () => document.querySelector<HTMLInputElement>("#script-keybinding"),
        "The shortcut recorder should be visible.",
      );
      recorder.focus();
      dispatchAgentsShortcut(recorder);
      await expect.element(page.getByLabelText("Keybinding")).toHaveValue("mod+shift+b");
      await expect.element(page.getByText(/conflicts with Toggle Agents panel/)).toBeVisible();
      expect(useRightPanelStore.getState().byThreadId[THREAD_ID]?.activeSurfaceId).not.toBe(
        "agents",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("gives a saved model-picker binding priority over the Agents shortcut", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-model-picker-agents-shortcut" as MessageId,
        targetText: "model picker shortcut test",
      }),
      configureFixture: (fixture) => {
        fixture.serverConfig = {
          ...fixture.serverConfig,
          keybindings: [
            ...DEFAULT_RESOLVED_KEYBINDINGS,
            createModKeybinding("modelPicker.toggle", "b", {
              shiftKey: true,
              whenAst: { type: "identifier", name: "modelPickerOpen" },
            }),
          ],
        };
      },
    });

    try {
      const trigger = await waitForElement(
        () => document.querySelector<HTMLElement>("[data-chat-provider-model-picker]"),
        "The model picker should be visible.",
      );
      await page.elementLocator(trigger).click();
      const search = await waitForElement(
        () => document.querySelector<HTMLInputElement>('input[placeholder="Search models..."]'),
        "The open model picker should show its search field.",
      );
      // The search input owns its keystrokes. Dispatch from the trigger to exercise
      // the thread's bubbling shortcut handler while the picker is open.
      dispatchAgentsShortcut(trigger);
      await vi.waitFor(() => expect(search.isConnected).toBe(false));
      expect(useRightPanelStore.getState().byThreadId[THREAD_ID]?.activeSurfaceId).not.toBe(
        "agents",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("creates a new thread from the global chat.new shortcut", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-chat-shortcut-test" as MessageId,
        targetText: "chat shortcut test",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            createModKeybinding("chat.new", "n", {
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "terminalFocus" },
              },
            }),
          ],
        };
      },
    });

    try {
      await expect.element(page.getByTestId("new-thread-button")).toBeInTheDocument();
      await vi.waitFor(() =>
        expect(wsRequests.some((request) => request._tag === WS_METHODS.serverGetConfig)).toBe(
          true,
        ),
      );
      await waitForLayout();
      const useMetaForMod = isMacPlatform(navigator.platform);
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "n",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );

      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID from the shortcut.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("stashes with mod+s only while the composer is focused", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-prompt-stash-shortcut" as MessageId,
        targetText: "prompt stash shortcut target",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            createModKeybinding("composer.stash", "s", {
              whenAst: {
                type: "and",
                left: { type: "identifier", name: "composerFocus" },
                right: {
                  type: "not",
                  node: { type: "identifier", name: "dialogFocus" },
                },
              },
            }),
          ],
        };
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Save this prompt for later");
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      const useMetaForMod = isMacPlatform(navigator.platform);
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );

      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().promptStashes).toHaveLength(1);
          expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "").toBe(
            "",
          );
        },
        { timeout: 8_000, interval: 16 },
      );

      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Keep this active prompt");
      composerEditor.blur();
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );
      await waitForLayout();

      expect(useComposerDraftStore.getState().promptStashes).toHaveLength(1);
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
        "Keep this active prompt",
      );

      await expect
        .element(page.getByRole("button", { name: "Saved prompts" }))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("creates a fresh draft after the previous draft thread is promoted", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-promoted-draft-shortcut-test" as MessageId,
        targetText: "promoted draft shortcut test",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            createModKeybinding("chat.new", "n", {
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "terminalFocus" },
              },
            }),
          ],
        };
      },
    });

    try {
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();
      await newThreadButton.click();

      const promotedThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a promoted draft thread UUID.",
      );
      const promotedThreadId = promotedThreadPath.slice(1) as ThreadId;

      const { syncServerReadModel } = useStore.getState();
      syncServerReadModel(addThreadToSnapshot(fixture.snapshot, promotedThreadId));
      useComposerDraftStore.getState().clearDraftThread(promotedThreadId);

      const useMetaForMod = isMacPlatform(navigator.platform);
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "n",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );

      const freshThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path) && path !== promotedThreadPath,
        "Shortcut should create a fresh draft instead of reusing the promoted thread.",
      );
      expect(freshThreadPath).not.toBe(promotedThreadPath);
    } finally {
      await mounted.cleanup();
    }
  });

  it("scrolls to the bottom from cmd+enter without sending when the pill is visible", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-scroll-shortcut" as MessageId,
        targetText: "scroll shortcut target",
        fillerPairCount: 40,
        targetPairIndex: 34,
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [createModKeybinding("chat.scrollToBottom", "enter")],
        };
      },
    });

    try {
      const scrollContainer = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
        "Messages scroll container should render before testing scroll shortcuts.",
      );
      // Scrolling up during the list's initial pin to the end gets undone.
      await waitForTimelineScrollToSettle();
      scrollContainer.scrollTo({ top: 0, behavior: "auto" });
      scrollContainer.scrollTop = 0;
      scrollContainer.dispatchEvent(new Event("scroll"));

      const useMetaForMod = isMacPlatform(navigator.platform);
      const scrollButton = await waitForButtonContainingText("Jump to latest");
      expect(scrollButton.textContent).toContain(useMetaForMod ? "⌘Enter" : "Ctrl+Enter");

      const composerEditor = await waitForComposerEditor();
      // Exercise a real browser key sequence after focus commits, rather than
      // dispatching in the same stack as the jump-button render/passive effect.
      await userEvent.click(composerEditor);
      await userEvent.keyboard(
        useMetaForMod ? "{Meta>}{Enter}{/Meta}" : "{Control>}{Enter}{/Control}",
      );

      await vi.waitFor(
        () => {
          expect(document.body.textContent).not.toContain("Jump to latest");
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["started", "steered"] as const)(
    "follows the tail after a scrolled-up send only when it is %s as a new turn",
    async (disposition) => {
      const sentText = `scrolled-up send ${disposition}`;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-follow-tail" as MessageId,
          targetText: "follow tail target",
          fillerPairCount: 40,
          targetPairIndex: 34,
        }),
        configureFixture: (nextFixture) => {
          nextFixture.resolveWsRequest = (body) =>
            body._tag === WS_METHODS.nextTurnQueueSubmit && getSubmittedTurnCommand(body)
              ? {
                  type: "result",
                  result: { disposition, submissionId: body.submissionId, sequence: 1 },
                }
              : null;
        },
      });

      try {
        await waitForTimelineScrollToSettle();
        const scrollContainer = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
          "Messages scroll container should render before sending.",
        );
        scrollContainer.scrollTo({ top: 0, behavior: "auto" });
        scrollContainer.dispatchEvent(new Event("scroll"));
        await waitForButtonContainingText("Jump to latest");

        useComposerDraftStore.getState().setPrompt(THREAD_ID, sentText);
        const sendButton = await waitForSendButton();
        await vi.waitFor(() => expect(sendButton.disabled).toBe(false), {
          timeout: 8_000,
          interval: 16,
        });
        sendButton.click();
        await vi.waitFor(
          () => expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
          { timeout: 8_000, interval: 16 },
        );
        const messageId = getSubmittedTurnCommand(
          getDispatchCommandRequests("thread.turn.start")[0]!,
        )?.message?.messageId;
        expect(messageId).toBeTruthy();

        if (disposition === "started") {
          await waitForTimelineRowVisible(
            `[data-message-id="${messageId}"]`,
            "A send that starts a new turn should bring the user's message into view.",
          );
          await vi.waitFor(
            () => expect(document.body.textContent).not.toContain("Jump to latest"),
            { timeout: 8_000, interval: 16 },
          );
        } else {
          for (let frame = 0; frame < 10; frame += 1) await waitForLayout();
          expect(document.body.textContent).toContain("Jump to latest");
          expect(scrollContainer.scrollTop).toBeLessThan(
            scrollContainer.scrollHeight - scrollContainer.clientHeight * 2,
          );
        }
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("glides a started send near the end instead of jumping", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-glide-send" as MessageId,
        targetText: "glide send target",
        fillerPairCount: 40,
        targetPairIndex: 34,
      }),
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) =>
          body._tag === WS_METHODS.nextTurnQueueSubmit && getSubmittedTurnCommand(body)
            ? {
                type: "result",
                result: { disposition: "started", submissionId: body.submissionId, sequence: 1 },
              }
            : null;
      },
    });

    let recording = true;
    try {
      await waitForTimelineScrollToSettle();
      const scrollContainer = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
        "Messages scroll container should render before sending.",
      );
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_ID, "a send near the end ".repeat(40).trim());
      const sendButton = await waitForSendButton();
      await vi.waitFor(() => expect(sendButton.disabled).toBe(false), {
        timeout: 8_000,
        interval: 16,
      });
      const tops: number[] = [];
      const sample = () => {
        if (!recording) return;
        tops.push(scrollContainer.scrollTop);
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      sendButton.click();
      await vi.waitFor(
        () => expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
        { timeout: 8_000, interval: 16 },
      );
      const messageId = getSubmittedTurnCommand(getDispatchCommandRequests("thread.turn.start")[0]!)
        ?.message?.messageId;
      await waitForTimelineRowVisible(
        `[data-message-id="${messageId}"]`,
        "The started send should come into view.",
      );
      await vi.waitFor(
        () =>
          expect(
            scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop,
          ).toBeLessThan(8),
        { timeout: 8_000, interval: 16 },
      );
      for (let frame = 0; frame < 4; frame += 1) await waitForLayout();
      recording = false;
      let moving = 0;
      for (let index = 1; index < tops.length; index += 1) {
        if (tops[index]! - tops[index - 1]! > 0.5) moving += 1;
      }
      // An instant ChatView jump would reach the end in one frame and leave
      // the timeline's glide nothing to do.
      expect(
        moving,
        `the send glides over several frames: ${JSON.stringify(tops.map(Math.round))} sh=${scrollContainer.scrollHeight} ch=${scrollContainer.clientHeight}`,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      recording = false;
      await mounted.cleanup();
    }
  });

  it("lets the wheel cancel a smooth Jump to latest without being pulled back", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-cancel-jump" as MessageId,
        targetText: "cancel jump target",
        fillerPairCount: 40,
        targetPairIndex: 34,
      }),
    });

    try {
      const scrollContainer = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
        "Messages scroll container should render before jumping.",
      );
      await waitForTimelineScrollToSettle();
      scrollContainer.scrollTo({ top: 0, behavior: "auto" });
      scrollContainer.dispatchEvent(new Event("scroll"));
      const jumpButton = await waitForButtonContainingText("Jump to latest");
      jumpButton.click();
      const distance = () =>
        scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
      // The far jump lands half a screen short of the end before gliding.
      await vi.waitFor(() => expect(distance()).toBeLessThan(scrollContainer.clientHeight * 1.5), {
        timeout: 8_000,
        interval: 4,
      });
      scrollContainer.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      scrollContainer.scrollTop -= 200;
      scrollContainer.dispatchEvent(new Event("scroll"));
      const stoppedAt = scrollContainer.scrollTop;
      for (let frame = 0; frame < 30; frame += 1) await waitForLayout();
      expect(scrollContainer.scrollTop).toBeLessThanOrEqual(stoppedAt + 1);
      expect(distance()).toBeGreaterThan(100);
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not scroll the background chat from cmd+enter inside a dialog popup", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-dialog-scroll-shortcut" as MessageId,
        targetText: "dialog scroll shortcut target",
        fillerPairCount: 40,
        targetPairIndex: 34,
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            createModKeybinding("chat.scrollToBottom", "enter", {
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "dialogFocus" },
              },
            }),
          ],
        };
      },
    });

    const dialogPopup = document.createElement("div");
    dialogPopup.setAttribute("data-slot", "dialog-popup");
    const dialogButton = document.createElement("button");
    dialogButton.type = "button";
    dialogPopup.append(dialogButton);
    document.body.append(dialogPopup);
    const portaledMenuPopup = document.createElement("div");
    portaledMenuPopup.setAttribute("data-slot", "menu-popup");
    const portaledMenuButton = document.createElement("button");
    portaledMenuButton.type = "button";
    portaledMenuPopup.append(portaledMenuButton);
    document.body.append(portaledMenuPopup);

    try {
      const scrollContainer = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
        "Messages scroll container should render before testing dialog scroll shortcuts.",
      );
      await waitForTimelineScrollToSettle();
      scrollContainer.scrollTo({ top: 0, behavior: "auto" });
      scrollContainer.scrollTop = 0;
      scrollContainer.dispatchEvent(new Event("scroll"));

      await waitForButtonContainingText("Jump to latest");

      const useMetaForMod = isMacPlatform(navigator.platform);
      dialogButton.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );
      await waitForLayout();

      expect(document.body.textContent).toContain("Jump to latest");
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);

      portaledMenuButton.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );
      await waitForLayout();

      expect(document.body.textContent).toContain("Jump to latest");
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      portaledMenuPopup.remove();
      dialogPopup.remove();
      await mounted.cleanup();
    }
  });

  it("recalls a sent prompt with ArrowUp and restores an empty composer with ArrowDown", async () => {
    const historyPrompt = "recall @src/main.ts and @scope/pkg";
    const historyMentions = [createComposerMention("src/main.ts", 7)];
    useComposerMentionHistoryStore.getState().remember({
      threadId: THREAD_ID,
      messageId: "history-user",
      promptLength: historyPrompt.length,
      mentions: historyMentions,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "history-user" as MessageId,
        fillerPairCount: 1,
        targetPairIndex: 0,
        targetText: historyPrompt,
      }),
    });
    try {
      const editor = await waitForComposerEditor();
      editor.focus();
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
      );
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          historyPrompt,
        ),
      );
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.mentions).toEqual(
          historyMentions,
        ),
      );
      await vi.waitFor(() =>
        expect(editor.querySelectorAll("[data-composer-mention-chip]")).toHaveLength(1),
      );
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "").toBe(""),
      );
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.mentions ?? []).toEqual(
        [],
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["ime", "menu", "mod-enter", "mod-enter-multiline"])(
    "respects editor guards and send preference before background send: %s",
    async (scenario) => {
      persistAppSettings({ sendShortcut: scenario.startsWith("mod-") ? scenario : "enter" });
      useComposerDraftStore.setState({
        draftThreadsByThreadId: {
          [THREAD_ID]: {
            projectId: PROJECT_ID,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            envMode: "local",
          },
        },
        projectDraftThreadIdByProjectId: { [PROJECT_ID]: THREAD_ID },
      });
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_ID, scenario === "menu" ? "" : "normal prompt");
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [createModKeybinding("chat.newBackground", "enter")],
          };
        },
      });
      try {
        const editor = await waitForComposerEditor();
        editor.focus();
        if (scenario === "menu")
          await userEvent.type(page.getByTestId("composer-editor"), "fix @src/ma");
        const selection = window.getSelection();
        selection?.selectAllChildren(editor);
        selection?.collapseToEnd();
        editor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            metaKey: /Mac/.test(navigator.platform),
            ctrlKey: !/Mac/.test(navigator.platform),
            isComposing: scenario === "ime",
            bubbles: true,
            cancelable: true,
          }),
        );
        if (scenario.startsWith("mod-")) {
          await vi.waitFor(() =>
            expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
          );
          expect(mounted.router.state.location.pathname).toBe(`/${THREAD_ID}`);
        } else {
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
        }
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it.each([null, "/state/scratch/research-12345678"])(
    "uses only the scratch thread folder for terminal/header controls (%s)",
    async (scratchPath) => {
      const initial = createSnapshotForTargetUser({
        targetMessageId: "scratch-user" as MessageId,
        targetText: "Research a topic",
        fillerPairCount: 1,
        targetPairIndex: 0,
      });
      const snapshot: OrchestrationReadModel = {
        ...initial,
        projects: initial.projects.map((project) => ({
          ...project,
          kind: "scratch",
          title: "No project",
          workspaceRoot: "/state/scratch",
        })),
        threads: initial.threads.map((thread) => ({
          ...thread,
          branch: null,
          worktreePath: null,
          scratchPath,
          messages: thread.messages.map((message) =>
            message.role === "assistant"
              ? { ...message, text: "```bash\necho scratch\n```" }
              : message,
          ),
        })),
      };
      const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
      try {
        const terminal = page.getByRole("button", { name: "Toggle terminal drawer", exact: true });
        if (scratchPath) await expect.element(terminal).toBeEnabled();
        else await expect.element(terminal).toBeDisabled();
        expect(
          page
            .getByRole("navigation", { name: "Breadcrumb", exact: true })
            .getByRole("button", { name: "Project actions for No project" })
            .all(),
        ).toHaveLength(0);
        expect(
          page.getByRole("button", { name: "Project scripts", exact: true }).all(),
        ).toHaveLength(0);
        const run = page.getByRole("button", { name: "Run in terminal", exact: true });
        await expect.element(run).toBeVisible();
        await run.click();
        if (scratchPath) {
          await vi.waitFor(() =>
            expect(wsRequests.some((body) => body._tag === WS_METHODS.terminalWrite)).toBe(true),
          );
          expect(wsRequests.find((body) => body._tag === WS_METHODS.terminalOpen)).toMatchObject({
            cwd: scratchPath,
            env: { T3CODE_PROJECT_ROOT: scratchPath },
          });
          const open = wsRequests.find((body) => body._tag === WS_METHODS.terminalOpen)!;
          expect(open.env).not.toHaveProperty("T3CODE_WORKTREE_PATH");
        } else {
          await vi.waitFor(() =>
            expect(document.body.textContent).toContain(
              "Terminal is available after the first message",
            ),
          );
          expect(wsRequests.some((body) => body._tag === WS_METHODS.terminalOpen)).toBe(false);
          expect(wsRequests.some((body) => body._tag === WS_METHODS.terminalWrite)).toBe(false);
        }
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("runs a settled shell block in a fresh terminal rooted at the thread worktree", async () => {
    const initial = createSnapshotForTargetUser({
      targetMessageId: "shell-user" as MessageId,
      targetText: "Show a command",
      fillerPairCount: 1,
      targetPairIndex: 0,
    });
    const snapshot = {
      ...initial,
      threads: initial.threads.map((thread) => ({
        ...thread,
        worktreePath: "/repo/worktree",
        messages: thread.messages.map((message) =>
          message.role === "assistant"
            ? { ...message, text: "```bash\necho first\necho second\n```" }
            : message,
        ),
      })),
    };
    const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
    try {
      const run = page.getByRole("button", { name: "Run in terminal", exact: true });
      await expect.element(run).toBeVisible();
      expect(wsRequests.filter((body) => body._tag === WS_METHODS.terminalWrite)).toHaveLength(0);
      await run.click();
      await vi.waitFor(() =>
        expect(wsRequests.filter((body) => body._tag === WS_METHODS.terminalWrite)).toHaveLength(1),
      );
      const write = wsRequests.find((body) => body._tag === WS_METHODS.terminalWrite)!;
      expect(write).toMatchObject({ threadId: THREAD_ID, data: "echo first\necho second\r" });
      expect(write.terminalId).toMatch(/^terminal-/);
      expect(
        wsRequests.find(
          (body) => body._tag === WS_METHODS.terminalOpen && body.terminalId === write.terminalId,
        ),
      ).toMatchObject({ cwd: "/repo/worktree" });
      expect(
        useTerminalStateStore.getState().terminalStateByThreadId[THREAD_ID]?.terminalOpen,
      ).toBe(true);
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["accepted", "rejected", "left"])(
    "send and new waits for durable admission (%s)",
    async (outcome) => {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Continue the work");
      let admit!: (result: WsRequestResolution) => void;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "send-new-user" as MessageId,
          targetText: "Previous request",
          fillerPairCount: 1,
          targetPairIndex: 0,
        }),
        configureFixture: (next) => {
          const binding = createModKeybinding("chat.sendAndNew", "enter");
          next.serverConfig = {
            ...next.serverConfig,
            keybindings: [{ ...binding, shortcut: { ...binding.shortcut, altKey: true } }],
          };
          next.resolveWsRequest = (body) =>
            body._tag === WS_METHODS.nextTurnQueueSubmit
              ? new Promise((resolve) => {
                  admit = resolve;
                })
              : null;
        },
      });
      try {
        const editor = await waitForComposerEditor();
        editor.focus();
        editor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            metaKey: /Mac/.test(navigator.platform),
            ctrlKey: !/Mac/.test(navigator.platform),
            altKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        await vi.waitFor(() =>
          expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
        );
        expect(mounted.router.state.location.pathname).toBe(`/${THREAD_ID}`);
        const submission = getDispatchCommandRequests("thread.turn.start")[0]!;
        expect(getSubmittedTurnCommand(submission)?.message?.text).toBe("Continue the work");
        if (outcome === "left") {
          await mounted.router.navigate({ to: "/" });
          admit({
            type: "result",
            result: { disposition: "started", submissionId: submission.submissionId, sequence: 1 },
          });
          await vi.waitFor(() =>
            expect(
              usePendingTurnDispatchStore.getState().pendingByThreadId[THREAD_ID]?.acceptedSequence,
            ).toBe(1),
          );
          expect(mounted.router.state.location.pathname).toBe("/");
        } else if (outcome === "accepted") {
          admit({
            type: "result",
            result: { disposition: "started", submissionId: submission.submissionId, sequence: 1 },
          });
          await vi.waitFor(() =>
            expect(mounted.router.state.location.pathname).toMatch(UUID_ROUTE_RE),
          );
          const draftId = mounted.router.state.location.pathname.slice(1) as ThreadId;
          expect(draftId).not.toBe(THREAD_ID);
          expect(useComposerDraftStore.getState().getDraftThread(draftId)?.projectId).toBe(
            PROJECT_ID,
          );
          expect(useComposerDraftStore.getState().draftsByThreadId[draftId]?.prompt ?? "").toBe("");
        } else {
          admit({ type: "error", message: "Submission refused" });
          await vi.waitFor(() =>
            expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
              "Continue the work",
            ),
          );
          expect(mounted.router.state.location.pathname).toBe(`/${THREAD_ID}`);
        }
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("starts a new draft in the background only after admission", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: { [PROJECT_ID]: THREAD_ID },
    });
    useComposerDraftStore.getState().setPrompt(THREAD_ID, "background prompt");
    let admit!: (result: WsRequestResolution) => void;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [createModKeybinding("chat.newBackground", "enter")],
        };
        // First sends go through the durable queue; hold its admission.
        nextFixture.resolveWsRequest = (body) =>
          body._tag === WS_METHODS.nextTurnQueueSubmit &&
          getSubmittedTurnCommand(body)?.type === "thread.turn.start"
            ? new Promise((resolve) => {
                admit = resolve;
              })
            : null;
      },
    });
    try {
      const editor = await waitForComposerEditor();
      editor.focus();
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: /Mac/.test(navigator.platform),
          ctrlKey: !/Mac/.test(navigator.platform),
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.waitFor(() =>
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
      );
      const submission = getDispatchCommandRequests("thread.turn.start")[0]!;
      expect(submission._tag).toBe(WS_METHODS.nextTurnQueueSubmit);
      expect(mounted.router.state.location.pathname).toBe(`/${THREAD_ID}`);
      admit({
        type: "result",
        result: { disposition: "started", submissionId: submission.submissionId, sequence: 1 },
      });
      await vi.waitFor(() => expect(mounted.router.state.location.pathname).toBe("/"));
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not submit while the composer is confirming IME input", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_ID, "Draft still composing");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-ime" as MessageId,
        targetText: "IME target",
      }),
    });
    try {
      const editor = await waitForComposerEditor();
      editor.focus();
      editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
      await waitForLayout();
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
        "Draft still composing",
      );
      editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    } finally {
      await mounted.cleanup();
    }
  });

  it("never sends from cmd+enter while the composer is focused and the pill is hidden", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-scroll-no-send" as MessageId,
        targetText: "scroll shortcut no-send target",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [createModKeybinding("chat.scrollToBottom", "enter")],
        };
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, "Do not send this");

      const sendButton = await waitForSendButton();
      await vi.waitFor(
        () => {
          expect(sendButton.disabled).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );

      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      const useMetaForMod = isMacPlatform(navigator.platform);
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );
      await waitForLayout();

      expect(document.body.textContent).not.toContain("Jump to latest");
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the command palette modified-Enter add-project path working while the pill is hidden", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-scroll-shortcut" as MessageId,
        targetText: "command palette scroll shortcut target",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [createModKeybinding("chat.scrollToBottom", "enter")],
        };
        nextFixture.resolveWsRequest = (body) => {
          if (body._tag !== WS_METHODS.filesystemBrowse) {
            return null;
          }
          return {
            type: "result",
            result: {
              parentPath: "~/",
              entries: [
                {
                  name: "project-two",
                  fullPath: "~/project-two",
                },
              ],
            },
          };
        };
      },
    });

    try {
      useCommandPaletteStore.getState().openAddProject();

      const paletteInput = await waitForElement(
        () => document.querySelector<HTMLInputElement>('[data-testid="command-palette"] input'),
        "Command palette input should render for the add-project flow.",
      );
      paletteInput.focus();

      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain("project-two");
        },
        { timeout: 8_000, interval: 16 },
      );

      paletteInput.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true,
        }),
      );

      const useMetaForMod = isMacPlatform(navigator.platform);
      await vi.waitFor(
        () => {
          const addButton = document.querySelector<HTMLButtonElement>(
            '[data-testid="command-palette"] button[aria-label^="Add ("]',
          );
          expect(addButton?.getAttribute("aria-label")).toContain(
            useMetaForMod ? "⌘ Enter" : "Ctrl Enter",
          );
        },
        { timeout: 8_000, interval: 16 },
      );

      paletteInput.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );

      await vi.waitFor(
        () => {
          expect(getDispatchCommandRequests("project.create")).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("automatically resends a draft first send after reconnect with the same IDs", async () => {
    const sentText = "Recover this first send";
    let dispatchedMessageId: MessageId | null = null;

    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body, _client) => {
          const command = getSubmittedTurnCommand(body);
          if (!command) return null;
          if (getDispatchCommandRequests("thread.turn.start").length > 1) return null;

          dispatchedMessageId = command.message?.messageId ?? null;
          nextFixture.snapshot = createSnapshotForTargetUser({
            targetMessageId: dispatchedMessageId ?? ("msg-user-recovered" as MessageId),
            targetText: sentText,
          });
          return { type: "close" };
        };
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, sentText);

      const sendButton = await waitForSendButton(16_000);
      await vi.waitFor(
        () => {
          expect(sendButton.disabled).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
      sendButton.click();

      await vi.waitFor(
        () => {
          expect(dispatchedMessageId).not.toBeNull();
          const [original, replay] = getDispatchCommandRequests("thread.turn.start");
          expect(replay).toEqual(original);
          expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(2);
          expect(
            usePendingTurnDispatchStore.getState().pendingByThreadId[THREAD_ID],
          ).toBeUndefined();
          expect(useRecoveryStateStore.getState().recoveryEpoch).toBeGreaterThan(0);
          const recoveredThread = useStore
            .getState()
            .threads.find((thread) => thread.id === THREAD_ID);
          expect(
            recoveredThread?.messages.some((message) => message.id === dispatchedMessageId),
          ).toBe(true);
          expect(document.body.textContent).not.toContain("Retry send");
        },
        { timeout: 12_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["accepted", "rolled-back"] as const)(
    "retains first-send context when server sync precedes admission: %s",
    async (outcome) => {
      const store = useComposerDraftStore.getState();
      store.setProjectDraftThreadId(PROJECT_ID, THREAD_ID);
      store.setPrompt(THREAD_ID, "Preserve this first send");
      let admit!: (result: WsRequestResolution) => void;
      let submissionId = "";
      let currentFixture!: TestFixture;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (next) => {
          currentFixture = next;
          next.resolveWsRequest = (body) => {
            const command = getSubmittedTurnCommand(body);
            if (!command) return null;
            submissionId = command.commandId!;
            return new Promise((resolve) => {
              admit = resolve;
            });
          };
        },
      });
      try {
        const send = await waitForSendButton();
        await vi.waitFor(() => expect(send.disabled).toBe(false));
        send.click();
        await vi.waitFor(() => expect(admit).toBeTypeOf("function"));
        const temporary = createSnapshotForTargetUser({
          targetMessageId: "temporary-bootstrap-message" as MessageId,
          targetText: "Temporary server shell",
          fillerPairCount: 0,
        });
        currentFixture.snapshot = temporary;
        useStore.getState().syncStartupSnapshot(temporary);
        reconcileDraftThreadsAfterStartupSnapshot(temporary);
        await vi.waitFor(() => {
          expect(store.getDraftThread(THREAD_ID)?.promoting).toBe(true);
          expect(usePendingTurnDispatchStore.getState().pendingByThreadId[THREAD_ID]?.status).toBe(
            "dispatching",
          );
        });
        if (outcome === "accepted") {
          admit({ type: "result", result: { disposition: "started", submissionId, sequence: 1 } });
          await vi.waitFor(() => expect(store.getDraftThread(THREAD_ID)).toBeNull());
        } else {
          currentFixture.snapshot = createDraftOnlySnapshot();
          useStore.getState().syncStartupSnapshot(currentFixture.snapshot);
          reconcileDraftThreadsAfterStartupSnapshot(currentFixture.snapshot);
          expect(store.getDraftThread(THREAD_ID)?.promoting).toBe(true);
          admit({
            type: "error",
            code: BOOTSTRAP_THREAD_DELETED_ERROR_CODE,
            message: "Bootstrap rolled back",
          });
          await vi.waitFor(() => {
            expect(mounted.router.state.location.pathname).toMatch(UUID_ROUTE_RE);
            const retryId = mounted.router.state.location.pathname.slice(1) as ThreadId;
            expect(retryId).not.toBe(THREAD_ID);
            expect(store.getDraftThread(retryId)?.promoting).toBe(false);
            expect(useComposerDraftStore.getState().draftsByThreadId[retryId]?.prompt).toBe(
              "Preserve this first send",
            );
          });
        }
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it.each(["accepted", "rejected"] as const)(
    "shows recovery actions after reconnect and retries the original command: %s",
    async (outcome) => {
      const sentText = "Retry this pending send";
      let firstCommandId: string | null = null;
      let firstMessageId: MessageId | null = null;

      useComposerDraftStore.setState({
        draftThreadsByThreadId: {
          [THREAD_ID]: {
            projectId: PROJECT_ID,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            envMode: "local",
          },
        },
        projectDraftThreadIdByProjectId: {
          [PROJECT_ID]: THREAD_ID,
        },
      });

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.resolveWsRequest = (body) => {
            const command = getSubmittedTurnCommand(body);
            if (!command) return null;
            firstCommandId ??= command.commandId ?? null;
            firstMessageId ??= command.message?.messageId ?? null;
            if (getDispatchCommandRequests("thread.turn.start").length <= 3) {
              return { type: "close" };
            }
            return outcome === "rejected" ? { type: "error", message: "Admission rejected" } : null;
          };
        },
      });

      try {
        useComposerDraftStore.getState().setPrompt(THREAD_ID, sentText);

        const sendButton = await waitForSendButton();
        await vi.waitFor(
          () => {
            expect(sendButton.disabled).toBe(false);
          },
          { timeout: 8_000, interval: 16 },
        );
        sendButton.click();

        await waitForButtonByText("Retry send", 16_000);
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(3);
        await vi.waitFor(
          () => {
            expect(firstMessageId).not.toBeNull();
            expect(document.querySelectorAll(`[data-message-id="${firstMessageId}"]`)).toHaveLength(
              1,
            );
          },
          { timeout: 12_000, interval: 16 },
        );

        const retryButton = page.getByRole("button", { name: "Retry send", exact: true });
        await expect.element(retryButton, { timeout: 8_000 }).toBeEnabled();
        await retryButton.click();

        await vi.waitFor(
          () => {
            const dispatchRequests = getDispatchCommandRequests("thread.turn.start");
            expect(dispatchRequests).toHaveLength(4);
            const retriedCommand = dispatchRequests[3]?.command as
              | {
                  commandId?: string;
                  message?: { messageId?: MessageId };
                }
              | undefined;
            expect(retriedCommand?.commandId).toBe(firstCommandId);
            expect(retriedCommand?.message?.messageId).toBe(firstMessageId);
            if (outcome === "rejected") {
              expect(useComposerDraftStore.getState().getDraftThread(THREAD_ID)?.promoting).toBe(
                false,
              );
              expect(
                useComposerDraftStore.getState().getDraftThreadByProjectId(PROJECT_ID)?.threadId,
              ).toBe(THREAD_ID);
              expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
                sentText,
              );
              return;
            }
            expect(
              usePendingTurnDispatchStore.getState().pendingByThreadId[THREAD_ID]?.acceptedSequence,
            ).not.toBeNull();
            expect(document.querySelectorAll(`[data-message-id="${firstMessageId}"]`)).toHaveLength(
              1,
            );
          },
          { timeout: 12_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("restores the draft prompt, image, and terminal context after an unresolved send", async () => {
    const otherThreadId = "thread-recovery-navigation" as ThreadId;
    const origin = { scope: "local", threadId: otherThreadId };
    const prompt = `Check @src/main.ts screenshot [Source thread](${promptLinkScheme}://thread/${otherThreadId}) ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER}`;
    const mentions = [createComposerMention("src/main.ts", 6)];
    const image = createComposerImageAttachment({
      id: "image-recovery",
      name: "recovery.svg",
    });
    const terminalContext = createTerminalContext({
      id: "ctx-recovery",
      terminalLabel: "Terminal 1",
      lineStart: 4,
      lineEnd: 7,
      text: "git status\nclean tree",
    });
    let pendingMessageId: MessageId | null = null;

    useComposerDraftStore.setState({
      draftThreadsByThreadId: {
        [THREAD_ID]: {
          projectId: PROJECT_ID,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      projectDraftThreadIdByProjectId: {
        [PROJECT_ID]: THREAD_ID,
      },
    });
    useComposerDraftStore.getState().setPrompt(THREAD_ID, prompt, mentions);
    useComposerDraftStore.getState().setDraftThreadContext(THREAD_ID, { continuedFrom: origin });
    useComposerDraftStore.getState().addImage(THREAD_ID, image);
    useComposerDraftStore.getState().addTerminalContext(THREAD_ID, terminalContext);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(createDraftOnlySnapshot(), otherThreadId),
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) => {
          const command = getSubmittedTurnCommand(body);
          if (!command) return null;
          pendingMessageId = command.message?.messageId ?? null;
          return { type: "close" };
        };
      },
    });

    try {
      const sendButton = await waitForSendButton();
      await vi.waitFor(
        () => {
          expect(sendButton.disabled).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
      sendButton.click();

      await waitForButtonByText("Restore draft", 16_000);
      await mounted.router.navigate({
        to: "/$threadId",
        params: { threadId: otherThreadId },
      });
      await waitForURL(
        mounted.router,
        (pathname) => pathname === `/${otherThreadId}`,
        "Expected to navigate to the secondary thread.",
      );
      await mounted.router.navigate({
        to: "/$threadId",
        params: { threadId: THREAD_ID },
      });
      await waitForURL(
        mounted.router,
        (pathname) => pathname === `/${THREAD_ID}`,
        "Expected to navigate back to the original draft thread.",
      );

      const restoreButton = await waitForButtonByText("Restore draft");
      restoreButton.click();

      await vi.waitFor(
        () => {
          const draft = useComposerDraftStore.getState().draftsByThreadId[THREAD_ID];
          expect(draft?.prompt).toBe(prompt);
          expect(useComposerDraftStore.getState().getDraftThread(THREAD_ID)?.promoting).toBe(false);
          expect(useComposerDraftStore.getState().getDraftThread(THREAD_ID)?.continuedFrom).toEqual(
            origin,
          );
          expect(
            useComposerDraftStore.getState().getDraftThreadByProjectId(PROJECT_ID)?.threadId,
          ).toBe(THREAD_ID);
          expect(draft?.mentions).toEqual(mentions);
          expect(useComposerMentionHistoryStore.getState().entries).toEqual([]);
          expect(draft?.images).toHaveLength(1);
          expect(draft?.images[0]?.previewUrl.startsWith("blob:")).toBe(true);
          expect(draft?.terminalContexts.map((context) => context.id)).toEqual([
            terminalContext.id,
          ]);
          expect(document.querySelector(`[data-message-id="${pendingMessageId}"]`)).toBeNull();
        },
        { timeout: 12_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses the same recovery flow for plan follow-up sends", async () => {
    const planFollowUpSnapshot = createPlanFollowUpSnapshot();
    const unresolvedSnapshot = {
      ...planFollowUpSnapshot,
      threads: planFollowUpSnapshot.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              interactionMode: "default" as const,
            }
          : thread,
      ),
    };

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: planFollowUpSnapshot,
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) => {
          const command = getSubmittedTurnCommand(body);
          if (!command) return null;
          nextFixture.snapshot = unresolvedSnapshot;
          return { type: "close" };
        };
      },
    });

    try {
      const implementButton = await waitForButtonByText("Implement");
      implementButton.click();

      await waitForButtonByText("Retry send", 16_000);
      expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.interactionMode).toBe(
        "default",
      );

      const restoreButton = await waitForButtonByText("Restore draft");
      restoreButton.click();

      await vi.waitFor(
        () => {
          expect(
            useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.interactionMode,
          ).toBe("plan");
        },
        { timeout: 12_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows one workflow Implement button in a manual-review merge chat", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createMergeWorkflowPlanFollowUpSnapshot(),
    });

    try {
      await waitForButtonByText("Implement");

      const implementButtons = Array.from(document.querySelectorAll("button")).filter(
        (button) => button.textContent?.trim() === "Implement",
      );
      expect(implementButtons).toHaveLength(1);
      expect(document.querySelector('button[aria-label="Implementation actions"]')).toBeNull();
      expect(document.body.textContent).not.toContain("Implement in a new thread");
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the workflow Implement button visible while approvedPlanId catches up", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createMergeWorkflowPlanFollowUpSnapshot({
        approvedPlanId: "stale-approved-plan",
      }),
    });

    try {
      await waitForButtonByText("Implement");

      const implementButtons = Array.from(document.querySelectorAll("button")).filter(
        (button) => button.textContent?.trim() === "Implement",
      );
      expect(implementButtons).toHaveLength(1);
      expect(document.querySelector('button[aria-label="Implementation actions"]')).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the workflow implementation dialog from merge chat without dispatching a turn", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createMergeWorkflowPlanFollowUpSnapshot(),
    });

    try {
      const implementButton = await waitForButtonByText("Implement");
      wsRequests.length = 0;

      implementButton.click();

      await waitForButtonByText("Start implementation");
      expect(getDispatchCommandRequests("thread.create")).toHaveLength(0);
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
      expect(getStartImplementationRequests()).toHaveLength(0);

      await page.getByRole("button", { name: "Start implementation" }).click();

      await vi.waitFor(
        () => {
          expect(getStartImplementationRequests()).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(getDispatchCommandRequests("thread.create")).toHaveLength(0);
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("closes an open workflow implementation dialog when implementation starts elsewhere", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createMergeWorkflowPlanFollowUpSnapshot(),
    });

    try {
      const implementButton = await waitForButtonByText("Implement");
      implementButton.click();

      await waitForButtonByText("Start implementation");

      const nextSnapshot = createMergeWorkflowPlanFollowUpSnapshot({
        implementation: createWorkflowImplementation(),
      });
      fixture.snapshot = nextSnapshot;
      useStore.getState().syncServerReadModel(nextSnapshot);
      await waitForLayout();

      await vi.waitFor(
        () => {
          expect(document.body.textContent).not.toContain("Start implementation");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the workflow implementation dialog from Enter on an empty merge-chat composer", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createMergeWorkflowPlanFollowUpSnapshot(),
    });

    try {
      await waitForButtonByText("Implement");
      wsRequests.length = 0;

      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );

      await waitForButtonByText("Start implementation");
      expect(getDispatchCommandRequests("thread.create")).toHaveLength(0);
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
      expect(getStartImplementationRequests()).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["author", "merge", "reader"] as const)(
    "hides implementation and ignores empty Enter in a document %s thread",
    async (role) => {
      const snapshot = createMergeWorkflowPlanFollowUpSnapshot();
      const base = snapshot.planningWorkflows[0]!;
      const document = {
        ...base,
        templateId: "builtin.document.dual",
        templateVersion: 2,
        documentType: "rfc" as const,
        ...(role === "author"
          ? {
              branchA: { ...base.branchA, authorThreadId: THREAD_ID },
              merge: { ...base.merge, threadId: "other-merge" as ThreadId },
            }
          : {}),
        ...(role === "reader"
          ? {
              readerSlot: { provider: "claudeAgent" as const, model: "claude-sonnet-4-6" },
              readerPass: createDocumentReaderPass({ readerThreadId: THREAD_ID }),
              merge: { ...base.merge, threadId: "other-merge" as ThreadId },
            }
          : {}),
      };
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          planningWorkflows: [document],
          threads: snapshot.threads.map((thread) =>
            role === "reader" && thread.id === THREAD_ID
              ? {
                  ...thread,
                  model: "claude-sonnet-4-6",
                  session: thread.session
                    ? { ...thread.session, providerName: "claudeAgent" }
                    : null,
                }
              : thread,
          ),
        },
        configureFixture: (fixture) => {
          fixture.serverConfig = {
            ...fixture.serverConfig,
            providers: [
              ...fixture.serverConfig.providers,
              createTestServerProvider("claudeAgent", {
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: "claude-sonnet-4-6",
                    name: "Claude Sonnet 4.6",
                    isCustom: false,
                    capabilities: null,
                  },
                ],
              }),
            ],
          };
        },
      });
      try {
        const editor = await waitForComposerEditor();
        await waitForLayout();
        expect(
          Array.from(window.document.querySelectorAll("button")).some(
            (button) => button.textContent?.trim() === "Implement",
          ),
        ).toBe(false);
        expect(
          window.document.querySelector('button[aria-label="Implementation actions"]'),
        ).toBeNull();
        wsRequests.length = 0;
        editor.focus();
        editor.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        await waitForLayout();
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
        expect(getStartImplementationRequests()).toHaveLength(0);
        if (role === "reader") {
          expect(window.document.body.textContent).toContain("Sonnet 4.6");
        }
        if (role === "merge") {
          useComposerDraftStore.getState().setPrompt(THREAD_ID, "Shorten the alternatives.");
          (await waitForButtonByText("Refine")).click();
          await vi.waitFor(() =>
            expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
          );
        }
      } finally {
        await mounted.cleanup();
      }
    },
  );
  it("keeps merge-chat Refine as a plan-mode turn", async () => {
    const sentText = "Tighten the retry handling in the merged plan.";
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createMergeWorkflowPlanFollowUpSnapshot(),
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_ID, sentText);
      const refineButton = await waitForButtonByText("Refine");
      wsRequests.length = 0;

      refineButton.click();

      await vi.waitFor(
        () => {
          expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );

      const dispatchCommand = getDispatchCommandRequests("thread.turn.start")[0]?.command as
        | { interactionMode?: unknown; message?: { text?: unknown } }
        | undefined;
      expect(dispatchCommand?.interactionMode).toBe("plan");
      expect(dispatchCommand?.message?.text).toBe(sentText);
      expect(getStartImplementationRequests()).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { nextDraft: "", leaveThread: false },
    { nextDraft: "A newer draft", leaveThread: false },
    { nextDraft: "", leaveThread: true },
  ])(
    "restores failed plan feedback only into an empty draft (draft=$nextDraft, left=$leaveThread)",
    async ({ nextDraft, leaveThread }) => {
      resetNativeApiForTests();
      resetWsConnectionStateForTests();
      const original = "Tighten the retry handling.";
      let resolve!: (resolution: WsRequestResolution) => void;
      const promise = new Promise<WsRequestResolution>((settle) => {
        resolve = settle;
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: nextDraft
          ? createPlanFollowUpSnapshot()
          : createMergeWorkflowPlanFollowUpSnapshot(),
        configureFixture: (nextFixture) => {
          nextFixture.resolveWsRequest = (body) => (getSubmittedTurnCommand(body) ? promise : null);
        },
      });
      try {
        const editor = await waitForComposerEditor(20_000);
        if (!nextDraft) await page.elementLocator(editor).fill(original);
        (await waitForButtonByText(nextDraft ? "Implement" : "Refine")).click();
        await vi.waitFor(() =>
          expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1),
        );
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.interactionMode).toBe(
          nextDraft ? "default" : "plan",
        );
        useComposerDraftStore.getState().setPrompt(THREAD_ID, nextDraft);
        if (leaveThread) await mounted.router.navigate({ to: "/" });
        resolve({ type: "error", message: "Plan feedback was rejected." });
        if (!leaveThread)
          await vi.waitFor(() =>
            expect(document.body.textContent).toContain("Plan feedback was rejected."),
          );
        await vi.waitFor(() =>
          expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]).toMatchObject({
            prompt: nextDraft || original,
            interactionMode: "plan",
          }),
        );
        if (leaveThread) expect(mounted.router.state.location.pathname).toBe("/");
      } finally {
        resolve({ type: "error", message: "Plan feedback was rejected." });
        await mounted.cleanup();
      }
    },
  );

  it("hides the merge-chat Implement button once workflow implementation exists", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createMergeWorkflowPlanFollowUpSnapshot({
        implementation: createWorkflowImplementation(),
      }),
    });

    try {
      await waitForComposerShell();
      await waitForLayout();

      const implementButton = Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Implement",
      );
      expect(implementButton).toBeUndefined();
      expect(document.querySelector('button[aria-label="Implementation actions"]')).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the ordinary plan-mode split Implement and detached new-thread action", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createPlanFollowUpSnapshot(),
    });

    try {
      await waitForButtonByText("Implement");

      const implementationActions = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Implementation actions"]',
      );
      expect(implementationActions).not.toBeNull();
      implementationActions?.click();

      await waitForElement(
        () =>
          Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
            (element) => element.textContent?.trim() === "Implement in a new thread",
          ) ?? null,
        "Ordinary plan-mode chat should keep the detached implementation menu item.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  // Regression for the LegendList port: empty threads that happen to have
  // tracked tasks used to hide the tasks panel because the panel was handed
  // to LegendList's `ListHeaderComponent`, which never renders when the list
  // has zero rows. The panel now lives in the composer tray; keep checking
  // that it renders next to the "send a message to start..." copy.
  it("renders the tasks panel when the thread is empty but has tasks", async () => {
    persistAppSettings({ compactChatLayout: false });
    const emptyThreadWithTasks: OrchestrationReadModel = {
      snapshotSequence: 1,
      projects: [
        {
          id: PROJECT_ID,
          title: "Project",
          workspaceRoot: "/repo/project",
          defaultModel: "gpt-5",
          scripts: [],
          memories: [],
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      planningWorkflows: [],
      codeReviewWorkflows: [],
      investigationWorkflows: [],
      threads: [
        {
          id: THREAD_ID,
          projectId: PROJECT_ID,
          title: "Empty thread with tasks",
          model: "gpt-5",
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: "main",
          worktreePath: null,
          latestTurn: null,
          archivedAt: null,
          createdAt: NOW_ISO,
          lastInteractionAt: NOW_ISO,
          updatedAt: NOW_ISO,
          deletedAt: null,
          messages: [],
          activities: [],
          proposedPlans: [],
          tasks: [
            {
              id: "task-1",
              content: "Plan the feature",
              activeForm: "Planning the feature",
              status: "in_progress",
            },
            {
              id: "task-2",
              content: "Implement the feature",
              activeForm: "Implementing the feature",
              status: "pending",
            },
          ],
          tasksTurnId: null,
          tasksUpdatedAt: NOW_ISO,
          compaction: null,
          checkpoints: [],
          session: {
            threadId: THREAD_ID,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: NOW_ISO,
          },
        },
      ],
      updatedAt: NOW_ISO,
    };

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: emptyThreadWithTasks,
    });

    try {
      await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find((button) =>
            button.textContent?.includes("Task list"),
          ) as HTMLButtonElement | null,
        "Tasks panel must render even when the timeline is empty.",
      );

      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Send a message to start the conversation.");
        expect(document.body.textContent).toContain("Planning the feature");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  // Regression for the LegendList port: the plan required MessagesTimeline
  // to expose a stable selector for the scroll container (`data-slot=
  // "messages-scroll-container"`). Existing layout tests fall back to a
  // walk-up-the-DOM scroll finder (see `measureTimelineRow`); this test
  // asserts the stable slot exists so the ad-hoc finder is not the only
  // way to locate the container.
  it("exposes a stable scroll container slot for the LegendList timeline", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-slot" as MessageId,
        targetText: "slot target",
      }),
    });

    try {
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
        "Messages scroll container slot must be present.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a historical file-change work row visible after syncing a newer user turn", async () => {
    const initialSnapshot = createSnapshotWithHistoricalFileChange();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: initialSnapshot,
    });

    try {
      await waitForElement(
        () => document.querySelector('[data-timeline-row-id="activity-remote-file-change"]'),
        "Historical file-change row should render before the newer user turn.",
      );

      const nextSnapshot = createSnapshotWithHistoricalFileChange({
        includeLaterUserMessage: true,
      });
      fixture.snapshot = nextSnapshot;
      useStore.getState().syncServerReadModel(nextSnapshot);
      await waitForLayout();

      await waitForElement(
        () => document.querySelector('[data-timeline-row-id="activity-remote-file-change"]'),
        "Historical file-change row should stay visible after the newer user turn syncs.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a historical file-change work row visible after live user-turn events", async () => {
    const initialSnapshot = createSnapshotWithHistoricalFileChange();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: initialSnapshot,
    });
    const nextTurnId = TurnId.makeUnsafe("turn-after-historical-file-change");

    try {
      await waitForElement(
        () => document.querySelector('[data-timeline-row-id="activity-remote-file-change"]'),
        "Historical file-change row should render before the live user-turn events.",
      );

      useStore.getState().applyDomainEvent({
        sequence: 2,
        eventId: EventId.makeUnsafe("event-thread-message-sent-live-next"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(139),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {
          threadId: THREAD_ID,
          messageId: "msg-user-after-file-change" as MessageId,
          role: "user",
          text: "ok, another one now",
          attachments: undefined,
          turnId: nextTurnId,
          streaming: false,
          createdAt: isoAt(139),
          updatedAt: isoAt(139),
        },
      });
      useStore.getState().applyDomainEvent({
        sequence: 3,
        eventId: EventId.makeUnsafe("event-thread-session-set-live-next"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(139),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.session-set",
        payload: {
          threadId: THREAD_ID,
          session: {
            threadId: THREAD_ID,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: nextTurnId,
            lastError: null,
            updatedAt: isoAt(139),
          },
        },
      });
      await waitForLayout();

      await waitForElement(
        () => document.querySelector('[data-timeline-row-id="activity-remote-file-change"]'),
        "Historical file-change row should stay visible after the live user-turn events.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a historical file-change work row visible after an optimistic composer send", async () => {
    const sentText = "optimistic send after historical file change";
    const initialSnapshot = createSnapshotWithHistoricalFileChange();
    const nextTurnId = TurnId.makeUnsafe("turn-after-historical-file-change-live");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: initialSnapshot,
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) => {
          const command = getSubmittedTurnCommand(body);
          if (!command) return null;
          return { type: "result", result: resolveWsRpc(body) };
        };
      },
    });

    try {
      await scrollTimelineRowIntoView('[data-timeline-row-id="activity-remote-file-change"]');
      await waitForTimelineRowVisible(
        '[data-timeline-row-id="activity-remote-file-change"]',
        "Historical file-change row should be visible before the optimistic send.",
      );

      useComposerDraftStore.getState().setPrompt(THREAD_ID, sentText);

      const sendButton = await waitForSendButton();
      await vi.waitFor(
        () => {
          expect(sendButton.disabled).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
      sendButton.click();

      await vi.waitFor(
        () => {
          expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );
      useStore.getState().applyDomainEvent({
        sequence: 2,
        eventId: EventId.makeUnsafe("event-thread-session-set-optimistic-next"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(140),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.session-set",
        payload: {
          threadId: THREAD_ID,
          session: {
            threadId: THREAD_ID,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: nextTurnId,
            lastError: null,
            updatedAt: isoAt(140),
          },
        },
      });
      useStore.getState().applyDomainEvent({
        sequence: 3,
        eventId: EventId.makeUnsafe("event-thread-message-sent-optimistic-next-1"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(141),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {
          threadId: THREAD_ID,
          messageId: "msg-assistant-after-file-change-1" as MessageId,
          role: "assistant",
          text: "I found another clean tracked Markdown file.",
          attachments: undefined,
          turnId: nextTurnId,
          streaming: false,
          createdAt: isoAt(141),
          updatedAt: isoAt(141),
        },
      });
      useStore.getState().applyDomainEvent({
        sequence: 4,
        eventId: EventId.makeUnsafe("event-thread-message-sent-optimistic-next-2"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(142),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {
          threadId: THREAD_ID,
          messageId: "msg-assistant-after-file-change-2" as MessageId,
          role: "assistant",
          text: "I’m checking its header first, then I’ll insert the test-only line near the top.",
          attachments: undefined,
          turnId: nextTurnId,
          streaming: false,
          createdAt: isoAt(142),
          updatedAt: isoAt(142),
        },
      });
      await waitForLayout();
      // Starting a new turn via explicit send follows the tail (followNewTurn); scrolling
      // back confirms the historical file-change row was neither dropped nor evicted.
      await scrollTimelineRowIntoView('[data-timeline-row-id="activity-remote-file-change"]');
      await waitForTimelineRowVisible(
        '[data-timeline-row-id="activity-remote-file-change"]',
        "Historical file-change row should remain intact after the optimistic user message and next-turn assistant commentary are appended.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps an opened historical inline diff visible after an optimistic composer send", async () => {
    const sentText = "another one after opened inline diff";
    persistAppSettings({ showFileChangeDiffsInline: true, collapseCompletedWorkLogs: false });
    const initialSnapshot = createSnapshotWithHistoricalFileChange();
    const nextTurnId = TurnId.makeUnsafe("turn-after-historical-file-change-inline-live");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: initialSnapshot,
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.getTurnDiff) {
            return {
              type: "result",
              result: {
                diff: [
                  "diff --git a/REMOTE.md b/REMOTE.md",
                  "index 1111111..2222222 100644",
                  "--- a/REMOTE.md",
                  "+++ b/REMOTE.md",
                  "@@ -1,2 +1,4 @@",
                  " # Remote Access Setup",
                  " ",
                  "+Sample inline diff change.",
                  "+",
                ].join("\n"),
              },
            };
          }
          if (body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return null;
          }
          const command = body.command as { type?: unknown } | undefined;
          if (command?.type !== "thread.turn.start") {
            return null;
          }
          return { type: "result", result: null };
        };
      },
    });

    try {
      await waitForElement(
        () =>
          document.querySelector(
            '[data-testid="inline-file-diff"][data-work-entry-id="activity-remote-file-change"]',
          ),
        "Historical inline diff should render before the optimistic send.",
      );
      await scrollTimelineRowIntoView('[data-timeline-row-id="activity-remote-file-change"]');
      await waitForTimelineRowVisible(
        '[data-timeline-row-id="activity-remote-file-change"]',
        "Historical file-change row should be visible before the optimistic send with an opened inline diff.",
      );

      useComposerDraftStore.getState().setPrompt(THREAD_ID, sentText);

      const sendButton = await waitForSendButton();
      await vi.waitFor(
        () => {
          expect(sendButton.disabled).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
      sendButton.click();

      useStore.getState().applyDomainEvent({
        sequence: 2,
        eventId: EventId.makeUnsafe("event-thread-session-set-optimistic-inline-next"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(140),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.session-set",
        payload: {
          threadId: THREAD_ID,
          session: {
            threadId: THREAD_ID,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: nextTurnId,
            lastError: null,
            updatedAt: isoAt(140),
          },
        },
      });
      useStore.getState().applyDomainEvent({
        sequence: 3,
        eventId: EventId.makeUnsafe("event-thread-message-sent-optimistic-inline-next-1"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(141),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {
          threadId: THREAD_ID,
          messageId: "msg-assistant-inline-after-file-change-1" as MessageId,
          role: "assistant",
          text: "I found another clean tracked Markdown file.",
          attachments: undefined,
          turnId: nextTurnId,
          streaming: false,
          createdAt: isoAt(141),
          updatedAt: isoAt(141),
        },
      });
      useStore.getState().applyDomainEvent({
        sequence: 4,
        eventId: EventId.makeUnsafe("event-thread-message-sent-optimistic-inline-next-2"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(142),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {
          threadId: THREAD_ID,
          messageId: "msg-assistant-inline-after-file-change-2" as MessageId,
          role: "assistant",
          text: "I’m checking its header first, then I’ll insert the test-only line near the top.",
          attachments: undefined,
          turnId: nextTurnId,
          streaming: false,
          createdAt: isoAt(142),
          updatedAt: isoAt(142),
        },
      });
      await waitForLayout();
      // Starting a new turn via explicit send follows the tail (followNewTurn); scrolling
      // back confirms the historical file-change row was neither dropped nor evicted.
      await scrollTimelineRowIntoView('[data-timeline-row-id="activity-remote-file-change"]');
      await waitForTimelineRowVisible(
        '[data-timeline-row-id="activity-remote-file-change"]',
        "Historical file-change row should remain intact after the optimistic user message and next-turn assistant commentary are appended.",
      );
      await waitForTimelineRowVisible(
        '[data-testid="inline-file-diff"][data-work-entry-id="activity-remote-file-change"]',
        "Historical inline diff should stay visible after the optimistic user message and next-turn assistant commentary are appended.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps an opened historical inline diff visible after live user-turn events", async () => {
    persistAppSettings({ showFileChangeDiffsInline: true, collapseCompletedWorkLogs: false });
    fixture.resolveWsRequest = (body) => {
      if (body._tag === ORCHESTRATION_WS_METHODS.getTurnDiff) {
        return {
          type: "result",
          result: {
            diff: [
              "diff --git a/REMOTE.md b/REMOTE.md",
              "index 1111111..2222222 100644",
              "--- a/REMOTE.md",
              "+++ b/REMOTE.md",
              "@@ -1,2 +1,4 @@",
              " # Remote Access Setup",
              " ",
              "+Sample inline diff change.",
              "+",
            ].join("\n"),
          },
        };
      }
      return null;
    };

    const initialSnapshot = createSnapshotWithHistoricalFileChange();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: initialSnapshot,
    });
    const nextTurnId = TurnId.makeUnsafe("turn-after-historical-file-change");

    try {
      await waitForElement(
        () =>
          document.querySelector(
            '[data-testid="inline-file-diff"][data-work-entry-id="activity-remote-file-change"]',
          ),
        "Historical inline diff should render before the live user-turn events.",
      );

      useStore.getState().applyDomainEvent({
        sequence: 2,
        eventId: EventId.makeUnsafe("event-thread-message-sent-live-next-inline"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(139),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {
          threadId: THREAD_ID,
          messageId: "msg-user-after-file-change-inline" as MessageId,
          role: "user",
          text: "ok, another one now",
          attachments: undefined,
          turnId: nextTurnId,
          streaming: false,
          createdAt: isoAt(139),
          updatedAt: isoAt(139),
        },
      });
      useStore.getState().applyDomainEvent({
        sequence: 3,
        eventId: EventId.makeUnsafe("event-thread-session-set-live-next-inline"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: isoAt(139),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.session-set",
        payload: {
          threadId: THREAD_ID,
          session: {
            threadId: THREAD_ID,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: nextTurnId,
            lastError: null,
            updatedAt: isoAt(139),
          },
        },
      });
      await waitForLayout();

      await waitForElement(
        () =>
          document.querySelector(
            '[data-testid="inline-file-diff"][data-work-entry-id="activity-remote-file-change"]',
          ),
        "Historical inline diff should stay visible after the live user-turn events.",
      );
    } finally {
      delete fixture.resolveWsRequest;
      await mounted.cleanup();
    }
  });

  it("renders fallback inline diffs for Claude-style file-change activities with empty changedFiles", async () => {
    persistAppSettings({ showFileChangeDiffsInline: true, collapseCompletedWorkLogs: false });
    fixture.resolveWsRequest = (body) => {
      if (body._tag !== ORCHESTRATION_WS_METHODS.getTurnDiff) {
        return null;
      }
      return {
        type: "result",
        result: {
          diff: [
            "diff --git a/REMOTE.md b/REMOTE.md",
            "index 1111111..2222222 100644",
            "--- a/REMOTE.md",
            "+++ b/REMOTE.md",
            "@@ -1,2 +1,4 @@",
            " # Remote Access Setup",
            " ",
            "+Sample inline diff change.",
            "+",
          ].join("\n"),
        },
      };
    };

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithHistoricalFileChange({
        activityChangedFiles: [],
      }),
    });

    try {
      await waitForElement(
        () =>
          document.querySelector(
            '[data-testid="inline-file-diff"][data-work-entry-id="activity-remote-file-change"]',
          ),
        "Claude-style historical inline diff should render from the checkpoint fallback.",
      );
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("REMOTE.md");
        expect(document.body.textContent).toContain("Sample inline diff change.");
      });
    } finally {
      delete fixture.resolveWsRequest;
      await mounted.cleanup();
    }
  });

  it("recovers an inline fallback diff after a later turn-diff completion event", async () => {
    persistAppSettings({ showFileChangeDiffsInline: true, collapseCompletedWorkLogs: false });
    let connectedClient: TestWsClient | null = null;
    let checkpointReady = false;
    let turnDiffRequestCount = 0;
    const historicalTurnId = TurnId.makeUnsafe("turn-historical-file-change");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithHistoricalFileChange(),
      configureFixture: (nextFixture) => {
        nextFixture.resolveWsRequest = (body, client) => {
          connectedClient = client;
          if (body._tag !== ORCHESTRATION_WS_METHODS.getTurnDiff) {
            return null;
          }
          turnDiffRequestCount += 1;
          if (!checkpointReady) {
            return {
              type: "error",
              message:
                "Filesystem checkpoint is unavailable for turn 2 in thread thread-browser-test.",
            };
          }
          return {
            type: "result",
            result: {
              diff: [
                "diff --git a/REMOTE.md b/REMOTE.md",
                "index 1111111..2222222 100644",
                "--- a/REMOTE.md",
                "+++ b/REMOTE.md",
                "@@ -1,2 +1,4 @@",
                " # Remote Access Setup",
                " ",
                "+Sample inline diff change.",
                "+",
              ].join("\n"),
            },
          };
        };
      },
    });

    try {
      await waitForElement(
        () =>
          document.querySelector(
            '[data-testid="inline-file-diff"][data-work-entry-id="activity-remote-file-change"]',
          ),
        "Historical inline diff container should render before the checkpoint becomes available.",
      );
      await vi.waitFor(() => {
        expect(turnDiffRequestCount).toBeGreaterThan(0);
        expect(document.body.textContent).toContain("Diff unavailable");
      });

      const attemptsBeforeCheckpointEvent = turnDiffRequestCount;
      checkpointReady = true;

      await vi.waitFor(() => {
        expect(connectedClient).not.toBeNull();
      });
      const client = connectedClient;
      if (client === null) {
        throw new Error("Expected the test WebSocket client to be connected.");
      }
      const connectedWsClient = client as TestWsClient;
      connectedWsClient.send(
        JSON.stringify({
          type: "push",
          sequence: 2,
          channel: ORCHESTRATION_WS_CHANNELS.domainEvent,
          data: {
            sequence: 2,
            eventId: EventId.makeUnsafe("event-turn-diff-completed-inline-refresh"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            occurredAt: isoAt(121),
            commandId: CommandId.makeUnsafe("cmd-turn-diff-completed-inline-refresh"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.turn-diff-completed",
            payload: {
              threadId: THREAD_ID,
              turnId: historicalTurnId,
              checkpointTurnCount: 2,
              checkpointRef:
                "checkpoint-historical-file-change" as OrchestrationReadModel["threads"][number]["checkpoints"][number]["checkpointRef"],
              status: "ready",
              files: [
                {
                  path: "REMOTE.md",
                  kind: "modified",
                  additions: 2,
                  deletions: 0,
                },
              ],
              assistantMessageId: "msg-assistant-file-summary" as MessageId,
              completedAt: isoAt(121),
            },
          } satisfies Extract<OrchestrationEvent, { type: "thread.turn-diff-completed" }>,
        }),
      );

      await vi.waitFor(() => {
        expect(turnDiffRequestCount).toBeGreaterThan(attemptsBeforeCheckpointEvent);
        expect(document.body.textContent).toContain("Sample inline diff change.");
        expect(document.body.textContent).not.toContain("Diff unavailable");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps an opened inline diff visible when the turn settles before later assistant messages", async () => {
    persistAppSettings({ showFileChangeDiffsInline: true, collapseCompletedWorkLogs: false });
    fixture.resolveWsRequest = (body) => {
      if (body._tag === ORCHESTRATION_WS_METHODS.getTurnDiff) {
        return {
          type: "result",
          result: {
            diff: [
              "diff --git a/.docs/ci.md b/.docs/ci.md",
              "index 1111111..2222222 100644",
              "--- a/.docs/ci.md",
              "+++ b/.docs/ci.md",
              "@@ -1,2 +1,4 @@",
              " # CI quality gates",
              " ",
              "+Sample inline diff change.",
              "+",
            ].join("\n"),
          },
        };
      }
      return null;
    };

    const initialSnapshot = createSnapshotWithSettlingInlineFileChange();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: initialSnapshot,
    });

    try {
      await waitForElement(
        () =>
          document.querySelector(
            '[data-testid="inline-file-diff"][data-work-entry-id="activity-inline-settling-file-change"]',
          ),
        "Inline diff should render before the turn settles.",
      );
      await scrollTimelineRowIntoView(
        '[data-timeline-row-id="activity-inline-settling-file-change"]',
      );
      await waitForTimelineRowVisible(
        '[data-timeline-row-id="activity-inline-settling-file-change"]',
        "Inline diff row should be visible before the turn settles.",
      );

      const settledSnapshot = createSnapshotWithSettlingInlineFileChange({ settled: true });
      fixture.snapshot = settledSnapshot;
      useStore.getState().syncServerReadModel(settledSnapshot);
      await waitForLayout();

      await waitForElement(
        () =>
          document.querySelector(
            '[data-testid="inline-file-diff"][data-work-entry-id="activity-inline-settling-file-change"]',
          ),
        "Inline diff should stay visible after the turn settles mid-stream.",
      );
    } finally {
      delete fixture.resolveWsRequest;
      await mounted.cleanup();
    }
  });

  it("keeps long proposed plans lightweight until the user expands them", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithLongProposedPlan(),
    });

    try {
      await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "Expand plan",
          ) as HTMLButtonElement | null,
        "Unable to find Expand plan button.",
      );

      expect(document.body.textContent).not.toContain("deep hidden detail only after expand");

      const expandButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "Expand plan",
          ) as HTMLButtonElement | null,
        "Unable to find Expand plan button.",
      );
      expandButton.click();

      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain("deep hidden detail only after expand");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });
  it("quotes a real assistant row across tool and metadata boundaries", async () => {
    const snapshot = createSnapshotWithRichAssistantTarget();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                checkpoints: [],
                messages: [
                  createAssistantMessage({
                    id: "quote-first" as MessageId,
                    text: "Selected response.\n\nSecond paragraph.",
                    offsetSeconds: 123,
                  }),
                  createAssistantMessage({
                    id: "quote-next" as MessageId,
                    text: "Next response.",
                    offsetSeconds: 126,
                  }),
                ],
                activities: [
                  createThreadActivity({
                    id: "quote-tool",
                    createdAt: isoAt(124),
                    kind: "tool.completed",
                    summary: "Tool call",
                    payload: {
                      itemType: "command_execution",
                      command: "echo ok",
                      status: "completed",
                    },
                    sequence: 1,
                  }),
                ],
              }
            : thread,
        ),
      },
    });
    try {
      await waitForTimelineScrollToSettle();
      const first = document.querySelector('[data-message-id="quote-first"] .chat-markdown p')!;
      const next = document.querySelector('[data-message-id="quote-next"] .chat-markdown p')!;
      expect(first).not.toBeNull();
      expect(next).not.toBeNull();
      expect(document.querySelector('[data-timeline-row-kind="work"]')).not.toBeNull();
      expect(document.querySelector('[data-message-id="quote-next"] h2.sr-only')).not.toBeNull();
      first.scrollIntoView({ block: "center" });
      // Paragraph selection can end at the following tool row's empty start,
      // outside the assistant wrapper. Include the real timestamp but no tool text.
      const tool = document.querySelector('[data-timeline-row-kind="work"]')!;
      window.getSelection()!.setBaseAndExtent(first.firstChild!, 0, tool, 0);
      first.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      await page.getByRole("button", { name: "Quote reply", exact: true }).click();
      await page.getByRole("button", { name: "Add quote to composer", exact: true }).click();
      await vi.waitFor(() => {
        const prompt = useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "";
        expect(quotedAssistantText(prompt)).toBe("Selected response.\n\nSecond paragraph.");
        expect(prompt).not.toContain("Next response.");
        expect(prompt).not.toContain("echo ok");
        expect(prompt).not.toContain("> Assistant");
      });
    } finally {
      window.getSelection()?.removeAllRanges();
      await mounted.cleanup();
    }
  });

  it.each([true, false])(
    "keeps only the card margin around a sent quote card (rich text %s)",
    async (composerRichTextEnabled) => {
      persistAppSettings({ composerRichTextEnabled });
      const card = serializeAssistantResponseContext({
        version: 1,
        kind: "quote",
        threadId: THREAD_ID,
        messageId: "msg-assistant-0" as MessageId,
        text: "assistant filler 0",
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-quote-card" as MessageId,
          targetText: `Intro\n\n${card}\n\nPlease explain.`,
          fillerPairCount: 2,
          targetPairIndex: 1,
        }),
      });
      try {
        const textRect = (node: Node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return range.getClientRects()[0]!;
        };
        await vi.waitFor(() => {
          const link = document.querySelector(
            '[data-message-id="msg-user-quote-card"] [aria-label="Go to quoted response"]',
          );
          expect(link).not.toBeNull();
          const before = link!.previousSibling!;
          const after = link!.nextSibling!;
          expect(before.textContent).toBe("Intro");
          expect(after.textContent).toBe("Please explain.");
          const lineHeight = Number.parseFloat(getComputedStyle(link!.parentElement!).lineHeight);
          const cardRect = link!.getBoundingClientRect();
          expect(cardRect.top - textRect(before).bottom).toBeLessThan(lineHeight);
          expect(textRect(after).top - cardRect.bottom).toBeLessThan(lineHeight);
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("does not submit a selected pending answer when sending a quote", async () => {
    const snapshot = createSnapshotWithRichAssistantTarget();
    const question = createThreadActivity({
      id: "quote-question",
      createdAt: isoAt(201),
      kind: "user-input.requested",
      summary: "Question",
      payload: {
        requestId: "quote-request",
        questions: [
          {
            id: "choice",
            header: "Choice",
            question: "Which choice?",
            // Keep the selection pending until Submit, rather than auto-submitting a single pick.
            multiSelect: true,
            options: [{ label: "Original answer", description: "Keep it" }],
          },
        ],
      },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({ ...thread, activities: [question] })),
      },
    });
    try {
      await page.getByText("Original answer", { exact: true }).click();
      await waitForTimelineScrollToSettle();
      const paragraph = document.querySelector<HTMLElement>('[data-message-role="assistant"] p')!;
      // A one-shot scrollIntoView can be undone when the timeline re-pins to the
      // bottom (the anchor then hides the quote toolbar); retry like
      // scrollTimelineRowIntoView until the paragraph stays in view.
      await vi.waitFor(
        async () => {
          const scrollContainer = document.querySelector<HTMLElement>(
            '[data-slot="messages-scroll-container"]',
          );
          expect(scrollContainer, "Messages scroll container must be present.").toBeTruthy();
          paragraph.scrollIntoView({ block: "center" });
          scrollContainer!.dispatchEvent(new Event("scroll"));
          await waitForTimelineScrollToSettle();
          expect(isElementVisibleWithinContainer(paragraph, scrollContainer!)).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      paragraph.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      await page.getByRole("button", { name: "Quote reply", exact: true }).click();
      await page.getByRole("textbox", { name: "Quote comment" }).fill("Explain this quote");
      page
        .getByRole("textbox", { name: "Quote comment" })
        .element()
        .dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      await expect
        .element(
          page.getByText("Finish the pending question before quoting into chat.", { exact: true }),
        )
        .toBeVisible();
      expect(getDispatchCommandRequests("thread.user-input.respond")).toHaveLength(0);
      expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { shortcut: false, planFollowUp: false },
    { shortcut: true, planFollowUp: false },
    { shortcut: true, planFollowUp: true },
  ])(
    "quotes an assistant selection and sends portable Markdown ($shortcut, plan follow-up=$planFollowUp)",
    async ({ shortcut, planFollowUp }) => {
      let snapshot = createSnapshotWithRichAssistantTarget();
      if (planFollowUp) {
        const planThread = createPlanFollowUpSnapshot().threads.find(
          (thread) => thread.id === THREAD_ID,
        )!;
        snapshot = {
          ...snapshot,
          threads: snapshot.threads.map((thread) =>
            thread.id === THREAD_ID
              ? {
                  ...thread,
                  interactionMode: planThread.interactionMode,
                  latestTurn: planThread.latestTurn,
                  proposedPlans: planThread.proposedPlans,
                }
              : thread,
          ),
        };
      }
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
      });
      try {
        await waitForTimelineScrollToSettle();
        const paragraph = await vi.waitFor(() => {
          const node = document.querySelector('[data-message-role="assistant"] p');
          expect(node).not.toBeNull();
          return node!;
        });
        const text = paragraph.textContent!.trim().slice(0, 4000);
        // Quote actions hide while their text is scrolled out of view, as a mouse selection is not.
        paragraph.scrollIntoView({ block: "center" });
        const range = document.createRange();
        range.selectNodeContents(paragraph);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        paragraph.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        await page.getByRole("button", { name: "Quote reply", exact: true }).click();
        await page.getByRole("textbox", { name: "Quote comment" }).fill("Please explain.");
        await page.getByRole("button", { name: "Back", exact: true }).click();
        await page.getByRole("button", { name: "Quote reply", exact: true }).click();
        await expect
          .element(page.getByRole("textbox", { name: "Quote comment" }))
          .toHaveValue("Please explain.");
        if (shortcut) {
          const comment = page.getByRole("textbox", { name: "Quote comment" }).element();
          comment.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              metaKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
        } else {
          await page.getByRole("button", { name: "Add quote to composer", exact: true }).click();
        }
        if (!shortcut) {
          await vi.waitFor(() => {
            const prompt =
              useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "";
            expect(quotedAssistantText(prompt)).toBe(text);
            expect(prompt).toContain("Please explain.");
          });
          // The composer keeps the caret it placed after the quote.
          const composer = await waitForComposerEditor();
          await vi.waitFor(() =>
            expect(composer.contains(document.getSelection()?.anchorNode ?? null)).toBe(true),
          );
          const send = await waitForSendButton();
          await vi.waitFor(() => expect(send.disabled).toBe(false));
          send.click();
        }
        await vi.waitFor(() => {
          const sent = getDispatchCommandRequests("thread.turn.start").map(
            (request) => (request.command as { message?: { text?: string } }).message?.text ?? "",
          );
          expect(
            sent.some(
              (prompt) =>
                quotedAssistantText(prompt) === text && prompt.includes("Please explain."),
            ),
          ).toBe(true);
        });
        // The sent bubble's card margin is the only gap before the comment.
        await vi.waitFor(() => {
          const card = [
            ...document.querySelectorAll<HTMLElement>('[aria-label="Go to quoted response"]'),
          ].at(-1);
          expect(card).toBeTruthy();
          const comment = card!.nextSibling;
          expect(comment?.textContent?.startsWith("Please explain.")).toBe(true);
          const range = document.createRange();
          range.selectNodeContents(comment!);
          const gap = range.getClientRects()[0]!.top - card!.getBoundingClientRect().bottom;
          const lineHeight = Number.parseFloat(getComputedStyle(card!.parentElement!).lineHeight);
          expect(gap).toBeLessThan(lineHeight);
        });
        await expect
          .element(page.getByRole("textbox", { name: "Quote comment" }))
          .not.toBeInTheDocument();
        await vi.waitFor(() =>
          expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "").toBe(
            "",
          ),
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  describe.each([
    { redesign: false, name: "classic dock" },
    { redesign: true, name: "redesign dock" },
  ])("expandable composer ($name)", ({ redesign }) => {
    const MULTILINE_DRAFT = "First line\nSecond line\nThird line\nFourth line";

    beforeEach(() => {
      serverBootstrapFixture = redesign ? redesignBootstrapFixture : baseServerBootstrapFixture;
      setServerBootstrap(serverBootstrapFixture);
    });

    async function mountComposer(options: {
      prompt?: string;
      viewport?: ViewportSpec;
      fillerPairCount?: number;
      configureFixture?: (fixture: TestFixture) => void;
      sessionStatus?: "running";
    }) {
      if (options.prompt !== undefined)
        useComposerDraftStore.getState().setPrompt(THREAD_ID, options.prompt);
      const mounted = await mountChatView({
        viewport: options.viewport ?? DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "expand-target" as MessageId,
          targetText: "Expand target",
          ...(options.fillerPairCount ? { fillerPairCount: options.fillerPairCount } : {}),
          ...(options.sessionStatus ? { sessionStatus: options.sessionStatus } : {}),
        }),
        ...(options.configureFixture ? { configureFixture: options.configureFixture } : {}),
      });
      const editor = await waitForComposerEditor();
      const form = editor.closest("form")!;
      return { mounted, editor, form };
    }

    const toggle = () => document.querySelector<HTMLButtonElement>("[data-composer-expand-toggle]");

    it("offers the toggle at three line breaks and expands to the measured budget", async () => {
      const { mounted, editor, form } = await mountComposer({ prompt: "One\nTwo" });
      try {
        await waitForLayout();
        expect(toggle()).toBeNull();
        useComposerDraftStore.getState().setPrompt(THREAD_ID, MULTILINE_DRAFT);
        await vi.waitFor(() => expect(toggle()).not.toBeNull());
        const host = form.closest<HTMLElement>("[data-composer-dock-host]")!;
        const dock = form.closest<HTMLElement>('[data-slot="composer-dock"]')!;
        const stack = dock.firstElementChild as HTMLElement;
        // The whole dock stack (tray and branch line included) fits half the
        // host and the dock's own cap.
        const dockCap = getComputedStyle(dock).maxHeight;
        const room = Math.min(
          host.clientHeight * 0.5,
          dockCap.endsWith("px") ? Number.parseFloat(dockCap) : Number.POSITIVE_INFINITY,
        );
        const budget =
          Math.floor(Math.min(576, room - (stack.offsetHeight - editor.offsetHeight)) / 8) * 8;
        expect(toggle()!.getAttribute("aria-controls")).toBe(editor.id);
        await page.elementLocator(toggle()!).click();
        await vi.waitFor(() => expect(form.getAttribute("data-composer-expanded")).toBe("true"));
        expect(getComputedStyle(editor).maxHeight).toBe(`${budget}px`);
        expect(toggle()!.getAttribute("aria-label")).toBe("Shrink editor");
        expect(toggle()!.getAttribute("aria-expanded")).toBe("true");
        expect(dock.getBoundingClientRect().height).toBeLessThanOrEqual(host.clientHeight);
        // Filling the expanded editor never turns the dock into a scroll surface.
        useComposerDraftStore
          .getState()
          .setPrompt(THREAD_ID, Array.from({ length: 80 }, (_, i) => `Line ${i}`).join("\n"));
        await waitForLayout();
        expect(dock.scrollHeight).toBeLessThanOrEqual(dock.clientHeight + 1);
      } finally {
        await mounted.cleanup();
      }
    });

    it("hides the toggle when a short window leaves no room", async () => {
      const { mounted, form } = await mountComposer({
        prompt: MULTILINE_DRAFT,
        viewport: { name: "short", width: 960, height: 500 },
      });
      try {
        await waitForLayout();
        expect(toggle()).toBeNull();
        const host = form.closest<HTMLElement>("[data-composer-dock-host]")!;
        const dock = form.closest<HTMLElement>('[data-slot="composer-dock"]')!;
        expect(dock.getBoundingClientRect().height).toBeLessThanOrEqual(host.clientHeight);
      } finally {
        await mounted.cleanup();
      }
    });

    it("shrinks when the draft is cleared", async () => {
      const { mounted, form } = await mountComposer({ prompt: MULTILINE_DRAFT });
      try {
        await vi.waitFor(() => expect(toggle()).not.toBeNull());
        await page.elementLocator(toggle()!).click();
        await vi.waitFor(() => expect(form.getAttribute("data-composer-expanded")).toBe("true"));
        useComposerDraftStore.getState().setPrompt(THREAD_ID, "");
        await vi.waitFor(() => expect(form.hasAttribute("data-composer-expanded")).toBe(false));
      } finally {
        await mounted.cleanup();
      }
    });

    it.each([false, true])(
      "keeps a backward selection and the editor scroll across click and keyboard toggles (terminal open=%s)",
      async (terminalOpen) => {
        useTerminalStateStore.getState().setTerminalOpen(THREAD_ID, terminalOpen);
        const lines = Array.from({ length: 60 }, (_, index) => `Draft line ${index}`).join("\n");
        const { mounted, editor, form } = await mountComposer({ prompt: lines });
        try {
          if (terminalOpen) {
            await expect
              .element(page.getByRole("textbox", { name: "Terminal input" }))
              .toBeInTheDocument();
            await waitForLayout();
          }
          await vi.waitFor(() => expect(toggle()).not.toBeNull());
          editor.focus();
          const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
          walker.nextNode();
          const text = walker.nextNode() ?? walker.currentNode;
          const selection = window.getSelection()!;
          selection.setBaseAndExtent(text, 8, text, 2);
          editor.scrollTop = 120;
          await waitForLayout();
          const before = {
            anchor: selection.anchorOffset,
            focus: selection.focusOffset,
            text: selection.toString(),
          };

          await page.elementLocator(toggle()!).click();
          await vi.waitFor(() => expect(form.getAttribute("data-composer-expanded")).toBe("true"));
          await waitForLayout();
          expect(document.activeElement).toBe(editor);
          expect(selection.anchorOffset).toBe(before.anchor);
          expect(selection.focusOffset).toBe(before.focus);
          expect(selection.toString()).toBe(before.text);
          expect(editor.scrollTop).toBe(120);

          toggle()!.focus();
          await userEvent.keyboard("{Enter}");
          await vi.waitFor(() => expect(form.hasAttribute("data-composer-expanded")).toBe(false));
          await waitForLayout();
          expect(document.activeElement).toBe(editor);
          expect(selection.toString()).toBe(before.text);
          expect(selection.anchorOffset).toBe(before.anchor);
        } finally {
          await mounted.cleanup();
        }
      },
    );

    it("keeps the historical reading position when expanding", async () => {
      const { mounted, form } = await mountComposer({
        prompt: MULTILINE_DRAFT,
        fillerPairCount: 40,
      });
      try {
        const timeline = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]'),
          "Timeline missing",
        );
        await vi.waitFor(() =>
          expect(timeline.scrollHeight).toBeGreaterThan(timeline.clientHeight + 400),
        );
        timeline.scrollTop = (timeline.scrollHeight - timeline.clientHeight) / 2;
        timeline.dispatchEvent(new Event("scroll"));
        await waitForLayout();
        const anchor = Array.from(
          timeline.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
        ).find((row) => row.getBoundingClientRect().top >= timeline.getBoundingClientRect().top)!;
        const anchorTop = anchor.getBoundingClientRect().top;
        await vi.waitFor(() => expect(toggle()).not.toBeNull());
        await page.elementLocator(toggle()!).click();
        await vi.waitFor(() => expect(form.getAttribute("data-composer-expanded")).toBe("true"));
        await waitForLayout();
        expect(Math.abs(anchor.getBoundingClientRect().top - anchorTop)).toBeLessThanOrEqual(2);
      } finally {
        await mounted.cleanup();
      }
    });

    it("lets Escape shrink the editor before a bare thread.stop binding can fire", async () => {
      const { mounted, editor, form } = await mountComposer({
        prompt: MULTILINE_DRAFT,
        sessionStatus: "running",
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                ...createModKeybinding("thread.stop", "escape"),
                shortcut: {
                  ...createModKeybinding("thread.stop", "escape").shortcut,
                  modKey: false,
                },
              },
            ],
          };
        },
      });
      try {
        await vi.waitFor(() => expect(toggle()).not.toBeNull());
        await page.elementLocator(toggle()!).click();
        await vi.waitFor(() => expect(form.getAttribute("data-composer-expanded")).toBe("true"));
        editor.focus();
        editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        editor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
            isComposing: true,
          }),
        );
        editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        await waitForLayout();
        expect(form.getAttribute("data-composer-expanded")).toBe("true");

        await userEvent.keyboard("{Escape}");
        await vi.waitFor(() => expect(form.hasAttribute("data-composer-expanded")).toBe(false));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(getDispatchCommandRequests("thread.turn.interrupt")).toHaveLength(0);
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt).toBe(
          MULTILINE_DRAFT,
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows a drop overlay and announces it while files are dragged over", async () => {
      const { mounted } = await mountComposer({});
      try {
        const shell = await waitForComposerShell();
        const transfer = new DataTransfer();
        transfer.items.add(new File(["x"], "notes.txt", { type: "text/plain" }));
        shell.dispatchEvent(
          new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: transfer }),
        );
        await vi.waitFor(() =>
          expect(document.querySelector("[data-composer-drop-overlay]")).not.toBeNull(),
        );
        const overlay = document.querySelector<HTMLElement>("[data-composer-drop-overlay]")!;
        expect(overlay.getAttribute("aria-hidden")).toBe("true");
        expect(getComputedStyle(overlay).pointerEvents).toBe("none");
        expect(
          Array.from(shell.querySelectorAll('[role="status"]')).some(
            (status) => status.textContent === "Drop files to attach",
          ),
        ).toBe(true);
        shell.dispatchEvent(
          new DragEvent("dragleave", { bubbles: true, cancelable: true, dataTransfer: transfer }),
        );
        await vi.waitFor(() =>
          expect(document.querySelector("[data-composer-drop-overlay]")).toBeNull(),
        );

        // A file-tree drag inserts a mention, so it must not promise an attachment.
        const mentionTransfer = new DataTransfer();
        mentionTransfer.setData(F5_FILE_MENTION_MIME, "{}");
        shell.dispatchEvent(
          new DragEvent("dragenter", {
            bubbles: true,
            cancelable: true,
            dataTransfer: mentionTransfer,
          }),
        );
        await vi.waitFor(() =>
          expect(
            document.querySelector("[data-composer-drop-overlay]")?.getAttribute("data-drop-kind"),
          ).toBe("reference"),
        );
        expect(document.querySelector("[data-composer-drop-overlay]")?.textContent).toBe(
          "Drop to mention",
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows six attachments behind a disclosure and opens it for a warning", async () => {
      const paths = Array.from({ length: 8 }, (_, index) => `/repo/project/file-${index}.ts`);
      useComposerDraftStore.getState().setFilePaths(THREAD_ID, paths);
      const { mounted } = await mountComposer({});
      const image = createComposerImageAttachment({ id: "huge-image", name: "huge.svg" });
      try {
        const chips = () =>
          document.querySelectorAll('[data-composer-attachment-tray] button[aria-label^="Remove"]');
        await vi.waitFor(() => expect(chips()).toHaveLength(6));
        const disclosure = page.getByRole("button", { name: "Show all 8 attachments" });
        await disclosure.click();
        await vi.waitFor(() => expect(chips()).toHaveLength(8));
        await page.getByRole("button", { name: "Show fewer attachments" }).click();
        await vi.waitFor(() => expect(chips()).toHaveLength(6));

        useComposerDraftStore
          .getState()
          .addImage(THREAD_ID, { ...image, sizeBytes: Number.MAX_SAFE_INTEGER });
        await vi.waitFor(() => expect(chips()).toHaveLength(9));
        expect(document.body.textContent).not.toContain("Show all 9 attachments");
      } finally {
        URL.revokeObjectURL(image.previewUrl);
        await mounted.cleanup();
      }
    });
  });

  it("keeps one ordinary workflow draft through repeated New Workflow shortcuts and submission", async () => {
    let finish!: (response: WsRequestResolution) => void;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithRichAssistantTarget(),
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          keybindings: [createModKeybinding("workflow.new", "n", { shiftKey: true })],
        };
        next.resolveWsRequest = (body) =>
          body._tag === WS_METHODS.workflowPlatformCreateRun
            ? new Promise<WsRequestResolution>((resolve) => {
                finish = resolve;
              })
            : null;
      },
    });
    const open = () =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "n",
          shiftKey: true,
          ctrlKey: !isMacPlatform(navigator.platform),
          metaKey: isMacPlatform(navigator.platform),
          cancelable: true,
          bubbles: true,
        }),
      );
    try {
      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
      open();
      const editor = page.getByRole("dialog").getByTestId("composer-editor");
      await editor.fill("Keep this draft");
      const revision = useWorkflowCreateDialogStore.getState().revision;
      open();
      await expect.element(editor).toHaveTextContent("Keep this draft");
      await page.getByRole("button", { name: /^Start workflow/ }).click();
      await vi.waitFor(() => expect(finish).toBeDefined());
      open();
      expect(useWorkflowCreateDialogStore.getState().revision).toBe(revision);
      await expect.element(page.getByRole("button", { name: /Starting/ })).toBeDisabled();
      expect(
        wsRequests.filter((r) => r._tag === WS_METHODS.workflowPlatformCreateRun),
      ).toHaveLength(1);
    } finally {
      finish?.({ type: "error", message: "Rejected for test" });
      useWorkflowCreateDialogStore.getState().close();
      await mounted.cleanup();
    }
  });

  it.each(["empty workflow", "scheduled", "side chat"])(
    "hides continuation in a %s thread",
    async (kind) => {
      const snapshot =
        kind === "empty workflow"
          ? createMergeWorkflowPlanFollowUpSnapshot()
          : createSnapshotWithRichAssistantTarget();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) => ({
            ...thread,
            ...(kind === "empty workflow" ? { messages: [], latestTurn: null } : {}),
            ...(kind === "scheduled"
              ? {
                  scheduledOrigin: {
                    taskId: ScheduledTaskId.makeUnsafe("task"),
                    runId: ScheduledTaskRunId.makeUnsafe("run"),
                  },
                }
              : {}),
            ...(kind === "side chat" ? { sideChatOf: ThreadId.make("parent") } : {}),
          })),
        },
      });
      try {
        await expect.element(page.getByRole("button", { name: "Display density" })).toBeVisible();
        expect(page.getByRole("button", { name: "Continue with…" }).elements()).toHaveLength(0);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  async function mountSynthesis(status: "completed" | "running" | "error") {
    const snapshot = createSnapshotWithRichAssistantTarget();
    const id = MessageId.make("msg-assistant-rich-target");
    const turnId = TurnId.make("turn-rich-assistant-target");
    const summary = {
      id: "investigation",
      title: "Missing items",
      projectId: PROJECT_ID,
      investigatorA: {},
      investigatorB: {},
      synthesis: {
        status,
        threadId: THREAD_ID,
        pinnedTurnId: status === "completed" ? turnId : null,
        pinnedAssistantMessageId: status === "completed" ? id : null,
        updatedAt: NOW_ISO,
      },
    } as unknown as import("../types").InvestigationWorkflow;
    const workflow = { ...summary, problemPrompt: "Where did the items go?" };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          messages: thread.messages.map((m) =>
            m.id === id ? { ...m, text: "Pinned root cause", turnId } : m,
          ),
        })),
      },
      configureFixture: (next) => {
        next.resolveWsRequest = (body) => {
          if (
            body._tag === ORCHESTRATION_WS_METHODS.getThreadHistoryPage &&
            body.anchorMessageId === id
          )
            return {
              type: "result",
              result: {
                threadId: THREAD_ID,
                detailSequence: 1,
                messages: [],
                checkpoints: [],
                completedReply: {
                  status: "found",
                  threadId: THREAD_ID,
                  messageId: id,
                  turnId,
                  text: "Pinned root cause",
                  completedAt: isoAt(124),
                  originalRequest: null,
                  requestOmitted: false,
                  hasAttachments: false,
                },
              },
            };
          return body._tag === WS_METHODS.workflowPlatformInspectRun
            ? {
                type: "result",
                result: { workflowDetails: { runKind: "investigation", workflow } },
              }
            : null;
        };
      },
    });
    return { mounted, summary, id, workflow };
  }

  it("continues from the pinned RCA in the header even after later replies", async () => {
    const { mounted, summary, id, workflow } = await mountSynthesis("completed");
    try {
      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
      useStore.setState({ investigationWorkflows: [summary] });
      await page.getByRole("button", { name: "Continue with…" }).click();
      await page.getByRole("menuitem", { name: "Feature" }).click();
      await vi.waitFor(() =>
        expect(useWorkflowCreateDialogStore.getState().continuation).toMatchObject({
          kind: "investigation",
          messageId: id,
          result: "Pinned root cause",
          originalRequest: workflow.problemPrompt,
        }),
      );
    } finally {
      useWorkflowCreateDialogStore.getState().close();
      await mounted.cleanup();
    }
  });

  async function openRichAnswerActions() {
    const trigger = await vi.waitFor(
      () => {
        const element = document.querySelector<HTMLButtonElement>(
          '[data-message-id="msg-assistant-rich-target"] button[aria-label="Message actions"]',
        );
        expect(element).toBeTruthy();
        return element!;
      },
      { timeout: 10_000 },
    );
    trigger.scrollIntoView({ block: "center" });
    trigger.click();
  }

  it.each(["running", "error"] as const)(
    "keeps completed message actions when a synthesis retry is %s",
    async (status) => {
      const { mounted, summary, id, workflow } = await mountSynthesis(status);
      try {
        await expect.element(page.getByTestId("composer-editor")).toBeVisible();
        useStore.setState({ investigationWorkflows: [summary] });
        await vi.waitFor(() =>
          expect(page.getByRole("button", { name: "Continue with…" }).elements()).toHaveLength(0),
        );
        await openRichAnswerActions();
        await page.getByRole("menuitem", { name: "Continue with…" }).hover();
        await page.getByRole("menuitem", { name: "Feature" }).click();
        await vi.waitFor(() =>
          expect(useWorkflowCreateDialogStore.getState().continuation).toMatchObject({
            kind: "workflow",
            selection: "message",
            messageId: id,
            result: "Pinned root cause",
            originalRequest: workflow.problemPrompt,
          }),
        );
      } finally {
        useWorkflowCreateDialogStore.getState().close();
        await mounted.cleanup();
      }
    },
  );

  it("keeps an interrupted historical answer out of the continuation menu", async () => {
    const snapshot = createSnapshotWithRichAssistantTarget();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          messages: thread.messages.map((message) =>
            message.id === "msg-assistant-rich-target"
              ? {
                  ...message,
                  turnId: TurnId.make("turn-rich-assistant-target"),
                  unsuccessfulTurn: true,
                }
              : message,
          ),
        })),
      },
    });
    try {
      await openRichAnswerActions();
      await expect.element(page.getByRole("menu")).toBeVisible();
      expect(page.getByText("Continue with…").elements()).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    ["Thread", "New thread", "conversation"],
    ["Message", "New thread", "conversation"],
    ["Thread", "Feature", "conversation"],
    ["Thread", "Investigation", "conversation"],
    ["Thread", "Code Review", "conversation"],
    ["Thread", "Document", "conversation"],
    ["Message", "Feature", "conversation"],
    ["Message", "Investigation", "conversation"],
    ["Message", "Code Review", "conversation"],
    ["Message", "Document", "conversation"],
    ["Thread", "Document", "implementation"],
    ["Message", "New thread", "implementation"],
    ["Message", "Code Review", "author"],
    ["Thread", "Investigation", "merge"],
    ["Thread", "Feature", "document"],
  ] as const)(
    "continues a completed %s response to %s from %s",
    async (menu, destination, stage) => {
      const workflow = stage !== "conversation";
      const snapshot = createSnapshotWithRichAssistantTarget();
      const turnId = TurnId.make("turn-rich-assistant-target");
      const message = snapshot.threads[0]!.messages.find(
        (m) => m.id === "msg-assistant-rich-target",
      )!;
      const requests: unknown[] = [];
      let inspections = 0;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          planningWorkflows: workflow
            ? [
                createPlanningWorkflow({
                  projectId: PROJECT_ID,
                  ...(stage === "implementation"
                    ? {
                        implementation: createWorkflowImplementation({
                          threadId: THREAD_ID,
                          status: "completed",
                        }),
                      }
                    : stage === "merge"
                      ? { merge: { threadId: THREAD_ID, status: "merged" } }
                      : { branchAThreadId: THREAD_ID }),
                  ...(stage === "document"
                    ? { templateId: "builtin.document.dual", documentType: "rfc" }
                    : {}),
                }),
              ]
            : [],
          threads: snapshot.threads.map((t) => ({
            ...t,
            messages: t.messages.map((m) => (m === message ? { ...m, turnId } : m)),
          })),
        },
        configureFixture: (next) => {
          next.resolveWsRequest = (body) => {
            if (body._tag === WS_METHODS.workflowPlatformInspectRun) {
              inspections++;
              return {
                type: "result",
                result: {
                  workflowDetails: {
                    runKind: "planning",
                    workflow: {
                      ...useStore.getState().planningWorkflows[0],
                      requirementPrompt: "Actual workflow requirement",
                    },
                  },
                },
              };
            }
            if (body._tag !== ORCHESTRATION_WS_METHODS.getThreadHistoryPage) return null;
            requests.push(body.anchorMessageId);
            return {
              type: "result",
              result: {
                threadId: THREAD_ID,
                detailSequence: 1,
                messages: [],
                checkpoints: [],
                completedReply: {
                  status: "found",
                  threadId: THREAD_ID,
                  messageId: message.id,
                  turnId,
                  text: message.text,
                  originalRequest: "First question",
                  completedAt: isoAt(124),
                  requestOmitted: false,
                  hasAttachments: false,
                },
              },
            };
          };
        },
      });
      try {
        if (destination === "New thread")
          useComposerDraftStore.getState().setPrompt(THREAD_ID, "Keep this draft");
        if (menu === "Thread") {
          await page.getByRole("button", { name: "Continue with…" }).click();
        } else {
          await openRichAnswerActions();
          await page.getByRole("menuitem", { name: "Continue with…" }).hover();
        }
        await expect
          .element(page.getByRole("menuitem", { name: destination, exact: true }))
          .toBeVisible();
        expect(requests).toHaveLength(0);
        await page.getByRole("menuitem", { name: destination, exact: true }).click();
        if (destination === "New thread") {
          await vi.waitFor(() => {
            const store = useComposerDraftStore.getState();
            const id = store.getDraftThreadByProjectId(PROJECT_ID)?.threadId;
            expect(id).toBeTruthy();
            const draft = store.draftsByThreadId[id!]!.prompt;
            expect(store.getDraftThread(id!)?.continuedFrom?.threadId).toBe(THREAD_ID);
            expect(draft).toBe(`[Source thread](${promptLinkScheme}://thread/${THREAD_ID}) `);
            expect(store.draftsByThreadId[THREAD_ID]?.prompt).toBe("Keep this draft");
          });
          await vi.waitFor(() =>
            expect(document.querySelector("[data-composer-thread-reference]")).toBeTruthy(),
          );
          expect(useWorkflowCreateDialogStore.getState().projectId).toBeNull();
        } else
          await vi.waitFor(() =>
            expect(useWorkflowCreateDialogStore.getState()).toMatchObject({
              destination: {
                Feature: "planning",
                Investigation: "investigation",
                "Code Review": "codeReview",
                Document: "document",
              }[destination],
              continuation: {
                kind: workflow ? "workflow" : "conversation",
                selection: menu === "Thread" ? "latest" : "message",
                result: message.text,
                originalRequest: workflow ? "Actual workflow requirement" : "First question",
              },
            }),
          );
        expect(inspections).toBe(workflow && destination !== "New thread" ? 1 : 0);
        expect(requests).toEqual(
          destination === "New thread" ? [] : [menu === "Thread" ? null : message.id],
        );
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
      } finally {
        useWorkflowCreateDialogStore.getState().close();
        await mounted.cleanup();
      }
    },
  );
  describe("Quote in reply", () => {
    async function openQuoteMenu() {
      const row = await vi.waitFor(() => {
        const node = document.querySelector<HTMLElement>(
          '[data-message-id="msg-assistant-rich-target"]',
        );
        expect(node).not.toBeNull();
        return node!;
      });
      row.scrollIntoView({ block: "center" });
      const trigger = row.querySelector<HTMLButtonElement>('button[aria-label="Message actions"]');
      expect(trigger).not.toBeNull();
      trigger!.click();
      await page.getByRole("menuitem", { name: "Quote in reply" }).click();
    }

    it("quotes a whole assistant message into the composer without sending", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithRichAssistantTarget(),
      });
      try {
        await openQuoteMenu();
        await vi.waitFor(() =>
          expect(
            quotedAssistantText(
              useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "",
            ),
          ).toContain("## 9. UX Patterns Worth Porting (MEDIUM VALUE)"),
        );
        expect(getDispatchCommandRequests("thread.turn.start")).toHaveLength(0);
      } finally {
        await mounted.cleanup();
      }
    });

    it("shows the limit error and inserts nothing when the quote would exceed the limit", async () => {
      setTestInputLimit(10);
      const toast = vi.spyOn(toastManager, "add");
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithRichAssistantTarget(),
      });
      try {
        await openQuoteMenu();
        await vi.waitFor(() =>
          expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
              type: "error",
              title: "This quote would exceed the message limit.",
            }),
          ),
        );
        expect(useComposerDraftStore.getState().draftsByThreadId[THREAD_ID]?.prompt ?? "").toBe("");
      } finally {
        toast.mockRestore();
        await mounted.cleanup();
      }
    });

    it("reports a quote the composer cannot take", async () => {
      const toast = vi.spyOn(toastManager, "add");
      const snapshot = createSnapshotWithRichAssistantTarget();
      const question = createThreadActivity({
        id: "menu-quote-question",
        createdAt: isoAt(201),
        kind: "user-input.requested",
        summary: "Question",
        payload: {
          requestId: "menu-quote-request",
          questions: [
            {
              id: "choice",
              header: "Choice",
              question: "Which choice?",
              options: [{ label: "Original answer", description: "Keep it" }],
            },
          ],
        },
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) => ({ ...thread, activities: [question] })),
        },
      });
      try {
        await openQuoteMenu();
        await vi.waitFor(() =>
          expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({ type: "error", title: "Could not quote this message" }),
          ),
        );
      } finally {
        toast.mockRestore();
        await mounted.cleanup();
      }
    });
  });

  describe("render isolation", () => {
    const OTHER_THREAD_ID = "thread-render-isolation-other" as ThreadId;
    const NO_COMMITS = { timeline: 0, composer: 0 };

    function resetRenderCommits() {
      renderCommits.timeline = 0;
      renderCommits.composer = 0;
    }

    // Waits until neither subtree has committed for a while, so late effects count.
    async function waitForRenderQuiet() {
      let previous = { ...renderCommits };
      let stableSince = performance.now();
      await vi.waitFor(
        () => {
          const now = performance.now();
          if (
            renderCommits.timeline !== previous.timeline ||
            renderCommits.composer !== previous.composer
          ) {
            previous = { ...renderCommits };
            stableSince = now;
          }
          expect(now - stableSince).toBeGreaterThan(400);
        },
        { timeout: 10_000, interval: 50 },
      );
    }

    async function mountIsolatedChatView(
      options: { projectScripts?: ProjectScript[]; viewport?: ViewportSpec } = {},
    ) {
      let connectedClient: TestWsClient | null = null;
      const baseSnapshot = addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-render-isolation" as MessageId,
          targetText: "render isolation",
          targetAttachmentCount: 1,
          fillerPairCount: 4,
          targetPairIndex: 3,
        }),
        OTHER_THREAD_ID,
      );
      const snapshot = options.projectScripts
        ? Object.assign({}, baseSnapshot, {
            projects: baseSnapshot.projects.map((project) =>
              project.id === PROJECT_ID
                ? Object.assign({}, project, { scripts: options.projectScripts })
                : project,
            ),
          })
        : baseSnapshot;
      const mounted = await mountChatView({
        viewport: options.viewport ?? DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (next) => {
          next.resolveWsRequest = (_body, client) => {
            connectedClient = client;
            return null;
          };
        },
      });
      await waitForComposerEditor();
      await vi.waitFor(() => expect(connectedClient).not.toBeNull());
      await waitForRenderQuiet();
      // The profiled wrappers are mounted, so a zero below means "no commit", not "absent".
      expect(renderCommits.timeline).toBeGreaterThan(0);
      expect(renderCommits.composer).toBeGreaterThan(0);
      return {
        mounted,
        client: connectedClient as unknown as TestWsClient,
        nextSequence: snapshot.snapshotSequence + 1,
      };
    }

    it("does not commit the timeline, composer or panel for a token on another thread", async () => {
      const { mounted, client, nextSequence } = await mountIsolatedChatView();
      try {
        useRightPanelStore.getState().open(THREAD_ID, "files");
        await vi.waitFor(() => expect(tabStripRenders.count).toBeGreaterThan(0));
        await waitForRenderQuiet();
        const tabStripBefore = tabStripRenders.count;
        resetRenderCommits();
        client.send(
          JSON.stringify({
            type: "push",
            sequence: 2,
            channel: ORCHESTRATION_WS_CHANNELS.domainEvent,
            data: {
              sequence: nextSequence,
              eventId: EventId.makeUnsafe("event-render-isolation-other-token"),
              aggregateKind: "thread",
              aggregateId: OTHER_THREAD_ID,
              occurredAt: isoAt(240),
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "thread.message-sent",
              payload: {
                threadId: OTHER_THREAD_ID,
                messageId: "msg-render-isolation-other" as MessageId,
                role: "assistant",
                text: "background token",
                turnId: TurnId.makeUnsafe("turn-render-isolation-other"),
                streaming: true,
                createdAt: isoAt(240),
                updatedAt: isoAt(240),
              },
            } satisfies Extract<OrchestrationEvent, { type: "thread.message-sent" }>,
          }),
        );
        await vi.waitFor(() => {
          const thread = useStore.getState().threads.find((entry) => entry.id === OTHER_THREAD_ID);
          expect(thread?.messages.some((message) => message.text === "background token")).toBe(
            true,
          );
        });
        await waitForRenderQuiet();
        expect({ ...renderCommits }).toEqual(NO_COMMITS);
        expect(tabStripRenders.count).toBe(tabStripBefore);
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not commit the timeline or composer for an equal provider snapshot", async () => {
      const { mounted, client } = await mountIsolatedChatView();
      try {
        resetRenderCommits();
        client.send(
          JSON.stringify({
            type: "push",
            sequence: 2,
            channel: WS_CHANNELS.serverConfigUpdated,
            data: {
              source: "providers",
              issues: [],
              providers: structuredClone(fixture.serverConfig.providers),
            },
          }),
        );
        await waitForRenderQuiet();
        expect({ ...renderCommits }).toEqual(NO_COMMITS);
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not commit the timeline or composer for an unrelated settings write", async () => {
      const { mounted } = await mountIsolatedChatView();
      try {
        resetRenderCommits();
        const stored = JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY) ?? "{}");
        localStorage.setItem(
          APP_SETTINGS_STORAGE_KEY,
          JSON.stringify({ ...stored, sidebarThreadPreviewCount: 9 }),
        );
        window.dispatchEvent(
          new CustomEvent("t3code:local_storage_change", {
            detail: { key: APP_SETTINGS_STORAGE_KEY },
          }),
        );
        await vi.waitFor(() =>
          expect(
            parsePersistedAppSettings(localStorage.getItem(APP_SETTINGS_STORAGE_KEY))
              .sidebarThreadPreviewCount,
          ).toBe(9),
        );
        await waitForRenderQuiet();
        expect({ ...renderCommits }).toEqual(NO_COMMITS);
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not commit the conversation when an image preview opens", async () => {
      const { mounted } = await mountIsolatedChatView();
      try {
        const preview = await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>('[aria-label="Preview attachment-1.png"]'),
          "The user message image should render a preview button.",
        );
        resetRenderCommits();
        preview.click();
        await waitForElement(
          () => document.querySelector('[aria-label="Expanded image preview"]'),
          "Clicking the image should open the expanded preview.",
        );
        await waitForRenderQuiet();
        expect(renderCommits.timeline).toBe(0);
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not commit the conversation when a dialog opens", async () => {
      const { mounted } = await mountIsolatedChatView({
        projectScripts: [
          {
            id: "test",
            name: "Test",
            command: "bun test",
            icon: "test",
            runOnWorktreeCreate: false,
          },
        ],
      });
      try {
        const scriptMenu = await waitForElement(
          () => document.querySelector<HTMLButtonElement>('[aria-label="Script actions"]'),
          "The project actions menu should render once the project has an action.",
        );
        scriptMenu.click();
        const addAction = await waitForElement(
          () =>
            Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) =>
              item.textContent?.includes("Add action"),
            ) ?? null,
          "The actions menu should offer Add action.",
        );
        await waitForRenderQuiet();
        resetRenderCommits();
        addAction.click();
        await waitForElement(
          () => document.querySelector('[data-slot="dialog-popup"]'),
          "The add action dialog should open.",
        );
        await waitForRenderQuiet();
        expect(renderCommits.timeline).toBe(0);
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not commit the timeline while typing in the composer", async () => {
      const { mounted } = await mountIsolatedChatView();
      try {
        const editor = await waitForComposerEditor();
        editor.focus();
        await waitForRenderQuiet();
        resetRenderCommits();
        await userEvent.keyboard("draft text");
        await vi.waitFor(() => expect(editor.textContent).toContain("draft text"));
        await waitForRenderQuiet();
        expect(renderCommits.composer).toBeGreaterThan(0);
        expect(renderCommits.timeline).toBe(0);
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not re-render the sidebar for a router update that keeps the location", async () => {
      const { mounted } = await mountIsolatedChatView();
      try {
        expect(sidebarRenders.count).toBeGreaterThan(0);
        const before = sidebarRenders.count;
        await mounted.router.invalidate();
        await waitForRenderQuiet();
        expect(sidebarRenders.count).toBe(before);
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not commit the timeline or composer when the right panel toggles", async () => {
      // Keep the composer above its compact-footer breakpoint with the files
      // panel open. Crossing that breakpoint legitimately commits a new layout,
      // as does the turn outline or status column moving in or out of the
      // gutters, so those stay off here.
      persistAppSettings({ wideScreenGutters: false });
      const { mounted } = await mountIsolatedChatView({
        viewport: { ...DEFAULT_VIEWPORT, width: 2560 },
      });
      try {
        resetRenderCommits();
        // Not the plan panel: the composer shows whether that one is open.
        useRightPanelStore.getState().open(THREAD_ID, "files");
        await vi.waitFor(() => expect(tabStripRenders.count).toBeGreaterThan(0));
        await waitForRenderQuiet();
        expect({ ...renderCommits }).toEqual(NO_COMMITS);

        useRightPanelStore.getState().close(THREAD_ID);
        await vi.waitFor(() =>
          expect(
            selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID).isOpen,
          ).toBe(false),
        );
        await waitForRenderQuiet();
        expect({ ...renderCommits }).toEqual(NO_COMMITS);
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not commit the timeline or composer when the right panel toggles with side space on", async () => {
      // Wide enough that the gutters stay above both thresholds with the
      // panel open: every animation frame re-measures them, and none of that
      // may reach React.
      persistAppSettings({ wideScreenGutters: true });
      const { mounted } = await mountIsolatedChatView({
        viewport: { ...DEFAULT_VIEWPORT, width: 3440 },
      });
      try {
        resetRenderCommits();
        useRightPanelStore.getState().open(THREAD_ID, "files");
        await vi.waitFor(() => expect(tabStripRenders.count).toBeGreaterThan(0));
        await waitForRenderQuiet();
        expect({ ...renderCommits }).toEqual(NO_COMMITS);

        useRightPanelStore.getState().close(THREAD_ID);
        await vi.waitFor(() =>
          expect(
            selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID).isOpen,
          ).toBe(false),
        );
        await waitForRenderQuiet();
        expect({ ...renderCommits }).toEqual(NO_COMMITS);
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not re-render the right panel tabs for a token on the open thread", async () => {
      const { mounted, client, nextSequence } = await mountIsolatedChatView();
      try {
        useRightPanelStore.getState().open(THREAD_ID, "plan");
        await vi.waitFor(() => expect(tabStripRenders.count).toBeGreaterThan(0));
        await waitForRenderQuiet();
        const before = tabStripRenders.count;
        client.send(
          JSON.stringify({
            type: "push",
            sequence: 2,
            channel: ORCHESTRATION_WS_CHANNELS.domainEvent,
            data: {
              sequence: nextSequence,
              eventId: EventId.makeUnsafe("event-render-isolation-own-token"),
              aggregateKind: "thread",
              aggregateId: THREAD_ID,
              occurredAt: isoAt(240),
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "thread.message-sent",
              payload: {
                threadId: THREAD_ID,
                messageId: "msg-render-isolation-own" as MessageId,
                role: "assistant",
                text: "foreground token",
                turnId: TurnId.makeUnsafe("turn-render-isolation-own"),
                streaming: true,
                createdAt: isoAt(240),
                updatedAt: isoAt(240),
              },
            } satisfies Extract<OrchestrationEvent, { type: "thread.message-sent" }>,
          }),
        );
        await vi.waitFor(() => {
          const thread = useStore.getState().threads.find((entry) => entry.id === THREAD_ID);
          expect(thread?.messages.some((message) => message.text === "foreground token")).toBe(
            true,
          );
        });
        await waitForRenderQuiet();
        expect(tabStripRenders.count).toBe(before);
      } finally {
        await mounted.cleanup();
      }
    });
  });

  describe("fluid conversation column", () => {
    const LATEST_ASSISTANT_ID = "msg-assistant-21" as MessageId;
    const LONG_CODE_LINE = `const fluidColumnProbe = ${JSON.stringify("x".repeat(320))};`;
    const LONG_PARAGRAPH = Array.from(
      { length: 40 },
      (_, index) => `fluid column sentence ${index} keeps running text readable`,
    ).join(" ");

    function createSnapshotWithWideAssistantReply(): OrchestrationReadModel {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-fluid-column" as MessageId,
        targetText: "fluid column",
        tasks: [
          {
            id: "task-gutter-1",
            content: "Measure the gutters",
            activeForm: "Measuring the gutters",
            status: "in_progress",
          },
          {
            id: "task-gutter-2",
            content: "Move the status cards",
            activeForm: "Moving the status cards",
            status: "pending",
          },
        ],
      });
      const markdown = [LONG_PARAGRAPH, "", "```ts", LONG_CODE_LINE, "```"].join("\n");
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? Object.assign({}, thread, {
                messages: thread.messages.map((message) =>
                  message.id === LATEST_ASSISTANT_ID
                    ? createAssistantMessage({
                        id: LATEST_ASSISTANT_ID,
                        text: markdown,
                        offsetSeconds: 200,
                      })
                    : message,
                ),
              })
            : thread,
        ),
      };
    }

    async function measureFluidColumn() {
      await waitForTimelineScrollToSettle();
      const paragraph = await waitForElement(
        () =>
          Array.from(document.querySelectorAll<HTMLElement>(".chat-markdown > p")).find((node) =>
            node.textContent?.includes("fluid column sentence 0"),
          ) ?? null,
        "The long assistant paragraph must render.",
      );
      const markdown = paragraph.closest<HTMLElement>(".chat-markdown")!;
      const codeBlock = Array.from(markdown.children).find(
        (child) => child !== paragraph && child.textContent?.includes("fluidColumnProbe"),
      ) as HTMLElement | undefined;
      expect(codeBlock, "The code block must be a direct markdown child.").toBeTruthy();
      const timelineRoot = paragraph.closest<HTMLElement>('[data-timeline-root="true"]')!;
      const gutters = timelineRoot.parentElement!;
      const guttersStyle = getComputedStyle(gutters);
      const available =
        gutters.clientWidth -
        Number.parseFloat(guttersStyle.paddingLeft) -
        Number.parseFloat(guttersStyle.paddingRight);
      const pane = timelineRoot.closest<HTMLElement>("[data-chat-pane]")!;
      return {
        paneWidth: pane.getBoundingClientRect().width,
        available,
        column: timelineRoot.getBoundingClientRect().width,
        paragraph: paragraph.getBoundingClientRect().width,
        code: codeBlock!.getBoundingClientRect().width,
        markdown: markdown.getBoundingClientRect().width,
      };
    }

    it("grows with the pane on wide windows while prose keeps a readable measure", async () => {
      const mounted = await mountChatView({
        viewport: { name: "ultrawide", width: 3_440, height: 1_200 },
        snapshot: createSnapshotWithWideAssistantReply(),
      });
      try {
        await vi.waitFor(
          async () => {
            const sizes = await measureFluidColumn();
            const expected = Math.min(
              sizes.available,
              Math.max(56 * 16, Math.min(sizes.paneWidth * 0.82, 100 * 16)),
            );
            expect(Math.abs(sizes.column - expected)).toBeLessThanOrEqual(1);
            expect(sizes.column).toBeGreaterThan(56 * 16);
            // 60 × the 14px chat font: the paragraph stops at the prose measure...
            expect(sizes.paragraph).toBeLessThanOrEqual(14 * 60 + 0.5);
            // ...while the code block keeps the full markdown width.
            expect(Math.abs(sizes.code - sizes.markdown)).toBeLessThanOrEqual(1);
            expect(sizes.code).toBeGreaterThan(sizes.paragraph + 100);
          },
          { timeout: 8_000, interval: 50 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps the comfortable column on laptop-width windows", async () => {
      const mounted = await mountChatView({
        viewport: { name: "laptop", width: 1_280, height: 900 },
        snapshot: createSnapshotWithWideAssistantReply(),
      });
      try {
        await vi.waitFor(
          async () => {
            const sizes = await measureFluidColumn();
            expect(sizes.column).toBeLessThanOrEqual(56 * 16 + 0.5);
            expect(sizes.paragraph).toBeLessThanOrEqual(14 * 60 + 0.5);
            expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1_280);
          },
          { timeout: 8_000, interval: 50 },
        );
        // Narrow gutters keep the tick rails and the status cards where they were.
        expect(document.querySelector('[data-testid="timeline-turn-outline"]')).toBeNull();
        expect(document.querySelector('[data-testid="chat-right-gutter"]')).toBeNull();
      } finally {
        await mounted.cleanup();
      }
    });

    it("uses wide gutters for the turn outline and the status column", async () => {
      persistAppSettings({ compactChatLayout: false });
      const mounted = await mountChatView({
        viewport: { name: "ultrawide", width: 3_440, height: 1_200 },
        snapshot: createSnapshotWithWideAssistantReply(),
      });
      try {
        await waitForTimelineScrollToSettle();
        const outline = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-testid="timeline-turn-outline"]'),
          "The turn outline must replace the left tick rail on a wide pane.",
        );
        expect(document.querySelector('[data-testid="timeline-assistant-rail"]')).toBeNull();
        // It lists the same prompts as the right rail, which steps aside too.
        expect(document.querySelector('[data-testid="timeline-turn-rail"]')).toBeNull();
        const rows = Array.from(outline.querySelectorAll<HTMLElement>("[data-turn-outline-row]"));
        expect(rows.length).toBe(22);

        // One Tab stop for the whole list; arrows and Home/End move within it.
        const tabStops = () =>
          Array.from(
            outline.querySelectorAll<HTMLElement>('[data-turn-outline-cell][tabindex="0"]'),
          );
        expect(tabStops()).toHaveLength(1);
        const pressKey = (key: string) =>
          document.activeElement?.dispatchEvent(
            new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
          );
        tabStops()[0]!.focus();
        pressKey("Home");
        expect(document.activeElement).toBe(rows[0]);
        pressKey("ArrowDown");
        expect(document.activeElement).toBe(rows[1]);
        pressKey("End");
        expect(document.activeElement).toBe(rows.at(-1));
        expect(tabStops()).toEqual([rows.at(-1)]);
        (document.activeElement as HTMLElement | null)?.blur();
        const outlineRight = outline.getBoundingClientRect().right;
        const columnLeft = document
          .querySelector<HTMLElement>('[data-timeline-root="true"]')!
          .getBoundingClientRect().left;
        expect(outlineRight).toBeLessThan(columnLeft);

        // The task list moves from the composer drawer to the right gutter.
        const gutter = await waitForElement(
          () => document.querySelector<HTMLElement>('[data-testid="chat-right-gutter"]'),
          "The status column must render in the right gutter.",
        );
        expect(gutter.querySelector('[data-testid="tasks-gutter-card"]')?.textContent).toContain(
          "Measure the gutters",
        );
        expect(document.querySelector("[data-composer-task-drawer]")).toBeNull();
        const columnRight = document
          .querySelector<HTMLElement>('[data-timeline-root="true"]')!
          .getBoundingClientRect().right;
        expect(gutter.getBoundingClientRect().left).toBeGreaterThan(columnRight);
        // The gutter card keeps the drawer's collapse control.
        const tasksToggle = gutter.querySelector<HTMLElement>(
          '[data-testid="tasks-gutter-card"] button[aria-expanded]',
        )!;
        const expanded = tasksToggle.getAttribute("aria-expanded");
        tasksToggle.click();
        await vi.waitFor(() =>
          expect(tasksToggle.getAttribute("aria-expanded")).not.toBe(expanded),
        );

        // Clicking an early turn navigates there and marks it current.
        const first = rows[0]!;
        expect(first.textContent).toContain("filler user message 0");
        await page.elementLocator(first).click();
        await vi.waitFor(() => expect(first.getAttribute("aria-current")).toBe("true"), {
          timeout: 8_000,
          interval: 50,
        });

        // Away from the end, Jump to latest sits at the bottom of the gutter,
        // above the composer, not over the transcript.
        const jump = await waitForElement(
          () =>
            document
              .querySelector<HTMLElement>('[data-slot="jump-to-latest-surface"]')
              ?.closest<HTMLElement>("[data-placement]") ?? null,
          "Jump to latest must show after jumping to an early turn.",
        );
        expect(jump.dataset.placement).toBe("gutter");
        expect(jump.getBoundingClientRect().left).toBeGreaterThan(columnRight);
        expect(jump.getBoundingClientRect().top).toBeGreaterThan(
          gutter.getBoundingClientRect().bottom,
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("docks Plan on wide windows until the user closes it", async () => {
      const panel = () =>
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID);
      const mounted = await mountChatView({
        viewport: { name: "ultrawide", width: 3_440, height: 1_200 },
        snapshot: createPlanFollowUpSnapshot(),
      });
      try {
        await vi.waitFor(
          () => {
            expect(panel().isOpen).toBe(true);
            expect(panel().activeSurfaceId).toBe("plan");
          },
          { timeout: 8_000, interval: 50 },
        );
        // Auto-docking is not a user choice...
        expect(useRightPanelStore.getState().userActionRevisionByThreadId[THREAD_ID] ?? 0).toBe(0);
        // ...but closing it with the tab's own control is, and the dock never
        // comes back for this thread.
        const closePlan = await waitForElement(
          () => document.querySelector<HTMLElement>('[aria-label="Close Plan"]'),
          "The docked Plan tab must have a close control.",
        );
        await page.elementLocator(closePlan).click();
        await vi.waitFor(() => expect(panel().isOpen).toBe(false));
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(panel().isOpen).toBe(false);
        expect(panel().surfaces.some((surface) => surface.id === "plan")).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    function createLatestTurnDiffSnapshot(): OrchestrationReadModel {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-auto-dock-diff" as MessageId,
        targetText: "auto dock diff",
      });
      const earlierTurnId = TurnId.makeUnsafe("turn-auto-dock-earlier");
      const latestTurnId = TurnId.makeUnsafe("turn-auto-dock-latest");
      const checkpoint = (turnId: TurnId, count: number, path: string) => ({
        turnId,
        checkpointTurnCount: count,
        checkpointRef:
          `checkpoint-auto-dock-${count}` as OrchestrationReadModel["threads"][number]["checkpoints"][number]["checkpointRef"],
        status: "ready" as const,
        files: [{ path, kind: "modified" as const, additions: 3, deletions: 1 }],
        assistantMessageId: null,
        completedAt: isoAt(900 + count),
      });
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? Object.assign({}, thread, {
                latestTurn: {
                  turnId: latestTurnId,
                  state: "completed" as const,
                  requestedAt: isoAt(1_000),
                  startedAt: isoAt(1_001),
                  completedAt: isoAt(1_002),
                  assistantMessageId: null,
                },
                session: thread.session
                  ? Object.assign({}, thread.session, {
                      status: "ready" as const,
                      activeTurnId: null,
                      updatedAt: isoAt(1_010),
                    })
                  : null,
                checkpoints: [
                  checkpoint(earlierTurnId, 1, "src/earlier.ts"),
                  checkpoint(latestTurnId, 2, "src/latest.ts"),
                ],
              })
            : thread,
        ),
      };
    }

    it("docks the latest turn's changes through the URL, so the route keeps them", async () => {
      persistAppSettings({ proactivePanelsEnabled: false });
      const panel = () =>
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID);
      const mounted = await mountChatView({
        viewport: { name: "ultrawide", width: 3_440, height: 1_200 },
        snapshot: createLatestTurnDiffSnapshot(),
      });
      try {
        await vi.waitFor(
          () => {
            expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "diff" });
            const search = mounted.router.state.location.search as Record<string, unknown>;
            expect(search.diff).toBe("1");
            // The latest turn's own changes, not the whole conversation's.
            expect(search.diffTurnId).toBe("turn-auto-dock-latest");
          },
          { timeout: 8_000, interval: 50 },
        );
        // Route reconciliation leaves it open, and nothing counts as the user's.
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "diff" });
        expect(useRightPanelStore.getState().userActionRevisionByThreadId[THREAD_ID] ?? 0).toBe(0);

        // Shrinking undocks it and drops the Diff from the URL.
        await mounted.setViewport({ name: "laptop", width: 2_000, height: 1_000 });
        await vi.waitFor(() => {
          expect(panel().isOpen).toBe(false);
          const search = mounted.router.state.location.search as Record<string, unknown>;
          expect(search.diff).toBeUndefined();
        });
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps an untouched dock through the hysteresis band and closes it below, or in the sheet", async () => {
      const panel = () =>
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID);
      const mounted = await mountChatView({
        viewport: { name: "ultrawide", width: 3_440, height: 1_200 },
        snapshot: createPlanFollowUpSnapshot(),
      });
      try {
        await vi.waitFor(() => expect(panel().activeSurfaceId).toBe("plan"), {
          timeout: 8_000,
          interval: 50,
        });
        await mounted.setViewport({ name: "band", width: 2_300, height: 1_200 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(panel().isOpen).toBe(true);
        // Straight into the sheet layout: closed, never shown as a modal.
        await mounted.setViewport({ name: "narrow", width: 1_100, height: 900 });
        await vi.waitFor(() => expect(panel().isOpen).toBe(false));
        expect(useRightPanelStore.getState().userActionRevisionByThreadId[THREAD_ID] ?? 0).toBe(0);
      } finally {
        await mounted.cleanup();
      }
    });

    it("leaves a dock the user has changed open when the window shrinks", async () => {
      const panel = () =>
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID);
      const mounted = await mountChatView({
        viewport: { name: "ultrawide", width: 3_440, height: 1_200 },
        snapshot: createPlanFollowUpSnapshot(),
      });
      try {
        await vi.waitFor(() => expect(panel().activeSurfaceId).toBe("plan"), {
          timeout: 8_000,
          interval: 50,
        });
        useRightPanelStore.getState().open(THREAD_ID, "files");
        await mounted.setViewport({ name: "laptop", width: 2_000, height: 1_000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "files" });
      } finally {
        await mounted.cleanup();
      }
    });

    it("does not add Plan beside a deep-linked panel, or with the setting off", async () => {
      const panel = () =>
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID);
      const deepLinked = await mountChatView({
        viewport: { name: "ultrawide", width: 3_440, height: 1_200 },
        snapshot: createPlanFollowUpSnapshot(),
        initialSearch: "?fileViewPath=README.md",
      });
      try {
        await vi.waitFor(() => expect(panel().activeSurfaceId).toMatch(/^file:/), {
          timeout: 8_000,
          interval: 50,
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(panel().surfaces.some((surface) => surface.id === "plan")).toBe(false);
      } finally {
        await deepLinked.cleanup();
      }

      useRightPanelStore.setState({
        byThreadId: {},
        userActionRevisionByThreadId: {},
        autoDockByThreadId: {},
      });
      persistAppSettings({ autoDockPanels: false });
      const off = await mountChatView({
        viewport: { name: "ultrawide", width: 3_440, height: 1_200 },
        snapshot: createPlanFollowUpSnapshot(),
      });
      try {
        await waitForTimelineScrollToSettle();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(panel().isOpen).toBe(false);
      } finally {
        await off.cleanup();
      }
    });

    it("does not dock a panel on windows narrower than 2400px", async () => {
      const mounted = await mountChatView({
        viewport: { name: "mbp", width: 1_728, height: 1_000 },
        snapshot: createPlanFollowUpSnapshot(),
      });
      try {
        await waitForTimelineScrollToSettle();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(
          selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID).isOpen,
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    describe("split thread view", () => {
      const OTHER_ID = ThreadId.makeUnsafe("thread-split-other");
      const OTHER_TITLE = "Other conversation";

      function createSplitSnapshot(): OrchestrationReadModel {
        const snapshot = createSnapshotForTargetUser({
          targetMessageId: MessageId.makeUnsafe("split-main-message"),
          targetText: "Main conversation",
        });
        const source = snapshot.threads[0]!;
        const other = {
          ...source,
          id: OTHER_ID,
          title: OTHER_TITLE,
          messages: [],
          activities: [],
          session: null,
          latestTurn: null,
        };
        return { ...snapshot, threads: [...snapshot.threads, other] };
      }

      const mainTranscript = () =>
        document.querySelector<HTMLElement>(
          `[data-chat-view-thread-id="${THREAD_ID}"] [data-composer-dock-host]`,
        );

      function dispatchDrag(
        type: "dragover" | "drop",
        target: HTMLElement,
        dataTransfer: DataTransfer,
        horizontalFraction: number,
      ): DragEvent {
        const rect = target.getBoundingClientRect();
        const event = new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          clientX: rect.left + rect.width * horizontalFraction,
          clientY: rect.top + rect.height / 3,
        });
        // Dispatch on a timeline descendant, as the pointer would be.
        const inner =
          target.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]') ?? target;
        inner.dispatchEvent(event);
        return event;
      }

      it("opens a thread beside at half the width and swaps when its tab is dragged back", async () => {
        const mounted = await mountChatView({
          viewport: { name: "desktop-wide", width: 1_920, height: 1_000 },
          snapshot: createSplitSnapshot(),
        });
        try {
          await waitForTimelineScrollToSettle();
          useRightPanelStore.getState().openThreadBeside(THREAD_ID, OTHER_ID, OTHER_TITLE);
          await waitForElement(
            () => document.querySelector<HTMLElement>(`[data-chat-view-thread-id="${OTHER_ID}"]`),
            "The other thread must render as an embedded conversation.",
          );
          await vi.waitFor(
            () => {
              const panel = document.querySelector<HTMLElement>('[data-right-panel-split="true"]');
              expect(panel, "The inline panel must be in split mode.").toBeTruthy();
              const inset = panel!.previousElementSibling as HTMLElement;
              const panelWidth = panel!.getBoundingClientRect().width;
              const insetWidth = inset.getBoundingClientRect().width;
              expect(Math.abs(panelWidth - insetWidth)).toBeLessThanOrEqual(2);
            },
            { timeout: 8_000, interval: 50 },
          );

          // The tab follows a rename of the thread it shows.
          useStore.setState((state) => ({
            threads: state.threads.map((thread) =>
              thread.id === OTHER_ID ? { ...thread, title: "Renamed conversation" } : thread,
            ),
          }));
          await vi.waitFor(() =>
            expect(
              document.querySelector('[aria-label="Close Renamed conversation"]'),
            ).toBeTruthy(),
          );

          // Drag the thread's tab back onto the main transcript: "Make main".
          const transfer = new DataTransfer();
          startPanelTabDrag(transfer, `thread:${OTHER_ID}`);
          const transcript = mainTranscript()!;
          // Near the panel (a tab reorder overshooting): offered, not droppable.
          expect(dispatchDrag("dragover", transcript, transfer, 0.8).defaultPrevented).toBe(false);
          const makeMain = await waitForElement(
            () =>
              document.querySelector<HTMLElement>('[data-testid="thread-split-drop-make-main"]'),
            "Dragging a thread tab over the main transcript must offer Make main.",
          );
          expect(makeMain.dataset.dropSide).toBe("right");
          const over = dispatchDrag("dragover", transcript, transfer, 0.2);
          expect(over.defaultPrevented).toBe(true);
          dispatchDrag("drop", transcript, transfer, 0.2);
          // The drop ends the drag session itself: the tab unmounts on the swap.
          expect(readActivePanelTabDrag()).toBeNull();
          await vi.waitFor(
            () => expect(mounted.router.state.location.pathname).toBe(`/${OTHER_ID}`),
            { timeout: 8_000, interval: 50 },
          );
          const swapped = selectThreadRightPanelState(
            useRightPanelStore.getState().byThreadId,
            OTHER_ID,
          );
          expect(swapped.activeSurfaceId).toBe(`thread:${THREAD_ID}`);
        } finally {
          endPanelTabDrag();
          useRightPanelStore.setState({
            byThreadId: {},
            userActionRevisionByThreadId: {},
            autoDockByThreadId: {},
          });
          await mounted.cleanup();
        }
      });

      it("opens a sidebar thread dragged onto the transcript's right half", async () => {
        const mounted = await mountChatView({
          viewport: { name: "desktop-wide", width: 1_920, height: 1_000 },
          snapshot: createSplitSnapshot(),
        });
        const panel = () =>
          selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_ID);
        try {
          await waitForTimelineScrollToSettle();
          const transcript = mainTranscript()!;
          const transfer = new DataTransfer();
          expect(
            writeThreadReferenceDrag(transfer, [{ threadId: OTHER_ID, title: OTHER_TITLE }]),
          ).toBe(true);

          // Left half: a hint, and the drop is not accepted.
          const left = dispatchDrag("dragover", transcript, transfer, 0.2);
          expect(left.defaultPrevented).toBe(false);
          const zone = await waitForElement(
            () => document.querySelector<HTMLElement>('[data-testid="thread-split-drop-zone"]'),
            "Dragging a thread over the transcript must show the split zone.",
          );
          expect(zone.dataset.dropSide).toBe("left");
          dispatchDrag("drop", transcript, transfer, 0.2);
          expect(panel().isOpen).toBe(false);

          // The composer keeps claiming the drag as a reference: no split there.
          const editor = document.querySelector<HTMLElement>(
            `[data-chat-view-thread-id="${THREAD_ID}"] [data-testid="composer-editor"]`,
          )!;
          const editorRect = editor.getBoundingClientRect();
          for (const type of ["dragover", "drop"] as const) {
            editor.dispatchEvent(
              new DragEvent(type, {
                bubbles: true,
                cancelable: true,
                dataTransfer: transfer,
                clientX: editorRect.right - 8,
                clientY: editorRect.top + editorRect.height / 2,
              }),
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
          expect(panel().isOpen).toBe(false);
          expect(document.querySelector('[data-testid="thread-split-drop-zone"]')).toBeNull();

          // Right half: the drop opens the thread beside.
          const right = dispatchDrag("dragover", transcript, transfer, 0.8);
          expect(right.defaultPrevented).toBe(true);
          await vi.waitFor(() =>
            expect(
              document.querySelector<HTMLElement>('[data-testid="thread-split-drop-zone"]')?.dataset
                .dropSide,
            ).toBe("right"),
          );
          dispatchDrag("drop", transcript, transfer, 0.8);
          await vi.waitFor(() => {
            expect(panel().isOpen).toBe(true);
            expect(panel().activeSurfaceId).toBe(`thread:${OTHER_ID}`);
          });
          expect(document.querySelector('[data-testid="thread-split-drop-zone"]')).toBeNull();

          // The main thread itself never splits.
          const self = new DataTransfer();
          writeThreadReferenceDrag(self, [{ threadId: THREAD_ID, title: "Main" }]);
          expect(dispatchDrag("dragover", transcript, self, 0.8).defaultPrevented).toBe(false);
        } finally {
          window.dispatchEvent(new DragEvent("dragend"));
          useRightPanelStore.setState({
            byThreadId: {},
            userActionRevisionByThreadId: {},
            autoDockByThreadId: {},
          });
          await mounted.cleanup();
        }
      });
    });

    it("keeps the status cards inline when the side space setting is off", async () => {
      persistAppSettings({ compactChatLayout: false, wideScreenGutters: false });
      const mounted = await mountChatView({
        viewport: { name: "ultrawide", width: 3_440, height: 1_200 },
        snapshot: createSnapshotWithWideAssistantReply(),
      });
      try {
        await waitForTimelineScrollToSettle();
        await waitForElement(
          () => document.querySelector<HTMLElement>("[data-composer-task-drawer]"),
          "The task drawer must stay attached to the composer.",
        );
        expect(document.querySelector('[data-testid="timeline-turn-outline"]')).toBeNull();
        expect(document.querySelector('[data-testid="chat-right-gutter"]')).toBeNull();
      } finally {
        await mounted.cleanup();
      }
    });
  });
});
