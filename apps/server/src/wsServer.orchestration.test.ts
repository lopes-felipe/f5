import { stableShortHash } from "@t3tools/shared/branchNaming";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AGENT_BRIDGE_WS_METHODS,
  NATIVE_OPERATION_WS_METHODS,
  BOOTSTRAP_THREAD_NOT_CREATED_ERROR_CODE,
  defaultInstanceIdForDriver,
  ORCHESTRATION_WS_CHANNELS,
  ORCHESTRATION_WS_METHODS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  ProviderInstanceId,
  WS_METHODS,
  type OrchestrationReadModel,
  type ProviderRuntimeEvent,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { Effect, Layer, PubSub, Stream } from "effect";
import { ORCHESTRATION_STARTUP_SNAPSHOT_PATH } from "@t3tools/shared/backendPaths";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { acquireInstanceLock } from "./profiles/InstanceLock.ts";
import { repositoryLockPath } from "./project/Layers/WorktreeLifecycleCoordinator.ts";
import WebSocket from "ws";
import { AGENT_BRIDGE_LISTENER_AVAILABLE } from "./agentBridge/AgentBridgeService.ts";
import { runAgentBridgeStdio } from "./agentBridge/stdioShim.ts";
import { makeSqlitePersistenceLive } from "./persistence/Layers/Sqlite";
import {
  SETUP_SCRIPT_INTERRUPTED,
  SUBMODULES_INITIALIZING,
} from "./persistence/Services/WorktreePreparations.ts";
import type { ProviderInstance } from "./provider/ProviderDriver.ts";
import { ProviderInstanceRegistry } from "./provider/Services/ProviderInstanceRegistry.ts";
import { ProviderService, type ProviderServiceShape } from "./provider/Services/ProviderService";
import { type TerminalManagerShape } from "./terminal/Services/Manager";
import {
  emptyAccountSection,
  makeAccountUsageCapability,
} from "./usage/Layers/AccountUsageService.ts";
import {
  asEventId,
  asProviderItemId,
  asThreadId,
  asTurnId,
  connectAndAwaitWelcome,
  createWsServerTestHarness,
  defaultProviderSnapshots,
  defaultProviderService,
  unsupportedProviderCall,
  MockTerminalManager,
  sendRequest,
  waitForPush,
} from "./wsServer.testHarness.ts";

describe("WebSocket Server", () => {
  const h = createWsServerTestHarness();
  const {
    connections,
    makeTempDir,
    makeTurnCapturingProviderService,
    createTestServer,
    closeTestServer,
  } = h;

  it("replays a short orchestration gap only for the current backend", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const [ws, welcome] = await connectAndAwaitWelcome(
      typeof addr === "object" && addr !== null ? addr.port : 0,
    );
    connections.push(ws);
    const backendIncarnation = welcome.data.backendIncarnation;
    const initial = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getLatestSequence, {});
    const afterSequence = (initial.result as { latestSequence: number }).latestSequence;
    const created = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-ws-replay-project-create",
      projectId: "replay-project",
      title: "Replay project",
      workspaceRoot: makeTempDir("t3code-ws-replay-project-"),
      defaultModel: "gpt-5-codex",
      createdAt: new Date().toISOString(),
    });
    expect(created.error).toBeUndefined();

    const replay = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getLatestSequence, {
      resume: { afterSequence, backendIncarnation },
    });
    expect(replay.result).toMatchObject({
      backendIncarnation,
      latestSequence: afterSequence + 1,
      events: [{ sequence: afterSequence + 1, type: "project.created" }],
    });
    const current = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getLatestSequence, {
      resume: { afterSequence: afterSequence + 1, backendIncarnation },
    });
    expect(current.result).toEqual({
      backendIncarnation,
      latestSequence: afterSequence + 1,
      events: [],
    });
    const stale = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getLatestSequence, {
      resume: { afterSequence, backendIncarnation: "previous-backend" },
    });
    expect(stale.result).toEqual({ backendIncarnation, latestSequence: afterSequence + 1 });
  });

  it("rejects client commands that claim a PR the thread opened", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const [ws] = await connectAndAwaitWelcome(
      typeof addr === "object" && addr !== null ? addr.port : 0,
    );
    connections.push(ws);
    for (const commandId of ["pr-created:forged", "provider:evt-1:thread-pr-link"]) {
      const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
        type: "thread.meta.update",
        commandId,
        threadId: "thread-1",
        pullRequest: {
          provider: "github",
          host: "github.com",
          repository: "o/r",
          number: 7,
          url: "https://github.com/o/r/pull/7",
          title: "Forged",
        },
      });
      expect(response.error?.message).toContain("reserved");
    }
  });

  it("offers gzip startup snapshots when the replay window cannot satisfy a cursor", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws, welcome] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    const incarnation = welcome.data.backendIncarnation!;
    const replay = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getLatestSequence, {
      resume: { afterSequence: Number.MAX_SAFE_INTEGER, backendIncarnation: incarnation },
    });
    expect(replay.result).toMatchObject({
      backendIncarnation: incarnation,
      snapshotRequired: true,
    });
    const url = new URL(ORCHESTRATION_STARTUP_SNAPSHOT_PATH, "http://127.0.0.1:" + port);
    url.searchParams.set("incarnation", incarnation);
    const createdAt = new Date().toISOString();
    const project = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-gzip-project",
      projectId: "gzip-project",
      title: "Gzip project",
      workspaceRoot: makeTempDir("f5-ws-gzip-project-"),
      defaultModel: "gpt-5-codex",
      createdAt,
    });
    expect(project.error).toBeUndefined();
    const thread = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.create",
      commandId: "cmd-gzip-thread",
      threadId: "gzip-thread",
      projectId: "gzip-project",
      title: "Gzip thread",
      model: "gpt-5-codex",
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt,
    });
    expect(thread.error).toBeUndefined();
    url.searchParams.set("detailThreadId", "gzip-thread");
    const response = await fetch(url, { headers: { "Accept-Encoding": "gzip" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const startup = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getStartupSnapshot, {
      detailThreadId: "gzip-thread",
    });
    expect(startup.result).toMatchObject({ threadTailDetails: { threadId: "gzip-thread" } });
    expect(await response.json()).toEqual(startup.result);
    url.searchParams.set("incarnation", "previous-backend");
    expect((await fetch(url)).status).toBe(409);
  });

  it("returns error when requesting turn diff for unknown thread", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getTurnDiff, {
      threadId: "thread-missing",
      fromTurnCount: 1,
      toTurnCount: 2,
    });
    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain("Thread 'thread-missing' not found.");
  });

  it("returns error when requesting turn diff with an inverted range", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getTurnDiff, {
      threadId: "thread-any",
      fromTurnCount: 2,
      toTurnCount: 1,
    });
    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain(
      "fromTurnCount must be less than or equal to toTurnCount",
    );
  });

  it("returns error when requesting full thread diff for unknown thread", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getFullThreadDiff, {
      threadId: "thread-missing",
      toTurnCount: 2,
    });
    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain("Thread 'thread-missing' not found.");
  });

  it("returns retryable error when requested turn exceeds current checkpoint turn count", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const workspaceRoot = makeTempDir("t3code-ws-diff-project-");
    const createdAt = new Date().toISOString();
    const createProjectResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-diff-project-create",
      projectId: "project-diff",
      title: "Diff Project",
      workspaceRoot,
      defaultModel: "gpt-5-codex",
      createdAt,
    });
    expect(createProjectResponse.error).toBeUndefined();
    const createThreadResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.create",
      commandId: "cmd-diff-thread-create",
      threadId: "thread-diff",
      projectId: "project-diff",
      title: "Diff Thread",
      model: "gpt-5-codex",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt,
    });
    expect(createThreadResponse.error).toBeUndefined();

    const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getTurnDiff, {
      threadId: "thread-diff",
      fromTurnCount: 0,
      toTurnCount: 1,
    });
    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain("exceeds current turn count");
  });

  it("rejects oversized turn-start messages before dispatching orchestration events", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const workspaceRoot = makeTempDir("t3code-ws-oversized-project-");
    const createdAt = new Date().toISOString();
    const createProjectResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-oversized-project-create",
      projectId: "project-oversized",
      title: "Oversized Project",
      workspaceRoot,
      defaultModel: "gpt-5-codex",
      createdAt,
    });
    expect(createProjectResponse.error).toBeUndefined();
    const createThreadResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.create",
      commandId: "cmd-oversized-thread-create",
      threadId: "thread-oversized",
      projectId: "project-oversized",
      title: "Oversized Thread",
      model: "gpt-5-codex",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt,
    });
    expect(createThreadResponse.error).toBeUndefined();

    const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.turn.start",
      commandId: "cmd-oversized-turn-start",
      threadId: "thread-oversized",
      message: {
        messageId: "msg-oversized",
        role: "user",
        text: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1),
        attachments: [],
      },
      assistantDeliveryMode: "streaming",
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt,
    });

    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain("120,000 character provider input limit");
    expect(response.error?.message.length).toBeLessThan(240);

    const snapshotResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
    const snapshot = snapshotResponse.result as OrchestrationReadModel;
    const thread = snapshot.threads.find((entry) => entry.id === "thread-oversized");
    expect(thread?.messages).toEqual([]);
  });

  it("rejects established-thread turn starts that bypass queue admission", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const createdAt = new Date().toISOString();
    const workspaceRoot = makeTempDir("t3code-ws-queue-admission-");
    const projectResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-queue-admission-project",
      projectId: "project-queue-admission",
      title: "Queue Admission",
      workspaceRoot,
      defaultModel: "gpt-5-codex",
      createdAt,
    });
    expect(projectResponse.error).toBeUndefined();
    const threadResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.create",
      commandId: "cmd-queue-admission-thread",
      threadId: "thread-queue-admission",
      projectId: "project-queue-admission",
      title: "Queue Admission",
      model: "gpt-5-codex",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt,
    });
    expect(threadResponse.error).toBeUndefined();

    const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.turn.start",
      commandId: "cmd-queue-admission-turn",
      dispatchSource: "next-turn-queue",
      threadId: "thread-queue-admission",
      message: {
        messageId: "message-queue-admission-turn",
        role: "user",
        text: "must go through the queue",
        attachments: [],
      },
      assistantDeliveryMode: "streaming",
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt,
    });

    expect(response.result).toBeUndefined();
    expect(response.error).toEqual(
      expect.objectContaining({
        code: "NextTurnQueueAdmissionRequired",
        message: expect.stringContaining("nextTurnQueue.submit"),
      }),
    );
  });

  it.each([
    ["text plus image", "Describe this image.", "text-image"],
    [
      "image-only fallback",
      "[User attached one or more images without additional text. Respond using the conversation context and the attached image(s).]",
      "image-only",
    ],
  ])("accepts a bootstrap first turn with %s", async (_caseName, messageText, suffix) => {
    const stateDir = makeTempDir(`t3code-ws-bootstrap-attachment-${suffix}-`);
    const workspaceRoot = makeTempDir(`t3code-ws-bootstrap-attachment-workspace-${suffix}-`);
    const dbPath = path.join(stateDir, "state.sqlite");
    const persistenceLayer = makeSqlitePersistenceLive(dbPath).pipe(
      Layer.provide(NodeServices.layer),
    );
    const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
    h.server = await createTestServer({
      cwd: workspaceRoot,
      persistenceLayer,
      providerLayer: Layer.succeed(ProviderService, makeTurnCapturingProviderService(sentTurns)),
      stateDir,
    });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    const createdAt = new Date().toISOString();
    const projectId = `project-bootstrap-attachment-${suffix}`;
    const threadId = `thread-bootstrap-attachment-${suffix}`;
    const messageId = `message-bootstrap-attachment-${suffix}`;

    const projectResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: `command-bootstrap-attachment-project-${suffix}`,
      projectId,
      title: "Bootstrap Attachment",
      workspaceRoot,
      defaultModel: "gpt-5-codex",
      createdAt,
    });
    expect(projectResponse.error).toBeUndefined();

    const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.turn.start",
      commandId: `command-bootstrap-attachment-turn-${suffix}`,
      threadId,
      message: {
        messageId,
        role: "user",
        text: messageText,
        attachments: [
          {
            type: "image",
            name: "first-image.png",
            mimeType: "image/png",
            sizeBytes: 5,
            dataUrl: "data:image/png;base64,aGVsbG8=",
          },
        ],
      },
      provider: "codex",
      assistantDeliveryMode: "streaming",
      runtimeMode: "full-access",
      interactionMode: "default",
      bootstrap: {
        createThread: {
          projectId,
          title: "New thread",
          model: "gpt-5-codex",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
        },
      },
      createdAt,
    });
    expect(response.error).toBeUndefined();

    const snapshotResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
    const snapshot = snapshotResponse.result as OrchestrationReadModel;
    const thread = snapshot.threads.find((entry) => entry.id === threadId);
    const message = thread?.messages.find((entry) => entry.id === messageId);
    expect(message).toEqual(
      expect.objectContaining({
        text: messageText,
        attachments: [
          expect.objectContaining({
            type: "image",
            name: "first-image.png",
            mimeType: "image/png",
            sizeBytes: 5,
          }),
        ],
      }),
    );
    const attachmentId = message?.attachments?.[0]?.id;
    expect(attachmentId).toBeTruthy();
    if (!attachmentId) {
      throw new Error("Expected the bootstrap message attachment to have an id.");
    }
    expect(fs.existsSync(path.join(stateDir, "attachments", `${attachmentId}.png`))).toBe(true);

    const database = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(
        database
          .prepare("SELECT lifecycle FROM attachments WHERE attachment_id = ?")
          .get(attachmentId),
      ).toEqual({ lifecycle: "ready" });
      expect(
        database
          .prepare(
            "SELECT owner_kind AS ownerKind, owner_id AS ownerId FROM attachment_owners WHERE attachment_id = ?",
          )
          .get(attachmentId),
      ).toEqual({ ownerKind: "message", ownerId: messageId });
    } finally {
      database.close();
    }

    await vi.waitFor(() => expect(sentTurns).toHaveLength(1));
    expect(sentTurns[0]).toEqual(
      expect.objectContaining({
        threadId,
        attachments: [expect.objectContaining({ id: attachmentId, name: "first-image.png" })],
      }),
    );
  });

  // Each case starts one or two real servers and real Git worktrees, which can
  // exceed the 15 s default on loaded CI runners.
  describe("Agent Bridge", { timeout: 90_000 }, () => {
    const SLOW_WAIT = { timeout: 30_000 } as const;

    function makeBridgeRepo(): string {
      const repo = makeTempDir("f5-agent-bridge-repo-");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
      git("init", "--initial-branch=main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
      git("add", ".");
      git("commit", "-m", "init");
      return repo;
    }

    async function bridgeRequest(stateDir: string, method: string, params?: unknown) {
      const credentials = JSON.parse(
        fs.readFileSync(path.join(stateDir, "agent-bridge", "local.json"), "utf8"),
      ) as { port: number; token: string };
      const response = await fetch(`http://127.0.0.1:${credentials.port}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credentials.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return (await response.json()) as { result?: any; error?: { message: string } };
    }

    const callTool = async (stateDir: string, name: string, args: Record<string, unknown>) =>
      (await bridgeRequest(stateDir, "tools/call", { name, arguments: args })).result as {
        structuredContent: any;
        isError?: boolean;
      };

    const readProvenance = (dbPath: string) => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return db
          .prepare("SELECT command_id, source FROM provider_submission_provenance")
          .all() as Array<{ command_id: string; source: string }>;
      } finally {
        db.close();
      }
    };

    // #148 shelved the listener; this test re-enables itself when the flag flips.
    it.skipIf(!AGENT_BRIDGE_LISTENER_AVAILABLE)(
      "admits supervised automation turns idempotently and keeps the WS route human",
      async () => {
        const repo = makeBridgeRepo();
        const stateDir = makeTempDir("f5-agent-bridge-state-");
        const dbPath = path.join(stateDir, "state.sqlite");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        h.server = await createTestServer({
          cwd: repo,
          stateDir,
          persistenceLayer: makeSqlitePersistenceLive(dbPath).pipe(
            Layer.provide(NodeServices.layer),
          ),
          providerLayer: Layer.succeed(
            ProviderService,
            makeTurnCapturingProviderService(sentTurns),
          ),
        });
        const addr = h.server.address();
        const [ws] = await connectAndAwaitWelcome(
          typeof addr === "object" && addr !== null ? addr.port : 0,
        );
        connections.push(ws);
        const createdAt = new Date().toISOString();
        await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
          type: "project.create",
          commandId: "command-bridge-project",
          projectId: "project-bridge",
          title: "Bridge",
          workspaceRoot: repo,
          defaultModel: "gpt-5-codex",
          createdAt,
        });
        await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
          type: "project.create",
          commandId: "command-hidden-project",
          projectId: "project-hidden",
          title: "Hidden",
          workspaceRoot: makeTempDir("f5-agent-bridge-hidden-"),
          defaultModel: "gpt-5-codex",
          createdAt,
        });
        const credentialsPath = path.join(stateDir, "agent-bridge", "local.json");
        expect(fs.existsSync(credentialsPath)).toBe(false);
        await sendRequest(ws, WS_METHODS.serverUpdateSettings, {
          agentBridge: { enabled: true, exposedProjectIds: ["project-bridge"] },
        });
        await vi.waitFor(() => expect(fs.existsSync(credentialsPath)).toBe(true), SLOW_WAIT);
        if (process.platform !== "win32")
          expect(fs.statSync(credentialsPath).mode & 0o777).toBe(0o600);

        const projects = await callTool(stateDir, "list_projects", {});
        expect(
          projects.structuredContent.projects.map((project: { id: string }) => project.id),
        ).toEqual(["project-bridge"]);
        const hidden = await callTool(stateDir, "create_thread", {
          projectId: "project-hidden",
          prompt: "No.",
        });
        expect(hidden.isError).toBe(true);
        expect(hidden.structuredContent.error).toBe("Project not found.");

        // Checkout bootstrap.
        const args = {
          projectId: "project-bridge",
          prompt: "Fix the README.",
          useWorktree: false,
          clientRequestId: "checkout-1",
        };
        const [first, concurrent] = await Promise.all([
          callTool(stateDir, "create_thread", args),
          callTool(stateDir, "create_thread", args),
        ]);
        expect(first.isError).toBeUndefined();
        expect(concurrent.structuredContent).toEqual(first.structuredContent);
        const { threadId, submissionId } = first.structuredContent;
        await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
        expect(sentTurns[0]?.submissionSource).toBe("automation");
        const retry = await callTool(stateDir, "create_thread", args);
        expect(retry.structuredContent).toEqual(first.structuredContent);
        const conflict = await callTool(stateDir, "create_thread", { ...args, prompt: "Other." });
        expect(conflict.isError).toBe(true);

        let snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
          .result as OrchestrationReadModel;
        const created = snapshot.threads.find((thread) => thread.id === threadId);
        expect(created?.runtimeMode).toBe("approval-required");
        await vi.waitFor(async () => {
          snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
            .result as OrchestrationReadModel;
          expect(
            snapshot.threads
              .find((thread) => thread.id === threadId)
              ?.activities.filter((activity) => activity.kind === "agent-bridge.turn-submitted"),
          ).toHaveLength(1);
        }, SLOW_WAIT);

        // Worktree bootstrap.
        const worktree = await callTool(stateDir, "create_thread", {
          projectId: "project-bridge",
          prompt: "Work in a worktree.",
        });
        expect(worktree.structuredContent.disposition).toBe("queued");
        await vi.waitFor(() => expect(sentTurns).toHaveLength(2), SLOW_WAIT);
        expect(sentTurns[1]?.submissionSource).toBe("automation");

        // Existing-thread queueing; the first turn never settles, so it waits.
        const queued = await callTool(stateDir, "send_message", {
          threadId,
          prompt: "Also update the docs.",
        });
        expect(queued.structuredContent.disposition).toBe("queued");
        const waited = await callTool(stateDir, "wait_for_submission", {
          submissionId: queued.structuredContent.submissionId,
          timeoutSeconds: 0,
        });
        expect(waited.structuredContent).toMatchObject({ status: "queued", timedOut: true });

        // A human send on the WS route.
        await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
          submissionId: "human-submission",
          intent: "queue-tail",
          command: {
            type: "thread.turn.start",
            commandId: "human-submission",
            threadId,
            message: { messageId: "human-message", role: "user", text: "Me.", attachments: [] },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: new Date().toISOString(),
          },
        });

        const provenance = new Map(
          readProvenance(dbPath).map((row) => [row.command_id, row.source] as const),
        );
        expect(provenance.get(submissionId)).toBe("automation");
        expect(provenance.get(worktree.structuredContent.submissionId)).toBe("automation");
        expect(provenance.get(queued.structuredContent.submissionId)).toBe("automation");
        expect(provenance.get("human-submission")).toBe("human");

        // Supervision: a full-access thread refuses bridge messages.
        await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
          type: "thread.runtime-mode.set",
          commandId: "command-bridge-full-access",
          threadId,
          runtimeMode: "full-access",
          createdAt: new Date().toISOString(),
        });
        await vi.waitFor(async () => {
          const refused = await callTool(stateDir, "send_message", { threadId, prompt: "Again." });
          expect(refused.structuredContent.error).toContain("not supervised");
        }, SLOW_WAIT);

        await sendRequest(ws, WS_METHODS.serverUpdateSettings, {
          agentBridge: { enabled: false },
        });
        await vi.waitFor(() => expect(fs.existsSync(credentialsPath)).toBe(false), SLOW_WAIT);
      },
    );

    /** One tools/call through the STDIO shim, as a generic MCP client would. */
    async function shimCall(stateDir: string, name: string, args: Record<string, unknown>) {
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
      const done = runAgentBridgeStdio({
        credentialsPath: path.join(stateDir, "agent-bridge", "local.json"),
        input,
        output,
        env: {},
      });
      const messages = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
      ];
      for (const message of messages) input.write(`${JSON.stringify(message)}\n`);
      input.end();
      await done;
      const replies = chunks
        .join("")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { id?: number; result?: any });
      return replies.find((reply) => reply.id === 2)?.result as {
        structuredContent: any;
        isError?: boolean;
      };
    }

    // #148 shelved the listener; this test re-enables itself when the flag flips.
    it.skipIf(!AGENT_BRIDGE_LISTENER_AVAILABLE)(
      "runs a task lifecycle through the STDIO shim across a restart",
      async () => {
        const repo = makeBridgeRepo();
        const stateDir = makeTempDir("f5-agent-bridge-tasks-");
        const dbPath = path.join(stateDir, "state.sqlite");
        const start = async () => {
          h.server = await createTestServer({
            cwd: repo,
            stateDir,
            persistenceLayer: makeSqlitePersistenceLive(dbPath).pipe(
              Layer.provide(NodeServices.layer),
            ),
          });
          const addr = h.server.address();
          const [ws] = await connectAndAwaitWelcome(
            typeof addr === "object" && addr !== null ? addr.port : 0,
          );
          connections.push(ws);
          return ws;
        };
        let ws = await start();
        await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
          type: "project.create",
          commandId: "command-task-project",
          projectId: "project-tasks",
          title: "Tasks",
          workspaceRoot: repo,
          defaultModel: "gpt-5-codex",
          createdAt: new Date().toISOString(),
        });
        await sendRequest(ws, WS_METHODS.serverUpdateSettings, {
          agentBridge: { enabled: true, exposedProjectIds: ["project-tasks"] },
        });
        const credentialsPath = path.join(stateDir, "agent-bridge", "local.json");
        await vi.waitFor(() => expect(fs.existsSync(credentialsPath)).toBe(true), SLOW_WAIT);

        const created = await sendRequest(ws, AGENT_BRIDGE_WS_METHODS.createTask, {
          operationId: "create-1",
          clientId: "local",
          projectId: "project-tasks",
          title: "Summarize",
          instructions: "Summarize the README.",
        });
        const taskId = (created.result as { id: string }).id;
        const listed = await shimCall(stateDir, "list_tasks", {});
        expect(
          listed.structuredContent.tasks.map((task: { taskId: string }) => task.taskId),
        ).toEqual([taskId]);
        const claimed = await shimCall(stateDir, "claim_task", { taskId, operationId: "claim-1" });
        const epoch = claimed.structuredContent.executionEpoch as number;
        expect(
          (
            await shimCall(stateDir, "report_task_progress", {
              taskId,
              executionEpoch: epoch,
              operationId: "progress-1",
              summary: "Reading",
            })
          ).isError,
        ).toBeUndefined();
        const asked = await shimCall(stateDir, "request_task_input", {
          taskId,
          executionEpoch: epoch,
          operationId: "question-1",
          question: "Short or long?",
        });
        const questionId = asked.structuredContent.questionId as string;

        // Restart: the task board and the revision survive.
        const revisionBefore = (
          (await sendRequest(ws, AGENT_BRIDGE_WS_METHODS.getTasks, {})).result as {
            revision: number;
          }
        ).revision;
        for (const socket of connections.splice(0)) socket.close();
        await closeTestServer();
        ws = await start();
        await vi.waitFor(() => expect(fs.existsSync(credentialsPath)).toBe(true), SLOW_WAIT);
        const afterRestart = (await sendRequest(ws, AGENT_BRIDGE_WS_METHODS.getTasks, {}))
          .result as {
          revision: number;
          tasks: Array<{ id: string; status: string; version: number }>;
        };
        expect(afterRestart.revision).toBe(revisionBefore);
        const waiting = afterRestart.tasks.find((task) => task.id === taskId);
        expect(waiting?.status).toBe("waiting-for-user");

        await sendRequest(ws, AGENT_BRIDGE_WS_METHODS.replyToTask, {
          operationId: "reply-1",
          taskId,
          questionId,
          expectedVersion: waiting?.version,
          text: "Short.",
        });
        const read = await shimCall(stateDir, "get_task", { taskId });
        expect(read.structuredContent.status).toBe("running");
        expect(
          read.structuredContent.history.find((entry: { type: string }) => entry.type === "reply")
            ?.content,
        ).toBe("Short.");
        const completed = await shimCall(stateDir, "complete_task", {
          taskId,
          executionEpoch: epoch,
          operationId: "complete-1",
          result: "It says hello.",
        });
        expect(completed.isError).toBeUndefined();
        const final = (await sendRequest(ws, AGENT_BRIDGE_WS_METHODS.getTask, { taskId }))
          .result as {
          status: string;
          result: string;
        };
        expect(final).toMatchObject({ status: "completed", result: "It says hello." });
        const activities = (
          (await sendRequest(ws, AGENT_BRIDGE_WS_METHODS.getTaskActivities, { taskId })).result as {
            activities: Array<{ type: string }>;
          }
        ).activities.map((activity) => activity.type);
        expect(activities).toEqual([
          "completed",
          "reply",
          "question",
          "progress",
          "claimed",
          "created",
        ]);
      },
    );
  });

  describe("first sends through nextTurnQueue.submit", { timeout: 90_000 }, () => {
    /** How long to wait for background setup or a turn on a slow runner. */
    const SLOW_WAIT = { timeout: 30_000 } as const;
    function nodeSetupCommand(script: string): string {
      return `"${process.execPath}" -e "${script}"`;
    }

    function makeGitRepo(prefix: string): string {
      const repo = makeTempDir(prefix);
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repo, stdio: "pipe" }).toString().trim();
      git("init", "--initial-branch=main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
      git("add", ".");
      git("commit", "-m", "init");
      return repo;
    }

    class RecordingTerminalManager extends MockTerminalManager {
      readonly opened: Array<{ terminalId: string; cwd: string }> = [];
      constructor() {
        super();
        const baseOpen = this.open;
        (this as { open: TerminalManagerShape["open"] }).open = (input) => {
          this.opened.push({ terminalId: input.terminalId ?? "default", cwd: input.cwd });
          return baseOpen(input);
        };
      }
    }

    type Variant = {
      readonly name: string;
      readonly worktree: boolean;
      readonly setupScript: boolean;
    };
    const variants: ReadonlyArray<Variant> = [
      { name: "create-thread only", worktree: false, setupScript: false },
      {
        name: "create-thread with a setup script but no worktree",
        worktree: false,
        setupScript: true,
      },
      { name: "create-thread and prepare-worktree", worktree: true, setupScript: false },
      {
        name: "create-thread, prepare-worktree and run-setup-script",
        worktree: true,
        setupScript: true,
      },
    ];

    async function readSetup(ws: WebSocket, threadId: string) {
      return (
        (await sendRequest(ws, WS_METHODS.worktreeSetupSubscribe, { threadId })).result as {
          snapshot: WorktreeSetupSnapshot | null;
        }
      ).snapshot;
    }

    async function sendSetupAction(ws: WebSocket, method: string, input: { threadId: string }) {
      const snapshot = await readSetup(ws, input.threadId);
      return sendRequest(ws, method, {
        ...input,
        expectedOperationId: snapshot?.operationId ?? "missing",
      });
    }

    async function waitForSetup(
      ws: WebSocket,
      threadId: string,
      predicate: (snapshot: WorktreeSetupSnapshot | null) => boolean,
      timeoutMs = SLOW_WAIT.timeout,
    ): Promise<WorktreeSetupSnapshot | null> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const snapshot = await readSetup(ws, threadId);
        if (predicate(snapshot)) return snapshot;
        if (Date.now() > deadline) {
          throw new Error(`Worktree setup did not settle: ${JSON.stringify(snapshot)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    async function runFirstSend(route: "dispatch" | "submit", variant: Variant) {
      const stateDir = makeTempDir(`t3code-ws-first-send-${route}-`);
      const repo = makeGitRepo(`t3code-ws-first-send-repo-${route}-`);
      const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
      const terminalManager = new RecordingTerminalManager();
      h.server = await createTestServer({
        cwd: repo,
        stateDir,
        providerLayer: Layer.succeed(ProviderService, makeTurnCapturingProviderService(sentTurns)),
        terminalManager,
      });
      const addr = h.server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const [ws] = await connectAndAwaitWelcome(port);
      connections.push(ws);
      const createdAt = "2026-10-01T00:00:00.000Z";
      const projectId = "project-first-send";
      const threadId = "thread-first-send";
      expect(
        (
          await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
            type: "project.create",
            commandId: "command-first-send-project",
            projectId,
            title: "First send",
            workspaceRoot: repo,
            defaultModel: "gpt-5-codex",
            createdAt,
          })
        ).error,
      ).toBeUndefined();
      if (variant.setupScript) {
        expect(
          (
            await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
              type: "project.meta.update",
              commandId: "command-first-send-scripts",
              projectId,
              scripts: [
                {
                  id: "setup",
                  name: "Setup",
                  command: "echo setup",
                  icon: "play",
                  runOnWorktreeCreate: true,
                },
              ],
            })
          ).error,
        ).toBeUndefined();
      }
      const command = {
        type: "thread.turn.start",
        commandId: "command-first-send-turn",
        threadId,
        message: {
          messageId: "message-first-send",
          role: "user",
          text: "Start here.",
          attachments: [],
        },
        provider: "codex",
        assistantDeliveryMode: "streaming",
        runtimeMode: "full-access",
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId,
            title: "New thread",
            model: "gpt-5-codex",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: variant.worktree ? null : "main",
            worktreePath: null,
            createdAt,
          },
          ...(variant.worktree
            ? { prepareWorktree: { projectCwd: repo, baseBranch: "main", branch: "f5/first-send" } }
            : {}),
          ...(variant.setupScript ? { runSetupScript: true } : {}),
        },
        createdAt,
      };
      const response =
        route === "dispatch"
          ? await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, command)
          : await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
              submissionId: "command-first-send-turn",
              command,
              intent: "auto",
            });
      expect(response.error).toBeUndefined();
      await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
      const snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
        .result as OrchestrationReadModel;
      const thread = snapshot.threads.find((entry) => entry.id === threadId);
      const relative = (value: string | null | undefined) => {
        if (value == null) return null;
        // Resolve short Windows temp paths and separators before comparing routes.
        const canonicalValue = fs.realpathSync.native(value);
        const canonicalWorktreesDir = path.join(
          fs.realpathSync.native(path.dirname(stateDir)),
          "worktrees",
        );
        const relativePath = path.relative(canonicalWorktreesDir, canonicalValue);
        return relativePath !== "" &&
          relativePath !== ".." &&
          !relativePath.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relativePath)
          ? `<worktrees>/<repo>/${path.basename(canonicalValue)}`
          : canonicalValue === fs.realpathSync.native(repo)
            ? "<repo>"
            : value;
      };
      const outcome = {
        // The title is left out: it is renamed later by title generation, whose
        // timing depends on the environment and not on the bootstrap route.
        branch: thread?.branch,
        worktreePath: relative(thread?.worktreePath),
        worktreeExists: thread?.worktreePath ? fs.existsSync(thread.worktreePath) : null,
        messages: thread?.messages.map((message) => ({ role: message.role, text: message.text })),
        terminals: terminalManager.opened.map((entry) => ({
          terminalId: entry.terminalId,
          cwd: relative(entry.cwd),
        })),
        sentTurnThread: sentTurns[0]?.threadId,
      };
      const setup = await waitForSetup(ws, threadId, (snapshot) => snapshot?.phase !== "running");
      for (const ws of connections.splice(0)) ws.close();
      await closeTestServer();
      h.server = null;
      return { outcome, result: response.result, setup };
    }

    it.each([false, true])(
      "scheduled first sends persist identities across restart (worktree=%s)",
      async (worktree) => {
        const stateDir = makeTempDir("f5-scheduled-submission-");
        const repo = makeGitRepo("f5-scheduled-submission-repo-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const accepted = Promise.withResolvers<void>();
        const capture = makeTurnCapturingProviderService(sentTurns);
        const start = async () => {
          h.server = await createTestServer({
            cwd: repo,
            stateDir,
            persistenceLayer: makeSqlitePersistenceLive(path.join(stateDir, "state.sqlite")).pipe(
              Layer.provide(NodeServices.layer),
            ),
            providerLayer: Layer.succeed(ProviderService, {
              ...capture,
              sendTurn: (input) =>
                capture
                  .sendTurn(input)
                  .pipe(Effect.tap(() => Effect.sync(() => accepted.resolve()))),
            }),
          });
          const address = h.server.address();
          const [ws] = await connectAndAwaitWelcome(
            typeof address === "object" && address ? address.port : 0,
          );
          connections.push(ws);
          return ws;
        };
        let ws = await start();
        const requestedAt = new Date().toISOString();
        expect(
          (
            await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
              type: "project.create",
              commandId: crypto.randomUUID(),
              projectId: "scheduled-project",
              title: "Scheduled",
              workspaceRoot: repo,
              defaultModel: "gpt-5-codex",
              createdAt: requestedAt,
            })
          ).error,
        ).toBeUndefined();
        const definition = {
          id: crypto.randomUUID(),
          projectId: "scheduled-project",
          requestedAt,
          configuration: {
            name: "Scheduled integration",
            prompt: "One durable scheduled send.",
            modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
            runtimeMode: "approval-required",
            workspace: worktree
              ? { kind: "worktree", baseBranch: "main" }
              : { kind: "projectRoot" },
            cron: "* * * * *",
            timezone: "UTC",
            scheduleSource: "cron",
            maxRuns: 1,
            oneShotAt: null,
            notify: "none",
            enabled: true,
          },
        };
        expect(
          (await sendRequest(ws, WS_METHODS.scheduledTasksCreate, definition)).error,
        ).toBeUndefined();
        const fire = { taskId: definition.id, runId: crypto.randomUUID(), requestedAt };
        expect(
          (await sendRequest(ws, WS_METHODS.scheduledTasksRunNow, fire)).error,
        ).toBeUndefined();
        await accepted.promise;
        expect(sentTurns).toHaveLength(1);
        const threadId = sentTurns[0]!.threadId;
        const snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
          .result as OrchestrationReadModel;
        const thread = snapshot.threads.find((thread) => thread.id === threadId)!;
        expect(thread.scheduledOrigin).toEqual({ taskId: definition.id, runId: fire.runId });
        expect(Boolean(thread.worktreePath)).toBe(worktree);
        if (thread.worktreePath) expect(fs.existsSync(thread.worktreePath)).toBe(true);
        for (const connection of connections.splice(0)) connection.close();
        await closeTestServer();
        h.server = null;
        ws = await start();
        const replay = await sendRequest(ws, WS_METHODS.scheduledTasksRunNow, fire);
        expect(replay.error).toBeUndefined();
        expect(replay.result).toEqual(expect.objectContaining({ id: fire.runId, threadId }));
        const reopened = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
          .result as OrchestrationReadModel;
        expect(
          reopened.threads.filter((thread) => thread.scheduledOrigin?.runId === fire.runId),
        ).toHaveLength(1);
        expect(sentTurns).toHaveLength(1);
        expect(
          (await sendRequest(ws, WS_METHODS.scheduledTasksCreate, definition)).error,
        ).toBeUndefined();
        const tasks = (await sendRequest(ws, WS_METHODS.scheduledTasksList, {})).result as {
          tasks: Array<{ task: { runsConsumed: number; enabled: boolean } }>;
        };
        expect(tasks.tasks[0]!.task.runsConsumed).toBe(1);
        expect(tasks.tasks[0]!.task.enabled).toBe(false);
      },
    );

    it.each(variants)("matches the direct dispatch route for $name", async (variant) => {
      const direct = await runFirstSend("dispatch", variant);
      const queued = await runFirstSend("submit", variant);
      // Worktree setup runs the script as an owned process instead of a terminal.
      expect({ ...queued.outcome, terminals: [] }).toEqual({ ...direct.outcome, terminals: [] });
      expect(direct.outcome.worktreeExists).toBe(variant.worktree ? true : null);
      expect(direct.outcome.terminals).toHaveLength(0);
      expect(queued.outcome.terminals).toHaveLength(0);
      if (variant.worktree) {
        // A worktree first send is queued behind its background setup.
        expect(queued.result).toEqual(
          expect.objectContaining({
            disposition: "queued",
            submissionId: "command-first-send-turn",
          }),
        );
        await vi.waitFor(() => expect(queued.setup).not.toBeNull(), SLOW_WAIT);
        expect(queued.setup?.stages.find((stage) => stage.id === "setup-script")?.status).toBe(
          variant.setupScript ? "done" : "skipped",
        );
      } else {
        expect(queued.result).toEqual(
          expect.objectContaining({
            disposition: "started",
            submissionId: "command-first-send-turn",
            sequence: expect.any(Number),
          }),
        );
        expect(queued.setup).toBeNull();
      }
    });

    it("replays a resubmitted first send instead of creating the thread twice", async () => {
      const stateDir = makeTempDir("t3code-ws-first-send-replay-");
      const repo = makeGitRepo("t3code-ws-first-send-replay-repo-");
      const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
      h.server = await createTestServer({
        cwd: repo,
        stateDir,
        providerLayer: Layer.succeed(ProviderService, makeTurnCapturingProviderService(sentTurns)),
      });
      const addr = h.server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const [ws] = await connectAndAwaitWelcome(port);
      connections.push(ws);
      const createdAt = new Date().toISOString();
      await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
        type: "project.create",
        commandId: "command-replay-project",
        projectId: "project-replay",
        title: "Replay",
        workspaceRoot: repo,
        defaultModel: "gpt-5-codex",
        createdAt,
      });
      const submit = {
        submissionId: "submission-replay",
        intent: "auto",
        command: {
          type: "thread.turn.start",
          commandId: "submission-replay",
          threadId: "thread-replay",
          message: { messageId: "message-replay", role: "user", text: "Once.", attachments: [] },
          provider: "codex",
          assistantDeliveryMode: "streaming",
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: "project-replay",
              title: "New thread",
              model: "gpt-5-codex",
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt,
            },
          },
          createdAt,
        },
      };
      // Two sockets: the test helper reads one response stream per socket.
      const [otherWs] = await connectAndAwaitWelcome(port);
      connections.push(otherWs);
      const [first, second] = await Promise.all([
        sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, submit),
        sendRequest(otherWs, WS_METHODS.nextTurnQueueSubmit, submit),
      ]);
      const third = await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, submit);
      expect(first.error).toBeUndefined();
      expect(second.result).toEqual(first.result);
      expect(third.result).toEqual(first.result);
      await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
      const snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
        .result as OrchestrationReadModel;
      expect(snapshot.threads.filter((entry) => entry.id === "thread-replay")).toHaveLength(1);
      expect(snapshot.threads.find((entry) => entry.id === "thread-replay")?.messages).toHaveLength(
        1,
      );
    });

    describe("background worktree setup", () => {
      function addOriginRemote(repo: string): void {
        const bare = makeTempDir("t3code-ws-setup-origin-");
        execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "pipe" });
        execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo, stdio: "pipe" });
        execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repo, stdio: "pipe" });
      }

      async function startServer(options: {
        readonly repo: string;
        readonly stateDir?: string;
        readonly persistenceLayer?: Parameters<typeof createTestServer>[0] extends infer O
          ? O extends { persistenceLayer?: infer P }
            ? P
            : never
          : never;
        readonly sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]>;
        readonly startedCwds?: Array<string | undefined>;
        readonly runtimeEvents?: Stream.Stream<ProviderRuntimeEvent>;
        readonly generateBranchName?: ProviderInstance["textGeneration"]["generateBranchName"];
      }) {
        const provider = makeTurnCapturingProviderService(options.sentTurns);
        h.server = await createTestServer({
          cwd: options.repo,
          ...(options.stateDir ? { stateDir: options.stateDir } : {}),
          ...(options.persistenceLayer ? { persistenceLayer: options.persistenceLayer } : {}),
          providerLayer: Layer.succeed(ProviderService, {
            ...provider,
            streamEvents: options.runtimeEvents ?? provider.streamEvents,
            startSession: (threadId, input) =>
              Effect.sync(() => {
                options.startedCwds?.push(input.cwd);
              }).pipe(Effect.andThen(provider.startSession(threadId, input))),
          }),
          ...(options.generateBranchName
            ? {
                providerInstanceRegistryLayer: Layer.succeed(ProviderInstanceRegistry, {
                  getInstance: () =>
                    Effect.succeed({
                      instanceId: ProviderInstanceId.make("codex"),
                      enabled: true,
                      driverKind: ProviderDriverKind.make("codex"),
                      continuationIdentity: {
                        driverKind: ProviderDriverKind.make("codex"),
                        continuationKey: "codex",
                      },
                      displayName: undefined,
                      snapshot: {
                        getSnapshot: Effect.succeed(defaultProviderSnapshots[0]!),
                        refresh: Effect.succeed(defaultProviderSnapshots[0]!),
                        streamChanges: Stream.empty,
                      },
                      adapter: {} as ProviderInstance["adapter"],
                      textGeneration: {
                        generateBranchName: options.generateBranchName!,
                        generateCommitMessage: () => Effect.die("unused commit generation"),
                        generatePrContent: () => Effect.die("unused PR generation"),
                        generateStructuredJson: () => Effect.die("unused structured generation"),
                        generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
                      },
                    } as ProviderInstance),
                  listInstances: Effect.succeed([]),
                  listUnavailable: Effect.succeed([]),
                  streamChanges: Stream.empty,
                  subscribeChanges: Effect.acquireRelease(
                    PubSub.unbounded<void>(),
                    PubSub.shutdown,
                  ).pipe(Effect.flatMap(PubSub.subscribe)),
                }),
              }
            : {}),
        });
        const addr = h.server.address();
        const port = typeof addr === "object" && addr !== null ? addr.port : 0;
        const [ws] = await connectAndAwaitWelcome(port);
        connections.push(ws);
        return ws;
      }

      async function createProject(
        ws: WebSocket,
        repo: string,
        script?: { readonly command: string; readonly async?: boolean },
      ) {
        const createdAt = new Date().toISOString();
        await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
          type: "project.create",
          commandId: `command-setup-project-${crypto.randomUUID()}`,
          projectId: "project-setup",
          title: "Setup",
          workspaceRoot: repo,
          defaultModel: "gpt-5-codex",
          createdAt,
        });
        if (script) {
          await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
            type: "project.meta.update",
            commandId: `command-setup-scripts-${crypto.randomUUID()}`,
            projectId: "project-setup",
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: script.command,
                icon: "play",
                runOnWorktreeCreate: true,
                ...(script.async === undefined ? {} : { async: script.async }),
              },
            ],
          });
        }
      }

      function firstSend(input: {
        readonly repo: string;
        readonly threadId: string;
        readonly baseBranch?: string;
        readonly requireWorktree?: boolean;
      }) {
        const createdAt = new Date().toISOString();
        return {
          submissionId: `submission-${input.threadId}`,
          intent: "auto",
          command: {
            type: "thread.turn.start",
            commandId: `submission-${input.threadId}`,
            threadId: input.threadId,
            message: {
              messageId: `message-${input.threadId}`,
              role: "user",
              text: "Build it.",
              attachments: [],
            },
            provider: "codex",
            assistantDeliveryMode: "streaming",
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: "project-setup",
                title: "New thread",
                model: "gpt-5-codex",
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdAt,
              },
              prepareWorktree: {
                projectCwd: input.repo,
                baseBranch: input.baseBranch ?? "main",
                branch: `f5/${input.threadId}`,
                ...(input.requireWorktree ? { requireWorktree: true } : {}),
              },
              runSetupScript: true,
            },
            createdAt,
          },
        };
      }

      const branchExists = (repo: string, branch: string) => {
        try {
          execFileSync("git", ["rev-parse", "--verify", `refs/heads/${branch}`], {
            cwd: repo,
            stdio: "pipe",
          });
          return true;
        } catch {
          return false;
        }
      };

      it("delivers the first turn and follows idle branch changes in a plain project worktree group", async () => {
        const repo = makeTempDir("f5-ws-plain-worktree-");
        for (const name of ["api", "web"]) {
          const member = path.join(repo, name);
          fs.mkdirSync(member);
          execFileSync("git", ["init", "--initial-branch=main"], { cwd: member, stdio: "pipe" });
          execFileSync(
            "git",
            [
              "-c",
              "user.email=test@example.com",
              "-c",
              "user.name=Test",
              "commit",
              "--allow-empty",
              "-m",
              "Initial",
            ],
            { cwd: member, stdio: "pipe" },
          );
        }
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const startedCwds: Array<string | undefined> = [];
        const runtimeEvents = await Effect.runPromise(PubSub.unbounded<ProviderRuntimeEvent>());
        const ws = await startServer({
          repo,
          sentTurns,
          startedCwds,
          runtimeEvents: Stream.fromPubSub(runtimeEvents),
        });
        await createProject(ws, repo);
        const response = await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "plain-worktree", requireWorktree: true }),
        );
        expect(response.error).toBeUndefined();
        const done = await waitForSetup(
          ws,
          "plain-worktree",
          (snapshot) => snapshot?.phase === "done" || snapshot?.phase === "failed",
        );
        expect(done?.phase, JSON.stringify(done)).toBe("done");
        const workspace = done!.worktreePath!;
        expect(workspace).not.toBe(repo);
        for (const name of ["api", "web"]) {
          expect(
            execFileSync("git", ["branch", "--show-current"], {
              cwd: path.join(workspace, name),
              encoding: "utf8",
            }).trim(),
          ).toBe("f5/plain-worktree");
        }
        await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
        expect(startedCwds).toContain(workspace);
        const switched = await sendRequest(ws, WS_METHODS.gitCheckout, {
          cwd: workspace,
          branch: "other",
          threadId: "plain-worktree",
          create: true,
        });
        expect(switched.error).toMatchObject({ code: "WorkspaceRequiresNewWorktree" });

        const observedThread = async () => {
          const model = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
          return (model.result as OrchestrationReadModel).threads.find(
            (entry) => entry.id === "plain-worktree",
          );
        };
        const runtimeTurn = {
          provider: "codex",
          threadId: asThreadId("plain-worktree"),
          turnId: asTurnId("provider-plain-worktree"),
        } as const;
        await Effect.runPromise(
          PubSub.publish(runtimeEvents, {
            ...runtimeTurn,
            type: "turn.started",
            eventId: asEventId("plain-worktree-turn-started"),
            createdAt: new Date().toISOString(),
            payload: {},
          }),
        );
        await expect.poll(observedThread).toMatchObject({ latestTurn: { state: "running" } });
        for (const name of ["api", "web"]) {
          execFileSync("git", ["switch", "-qc", "next-topic"], {
            cwd: path.join(workspace, name),
            stdio: "pipe",
          });
        }
        const observeMember = () =>
          sendRequest(ws, WS_METHODS.gitStatus, {
            cwd: path.join(workspace, "api"),
            includeRemote: false,
            includePullRequest: false,
          });
        expect((await observeMember()).result).toMatchObject({ branch: "next-topic" });
        expect(await observedThread()).toMatchObject({ branch: "f5/plain-worktree" });

        await Effect.runPromise(
          PubSub.publish(runtimeEvents, {
            ...runtimeTurn,
            type: "turn.completed",
            eventId: asEventId("plain-worktree-turn-completed"),
            createdAt: new Date().toISOString(),
            payload: { state: "completed" },
          }),
        );
        await expect.poll(observedThread).toMatchObject({
          session: { activeTurnId: null },
          latestTurn: { state: "completed" },
        });
        expect((await observeMember()).error).toBeUndefined();
        await expect
          .poll(observedThread)
          .toMatchObject({ branch: "next-topic", worktreePath: workspace });
      });

      it("rejects a required worktree before creating the thread", async () => {
        const repo = makeTempDir("t3code-ws-setup-required-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo);
        const response = await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "thread-required", requireWorktree: true }),
        );
        expect(response.error).toEqual(
          expect.objectContaining({ code: BOOTSTRAP_THREAD_NOT_CREATED_ERROR_CODE }),
        );
        const snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
          .result as OrchestrationReadModel;
        expect(snapshot.threads.some((entry) => entry.id === "thread-required")).toBe(false);
      });

      it.each([false, true])(
        "names before handoff and keeps the matching checkout path (late: %s)",
        async (late) => {
          const repo = makeGitRepo("f5-ws-generated-name-");
          const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
          const generateBranchName = vi.fn(() =>
            Effect.sleep(late ? "3100 millis" : "1 millis").pipe(
              Effect.as({ branch: "generated-worktree" }),
            ),
          );
          const ws = await startServer({ repo, sentTurns, generateBranchName });
          await createProject(
            ws,
            repo,
            late
              ? { command: nodeSetupCommand("setTimeout(() => {}, 1000)"), async: false }
              : undefined,
          );
          const base = firstSend({ repo, threadId: "generated-name" });
          const response = await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
            ...base,
            command: {
              ...base.command,
              bootstrap: {
                ...base.command.bootstrap,
                prepareWorktree: {
                  ...base.command.bootstrap.prepareWorktree,
                  branch: "t3code/11223344",
                },
              },
            },
          });
          expect(response.error).toBeUndefined();
          const done = await waitForSetup(
            ws,
            "generated-name",
            (snapshot) => snapshot?.phase === "done",
          );
          expect(done?.request.branch).toBe("f5/feat/generated-worktree");
          expect(path.basename(done!.worktreePath!)).toMatch(
            late ? /^f5-wip-build-it-/ : /^f5-feat-generated-worktree-/,
          );
          expect(
            execFileSync("git", ["branch", "--show-current"], {
              cwd: done!.worktreePath!,
              encoding: "utf8",
            }).trim(),
          ).toBe("f5/feat/generated-worktree");
          await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
          expect(generateBranchName).toHaveBeenCalledTimes(1);
        },
      );
      it("serializes identical late generated names across separate checkout paths", async () => {
        const repo = makeGitRepo("f5-ws-late-fanout-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({
          repo,
          sentTurns,
          generateBranchName: () =>
            Effect.sleep("3100 millis").pipe(Effect.as({ branch: "shared-title" })),
        });
        await createProject(ws, repo, {
          command: nodeSetupCommand("setTimeout(() => {}, 1000)"),
          async: false,
        });
        const address = h.server!.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        const [secondClient] = await connectAndAwaitWelcome(port);
        connections.push(secondClient);
        const requests = ["late-one", "late-two"].map((threadId, index) => {
          const base = firstSend({ repo, threadId });
          return {
            ...base,
            command: {
              ...base.command,
              bootstrap: {
                ...base.command.bootstrap,
                prepareWorktree: {
                  ...base.command.bootstrap.prepareWorktree,
                  branch: `t3code/1234aa1${index}`,
                },
              },
            },
          };
        });
        for (const result of await Promise.all([
          sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, requests[0]),
          sendRequest(secondClient, WS_METHODS.nextTurnQueueSubmit, requests[1]),
        ]))
          expect(result.error).toBeUndefined();
        const snapshots = [];
        for (const threadId of ["late-one", "late-two"])
          snapshots.push(
            await waitForSetup(ws, threadId, (snapshot) => snapshot?.phase === "done"),
          );
        expect(new Set(snapshots.map((snapshot) => snapshot?.request.branch)).size).toBe(2);
        expect(
          snapshots.every((snapshot) =>
            snapshot?.request.branch.startsWith("f5/feat/shared-title"),
          ),
        ).toBe(true);
        await vi.waitFor(() => expect(sentTurns).toHaveLength(2), SLOW_WAIT);
      });
      it("interrupts unfinished naming before the agent starts", async () => {
        const repo = makeGitRepo("f5-ws-naming-timeout-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        let interrupted = false;
        const generateBranchName = vi.fn(() =>
          Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true;
              }),
            ),
          ),
        );
        const ws = await startServer({ repo, sentTurns, generateBranchName });
        await createProject(ws, repo);
        const base = firstSend({ repo, threadId: "naming-timeout" });
        await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
          ...base,
          command: {
            ...base.command,
            bootstrap: {
              ...base.command.bootstrap,
              prepareWorktree: {
                ...base.command.bootstrap.prepareWorktree,
                branch: "t3code/99887766",
              },
            },
          },
        });
        const done = await waitForSetup(
          ws,
          "naming-timeout",
          (snapshot) => snapshot?.phase === "done",
        );
        // A legacy t3code placeholder from an older client is named from the message.
        expect(done?.request.branch).toBe("f5/wip/build-it");
        expect(interrupted).toBe(true);
        expect(generateBranchName).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
      });
      it.each(["invalid name", "t3code/ABCDEF12", "f5/wip/foo", "main"])(
        "rejects explicit branch %s before creating a conversation",
        async (branch) => {
          const repo = makeGitRepo("f5-ws-explicit-name-");
          const ws = await startServer({ repo, sentTurns: [] });
          await createProject(ws, repo);
          const base = firstSend({ repo, threadId: "invalid-branch" });
          const response = await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
            ...base,
            command: {
              ...base.command,
              bootstrap: {
                ...base.command.bootstrap,
                prepareWorktree: {
                  ...base.command.bootstrap.prepareWorktree,
                  branch,
                  namingIntent: "explicit",
                },
              },
            },
          });
          expect(response.error).toMatchObject({ code: BOOTSTRAP_THREAD_NOT_CREATED_ERROR_CODE });
          expect(response.error?.message).toMatch(
            /Invalid branch name|already exists|wip\/ is reserved/,
          );
          const snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
            .result as OrchestrationReadModel;
          expect(snapshot.threads.some((thread) => thread.id === "invalid-branch")).toBe(false);
        },
      );

      it("reserves an explicit branch before admitting competing conversations", async () => {
        const repo = makeGitRepo("f5-ws-name-reservation-");
        const ws = await startServer({ repo, sentTurns: [] });
        await createProject(ws, repo, {
          command: nodeSetupCommand("setTimeout(() => {}, 30000)"),
          async: false,
        });
        const requests = ["reservation-one", "reservation-two"].map((threadId) => {
          const base = firstSend({ repo, threadId });
          return {
            ...base,
            command: {
              ...base.command,
              bootstrap: {
                ...base.command.bootstrap,
                prepareWorktree: {
                  ...base.command.bootstrap.prepareWorktree,
                  branch: "f5/reserved-name",
                  namingIntent: "explicit",
                },
              },
            },
          };
        });
        const address = h.server!.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        const [secondClient] = await connectAndAwaitWelcome(port);
        connections.push(secondClient);
        const results = await Promise.all([
          sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, requests[0]),
          sendRequest(secondClient, WS_METHODS.nextTurnQueueSubmit, requests[1]),
        ]);
        expect(results.filter((result) => result.error === undefined)).toHaveLength(1);
        expect(results.find((result) => result.error)?.error?.code).toBe(
          BOOTSTRAP_THREAD_NOT_CREATED_ERROR_CODE,
        );
        const model = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
          .result as OrchestrationReadModel;
        expect(model.threads.filter((thread) => thread.id.startsWith("reservation-"))).toHaveLength(
          1,
        );
      });
      it("honors an explicit setup skip even when the project opts in", async () => {
        const repo = makeGitRepo("f5-ws-skip-setup-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo, { command: "echo ran > setup-was-run", async: false });
        const base = firstSend({ repo, threadId: "skip-setup" });
        const response = await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
          ...base,
          command: {
            ...base.command,
            bootstrap: {
              ...base.command.bootstrap,
              prepareWorktree: { ...base.command.bootstrap.prepareWorktree, runSetupScript: false },
            },
          },
        });
        expect(response.error).toBeUndefined();
        const done = await waitForSetup(ws, "skip-setup", (snapshot) => snapshot?.phase === "done");
        expect(done?.stages.find((stage) => stage.id === "setup-script")?.status).toBe("skipped");
        expect(fs.existsSync(path.join(done!.worktreePath!, "setup-was-run"))).toBe(false);
        await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
      });

      describe("base branch resolution", () => {
        const git = (cwd: string, ...args: string[]) =>
          execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
        const commitFile = (repo: string, name: string) => {
          fs.writeFileSync(path.join(repo, name), `${name}\n`);
          git(repo, "add", name);
          git(repo, "commit", "-m", name);
          return git(repo, "rev-parse", "HEAD");
        };
        async function runSetup(repo: string, threadId: string, baseBranch: string) {
          const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
          const ws = await startServer({ repo, sentTurns });
          await createProject(ws, repo);
          const response = await sendRequest(
            ws,
            WS_METHODS.nextTurnQueueSubmit,
            firstSend({ repo, threadId, baseBranch }),
          );
          expect(response.error).toBeUndefined();
          const done = await waitForSetup(ws, threadId, (snapshot) => snapshot?.phase === "done");
          return {
            done: done!,
            fetch: done!.stages.find((stage) => stage.id === "fetch"),
            head: git(done!.worktreePath!, "rev-parse", "HEAD"),
          };
        }

        it("treats a base branch missing on the remote as a normal local base", async () => {
          const repo = makeGitRepo("f5-ws-base-local-only-");
          addOriginRemote(repo);
          git(repo, "switch", "-c", "local-feature");
          const localSha = commitFile(repo, "feature.txt");
          git(repo, "switch", "main");

          const { done, fetch, head } = await runSetup(repo, "base-local-only", "local-feature");
          expect(fetch?.status).toBe("done");
          expect(fetch?.detail).toBe("Using local local-feature (not on the remote)");
          expect(done.stages.some((stage) => stage.status === "warning")).toBe(false);
          expect(head).toBe(localSha);
        });

        it("keeps unpushed commits when the local base is ahead of the remote", async () => {
          const repo = makeGitRepo("f5-ws-base-ahead-");
          addOriginRemote(repo);
          const localSha = commitFile(repo, "unpushed.txt");

          const { fetch, head } = await runSetup(repo, "base-ahead", "main");
          expect(fetch?.status).toBe("done");
          expect(fetch?.detail).toBe("Using local main (ahead of origin/main)");
          expect(head).toBe(localSha);
        });

        /** Pushes a commit to origin, then rewinds local main so it is behind. */
        const pushThenRewind = (repo: string) => {
          const remoteSha = commitFile(repo, "upstream.txt");
          git(repo, "push", "origin", "main");
          git(repo, "reset", "--hard", "HEAD~1");
          return remoteSha;
        };

        it("picks up the remote when the local base is behind", async () => {
          const repo = makeGitRepo("f5-ws-base-behind-");
          addOriginRemote(repo);
          const remoteSha = pushThenRewind(repo);

          const { done, fetch, head } = await runSetup(repo, "base-behind", "main");
          expect(fetch?.status).toBe("done");
          expect(fetch?.detail).toBe(`origin/main at ${remoteSha.slice(0, 7)}`);
          expect(done.stages.some((stage) => stage.status === "warning")).toBe(false);
          expect(head).toBe(remoteSha);
        });

        it("warns and keeps the local base when it has diverged from the remote", async () => {
          const repo = makeGitRepo("f5-ws-base-diverged-");
          addOriginRemote(repo);
          pushThenRewind(repo);
          const localSha = commitFile(repo, "local-only.txt");

          const { fetch, head } = await runSetup(repo, "base-diverged", "main");
          expect(fetch?.status).toBe("warning");
          expect(fetch?.detail).toBe("Using local main (diverged from origin/main)");
          expect(head).toBe(localSha);
        });

        it("compares the local branch rather than a same-named tag", async () => {
          const repo = makeGitRepo("f5-ws-base-tag-");
          addOriginRemote(repo);
          const remoteSha = pushThenRewind(repo);
          git(repo, "switch", "-c", "tag-source");
          commitFile(repo, "tagged.txt");
          git(repo, "tag", "main");
          git(repo, "switch", "main");
          git(repo, "branch", "-D", "tag-source");

          const { fetch, head } = await runSetup(repo, "base-tag", "main");
          expect(fetch?.status).toBe("done");
          expect(head).toBe(remoteSha);
        });

        it("uses the remote rather than a same-named tag when there is no local branch", async () => {
          const repo = makeGitRepo("f5-ws-base-remote-tag-");
          addOriginRemote(repo);
          git(repo, "switch", "-c", "release");
          const remoteSha = commitFile(repo, "release.txt");
          git(repo, "push", "origin", "release");
          git(repo, "switch", "main");
          git(repo, "branch", "-D", "release");
          commitFile(repo, "tagged.txt");
          git(repo, "tag", "release");

          const { fetch, head } = await runSetup(repo, "base-remote-tag", "release");
          expect(fetch?.status).toBe("done");
          expect(head).toBe(remoteSha);
        });

        it("warns and uses the local base when the remote is unreachable", async () => {
          const repo = makeGitRepo("f5-ws-base-unreachable-");
          addOriginRemote(repo);
          const localSha = git(repo, "rev-parse", "HEAD");
          git(repo, "remote", "set-url", "origin", path.join(repo, "missing-remote"));

          const { fetch, head } = await runSetup(repo, "base-unreachable", "main");
          expect(fetch?.status).toBe("warning");
          expect(fetch?.detail).toBe("Couldn't reach the remote; using local main");
          expect(head).toBe(localSha);
        });
      });

      it.each([undefined, true, false])(
        "honors Agent waits for the first send (async: %s)",
        async (async) => {
          const repo = makeGitRepo("f5-ws-async-setup-");
          const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
          const ws = await startServer({ repo, sentTurns });
          await createProject(ws, repo, {
            command: nodeSetupCommand("console.log('setup-started'); setTimeout(() => {}, 30000)"),
            ...(async === undefined ? {} : { async }),
          });
          const threadId = "async-setup";
          expect(
            (await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, firstSend({ repo, threadId })))
              .error,
          ).toBeUndefined();
          await waitForSetup(
            ws,
            threadId,
            (snapshot) =>
              snapshot?.stages
                .find((stage) => stage.id === "setup-script")
                ?.tail.includes("setup-started") === true,
          );
          if (async === false) {
            expect(sentTurns).toHaveLength(0);
            await sendSetupAction(ws, WS_METHODS.worktreeSetupCancel, { threadId });
          } else {
            await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
            const snapshot = await readSetup(ws, threadId);
            expect(snapshot?.setupScript?.async).toBe(true);
            expect(snapshot?.stages.find((stage) => stage.id === "setup-script")?.status).toBe(
              "running",
            );
          }
        },
      );

      it("reports a failed script and still starts the queued turn once", async () => {
        const repo = makeGitRepo("f5-ws-script-failed-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo, { command: "exit 2", async: false });
        await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "script-failed" }),
        );
        const done = await waitForSetup(
          ws,
          "script-failed",
          (snapshot) => snapshot?.phase === "done",
        );
        expect(done?.stages.find((stage) => stage.id === "setup-script")?.status).toBe("failed");
        await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
      });
      it("pauses the queue when setup fails, then runs the turn in the project checkout", async () => {
        const repo = makeGitRepo("t3code-ws-setup-fail-");
        addOriginRemote(repo);
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo);
        const response = await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "thread-fail", baseBranch: "missing-base" }),
        );
        expect(response.result).toEqual(expect.objectContaining({ disposition: "queued" }));
        const failed = await waitForSetup(ws, "thread-fail", (entry) => entry?.phase === "failed");
        expect(failed?.error).toContain("missing-base");
        const queue = (
          await sendRequest(ws, WS_METHODS.nextTurnQueueList, { threadId: "thread-fail" })
        ).result as {
          readonly paused: boolean;
          readonly holds: ReadonlyArray<{ reasonCode: string }>;
        };
        expect(queue).toEqual(
          expect.objectContaining({
            paused: true,
            holds: [expect.objectContaining({ reasonCode: "worktree_setup_failed" })],
          }),
        );
        expect(sentTurns).toHaveLength(0);

        const local = await sendSetupAction(ws, WS_METHODS.worktreeSetupWorkLocally, {
          threadId: "thread-fail",
        });
        expect(local.error).toBeUndefined();
        await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
        const snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
          .result as OrchestrationReadModel;
        expect(
          snapshot.threads.find((entry) => entry.id === "thread-fail")?.worktreePath,
        ).toBeNull();
      });

      it("retries a failed setup and starts the turn once the worktree is ready", async () => {
        const repo = makeGitRepo("t3code-ws-setup-retry-");
        addOriginRemote(repo);
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo);
        await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "thread-retry", baseBranch: "later" }),
        );
        const previous = await waitForSetup(
          ws,
          "thread-retry",
          (entry) => entry?.phase === "failed",
        );
        execFileSync("git", ["branch", "later"], { cwd: repo, stdio: "pipe" });

        const retried = await sendSetupAction(ws, WS_METHODS.worktreeSetupRetry, {
          threadId: "thread-retry",
        });
        expect(retried.error).toBeUndefined();
        const done = await waitForSetup(ws, "thread-retry", (entry) => entry?.phase === "done");
        expect(done?.agentStarted).toBe(true);
        expect(done!.generation).toBeGreaterThan(previous!.generation);
        const obsolete = await sendRequest(ws, WS_METHODS.worktreeSetupCancel, {
          threadId: "thread-retry",
          expectedOperationId: previous!.operationId,
        });
        expect(obsolete.error?.message).toContain("obsolete");
        await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
        expect(sentTurns[0]?.threadId).toBe("thread-retry");
        const snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
          .result as OrchestrationReadModel;
        const thread = snapshot.threads.find((entry) => entry.id === "thread-retry");
        expect(thread?.worktreePath).toBe(done?.worktreePath);
        expect(thread?.branch).toBe("f5/thread-retry");
      });

      it("refuses to discard or work locally once the agent started in the worktree", async () => {
        const repo = makeGitRepo("t3code-ws-setup-started-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo);
        await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "thread-started" }),
        );
        const done = await waitForSetup(ws, "thread-started", (entry) => entry?.phase === "done");
        expect(done?.agentStarted).toBe(true);
        await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);

        // The tree is clean, so only the agent-started guard keeps it.
        const discarded = await sendSetupAction(ws, WS_METHODS.worktreeSetupCancel, {
          threadId: "thread-started",
        });
        expect(discarded.error?.message).toContain("agent already started");
        const local = await sendSetupAction(ws, WS_METHODS.worktreeSetupWorkLocally, {
          threadId: "thread-started",
        });
        expect(local.error?.message).toContain("agent already started");
        expect(fs.existsSync(done!.worktreePath!)).toBe(true);
        expect(branchExists(repo, "f5/thread-started")).toBe(true);
      });

      it("fans one prompt out to three models in three separate worktrees", async () => {
        const repo = makeGitRepo("t3code-ws-setup-fanout-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo);
        const threadIds = ["thread-fan-a", "thread-fan-b", "thread-fan-c"];
        const responses = await Promise.all(
          threadIds.map(async (threadId) => {
            const [socket] = await connectAndAwaitWelcome(
              (h.server!.address() as { port: number }).port,
            );
            connections.push(socket);
            return sendRequest(
              socket,
              WS_METHODS.nextTurnQueueSubmit,
              firstSend({ repo, threadId, requireWorktree: true }),
            );
          }),
        );
        for (const response of responses) {
          expect(response.result).toEqual(expect.objectContaining({ disposition: "queued" }));
        }
        await vi.waitFor(() => expect(sentTurns).toHaveLength(3), SLOW_WAIT);
        const snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
          .result as OrchestrationReadModel;
        const worktrees = threadIds.map(
          (threadId) => snapshot.threads.find((entry) => entry.id === threadId)?.worktreePath,
        );
        expect(new Set(worktrees).size).toBe(3);
        for (const worktree of worktrees) expect(worktree && fs.existsSync(worktree)).toBe(true);
      });

      it("rejects manual removal from an unknown project cwd", async () => {
        const repo = makeGitRepo("t3code-ws-removal-project-");
        const ws = await startServer({ repo, sentTurns: [] });
        await createProject(ws, repo);
        const result = await sendRequest(ws, WS_METHODS.gitRemoveWorktree, {
          cwd: path.join(repo, "unknown"),
          path: path.join(repo, "untouched"),
        });
        expect(result.error?.message).toBe("Unknown project");
      });

      it("cancel mid-setup removes the clean worktree and the branch it created", async () => {
        const repo = makeGitRepo("t3code-ws-setup-cancel-clean-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo, {
          command: nodeSetupCommand("setTimeout(() => {}, 30000)"),
          async: false,
        });
        await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "thread-cancel-clean" }),
        );
        const running = await waitForSetup(
          ws,
          "thread-cancel-clean",
          (entry) =>
            entry?.stages.find((stage) => stage.id === "setup-script")?.status === "running",
        );
        const worktreePath = running?.worktreePath;
        expect(worktreePath && fs.existsSync(worktreePath)).toBe(true);

        const cancelled = await sendSetupAction(ws, WS_METHODS.worktreeSetupCancel, {
          threadId: "thread-cancel-clean",
        });
        expect(cancelled.error).toBeUndefined();
        expect((cancelled.result as { snapshot: WorktreeSetupSnapshot }).snapshot.phase).toBe(
          "cancelled",
        );
        expect(fs.existsSync(worktreePath!)).toBe(false);
        expect(branchExists(repo, "f5/thread-cancel-clean")).toBe(false);
        const queue = (
          await sendRequest(ws, WS_METHODS.nextTurnQueueList, { threadId: "thread-cancel-clean" })
        ).result as {
          readonly paused: boolean;
          readonly holds: ReadonlyArray<{ reasonCode: string }>;
        };
        expect(queue).toEqual(
          expect.objectContaining({
            paused: true,
            holds: [expect.objectContaining({ reasonCode: "worktree_setup_cancelled" })],
          }),
        );
        expect(sentTurns).toHaveLength(0);
      });

      it("rejects an existing explicit branch and preserves its commits", async () => {
        const repo = makeGitRepo("t3code-ws-setup-existing-cancel-");
        const branch = "f5/thread-existing-cancel";
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: repo, stdio: "pipe" }).toString().trim();
        git("branch", branch);
        const existingHead = git("rev-parse", branch);
        const ws = await startServer({ repo, sentTurns: [] });
        await createProject(ws, repo);
        const submitted = await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "thread-existing-cancel" }),
        );
        expect(submitted.error).toMatchObject({ code: BOOTSTRAP_THREAD_NOT_CREATED_ERROR_CODE });
        expect(submitted.error?.message).toContain("already exists");
        expect(git("rev-parse", branch)).toBe(existingHead);
        expect(await readSetup(ws, "thread-existing-cancel")).toBeNull();
      });

      it("cancel after the setup script wrote files keeps the worktree and branch", async () => {
        const repo = makeGitRepo("t3code-ws-setup-cancel-kept-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo, {
          command: nodeSetupCommand(
            "require('node:fs').writeFileSync('generated.txt', 'generated'); setTimeout(() => {}, 30000)",
          ),
          async: false,
        });
        await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "thread-cancel-kept" }),
        );
        const running = await waitForSetup(
          ws,
          "thread-cancel-kept",
          (entry) =>
            entry?.worktreePath != null &&
            fs.existsSync(path.join(entry.worktreePath, "generated.txt")),
        );
        const cancelled = await sendSetupAction(ws, WS_METHODS.worktreeSetupCancel, {
          threadId: "thread-cancel-kept",
        });
        const settled = (cancelled.result as { snapshot: WorktreeSetupSnapshot }).snapshot;
        expect(settled.phase).toBe("cancelled_kept");
        expect(settled.error).toContain("uncommitted");
        expect(fs.existsSync(path.join(running!.worktreePath!, "generated.txt"))).toBe(true);
        expect(branchExists(repo, "f5/thread-cancel-kept")).toBe(true);
        const queue = (
          await sendRequest(ws, WS_METHODS.nextTurnQueueList, { threadId: "thread-cancel-kept" })
        ).result as { readonly holds: ReadonlyArray<{ reasonCode: string }> };
        expect(queue.holds[0]?.reasonCode).toBe("worktree_setup_cancelled_kept");
        expect(sentTurns).toHaveLength(0);
      });

      it("cancel keeps a worktree whose only new file is gitignored", async () => {
        const repo = makeGitRepo("t3code-ws-setup-cancel-ignored-");
        fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
        execFileSync("git", ["add", ".gitignore"], { cwd: repo, stdio: "pipe" });
        execFileSync(
          "git",
          ["-c", "user.name=F5", "-c", "user.email=f5@example.com", "commit", "-qm", "ignore"],
          { cwd: repo, stdio: "pipe" },
        );
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, sentTurns });
        await createProject(ws, repo, {
          command: `"${process.execPath}" -e "require('node:fs').writeFileSync('.env', 'SECRET=1\\n'); setTimeout(() => {}, 30000)"`,
          async: false,
        });
        await sendRequest(
          ws,
          WS_METHODS.nextTurnQueueSubmit,
          firstSend({ repo, threadId: "thread-cancel-ignored" }),
        );
        const running = await waitForSetup(
          ws,
          "thread-cancel-ignored",
          (entry) =>
            entry?.worktreePath != null && fs.existsSync(path.join(entry.worktreePath, ".env")),
        );
        // `git status` reports the tree clean; only the ignored-file check keeps it.
        const cancelled = await sendSetupAction(ws, WS_METHODS.worktreeSetupCancel, {
          threadId: "thread-cancel-ignored",
        });
        const settled = (cancelled.result as { snapshot: WorktreeSetupSnapshot }).snapshot;
        expect(settled.phase).toBe("cancelled_kept");
        expect(settled.error).toContain(".env");
        expect(fs.readFileSync(path.join(running!.worktreePath!, ".env"), "utf8")).toBe(
          "SECRET=1\n",
        );
      });

      describe("after a restart", () => {
        /**
         * A setup script that hangs the first time it runs and finishes at once
         * the second time, leaving a file behind for each run.
         */
        function interruptibleScript(options: { readonly hangsUntilReleased?: boolean } = {}) {
          const dir = makeTempDir("t3code-ws-setup-marker-").replaceAll("\\", "/");
          const first = `${dir}/first`;
          const again = `${dir}/again`;
          /** With `hangsUntilReleased`, later runs hang too until this file exists. */
          const release = `${dir}/release`;
          const finishes = options.hangsUntilReleased
            ? `fs.existsSync('${release}')`
            : `fs.existsSync('${first}')`;
          return {
            first,
            again,
            release,
            command: nodeSetupCommand(
              `const fs=require('fs');if(${finishes}){fs.writeFileSync('${again}','1');process.exit(0)}fs.appendFileSync('${first}','1');setTimeout(()=>{},30000)`,
            ),
          };
        }
        const scriptStage = (entry: WorktreeSetupSnapshot | null) =>
          entry?.stages.find((stage) => stage.id === "setup-script");

        /** First send, then a restart while the setup script is still running. */
        async function restartDuringScript(options: {
          readonly async?: boolean;
          /** Wait until the agent has the turn, as with a background script. */
          readonly agentStarted?: boolean;
          /** Change the project between the two runs. */
          readonly beforeRestart?: (ws: WebSocket, command: string) => Promise<void>;
          readonly hangsUntilReleased?: boolean;
          /**
           * Rewrites the worktree's receipt while the server is down, to the
           * state another point of interruption would have left behind.
           */
          readonly receiptWhileStopped?: {
            readonly phase: string;
            readonly result?: string | null;
            readonly error?: string | null;
          };
          /** A project folder that is not a repository itself and holds two. */
          readonly plainGroup?: boolean;
        }) {
          const repo = options.plainGroup
            ? makeTempDir("t3code-ws-setup-restart-plain-")
            : makeGitRepo("t3code-ws-setup-restart-");
          if (options.plainGroup)
            for (const name of ["api", "web"]) {
              const member = path.join(repo, name);
              fs.mkdirSync(member);
              execFileSync("git", ["init", "--initial-branch=main"], {
                cwd: member,
                stdio: "pipe",
              });
              execFileSync(
                "git",
                [
                  "-c",
                  "user.email=test@example.com",
                  "-c",
                  "user.name=Test",
                  "commit",
                  "--allow-empty",
                  "-m",
                  "Initial",
                ],
                { cwd: member, stdio: "pipe" },
              );
            }
          const stateDir = makeTempDir("t3code-ws-setup-restart-state-");
          const dbPath = path.join(stateDir, "state.sqlite");
          const persistence = () =>
            makeSqlitePersistenceLive(dbPath).pipe(Layer.provide(NodeServices.layer));
          const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
          const script = interruptibleScript(
            options.hangsUntilReleased ? { hangsUntilReleased: true } : {},
          );
          let ws = await startServer({
            repo,
            stateDir,
            persistenceLayer: persistence(),
            sentTurns,
          });
          await createProject(ws, repo, {
            command: script.command,
            ...(options.async === undefined ? {} : { async: options.async }),
          });
          await sendRequest(
            ws,
            WS_METHODS.nextTurnQueueSubmit,
            firstSend({
              repo,
              threadId: "thread-restart",
              ...(options.plainGroup ? { requireWorktree: true } : {}),
            }),
          );
          const running = await waitForSetup(
            ws,
            "thread-restart",
            (entry) =>
              scriptStage(entry)?.status === "running" &&
              (!options.agentStarted || entry!.agentStarted),
          );
          await vi.waitFor(() => expect(fs.existsSync(script.first)).toBe(true), SLOW_WAIT);
          await options.beforeRestart?.(ws, script.command);
          // Let the throttled activity write land before the restart.
          await new Promise((resolve) => setTimeout(resolve, 700));
          // "Started" is the turn being accepted. Wait until the provider has
          // it too: a turn caught between the two waits out the queue's
          // five-minute pending-turn rule after a restart, which is not what
          // these cases are about.
          if (options.agentStarted)
            await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
          for (const socket of connections.splice(0)) socket.close();
          await closeTestServer();
          h.server = null;
          if (options.receiptWhileStopped) {
            const database = new DatabaseSync(dbPath);
            try {
              const changed = database
                .prepare(
                  "UPDATE worktree_preparations SET phase = ?, result_json = ?, error = ?, version = version + 1",
                )
                .run(
                  options.receiptWhileStopped.phase,
                  options.receiptWhileStopped.result ?? null,
                  options.receiptWhileStopped.error ?? null,
                );
              expect(changed.changes).toBe(1);
            } finally {
              database.close();
            }
          }

          const restart = async () => {
            for (const socket of connections.splice(0)) socket.close();
            await closeTestServer();
            h.server = null;
            return startServer({ repo, stateDir, persistenceLayer: persistence(), sentTurns });
          };
          ws = await startServer({ repo, stateDir, persistenceLayer: persistence(), sentTurns });
          const settled = await waitForSetup(
            ws,
            "thread-restart",
            (entry) => entry?.phase !== "running" && entry?.generation !== running!.generation,
          );
          const queue = (
            await sendRequest(ws, WS_METHODS.nextTurnQueueList, { threadId: "thread-restart" })
          ).result as {
            readonly paused: boolean;
            readonly holds: ReadonlyArray<{ reasonCode: string }>;
          };
          return { ws, script, running: running!, settled: settled!, queue, sentTurns, restart };
        }

        it("carries on with the setup and runs a script the agent waits for again", async () => {
          const { script, running, settled, queue, sentTurns } = await restartDuringScript({
            async: false,
          });
          // Nothing failed and nothing asks: the same worktree, the script run
          // again because the agent needs what it produces, then the turn.
          expect(settled.phase).toBe("done");
          expect(settled.error).toBeNull();
          expect(settled.worktreePath).toBe(running.worktreePath);
          expect(settled.sequence).toBeGreaterThan(running.sequence);
          expect(scriptStage(settled)?.status).toBe("done");
          expect(fs.existsSync(script.again)).toBe(true);
          expect(queue).toEqual(expect.objectContaining({ paused: false }));
          await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
        });

        it("starts the agent without running a background script again, and reruns it when asked", async () => {
          const { ws, script, settled, queue, sentTurns } = await restartDuringScript({
            async: false,
            // The agent had not started. By the restart the script is a
            // background one, which is not run again unasked.
            beforeRestart: async (socket, command) => {
              await sendRequest(socket, ORCHESTRATION_WS_METHODS.dispatchCommand, {
                type: "project.meta.update",
                commandId: `command-setup-scripts-${crypto.randomUUID()}`,
                projectId: "project-setup",
                scripts: [
                  { id: "setup", name: "Setup", command, icon: "play", runOnWorktreeCreate: true },
                ],
              });
            },
          });
          expect(settled.phase).toBe("done");
          expect(scriptStage(settled)).toEqual(
            expect.objectContaining({ status: "warning", detail: "interrupted by a restart" }),
          );
          expect(fs.existsSync(script.again)).toBe(false);
          expect(queue).toEqual(expect.objectContaining({ paused: false }));
          await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);

          const rerun = await sendSetupAction(ws, WS_METHODS.worktreeSetupRerunScript, {
            threadId: "thread-restart",
          });
          expect(rerun.error).toBeUndefined();
          const finished = await waitForSetup(
            ws,
            "thread-restart",
            (entry) => scriptStage(entry)?.status === "done",
          );
          expect(finished?.phase).toBe("done");
          expect(fs.existsSync(script.again)).toBe(true);
          // Nothing is left to run again.
          const second = await sendSetupAction(ws, WS_METHODS.worktreeSetupRerunScript, {
            threadId: "thread-restart",
          });
          expect(second.error?.message).toContain("no interrupted or failed setup script");
        });

        /** The project's setup script becomes a background one, with the same command. */
        const makeBackground = async (socket: WebSocket, command: string) => {
          await sendRequest(socket, ORCHESTRATION_WS_METHODS.dispatchCommand, {
            type: "project.meta.update",
            commandId: `command-setup-scripts-${crypto.randomUUID()}`,
            projectId: "project-setup",
            scripts: [
              { id: "setup", name: "Setup", command, icon: "play", runOnWorktreeCreate: true },
            ],
          });
        };

        it("does not run a setup command that changed while nobody was looking", async () => {
          const other = `${makeTempDir("t3code-ws-setup-changed-").replaceAll("\\", "/")}/ran`;
          const { script, settled, queue, sentTurns } = await restartDuringScript({
            async: false,
            // The command is edited before the server comes back. Resuming is
            // not a retry anyone asked for, so the new command was never seen.
            beforeRestart: async (socket) => {
              await sendRequest(socket, ORCHESTRATION_WS_METHODS.dispatchCommand, {
                type: "project.meta.update",
                commandId: `command-setup-scripts-${crypto.randomUUID()}`,
                projectId: "project-setup",
                scripts: [
                  {
                    id: "setup",
                    name: "Setup",
                    command: nodeSetupCommand(`require('fs').writeFileSync('${other}','1')`),
                    icon: "play",
                    runOnWorktreeCreate: true,
                    async: false,
                  },
                ],
              });
            },
          });
          expect(settled.phase).toBe("failed");
          expect(settled.error).toContain("The setup script changed");
          expect(fs.existsSync(other)).toBe(false);
          expect(fs.existsSync(script.again)).toBe(false);
          // The message waits for a retry, which is what accepts the new command.
          expect(queue).toEqual(expect.objectContaining({ paused: true }));
          expect(sentTurns).toHaveLength(0);
        });

        it("still leaves a background script alone when the server stops again before the agent starts", async () => {
          const { script, settled, queue, sentTurns } = await restartDuringScript({
            async: false,
            beforeRestart: makeBackground,
            // An earlier resume had already left the script alone and written
            // that down, and the server stopped before it handed the turn over.
            receiptWhileStopped: {
              phase: "setup_failed",
              error: SETUP_SCRIPT_INTERRUPTED,
            },
          });
          expect(settled.phase).toBe("done");
          expect(scriptStage(settled)).toEqual(
            expect.objectContaining({ status: "warning", detail: "interrupted by a restart" }),
          );
          expect(fs.existsSync(script.again)).toBe(false);
          expect(queue).toEqual(expect.objectContaining({ paused: false }));
          await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
        });

        it("finishes the submodules a restart cut off, and does not take that for an interrupted script", async () => {
          const { script, settled, queue, sentTurns } = await restartDuringScript({
            async: false,
            beforeRestart: makeBackground,
            // The restart came while the checkout's submodules were being
            // initialized: the same phase a running script has, told apart by its mark.
            receiptWhileStopped: { phase: "setup_running", result: SUBMODULES_INITIALIZING },
          });
          expect(settled.phase).toBe("done");
          expect(settled.error).toBeNull();
          // Initialized again, not skipped as already prepared.
          expect(settled.stages.find((stage) => stage.id === "submodules")).toEqual(
            expect.objectContaining({ status: "done" }),
          );
          // The script had not run, so it runs now as on any first send.
          expect(scriptStage(settled)?.status).not.toBe("warning");
          await vi.waitFor(() => expect(fs.existsSync(script.again)).toBe(true), SLOW_WAIT);
          expect(queue).toEqual(expect.objectContaining({ paused: false }));
          await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
        });

        // A group without a checkout of its own keeps no receipt, so nothing
        // counts how often its script was run again: it is never rerun unasked.
        it("leaves a worktree group's background script alone after a restart, and says how to run it again", async () => {
          const { ws, script, settled, queue, sentTurns } = await restartDuringScript({
            plainGroup: true,
            async: false,
            beforeRestart: makeBackground,
          });
          expect(settled.phase).toBe("done");
          expect(scriptStage(settled)).toEqual(
            expect.objectContaining({ status: "warning", detail: "interrupted by a restart" }),
          );
          expect(fs.existsSync(script.again)).toBe(false);
          expect(queue).toEqual(expect.objectContaining({ paused: false }));
          await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
          // Nothing recorded this setup, so the rerun says so instead of
          // reporting a run that never happened.
          const rerun = await sendSetupAction(ws, WS_METHODS.worktreeSetupRerunScript, {
            threadId: "thread-restart",
          });
          expect(rerun.error?.message).toContain("keeps no record of its setup");
          expect(fs.existsSync(script.again)).toBe(false);
          expect(scriptStage(await readSetup(ws, "thread-restart"))?.status).toBe("warning");
        });

        it("asks before running a worktree group's script the agent waits for again", async () => {
          const { ws, script, settled, queue, sentTurns } = await restartDuringScript({
            plainGroup: true,
            async: false,
          });
          expect(settled.phase).toBe("failed");
          expect(settled.error).toContain("interrupted by a restart. Retry to run it again");
          expect(fs.existsSync(script.again)).toBe(false);
          expect(queue).toEqual(expect.objectContaining({ paused: true }));
          expect(sentTurns).toHaveLength(0);
          // Retry is the acknowledgement: the script runs, then the turn.
          const retried = await sendSetupAction(ws, WS_METHODS.worktreeSetupRetry, {
            threadId: "thread-restart",
          });
          expect(retried.error).toBeUndefined();
          const finished = await waitForSetup(
            ws,
            "thread-restart",
            (entry) => entry?.phase === "done" || entry?.phase === "failed",
          );
          expect(finished?.phase, JSON.stringify(finished)).toBe("done");
          expect(fs.existsSync(script.again)).toBe(true);
          await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
        });

        it("stops a rerun that hangs, and offers the script again", async () => {
          const { ws, script } = await restartDuringScript({
            agentStarted: true,
            hangsUntilReleased: true,
          });
          const rerun = await sendSetupAction(ws, WS_METHODS.worktreeSetupRerunScript, {
            threadId: "thread-restart",
          });
          expect(rerun.error).toBeUndefined();
          await waitForSetup(
            ws,
            "thread-restart",
            (entry) => scriptStage(entry)?.status === "running",
          );
          await vi.waitFor(
            () => expect(fs.readFileSync(script.first, "utf8")).toBe("11"),
            SLOW_WAIT,
          );
          // The agent has the worktree, so only the script is stopped.
          const stopped = await sendSetupAction(ws, WS_METHODS.worktreeSetupCancel, {
            threadId: "thread-restart",
          });
          expect(stopped.error).toBeUndefined();
          const after = await waitForSetup(
            ws,
            "thread-restart",
            (entry) => scriptStage(entry)?.status !== "running",
          );
          expect(after?.phase).toBe("done");
          expect(after?.agentStarted).toBe(true);
          expect(scriptStage(after)).toEqual(
            expect.objectContaining({
              status: "failed",
              detail: "The setup script was stopped before it finished.",
            }),
          );
          fs.writeFileSync(script.release, "1");
          const again = await sendSetupAction(ws, WS_METHODS.worktreeSetupRerunScript, {
            threadId: "thread-restart",
          });
          expect(again.error).toBeUndefined();
          const finished = await waitForSetup(
            ws,
            "thread-restart",
            (entry) => scriptStage(entry)?.status === "done",
          );
          expect(finished?.phase).toBe("done");
          expect(fs.existsSync(script.again)).toBe(true);
        });

        it("reports a background script that was cut off while the agent was already working", async () => {
          const { script, settled, queue, sentTurns } = await restartDuringScript({
            agentStarted: true,
          });
          expect(settled.phase).toBe("done");
          expect(settled.agentStarted).toBe(true);
          expect(scriptStage(settled)).toEqual(
            expect.objectContaining({ status: "warning", detail: "interrupted by a restart" }),
          );
          expect(fs.existsSync(script.again)).toBe(false);
          expect(queue).toEqual(expect.objectContaining({ paused: false }));
          // The turn the agent already had is not sent a second time.
          expect(sentTurns).toHaveLength(1);
        });

        it("reports a rerun that a restart cut off too, and offers it again", async () => {
          const { ws, script, restart } = await restartDuringScript({
            agentStarted: true,
            hangsUntilReleased: true,
          });
          const rerun = await sendSetupAction(ws, WS_METHODS.worktreeSetupRerunScript, {
            threadId: "thread-restart",
          });
          expect(rerun.error).toBeUndefined();
          await waitForSetup(
            ws,
            "thread-restart",
            (entry) => scriptStage(entry)?.status === "running",
          );
          await vi.waitFor(
            () => expect(fs.readFileSync(script.first, "utf8")).toBe("11"),
            SLOW_WAIT,
          );
          await new Promise((resolve) => setTimeout(resolve, 700));

          const after = await restart();
          const cutOff = await waitForSetup(
            after,
            "thread-restart",
            (entry) => scriptStage(entry)?.status !== "running",
          );
          // Not left spinning: the setup stays finished and the script can be asked for again.
          expect(cutOff?.phase).toBe("done");
          expect(scriptStage(cutOff)).toEqual(
            expect.objectContaining({ status: "warning", detail: "interrupted by a restart" }),
          );
          fs.writeFileSync(script.release, "1");
          const again = await sendSetupAction(after, WS_METHODS.worktreeSetupRerunScript, {
            threadId: "thread-restart",
          });
          expect(again.error).toBeUndefined();
          const finished = await waitForSetup(
            after,
            "thread-restart",
            (entry) => scriptStage(entry)?.status === "done",
          );
          expect(finished?.phase).toBe("done");
          expect(fs.existsSync(script.again)).toBe(true);
        });
      });

      it("waits out a repository another F5 window is using instead of failing the setup", async () => {
        const repo = makeGitRepo("t3code-ws-setup-busy-");
        const stateDir = makeTempDir("t3code-ws-setup-busy-state-");
        const sentTurns: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
        const ws = await startServer({ repo, stateDir, sentTurns });
        await createProject(ws, repo);
        const lock = await acquireInstanceLock(
          repositoryLockPath(path.dirname(stateDir), fs.realpathSync(path.join(repo, ".git"))),
        );
        try {
          // A generated branch name: reserving a chosen one needs the
          // repository before the send is even accepted.
          const send = firstSend({ repo, threadId: "thread-busy" });
          const { branch: _chosen, ...prepareWorktree } = send.command.bootstrap.prepareWorktree;
          const accepted = await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
            ...send,
            command: { ...send.command, bootstrap: { ...send.command.bootstrap, prepareWorktree } },
          });
          expect(accepted.error).toBeUndefined();
          // Longer than one attempt at the lock waits, shorter than all of them.
          await new Promise((resolve) => setTimeout(resolve, 900));
          lock.release();
          const settled = await waitForSetup(
            ws,
            "thread-busy",
            (entry) => entry !== null && entry.phase !== "running",
          );
          expect(settled?.error).toBeNull();
          expect(settled?.phase).toBe("done");
          await vi.waitFor(() => expect(sentTurns).toHaveLength(1), SLOW_WAIT);
        } finally {
          lock.release();
        }
      });
    });

    it("reports a first send whose thread was not created so the client can retry", async () => {
      const stateDir = makeTempDir("t3code-ws-first-send-rollback-");
      const repo = makeGitRepo("t3code-ws-first-send-rollback-repo-");
      h.server = await createTestServer({ cwd: repo, stateDir });
      const addr = h.server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const [ws] = await connectAndAwaitWelcome(port);
      connections.push(ws);
      const createdAt = new Date().toISOString();
      await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
        type: "project.create",
        commandId: "command-rollback-project",
        projectId: "project-rollback",
        title: "Rollback",
        workspaceRoot: repo,
        defaultModel: "gpt-5-codex",
        createdAt,
      });
      const response = await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
        submissionId: "submission-rollback",
        intent: "auto",
        command: {
          type: "thread.turn.start",
          commandId: "submission-rollback",
          threadId: "thread-rollback",
          message: { messageId: "message-rollback", role: "user", text: "Go.", attachments: [] },
          provider: "codex",
          assistantDeliveryMode: "streaming",
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            createThread: {
              // An unknown project makes thread creation fail before it commits.
              projectId: "project-missing",
              title: "New thread",
              model: "gpt-5-codex",
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt,
            },
          },
          createdAt,
        },
      });
      expect(response.error).toEqual(
        expect.objectContaining({ code: BOOTSTRAP_THREAD_NOT_CREATED_ERROR_CODE }),
      );
      const snapshot = (await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot))
        .result as OrchestrationReadModel;
      expect(snapshot.threads.some((entry) => entry.id === "thread-rollback")).toBe(false);
    });
  });

  it("rejects an invalid bootstrap attachment before creating the thread", async () => {
    const stateDir = makeTempDir("t3code-ws-bootstrap-invalid-attachment-");
    const workspaceRoot = makeTempDir("t3code-ws-bootstrap-invalid-attachment-workspace-");
    const dbPath = path.join(stateDir, "state.sqlite");
    const persistenceLayer = makeSqlitePersistenceLive(dbPath).pipe(
      Layer.provide(NodeServices.layer),
    );
    h.server = await createTestServer({ cwd: workspaceRoot, persistenceLayer, stateDir });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    const createdAt = new Date().toISOString();
    const projectId = "project-bootstrap-invalid-attachment";
    const threadId = "thread-bootstrap-invalid-attachment";

    expect(
      (
        await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
          type: "project.create",
          commandId: "command-bootstrap-invalid-attachment-project",
          projectId,
          title: "Bootstrap Invalid Attachment",
          workspaceRoot,
          defaultModel: "gpt-5-codex",
          createdAt,
        })
      ).error,
    ).toBeUndefined();

    const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.turn.start",
      commandId: "command-bootstrap-invalid-attachment-turn",
      threadId,
      message: {
        messageId: "message-bootstrap-invalid-attachment",
        role: "user",
        text: "Invalid image",
        attachments: [
          {
            type: "image",
            name: "invalid.png",
            mimeType: "image/png",
            sizeBytes: 5,
            dataUrl: "data:text/plain;base64,aGVsbG8=",
          },
        ],
      },
      assistantDeliveryMode: "streaming",
      runtimeMode: "full-access",
      interactionMode: "default",
      bootstrap: {
        createThread: {
          projectId,
          title: "New thread",
          model: "gpt-5-codex",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
        },
      },
      createdAt,
    });
    expect(response.error?.message).toContain("Invalid image attachment payload");

    const snapshotResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
    const snapshot = snapshotResponse.result as OrchestrationReadModel;
    expect(snapshot.threads.some((entry) => entry.id === threadId)).toBe(false);
    const database = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(database.prepare("SELECT COUNT(*) AS count FROM attachments").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
    const attachmentsDir = path.join(stateDir, "attachments");
    expect(
      fs.existsSync(attachmentsDir) ? fs.readdirSync(attachmentsDir, { recursive: true }) : [],
    ).toEqual([]);
  });

  it("cleans bootstrap attachments after a definitely rejected final dispatch", async () => {
    const stateDir = makeTempDir("t3code-ws-bootstrap-rejected-attachment-");
    const workspaceRoot = makeTempDir("t3code-ws-bootstrap-rejected-attachment-workspace-");
    const dbPath = path.join(stateDir, "state.sqlite");
    const persistenceLayer = makeSqlitePersistenceLive(dbPath).pipe(
      Layer.provide(NodeServices.layer),
    );
    h.server = await createTestServer({ cwd: workspaceRoot, persistenceLayer, stateDir });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    const createdAt = new Date().toISOString();
    const projectId = "project-bootstrap-rejected-attachment";
    const threadId = "thread-bootstrap-rejected-attachment";

    expect(
      (
        await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
          type: "project.create",
          commandId: "command-bootstrap-rejected-attachment-project",
          projectId,
          title: "Bootstrap Rejected Attachment",
          workspaceRoot,
          defaultModel: "gpt-5-codex",
          createdAt,
        })
      ).error,
    ).toBeUndefined();

    const response = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.turn.start",
      commandId: "command-bootstrap-rejected-attachment-turn",
      threadId,
      message: {
        messageId: "message-bootstrap-rejected-attachment",
        role: "user",
        text: "Reject after attachment persistence",
        attachments: [
          {
            type: "image",
            name: "rejected.png",
            mimeType: "image/png",
            sizeBytes: 5,
            dataUrl: "data:image/png;base64,aGVsbG8=",
          },
        ],
      },
      sourceProposedPlan: { threadId, planId: "missing-plan" },
      assistantDeliveryMode: "streaming",
      runtimeMode: "full-access",
      interactionMode: "default",
      bootstrap: {
        createThread: {
          projectId,
          title: "New thread",
          model: "gpt-5-codex",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
        },
      },
      createdAt,
    });
    expect(response.error?.message).toContain("does not exist");

    const snapshotResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
    const snapshot = snapshotResponse.result as OrchestrationReadModel;
    expect(
      snapshot.threads.some((entry) => entry.id === threadId && entry.deletedAt === null),
    ).toBe(false);
    const database = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(database.prepare("SELECT COUNT(*) AS count FROM attachments").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
    const attachmentFiles = fs
      .readdirSync(path.join(stateDir, "attachments"), { recursive: true })
      .map(String)
      .filter((entry) => entry.endsWith(".png"));
    expect(attachmentFiles).toEqual([]);
  });

  it("deduplicates concurrent attachment submissions without leaving losing ingress files", async () => {
    const stateDir = makeTempDir("t3code-ws-queue-attachment-replay-");
    const workspaceRoot = makeTempDir("t3code-ws-queue-attachment-workspace-");
    h.server = await createTestServer({ cwd: workspaceRoot, stateDir });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    const [secondWs] = await connectAndAwaitWelcome(port);
    connections.push(secondWs);
    const createdAt = new Date().toISOString();

    expect(
      (
        await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
          type: "project.create",
          commandId: "cmd-attachment-replay-project",
          projectId: "project-attachment-replay",
          title: "Attachment Replay",
          workspaceRoot,
          defaultModel: "gpt-5-codex",
          createdAt,
        })
      ).error,
    ).toBeUndefined();
    expect(
      (
        await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
          type: "thread.create",
          commandId: "cmd-attachment-replay-thread",
          threadId: "thread-attachment-replay",
          projectId: "project-attachment-replay",
          title: "Attachment Replay",
          model: "gpt-5-codex",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
        })
      ).error,
    ).toBeUndefined();

    const input = {
      submissionId: "submission-attachment-replay",
      intent: "queue-tail",
      command: {
        type: "thread.turn.start",
        commandId: "cmd-attachment-replay-turn",
        threadId: "thread-attachment-replay",
        message: {
          messageId: "message-attachment-replay-turn",
          role: "user",
          text: "image",
          attachments: [
            {
              type: "image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
              dataUrl: "data:image/png;base64,aGVsbG8=",
            },
          ],
        },
        assistantDeliveryMode: "streaming",
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt,
      },
    };
    const [first, second] = await Promise.all([
      sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, input),
      sendRequest(secondWs, WS_METHODS.nextTurnQueueSubmit, input),
    ]);
    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect(first.result).toEqual(expect.objectContaining({ disposition: "queued" }));
    expect(second.result).toEqual(expect.objectContaining({ disposition: "queued" }));

    const snapshotResponse = await sendRequest(ws, WS_METHODS.nextTurnQueueList, {
      threadId: "thread-attachment-replay",
    });
    const snapshot = snapshotResponse.result as {
      items: Array<{ command: { message: { attachments: Array<{ id: string }> } } }>;
    };
    expect(snapshot.items).toHaveLength(1);
    const attachmentId = snapshot.items[0]?.command.message.attachments[0]?.id;
    expect(attachmentId).toBeTruthy();
    const attachmentFiles = fs
      .readdirSync(path.join(stateDir, "attachments"), { recursive: true })
      .map(String)
      .filter((entry) => entry.endsWith(".png"));
    expect(attachmentFiles).toHaveLength(1);
    expect(attachmentFiles[0]).toContain(attachmentId);
  });

  it("keeps orchestration domain push behavior for provider runtime events", async () => {
    let targetedRefreshCalls = 0;
    const usageInstanceId = defaultInstanceIdForDriver(ProviderDriverKind.make("codex"));
    const usageRegistryLayer = Layer.effect(
      ProviderInstanceRegistry,
      Effect.gen(function* () {
        const capability = yield* makeAccountUsageCapability(
          {
            key: usageInstanceId,
            provider: "codex",
            providerInstanceId: usageInstanceId,
            displayName: "Codex",
            enabled: true,
            refreshState: "idle",
            sections: [emptyAccountSection("codex-limits")],
          },
          Effect.succeed([]),
          { identity: "test:codex" },
        );
        const instance = {
          instanceId: usageInstanceId,
          enabled: true,
          driverKind: ProviderDriverKind.make("codex"),
          continuationIdentity: {
            driverKind: ProviderDriverKind.make("codex"),
            continuationKey: usageInstanceId,
          },
          displayName: undefined,
          snapshot: {
            getSnapshot: Effect.succeed(defaultProviderSnapshots[0]!),
            refresh: Effect.succeed(defaultProviderSnapshots[0]!),
            streamChanges: Stream.empty,
          },
          adapter: {} as ProviderInstance["adapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
          accountUsage: {
            ...capability,
            refreshAccount: (permits) => {
              targetedRefreshCalls++;
              return capability.refreshAccount!(permits);
            },
          },
        } as ProviderInstance;
        return {
          getInstance: (id) => Effect.succeed(id === usageInstanceId ? instance : undefined),
          listInstances: Effect.succeed([instance]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.acquireRelease(PubSub.unbounded<void>(), PubSub.shutdown).pipe(
            Effect.flatMap(PubSub.subscribe),
          ),
        };
      }),
    );
    const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
    const emitRuntimeEvent = (event: ProviderRuntimeEvent) => {
      Effect.runSync(PubSub.publish(runtimeEventPubSub, event));
    };
    const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
    const providerService: ProviderServiceShape = {
      replaceSession: () => unsupported(),
      startSession: (threadId) =>
        Effect.succeed({
          provider: "codex",
          status: "ready",
          runtimeMode: "full-access",
          threadId,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      sendTurn: ({ threadId }) =>
        Effect.succeed({
          threadId,
          turnId: asTurnId("provider-turn-1"),
        }),
      interruptTurn: () => unsupported(),
      respondToRequest: () => unsupported(),
      respondToUserInput: () => unsupported(),
      respondToElicitation: () => unsupported(),
      stopSessionIf: () => Effect.succeed(false),
      stopSession: () => unsupported(),
      listStartingWorkspaces: () => Effect.succeed([]),
      listSessions: () => Effect.succeed([]),
      getSessionCapabilities: () => Effect.succeed(null),
      assertSessionAction: () => Effect.die(new Error("assertSessionAction is unused here")),
      getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" }),
      readThread: () => unsupported(),
      rollbackConversation: () => unsupported(),
      runOneOffPrompt: () => unsupported(),
      compactConversation: () => unsupported(),
      reloadMcpConfigForProject: () => unsupported(),
      streamEvents: Stream.fromPubSub(runtimeEventPubSub),
    };
    const providerLayer = Layer.succeed(ProviderService, providerService);

    const usageStateDir = makeTempDir("t3code-ws-usage-recovery-");
    const usageDbPath = path.join(usageStateDir, "state.sqlite");
    h.server = await createTestServer({
      cwd: "/test",
      providerLayer,
      providerInstanceRegistryLayer: usageRegistryLayer,
      stateDir: usageStateDir,
      persistenceLayer: makeSqlitePersistenceLive(usageDbPath).pipe(
        Layer.provide(NodeServices.layer),
      ),
    });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const workspaceRoot = makeTempDir("t3code-ws-project-");
    const createdAt = new Date().toISOString();
    const createProjectResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-ws-project-create",
      projectId: "project-1",
      title: "WS Project",
      workspaceRoot,
      defaultModel: "gpt-5-codex",
      createdAt,
    });
    expect(createProjectResponse.error).toBeUndefined();
    const createThreadResponse = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "thread.create",
      commandId: "cmd-ws-runtime-thread-create",
      threadId: "thread-1",
      projectId: "project-1",
      title: "Thread 1",
      model: "gpt-5-codex",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt,
    });
    expect(createThreadResponse.error).toBeUndefined();

    const startTurnResponse = await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
      submissionId: "submission-ws-runtime-turn-start",
      intent: "auto",
      command: {
        type: "thread.turn.start",
        commandId: "cmd-ws-runtime-turn-start",
        threadId: "thread-1",
        message: {
          messageId: "msg-ws-runtime-1",
          role: "user",
          text: "hello",
          attachments: [],
        },
        assistantDeliveryMode: "streaming",
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt,
      },
    });
    expect(startTurnResponse.error).toBeUndefined();

    await waitForPush(ws, ORCHESTRATION_WS_CHANNELS.domainEvent, (push) => {
      const event = push.data as { type?: string };
      return event.type === "thread.session-set";
    });

    emitRuntimeEvent({
      type: "content.delta",
      eventId: asEventId("evt-ws-runtime-message-delta"),
      provider: "codex",
      threadId: asThreadId("thread-1"),
      createdAt: new Date().toISOString(),
      turnId: asTurnId("turn-1"),
      itemId: asProviderItemId("item-1"),
      payload: {
        streamKind: "assistant_text",
        delta: "hello from runtime",
      },
    } as unknown as ProviderRuntimeEvent);

    const domainPush = await waitForPush(ws, ORCHESTRATION_WS_CHANNELS.domainEvent, (push) => {
      const event = push.data as { type?: string; payload?: { messageId?: string; text?: string } };
      return (
        event.type === "thread.message-sent" && event.payload?.messageId === "assistant:item-1"
      );
    });

    const domainEvent = domainPush.data as {
      type: string;
      payload: { messageId: string; text: string };
    };
    expect(domainEvent.type).toBe("thread.message-sent");
    expect(domainEvent.payload.messageId).toBe("assistant:item-1");
    expect(domainEvent.payload.text).toBe("hello from runtime");

    // Exercise both optional consumers through the production runtime layer,
    // rather than supplying UsageService directly to isolated test layers.
    emitRuntimeEvent({
      type: "runtime.error",
      eventId: asEventId("evt-usage-composition"),
      provider: "codex",
      providerInstanceId: usageInstanceId,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("provider-turn-1"),
      createdAt: new Date().toISOString(),
      payload: {
        message: "Usage limit reached",
        usageLimit: { windows: [], resetsAt: null, resetSource: null, evidence: "typed" },
      },
    });
    await vi.waitFor(() => expect(targetedRefreshCalls).toBeGreaterThan(0));
    const refreshCallsBeforeRoute = targetedRefreshCalls;
    const refreshed = await sendRequest(ws, WS_METHODS.nextTurnQueueRefreshUsageLimitResume, {
      threadId: "thread-1",
      expectedLimitKey: `instance:${usageInstanceId}:turn:provider-turn-1`,
    });
    expect(refreshed.error).toBeUndefined();
    expect(targetedRefreshCalls).toBeGreaterThan(refreshCallsBeforeRoute);

    emitRuntimeEvent({
      type: "turn.completed",
      eventId: asEventId("evt-usage-terminal"),
      provider: "codex",
      providerInstanceId: usageInstanceId,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("provider-turn-1"),
      createdAt: new Date().toISOString(),
      payload: {
        state: "failed",
        errorMessage: "Usage limit reached",
        usageLimit: {
          windows: [],
          resetsAt: null,
          resetSource: null,
          evidence: "typed",
        },
      },
    });
    await vi.waitFor(async () => {
      const model = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
      const thread = (model.result as OrchestrationReadModel).threads.find(
        (entry) => entry.id === "thread-1",
      );
      expect(thread?.session?.activeTurnId).toBeNull();
      expect(thread?.session?.usageLimit?.turnId).toBe("provider-turn-1");
    });
    const stale = await sendRequest(ws, WS_METHODS.nextTurnQueueScheduleUsageLimitResume, {
      threadId: "thread-1",
      expectedLimitKey: "instance:other:turn:old",
      notBefore: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(stale.error?.message).toMatch(/changed|stale/i);
    const scheduled = await sendRequest(ws, WS_METHODS.nextTurnQueueScheduleUsageLimitResume, {
      threadId: "thread-1",
      expectedLimitKey: `instance:${usageInstanceId}:turn:provider-turn-1`,
      notBefore: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(scheduled.error).toBeUndefined();
    const scheduledSnapshot = scheduled.result as {
      revision: number;
      items: Array<{ itemId: string; scheduleReason?: string }>;
    };
    const recoveryItem = scheduledSnapshot.items.find(
      (item) => item.scheduleReason === "usage_limit_reset",
    )!;
    // Hold the durable row in the acceptance state to exercise the route's
    // typed race result without sending a real provider turn.
    const usageDb = new DatabaseSync(usageDbPath);
    try {
      usageDb
        .prepare("UPDATE next_turn_queue SET status = 'dispatching' WHERE item_id = ?")
        .run(recoveryItem.itemId);
      const cancelSending = await sendRequest(ws, WS_METHODS.nextTurnQueueCancelUsageLimitResume, {
        threadId: "thread-1",
        itemId: recoveryItem.itemId,
        expectedRevision: scheduledSnapshot.revision,
      });
      expect(cancelSending.error).toBeUndefined();
      expect(cancelSending.result).toEqual(expect.objectContaining({ kind: "already_sending" }));
    } finally {
      usageDb
        .prepare("UPDATE next_turn_queue SET status = 'queued' WHERE item_id = ?")
        .run(recoveryItem.itemId);
      usageDb.close();
    }
    const command = (id: string) => ({
      type: "thread.turn.start",
      commandId: `cmd-${id}`,
      threadId: "thread-1",
      message: { messageId: `msg-${id}`, role: "user", text: "follow up", attachments: [] },
      assistantDeliveryMode: "streaming",
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: new Date().toISOString(),
    });
    const tail = await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
      submissionId: "usage-tail",
      intent: "queue-tail",
      command: command("usage-tail"),
    });
    expect(tail.error).toBeUndefined();
    const queueAfterTail = await sendRequest(ws, WS_METHODS.nextTurnQueueList, {
      threadId: "thread-1",
    });
    expect(
      (queueAfterTail.result as { items: Array<{ scheduleReason?: string }> }).items.some(
        (item) => item.scheduleReason === "usage_limit_reset",
      ),
    ).toBe(true);
    const immediate = await sendRequest(ws, WS_METHODS.nextTurnQueueSubmit, {
      submissionId: "usage-immediate",
      intent: "auto",
      command: command("usage-immediate"),
    });
    expect(immediate.error).toBeUndefined();
    const queueAfterImmediate = await sendRequest(ws, WS_METHODS.nextTurnQueueList, {
      threadId: "thread-1",
    });
    expect(
      (queueAfterImmediate.result as { items: Array<{ scheduleReason?: string }> }).items.some(
        (item) => item.scheduleReason === "usage_limit_reset",
      ),
    ).toBe(false);
  });

  it.each([false, true])(
    "native fork preserves its workspace contract (side chat: %s)",
    async (sideChat) => {
      const workspaceRoot = makeTempDir("f5-native-fork-repo-");
      const stateDir = makeTempDir("f5-native-fork-state-");
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", workspaceRoot, ...args], { encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "initial",
      );
      git("branch", "t3code");
      let nativeForks = 0;
      const nativeOperations: NonNullable<ProviderServiceShape["nativeOperations"]> = {
        list: () => Effect.succeed([]),
        inspect: () => unsupportedProviderCall(),
        resolve: () => unsupportedProviderCall(),
        execute: () => unsupportedProviderCall(),
        executeWithApply: (input, apply, prepare) =>
          Effect.gen(function* () {
            nativeForks++;
            if (prepare) yield* prepare;
            yield* apply({ resumeCursor: { nativeThreadId: "forked-native-session" } });
            const now = new Date().toISOString();
            return { ...input, state: "completed" as const, createdAt: now, updatedAt: now };
          }),
      };
      h.server = await createTestServer({
        cwd: workspaceRoot,
        stateDir,
        persistenceLayer: makeSqlitePersistenceLive(path.join(stateDir, "state.sqlite")).pipe(
          Layer.provide(NodeServices.layer),
        ),
        providerLayer: Layer.succeed(ProviderService, {
          ...defaultProviderService,
          nativeOperations,
        }),
      });
      const address = h.server.address();
      const [ws] = await connectAndAwaitWelcome(
        typeof address === "object" && address !== null ? address.port : 0,
      );
      connections.push(ws);
      const now = new Date().toISOString();
      const project = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
        type: "project.create",
        commandId: "fork-project-create",
        projectId: "fork-project",
        title: "Fork",
        workspaceRoot,
        createdAt: now,
      });
      expect(project.error).toBeUndefined();
      const source = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
        type: "thread.create",
        commandId: "fork-source-create",
        threadId: "fork-source",
        projectId: "fork-project",
        title: "Source",
        model: "gpt-5-codex",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "main",
        worktreePath: null,
        createdAt: now,
      });
      expect(source.error).toBeUndefined();
      const database = new DatabaseSync(path.join(stateDir, "state.sqlite"));
      try {
        database
          .prepare(
            "INSERT INTO provider_session_runtime (thread_id, project_id, provider_name, provider_instance_id, adapter_key, runtime_mode, status, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            "fork-source",
            "fork-project",
            "codex",
            "codex",
            "codex",
            "full-access",
            "stopped",
            now,
          );
        const operationId = "abcdef12-1234-4234-8234-123456789abc";
        const response = await sendRequest(ws, NATIVE_OPERATION_WS_METHODS.fork, {
          threadId: "fork-source",
          operationId,
          generation: 1,
          sideChat,
        });
        expect(response.error).toBeUndefined();
        expect(response.result).toMatchObject({ state: "completed" });
        expect(nativeForks).toBe(sideChat ? 0 : 1);
        const snapshot = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
        const fork = (snapshot.result as OrchestrationReadModel).threads.find(
          (thread) => thread.id === `fork-${operationId}`,
        );
        expect(fork?.branch).toBe(
          sideChat ? "main" : `f5/wip/source-${stableShortHash(operationId)}`,
        );
        expect(fork?.sideChatOf).toBe(sideChat ? "fork-source" : undefined);
        expect(fork?.worktreePath).toEqual(sideChat ? null : expect.any(String));
        expect(
          execFileSync(
            "git",
            ["-C", fork!.worktreePath ?? workspaceRoot, "branch", "--show-current"],
            {
              encoding: "utf8",
            },
          ).trim(),
        ).toBe(fork?.branch);
        const binding = database
          .prepare("SELECT runtime_payload_json FROM provider_session_runtime WHERE thread_id = ?")
          .get(fork!.id);
        if (sideChat) {
          expect(binding).toBeUndefined();
          const pending = database
            .prepare("SELECT pending_json FROM provider_handoff_state WHERE thread_id = ?")
            .get(fork!.id);
          expect(JSON.parse(String(pending?.pending_json))).toMatchObject({
            targetInstanceId: "codex",
            sourceContext: { effectiveMode: "full", messages: [] },
          });
        } else
          expect(JSON.parse(String(binding?.runtime_payload_json))).toMatchObject({
            cwd: fork!.worktreePath,
          });
      } finally {
        database.close();
      }
    },
    60_000,
  );
});
