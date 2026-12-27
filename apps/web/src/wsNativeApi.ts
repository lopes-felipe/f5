import {
  MCP_APPS_WS_METHODS,
  AgentSessionImportResult,
  AgentSessionScanResult,
  McpAppToolCallApproval,
  McpAppToolInfo,
  McpAppToolResult,
  McpLoginStatusResult,
  ProjectIssueAssetUrlResult,
} from "@t3tools/contracts";
import { isWebUrl } from "./browser/webUrl";
import { THREAD_SETTLEMENT_WS_METHODS } from "@t3tools/contracts";
import {
  PR_WATCH_WS_METHODS,
  PR_WATCH_CHANGED_CHANNEL,
  PullRequestWatchEntry,
  PullRequestWatchChanged,
} from "@t3tools/contracts";
import { HTML_RENDER_WS_METHODS, HtmlPreviewHostRequest } from "@t3tools/contracts";
import { useAgentComputerActivityStore } from "./agentComputerActivityStore";
import { NATIVE_OPERATION_WS_METHODS } from "@t3tools/contracts";
import type {
  ProfileListResult,
  ProjectWatchedPathsChangedPayload,
  ProviderAccountEvent,
} from "@t3tools/contracts";
import {
  ProjectCloneJob,
  ProjectEnsureScratchResult,
  ProjectCreateNewResult,
  ProjectFindByRepositoryResult,
  AGENTS_WS_CHANNELS,
  AGENTS_WS_METHODS,
  AGENT_BRIDGE_WS_CHANNELS,
  AGENT_BRIDGE_WS_METHODS,
  UPSTREAM_PORTS_WS_CHANNELS,
  UPSTREAM_PORTS_WS_METHODS,
  type UpstreamPortsChanged,
  ELICITATION_WS_METHODS,
  USAGE_WS_METHODS,
  type AgentsSnapshot,
  type AgentBridgeStateChanged,
  type GitActionProgressEvent,
  type GitStatusInvalidatedPayload,
  type McpStatusUpdatedPayload,
  type NextTurnQueueSnapshot,
  type WorktreeSetupUpdatedPayload,
  NextTurnQueueSummary,
  NextTurnQueueHoldPlacement,
  ORCHESTRATION_WS_CHANNELS,
  ORCHESTRATION_WS_METHODS,
  OrchestrationRetryWorkflowResult,
  type PreviewAutomationRequest,
  type DiscoveredLocalServerList,
  type PreviewEvent,
  type ContextMenuItem,
  type NativeApi,
  PR_HUB_WS_CHANNELS,
  PR_HUB_WS_METHODS,
  type PrHubAdvisoriesChanged,
  type PrHubOverview,
  type PrHubChanged,
  type ServerProviderAdvisoriesUpdatedPayload,
  ServerConfigUpdatedPayload,
  type ServerConfig,
  ServerConfigForwardCompatibleFields,
  ServerDoctorReport,
  ServerHealth,
  ResourceUsage,
  CpuProfileArtifact,
  CpuProfileArtifacts,
  ServerKeybindingMutationResult,
  type DiskSpaceStatus,
  type StorageStatus,
  type StorageInvalidatedPayload,
  WS_CHANNELS,
  WS_METHODS,
  type WsWelcomePayload,
  type WsPushChannel,
  type WsPushData,
  type DatabaseDamage,
} from "@t3tools/contracts";
import { Schema } from "effect";
import { isReadOnlyRpc } from "@t3tools/shared/rpcScheduling";

import { showContextMenuFallback } from "./contextMenuFallback";
import { WsTransport, type RequestContext } from "./wsTransport";
import {
  assertPrHubAccountGeneration,
  getPrHubAccountGeneration,
  setPrHubAccountGeneration,
  setPrHubAccount,
  getPrHubSelectedAccountId,
} from "./lib/prHubAccount";
import { clearPrHubReadCache } from "./lib/prHubReadCache";
import { LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { useNextTurnQueueStore } from "./nextTurnQueueStore";
import {
  observeEnvironmentRows,
  resetEnvironmentConnections,
  retainEnvironment,
} from "./environmentConnections";
import { environmentsForPath, visibleEnvironmentId } from "./environmentCapabilities";
import { localPathBridge } from "./localPathBridge";
import { environmentUrl } from "./environmentUrl";
import { useStore } from "./store";
import { useComposerDraftStore } from "./composerDraftStore";

let instance: { api: NativeApi; transport: WsTransport } | null = null;
const profilesListeners = new Set<(payload: typeof ProfileListResult.Type) => void>();
const accountListeners = new Set<(payload: typeof ProviderAccountEvent.Type) => void>();
export function onProfilesUpdated(listener: (payload: typeof ProfileListResult.Type) => void) {
  profilesListeners.add(listener);
  return () => {
    profilesListeners.delete(listener);
  };
}
/**
 * Account sign-in events. With a remote `environmentId` they come from that host. The
 * subscription also holds the remote connection open, and a sign-in belongs to the socket
 * that started it, so subscribe before starting one.
 *
 * `onOwnerLost` runs when that remote socket is replaced. The host then cancels the sign-ins
 * the old socket owned, and their exit events went to it, so callers end those sign-ins here.
 */
export function onProviderAccountEvent(
  listener: (payload: typeof ProviderAccountEvent.Type) => void,
  environmentId?: string,
  onOwnerLost?: () => void,
) {
  if (environmentId && environmentId !== LOCAL_ENVIRONMENT_ID)
    return subscribeRemotePush(
      environmentId,
      WS_CHANNELS.providerAccountEvent,
      listener,
      onOwnerLost,
    );
  accountListeners.add(listener);
  return () => {
    accountListeners.delete(listener);
  };
}
const welcomeListeners = new Set<(payload: WsWelcomePayload) => void>();
const serverConfigUpdatedListeners = new Set<(payload: ServerConfigUpdatedPayload) => void>();
const providerAdvisoriesUpdatedListeners = new Set<
  (payload: ServerProviderAdvisoriesUpdatedPayload) => void
>();
const gitActionProgressListeners = new Set<(payload: GitActionProgressEvent) => void>();
const gitStatusInvalidatedListeners = new Set<(payload: GitStatusInvalidatedPayload) => void>();
const watchedPathsChangedListeners = new Set<
  (payload: ProjectWatchedPathsChangedPayload) => void
>();
const previewEventListeners = new Set<(payload: PreviewEvent) => void>();
const previewLocalServersUpdatedListeners = new Set<(payload: DiscoveredLocalServerList) => void>();
const previewAutomationRequestListeners = new Set<(payload: PreviewAutomationRequest) => void>();
const mcpStatusUpdatedListeners = new Set<(payload: McpStatusUpdatedPayload) => void>();
const storageInvalidatedListeners = new Set<(payload: StorageInvalidatedPayload) => void>();
const storageStatusUpdatedListeners = new Set<(payload: StorageStatus) => void>();
const databaseDamagedListeners = new Set<(payload: DatabaseDamage) => void>();
const storageDiskSpaceUpdatedListeners = new Set<(payload: DiskSpaceStatus) => void>();
const nextTurnQueueUpdatedListeners = new Set<(payload: NextTurnQueueSnapshot) => void>();
const nextTurnQueueSummaryUpdatedListeners = new Set<(payload: NextTurnQueueSummary) => void>();
const queueHoldPlacementListeners = new Set<(payload: NextTurnQueueHoldPlacement) => void>();
const worktreeSetupUpdatedListeners = new Set<(payload: WorktreeSetupUpdatedPayload) => void>();
const prHubChangedListeners = new Set<(payload: PrHubChanged) => void>();
const prHubAdvisoriesUpdatedListeners = new Set<(payload: PrHubAdvisoriesChanged) => void>();
const agentsSnapshotUpdatedListeners = new Set<(payload: AgentsSnapshot) => void>();
const agentBridgeStateChangedListeners = new Set<(payload: AgentBridgeStateChanged) => void>();
const upstreamPortsChangedListeners = new Set<(payload: UpstreamPortsChanged) => void>();

function decodeRetryWorkflowResult(result: unknown) {
  return result === undefined
    ? ({ status: "started" } as const)
    : Schema.decodeUnknownSync(OrchestrationRetryWorkflowResult)(result);
}

// A newer server can send keybinding commands, config issue kinds and editor
// ids this build does not know. Decoding drops them here so they never reach
// the UI typed as known values.
const decodeServerConfigForwardCompatibleFields = Schema.decodeUnknownSync(
  ServerConfigForwardCompatibleFields,
);
const decodeKeybindingMutationResult = Schema.decodeUnknownSync(ServerKeybindingMutationResult);
// `server.getHealth` shipped without a protocol bump, so a server of another
// version can answer in another shape. The card reads nested fields; a shape it
// does not know must fail the request, not the render.
const decodeServerHealth = Schema.decodeUnknownSync(ServerHealth);
const decodeResourceUsage = Schema.decodeUnknownSync(ResourceUsage);
const decodeCpuProfileArtifact = Schema.decodeUnknownSync(CpuProfileArtifact);
const decodeCpuProfileArtifacts = Schema.decodeUnknownSync(CpuProfileArtifacts);
const decodeServerDoctorReport = Schema.decodeUnknownSync(ServerDoctorReport);

function decodeServerConfig(result: unknown): ServerConfig {
  return {
    ...(result as ServerConfig),
    ...decodeServerConfigForwardCompatibleFields(result),
  };
}

/**
 * Subscribe to the server welcome message. If a welcome was already received
 * before this call, the listener fires synchronously with the cached payload.
 * This avoids the race between WebSocket connect and React effect registration.
 */
export function onServerWelcome(listener: (payload: WsWelcomePayload) => void): () => void {
  welcomeListeners.add(listener);

  const latestWelcome = instance?.transport.getLatestPush(WS_CHANNELS.serverWelcome)?.data ?? null;
  if (latestWelcome) {
    try {
      listener(latestWelcome);
    } catch {
      // Swallow listener errors
    }
  }

  return () => {
    welcomeListeners.delete(listener);
  };
}

/**
 * Subscribe to profile database damage reports. Replays the latest report so a
 * window opened after the damage still shows it.
 */
export function onDatabaseDamaged(listener: (payload: DatabaseDamage) => void): () => void {
  databaseDamagedListeners.add(listener);
  const latest = instance?.transport.getLatestPush(WS_CHANNELS.serverDatabaseDamaged)?.data;
  if (latest) {
    try {
      listener(latest);
    } catch {
      // Swallow listener errors
    }
  }
  return () => {
    databaseDamagedListeners.delete(listener);
  };
}

/**
 * Subscribe to server config update events. Replays the latest update for
 * late subscribers to avoid missing config validation feedback.
 */
export function onServerConfigUpdated(
  listener: (payload: ServerConfigUpdatedPayload) => void,
  /** A remote environment's updates instead; the subscription holds its connection open. */
  environmentId?: string,
): () => void {
  if (environmentId && environmentId !== LOCAL_ENVIRONMENT_ID)
    return subscribeRemotePush(environmentId, WS_CHANNELS.serverConfigUpdated, listener);
  serverConfigUpdatedListeners.add(listener);

  const latestConfig =
    instance?.transport.getLatestPush(WS_CHANNELS.serverConfigUpdated)?.data ?? null;
  if (latestConfig) {
    try {
      listener(latestConfig);
    } catch {
      // Swallow listener errors
    }
  }

  return () => {
    serverConfigUpdatedListeners.delete(listener);
  };
}

export function onProviderAdvisoriesUpdated(
  listener: (payload: ServerProviderAdvisoriesUpdatedPayload) => void,
): () => void {
  providerAdvisoriesUpdatedListeners.add(listener);

  const latestAdvisories =
    instance?.transport.getLatestPush(WS_CHANNELS.providerAdvisoriesUpdated)?.data ?? null;
  if (latestAdvisories) {
    try {
      listener(latestAdvisories);
    } catch {
      // Swallow listener errors
    }
  }

  return () => {
    providerAdvisoriesUpdatedListeners.delete(listener);
  };
}

export function onPrHubChanged(listener: (payload: PrHubChanged) => void): () => void {
  prHubChangedListeners.add(listener);

  const latestSnapshot =
    instance?.transport.getLatestPush(PR_HUB_WS_CHANNELS.changed)?.data ?? null;
  if (latestSnapshot && latestSnapshot.accountGeneration === getPrHubAccountGeneration()) {
    try {
      listener(latestSnapshot);
    } catch {
      // Swallow listener errors
    }
  }

  return () => {
    prHubChangedListeners.delete(listener);
  };
}

export function onPrHubAdvisoriesUpdated(
  listener: (payload: PrHubAdvisoriesChanged) => void,
): () => void {
  prHubAdvisoriesUpdatedListeners.add(listener);

  const latestSnapshot =
    instance?.transport.getLatestPush(PR_HUB_WS_CHANNELS.advisoriesUpdated)?.data ?? null;
  if (latestSnapshot && latestSnapshot.accountGeneration === getPrHubAccountGeneration()) {
    try {
      listener(latestSnapshot);
    } catch {
      // Swallow listener errors
    }
  }

  return () => {
    prHubAdvisoriesUpdatedListeners.delete(listener);
  };
}

export function resetWsNativeApiForTests(): void {
  resetEnvironmentConnections();
  instance?.transport.dispose();
  instance = null;
}

export function phoneAccessTransport() {
  createWsNativeApi();
  if (!instance) throw new Error("Phone access requires a connection to F5.");
  return instance.transport;
}

export function retainRemoteEnvironment(id: string) {
  return retainEnvironment(id, phoneAccessTransport());
}

/**
 * Subscribes to a push channel on a remote. `onReconnect` runs when the remote's socket is
 * replaced after the subscription started: each socket opens with a welcome, and the one that
 * was open when the subscription began had already sent its own.
 */
function subscribeRemotePush<C extends WsPushChannel>(
  environmentId: string,
  channel: C,
  listener: (data: WsPushData<C>) => void,
  onReconnect?: () => void,
) {
  const connection = retainRemoteEnvironment(environmentId);
  let live = true;
  const unsubscribes: Array<() => void> = [];
  void connection.ready
    .then((transport) => {
      if (!live) return;
      unsubscribes.push(
        transport.subscribe(channel, (message) => listener(message.data as WsPushData<C>)),
      );
      if (onReconnect)
        unsubscribes.push(transport.subscribe(WS_CHANNELS.serverWelcome, () => onReconnect()));
    })
    .catch(() => undefined);
  return () => {
    live = false;
    for (const unsubscribe of unsubscribes) unsubscribe();
    connection.release();
  };
}

const remoteFamilies =
  /^(orchestration|projects|git|terminal|filesystem|attachments|nextTurnQueue|worktreeSetup|worktrees|elicitation)\./u;
function canRouteRemotely(method: string, command: Record<string, unknown> | undefined) {
  if (
    method === WS_METHODS.serverGetConfig ||
    method === WS_METHODS.serverGetProjectSettings ||
    method === WS_METHODS.reviewPreviewDiff ||
    method === WS_METHODS.previewListLocalServers
  )
    return true;
  if (method === ORCHESTRATION_WS_METHODS.dispatchCommand)
    return typeof command?.type === "string" && /^(thread|project)\./u.test(command.type);
  if (!remoteFamilies.test(method))
    return (
      method === WS_METHODS.mcpGetThreadServers ||
      method === WS_METHODS.mcpSetThreadServerEnabled ||
      // Provider sign-in on a remote runs that host's CLI login under the remote user.
      method.startsWith("providerAccount.")
    );
  return !/Workflow|Scratch|Import|AgentSession|Preview|findByRepository|PullRequest/u.test(method);
}

function routeEnvironmentRequest<T>(
  local: WsTransport,
  method: string,
  params: unknown,
  options: Parameters<WsTransport["request"]>[2],
): Promise<T> | undefined {
  if (!params || typeof params !== "object") return undefined;
  // The preview browser runs on this computer, so its sessions stay local even for remote
  // threads. Remote servers reach it through SSH port forwards (remotePreview.ts).
  if (method.startsWith("preview.") && method !== WS_METHODS.previewListLocalServers)
    return undefined;
  const { environmentId: explicit, ...body } = params as Record<string, unknown>;
  // An account command changes credentials, so it reaches a remote only when the caller names
  // it; a thread or path in the input never moves it off this computer.
  if (method.startsWith("providerAccount.") && typeof explicit !== "string") return undefined;
  const state = useStore.getState();
  if (typeof explicit !== "string" && !state.environmentSequences) return undefined;
  const command =
    body.command && typeof body.command === "object"
      ? (body.command as Record<string, unknown>)
      : undefined;
  const identity = body.identity as { projectId?: unknown; threadId?: unknown } | undefined;
  const bootstrap = (command?.bootstrap ?? body.bootstrap) as
    | { createThread?: { projectId?: unknown } }
    | undefined;
  const queueThreadId =
    method.startsWith("nextTurnQueue.") && typeof body.itemId === "string"
      ? Object.values(useNextTurnQueueStore.getState().byThreadId).find((row) =>
          row?.snapshot?.items.some((item) => item.itemId === body.itemId),
        )?.snapshot?.threadId
      : undefined;
  const threadId =
    body.threadId ??
    body.detailThreadId ??
    command?.threadId ??
    identity?.threadId ??
    queueThreadId;
  const projectId =
    body.projectId ??
    command?.projectId ??
    identity?.projectId ??
    bootstrap?.createThread?.projectId ??
    (typeof threadId === "string"
      ? useComposerDraftStore
          .getState()
          .getDraftThread(threadId as import("@t3tools/contracts").ThreadId)?.projectId
      : undefined);
  const thread =
    typeof threadId === "string" ? state.threads.find((row) => row.id === threadId) : undefined;
  const project =
    typeof projectId === "string" ? state.projects.find((row) => row.id === projectId) : undefined;
  const path = body.cwd ?? body.path ?? body.workspaceRoot ?? body.partialPath;
  const owners =
    typeof path === "string" && !thread && !project && typeof explicit !== "string"
      ? environmentsForPath(path)
      : undefined;
  if (
    owners &&
    (owners.size > 1 || (owners.size === 0 && visibleEnvironmentId() !== LOCAL_ENVIRONMENT_ID))
  )
    return Promise.reject(new Error("Select the workspace environment before using this path."));
  if (
    method.startsWith("nextTurnQueue.") &&
    body.itemId &&
    !threadId &&
    typeof explicit !== "string" &&
    visibleEnvironmentId() !== LOCAL_ENVIRONMENT_ID
  )
    return Promise.reject(new Error("The queued turn's environment is unavailable."));
  const environmentId =
    typeof explicit === "string"
      ? explicit
      : thread
        ? (thread.environmentId ?? LOCAL_ENVIRONMENT_ID)
        : project
          ? (project.environmentId ?? LOCAL_ENVIRONMENT_ID)
          : owners?.values().next().value;
  if (!environmentId || environmentId === LOCAL_ENVIRONMENT_ID) return undefined;
  if ((thread?.offlineAt || project?.offlineAt) && !isReadOnlyRpc(method))
    return Promise.reject(new Error("Reconnect to this remote environment before making changes."));
  if (!canRouteRemotely(method, command))
    return Promise.reject(new Error("This action is unavailable on remote environments."));
  const connection = retainEnvironment(environmentId, local);
  return connection.ready
    .then((transport) => transport.request<T>(method, body, options))
    .finally(connection.release);
}

export function createWsNativeApi(): NativeApi {
  if (instance) return instance.api;

  const transport: WsTransport = new WsTransport(undefined, {
    routeRequest: <T>(
      method: string,
      params: unknown,
      options: Parameters<WsTransport["request"]>[2],
    ) => routeEnvironmentRequest<T>(transport, method, params, options),
  });
  transport.subscribe(WS_CHANNELS.environmentsUpdated, (message) =>
    observeEnvironmentRows(message.data),
  );

  const requestPrHub = async <T>(
    method: string,
    input: { readonly accountGeneration?: string | undefined } = {},
    options?: Parameters<WsTransport["request"]>[2],
  ): Promise<T> => {
    const accountGeneration = input.accountGeneration ?? getPrHubAccountGeneration();
    assertPrHubAccountGeneration(accountGeneration);
    const result = await transport.request<T>(method, { ...input, accountGeneration }, options);
    assertPrHubAccountGeneration(accountGeneration);
    return result;
  };
  const requestPrHubOverview = async (method: string, input?: unknown): Promise<PrHubOverview> => {
    const startedGeneration = getPrHubAccountGeneration();
    const startedAccountId = getPrHubSelectedAccountId();
    const snapshot = await transport.request<PrHubOverview>(method, {
      ...(input as Record<string, unknown> | undefined),
      accountId: startedAccountId,
    });
    if (startedAccountId !== getPrHubSelectedAccountId())
      throw new Error("Discarded a PR Hub response from a previous account.");
    if (
      startedGeneration !== getPrHubAccountGeneration() &&
      snapshot.account?.generation !== getPrHubAccountGeneration()
    ) {
      throw new Error("Discarded a PR Hub response from a previous GitHub account.");
    }
    setPrHubAccount(snapshot.account ?? undefined);
    return snapshot;
  };

  transport.subscribe(WS_CHANNELS.profilesUpdated, (message) => {
    for (const listener of profilesListeners) listener(message.data);
  });
  transport.subscribe(WS_CHANNELS.providerAccountEvent, (message) => {
    for (const listener of accountListeners) listener(message.data);
  });
  transport.subscribe(WS_CHANNELS.serverWelcome, (message) => {
    // Welcome precedes the authoritative pending-consent/grant snapshot on every connection.
    useAgentComputerActivityStore.getState().resetConnection();
    const payload = message.data;
    for (const listener of welcomeListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(AGENT_BRIDGE_WS_CHANNELS.stateChanged, (message) => {
    const payload = message.data;
    for (const listener of agentBridgeStateChangedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(UPSTREAM_PORTS_WS_CHANNELS.changed, (message) => {
    const payload = message.data;
    for (const listener of upstreamPortsChangedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(AGENTS_WS_CHANNELS.snapshotUpdated, (message) => {
    const payload = message.data;
    for (const listener of agentsSnapshotUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.serverDatabaseDamaged, (message) => {
    for (const listener of databaseDamagedListeners) {
      try {
        listener(message.data);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.serverConfigUpdated, (message) => {
    const payload = message.data;
    for (const listener of serverConfigUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.providerAdvisoriesUpdated, (message) => {
    const payload = message.data;
    for (const listener of providerAdvisoriesUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.gitActionProgress, (message) => {
    const payload = message.data;
    for (const listener of gitActionProgressListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.projectsWatchedPathsChanged, (message) => {
    const payload = message.data;
    for (const listener of watchedPathsChangedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.gitStatusInvalidated, (message) => {
    const payload = message.data;
    for (const listener of gitStatusInvalidatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.previewEvent, (message) => {
    const payload = message.data;
    for (const listener of previewEventListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.previewLocalServersUpdated, (message) => {
    const payload = message.data;
    for (const listener of previewLocalServersUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.previewAutomationRequest, (message) => {
    const payload = message.data;
    for (const listener of previewAutomationRequestListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.mcpStatusUpdated, (message) => {
    const payload = message.data;
    for (const listener of mcpStatusUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.storageInvalidated, (message) => {
    const payload = message.data;
    for (const listener of storageInvalidatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.storageStatusUpdated, (message) => {
    const payload = message.data;
    for (const listener of storageStatusUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.storageDiskSpaceUpdated, (message) => {
    const payload = message.data;
    for (const listener of storageDiskSpaceUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.nextTurnQueueUpdated, (message) => {
    const payload = message.data;
    for (const listener of nextTurnQueueUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.worktreeSetupUpdated, (message) => {
    const payload = message.data;
    for (const listener of worktreeSetupUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.nextTurnQueueSummaryUpdated, (message) => {
    const payload = message.data;
    for (const listener of nextTurnQueueSummaryUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(WS_CHANNELS.nextTurnQueueHoldPlaced, (message) => {
    for (const listener of queueHoldPlacementListeners) {
      try {
        listener(message.data);
      } catch {
        /* isolate listeners */
      }
    }
  });
  transport.subscribe(PR_HUB_WS_CHANNELS.changed, (message) => {
    const payload = message.data;
    setPrHubAccountGeneration(payload.accountGeneration);
    for (const listener of prHubChangedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });
  transport.subscribe(PR_HUB_WS_CHANNELS.advisoriesUpdated, (message) => {
    const payload = message.data;
    if (payload.accountGeneration !== getPrHubAccountGeneration()) return;
    for (const listener of prHubAdvisoriesUpdatedListeners) {
      try {
        listener(payload);
      } catch {
        // Swallow listener errors
      }
    }
  });

  const requestMethod =
    <Input, Result>(method: string) =>
    (input: Input, context?: RequestContext): Promise<Result> =>
      context ? transport.request(method, input, context) : transport.request(method, input);

  const requestKeybindingMutation =
    <Input>(method: string) =>
    async (input: Input): Promise<ServerKeybindingMutationResult> =>
      decodeKeybindingMutationResult(await transport.request(method, input));

  const api: NativeApi = {
    profiles: {
      githubLoginStart: () => transport.request(WS_METHODS.githubLoginStart, {}),
      githubLoginStatus: requestMethod(WS_METHODS.githubLoginStatus),
      githubLoginCancel: requestMethod(WS_METHODS.githubLoginCancel),
      githubSet: requestMethod(WS_METHODS.githubAccountSet),
      githubRemove: async (input) => {
        await transport.request(WS_METHODS.githubAccountRemove, input);
        await clearPrHubReadCache();
      },
      githubStatus: requestMethod(WS_METHODS.githubAccountStatus),
      githubCliCandidates: () => transport.request(WS_METHODS.githubAccountCliCandidates, {}),
      githubCliImport: requestMethod(WS_METHODS.githubAccountCliImport),
      list: () => transport.request(WS_METHODS.profilesList),
      create: requestMethod(WS_METHODS.profilesCreate),
      update: requestMethod(WS_METHODS.profilesUpdate),
      remove: requestMethod(WS_METHODS.profilesDelete),
      readSettingsTransfer: requestMethod(WS_METHODS.profilesReadSettingsTransfer),
      loginStart: requestMethod(WS_METHODS.providerAccountLoginStart),
      input: requestMethod(WS_METHODS.providerAccountInput),
      cancel: requestMethod(WS_METHODS.providerAccountCancel),
      logout: requestMethod(WS_METHODS.providerAccountLogout),
      accountStatus: requestMethod(WS_METHODS.providerAccountStatus),
    },
    dialogs: {
      pickFolder: async () => {
        if (!window.desktopBridge) return null;
        return window.desktopBridge.pickFolder();
      },
      confirm: async (message) => {
        if (window.desktopBridge) {
          return window.desktopBridge.confirm(message);
        }
        return window.confirm(message);
      },
    },
    terminal: {
      snapshot: requestMethod(WS_METHODS.terminalSnapshot),
      open: requestMethod(WS_METHODS.terminalOpen),
      write: requestMethod(WS_METHODS.terminalWrite),
      resize: requestMethod(WS_METHODS.terminalResize),
      clear: requestMethod(WS_METHODS.terminalClear),
      restart: requestMethod(WS_METHODS.terminalRestart),
      close: requestMethod(WS_METHODS.terminalClose),
      onEvent: (callback, environmentId) =>
        environmentId && environmentId !== LOCAL_ENVIRONMENT_ID
          ? subscribeRemotePush(environmentId, WS_CHANNELS.terminalEvent, callback)
          : transport.subscribe(WS_CHANNELS.terminalEvent, (message) => callback(message.data)),
    },
    chrome: {
      listTransactions: (provider) =>
        transport.request(WS_METHODS.chromeNativeHostListTransactions, { provider }),
      restoreNativeHost: (provider, transactionId) =>
        transport.request(
          provider === "claude"
            ? WS_METHODS.claudeChromeRestoreNativeHost
            : WS_METHODS.codexChromeRestoreNativeHost,
          { transactionId },
        ),
      getReadiness: requestMethod(WS_METHODS.chromeGetReadiness),
    },
    computer: {
      access: {
        revoke: requestMethod(WS_METHODS.computerAccessRevoke),
        list: requestMethod(WS_METHODS.computerAccessList),
        listRemembered: (input) =>
          transport.request(WS_METHODS.computerAccessListRemembered, input),
        forgetRemembered: (input) =>
          transport.request(WS_METHODS.computerAccessForgetRemembered, input),
        onRequested: (listener) =>
          transport.subscribe(WS_CHANNELS.computerAccessRequested, (message) =>
            listener(message.data),
          ),
        onSettled: (listener) =>
          transport.subscribe(WS_CHANNELS.computerAccessSettled, (message) =>
            listener(message.data),
          ),
        onGrantsChanged: (listener) =>
          transport.subscribe(WS_CHANNELS.computerAccessGrantsChanged, (message) =>
            listener(message.data),
          ),
      },
      releaseChrome: requestMethod(WS_METHODS.computerChromeRelease),
      onObservationsInvalidated: (listener) =>
        transport.subscribe(WS_CHANNELS.computerObservationsInvalidated, (message) =>
          listener(message.data),
        ),
      onActivity: (listener) =>
        transport.subscribe(WS_CHANNELS.computerActivity, (message) => listener(message.data)),
      onLeaseChanged: (listener) =>
        transport.subscribe(WS_CHANNELS.agentComputerUseChanged, (message) =>
          listener(message.data),
        ),
    },
    mcpApps: {
      toolInfo: async (input) =>
        Schema.decodeUnknownSync(McpAppToolInfo)(
          await transport.request(MCP_APPS_WS_METHODS.toolInfo, input),
        ),
      callTool: async (input) =>
        Schema.decodeUnknownSync(McpAppToolResult)(
          await transport.request(MCP_APPS_WS_METHODS.callTool, input),
        ),
      readResource: requestMethod(MCP_APPS_WS_METHODS.readResource),
      updateModelContext: requestMethod(MCP_APPS_WS_METHODS.updateModelContext),
      ensureSession: requestMethod(MCP_APPS_WS_METHODS.ensureSession),
      approveToolCall: async (input) =>
        Schema.decodeUnknownSync(McpAppToolCallApproval)(
          await transport.request(MCP_APPS_WS_METHODS.approveToolCall, input),
        ),
    },
    threadSettlement: {
      settleProjectIdle: requestMethod(THREAD_SETTLEMENT_WS_METHODS.settleProjectIdle),
    },
    pullRequestWatches: {
      list: async (input) =>
        Schema.decodeUnknownSync(Schema.Array(PullRequestWatchEntry))(
          await transport.request(PR_WATCH_WS_METHODS.list, input),
        ),
      start: async (input) =>
        Schema.decodeUnknownSync(PullRequestWatchEntry)(
          await transport.request(PR_WATCH_WS_METHODS.start, input),
        ),
      stop: async (input) => {
        await transport.request(PR_WATCH_WS_METHODS.stop, input);
      },
      onChanged: (callback) =>
        transport.subscribe(PR_WATCH_CHANGED_CHANNEL, (message) =>
          callback(Schema.decodeUnknownSync(PullRequestWatchChanged)(message.data)),
        ),
    },
    htmlRender: {
      setHost: requestMethod(HTML_RENDER_WS_METHODS.host),
      respond: requestMethod(HTML_RENDER_WS_METHODS.respond),
      updateModelContext: requestMethod(HTML_RENDER_WS_METHODS.updateModelContext),
      onRequest: (callback) =>
        transport.subscribe(WS_CHANNELS.htmlRenderRequest, (message) =>
          callback(Schema.decodeUnknownSync(HtmlPreviewHostRequest)(message.data)),
        ),
    },
    preview: {
      open: requestMethod(WS_METHODS.previewOpen),
      navigate: requestMethod(WS_METHODS.previewNavigate),
      reportStatus: requestMethod(WS_METHODS.previewReportStatus),
      reportRecordingMetrics: (input) =>
        transport.request(WS_METHODS.previewReportRecordingMetrics, input),
      refresh: requestMethod(WS_METHODS.previewRefresh),
      close: requestMethod(WS_METHODS.previewClose),
      list: requestMethod(WS_METHODS.previewList),
      listLocalServers: (input = {}, environmentId) =>
        transport.request(
          WS_METHODS.previewListLocalServers,
          environmentId ? { ...input, environmentId } : input,
        ),
      automation: {
        respond: (response) => transport.request(WS_METHODS.previewAutomationRespond, response),
        reportOwner: (owner) => transport.request(WS_METHODS.previewAutomationReportOwner, owner),
        clearOwner: requestMethod(WS_METHODS.previewAutomationClearOwner),
        onRequest: (callback) => {
          previewAutomationRequestListeners.add(callback);
          return () => {
            previewAutomationRequestListeners.delete(callback);
          };
        },
        setPaused: requestMethod(WS_METHODS.previewAutomationSetPaused),
        onOwnerRequested: (callback) =>
          transport.subscribe(WS_CHANNELS.previewAutomationOwnerRequested, (message) =>
            callback(message.data),
          ),
        onOwnerReleased: (callback) =>
          transport.subscribe(WS_CHANNELS.previewAutomationOwnerReleased, (message) =>
            callback(message.data),
          ),
        onPauseChanged: (callback) =>
          transport.subscribe(WS_CHANNELS.previewAutomationPauseChanged, (message) =>
            callback(message.data),
          ),
        onComputerUseChanged: (callback) =>
          transport.subscribe(WS_CHANNELS.agentComputerUseChanged, (message) =>
            callback(message.data),
          ),
      },
      onEvent: (callback) => {
        previewEventListeners.add(callback);
        return () => {
          previewEventListeners.delete(callback);
        };
      },
      onLocalServersUpdated: (callback) => {
        previewLocalServersUpdatedListeners.add(callback);
        return () => {
          previewLocalServersUpdatedListeners.delete(callback);
        };
      },
    },
    attachments: {
      getUploads: requestMethod(WS_METHODS.attachmentsGetUploads),
      releaseUploads: requestMethod(WS_METHODS.attachmentsReleaseUploads),
      cloneToUpload: requestMethod(WS_METHODS.attachmentsCloneToUpload),
      materializeUploads: requestMethod(WS_METHODS.attachmentsMaterializeUploads),
      discardMaterialized: requestMethod(WS_METHODS.attachmentsDiscardMaterialized),
    },
    projects: {
      clone: requestMethod(WS_METHODS.projectsClone),
      cloneList: async () =>
        Schema.decodeUnknownSync(Schema.Array(ProjectCloneJob))(
          await transport.request(WS_METHODS.projectsCloneList, {}),
        ),
      cloneCancel: requestMethod(WS_METHODS.projectsCloneCancel),
      ensureScratch: async () =>
        Schema.decodeUnknownSync(ProjectEnsureScratchResult)(
          await transport.request(WS_METHODS.projectsEnsureScratch, {}),
        ),
      scanAgentSessions: async () =>
        Schema.decodeUnknownSync(AgentSessionScanResult)(
          await transport.request(WS_METHODS.projectsScanAgentSessions, {}),
        ),
      importAgentSessions: async (input) =>
        Schema.decodeUnknownSync(AgentSessionImportResult)(
          await transport.request(WS_METHODS.projectsImportAgentSessions, input),
        ),
      createNew: async (input) =>
        Schema.decodeUnknownSync(ProjectCreateNewResult)(
          await transport.request(WS_METHODS.projectsCreateNew, input),
        ),
      findByRepository: async (input) =>
        Schema.decodeUnknownSync(ProjectFindByRepositoryResult)(
          await transport.request(WS_METHODS.projectsFindByRepository, input),
        ),
      getCheckedInConfig: (input) =>
        transport.request(WS_METHODS.projectsGetCheckedInConfig, input),
      listRepositories: (input) => transport.request(WS_METHODS.projectsListRepositories, input),
      setRepository: (input) => transport.request(WS_METHODS.projectsSetRepository, input),
      authorizeEntry: requestMethod(WS_METHODS.projectsAuthorizeEntry),
      listDirectory: requestMethod(WS_METHODS.projectsListDirectory),
      listEntries: requestMethod(WS_METHODS.projectsListEntries),
      searchEntries: requestMethod(WS_METHODS.projectsSearchEntries),
      searchContents: requestMethod(WS_METHODS.projectsSearchContents),
      cancelContentSearch: (input) =>
        transport.request(WS_METHODS.projectsCancelContentSearch, input),
      writeFile: requestMethod(WS_METHODS.projectsWriteFile),
      readFile: requestMethod(WS_METHODS.projectsReadFile),
      setWatchedPaths: requestMethod(WS_METHODS.projectsSetWatchedPaths),
      onWatchedPathsChanged: (callback) => {
        watchedPathsChangedListeners.add(callback);
        return () => {
          watchedPathsChangedListeners.delete(callback);
        };
      },
      openHtmlPreview: requestMethod(WS_METHODS.projectsOpenHtmlPreview),
      issueAssetUrl: async (input) => {
        const grants = Schema.decodeUnknownSync(ProjectIssueAssetUrlResult)(
          await transport.request(WS_METHODS.projectsIssueAssetUrl, input),
        );
        const state = useStore.getState();
        const identity = input.identity as { projectId?: string; threadId?: string };
        const environmentId =
          state.threads.find((row) => row.id === identity.threadId)?.environmentId ??
          state.projects.find((row) => row.id === identity.projectId)?.environmentId;
        return environmentId
          ? grants.map((grant) =>
              grant ? { ...grant, url: environmentUrl(environmentId, grant.url, "") } : null,
            )
          : grants;
      },
    },
    filesystem: {
      browse: requestMethod(WS_METHODS.filesystemBrowse),
    },
    shell: {
      openInEditor: async (cwd, editor, authorization) =>
        localPathBridge({ environmentId: visibleEnvironmentId(), path: cwd }, (path) =>
          editor === "vscode" && window.desktopBridge?.openInVSCode
            ? authorization
              ? window.desktopBridge.openInVSCode(path, authorization)
              : window.desktopBridge.openInVSCode(path)
            : transport.request(WS_METHODS.shellOpenInEditor, { cwd: path, editor }),
        ),
      revealInFileManager: requestMethod(WS_METHODS.shellRevealInFileManager),
      openExternal: async (url) => {
        if (visibleEnvironmentId() !== LOCAL_ENVIRONMENT_ID && !isWebUrl(url))
          throw new Error("Remote environments can only open HTTP and HTTPS links.");
        if (window.desktopBridge) {
          const opened = await window.desktopBridge.openExternal(url);
          if (!opened) {
            throw new Error("Unable to open link.");
          }
          return;
        }

        if (!isWebUrl(url)) throw new Error("Unable to open link.");
        // Some mobile browsers can return null here even when the tab opens.
        // Avoid false negatives and let the browser handle popup policy.
        window.open(url, "_blank", "noopener,noreferrer");
      },
    },
    git: {
      pull: requestMethod(WS_METHODS.gitPull),
      status: requestMethod(WS_METHODS.gitStatus),
      // Long-lane deadlines come from the RPC method policy.
      runStackedAction: requestMethod(WS_METHODS.gitRunStackedAction),
      listBranches: requestMethod(WS_METHODS.gitListBranches),
      createWorktree: requestMethod(WS_METHODS.gitCreateWorktree),
      prepareWorktree: requestMethod(WS_METHODS.gitPrepareWorktree),
      removeWorktree: requestMethod(WS_METHODS.gitRemoveWorktree),
      createBranch: requestMethod(WS_METHODS.gitCreateBranch),
      checkout: requestMethod(WS_METHODS.gitCheckout),
      init: requestMethod(WS_METHODS.gitInit),
      resolvePullRequest: requestMethod(WS_METHODS.gitResolvePullRequest),
      preparePullRequestThread: (input) =>
        transport.request(WS_METHODS.gitPreparePullRequestThread, input),
      onActionProgress: (callback, environmentId) => {
        if (environmentId && environmentId !== LOCAL_ENVIRONMENT_ID)
          return subscribeRemotePush(environmentId, WS_CHANNELS.gitActionProgress, callback);
        gitActionProgressListeners.add(callback);
        return () => {
          gitActionProgressListeners.delete(callback);
        };
      },
      onStatusProgress: (callback) =>
        transport.subscribe(WS_CHANNELS.gitStatusProgress, (message) => callback(message.data)),
      onStatusInvalidated: (callback, environmentId) => {
        if (environmentId && environmentId !== LOCAL_ENVIRONMENT_ID)
          return subscribeRemotePush(environmentId, WS_CHANNELS.gitStatusInvalidated, callback);
        gitStatusInvalidatedListeners.add(callback);
        return () => {
          gitStatusInvalidatedListeners.delete(callback);
        };
      },
    },
    review: {
      previewDiff: requestMethod(WS_METHODS.reviewPreviewDiff),
    },
    contextMenu: {
      show: async <T extends string>(
        items: readonly ContextMenuItem<T>[],
        position?: { x: number; y: number },
        fileAction?: { editorTarget: string },
      ): Promise<T | null> => {
        if (fileAction)
          localPathBridge(
            { environmentId: visibleEnvironmentId(), path: fileAction.editorTarget },
            () => undefined,
          );
        if (window.desktopBridge) {
          return (
            fileAction
              ? window.desktopBridge.showContextMenu(items, position, fileAction)
              : window.desktopBridge.showContextMenu(items, position)
          ) as Promise<T | null>;
        }
        return showContextMenuFallback(items, position);
      },
    },
    server: {
      reportClientDiagnostics: (input) =>
        transport.request(WS_METHODS.serverReportClientDiagnostics, input, { trackLatency: false }),
      getClaudeTranscriptRepair: (input) =>
        transport.request(WS_METHODS.serverGetClaudeTranscriptRepair, input),
      repairClaudeTranscript: (input) =>
        transport.request(WS_METHODS.serverRepairClaudeTranscript, input),
      undoClaudeTranscriptRepair: (input) =>
        transport.request(WS_METHODS.serverUndoClaudeTranscriptRepair, input),
      getConfig: async (environmentId) =>
        decodeServerConfig(
          environmentId && environmentId !== LOCAL_ENVIRONMENT_ID
            ? await transport.request(WS_METHODS.serverGetConfig, { environmentId })
            : await transport.request(WS_METHODS.serverGetConfig),
        ),
      getHealth: async () =>
        decodeServerHealth(await transport.request(WS_METHODS.serverGetHealth)),
      getResourceUsage: async (input, context) =>
        decodeResourceUsage(
          await transport.request(WS_METHODS.serverGetResourceUsage, input, context),
        ),
      captureCpuProfile: async (input) =>
        decodeCpuProfileArtifact(
          await transport.request(WS_METHODS.serverCaptureCpuProfile, input),
        ),
      listProfileArtifacts: async () =>
        decodeCpuProfileArtifacts(await transport.request(WS_METHODS.serverListProfileArtifacts)),
      getDoctorReport: async () =>
        decodeServerDoctorReport(await transport.request(WS_METHODS.serverGetDoctorReport)),
      getProjectSettings: requestMethod(WS_METHODS.serverGetProjectSettings),
      migrateClientSetting: (input) =>
        transport.request(WS_METHODS.serverMigrateClientSetting, input),
      updateSettings: requestMethod(WS_METHODS.serverUpdateSettings),
      refreshProviders: (input = {}) => transport.request(WS_METHODS.serverRefreshProviders, input),
      checkProviderUpdates: (input = {}) =>
        transport.request(WS_METHODS.serverCheckProviderUpdates, input),
      runProviderUpdate: requestMethod(WS_METHODS.serverRunProviderUpdate),
      codexConfiguration: (input) => transport.request(WS_METHODS.serverCodexConfiguration, input),
      getProviderInventory: (input) =>
        transport.request(WS_METHODS.serverGetProviderInventory, input),
      saveProviderFeedback: (input) =>
        transport.request(WS_METHODS.serverSaveProviderFeedback, input),
      trustProviderHooks: (input) => transport.request(WS_METHODS.serverTrustProviderHooks, input),
      validateHarnesses: requestMethod(WS_METHODS.serverValidateHarnesses),
      upsertKeybinding: requestKeybindingMutation(WS_METHODS.serverUpsertKeybinding),
      addKeybinding: requestKeybindingMutation(WS_METHODS.serverAddKeybinding),
      updateKeybinding: requestKeybindingMutation(WS_METHODS.serverUpdateKeybinding),
      removeKeybinding: requestKeybindingMutation(WS_METHODS.serverRemoveKeybinding),
      resetKeybindings: (input = {}) =>
        requestKeybindingMutation(WS_METHODS.serverResetKeybindings)(input),
    },
    mcp: {
      getCommonConfig: requestMethod(WS_METHODS.mcpGetCommonConfig),
      getProjectConfig: requestMethod(WS_METHODS.mcpGetProjectConfig),
      replaceCommonConfig: requestMethod(WS_METHODS.mcpReplaceCommonConfig),
      replaceProjectConfig: requestMethod(WS_METHODS.mcpReplaceProjectConfig),
      getEffectiveConfig: requestMethod(WS_METHODS.mcpGetEffectiveConfig),
      getProviderStatus: requestMethod(WS_METHODS.mcpGetProviderStatus),
      getServerStatuses: requestMethod(WS_METHODS.mcpGetServerStatuses),
      listImportCandidates: requestMethod(WS_METHODS.mcpListImportCandidates),
      probeServer: requestMethod(WS_METHODS.mcpProbeServer),
      storeSecret: requestMethod(WS_METHODS.mcpStoreSecret),
      inspectServer: requestMethod(WS_METHODS.mcpInspectServer),
      reconnectServer: requestMethod(WS_METHODS.mcpReconnectServer),
      // The policy gives Codex logins the OAuth window and others the default deadline.
      startLogin: async (input) =>
        Schema.decodeUnknownSync(McpLoginStatusResult)(
          await transport.request(WS_METHODS.mcpStartLogin, input),
        ),
      getLoginStatus: async (input) =>
        Schema.decodeUnknownSync(McpLoginStatusResult)(
          await transport.request(WS_METHODS.mcpGetLoginStatus, input),
        ),
      applyToLiveSessions: requestMethod(WS_METHODS.mcpApplyToLiveSessions),
      getHubStatus: requestMethod(WS_METHODS.mcpGetHubStatus),
      reconnectHubServer: requestMethod(WS_METHODS.mcpReconnectHubServer),
      getHubAuthStatus: requestMethod(WS_METHODS.mcpGetHubAuthStatus),
      startHubSignIn: requestMethod(WS_METHODS.mcpStartHubSignIn),
      completeHubSignIn: requestMethod(WS_METHODS.mcpCompleteHubSignIn),
      signOutHubServer: requestMethod(WS_METHODS.mcpSignOutHubServer),
      listToolPins: requestMethod(WS_METHODS.mcpListToolPins),
      acceptToolChanges: requestMethod(WS_METHODS.mcpAcceptToolChanges),
      listActivity: requestMethod(WS_METHODS.mcpListActivity),
      getThreadServers: requestMethod(WS_METHODS.mcpGetThreadServers),
      setThreadServerEnabled: requestMethod(WS_METHODS.mcpSetThreadServerEnabled),
      listComposerPrompts: requestMethod(WS_METHODS.mcpListComposerPrompts),
      getComposerPrompt: requestMethod(WS_METHODS.mcpGetComposerPrompt),
      completeComposerPrompt: requestMethod(WS_METHODS.mcpCompleteComposerPrompt),
      listComposerResources: requestMethod(WS_METHODS.mcpListComposerResources),
      readComposerResource: requestMethod(WS_METHODS.mcpReadComposerResource),
      searchCatalog: requestMethod(WS_METHODS.mcpSearchCatalog),
      getRepositoryServers: requestMethod(WS_METHODS.mcpGetRepositoryServers),
      setRepositoryServerTrust: requestMethod(WS_METHODS.mcpSetRepositoryServerTrust),
      onStatusUpdated: (callback) => {
        mcpStatusUpdatedListeners.add(callback);
        return () => {
          mcpStatusUpdatedListeners.delete(callback);
        };
      },
    },
    storage: {
      getUsage: (input = {}) => transport.request(WS_METHODS.storageGetUsage, input),
      getStatus: () => transport.request(WS_METHODS.storageGetStatus, {}),
      getTargets: (input) => transport.request(WS_METHODS.storageGetTargets, input),
      getOperation: (input, context) =>
        transport.request(WS_METHODS.storageGetOperation, input, context),
      cleanup: (input) => transport.request(WS_METHODS.storageCleanup, input),
      cancelCleanup: (input) => transport.request(WS_METHODS.storageCancelCleanup, input),
      scheduleCompaction: (input) => transport.request(WS_METHODS.storageScheduleCompaction, input),
      automationDryRun: () => transport.request(WS_METHODS.storageAutomationDryRun, {}),
      automationAudit: (input = {}, context) =>
        transport.request(WS_METHODS.storageAutomationAudit, input, context),
      onInvalidated: (callback) => {
        storageInvalidatedListeners.add(callback);
        return () => {
          storageInvalidatedListeners.delete(callback);
        };
      },
      onStatusUpdated: (callback) => {
        storageStatusUpdatedListeners.add(callback);
        return () => {
          storageStatusUpdatedListeners.delete(callback);
        };
      },
      getDiskSpace: (input = {}) => transport.request(WS_METHODS.storageGetDiskSpace, input),
      onDiskSpaceUpdated: (callback) => onStorageDiskSpaceUpdated(callback),
    },
    worktrees: {
      moveThread: (input) =>
        transport.request(WS_METHODS.worktreesMoveThread, input, { timeoutMs: null }),
      discardMovedChanges: requestMethod(WS_METHODS.worktreesDiscardMovedChanges),
      list: requestMethod(WS_METHODS.worktreesList),
      switchWorkspace: (input) =>
        transport.request(WS_METHODS.worktreesSwitchWorkspace, input, { timeoutMs: null }),
      getTransition: requestMethod(WS_METHODS.worktreesGetTransition),

      inspect: requestMethod(WS_METHODS.worktreesInspect),
      remove: requestMethod(WS_METHODS.worktreesRemove),
      threadState: requestMethod(WS_METHODS.worktreesThreadState),
      switchAvailability: requestMethod(WS_METHODS.worktreesSwitchAvailability),
      recover: requestMethod(WS_METHODS.worktreesRecover),
    },
    worktreeSetup: {
      subscribe: requestMethod(WS_METHODS.worktreeSetupSubscribe),
      cancel: requestMethod(WS_METHODS.worktreeSetupCancel),
      retry: requestMethod(WS_METHODS.worktreeSetupRetry),
      workLocally: requestMethod(WS_METHODS.worktreeSetupWorkLocally),
      rerunScript: requestMethod(WS_METHODS.worktreeSetupRerunScript),
      onUpdated: (callback, environmentId) => {
        if (environmentId && environmentId !== LOCAL_ENVIRONMENT_ID)
          return subscribeRemotePush(environmentId, WS_CHANNELS.worktreeSetupUpdated, callback);
        worktreeSetupUpdatedListeners.add(callback);
        return () => {
          worktreeSetupUpdatedListeners.delete(callback);
        };
      },
    },
    threadOrchestrator: {
      attention: () => transport.request(WS_METHODS.threadOrchestratorAttention),
      sidebar: () => transport.request(WS_METHODS.threadOrchestratorSidebar),
      get: requestMethod(WS_METHODS.threadOrchestratorGet),
      start: requestMethod(WS_METHODS.threadOrchestratorStart),
      control: requestMethod(WS_METHODS.threadOrchestratorControl),
      respond: requestMethod(WS_METHODS.threadOrchestratorRespond),
      onChanged: (callback) =>
        transport.subscribe(WS_CHANNELS.threadOrchestratorChanged, (message) =>
          callback(message.data),
        ),
    },
    scheduledTasks: {
      list: requestMethod(WS_METHODS.scheduledTasksList),
      get: requestMethod(WS_METHODS.scheduledTasksGet),
      create: requestMethod(WS_METHODS.scheduledTasksCreate),
      update: requestMethod(WS_METHODS.scheduledTasksUpdate),
      delete: requestMethod(WS_METHODS.scheduledTasksDelete),
      setEnabled: requestMethod(WS_METHODS.scheduledTasksSetEnabled),
      runNow: requestMethod(WS_METHODS.scheduledTasksRunNow),
      listRuns: requestMethod(WS_METHODS.scheduledTasksListRuns),
      findRunForTurn: requestMethod(WS_METHODS.scheduledTasksFindRunForTurn),
      previewSchedule: requestMethod(WS_METHODS.scheduledTasksPreviewSchedule),
      resolveRun: requestMethod(WS_METHODS.scheduledTasksResolveRun),
      claimNotifications: requestMethod(WS_METHODS.scheduledTasksClaimNotifications),
      acknowledgeNotifications: requestMethod(WS_METHODS.scheduledTasksAcknowledgeNotifications),
      onChanged: (callback) =>
        transport.subscribe(WS_CHANNELS.scheduledTasksChanged, (message) => callback(message.data)),
    },
    nextTurnQueue: {
      list: requestMethod(WS_METHODS.nextTurnQueueList),
      submit: requestMethod(WS_METHODS.nextTurnQueueSubmit),
      summary: (context) => transport.request(WS_METHODS.nextTurnQueueSummary, undefined, context),
      update: requestMethod(WS_METHODS.nextTurnQueueUpdate),
      cancel: requestMethod(WS_METHODS.nextTurnQueueCancel),
      reorder: requestMethod(WS_METHODS.nextTurnQueueReorder),
      retry: requestMethod(WS_METHODS.nextTurnQueueRetry),
      promote: requestMethod(WS_METHODS.nextTurnQueuePromote),
      steer: requestMethod(WS_METHODS.nextTurnQueueSteer),
      setPaused: requestMethod(WS_METHODS.nextTurnQueueSetPaused),
      scheduleUsageLimitResume: (input) =>
        transport.request(WS_METHODS.nextTurnQueueScheduleUsageLimitResume, input),
      resendAuthFailedTurn: (input) =>
        transport.request(WS_METHODS.nextTurnQueueResendAuthFailedTurn, input),
      cancelUsageLimitResume: (input) =>
        transport.request(WS_METHODS.nextTurnQueueCancelUsageLimitResume, input),
      refreshUsageLimitResume: (input) =>
        transport.request(WS_METHODS.nextTurnQueueRefreshUsageLimitResume, input),
      duplicate: requestMethod(WS_METHODS.nextTurnQueueDuplicate),
      refreshGate: requestMethod(WS_METHODS.nextTurnQueueRefreshGate),
      diagnostics: requestMethod(WS_METHODS.nextTurnQueueDiagnostics),
      setSendCondition: requestMethod(WS_METHODS.nextTurnQueueSetSendCondition),
      clear: requestMethod(WS_METHODS.nextTurnQueueClear),
      restore: requestMethod(WS_METHODS.nextTurnQueueRestore),
      recheckDelivery: requestMethod(WS_METHODS.nextTurnQueueRecheckDelivery),
      retryDelivery: requestMethod(WS_METHODS.nextTurnQueueRetryDelivery),
      discardDelivery: requestMethod(WS_METHODS.nextTurnQueueDiscardDelivery),
      onUpdated: (callback) => {
        nextTurnQueueUpdatedListeners.add(callback);
        return () => {
          nextTurnQueueUpdatedListeners.delete(callback);
        };
      },
      onSummaryUpdated: (callback) => {
        nextTurnQueueSummaryUpdatedListeners.add(callback);
        return () => {
          nextTurnQueueSummaryUpdatedListeners.delete(callback);
        };
      },
      onHoldPlaced: (callback) => {
        queueHoldPlacementListeners.add(callback);
        return () => {
          queueHoldPlacementListeners.delete(callback);
        };
      },
    },
    globalSearch: {
      query: requestMethod(WS_METHODS.globalSearchQuery),
    },
    agentBridge: {
      getState: () => transport.request(AGENT_BRIDGE_WS_METHODS.getState, {}),
      setSchedulingGrant: (input) =>
        transport.request(AGENT_BRIDGE_WS_METHODS.setSchedulingGrant, input),
      onStateChanged: (callback) => {
        agentBridgeStateChangedListeners.add(callback);
        return () => {
          agentBridgeStateChangedListeners.delete(callback);
        };
      },
      getTasks: (input) => transport.request(AGENT_BRIDGE_WS_METHODS.getTasks, input),
      getTask: (taskId) => transport.request(AGENT_BRIDGE_WS_METHODS.getTask, { taskId }),
      getTaskActivities: (input) =>
        transport.request(AGENT_BRIDGE_WS_METHODS.getTaskActivities, input),
      createTask: (input) => transport.request(AGENT_BRIDGE_WS_METHODS.createTask, input),
      replyToTask: (input) => transport.request(AGENT_BRIDGE_WS_METHODS.replyToTask, input),
      pauseTask: (input) => transport.request(AGENT_BRIDGE_WS_METHODS.pauseTask, input),
      resumeTask: (input) => transport.request(AGENT_BRIDGE_WS_METHODS.resumeTask, input),
      cancelTask: (input) => transport.request(AGENT_BRIDGE_WS_METHODS.cancelTask, input),
    },
    upstreamPorts: {
      // Every method forwards its input (or `{}`) unchanged. Generated to keep
      // the startup bundle small; the mapped type fails to compile if the
      // method table and the NativeApi namespace drift apart.
      ...(Object.fromEntries(
        Object.entries(UPSTREAM_PORTS_WS_METHODS).map(([name, method]) => [
          name,
          (input?: unknown, context?: RequestContext) =>
            transport.request(method, input ?? {}, context),
        ]),
      ) as {
        [Name in keyof typeof UPSTREAM_PORTS_WS_METHODS]: NativeApi["upstreamPorts"][Name];
      }),
      onChanged: (callback) => {
        upstreamPortsChangedListeners.add(callback);
        return () => {
          upstreamPortsChangedListeners.delete(callback);
        };
      },
    },
    agents: {
      readTranscript: (input) => transport.request(AGENTS_WS_METHODS.readTranscript, input),
      getSnapshot: (input) => transport.request(AGENTS_WS_METHODS.getSnapshot, input ?? {}),
      dismiss: (input) => transport.request(AGENTS_WS_METHODS.dismiss, input),
      onSnapshotUpdated: (callback) => {
        agentsSnapshotUpdatedListeners.add(callback);
        const latest = transport.getLatestPush(AGENTS_WS_CHANNELS.snapshotUpdated)?.data ?? null;
        if (latest) callback(latest);
        return () => {
          agentsSnapshotUpdatedListeners.delete(callback);
        };
      },
    },
    usage: {
      consumeResetCredit: (input) => transport.request(USAGE_WS_METHODS.consumeResetCredit, input),
      getAccounts: (input, context) =>
        transport.request(USAGE_WS_METHODS.getAccounts, input, context),
      getSummary: (input, context) =>
        transport.request(USAGE_WS_METHODS.getSummary, input, context),
      getQuotaHistory: () => transport.request(USAGE_WS_METHODS.getQuotaHistory, {}),
      analyzeClaudeUsage: (input) => transport.request(USAGE_WS_METHODS.analyzeClaudeUsage, input),
      getThreadTurns: (input, context) =>
        transport.request(USAGE_WS_METHODS.getThreadTurns, input, context),
    },
    nativeOperations: {
      markRead: (input) => transport.request(NATIVE_OPERATION_WS_METHODS.markRead, input),
      historyRecovery: (input) =>
        transport.request(NATIVE_OPERATION_WS_METHODS.historyRecovery, input),
      resolve: (input) => transport.request(NATIVE_OPERATION_WS_METHODS.resolve, input),
      fork: (input) => transport.request(NATIVE_OPERATION_WS_METHODS.fork, input),
      execute: (input) => transport.request(NATIVE_OPERATION_WS_METHODS.execute, input),
      list: (input) => transport.request(NATIVE_OPERATION_WS_METHODS.list, input),
      inspect: (input) => transport.request(NATIVE_OPERATION_WS_METHODS.inspect, input),
    },
    elicitation: {
      submit: (input) => transport.request(ELICITATION_WS_METHODS.submit, input),
    },
    workflowPlatform: {
      listTemplates: () => transport.request(WS_METHODS.workflowPlatformListTemplates),
      createRun: requestMethod(WS_METHODS.workflowPlatformCreateRun),
      inspectRun: requestMethod(WS_METHODS.workflowPlatformInspectRun),
    },
    prHub: {
      listAccounts: () => transport.request(PR_HUB_WS_METHODS.listAccounts, {}),
      saveAccount: (input) => transport.request(PR_HUB_WS_METHODS.saveAccount, input),
      removeAccount: async (input) => {
        await transport.request(PR_HUB_WS_METHODS.removeAccount, input);
        await clearPrHubReadCache();
      },
      listAccountRouting: () => transport.request(PR_HUB_WS_METHODS.listAccountRouting, {}),
      setAccountRouting: (input) => transport.request(PR_HUB_WS_METHODS.setAccountRouting, input),
      removeAccountRouting: (input) =>
        transport.request(PR_HUB_WS_METHODS.removeAccountRouting, input),
      peek: (input) => transport.request(PR_HUB_WS_METHODS.peek, input),
      getStack: (input) => transport.request(PR_HUB_WS_METHODS.getStack, input),
      getViewedFiles: (input) => transport.request(PR_HUB_WS_METHODS.getViewedFiles, input),
      setViewedFile: (input) => transport.request(PR_HUB_WS_METHODS.setViewedFile, input),
      getThreadLinks: (input) => transport.request(PR_HUB_WS_METHODS.getThreadLinks, input),
      getThreadsForPr: (input) => transport.request(PR_HUB_WS_METHODS.getThreadsForPr, input),
      prepareOperation: (input) => transport.request(PR_HUB_WS_METHODS.prepareOperation, input),
      submitOperation: (input) => transport.request(PR_HUB_WS_METHODS.submitOperation, input),
      getOperation: (input) => transport.request(PR_HUB_WS_METHODS.getOperation, input),
      recoverOperation: (input) => transport.request(PR_HUB_WS_METHODS.recoverOperation, input),
      cancelOperation: (input) => transport.request(PR_HUB_WS_METHODS.cancelOperation, input),
      listReviewerCandidates: (input) =>
        transport.request(PR_HUB_WS_METHODS.listReviewerCandidates, input),
      completions: (input) => transport.request(PR_HUB_WS_METHODS.completions, input),
      getChecks: (input) => transport.request(PR_HUB_WS_METHODS.getChecks, input),
      getCheckLog: (input) => transport.request(PR_HUB_WS_METHODS.getCheckLog, input),

      claimNotifications: (input) => requestPrHub(PR_HUB_WS_METHODS.claimNotifications, input),
      acknowledgeNotifications: (input) =>
        requestPrHub(PR_HUB_WS_METHODS.acknowledgeNotifications, input),
      getOverview: (input = {}) => requestPrHubOverview(PR_HUB_WS_METHODS.getOverview, input),
      listPullRequests: (input) => requestPrHub(PR_HUB_WS_METHODS.listPullRequests, input),
      refresh: (input) => requestPrHubOverview(PR_HUB_WS_METHODS.refresh, input),
      approve: (input) => requestPrHub(PR_HUB_WS_METHODS.approve, input),
      requestChanges: (input) => requestPrHub(PR_HUB_WS_METHODS.requestChanges, input),
      comment: (input) => requestPrHub(PR_HUB_WS_METHODS.comment, input),
      merge: (input) => requestPrHub(PR_HUB_WS_METHODS.merge, input),
      markReady: (input) => requestPrHub(PR_HUB_WS_METHODS.markReady, input),
      reRequestReview: (input) => requestPrHub(PR_HUB_WS_METHODS.reRequestReview, input),
      snooze: (input) => requestPrHub(PR_HUB_WS_METHODS.snooze, input),
      unsnooze: (input) => requestPrHub(PR_HUB_WS_METHODS.unsnooze, input),
      ignore: (input) => requestPrHub(PR_HUB_WS_METHODS.ignore, input),
      unignore: (input) => requestPrHub(PR_HUB_WS_METHODS.unignore, input),
      bulkUpdate: (input) => requestPrHub(PR_HUB_WS_METHODS.bulkUpdate, input),
      acknowledgeAttention: (input) => requestPrHub(PR_HUB_WS_METHODS.acknowledgeAttention, input),
      markSeen: (input) => requestPrHub(PR_HUB_WS_METHODS.markSeen, input),
      markNotified: (input) => requestPrHub(PR_HUB_WS_METHODS.markNotified, input),
      analyzeAdvisories: (input = {}) => requestPrHub(PR_HUB_WS_METHODS.analyzeAdvisories, input),
      getAdvisories: (input = {}) => requestPrHub(PR_HUB_WS_METHODS.getAdvisories, input),
      getReviewGuide: (input) => requestPrHub(PR_HUB_WS_METHODS.getReviewGuide, input),
      generateReviewGuide: (input) => requestPrHub(PR_HUB_WS_METHODS.generateReviewGuide, input),
      resolveLocalCheckout: (input) => requestPrHub(PR_HUB_WS_METHODS.resolveLocalCheckout, input),
      listLocalCheckoutCandidates: (input) =>
        requestPrHub(PR_HUB_WS_METHODS.listLocalCheckoutCandidates, input),
      getDetail: (input) => requestPrHub(PR_HUB_WS_METHODS.getDetail, input),
      getTimeline: (input) => requestPrHub(PR_HUB_WS_METHODS.getTimeline, input),
      prepareComment: (input) => requestPrHub(PR_HUB_WS_METHODS.prepareComment, input),
      submitComment: (input) => requestPrHub(PR_HUB_WS_METHODS.submitComment, input),
      getCommentOperation: (input) => requestPrHub(PR_HUB_WS_METHODS.getCommentOperation, input),
      recoverComment: (input) => requestPrHub(PR_HUB_WS_METHODS.recoverComment, input),
      prepareQuickReview: (input) => requestPrHub(PR_HUB_WS_METHODS.prepareQuickReview, input),
      prepareReview: (input) => requestPrHub(PR_HUB_WS_METHODS.prepareReview, input),
      submitReview: (input) => requestPrHub(PR_HUB_WS_METHODS.submitReview, input),
      getReviewOperation: (input) => requestPrHub(PR_HUB_WS_METHODS.getReviewOperation, input),
      track: (input) => requestPrHub(PR_HUB_WS_METHODS.track, input),
      recoverReview: (input) => requestPrHub(PR_HUB_WS_METHODS.recoverReview, input),
      cancelReviewPreparation: (input) =>
        requestPrHub(PR_HUB_WS_METHODS.cancelReviewPreparation, input),
      replyReviewThread: (input) => requestPrHub(PR_HUB_WS_METHODS.replyReviewThread, input),
      getReplyOperation: (input) => requestPrHub(PR_HUB_WS_METHODS.getReplyOperation, input),
      recoverReply: (input) => requestPrHub(PR_HUB_WS_METHODS.recoverReply, input),
      getReplyDraft: (input) => requestPrHub(PR_HUB_WS_METHODS.getReplyDraft, input),
      saveReplyDraft: (input) => requestPrHub(PR_HUB_WS_METHODS.saveReplyDraft, input),
      getReviewThreads: (input) => requestPrHub(PR_HUB_WS_METHODS.getReviewThreads, input),
      setReviewThreadState: (input) => requestPrHub(PR_HUB_WS_METHODS.setReviewThreadState, input),
      getReviewDraft: (input) => requestPrHub(PR_HUB_WS_METHODS.getReviewDraft, input),
      saveReviewDraft: (input) => requestPrHub(PR_HUB_WS_METHODS.saveReviewDraft, input),
      getUnresolvedThreads: (input) => requestPrHub(PR_HUB_WS_METHODS.getUnresolvedThreads, input),
      getFiles: (input) => requestPrHub(PR_HUB_WS_METHODS.getFiles, input),
      getChangeBreakdown: (input) => requestPrHub(PR_HUB_WS_METHODS.getChangeBreakdown, input),
      updateComment: (input) => requestPrHub(PR_HUB_WS_METHODS.updateComment, input),
      setReaction: (input) => requestPrHub(PR_HUB_WS_METHODS.setReaction, input),
      changeReviewers: (input) => requestPrHub(PR_HUB_WS_METHODS.changeReviewers, input),
      updateBranch: (input) => requestPrHub(PR_HUB_WS_METHODS.updateBranch, input),
      clearData: async (input = {}) => {
        const result = await requestPrHub<Awaited<ReturnType<NativeApi["prHub"]["clearData"]>>>(
          PR_HUB_WS_METHODS.clearData,
          input,
        );
        await clearPrHubReadCache();
        return result;
      },
      onChanged: (callback) => onPrHubChanged(callback),
      onAdvisoriesUpdated: (callback) => onPrHubAdvisoriesUpdated(callback),
    },
    orchestration: {
      getLatestSequence: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getLatestSequence, input),
      getSnapshot: () => transport.request(ORCHESTRATION_WS_METHODS.getSnapshot),
      getStartupSnapshot: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getStartupSnapshot, input),
      searchThread: (input) => transport.request(ORCHESTRATION_WS_METHODS.searchThread, input),
      getThreadTailDetails: (input, context) =>
        transport.request(ORCHESTRATION_WS_METHODS.getThreadTailDetails, input, context),
      getRewindDrafts: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getRewindDrafts, input),
      getThreadPeek: (input, context) =>
        transport.request(ORCHESTRATION_WS_METHODS.getThreadPeek, input, context),
      getThreadPeeks: (input, context) =>
        transport.request(ORCHESTRATION_WS_METHODS.getThreadPeeks, input, context),
      getThreadHistoryPage: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getThreadHistoryPage, input),
      getThreadDetails: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getThreadDetails, input),
      dispatchCommand: (command) =>
        transport.request(ORCHESTRATION_WS_METHODS.dispatchCommand, { command }),
      getTurnDiff: (input) => transport.request(ORCHESTRATION_WS_METHODS.getTurnDiff, input),
      retryCheckpointCapture: requestMethod(ORCHESTRATION_WS_METHODS.retryCheckpointCapture),
      getFullThreadDiff: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getFullThreadDiff, input),
      getThreadCommandExecutions: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getThreadCommandExecutions, input),
      getThreadCommandExecution: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getThreadCommandExecution, input),
      getThreadFileChanges: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getThreadFileChanges, input),
      getThreadFileChange: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.getThreadFileChange, input),
      createWorkflow: (input) => transport.request(ORCHESTRATION_WS_METHODS.createWorkflow, input),
      archiveWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.archiveWorkflow, input),
      unarchiveWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.unarchiveWorkflow, input),
      createCodeReviewWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.createCodeReviewWorkflow, input),
      createInvestigationWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.createInvestigationWorkflow, input),
      archiveCodeReviewWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.archiveCodeReviewWorkflow, input),
      archiveInvestigationWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.archiveInvestigationWorkflow, input),
      unarchiveCodeReviewWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.unarchiveCodeReviewWorkflow, input),
      unarchiveInvestigationWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.unarchiveInvestigationWorkflow, input),
      deleteWorkflow: (input) => transport.request(ORCHESTRATION_WS_METHODS.deleteWorkflow, input),
      deleteCodeReviewWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.deleteCodeReviewWorkflow, input),
      deleteInvestigationWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.deleteInvestigationWorkflow, input),
      skipDocumentReaderPass: async (input) => {
        await transport.request(ORCHESTRATION_WS_METHODS.skipDocumentReaderPass, input);
        return { status: "completed" };
      },
      retryWorkflow: async (input) =>
        decodeRetryWorkflowResult(
          await transport.request(ORCHESTRATION_WS_METHODS.retryWorkflow, input),
        ),
      retryCodeReviewWorkflow: (input) =>
        transport
          .request(ORCHESTRATION_WS_METHODS.retryCodeReviewWorkflow, input)
          .then(decodeRetryWorkflowResult),
      postCodeReviewWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.postCodeReviewWorkflow, input),
      retryInvestigationWorkflow: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.retryInvestigationWorkflow, input),
      startImplementation: (input) =>
        transport.request(ORCHESTRATION_WS_METHODS.startImplementation, input),
      onDomainEvent: (callback) =>
        transport.subscribe(ORCHESTRATION_WS_CHANNELS.domainEvent, (message) =>
          callback(message.data),
        ),
    },
  };

  instance = { api, transport };
  return api;
}

export function onMcpStatusUpdated(
  listener: (payload: McpStatusUpdatedPayload) => void,
  environmentId?: string,
): () => void {
  if (environmentId && environmentId !== LOCAL_ENVIRONMENT_ID)
    return subscribeRemotePush(environmentId, WS_CHANNELS.mcpStatusUpdated, listener);
  mcpStatusUpdatedListeners.add(listener);

  const latestPush = instance?.transport.getLatestPush(WS_CHANNELS.mcpStatusUpdated)?.data ?? null;
  if (latestPush) {
    try {
      listener(latestPush);
    } catch {
      // Swallow listener errors
    }
  }

  return () => {
    mcpStatusUpdatedListeners.delete(listener);
  };
}

/** Replays the latest pushed status on subscribe, like the other latest-state channels. */
export function onStorageDiskSpaceUpdated(
  listener: (payload: DiskSpaceStatus) => void,
): () => void {
  storageDiskSpaceUpdatedListeners.add(listener);

  const latestPush =
    instance?.transport.getLatestPush(WS_CHANNELS.storageDiskSpaceUpdated)?.data ?? null;
  if (latestPush) {
    try {
      listener(latestPush);
    } catch {
      // Swallow listener errors
    }
  }

  return () => {
    storageDiskSpaceUpdatedListeners.delete(listener);
  };
}

export function onStorageInvalidated(
  listener: (payload: StorageInvalidatedPayload) => void,
): () => void {
  storageInvalidatedListeners.add(listener);

  const latestPush =
    instance?.transport.getLatestPush(WS_CHANNELS.storageInvalidated)?.data ?? null;
  if (latestPush) {
    try {
      listener(latestPush);
    } catch {
      // Swallow listener errors
    }
  }

  return () => {
    storageInvalidatedListeners.delete(listener);
  };
}
