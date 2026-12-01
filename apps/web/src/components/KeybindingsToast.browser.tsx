import { resolveEmptyAppRpc } from "../test/emptyAppRpc";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { DEFAULT_SERVER_SETTINGS, type ProjectId as SettingsProjectId } from "@t3tools/contracts";
import { serverBootstrapFixture } from "../test/serverBootstrap";
import "../index.css";

import {
  AGENTS_WS_METHODS,
  ORCHESTRATION_WS_METHODS,
  PR_HUB_WS_METHODS,
  type MessageId,
  type OrchestrationReadModel,
  type ProjectId,
  type ServerConfig,
  type ThreadId,
  type WsWelcomePayload,
  WS_CHANNELS,
  WS_METHODS,
} from "@t3tools/contracts";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { ws, http, HttpResponse } from "msw";
import { noAuthStatusHandler } from "../test/browserAuth";
import { setupWorker } from "msw/browser";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import type { ReactNode } from "react";

import { useComposerDraftStore } from "../composerDraftStore";
import { getRouter } from "../router";
import { useStore } from "../store";
import { createTestServerProvider } from "../testServerProvider";
import { toastManager } from "./ui/toast";

vi.mock("./DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => children ?? null,
}));

const THREAD_ID = "thread-kb-toast-test" as ThreadId;
const PROJECT_ID = "project-1" as ProjectId;
const NOW_ISO = "2026-03-04T12:00:00.000Z";

interface TestFixture {
  snapshot: OrchestrationReadModel;
  serverConfig: ServerConfig;
  welcome: WsWelcomePayload;
}

let fixture: TestFixture;
let wsClient: { send: (data: string) => void } | null = null;
let pushSequence = 1;

const wsLink = ws.link(/ws(s)?:\/\/.*/);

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

function createMinimalSnapshot(): OrchestrationReadModel {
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
        title: "Test thread",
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
        messages: [
          {
            id: "msg-1" as MessageId,
            role: "user",
            text: "hello",
            turnId: null,
            streaming: false,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
        activities: [],
        proposedPlans: [],
        tasks: [],
        tasksTurnId: null,
        tasksUpdatedAt: null,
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
}

function buildFixture(): TestFixture {
  return {
    snapshot: createMinimalSnapshot(),
    serverConfig: createBaseServerConfig(),
    welcome: {
      cwd: "/repo/project",
      projectName: "Project",
      bootstrapProjectId: PROJECT_ID,
      bootstrapThreadId: THREAD_ID,
    },
  };
}

function resolveWsRpc(body: {
  _tag: string;
  threadId?: string;
  projectId?: string;
  value?: string | boolean;
  key?: string;
}): unknown {
  const emptyReply = resolveEmptyAppRpc(body);
  if (emptyReply !== undefined) return emptyReply;
  const tag = body._tag;
  if (tag === AGENTS_WS_METHODS.getSnapshot) {
    return { entries: [], generatedAt: NOW_ISO };
  }
  // After e513502 (lazy thread detail loading) the client first calls
  // `getStartupSnapshot` and then `getThreadTailDetails` per-thread instead of
  // the legacy `getSnapshot`. Respond to the new methods as well.
  if (tag === ORCHESTRATION_WS_METHODS.getSnapshot) {
    return fixture.snapshot;
  }
  if (tag === ORCHESTRATION_WS_METHODS.getStartupSnapshot) {
    const detailThreadId =
      typeof (body as { detailThreadId?: string }).detailThreadId === "string"
        ? ((body as { detailThreadId?: string }).detailThreadId as ThreadId)
        : null;
    const thread = detailThreadId
      ? fixture.snapshot.threads.find((entry) => entry.id === detailThreadId)
      : null;
    return {
      snapshot: fixture.snapshot,
      threadTailDetails: thread
        ? {
            threadId: detailThreadId,
            messages: thread.messages,
            checkpoints: thread.checkpoints,
            activities: thread.activities,
            commandExecutions: [],
            tasks: thread.tasks,
            tasksTurnId: thread.tasksTurnId,
            tasksUpdatedAt: thread.tasksUpdatedAt,
            sessionNotes: null,
            threadReferences: [],
            hasOlderMessages: false,
            hasOlderCheckpoints: false,
            hasOlderCommandExecutions: false,
            oldestLoadedMessageCursor:
              thread.messages[0] === undefined
                ? null
                : {
                    createdAt: thread.messages[0].createdAt,
                    messageId: thread.messages[0].id,
                  },
            oldestLoadedCheckpointTurnCount: thread.checkpoints[0]?.checkpointTurnCount ?? null,
            oldestLoadedCommandExecutionCursor: null,
            detailSequence: fixture.snapshot.snapshotSequence,
          }
        : null,
    };
  }
  if (tag === ORCHESTRATION_WS_METHODS.getThreadTailDetails) {
    const threadId = typeof body.threadId === "string" ? body.threadId : "";
    const thread = fixture.snapshot.threads.find((t) => t.id === threadId);
    return {
      threadId,
      messages: thread?.messages ?? [],
      checkpoints: thread?.checkpoints ?? [],
      activities: thread?.activities ?? [],
      commandExecutions: [],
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
      oldestLoadedCommandExecutionCursor: null,
      detailSequence: fixture.snapshot.snapshotSequence,
    };
  }
  if (tag === ORCHESTRATION_WS_METHODS.getThreadHistoryPage) {
    const threadId = typeof body.threadId === "string" ? body.threadId : "";
    return {
      threadId,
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
      projectId: body.projectId as SettingsProjectId,
      global: fixture.serverConfig.settings ?? DEFAULT_SERVER_SETTINGS,
      legacyEnvMode: project?.defaultEnvMode ?? null,
    });
  }
  if (tag === WS_METHODS.serverMigrateClientSetting) {
    fixture.serverConfig = {
      ...fixture.serverConfig,
      settings: {
        ...(fixture.serverConfig.settings ?? DEFAULT_SERVER_SETTINGS),
        [body.key as string]: body.value,
      },
    };
    return { applied: true, currentValue: body.value };
  }
  if (tag === WS_METHODS.serverGetConfig) {
    return fixture.serverConfig;
  }
  if (tag === WS_METHODS.gitListBranches) {
    return {
      isRepo: true,
      hasOriginRemote: true,
      branches: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
    };
  }
  if (tag === WS_METHODS.gitStatus) {
    return {
      branch: "main",
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    };
  }
  if (tag === WS_METHODS.projectsSearchEntries) {
    return { entries: [], truncated: false };
  }
  if (tag === WS_METHODS.worktreesGetTransition) return null;
  if (tag === WS_METHODS.worktreesList) return { projects: [] };
  return {};
}

const worker = setupWorker(
  noAuthStatusHandler,
  wsLink.addEventListener("connection", ({ client }) => {
    wsClient = client;
    pushSequence = 1;
    client.send(
      JSON.stringify({
        type: "push",
        sequence: pushSequence++,
        channel: WS_CHANNELS.serverWelcome,
        data: { ...fixture.welcome, bootstrap: serverBootstrapFixture },
      }),
    );
    client.addEventListener("message", (event) => {
      const rawData = event.data;
      if (typeof rawData !== "string") return;
      let request: { id: string; body: { _tag: string; [key: string]: unknown } };
      try {
        request = JSON.parse(rawData);
      } catch {
        return;
      }
      const method = request.body?._tag;
      if (typeof method !== "string") return;
      client.send(
        JSON.stringify({
          id: request.id,
          result: resolveWsRpc(request.body),
        }),
      );
    });
  }),
  http.get("*/attachments/:attachmentId", () => new HttpResponse(null, { status: 204 })),
  http.get("*/api/project-favicon", () => new HttpResponse(null, { status: 204 })),
);

function sendServerConfigUpdatedPush(
  issues: Array<{ kind: string; message: string }>,
  source: "keybindings" | "settings" | "providers" = "keybindings",
) {
  if (!wsClient) throw new Error("WebSocket client not connected");
  wsClient.send(
    JSON.stringify({
      type: "push",
      sequence: pushSequence++,
      channel: WS_CHANNELS.serverConfigUpdated,
      data: {
        source,
        issues,
        providers: fixture.serverConfig.providers,
      },
    }),
  );
}

function queryToastTitles(): string[] {
  return Array.from(document.querySelectorAll('[data-slot="toast-title"]')).map(
    (el) => el.textContent ?? "",
  );
}

async function waitForElement<T extends Element>(
  query: () => T | null,
  errorMessage: string,
): Promise<T> {
  let element: T | null = null;
  await vi.waitFor(
    () => {
      element = query();
      expect(element, errorMessage).toBeTruthy();
    },
    { timeout: 8_000, interval: 16 },
  );
  return element!;
}

async function waitForComposerEditor(): Promise<HTMLElement> {
  return waitForElement(
    () => document.querySelector<HTMLElement>('[data-testid="composer-editor"]'),
    "App should render composer editor",
  );
}

async function waitForToast(title: string, count = 1): Promise<void> {
  await vi.waitFor(
    () => {
      const matches = queryToastTitles().filter((t) => t === title);
      expect(matches.length, `Expected ${count} "${title}" toast(s)`).toBeGreaterThanOrEqual(count);
    },
    { timeout: 4_000, interval: 16 },
  );
}

async function waitForNoToast(title: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(queryToastTitles().filter((t) => t === title)).toHaveLength(0);
    },
    { timeout: 10_000, interval: 50 },
  );
}

async function mountApp(): Promise<{ cleanup: () => Promise<void> }> {
  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.inset = "0";
  host.style.width = "100vw";
  host.style.height = "100vh";
  host.style.display = "grid";
  host.style.overflow = "hidden";
  document.body.append(host);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/${THREAD_ID}`] }));

  // Load the lazy route before timing UI readiness; cold transforms can exceed that wait.
  await router.load();
  const screen = await render(<RouterProvider router={router} />, { container: host });
  await waitForComposerEditor();

  return {
    cleanup: async () => {
      await screen.unmount();
      host.remove();
    },
  };
}

describe("Keybindings update toast", () => {
  beforeAll(async () => {
    fixture = buildFixture();
    await worker.start({
      onUnhandledRequest: "bypass",
      quiet: true,
      serviceWorker: { url: "/mockServiceWorker.js" },
    });
  });

  afterAll(async () => {
    await worker.stop();
  });

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
    pushSequence = 1;
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
    useStore.setState({
      projects: [],
      threads: [],
      threadsHydrated: false,
    });
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("shows a toast for each consecutive keybinding update with no issues", async () => {
    const mounted = await mountApp();

    try {
      sendServerConfigUpdatedPush([]);
      await waitForToast("Keybindings updated", 1);

      // Each server push is a distinct file change; identical toasts collapse into one with a
      // count, so the second update shows as "×2" on the same toast.
      sendServerConfigUpdatedPush([]);
      await vi.waitFor(
        () => {
          expect(queryToastTitles().filter((t) => t === "Keybindings updated")).toHaveLength(1);
          expect(document.querySelector('[data-slot="toast-count"]')?.textContent).toBe("×2");
        },
        { timeout: 4_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not show a keybindings toast for provider-only config updates", async () => {
    const mounted = await mountApp();

    try {
      sendServerConfigUpdatedPush([], "providers");
      await waitForNoToast("Keybindings updated");
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows a warning toast when keybinding config has issues", async () => {
    const mounted = await mountApp();

    try {
      sendServerConfigUpdatedPush([
        { kind: "keybindings.malformed-config", message: "Expected JSON array" },
      ]);
      await waitForToast("Invalid keybindings configuration");
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not show a toast from the replayed cached value on subscribe", async () => {
    const mounted = await mountApp();

    try {
      sendServerConfigUpdatedPush([]);
      await waitForToast("Keybindings updated");
      // This tests replay suppression, not auto-dismiss timers (which pause on
      // blur/hover). Dismiss the live toast before checking the fresh mount.
      toastManager.close();
      await waitForNoToast("Keybindings updated");

      // Remount the app — onServerConfigUpdated replays the cached value
      // synchronously on subscribe. This should NOT produce a toast.
      await mounted.cleanup();
      const remounted = await mountApp();

      // Give it a moment to process the replayed value
      await new Promise((resolve) => setTimeout(resolve, 500));

      const titles = queryToastTitles();
      expect(
        titles.filter((t) => t === "Keybindings updated").length,
        "Replayed cached value should not produce a toast",
      ).toBe(0);

      await remounted.cleanup();
    } catch (error) {
      await mounted.cleanup().catch(() => {});
      throw error;
    }
  });
});
