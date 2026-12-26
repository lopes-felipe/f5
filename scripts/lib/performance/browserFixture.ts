import {
  ProjectId,
  type OrchestrationLatestTurn,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { fixture, messageFixture } from "./fixtures.ts";

export const LARGE_THREAD = "perf-large";
export const SMALL_THREAD = "perf-small";
export const STREAM_THREADS = Array.from(
  { length: fixture.streaming.threads },
  (_, i) => `perf-stream-${i}`,
);
export const IMAGE_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9X8AAAAASUVORK5CYII=",
  "base64",
);

/** Wire fixtures shared unchanged by the pinned baseline and candidate builds. */
export function createBrowserFixture(protocolVersion = 1, sidebarBatch?: "replay" | "churn") {
  const time = fixture.epoch;
  const messages = (count: number, prefix = "perf-message") =>
    Array.from({ length: count }, (_, i) => {
      const data = messageFixture(i);
      return {
        id: `${prefix}-${i}`,
        role: data.role,
        text: data.text,
        turnId: null as string | null,
        streaming: false,
        createdAt: data.createdAt,
        updatedAt: data.createdAt,
        attachments: data.attachment
          ? [
              {
                type: "image",
                id: data.attachment,
                name: data.attachment,
                mimeType: "image/png",
                sizeBytes: IMAGE_BYTES.length,
              },
            ]
          : [],
      };
    });
  const thread = (id: string, title: string, count: number, prefix: string) => ({
    id,
    projectId: "perf-project",
    title,
    model: "gpt-5",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: "main",
    worktreePath: null,
    latestTurn: null as OrchestrationLatestTurn | null,
    archivedAt: null,
    createdAt: time,
    lastInteractionAt: time,
    updatedAt: time,
    deletedAt: null,
    messages: messages(count, prefix),
    activities: [] as OrchestrationThreadActivity[],
    proposedPlans: [],
    tasks: [],
    tasksTurnId: null,
    tasksUpdatedAt: null,
    compaction: null,
    checkpoints: [],
    session: {
      threadId: id,
      status: "ready",
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: null as string | null,
      lastError: null as string | null,
      updatedAt: time,
    },
  });
  const threads = [
    thread(LARGE_THREAD, "Performance large thread", fixture.chat.messages, "perf-message"),
    thread(SMALL_THREAD, "Performance small thread", 20, "perf-small-message"),
    ...STREAM_THREADS.map((id) => thread(id, id, 2, `${id}-message`)),
  ];
  const sidebar = sidebarBatch
    ? Array.from({ length: 1000 - threads.length }, (_, index) =>
        thread("perf-sidebar-" + index, "Performance sidebar " + index, 0, ""),
      )
    : [];
  threads.push(...sidebar);
  const paginatedThreads = new Set<string>();
  const commands = Array.from(
    { length: fixture.chat.messages / fixture.chat.toolEvery },
    (_, i) => {
      const index = i * fixture.chat.toolEvery;
      const createdAt = messageFixture(index).createdAt;
      return {
        id: `perf-command-${i}`,
        threadId: LARGE_THREAD,
        turnId: `perf-turn-${i}`,
        providerItemId: null,
        command: `cat output-${i}.txt`,
        title: null,
        status: "completed",
        detail: null,
        exitCode: 0,
        output: "x".repeat(fixture.chat.toolBytes),
        outputTruncated: false,
        startedAt: createdAt,
        completedAt: createdAt,
        updatedAt: createdAt,
        startedSequence: i + 1,
        lastUpdatedSequence: i + 1,
      };
    },
  );
  let sequence = 100;
  let streamingFrame = 0;
  const snapshot = () => ({
    snapshotSequence: sequence,
    projects: [
      {
        id: "perf-project",
        title: "Performance fixture",
        workspaceRoot: "/fixture",
        defaultModel: "gpt-5",
        scripts: [],
        memories: [],
        createdAt: time,
        updatedAt: time,
        deletedAt: null,
      },
    ],
    threads: threads.map((t) => ({ ...t, messages: [] })),
    planningWorkflows: [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
    updatedAt: time,
  });
  const details = (id: string) => {
    const t = threads.find((t) => t.id === id);
    if (!t) throw new Error(`Unknown fixture thread ${id}`);
    const selected = paginatedThreads.has(id) ? t.messages.slice(-40) : t.messages;
    return {
      threadId: id,
      messages: selected,
      checkpoints: [],
      activities: [],
      commandExecutions: id === LARGE_THREAD ? commands : [],
      tasks: [],
      tasksTurnId: null,
      tasksUpdatedAt: null,
      sessionNotes: null,
      threadReferences: [],
      hasOlderMessages: selected.length < t.messages.length,
      hasOlderCheckpoints: false,
      hasOlderCommandExecutions: false,
      oldestLoadedMessageCursor: selected[0]
        ? {
            createdAt: selected[0]!.createdAt,
            messageId: selected[0]!.id,
          }
        : null,
      oldestLoadedCheckpointTurnCount: null,
      oldestLoadedCommandExecutionCursor: null,
      detailSequence: sequence,
    };
  };
  const serverConfig = {
    cwd: "/fixture",
    keybindingsConfigPath: "/fixture/keybindings.json",
    keybindings: [],
    customKeybindings: [],
    issues: [],
    availableEditors: [],
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: time,
        models: [],
        slashCommands: [],
        skills: [],
      },
    ],
  };
  const unknownMethods = new Set<string>();
  return {
    threads,
    commands,
    unknownMethods,
    nextSequence: () => ++sequence,
    addHistoryThread() {
      const id = "perf-history";
      if (!paginatedThreads.has(id)) {
        paginatedThreads.add(id);
        threads.push(thread(id, id, 1000, "perf-history-message"));
        sequence++;
      }
    },
    welcome: {
      backendIncarnation: "performance-fixture",
      cwd: "/fixture",
      projectName: "Performance fixture",
      bootstrapProjectId: "perf-project",
      bootstrapThreadId: SMALL_THREAD,
      bootstrap: {
        protocolVersion,
        capabilities: ["image-attachments", "composer-redesign"],
        uploadLimits: { attachments: { enabled: false, maxFileBytes: 0 } },
        sendLimits: {
          maxInputChars: 120000,
          maxImagesPerTurn: 8,
          maxImageBytes: 10485760,
          maxImageDataUrlChars: 14000000,
        },
      },
    },
    rpc(body: Record<string, unknown>): unknown {
      const id = typeof body.threadId === "string" ? body.threadId : SMALL_THREAD;
      switch (body._tag) {
        case "server.probe":
          return { ok: true };
        case "server.reportClientDiagnostics":
          return null;
        case "orchestration.getLatestSequence":
          return { latestSequence: sequence, backendIncarnation: "performance-fixture" };
        case "orchestration.getRewindDrafts":
          return { threadId: id, drafts: [] };
        case "worktreeSetup.subscribe":
          return { snapshot: null, generation: 0, sequence: 0 };
        case "projects.cloneList":
          return [];
        case "projects.listRepositories":
          return [];
        case "worktrees.list":
          return { projects: [] };
        case "upstreamPorts.listProjects":
          return { projects: [] };
        case "scheduledTasks.list":
          return { revision: 0, tasks: [] };
        case "scheduledTasks.claimNotifications":
          return { notifications: [], leaseExpiresAt: time };
        case "usage.getThreadTurns":
          return { turns: [], firstTurnId: null, earlierTurnCount: 0 };
        case "usage.getAccounts":
          return [];
        case "mcp.getHubStatus":
          return { servers: [] };
        case "worktrees.getTransition":
          return null;
        case "worktrees.threadState":
          return { kind: "ready", location: "projectFolder", path: "/fixture", branch: "main" };
        case "server.getProjectSettings":
          return resolveProjectSettings({
            projectId: ProjectId.makeUnsafe(String(body.projectId)),
          });
        case "server.getConfig":
          return serverConfig;
        case "agents.getSnapshot":
          return { entries: [], generatedAt: time };
        case "nextTurnQueue.summary":
          return { threads: [] };
        case "nextTurnQueue.list":
          return {
            threadId: id,
            items: [],
            revision: 0,
            paused: false,
            blockedKind: null,
            reasonCode: null,
            reasonDetail: null,
            maxItems: 20,
            quarantinedCount: 0,
          };
        case "storage.getDiskSpace":
          return {
            level: "ok",
            checkedAt: time,
            lowThresholdBytes: 0,
            criticalThresholdBytes: 0,
            volumes: [],
            reclaimable: [],
          };
        case "nativeOperation.list":
          return [];
        case "nativeOperation.historyRecovery":
          return null;
        case "nativeOperation.markRead":
          return null;
        case "terminal.close":
          return null;
        case "prHub.getThreadLinks":
          return [];
        case "pullRequestWatches.list":
          return [];
        case "orchestration.getSnapshot":
          return snapshot();
        case "orchestration.getStartupSnapshot":
          return {
            snapshot: snapshot(),
            threadTailDetails:
              typeof body.detailThreadId === "string" ? details(body.detailThreadId) : null,
          };
        case "orchestration.getThreadTailDetails":
          return details(id);
        case "orchestration.getThreadDetails":
          return details(id);
        case "orchestration.getThreadHistoryPage": {
          const t = threads.find((thread) => thread.id === id);
          if (!t) throw new Error(`Unknown fixture thread ${id}`);
          const cursor = body.beforeMessageCursor as { messageId?: string } | null;
          const index = cursor
            ? t.messages.findIndex((message) => message.id === cursor.messageId)
            : -1;
          const end = index < 0 ? t.messages.length : index;
          const start = Math.max(0, end - 40);
          const messages = t.messages.slice(start, end);
          return {
            ...details(id),
            messages,
            hasOlderMessages: start > 0,
            oldestLoadedMessageCursor: messages[0]
              ? { createdAt: messages[0].createdAt, messageId: messages[0].id }
              : null,
          };
        }
        case "orchestration.getThreadCommandExecutions":
          return {
            threadId: id,
            executions: id === LARGE_THREAD ? commands : [],
            latestSequence: sequence,
            isFullSync: true,
          };
        case "orchestration.getThreadCommandExecution":
          return {
            commandExecution: commands.find((c) => c.id === body.commandExecutionId) ?? null,
          };
        case "orchestration.getThreadFileChanges":
          return { threadId: id, fileChanges: [], latestSequence: sequence, isFullSync: true };
        case "prHub.getOverview":
          return {
            status: "ok",
            viewerLogin: null,
            host: "github.com",
            counts: { needs_you: 0 },
            coverage: [],
            revision: "0",
            lastPolledAt: null,
          };
        case "git.listBranches":
          return {
            isRepo: true,
            hasOriginRemote: true,
            branches: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
          };
        case "git.status":
          return {
            branch: "main",
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
            hasUpstream: true,
            aheadCount: 0,
            behindCount: 0,
            pr: null,
          };
        case "projects.listEntries":
        case "projects.searchEntries":
          return { entries: [], truncated: false, totalEntries: 0 };
        default:
          unknownMethods.add(String(body._tag));
          return {};
      }
    },
    /** Stream real deltas, periodically replacing the same message to bound the soak input. */
    nextEvents() {
      streamingFrame++;
      const replace = streamingFrame % 20 === 1;
      const streamEvents = STREAM_THREADS.map((id) => {
        const t = threads.find((t) => t.id === id)!;
        const current = t.messages[1]!;
        sequence++;
        const text = `Streaming frame ${String(sequence).padStart(9, "0")}\n\n\`\`\`ts\nconst value = ${sequence % 1000};\n\`\`\``;
        const delta = replace ? text : `\n\n${text}`;
        t.messages[1] = {
          ...current,
          text: replace ? text : current.text + delta,
          streaming: !replace,
        };
        return {
          sequence,
          eventId: `perf-event-${sequence}`,
          aggregateKind: "thread",
          aggregateId: id,
          occurredAt: time,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.message-sent" as const,
          payload: {
            threadId: id,
            messageId: current.id,
            role: "assistant",
            text: delta,
            turnId: null,
            streaming: !replace,
            createdAt: current.createdAt,
            updatedAt: time,
          },
        };
      });
      const event = <T extends string, P extends Record<string, unknown>>(
        id: string,
        type: T,
        payload: P,
      ) => ({
        sequence: ++sequence,
        eventId: "perf-event-" + sequence,
        aggregateKind: "thread",
        aggregateId: id,
        occurredAt: time,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type,
        payload,
      });
      if (sidebarBatch === "replay") {
        const events = [...streamEvents];
        for (let index = 0; index < 32; index++) {
          const { id } = sidebar[(streamingFrame * 32 + index) % sidebar.length]!;
          events.push(
            event(id, "thread.message-sent", {
              threadId: id,
              messageId: id + "-summary",
              role: "assistant",
              text: "Fixture replay",
              turnId: null,
              streaming: false,
              createdAt: time,
              updatedAt: time,
            }),
          );
        }
        return events;
      } else if (sidebarBatch === "churn") {
        const events: Array<
          | (typeof streamEvents)[number]
          | ReturnType<typeof event<"thread.created" | "thread.deleted", Record<string, unknown>>>
        > = [...streamEvents];
        for (let index = 0; index < 4; index++) {
          const id = "perf-ephemeral-" + streamingFrame + "-" + index;
          events.push(
            event(id, "thread.created", {
              threadId: id,
              projectId: "perf-project",
              title: "Ephemeral fixture",
              model: "gpt-5",
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "main",
              worktreePath: null,
              createdAt: time,
              updatedAt: time,
            }),
          );
          events.push(event(id, "thread.deleted", { threadId: id, deletedAt: time }));
        }
        return events;
      }
      return streamEvents;
    },
  };
}
