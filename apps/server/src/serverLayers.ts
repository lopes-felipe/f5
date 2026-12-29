import {
  ProviderNativeHistory,
  ProviderNativeHistoryLive,
} from "./provider/ProviderNativeHistory.ts";
import { ProviderNativeHistoryWorkerLive } from "./orchestration/Layers/ProviderNativeHistory.ts";
import {
  ProviderContinuationRequests,
  ProviderContinuationRequestsLive,
} from "./provider/ProviderContinuationRequests.ts";
import { ProviderContinuationWorkerLive } from "./provider/ProviderContinuationWorker.ts";
import { McpAppServiceLive } from "./mcpApps/McpAppService.ts";
import { ThreadSettlementServiceLive } from "./orchestration/Layers/ThreadSettlementService.ts";
import { PullRequestWatchServiceLive } from "./orchestration/Layers/PullRequestWatchService.ts";
import { ShipPolicyAutopilotLive } from "./orchestration/Layers/ShipPolicyAutopilot.ts";
import { StalledTurnContinuationLive } from "./orchestration/Layers/StalledTurnContinuation.ts";
import { ThreadMcpBroker, ThreadMcpBrokerLive } from "./mcp/threadMcpTools.ts";
import { PrHubReviewGuideServiceLive } from "./prHub/Layers/PrHubReviewGuideService.ts";
import { WorkspaceTransitionsLive } from "./persistence/Layers/WorkspaceTransitions.ts";
import { WorkspaceTransitionLive } from "./project/Layers/WorkspaceTransition.ts";
import { WorktreePreparationsLive } from "./persistence/Layers/WorktreePreparations.ts";
import { WorktreePreparationLive } from "./project/Layers/WorktreePreparation.ts";
import { WorktreeManagerLive } from "./project/Layers/WorktreeManager.ts";
import {
  ComputerAutomationBroker,
  ComputerAutomationBrokerLive,
} from "./computer/ComputerAutomationBroker";
import { AgentControlPauseLive, AgentControlPauseService } from "./mcp/agentControlPause";
import { WorktreeSetupLive } from "./project/Layers/WorktreeSetup.ts";
import { DefaultBranchAutoPullLive } from "./git/DefaultBranchAutoPull.ts";
import { StorageCleanupWorkerLive } from "./storage/StorageCleanupWorker.ts";
import { DiskSpaceMonitor, DiskSpaceMonitorLive } from "./storage/DiskSpaceMonitor.ts";
import { WorktreeSetupGateLive } from "./project/Services/WorktreeSetupGate.ts";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore";
import { PrHubRepositoryLive } from "./prHub/Layers/PrHubRepository.ts";
import { PrHubJobCoordinatorLive } from "./prHub/Layers/PrHubJobCoordinator.ts";
import { PrHubDiscoveryLive } from "./prHub/Layers/PrHubDiscovery.ts";
import { PrHubReviewOperationsLive } from "./prHub/Layers/PrHubReviewOperations.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Layer, Path, PlatformError } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ChildProcessSpawner } from "effect/unstable/process";

import { makeServerGitLayers } from "./serverGitLayers.ts";
import { ServerConfig } from "./config";
import { OrchestrationCommandReceiptRepositoryLive } from "./persistence/Layers/OrchestrationCommandReceipts";
import { OrchestrationEventStoreLive } from "./persistence/Layers/OrchestrationEventStore";
import { ProviderSessionRuntimeRepositoryLive } from "./persistence/Layers/ProviderSessionRuntime";
import { ProviderHandoffStateRepositoryLive } from "./persistence/Layers/ProviderHandoffState";
import { ProviderTerminalEventRepositoryLive } from "./persistence/Layers/ProviderTerminalEvents";
import { ProviderTerminalEventRepository } from "./persistence/Services/ProviderTerminalEvents";
import { ProjectMcpConfigRepositoryLive } from "./persistence/Layers/ProjectMcpConfigs";
import { ProjectionProjectRepositoryLive } from "./persistence/Layers/ProjectionProjects";
import { ProjectionThreadRepositoryLive } from "./persistence/Layers/ProjectionThreads";
import { ProjectionThreadSessionRepositoryLive } from "./persistence/Layers/ProjectionThreadSessions";
import { ProjectionTurnRepositoryLive } from "./persistence/Layers/ProjectionTurns";
import { OrchestrationEngineLive } from "./orchestration/Layers/OrchestrationEngine";
import { CheckpointReactorLive } from "./orchestration/Layers/CheckpointReactor";
import { OrchestrationReactorLive } from "./orchestration/Layers/OrchestrationReactor";
import { NativeSessionCleanupReactorLive } from "./orchestration/Layers/NativeSessionCleanupReactor";
import { CompactionServiceLive } from "./orchestration/Layers/CompactionService";
import { ProjectSkillSyncServiceLive } from "./orchestration/Layers/ProjectSkillSyncService";
import { ProviderCommandReactorLive } from "./orchestration/Layers/ProviderCommandReactor";
import { OrchestrationProjectionPipelineLive } from "./orchestration/Layers/ProjectionPipeline";
import { OrchestrationProjectionSnapshotQueryLive } from "./orchestration/Layers/ProjectionSnapshotQuery";
import { ProjectionWorkspaceQueryLive } from "./orchestration/Layers/ProjectionWorkspaceQuery";
import { SessionNotesServiceLive } from "./orchestration/Layers/SessionNotesService";
import { ThreadBackgroundWorkLive } from "./orchestration/Layers/ThreadBackgroundWork";
import { ThreadCommandExecutionQueryLive } from "./orchestration/Layers/ThreadCommandExecutionQuery";
import { ThreadFileChangeQueryLive } from "./orchestration/Layers/ThreadFileChangeQuery";
import { ProviderRuntimeIngestionLive } from "./orchestration/Layers/ProviderRuntimeIngestion";
import { RuntimeReceiptBusLive } from "./orchestration/Layers/RuntimeReceiptBus";
import { CodeReviewWorkflowServiceLive } from "./orchestration/Layers/CodeReviewWorkflowService";
import { InvestigationWorkflowServiceLive } from "./orchestration/Layers/InvestigationWorkflowService";
import { WorkflowServiceLive } from "./orchestration/Layers/WorkflowService";
import { WorkflowCompletionRuntimeLive } from "./orchestration/Layers/WorkflowCompletionRuntime";
import { ProviderUnsupportedError } from "./provider/Errors";
import { HarnessValidationLive } from "./provider/Layers/HarnessValidation";
import { ProviderAdapterRegistryLive } from "./provider/Layers/ProviderAdapterRegistry";
import { ProviderEventLoggers } from "./provider/Layers/ProviderEventLoggers";
import { ProviderInstanceRegistryHydrationLive } from "./provider/Layers/ProviderInstanceRegistryHydration";
import { ProviderAdvisoryProjectionLive } from "./provider/Layers/ProviderAdvisoryProjectionLive";
import { ProviderRegistryLive } from "./provider/Layers/ProviderRegistry";
import { ProviderUpdateAdvisorLive } from "./provider/Layers/ProviderUpdateAdvisorLive";
import { makeProviderServiceLive } from "./provider/Layers/ProviderService";
import { ProviderSessionDirectoryLive } from "./provider/Layers/ProviderSessionDirectory";
import { ProviderSessionReaperLive } from "./provider/Layers/ProviderSessionReaper";
import { HarnessValidation } from "./provider/Services/HarnessValidation";
import { ProviderService } from "./provider/Services/ProviderService";
import { ProviderAdapterRegistry } from "./provider/Services/ProviderAdapterRegistry";
import { ProviderAdvisoryProjection } from "./provider/Services/ProviderAdvisoryProjection";
import { ProviderInstanceRegistry } from "./provider/Services/ProviderInstanceRegistry";
import { ProviderRegistry } from "./provider/Services/ProviderRegistry";
import { ProviderUpdateAdvisor } from "./provider/Services/ProviderUpdateAdvisor";
import { makeEventNdjsonLogger } from "./provider/Layers/EventNdjsonLogger";
import { OpenCodeRuntimeLive } from "./provider/opencodeRuntime";
import { ProjectMcpConfigServiceLive } from "./mcp/ProjectMcpConfigService";
import { McpRepositoryServersLive } from "./mcp/McpRepositoryServers";
import { ProjectMcpConfigService } from "./mcp/ProjectMcpConfigService";
import { McpRuntimeService, McpRuntimeServiceLive } from "./mcp/McpRuntimeService";
import { McpRuntimeDiagnosticsLive } from "./mcp/McpRuntimeDiagnostics";
import {
  PreviewAutomationBroker,
  PreviewAutomationBrokerLive,
} from "./mcp/PreviewAutomationBroker";
import {
  PreviewMcpHttpServer,
  PreviewMcpHttpServerError,
  PreviewMcpHttpServerLive,
} from "./mcp/PreviewMcpHttpServer";
import { McpHub, McpHubLive } from "./mcp/hub/McpHub";
import { McpHubAuth, McpHubAuthLive } from "./mcp/hub/McpHubAuth";
import { McpHubGovernanceLive } from "./mcp/hub/McpHubGovernanceLive";
import { StorageMaintenanceLive } from "./storage/StorageMaintenance";
import { PrHubAdvisoryServiceLive } from "./prHub/Layers/PrHubAdvisoryService";
import { PrHubFederationLive, PrHubFederatedServiceLive } from "./prHub/Layers/PrHubFederation";
import { PrHubExtensionsLive } from "./prHub/PrHubExtensions";
import { ForgeAccountsLive } from "./sourceControl/accountRouting";

import { TerminalManagerLive } from "./terminal/Layers/Manager";
import { ProcessTableSamplerLive } from "./resources/processTableSampler.ts";
import { ResourceMonitorLive } from "./resources/ResourceMonitor.ts";
import { AgentProcessPolicyLive } from "./provider/AgentProcessPolicy.ts";
import { KeybindingsLive } from "./keybindings";
import { GitManagerLive } from "./git/Layers/GitManager";
import { GitHubCliLive } from "./git/Layers/GitHubCli";
import { TextGenerationLive } from "./git/Layers/TextGenerationLive";
import { ObservabilityLive } from "./observability/Layers/Observability";
import { ProjectSetupScriptRunnerLive } from "./project/Layers/ProjectSetupScriptRunner";
import { PtyAdapter } from "./terminal/Services/PTY";
import { ProjectionThreadCommandExecutionRepositoryLive } from "./persistence/Layers/ProjectionThreadCommandExecutions";
import { ProjectionThreadFileChangeRepositoryLive } from "./persistence/Layers/ProjectionThreadFileChanges";
import { CodexControlClientRegistryLive } from "./codex/CodexControlClientRegistry";
import { CodexMcpEventBusLive } from "./codex/CodexMcpEventBus";
import { CodexMcpSyncServiceLive } from "./codex/CodexMcpSyncService";
import { CodexOAuthManagerLive } from "./codex/CodexOAuthManager";
import { CodexControlClientRegistry } from "./codex/CodexControlClientRegistry";
import { CodexMcpEventBus } from "./codex/CodexMcpEventBus";
import { CodexMcpSyncService } from "./codex/CodexMcpSyncService";
import { CodexOAuthManager } from "./codex/CodexOAuthManager";
import { ServerSettingsLive, ServerSettingsService } from "./serverSettings";
import { NextTurnQueueStoreLive } from "./nextTurnQueue/Layers/NextTurnQueueStore";
import { NextTurnQueueDispatcherLive } from "./nextTurnQueue/Layers/NextTurnQueueDispatcher";
import { UsageServiceLive } from "./usage/Layers/UsageService";
import { ProviderTurnDeliveryRepositoryLive } from "./orchestration/Layers/ProviderTurnDeliveryRepository";
import { ProviderTurnDeliveryWorkerLive } from "./orchestration/Layers/ProviderTurnDeliveryWorker";
import { SecretStoreError } from "./auth/Services/ServerSecretStore";
import { HttpClient } from "effect/unstable/http";

type RuntimePtyAdapterLoader = {
  layer: Layer.Layer<PtyAdapter, never, FileSystem.FileSystem | Path.Path>;
};

const runtimePtyAdapterLoaders = {
  bun: async () => ({ layer: (await import("./terminal/Layers/BunPTY")).BunPtyAdapterLive }),
  node: async () => ({ layer: (await import("./terminal/Layers/NodePTY")).NodePtyAdapterLive }),
} satisfies Record<string, () => Promise<RuntimePtyAdapterLoader>>;

export function selectRuntimePtyAdapter(
  platform: NodeJS.Platform = process.platform,
  hasBunRuntime: boolean = process.versions.bun !== undefined,
): keyof typeof runtimePtyAdapterLoaders {
  return platform === "win32" || !hasBunRuntime ? "node" : "bun";
}

const makeRuntimePtyAdapterLayer = () =>
  Effect.gen(function* () {
    const runtime = selectRuntimePtyAdapter();
    const loader = runtimePtyAdapterLoaders[runtime];
    const ptyAdapterModule = yield* Effect.promise<RuntimePtyAdapterLoader>(loader);
    return ptyAdapterModule.layer;
  }).pipe(Layer.unwrap);

export function makeServerProviderLayer(): Layer.Layer<
  | ProviderService
  | HarnessValidation
  | CodexMcpEventBus
  | CodexControlClientRegistry
  | CodexMcpSyncService
  | CodexOAuthManager
  | McpRuntimeService
  | ProjectMcpConfigService
  | PreviewAutomationBroker
  | ComputerAutomationBroker
  | PreviewMcpHttpServer
  | McpHub
  | McpHubAuth
  | ThreadMcpBroker
  | ProviderRegistry
  | ProviderUpdateAdvisor
  | ProviderAdvisoryProjection
  | ProviderInstanceRegistry
  | ProviderContinuationRequests
  | ProviderNativeHistory
  | AgentControlPauseService
  | ProviderAdapterRegistry
  | ServerSettingsService
  | DiskSpaceMonitor,
  | ProviderUnsupportedError
  | PlatformError.PlatformError
  | PreviewMcpHttpServerError
  | SecretStoreError,
  | SqlClient.SqlClient
  | ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | HttpClient.HttpClient
> {
  return Effect.gen(function* () {
    const { providerEventLogPath } = yield* ServerConfig;
    const nativeEventLogger = yield* makeEventNdjsonLogger(providerEventLogPath, {
      stream: "native",
    });
    const canonicalEventLogger = yield* makeEventNdjsonLogger(providerEventLogPath, {
      stream: "canonical",
    });
    const providerTerminalEventRepository = yield* ProviderTerminalEventRepository;
    const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(ProviderSessionRuntimeRepositoryLive),
    );
    const projectMcpConfigRepositoryLayer = ProjectMcpConfigRepositoryLive;
    const mcpRepositoryServersLayer = McpRepositoryServersLive.pipe(
      Layer.provide(ProjectionProjectRepositoryLive),
    );
    const projectMcpConfigServiceLayer = ProjectMcpConfigServiceLive.pipe(
      Layer.provide(projectMcpConfigRepositoryLayer),
      Layer.provide(ServerSecretStoreLive),
      Layer.provide(mcpRepositoryServersLayer),
    );
    const providerEventLoggersLayer = Layer.succeed(ProviderEventLoggers, {
      native: nativeEventLogger,
      canonical: canonicalEventLogger,
    });
    const serverSettingsLayer = ServerSettingsLive;
    const agentProcessPolicyLayer = AgentProcessPolicyLive.pipe(Layer.provide(serverSettingsLayer));
    const previewAutomationBrokerLayer = PreviewAutomationBrokerLive.pipe(
      Layer.provide(serverSettingsLayer),
      Layer.provide(AgentControlPauseLive),
    );
    const computerAutomationBrokerLayer = ComputerAutomationBrokerLive.pipe(
      Layer.provide(serverSettingsLayer),
      Layer.provide(AgentControlPauseLive),
    );
    const previewMcpHttpServerLayer = PreviewMcpHttpServerLive.pipe(
      Layer.provide(ThreadMcpBrokerLive),
      Layer.provide(computerAutomationBrokerLayer),
      Layer.provide(previewAutomationBrokerLayer),
    );
    const codexMcpEventBusLayer = CodexMcpEventBusLive;
    // Ask policy, tool pins, conversation toggles and the call log; the provider
    // service shows its approvals and routes the answers back.
    const mcpHubGovernanceLayer = McpHubGovernanceLive.pipe(Layer.provide(codexMcpEventBusLayer));
    // Mounted on the same loopback listener; pushes status over the MCP event bus.
    const mcpHubLayer = McpHubLive.pipe(
      Layer.provide(previewMcpHttpServerLayer),
      Layer.provide(codexMcpEventBusLayer),
      Layer.provide(ServerSecretStoreLive),
      Layer.provide(mcpHubGovernanceLayer),
      Layer.provide(projectMcpConfigServiceLayer),
    );
    // Sign-in shares the hub's token storage, so a new token reaches open connections.
    const mcpHubAuthLayer = McpHubAuthLive.pipe(
      Layer.provide(mcpHubLayer),
      Layer.provide(codexMcpEventBusLayer),
      Layer.provide(projectMcpConfigServiceLayer),
    );
    const providerInstanceRegistryLayer = ProviderInstanceRegistryHydrationLive.pipe(
      Layer.provide(mcpHubLayer),
      Layer.provide(ProviderContinuationRequestsLive),
      Layer.provide(ProviderNativeHistoryLive),
      Layer.provide(ThreadMcpBrokerLive),
      Layer.provide(serverSettingsLayer),
      Layer.provide(providerEventLoggersLayer),
      Layer.provide(agentProcessPolicyLayer),
      Layer.provide(OpenCodeRuntimeLive.pipe(Layer.provide(agentProcessPolicyLayer))),
      Layer.provide(computerAutomationBrokerLayer),
      Layer.provide(previewMcpHttpServerLayer),
      Layer.provide(previewAutomationBrokerLayer),
    );
    const adapterRegistryLayer = ProviderAdapterRegistryLive.pipe(
      Layer.provide(providerInstanceRegistryLayer),
    );
    const providerRegistryLayer = ProviderRegistryLive.pipe(
      Layer.provide(serverSettingsLayer),
      Layer.provide(providerInstanceRegistryLayer),
    );
    const codexControlClientRegistryLayer = CodexControlClientRegistryLive.pipe(
      Layer.provide(serverSettingsLayer),
      Layer.provide(ProjectionProjectRepositoryLive),
    );
    // Codex admin clients carry no F5 servers while the hub serves Codex sessions.
    const codexMcpSyncServiceLayer = CodexMcpSyncServiceLive.pipe(
      Layer.provide(codexControlClientRegistryLayer),
      Layer.provide(projectMcpConfigServiceLayer),
      Layer.provide(mcpHubLayer),
      Layer.provide(serverSettingsLayer),
    );
    const providerServiceLayer = makeProviderServiceLive({
      ...(canonicalEventLogger ? { canonicalEventLogger } : {}),
      recordTerminalEvent: providerTerminalEventRepository.record,
    }).pipe(
      Layer.provide(makeServerGitLayers().gitLayer),
      Layer.provide(adapterRegistryLayer),
      Layer.provide(providerRegistryLayer),
      Layer.provide(serverSettingsLayer),
      Layer.provide(providerSessionDirectoryLayer),
      Layer.provide(projectMcpConfigServiceLayer),
      Layer.provide(computerAutomationBrokerLayer),
      Layer.provide(previewAutomationBrokerLayer),
      Layer.provide(mcpHubGovernanceLayer),
    );
    const providerUpdateAdvisorLayer = ProviderUpdateAdvisorLive.pipe(
      Layer.provide(providerRegistryLayer),
      Layer.provide(providerInstanceRegistryLayer),
      Layer.provide(providerServiceLayer),
      Layer.provide(serverSettingsLayer),
    );
    const providerAdvisoryProjectionLayer = ProviderAdvisoryProjectionLive.pipe(
      Layer.provide(providerRegistryLayer),
      Layer.provide(providerUpdateAdvisorLayer),
    );
    const harnessValidationLayer = HarnessValidationLive.pipe(
      Layer.provide(adapterRegistryLayer),
      Layer.provide(serverSettingsLayer),
      Layer.provide(OpenCodeRuntimeLive),
    );
    const codexOAuthManagerLayer = CodexOAuthManagerLive.pipe(
      Layer.provide(providerServiceLayer),
      Layer.provide(codexControlClientRegistryLayer),
      Layer.provide(codexMcpSyncServiceLayer),
      Layer.provide(codexMcpEventBusLayer),
      Layer.provide(projectMcpConfigServiceLayer),
      Layer.provide(mcpHubLayer),
      Layer.provide(serverSettingsLayer),
    );
    const mcpRuntimeServiceLayer = McpRuntimeServiceLive.pipe(
      Layer.provide(ProjectionProjectRepositoryLive),
      Layer.provide(serverSettingsLayer),
      Layer.provide(McpRuntimeDiagnosticsLive),
      Layer.provide(providerServiceLayer),
      Layer.provide(codexControlClientRegistryLayer),
      Layer.provide(codexMcpSyncServiceLayer),
      Layer.provide(codexOAuthManagerLayer),
      Layer.provide(codexMcpEventBusLayer),
      Layer.provide(projectMcpConfigServiceLayer),
      Layer.provide(mcpHubLayer),
    );
    return Layer.mergeAll(
      ProviderContinuationRequestsLive,
      ProviderNativeHistoryLive,
      AgentControlPauseLive,
      serverSettingsLayer,
      DiskSpaceMonitorLive.pipe(Layer.provide(serverSettingsLayer)),
      providerServiceLayer,
      harnessValidationLayer,
      providerInstanceRegistryLayer,
      adapterRegistryLayer,
      providerRegistryLayer,
      providerUpdateAdvisorLayer,
      providerAdvisoryProjectionLayer,
      codexMcpEventBusLayer,
      codexControlClientRegistryLayer,
      codexMcpSyncServiceLayer,
      codexOAuthManagerLayer,
      mcpRuntimeServiceLayer,
      projectMcpConfigServiceLayer,
      mcpRepositoryServersLayer,
      previewAutomationBrokerLayer,
      computerAutomationBrokerLayer,
      previewMcpHttpServerLayer,
      mcpHubLayer,
      mcpHubAuthLayer,
      mcpHubGovernanceLayer,
      ThreadMcpBrokerLive,
    );
  }).pipe(Effect.provide(ProviderTerminalEventRepositoryLive), Layer.unwrap);
}

/** Build the server services used by WebSocket routes and background queries. */
export function makeServerRuntimeServicesLayer() {
  const forgeAccountsLayer = ForgeAccountsLive.pipe(Layer.provideMerge(ServerSecretStoreLive));
  const githubCliLayer = GitHubCliLive.pipe(Layer.provideMerge(ServerSecretStoreLive));
  const textGenerationLayer = TextGenerationLive.pipe(
    Layer.provide(ProjectionProjectRepositoryLive),
    Layer.provide(ProjectionThreadRepositoryLive),
  );

  const { gitLayer, checkpointDiffQueryLayer } = makeServerGitLayers();
  const threadCommandExecutionQueryLayer = ThreadCommandExecutionQueryLive.pipe(
    Layer.provideMerge(ProjectionThreadCommandExecutionRepositoryLive),
  );
  const threadFileChangeQueryLayer = ThreadFileChangeQueryLive.pipe(
    Layer.provideMerge(ProjectionThreadFileChangeRepositoryLive),
  );

  const terminalLayer = TerminalManagerLive.pipe(Layer.provide(makeRuntimePtyAdapterLayer()));

  const gitManagerLayer = GitManagerLive.pipe(
    Layer.provideMerge(forgeAccountsLayer),
    Layer.provideMerge(ProjectionProjectRepositoryLive),
    Layer.provideMerge(ProjectionThreadRepositoryLive),
    Layer.provideMerge(gitLayer),
    Layer.provideMerge(githubCliLayer),
    Layer.provideMerge(textGenerationLayer),
  );
  const federationLayer = PrHubFederationLive.pipe(
    Layer.provideMerge(forgeAccountsLayer),
    Layer.provide(PrHubReviewOperationsLive),
    Layer.provide(PrHubDiscoveryLive),
    Layer.provide(PrHubRepositoryLive),
    Layer.provide(PrHubJobCoordinatorLive),
    Layer.provideMerge(gitLayer),
    Layer.provideMerge(githubCliLayer),
    Layer.provideMerge(ProjectionProjectRepositoryLive),
  );
  const prHubLayer = PrHubFederatedServiceLive.pipe(Layer.provideMerge(federationLayer));
  const prHubReviewGuideLayer = PrHubReviewGuideServiceLive.pipe(
    Layer.provideMerge(federationLayer),
    Layer.provideMerge(textGenerationLayer),
  );
  const prHubExtensionsLayer = PrHubExtensionsLive.pipe(Layer.provideMerge(prHubLayer));
  const prHubAdvisoryLayer = PrHubAdvisoryServiceLive.pipe(
    Layer.provideMerge(prHubLayer),
    Layer.provideMerge(githubCliLayer),
    Layer.provideMerge(textGenerationLayer),
  );

  return Layer.mergeAll(
    OrchestrationProjectionSnapshotQueryLive,
    ProjectionWorkspaceQueryLive,
    threadCommandExecutionQueryLayer,
    threadFileChangeQueryLayer,
    checkpointDiffQueryLayer,
    gitLayer,
    gitManagerLayer,
    prHubLayer,
    prHubExtensionsLayer,
    prHubAdvisoryLayer,
    prHubReviewGuideLayer,
    terminalLayer,
    ResourceMonitorLive,
    KeybindingsLive,
    ObservabilityLive.pipe(Layer.provide(ServerSettingsLive)),
    NextTurnQueueStoreLive,
  ).pipe(Layer.provideMerge(ProcessTableSamplerLive), Layer.provideMerge(NodeServices.layer));
}

/** Build orchestration workers with the same credential-aware Git composition as server routes. */
export function makeServerOrchestrationRuntimeLayer() {
  const textGenerationLayer = TextGenerationLive.pipe(
    Layer.provide(ProjectionProjectRepositoryLive),
    Layer.provide(ProjectionThreadRepositoryLive),
  );
  const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
    Layer.provide(ProviderSessionRuntimeRepositoryLive),
  );
  const projectionSnapshotQueryLayer = OrchestrationProjectionSnapshotQueryLive;
  const threadBackgroundWorkLayer = ThreadBackgroundWorkLive.pipe(
    Layer.provideMerge(providerSessionDirectoryLayer),
  );
  // The secret store keys persisted account identities across restarts.
  const usageServiceLayer = UsageServiceLive.pipe(Layer.provide(ServerSecretStoreLive));
  const { gitLayer, checkpointDiffQueryLayer } = makeServerGitLayers();
  const orchestrationLayer = OrchestrationEngineLive.pipe(
    Layer.provide(providerSessionDirectoryLayer),
    Layer.provideMerge(WorkspaceTransitionsLive),
    Layer.provideMerge(gitLayer),
    Layer.provide(NextTurnQueueStoreLive),
    Layer.provide(projectionSnapshotQueryLayer),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  );
  const runtimeServicesLayer = Layer.mergeAll(
    orchestrationLayer,
    projectionSnapshotQueryLayer,
    providerSessionDirectoryLayer,
    RuntimeReceiptBusLive,
    ProviderTurnDeliveryRepositoryLive,
    ProviderHandoffStateRepositoryLive,
    ProjectionTurnRepositoryLive,
    OrchestrationCommandReceiptRepositoryLive,
    threadBackgroundWorkLayer,
    StorageMaintenanceLive.pipe(
      Layer.provideMerge(orchestrationLayer),
      Layer.provideMerge(gitLayer),
      Layer.provideMerge(OrchestrationEventStoreLive),
    ),
  );
  // One gate instance is shared by the queue dispatcher and the setup service.
  const worktreeSetupGateLayer = WorktreeSetupGateLive;
  const worktreePreparationLayer = WorktreePreparationLive.pipe(
    Layer.provideMerge(WorktreePreparationsLive),
    Layer.provideMerge(worktreeSetupGateLayer),
    Layer.provideMerge(NextTurnQueueStoreLive),
    Layer.provideMerge(runtimeServicesLayer),
  );
  const nextTurnQueueDispatcherLayer = NextTurnQueueDispatcherLive.pipe(
    Layer.provideMerge(WorkspaceTransitionsLive),
    Layer.provideMerge(worktreePreparationLayer),
    Layer.provideMerge(ServerSecretStoreLive),
    Layer.provideMerge(usageServiceLayer),
    Layer.provideMerge(worktreeSetupGateLayer),
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(ProjectionThreadRepositoryLive),
    Layer.provideMerge(ProjectionThreadSessionRepositoryLive),
    Layer.provideMerge(OrchestrationCommandReceiptRepositoryLive),
  );
  const workflowServiceBaseLayer = WorkflowServiceLive.pipe(
    Layer.provide(
      WorkflowCompletionRuntimeLive.pipe(
        Layer.provide(nextTurnQueueDispatcherLayer),
        Layer.provide(runtimeServicesLayer),
      ),
    ),
    Layer.provideMerge(orchestrationLayer),
    Layer.provideMerge(projectionSnapshotQueryLayer),
    Layer.provideMerge(textGenerationLayer),
    Layer.provideMerge(gitLayer),
    Layer.provideMerge(checkpointDiffQueryLayer),
  );
  const codeReviewWorkflowServiceBaseLayer = CodeReviewWorkflowServiceLive.pipe(
    Layer.provideMerge(orchestrationLayer),
    Layer.provideMerge(projectionSnapshotQueryLayer),
    Layer.provideMerge(textGenerationLayer),
  );
  const investigationWorkflowServiceBaseLayer = InvestigationWorkflowServiceLive.pipe(
    Layer.provideMerge(orchestrationLayer),
    Layer.provideMerge(projectionSnapshotQueryLayer),
    Layer.provideMerge(textGenerationLayer),
  );
  const runtimeIngestionLayer = ProviderRuntimeIngestionLive.pipe(
    // History recovery verifies projected command output before repairing it.
    Layer.provide(
      ThreadCommandExecutionQueryLive.pipe(
        Layer.provide(ProjectionThreadCommandExecutionRepositoryLive),
      ),
    ),
    Layer.provideMerge(usageServiceLayer),
    Layer.provideMerge(runtimeServicesLayer),
  );
  const providerCommandReactorLayer = ProviderCommandReactorLive.pipe(
    Layer.provideMerge(worktreePreparationLayer),
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(textGenerationLayer),
  );
  const providerTurnDeliveryWorkerLayer = ProviderTurnDeliveryWorkerLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(providerCommandReactorLayer),
  );
  const compactionServiceLayer = CompactionServiceLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
  );
  const workflowServiceLayer = workflowServiceBaseLayer.pipe(
    Layer.provideMerge(providerTurnDeliveryWorkerLayer),
    Layer.provideMerge(compactionServiceLayer),
  );
  const codeReviewWorkflowServiceLayer = codeReviewWorkflowServiceBaseLayer.pipe(
    Layer.provideMerge(providerTurnDeliveryWorkerLayer),
  );
  const investigationWorkflowServiceLayer = investigationWorkflowServiceBaseLayer.pipe(
    Layer.provideMerge(providerTurnDeliveryWorkerLayer),
  );
  const checkpointReactorLayer = CheckpointReactorLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
  );
  const projectSkillSyncServiceLayer = ProjectSkillSyncServiceLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
  );
  const sessionNotesServiceLayer = SessionNotesServiceLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
  );
  const continuationWorkerLayer = ProviderContinuationWorkerLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(NextTurnQueueStoreLive),
    Layer.provideMerge(nextTurnQueueDispatcherLayer),
  );
  const nativeHistoryWorkerLayer = ProviderNativeHistoryWorkerLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
  );
  const orchestrationReactorLayer = OrchestrationReactorLive.pipe(
    Layer.provideMerge(nativeHistoryWorkerLayer),
    Layer.provideMerge(continuationWorkerLayer),
    Layer.provideMerge(orchestrationLayer),
    Layer.provideMerge(runtimeIngestionLayer),
    Layer.provideMerge(providerCommandReactorLayer),
    Layer.provideMerge(checkpointReactorLayer),
    Layer.provideMerge(compactionServiceLayer),
    Layer.provideMerge(projectSkillSyncServiceLayer),
    Layer.provideMerge(sessionNotesServiceLayer),
    Layer.provideMerge(workflowServiceLayer),
    Layer.provideMerge(codeReviewWorkflowServiceLayer),
    Layer.provideMerge(investigationWorkflowServiceLayer),
    Layer.provideMerge(nextTurnQueueDispatcherLayer),
    Layer.provideMerge(providerTurnDeliveryWorkerLayer),
    Layer.provideMerge(
      NativeSessionCleanupReactorLive.pipe(Layer.provideMerge(runtimeServicesLayer)),
    ),
  );
  const providerSessionReaperLayer = ProviderSessionReaperLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
  );
  const projectSetupScriptRunnerLayer = ProjectSetupScriptRunnerLive.pipe(
    Layer.provideMerge(orchestrationLayer),
  );
  const workspaceTransitionLayer = WorkspaceTransitionLive.pipe(
    Layer.provideMerge(textGenerationLayer),
    Layer.provideMerge(WorkspaceTransitionsLive),
    Layer.provideMerge(worktreePreparationLayer),
    Layer.provideMerge(nextTurnQueueDispatcherLayer),
    Layer.provideMerge(worktreeSetupGateLayer),
    Layer.provideMerge(gitLayer),
  );
  const worktreeSetupLayer = WorktreeSetupLive.pipe(
    Layer.provideMerge(workspaceTransitionLayer),
    Layer.provideMerge(textGenerationLayer),
    Layer.provideMerge(worktreePreparationLayer),
    Layer.provideMerge(worktreeSetupGateLayer),
    Layer.provideMerge(nextTurnQueueDispatcherLayer),
    Layer.provideMerge(gitLayer),
  );
  const worktreeManagerLayer = WorktreeManagerLive.pipe(
    Layer.provideMerge(workspaceTransitionLayer),
    Layer.provideMerge(worktreePreparationLayer),
    Layer.provideMerge(nextTurnQueueDispatcherLayer),
    Layer.provideMerge(worktreeSetupGateLayer),
    Layer.provideMerge(gitLayer),
  );
  const storageCleanupWorkerLayer = StorageCleanupWorkerLive.pipe(
    Layer.provideMerge(nextTurnQueueDispatcherLayer),
    Layer.provideMerge(gitLayer),
  );
  const defaultBranchAutoPullLayer = DefaultBranchAutoPullLive.pipe(
    Layer.provideMerge(nextTurnQueueDispatcherLayer),
    Layer.provideMerge(gitLayer),
  );

  const pullRequestWatchLayer = PullRequestWatchServiceLive.pipe(
    Layer.provideMerge(nextTurnQueueDispatcherLayer),
  );
  return Layer.mergeAll(
    orchestrationLayer,
    threadBackgroundWorkLayer,
    usageServiceLayer,
    workflowServiceLayer,
    codeReviewWorkflowServiceLayer,
    investigationWorkflowServiceLayer,
    orchestrationReactorLayer,
    providerSessionReaperLayer,
    projectSetupScriptRunnerLayer,
    nextTurnQueueDispatcherLayer,
    providerTurnDeliveryWorkerLayer,
    worktreeSetupLayer,
    storageCleanupWorkerLayer,
    worktreeManagerLayer,
    workspaceTransitionLayer,
    defaultBranchAutoPullLayer,
    pullRequestWatchLayer,
    // Watches and reviews PRs a thread opens, per the project's ship policy.
    ShipPolicyAutopilotLive.pipe(
      Layer.provide(pullRequestWatchLayer),
      Layer.provide(codeReviewWorkflowServiceLayer),
    ),
    StalledTurnContinuationLive.pipe(
      Layer.provide(nextTurnQueueDispatcherLayer),
      Layer.provide(textGenerationLayer),
    ),
    ThreadSettlementServiceLive.pipe(Layer.provideMerge(nextTurnQueueDispatcherLayer)),
    McpAppServiceLive.pipe(Layer.provideMerge(runtimeServicesLayer)),
  ).pipe(Layer.provideMerge(NodeServices.layer));
}
