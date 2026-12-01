import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ORCHESTRATION_WS_CHANNELS,
  ORCHESTRATION_WS_METHODS,
  OrchestrationGetStartupSnapshotResult,
  WS_CHANNELS,
  WS_METHODS,
  type OrchestrationEvent,
  type RemoteEnvironmentView,
} from "@t3tools/contracts";
import { Schema } from "effect";
import { applyDomainEvent, createDomainEventBatch } from "./applyDomainEvent";
import { createOrchestrationEventRouter } from "./orchestration/eventRouter";
import { syncStartupSnapshot, updateEnvironment, useStore } from "./store";
import { WsTransport } from "./wsTransport";
import type { Thread } from "./types";
import { useTerminalStateStore } from "./terminalStateStore";
import { useNextTurnQueueStore } from "./nextTurnQueueStore";

type Entry = {
  ready: Promise<WsTransport>;
  transport?: WsTransport;
  release?: ReturnType<typeof setTimeout>;
  users: number;
  dispose?: () => void;
};
const entries = new Map<string, Entry>();
const records = new Map<string, RemoteEnvironmentView>();

export function observeEnvironmentRows(rows: readonly RemoteEnvironmentView[]) {
  const removed = [...records.keys()].filter((id) => !rows.some((row) => row.id === id));
  records.clear();
  for (const row of rows) records.set(row.id, row);
  for (const id of removed) {
    disposeEnvironment(id);
    useStore.setState((state) => ({
      projects: state.projects.filter((row) => row.environmentId !== id),
      threads: state.threads.filter((row) => row.environmentId !== id),
    }));
  }
  for (const row of rows) {
    if (row.status !== "connected" && row.status !== "connecting" && row.status !== "installing")
      disposeEnvironment(row.id);
    if (!entries.get(row.id)?.transport && row.index) {
      const { index } = row;
      useStore.setState((state) =>
        updateEnvironment(state, row.id, (scoped) => ({
          ...scoped,
          projects: index.projects.map((project) => ({
            ...project,
            offlineAt: index.updatedAt,
            model: "",
            expanded: true,
            scripts: [],
            memories: [],
          })),
          threads: index.threads.map(
            (thread): Thread => ({
              id: thread.id,
              projectId: thread.projectId,
              title: thread.title,
              model: "",
              runtimeMode: DEFAULT_RUNTIME_MODE,
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              codexThreadId: null,
              session: null,
              messages: [],
              commandExecutions: [],
              proposedPlans: [],
              error: null,
              createdAt: thread.updatedAt,
              archivedAt: null,
              lastInteractionAt: thread.updatedAt,
              estimatedContextTokens: null,
              estimatedThinkingTokens: null,
              modelContextWindowTokens: null,
              latestTurn: null,
              branch: null,
              worktreePath: null,
              turnDiffSummaries: [],
              activities: [],
              detailsLoaded: false,
              tasks: [],
              tasksTurnId: null,
              tasksUpdatedAt: null,
              offlineAt: index.updatedAt,
              offlineTurnActive: thread.active,
            }),
          ),
        })),
      );
    }
  }
}

function disposeEnvironment(id: string) {
  const entry = entries.get(id);
  if (!entry) return;
  entries.delete(id);
  clearTimeout(entry.release);
  entry.dispose?.();
}

export function resetEnvironmentConnections() {
  for (const id of entries.keys()) disposeEnvironment(id);
  records.clear();
}

export function getEnvironmentName(id: string) {
  return records.get(id)?.name ?? "Remote host";
}

function applyEvents(id: string, events: readonly OrchestrationEvent[]) {
  useStore.setState((state) => {
    const foreignThreads = new Set<string>(
      state.threads.filter((thread) => thread.environmentId !== id).map((thread) => thread.id),
    );
    const foreignProjects = new Set<string>(
      state.projects.filter((project) => project.environmentId !== id).map((project) => project.id),
    );
    return updateEnvironment(state, id, (scoped) => {
      const batch = createDomainEventBatch();
      let next = scoped;
      for (const event of events) {
        if (event.sequence <= next.lastAppliedSequence) continue;
        const payload = event.payload as { threadId?: string; projectId?: string };
        if (
          (payload.threadId && foreignThreads.has(payload.threadId)) ||
          (payload.projectId && foreignProjects.has(payload.projectId))
        ) {
          next = { ...next, lastAppliedSequence: event.sequence };
          continue;
        }
        next = { ...applyDomainEvent(next, event, batch), lastAppliedSequence: event.sequence };
      }
      return next;
    });
  });
}

export function ensureEnvironmentConnection(id: string, local: WsTransport): Promise<WsTransport> {
  const existing = entries.get(id);
  if (existing) return existing.ready;
  const entry: Entry = {
    users: 0,
    ready: Promise.resolve().then(async () => {
      if (records.get(id)?.status !== "connected") {
        const rows = await local.request<readonly RemoteEnvironmentView[]>(
          WS_METHODS.environmentsConnect,
          { id },
        );
        const row = rows.find((item) => item.id === id);
        if (row?.status !== "connected")
          throw new Error(row?.reason ?? "Remote environment is disconnected.");
      }
      if (entries.get(id) !== entry) throw new Error("Remote connection was cancelled.");
      return new Promise<WsTransport>((resolve, reject) => {
        const transport = new WsTransport(undefined, { id });
        entry.transport = transport;
        const timer = setTimeout(() => {
          reject(new Error("The remote environment did not synchronize."));
          disposeEnvironment(id);
        }, 30_000);
        const router = createOrchestrationEventRouter({
          api: {
            readSnapshot: async () => {
              const raw = await transport.request(ORCHESTRATION_WS_METHODS.getStartupSnapshot);
              const { snapshot } = Schema.decodeUnknownSync(OrchestrationGetStartupSnapshotResult)(
                raw,
              );
              return {
                sequence: snapshot.snapshotSequence,
                provisional: false,
                merge: () => {
                  useStore.setState((state) => {
                    const prior = state.environmentSnapshots?.[id] ?? 0;
                    const next = updateEnvironment(state, id, (scoped) =>
                      syncStartupSnapshot(
                        {
                          ...scoped,
                          threads: scoped.threads
                            .filter((thread) => !thread.offlineAt)
                            .map((thread) => ({ ...thread, detailsLoaded: false })),
                          detailCoverageByThreadId: new Map(),
                          detailEventBufferByThreadId: new Map(),
                        },
                        snapshot,
                      ),
                    );
                    return {
                      ...next,
                      environmentSnapshots: { ...state.environmentSnapshots, [id]: prior + 1 },
                    };
                  });
                },
                finish: async () => {},
              };
            },
          },
          actions: {
            applyBatch: (events) => applyEvents(id, events),
            applyEvent: (event) => applyEvents(id, [event]),
            onGap: () => {},
            onResynchronizing: () => {},
            onSynchronized: () => {
              clearTimeout(timer);
              transport.markEnvironmentSynchronized();
              resolve(transport);
            },
            onRecoveryError: () => {},
            repairThreads: () => {},
            logPoison: () => {},
          },
          scheduler: {
            raf: (callback) => window.requestAnimationFrame(callback),
            cancelRaf: (frame) => window.cancelAnimationFrame(frame),
            setTimeout: (callback, timeout) => window.setTimeout(callback, timeout),
            clearTimeout: (timeout) => window.clearTimeout(timeout),
            queueMicrotask,
          },
          now: () => performance.now(),
        });
        transport.subscribe(ORCHESTRATION_WS_CHANNELS.domainEvent, (message) =>
          router.receive(message.data),
        );
        transport.subscribe(WS_CHANNELS.terminalEvent, (message) => {
          if (
            useStore
              .getState()
              .threads.some(
                (thread) => thread.id === message.data.threadId && thread.environmentId === id,
              )
          )
            useTerminalStateStore.getState().applyTerminalEvent(message.data);
        });
        transport.subscribe(WS_CHANNELS.nextTurnQueueUpdated, (message) => {
          if (
            useStore
              .getState()
              .threads.some(
                (thread) => thread.id === message.data.threadId && thread.environmentId === id,
              )
          )
            useNextTurnQueueStore.getState().applySnapshot(message.data);
        });
        transport.subscribe(WS_CHANNELS.serverWelcome, () => {
          router.resetStream();
          useStore.setState((state) => ({
            environmentSequences: { ...state.environmentSequences, [id]: 0 },
          }));
          void router.syncSnapshot();
        });
        entry.dispose = () => {
          clearTimeout(timer);
          reject(new Error("Remote connection closed."));
          router.dispose();
          transport.dispose();
        };
      });
    }),
  };
  entries.set(id, entry);
  void entry.ready.catch(() => {
    if (entries.get(id) === entry) disposeEnvironment(id);
  });
  return entry.ready;
}

export function retainEnvironment(id: string, local: WsTransport) {
  const ready = ensureEnvironmentConnection(id, local);
  const entry = entries.get(id)!;
  clearTimeout(entry.release);
  entry.users++;
  return {
    ready,
    release: () => {
      entry.users = Math.max(0, entry.users - 1);
      if (entry.users === 0 && entries.get(id) === entry)
        entry.release = setTimeout(() => disposeEnvironment(id), 120_000);
    },
  };
}
