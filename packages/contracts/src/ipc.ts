import type {
  CaptureCpuProfileInput,
  CpuProfileArtifact,
  ResourceUsage,
  ResourceUsageInput,
} from "./resources";
import type { ThreadSearchInput, ThreadSearchResult } from "./threadSearch";
import type {
  AgentSessionImportInput,
  AgentSessionImportResult,
  AgentSessionScanResult,
} from "./agentSessions";
import type {
  McpAppCallToolInput,
  McpAppReadResourceInput,
  McpAppToolInfoInput,
  McpAppEnsureSessionInput,
  McpAppApproveToolCallInput,
  McpAppToolCallApproval,
  McpAppToolInfo,
  McpAppToolResult,
  McpAppUpdateModelContextInput,
} from "./mcpApps";
import type {
  PullRequestWatchEntry,
  PullRequestWatchInput,
  PullRequestWatchChanged,
} from "./pullRequestWatch";
import type {
  HtmlPreviewRequest,
  HtmlPreviewHostRequest,
  HtmlPreviewResult,
  HtmlPreviewResponse,
  HtmlRenderUpdateModelContextInput,
} from "./threadTools";
import type { ReportClientDiagnosticsInput } from "./server";
import type {
  WorktreesMoveThreadInput,
  WorktreesMoveThreadResult,
  WorktreesDiscardMovedChangesInput,
  WorktreesDiscardMovedChangesResult,
  WorktreesSwitchWorkspaceInput,
  WorktreesGetTransitionInput,
  WorkspaceTransitionSnapshot,
  WorktreesListInput,
  WorktreesListResult,
  WorktreesInspectInput,
  WorktreesInspectResult,
  WorktreesRemoveInput,
  WorktreesRemoveResult,
  WorktreesThreadStateInput,
  WorktreesThreadStateResult,
  WorktreesSwitchAvailabilityInput,
  WorktreesSwitchAvailabilityResult,
  WorktreesRecoverInput,
  WorktreesRecoverResult,
} from "./worktrees";
import type {
  ComputerAccessPush,
  ComputerAccessSettled,
  ComputerGrantsChanged,
  AgentComputerUseChanged,
} from "./ws";
import type {
  ComputerGrant,
  ComputerActivity,
  ChromeNativeHostTransactionSummary,
  ChromeNativeHostRestoreResult,
  ChromeReadiness,
} from "./computerAutomation";
import type {
  NativeOperationInput,
  NativeOperationResolutionInput,
  NativeHistoryRecoveryInput,
  NativeHistoryRecovery,
  NativeOperationInspectInput,
  NativeOperationRecord,
  NativeForkInput,
} from "./nativeOperation";
import type { ThreadId } from "./baseSchemas";
import type {
  AgentBridgeCreateTaskInput,
  AgentBridgeGetTaskActivitiesInput,
  AgentBridgeGetTaskActivitiesResult,
  AgentBridgeGetTasksInput,
  AgentBridgeGetTasksResult,
  AgentBridgeReplyToTaskInput,
  AgentBridgeState,
  AgentBridgeStateChanged,
  AgentBridgeTaskControlInput,
  BotTask,
} from "./agentBridge";
import type { DesktopAppIconBridge } from "./appIcon";
import type { DesktopComputerAutomationBridge } from "./computerAutomation";
import type {
  UpstreamAcceptSuggestionsInput,
  UpstreamDecideInput,
  UpstreamDecideResult,
  UpstreamGetPortPromptInput,
  UpstreamGetPortPromptResult,
  UpstreamGetTopicInput,
  UpstreamListTopicIdsInput,
  UpstreamListTopicIdsResult,
  UpstreamListTopicsInput,
  UpstreamListTopicsResult,
  UpstreamOverview,
  UpstreamPortsChanged,
  UpstreamPortsListProjectsResult,
  UpstreamPortsProjectInput,
  UpstreamResolvePublicationInput,
  UpstreamRevisionResult,
  UpstreamRunInput,
  UpstreamRunResult,
  UpstreamStartPortInput,
  UpstreamPreviewPortGroupsInput,
  UpstreamPreviewPortGroupsResult,
  UpstreamEnqueuePortInput,
  UpstreamEnqueuePortResult,
  UpstreamGetPortQueueInput,
  UpstreamGetPortQueueResult,
  UpstreamDequeuePortInput,
  UpstreamControlPortQueueInput,
  UpstreamStartPortResult,
  UpstreamTopicDetail,
  UpstreamTopicFiles,
  UpstreamUndoDecisionsInput,
  UpstreamExpireBacklogInput,
  UpstreamExpireBacklogResult,
  UpstreamUnlinkPortInput,
  UpstreamRetryPortReviewInput,
} from "./upstreamPorts";
import type { PullRequestKey } from "./prHub";
import type {
  ForgeAccount,
  ForgeAccountInput,
  ForgeAccountRouting,
  PrHubPeek,
  PrHubPeekInput,
  PrHubStack,
  PrHubStackInput,
  PrHubCompletionsInput,
  PrHubCompletion,
  PrHubViewedFilesInput,
  PrHubSetViewedFileInput,
  ForgePrepareOperationInput,
  ForgeOperationInput,
  ForgeOperation,
} from "./prHubExtensions";
import type { ThreadPullRequestLink } from "./orchestration";
import type {
  AttachmentUpload,
  AttachmentUploadsInput,
  AttachmentCloneToUploadInput,
  AttachmentMaterializeUploadsResult,
  AttachmentDiscardMaterializedInput,
} from "./attachmentUpload";
import type { ProjectId } from "./baseSchemas";
import type {
  ProfileId,
  ProfileSummary,
  ProfileCreateInput,
  ProfileUpdateInput,
  ProfileListResult,
} from "./profile";
import type {
  GitActionProgressEvent,
  GitCheckoutInput,
  GitCreateBranchInput,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitCreateWorktreeInput,
  GitPrepareWorktreeInput,
  GitCreateWorktreeResult,
  GitInitInput,
  GitListBranchesInput,
  GitListBranchesResult,
  GitPullInput,
  GitPullResult,
  GitRemoveWorktreeInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  GitStatusInvalidatedPayload,
  GitStatusInput,
  GitStatusProgressPayload,
  GitStatusResult,
} from "./git";
import type {
  ProjectCancelContentSearchInput,
  ProjectCancelContentSearchResult,
  ProjectAuthorizeEntryInput,
  ProjectAuthorizeEntryResult,
  ProjectListEntriesInput,
  ProjectCloneInput,
  ProjectCloneCancelInput,
  ProjectCloneJob,
  ProjectEnsureScratchResult,
  ProjectCreateNewInput,
  ProjectCreateNewResult,
  ProjectFindByRepositoryInput,
  ProjectFindByRepositoryResult,
  ProjectListDirectoryInput,
  ProjectListEntriesResult,
  ProjectReadFileInput,
  ProjectSetWatchedPathsInput,
  ProjectSetWatchedPathsResult,
  ProjectWatchedPathsChangedPayload,
  ProjectIssueAssetUrlInput,
  ProjectOpenHtmlPreviewInput,
  ProjectIssueAssetUrlResult,
  ProjectReadFileResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project";
import type {
  ProjectCheckedInConfig,
  ProjectGetCheckedInConfigInput,
  ProjectListRepositoriesInput,
  ProjectSetRepositoryInput,
  ProjectRepository,
} from "./checkedInProjectFile";
import type { FilesystemBrowseInput, FilesystemBrowseResult } from "./filesystem";
import type {
  ProviderInstanceInventory,
  ServerGetProviderInventoryInput,
} from "./providerInventory";
import type {
  ServerConfig,
  ServerDoctorReport,
  ServerHealth,
  ServerAddKeybindingInput,
  ServerHarnessValidationResult,
  ServerKeybindingMutationResult,
  ServerProviderUpdatedPayload,
  ServerCheckProviderUpdatesInput,
  ServerRefreshProvidersInput,
  ServerRunProviderUpdateInput,
  ServerRunProviderUpdateResult,
  ServerRemoveKeybindingInput,
  ServerResetKeybindingsInput,
  ServerUpdateKeybindingInput,
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
} from "./server";
import type {
  MigrateClientSettingInput,
  MigrateClientSettingResult,
  ProjectSettingsResult,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings";
import type { ReviewPreviewDiffInput, ReviewPreviewDiffResult } from "./review";
import type {
  ClaudeUsageAnalysis,
  UsageAnalyzeClaudeUsageInput,
  UsageConsumeResetCreditInput,
  UsageConsumeResetCreditResult,
  UsageGetAccountsInput,
  UsageAccounts,
  UsageGetSummaryInput,
  UsageGetThreadTurnsInput,
  UsageSummary,
  UsageQuotaHistory,
  UsageThreadTurns,
} from "./usage";
import type { ElicitationSubmitInput, ElicitationSubmitResult } from "./elicitation";
import type {
  McpApplyToLiveSessionsRequest,
  McpApplyToLiveSessionsResult,
  McpCommonConfigResult,
  McpEffectiveConfigResult,
  McpGetCommonConfigRequest,
  McpGetLoginStatusRequest,
  McpGetHubStatusRequest,
  McpGetHubStatusResult,
  McpReconnectHubServerRequest,
  McpGetHubAuthStatusRequest,
  McpStartHubSignInRequest,
  McpCompleteHubSignInRequest,
  McpSignOutHubServerRequest,
  McpReconnectHubServerResult,
  McpGetHubAuthStatusResult,
  McpStartHubSignInResult,
  McpCompleteHubSignInResult,
  McpSignOutHubServerResult,
  McpListToolPinsRequest,
  McpListToolPinsResult,
  McpAcceptToolChangesRequest,
  McpAcceptToolChangesResult,
  McpListActivityRequest,
  McpListActivityResult,
  McpGetThreadServersRequest,
  McpSetThreadServerEnabledRequest,
  McpThreadServersResult,
  McpListComposerPromptsRequest,
  McpListComposerPromptsResult,
  McpGetComposerPromptRequest,
  McpGetComposerPromptResult,
  McpCompleteComposerPromptRequest,
  McpCompleteComposerPromptResult,
  McpListComposerResourcesRequest,
  McpListComposerResourcesResult,
  McpReadComposerResourceRequest,
  McpReadComposerResourceResult,
  McpSearchCatalogRequest,
  McpSearchCatalogResult,
  McpGetRepositoryServersRequest,
  McpSetRepositoryServerTrustRequest,
  McpRepositoryServersResult,
  McpGetProviderStatusRequest,
  McpGetEffectiveConfigRequest,
  McpGetProjectConfigRequest,
  McpGetServerStatusesRequest,
  McpListImportCandidatesRequest,
  McpProbeServerRequest,
  McpStoreSecretRequest,
  McpInspectServerRequest,
  McpListImportCandidatesResult,
  McpProbeServerResult,
  McpStoreSecretResult,
  McpInspectServerResult,
  McpReconnectServerRequest,
  McpReconnectServerResult,
  McpLoginStatusResult,
  McpProviderStatusResult,
  McpProjectConfigResult,
  McpReplaceCommonConfigRequest,
  McpReplaceProjectConfigRequest,
  McpServerStatusesResult,
  McpStartLoginRequest,
  McpStatusUpdatedPayload,
} from "./mcp";
import type {
  TerminalClearInput,
  TerminalSnapshotInput,
  TerminalCloseInput,
  TerminalEvent,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalSessionSnapshot,
  TerminalWriteInput,
} from "./terminal";
import type {
  DiscoveredLocalServerList,
  PreviewAnnotationPayload,
  PreviewCloseInput,
  PreviewEvent,
  PreviewListInput,
  PreviewListResult,
  PreviewListLocalServersInput,
  PreviewNavigateInput,
  PreviewOpenInput,
  PreviewRefreshInput,
  PreviewRecordingMetricsInput,
  PreviewReportStatusInput,
  PreviewSessionSnapshot,
} from "./preview";
import type {
  PreviewAutomationClickInput,
  PreviewAutomationClearOwnerInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationOwner,
  PreviewAutomationRegistration,
  PreviewAutomationPressInput,
  PreviewAutomationRequest,
  PreviewAutomationResponse,
  PreviewAutomationScrollInput,
  PreviewAutomationSnapshot,
  PreviewAutomationActionGeometry,
  PreviewAutomationOwnerReleased,
  PreviewAutomationOwnerRequested,
  PreviewAutomationPauseChanged,
  PreviewAutomationSetPausedInput,
  PreviewAutomationStatus,
  PreviewAutomationTypeInput,
  PreviewAutomationWaitForInput,
  PreviewArtifact,
  PreviewViewportSize,
} from "./previewAutomation";
import type {
  StorageAutomationAuditInput,
  StorageAutomationAuditResult,
  StorageAutomationDryRunResult,
  StorageCancelCleanupRequest,
  StorageStatus,
  StorageCleanupStatus,
  StorageGetUsageResult,
  StorageGetTargetsRequest,
  StorageGetTargetsResult,
  StorageGetOperationRequest,
  StorageGetOperationResult,
  StorageCleanupRequest,
  StorageGetDiskSpaceRequest,
  StorageGetUsageRequest,
  StorageInvalidatedPayload,
  StorageScheduleCompactionRequest,
  StorageScheduleCompactionResult,
  DiskSpaceStatus,
} from "./storage";
import type {
  NextTurnQueueCancelInput,
  NextTurnQueueClearInput,
  NextTurnQueueDuplicateInput,
  NextTurnQueueListInput,
  NextTurnQueueDiagnostics,
  NextTurnQueueHoldPlacement,
  NextTurnQueueSetSendConditionInput,
  NextTurnQueueMutationResult,
  NextTurnQueuePromoteInput,
  NextTurnQueueSteerInput,
  NextTurnQueueRefreshGateInput,
  NextTurnQueueReorderInput,
  NextTurnQueueRestoreInput,
  NextTurnQueueRecheckDeliveryInput,
  NextTurnQueueRetryDeliveryInput,
  NextTurnQueueDiscardDeliveryInput,
  NextTurnQueueRetryInput,
  NextTurnQueueSetPausedInput,
  NextTurnQueueScheduleUsageLimitResumeInput,
  NextTurnQueueResendAuthFailedTurnInput,
  NextTurnQueueResendAuthFailedTurnResult,
  NextTurnQueueCancelUsageLimitResumeInput,
  NextTurnQueueRefreshUsageLimitResumeInput,
  NextTurnQueueSnapshot,
  NextTurnQueueSubmitInput,
  NextTurnQueueSummary,
  NextTurnQueueUpdateInput,
  TurnSubmissionResult,
} from "./nextTurnQueue";
import type {
  WorktreeSetupActionInput,
  WorktreeSetupActionResult,
  WorktreeSetupSubscribeResult,
  WorktreeSetupThreadInput,
  WorktreeSetupUpdatedPayload,
} from "./worktreeSetup";
import type { GlobalSearchQueryInput, GlobalSearchQueryResult } from "./globalSearch";
import type {
  AgentsDismissInput,
  AgentsReadTranscriptInput,
  AgentTranscriptPage,
  AgentsDismissResult,
  AgentsGetSnapshotInput,
  AgentsSnapshot,
} from "./backgroundWork";
import type {
  WorkflowPlatformCreateRunInput,
  WorkflowPlatformCreateRunResult,
  WorkflowPlatformInspectRunInput,
  WorkflowPlatformInspectRunResult,
  WorkflowPlatformListTemplatesResult,
} from "./workflowPlatform";
import type {
  PrHubAdvisorySnapshot,
  PrHubAdvisoriesChanged,
  PrHubAnalyzeAdvisoriesInput,
  PrHubClearDataInput,
  PrHubChangeReviewersInput,
  PrHubCommentInput,
  PrHubClaimNotificationsInput,
  PrHubAcknowledgeNotificationsInput,
  PrHubNotificationBatch,
  PrHubDetailInput,
  PrHubChecksInput,
  PrHubChecksResult,
  PrHubCheckLogInput,
  PrHubCheckLog,
  PrHubDetailMutationResult,
  PrHubDetailResult,
  PrHubFilesInput,
  PrHubFilesPage,
  PrHubChangeBreakdownResult,
  PrHubThreadsInput,
  PrHubReplyInput,
  PrHubRecoverReplyInput,
  PrHubReplyDraft,
  PrHubReplyDraftResult,
  PrHubSaveReplyDraftInput,
  PrHubReplyOperation,
  PrHubThreadsPage,
  PrHubThreadStateInput,
  PrHubReviewThread,
  PrHubSaveReviewDraftInput,
  PrHubPrepareReviewInput,
  PrHubPrepareQuickReviewInput,
  PrHubPrepareCommentInput,
  PrHubCommentOperationInput,
  PrHubCommentReadInput,
  PrHubRecoverCommentInput,
  PrHubCommentOperation,
  PrHubReviewOperationInput,
  PrHubRecoverReviewInput,
  PrHubReviewOperation,
  PrHubReviewDraftResult,
  PrHubUnresolvedThreadsResult,
  PrHubGetAdvisoriesInput,
  PrHubReviewGuideInput,
  PullRequestReviewGuideResult,
  PrHubIgnoreInput,
  PrHubBulkUpdateInput,
  PrHubBulkUpdateResult,
  PrHubLocalCandidatesInput,
  PrHubResolveCheckoutInput,
  PrHubLocalCheckoutCandidate,
  PrHubResolvedCheckout,
  PrHubMarkNotifiedInput,
  PrHubMarkReadyInput,
  PrHubMarkSeenInput,
  PrHubAcknowledgeAttentionInput,
  PrHubMergeInput,
  PrHubRefreshInput,
  PrHubRequestChangesInput,
  PrHubReRequestInput,
  PrHubReviewInput,
  PrHubTrackInput,
  TrackedPullRequest,
  PrHubOverview,
  PrHubOverviewInput,
  PrHubListInput,
  PrHubListPage,
  PrHubChanged,
  PrHubSetReactionInput,
  PrHubSnoozeInput,
  PrHubTimelineInput,
  PrHubTimelinePage,
  PrHubUnsnoozeInput,
  PrHubUpdateBranchInput,
  PrHubUpdateCommentInput,
} from "./prHub";
import type {
  OrchestrationArchiveInvestigationWorkflowInput,
  OrchestrationArchiveCodeReviewWorkflowInput,
  OrchestrationArchiveWorkflowInput,
  ClientOrchestrationCommand,
  OrchestrationCreateCodeReviewWorkflowInput,
  OrchestrationCreateCodeReviewWorkflowResult,
  OrchestrationCreateInvestigationWorkflowInput,
  OrchestrationCreateInvestigationWorkflowResult,
  OrchestrationCreateWorkflowInput,
  OrchestrationCreateWorkflowResult,
  OrchestrationDeleteCodeReviewWorkflowInput,
  OrchestrationDeleteInvestigationWorkflowInput,
  OrchestrationDeleteWorkflowInput,
  OrchestrationDeleteWorkflowResult,
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetFullThreadDiffResult,
  OrchestrationGetStartupSnapshotInput,
  OrchestrationGetStartupSnapshotResult,
  OrchestrationGetLatestSequenceResult,
  OrchestrationGetLatestSequenceInput,
  OrchestrationGetThreadCommandExecutionInput,
  OrchestrationGetThreadCommandExecutionResult,
  OrchestrationGetThreadCommandExecutionsInput,
  OrchestrationGetThreadCommandExecutionsResult,
  OrchestrationGetThreadHistoryPageInput,
  OrchestrationGetThreadDetailsInput,
  OrchestrationGetThreadDetailsResult,
  OrchestrationGetThreadFileChangeInput,
  OrchestrationGetThreadFileChangeResult,
  OrchestrationGetThreadFileChangesInput,
  OrchestrationGetThreadFileChangesResult,
  OrchestrationGetThreadTailDetailsInput,
  OrchestrationGetRewindDraftsInput,
  OrchestrationGetRewindDraftsResult,
  OrchestrationGetThreadPeekInput,
  OrchestrationGetThreadPeeksInput,
  OrchestrationThreadPeek,
  OrchestrationThreadPeeks,
  OrchestrationThreadHistoryPage,
  OrchestrationThreadTailDetails,
  OrchestrationGetTurnDiffInput,
  OrchestrationRetryCheckpointCaptureInput,
  OrchestrationGetTurnDiffResult,
  OrchestrationEvent,
  OrchestrationReadModel,
  OrchestrationRetryCodeReviewWorkflowInput,
  OrchestrationPostCodeReviewWorkflowInput,
  OrchestrationPostCodeReviewWorkflowResult,
  OrchestrationRetryInvestigationWorkflowInput,
  OrchestrationRetryWorkflowInput,
  OrchestrationRetryWorkflowResult,
  OrchestrationStartImplementationInput,
  OrchestrationUnarchiveInvestigationWorkflowInput,
  OrchestrationUnarchiveCodeReviewWorkflowInput,
  OrchestrationUnarchiveWorkflowInput,
  ProviderStartOptions,
  OrchestrationSkipDocumentReaderPassInput,
  OrchestrationSkipDocumentReaderPassResult,
} from "./orchestration";
import { EditorId, type RevealInFileManagerInput } from "./editor";

/** Per-call scheduling hints for WebSocket-backed methods. */
export interface NativeRequestContext {
  /** Background reads yield ordinary request slots to interactive work and may be shed. */
  readonly priority?: "interactive" | "background";
  /** Aborting drops an unsent request; a sent request only detaches its caller. */
  readonly signal?: AbortSignal;
}

export interface ContextMenuItem<T extends string = string> {
  id: T;
  label: string;
  destructive?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  icon?: string;
  children?: readonly ContextMenuItem<T>[];
}

export type DesktopUpdateChannel = "stable" | "beta";

export type DesktopUpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "preparing"
  | "error";

export type DesktopRuntimeArch = "arm64" | "x64" | "other";
export type DesktopTheme = "light" | "dark" | "system";
export type DesktopPreviewColorScheme = "system" | "light" | "dark";

export type DesktopPreviewNavStatus =
  | { kind: "Idle" }
  | { kind: "Loading"; url: string; title: string }
  | { kind: "Success"; url: string; title: string }
  | {
      kind: "LoadFailed";
      url: string;
      title: string;
      code: number;
      description: string;
    };

export interface DesktopPreviewTabState {
  tabId: string;
  webContentsId: number | null;
  navStatus: DesktopPreviewNavStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  muted?: boolean;
  colorScheme: DesktopPreviewColorScheme;
  faviconDataUrl?: string | null;
  viewport?: PreviewViewportSize;
  updatedAt: string;
}

export interface DesktopBrowserProfile {
  agentsAllowed?: boolean;
  selected?: boolean;
  id: string;
  name: string;
  persistent: boolean;
}
export interface DesktopBrowserImportSource {
  id: string;
  name: string;
  profiles: Array<{ id: string; name: string }>;
  available: boolean;
  remediation?: string;
}
export interface DesktopBrowserImportProgress {
  id: string;
  status: "reading" | "writing" | "completed" | "canceled" | "failed";
  imported: number;
  skipped: number;
  failed: number;
  profileId?: string;
  error?: string;
}
export interface DesktopSnapShotResult {
  image: { name: string; mimeType: string; bytes: Uint8Array };
  context: { name: string; mimeType: string; bytes: Uint8Array };
}
export interface DesktopPreviewWebviewConfig {
  partition: string;
  webPreferences: string;
  preload?: string;
  profileId?: string;
}

export interface DesktopPreviewRecordingStartResult {
  recordingId: string;
  tabId: string;
  startedAt: string;
}

export interface DesktopPreviewRecordingFrame {
  recordingId: string;
  tabId: string;
  data: string;
  width: number;
  height: number;
}

export interface DesktopRuntimeInfo {
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
}

export interface DesktopUpdateState {
  channel: DesktopUpdateChannel;
  enabled: boolean;
  status: DesktopUpdateStatus;
  currentVersion: string;
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
  availableVersion: string | null;
  downloadedVersion: string | null;
  /** Sanitized plain-text notes supplied by the update provider. */
  releaseNotes?: string | null;
  downloadPercent: number | null;
  downloadTransferredBytes?: number | null;
  downloadTotalBytes?: number | null;
  downloadBytesPerSecond?: number | null;
  /** What install preparation is doing while status is "preparing". */
  installPhase?: DesktopUpdateInstallPhase | null;
  /** Set on the first launch after an update was installed. */
  recentlyInstalled?: DesktopUpdateRecentInstall | null;
  checkedAt: string | null;
  message: string | null;
  errorContext: "check" | "download" | "install" | null;
  canRetry: boolean;
}

export type DesktopUpdateInstallPhase = "staging" | "stopping";

export interface DesktopUpdateRecentInstall {
  fromVersion: string;
  toVersion: string;
  releaseNotes: string | null;
}

export interface DesktopUpdateActionResult {
  accepted: boolean;
  completed: boolean;
  state: DesktopUpdateState;
}

export interface DesktopImageDownloadResult {
  savedPath: string;
}

export type QuitShortcutMode = "hold" | "double-click" | "direct";
export type QuitShortcutHintEvent =
  | { state: "up" }
  | { state: "down"; mode: Exclude<QuitShortcutMode, "direct"> };

export interface DesktopCliCommandState {
  readonly supported: boolean;
  readonly installedPaths: Readonly<Record<"f5" | "t3", string | null>>;
  readonly onPath: boolean;
  readonly shadowedBy?: string;
}

export type DesktopBrowserOpenChoice = "open" | "allow-host" | "copy" | "cancel";

/** A terminal or agent asking main to open a login URL; main decides, the card only answers. */
export interface DesktopBrowserOpenRequest {
  readonly requestId: string;
  /** ASCII (punycode) hostname, so look-alike characters cannot hide the real host. */
  readonly host: string;
  readonly url: string;
  readonly profileName: string;
  readonly expiresAtMs: number;
  /** Requests queued behind this one when it was shown. */
  readonly waiting: number;
}

export interface DesktopBrowserOpenBridge {
  /** The request currently waiting for this window's profile, if any. */
  current: () => Promise<DesktopBrowserOpenRequest | null>;
  onRequested: (listener: (request: DesktopBrowserOpenRequest) => void) => () => void;
  onSettled: (listener: (requestId: string) => void) => () => void;
  /** Tells main the card is on screen; without it main falls back to its native dialog. */
  acknowledge: (requestId: string) => Promise<void>;
  /** Every choice except cancel requires a trusted click or keypress. */
  answer: (requestId: string, choice: DesktopBrowserOpenChoice) => Promise<void>;
}

export type DesktopKeepAwakeMode = "off" | "agents" | "always";
export type DesktopKeepAwakeBlockedReason =
  | "stale-override"
  | "reset-failed"
  | "external-override"
  | "external-change"
  | "thermal"
  | "battery-low"
  | "battery-unknown"
  | "permission-missing"
  | "command-failed"
  | "blocker-failed";
export type DesktopKeepAwakeDisplayPausedReason =
  | "panel-off"
  | "thermal"
  | "battery-low"
  | "battery-unknown";
export interface DesktopKeepAwakeState {
  readonly revision: number;
  readonly mode: DesktopKeepAwakeMode;
  readonly closedLid: boolean;
  /** Also prevent idle display sleep (and so the idle screen lock) while active. */
  readonly keepDisplayOn: boolean;
  readonly active: boolean;
  /** True while the running blocker also keeps the display on. */
  readonly displayActive: boolean;
  /** Why requested display-on currently falls back to system-only keep-awake. */
  readonly displayPausedReason: DesktopKeepAwakeDisplayPausedReason | null;
  readonly busyThreadCount: number;
  readonly cooldownUntil: number | null;
  readonly lid: {
    readonly supported: boolean;
    readonly permission: "unknown" | "missing" | "available";
    readonly ruleInstalledByF5: boolean;
    readonly engaged: boolean;
    readonly sleepDisabled: 0 | 1 | null;
    readonly pending: boolean;
    readonly blockedReason: DesktopKeepAwakeBlockedReason | null;
  };
}
export interface DesktopKeepAwakeBridge {
  getState(): Promise<DesktopKeepAwakeState>;
  setPreferences(input: {
    mode?: DesktopKeepAwakeMode;
    closedLid?: boolean;
    keepDisplayOn?: boolean;
  }): Promise<DesktopKeepAwakeState>;
  installLidPermission(): Promise<DesktopKeepAwakeState>;
  removeLidPermission(): Promise<DesktopKeepAwakeState>;
  onState(listener: (state: DesktopKeepAwakeState) => void): () => void;
}
export type DesktopTrackpadScrollEvent =
  // `precise` is false for a mouse wheel, and absent when Chromium did not report it.
  { readonly phase: "begin"; readonly precise?: boolean } | { readonly phase: "end" };

/** Where clicking an OS notification (or its in-app counterpart) takes the user. */
export type DesktopNotificationTarget =
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "prHub"; readonly prKey?: string }
  | { readonly kind: "scheduled"; readonly taskId: string }
  /** `view: "features"` opens the newest Inbox features (the weekly digest). */
  | { readonly kind: "upstream"; readonly projectId: string; readonly view?: "features" }
  | { readonly kind: "update" }
  | { readonly kind: "none" };

export interface DesktopNotificationShowInput {
  /** Echoed back on activation so the renderer can match its own record. */
  readonly id: string;
  readonly title: string;
  readonly body?: string;
  /** A later notification with the same tag replaces the earlier one. */
  readonly tag?: string;
  readonly silent?: boolean;
  /** Keep Windows notifications actionable until the user handles them. */
  readonly requireInteraction?: boolean;
  /** A PNG data URL. Shown on Windows and Linux; macOS always shows the app icon. */
  readonly icon?: string;
  readonly target: DesktopNotificationTarget;
}

export interface DesktopNotificationActivation {
  readonly id: string;
  readonly target: DesktopNotificationTarget;
}

/**
 * OS notifications owned by the main process, so a click still reaches the app after the
 * renderer reloads, its window closes, or the user clicks it in Notification Center.
 */
export interface DesktopNotificationsBridge {
  show(input: DesktopNotificationShowInput): Promise<boolean>;
  /**
   * Takes the clicked notifications meant for this window that it hasn't handled yet, oldest
   * first. Unclaimed clicks expire after a minute.
   */
  takeActivations(): Promise<readonly DesktopNotificationActivation[]>;
  onActivationsAvailable(listener: () => void): () => void;
}

export interface DesktopBridge {
  getProcessMetrics?: () => Promise<import("./resources").DesktopProcessMetrics>;
  takeAppActivations?: () => Promise<
    readonly import("./desktopAppActivation").DesktopAppActivationRequest[]
  >;
  onAppActivationsAvailable?: (listener: () => void) => () => void;
  completeAppActivation?: (id: string, error?: string) => Promise<void>;
  readonly keepAwake?: DesktopKeepAwakeBridge;
  readonly notifications?: DesktopNotificationsBridge;
  readonly appIcon?: DesktopAppIconBridge;
  htmlPreview?: (input: HtmlPreviewRequest) => Promise<HtmlPreviewResult>;
  openActiveHtmlFilePreview?: (grant: {
    url: string;
    proof: string;
    projectId?: string;
  }) => Promise<void>;
  closeActiveHtmlFilePreviewForProject?: (projectId: string) => Promise<void>;
  /** Consent for terminals and agents opening login URLs; requests arrive only on macOS. */
  browserOpen?: DesktopBrowserOpenBridge;
  cliCommand?: {
    state: () => Promise<DesktopCliCommandState>;
    install: () => Promise<DesktopCliCommandState>;
  };
  /** F5-native computer control; reports why it is unavailable until certified. */
  computerAutomation?: DesktopComputerAutomationBridge;
  setQuitShortcutMode?: (mode: QuitShortcutMode) => Promise<void>;
  onQuitShortcut?: (listener: (event: QuitShortcutHintEvent) => void) => () => void;
  setAttentionBadge?: (count: number) => Promise<void>;
  /** Startup diagnostics: the main process logs the time since the window was created. */
  markStartup?: (marker: "composer-ready") => void;
  getSystemLocale?: () => string | null;
  getProfileId?: () => string | null;
  switchProfile?: (profileId: string) => Promise<boolean>;
  stopProfile?: (profileId: string) => Promise<boolean>;
  onProfilesChanged?: (listener: () => void) => () => void;
  /** Takes the prompt links the OS opened F5 with, oldest first. */
  takePromptLinks?: () => Promise<{
    readonly links: readonly string[];
    /** The profile the links opened in, when there is more than one to choose from. */
    readonly profileName: string | null;
  }>;
  onPromptLinksAvailable?: (listener: () => void) => () => void;
  getWsUrl: () => string | null;
  revealWindow?: () => Promise<void>;
  getPathForFile?: (file: File) => string | null;
  resolveRealPath?: (pathValue: string) => string | null;
  resolveActivationPaths?: (paths: readonly string[]) => Promise<(string | null)[]>;
  isAppActivationPending?: (id: string) => Promise<boolean>;
  pickFolder: () => Promise<string | null>;
  confirm: (message: string) => Promise<boolean>;
  setTheme: (theme: DesktopTheme) => Promise<void>;
  showContextMenu: <T extends string>(
    items: readonly ContextMenuItem<T>[],
    position?: { x: number; y: number },
    fileAction?: { editorTarget: string },
  ) => Promise<T | null>;
  readClipboardText?: (source: "clipboard" | "selection") => Promise<string>;
  copyImage?: (pngBytes: Uint8Array, snapshot?: { html: string; text: string }) => Promise<void>;
  startFileDrag?: (path: string | (() => Promise<string>)) => Promise<boolean>;
  downloadImage?: (bytes: Uint8Array, filename: string) => Promise<DesktopImageDownloadResult>;
  openExternal: (url: string) => Promise<boolean>;
  /** User-initiated local file actions run in main, outside the backend GUI sandbox. */
  prepareEditorOpen?: (targetPath?: string) => Promise<string>;
  releaseEditorOpen?: (authorization: string) => Promise<void>;
  openInVSCode?: (targetPath: string, authorization?: string) => Promise<void>;
  revealFile?: (filePath: string) => Promise<void>;
  openThreadInNewWindow?: (threadId: string) => Promise<boolean>;
  onMenuAction: (listener: (action: string) => void) => () => void;
  /** macOS only. Chromium brackets each scroll, momentum included, with a begin and an end. */
  onTrackpadScroll?: (listener: (event: DesktopTrackpadScrollEvent) => void) => () => void;
  checkForUpdates?: () => Promise<DesktopUpdateActionResult>;
  setUpdateChannel?: (channel: DesktopUpdateChannel) => Promise<DesktopUpdateActionResult>;
  /** Returns the recent install once across all windows and profiles, then null. */
  claimRecentUpdateInstall?: () => Promise<DesktopUpdateRecentInstall | null>;
  getUpdateState: () => Promise<DesktopUpdateState>;
  downloadUpdate: () => Promise<DesktopUpdateActionResult>;
  installUpdate: () => Promise<DesktopUpdateActionResult>;
  onUpdateState: (listener: (state: DesktopUpdateState) => void) => () => void;
  snapShot?: {
    permissions: () => Promise<{ supported: boolean; screen: boolean; accessibility: boolean }>;
    capture: () => Promise<DesktopSnapShotResult>;
    configure: (shortcut: string, enabled: boolean) => Promise<void>;
    openPermissions: () => Promise<void>;
    onCapture: (listener: (result: DesktopSnapShotResult) => void) => () => void;
  };
  preview?: DesktopPreviewBridge;
}

export interface DesktopPreviewBridge {
  getPreviewConfig: () => Promise<DesktopPreviewWebviewConfig>;
  profiles?: {
    list: () => Promise<DesktopBrowserProfile[]>;
    create: (name: string, persistent: boolean) => Promise<DesktopBrowserProfile>;
    select: (id: string) => Promise<void>;
    setAgentsAllowed?: (id: string, allowed: boolean) => Promise<void>;
    delete: (id: string) => Promise<void>;
  };
  browserImport?: {
    openPermissions?: () => Promise<void>;
    sources: () => Promise<DesktopBrowserImportSource[]>;
    start: (source: string, profile: string, name: string) => Promise<string>;
    cancel: (id: string) => Promise<void>;
    status: (id: string) => Promise<DesktopBrowserImportProgress>;
  };
  setLinkOpenTarget?: (target: "system" | "preview") => Promise<void>;
  onOpenLink?: (listener: (url: string) => void) => () => void;
  setMuted?: (tabId: string, muted: boolean) => Promise<void>;
  setZoom?: (tabId: string, factor: number) => Promise<void>;
  createTab: (
    tabId: string,
    defaults?: { zoomFactor: number; muted: boolean },
  ) => Promise<DesktopPreviewWebviewConfig | void>;
  closeTab: (tabId: string) => Promise<void>;
  registerWebview: (tabId: string, webContentsId: number) => Promise<void>;
  /** `agent: true` keeps agent provenance on the navigation's redirects (see agent-browser.md). */
  navigate: (tabId: string, url: string, options?: { readonly agent?: boolean }) => Promise<void>;
  goBack: (tabId: string) => Promise<void>;
  goForward: (tabId: string) => Promise<void>;
  refresh: (tabId: string) => Promise<void>;
  hardReload: (tabId: string) => Promise<void>;
  openDevTools: (tabId: string) => Promise<void>;
  pickElement: (tabId: string) => Promise<PreviewAnnotationPayload | null>;
  cancelPickElement: (tabId: string) => Promise<void>;
  setViewport: (tabId: string, viewport: PreviewViewportSize | null) => Promise<boolean>;
  setColorScheme: (tabId: string, colorScheme: DesktopPreviewColorScheme) => Promise<boolean>;
  captureScreenshot: (tabId: string, agent?: boolean) => Promise<PreviewArtifact>;
  /** Screenshot and recording retention in days; null restores the default. */
  setArtifactRetention?: (days: number | null) => Promise<void>;
  recording?: {
    start: (tabId: string, agent?: boolean) => Promise<DesktopPreviewRecordingStartResult>;
    appendChunk: (recordingId: string, chunk: ArrayBuffer) => Promise<void>;
    stop: (recordingId: string) => Promise<PreviewArtifact>;
    discard: (recordingId: string) => Promise<void>;
    onFrame: (listener: (frame: DesktopPreviewRecordingFrame) => void) => () => void;
  };
  automation?: {
    status: (tabId: string) => Promise<PreviewAutomationStatus>;
    snapshot: (tabId: string, save?: boolean) => Promise<PreviewAutomationSnapshot>;
    click: (
      tabId: string,
      input: PreviewAutomationClickInput,
    ) => Promise<PreviewAutomationActionGeometry | void>;
    type: (
      tabId: string,
      input: PreviewAutomationTypeInput,
    ) => Promise<PreviewAutomationActionGeometry | void>;
    press: (tabId: string, input: PreviewAutomationPressInput) => Promise<void>;
    scroll: (tabId: string, input: PreviewAutomationScrollInput) => Promise<void>;
    evaluate: (tabId: string, input: PreviewAutomationEvaluateInput) => Promise<unknown>;
    waitFor: (tabId: string, input: PreviewAutomationWaitForInput) => Promise<void>;
    /** Interrupts the running and queued agent actions on the tab (user take-over). */
    cancel?: (tabId: string) => Promise<void>;
    /** External sites this tab may load besides loopback; malformed lists are rejected. */
    setNavigationPolicy?: (tabId: string, externalHosts: ReadonlyArray<string>) => Promise<boolean>;
    /** Small JPEG data URL for the live agent card, or null when unavailable. */
    captureThumbnail?: (tabId: string) => Promise<string | null>;
  };
  onStateChange: (listener: (tabId: string, state: DesktopPreviewTabState) => void) => () => void;
}

import type * as Coordinator from "./threadOrchestrator";
import type * as Scheduled from "./scheduledTasks";

type EnvironmentPathInput<Input> = Input & { readonly environmentId: string };

export interface NativeApi {
  threadOrchestrator: {
    sidebar: () => Promise<Coordinator.CoordinatorSidebar>;
    attention: () => Promise<ReadonlyArray<ThreadId>>;
    get: (
      input: typeof Coordinator.CoordinatorGet.Type,
    ) => Promise<Coordinator.CoordinatorRun | null>;
    start: (input: typeof Coordinator.CoordinatorStart.Type) => Promise<Coordinator.CoordinatorRun>;
    respond: (
      input: typeof Coordinator.CoordinatorRespond.Type,
    ) => Promise<Coordinator.CoordinatorRun>;
    control: (
      input: typeof Coordinator.CoordinatorControl.Type,
    ) => Promise<Coordinator.CoordinatorRun>;
    onChanged: (
      callback: (payload: typeof Coordinator.CoordinatorChanged.Type) => void,
    ) => () => void;
  };
  scheduledTasks: {
    list: (
      input: (typeof Scheduled.ScheduledTaskListInput)["Type"],
    ) => Promise<(typeof Scheduled.ScheduledTaskListResult)["Type"]>;
    get: (
      input: (typeof Scheduled.ScheduledTaskGetInput)["Type"],
    ) => Promise<(typeof Scheduled.ScheduledTaskListResult)["Type"]["tasks"][number]>;
    create: (
      input: (typeof Scheduled.ScheduledTaskCreateInput)["Type"],
    ) => Promise<(typeof Scheduled.ScheduledTaskSaveResult)["Type"]>;
    update: (
      input: (typeof Scheduled.ScheduledTaskUpdateInput)["Type"],
    ) => Promise<(typeof Scheduled.ScheduledTaskSaveResult)["Type"]>;
    delete: (input: (typeof Scheduled.ScheduledTaskVersionInput)["Type"]) => Promise<void>;
    setEnabled: (
      input: (typeof Scheduled.ScheduledTaskEnabledInput)["Type"],
    ) => Promise<Scheduled.ScheduledTask>;
    runNow: (
      input: (typeof Scheduled.ScheduledTaskRunNowInput)["Type"],
    ) => Promise<Scheduled.ScheduledTaskRun>;
    listRuns: (
      input: (typeof Scheduled.ScheduledTaskRunsInput)["Type"],
    ) => Promise<(typeof Scheduled.ScheduledTaskRunsResult)["Type"]>;
    findRunForTurn: (
      input: Scheduled.ScheduledFindRunForTurnInput,
    ) => Promise<(typeof Scheduled.ScheduledFindRunForTurnResult)["Type"]>;
    previewSchedule: (
      input: (typeof Scheduled.SchedulePreviewInput)["Type"],
    ) => Promise<Scheduled.SchedulePreview>;
    resolveRun: (
      input: (typeof Scheduled.ScheduledResolveInput)["Type"],
    ) => Promise<Scheduled.ScheduledTaskRun>;
    claimNotifications: (
      input: (typeof Scheduled.ScheduledClaimInput)["Type"],
    ) => Promise<(typeof Scheduled.ScheduledNotificationBatch)["Type"]>;
    acknowledgeNotifications: (
      input: (typeof Scheduled.ScheduledAckInput)["Type"],
    ) => Promise<void>;
    onChanged: (callback: (payload: Scheduled.ScheduledTasksChanged) => void) => () => void;
  };
  mcpApps: {
    toolInfo: (input: McpAppToolInfoInput) => Promise<McpAppToolInfo>;
    callTool: (input: McpAppCallToolInput) => Promise<McpAppToolResult>;
    readResource: (input: McpAppReadResourceInput) => Promise<unknown>;
    updateModelContext: (input: McpAppUpdateModelContextInput) => Promise<void>;
    ensureSession: (input: McpAppEnsureSessionInput) => Promise<void>;
    approveToolCall: (input: McpAppApproveToolCallInput) => Promise<McpAppToolCallApproval>;
  };
  threadSettlement: {
    settleProjectIdle: (input: { projectId: ProjectId }) => Promise<{ settled: number }>;
  };
  pullRequestWatches: {
    list: (input: { threadId: ThreadId }) => Promise<ReadonlyArray<PullRequestWatchEntry>>;
    start: (input: PullRequestWatchInput) => Promise<PullRequestWatchEntry>;
    stop: (input: PullRequestWatchInput) => Promise<void>;
    onChanged: (callback: (input: typeof PullRequestWatchChanged.Type) => void) => () => void;
  };
  htmlRender: {
    setHost: (input: { available: boolean }) => Promise<void>;
    respond: (input: HtmlPreviewResponse) => Promise<void>;
    /** What an interactive page tells the agent; absent content clears it. */
    updateModelContext: (input: HtmlRenderUpdateModelContextInput) => Promise<void>;
    onRequest: (callback: (input: HtmlPreviewHostRequest) => void) => () => void;
  };
  chrome?: {
    listTransactions: (
      provider: "claude" | "codex",
    ) => Promise<ReadonlyArray<ChromeNativeHostTransactionSummary>>;
    restoreNativeHost: (
      provider: "claude" | "codex",
      transactionId: string,
    ) => Promise<ChromeNativeHostRestoreResult>;
    /** Read-only preflight for one provider instance: never spawns or writes. */
    getReadiness: (input: { providerInstanceId: string }) => Promise<ChromeReadiness>;
  };
  computer?: {
    access: {
      revoke: (input: { threadId: ThreadId; appId: string }) => Promise<void>;
      list: (input: { threadId: ThreadId }) => Promise<ReadonlyArray<ComputerGrant>>;
      listRemembered: (input: { projectId: ProjectId }) => Promise<ReadonlyArray<ComputerGrant>>;
      forgetRemembered: (input: { projectId: ProjectId; appId: string }) => Promise<void>;
      onRequested: (listener: (event: typeof ComputerAccessPush.Type) => void) => () => void;
      onSettled: (listener: (event: typeof ComputerAccessSettled.Type) => void) => () => void;
      onGrantsChanged: (listener: (event: typeof ComputerGrantsChanged.Type) => void) => () => void;
    };
    /**
     * Frees Chrome from an idle holder thread. `outcome` says why it didn't: the thread no
     * longer holds Chrome (`not-holder`), it is busy (`working`), or it didn't let go in
     * time (`timeout`).
     */
    releaseChrome: (input: { threadId: ThreadId }) => Promise<{
      released: boolean;
      outcome?: "released" | "not-holder" | "working" | "timeout";
    }>;
    onObservationsInvalidated: (listener: (event: { threadId: string }) => void) => () => void;
    onActivity: (listener: (event: ComputerActivity) => void) => () => void;
    onLeaseChanged: (listener: (event: typeof AgentComputerUseChanged.Type) => void) => () => void;
  };

  attachments: {
    getUploads: (
      input: AttachmentUploadsInput & { environmentId?: string },
    ) => Promise<Array<AttachmentUpload | null>>;
    releaseUploads: (input: AttachmentUploadsInput) => Promise<{}>;
    cloneToUpload: (
      input: AttachmentCloneToUploadInput & { environmentId?: string },
    ) => Promise<AttachmentUpload>;
    /** Copies draft uploads to durable server storage and returns their absolute paths. */
    materializeUploads: (
      input: AttachmentUploadsInput,
    ) => Promise<AttachmentMaterializeUploadsResult>;
    /** Deletes materialized copies that nothing references any more. */
    discardMaterialized: (input: AttachmentDiscardMaterializedInput) => Promise<{}>;
  };
  profiles?: {
    githubLoginStart: () => Promise<import("./profile").GithubLoginStatus>;
    githubLoginStatus: (input: {
      handle?: string;
    }) => Promise<import("./profile").GithubLoginStatus>;
    githubLoginCancel: (input: { handle?: string }) => Promise<void>;
    githubSet: (input: { host: string; token: string }) => Promise<{ login: string }>;
    githubRemove: (input: { host: string }) => Promise<void>;
    githubStatus: (input: { host: string }) => Promise<{ login: string | null }>;
    githubCliCandidates: () => Promise<import("./profile").GithubCliCandidates>;
    githubCliImport: (input: {
      host: string;
      login: string;
    }) => Promise<import("./profile").GithubCliImportResult>;
    list: () => Promise<typeof ProfileListResult.Type>;
    create: (input: ProfileCreateInput) => Promise<ProfileSummary>;
    update: (input: ProfileUpdateInput) => Promise<ProfileSummary>;
    remove: (input: { profileId: ProfileId }) => Promise<void>;
    /** Another profile's transferable server settings, for "Copy from profile". */
    readSettingsTransfer: (input: {
      profileId: ProfileId;
    }) => Promise<import("./settingsTransfer").ProfileSettingsTransfer>;
    // A remote `environmentId` runs the account command on that host.
    loginStart: (input: {
      instanceId: import("./providerInstance").ProviderInstanceId;
      method?: "browser" | "device-code" | "install";
      environmentId?: string;
    }) => Promise<{ handle: string; callbackPort?: number }>;
    input: (input: { handle: string; data: string; environmentId?: string }) => Promise<void>;
    cancel: (input: { handle: string; environmentId?: string }) => Promise<void>;
    logout: (input: {
      instanceId: import("./providerInstance").ProviderInstanceId;
      environmentId?: string;
    }) => Promise<{ handle: string }>;
    accountStatus: (input: {
      instanceId: import("./providerInstance").ProviderInstanceId;
      environmentId?: string;
    }) => Promise<unknown>;
  };
  dialogs: {
    pickFolder: () => Promise<string | null>;
    confirm: (message: string) => Promise<boolean>;
  };
  terminal: {
    snapshot: (input: TerminalSnapshotInput) => Promise<TerminalSessionSnapshot | null>;
    open: (input: TerminalOpenInput) => Promise<TerminalSessionSnapshot>;
    write: (input: TerminalWriteInput) => Promise<void>;
    resize: (input: TerminalResizeInput) => Promise<void>;
    clear: (input: TerminalClearInput) => Promise<void>;
    restart: (input: TerminalRestartInput) => Promise<TerminalSessionSnapshot>;
    close: (input: TerminalCloseInput) => Promise<void>;
    onEvent: (callback: (event: TerminalEvent) => void, environmentId?: string) => () => void;
  };
  preview: {
    open: (input: PreviewOpenInput) => Promise<PreviewSessionSnapshot>;
    navigate: (input: PreviewNavigateInput) => Promise<PreviewSessionSnapshot>;
    reportStatus: (input: PreviewReportStatusInput) => Promise<void>;
    reportRecordingMetrics: (input: PreviewRecordingMetricsInput) => Promise<void>;
    refresh: (input: PreviewRefreshInput) => Promise<void>;
    close: (input: PreviewCloseInput) => Promise<void>;
    list: (input: PreviewListInput) => Promise<PreviewListResult>;
    /** With a remote `environmentId`, lists servers that host's F5 terminals started. */
    listLocalServers: (
      input?: PreviewListLocalServersInput,
      environmentId?: string,
    ) => Promise<DiscoveredLocalServerList>;
    automation: {
      respond: (response: PreviewAutomationResponse) => Promise<void>;
      reportOwner: (owner: PreviewAutomationOwner) => Promise<PreviewAutomationRegistration>;
      clearOwner: (input: PreviewAutomationClearOwnerInput) => Promise<void>;
      onRequest: (callback: (request: PreviewAutomationRequest) => void) => () => void;
      /** User take-over: pausing fails running and queued agent actions for the thread. */
      setPaused: (input: PreviewAutomationSetPausedInput) => Promise<void>;
      onOwnerRequested: (
        callback: (request: PreviewAutomationOwnerRequested) => void,
      ) => () => void;
      onOwnerReleased: (callback: (event: PreviewAutomationOwnerReleased) => void) => () => void;
      onPauseChanged: (callback: (event: PreviewAutomationPauseChanged) => void) => () => void;
      /** Which threads control apps on this computer (computer use); empty when none. */
      onComputerUseChanged: (
        callback: (event: typeof AgentComputerUseChanged.Type) => void,
      ) => () => void;
    };
    onEvent: (callback: (event: PreviewEvent) => void) => () => void;
    onLocalServersUpdated: (callback: (event: DiscoveredLocalServerList) => void) => () => void;
  };
  projects: {
    scanAgentSessions: () => Promise<AgentSessionScanResult>;
    importAgentSessions: (input: AgentSessionImportInput) => Promise<AgentSessionImportResult>;
    getCheckedInConfig: (input: ProjectGetCheckedInConfigInput) => Promise<ProjectCheckedInConfig>;
    listRepositories: (
      input: ProjectListRepositoriesInput,
    ) => Promise<ReadonlyArray<ProjectRepository>>;
    setRepository: (input: ProjectSetRepositoryInput) => Promise<void>;
    authorizeEntry: (input: ProjectAuthorizeEntryInput) => Promise<ProjectAuthorizeEntryResult>;
    clone: (input: ProjectCloneInput) => Promise<ProjectCloneJob>;
    cloneList: () => Promise<ReadonlyArray<ProjectCloneJob>>;
    ensureScratch: () => Promise<ProjectEnsureScratchResult>;
    createNew: (input: ProjectCreateNewInput) => Promise<ProjectCreateNewResult>;
    findByRepository: (
      input: ProjectFindByRepositoryInput,
    ) => Promise<ProjectFindByRepositoryResult>;
    cloneCancel: (input: ProjectCloneCancelInput) => Promise<void>;
    listDirectory: (
      input: EnvironmentPathInput<ProjectListDirectoryInput>,
    ) => Promise<ProjectListEntriesResult>;
    listEntries: (
      input: EnvironmentPathInput<ProjectListEntriesInput>,
    ) => Promise<ProjectListEntriesResult>;
    searchEntries: (
      input: EnvironmentPathInput<ProjectSearchEntriesInput>,
    ) => Promise<ProjectSearchEntriesResult>;
    searchContents: (input: ProjectSearchContentsInput) => Promise<ProjectSearchContentsResult>;
    cancelContentSearch: (
      input: ProjectCancelContentSearchInput,
    ) => Promise<ProjectCancelContentSearchResult>;
    writeFile: (
      input: EnvironmentPathInput<ProjectWriteFileInput>,
    ) => Promise<ProjectWriteFileResult>;
    openHtmlPreview: (
      input: ProjectOpenHtmlPreviewInput,
    ) => Promise<{ url: string; proof: string; projectId?: string }>;
    issueAssetUrl: (input: ProjectIssueAssetUrlInput) => Promise<ProjectIssueAssetUrlResult>;
    readFile: (input: EnvironmentPathInput<ProjectReadFileInput>) => Promise<ProjectReadFileResult>;
    /** Replaces this client's watched files and directories for `cwd`. */
    setWatchedPaths: (
      input: ProjectSetWatchedPathsInput & { environmentId?: string },
    ) => Promise<ProjectSetWatchedPathsResult>;
    onWatchedPathsChanged: (
      callback: (payload: ProjectWatchedPathsChangedPayload) => void,
    ) => () => void;
  };
  filesystem: {
    browse: (input: EnvironmentPathInput<FilesystemBrowseInput>) => Promise<FilesystemBrowseResult>;
  };
  shell: {
    openInEditor: (cwd: string, editor: EditorId, authorization?: string) => Promise<void>;
    revealInFileManager: (input: RevealInFileManagerInput) => Promise<void>;
    openExternal: (url: string) => Promise<void>;
  };
  git: {
    // Existing branch/worktree API
    listBranches: (
      input: EnvironmentPathInput<GitListBranchesInput>,
    ) => Promise<GitListBranchesResult>;
    createWorktree: (input: GitCreateWorktreeInput) => Promise<GitCreateWorktreeResult>;
    prepareWorktree: (input: GitPrepareWorktreeInput) => Promise<GitCreateWorktreeResult>;
    removeWorktree: (input: GitRemoveWorktreeInput) => Promise<void>;
    createBranch: (input: GitCreateBranchInput) => Promise<void>;
    checkout: (input: EnvironmentPathInput<GitCheckoutInput>) => Promise<void>;
    init: (input: EnvironmentPathInput<GitInitInput>) => Promise<void>;
    resolvePullRequest: (
      input: GitPullRequestRefInput,
      context?: NativeRequestContext,
    ) => Promise<GitResolvePullRequestResult>;
    preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Promise<GitPreparePullRequestThreadResult>;
    // Stacked action API
    pull: (input: EnvironmentPathInput<GitPullInput>) => Promise<GitPullResult>;
    status: (
      input: EnvironmentPathInput<GitStatusInput>,
      context?: NativeRequestContext,
    ) => Promise<GitStatusResult>;
    runStackedAction: (
      input: EnvironmentPathInput<GitRunStackedActionInput>,
    ) => Promise<GitRunStackedActionResult>;
    onActionProgress: (
      callback: (event: GitActionProgressEvent) => void,
      environmentId?: string,
    ) => () => void;
    onStatusProgress?: (callback: (event: GitStatusProgressPayload) => void) => () => void;
    onStatusInvalidated: (
      callback: (event: GitStatusInvalidatedPayload) => void,
      environmentId?: string,
    ) => () => void;
  };
  review: {
    previewDiff: (
      input: ReviewPreviewDiffInput,
      context?: NativeRequestContext,
    ) => Promise<ReviewPreviewDiffResult>;
  };
  contextMenu: {
    show: <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
      fileAction?: { editorTarget: string },
    ) => Promise<T | null>;
  };
  server: {
    reportClientDiagnostics: (input: ReportClientDiagnosticsInput) => Promise<void>;
    getClaudeTranscriptRepair: (input: {
      threadId: ThreadId;
    }) => Promise<{ backupId?: string; canRepair: boolean } | null>;
    repairClaudeTranscript: (input: { threadId: ThreadId }) => Promise<{
      backupId?: string;
      restoredMessages: number;
      quarantinedBranchMessages: number;
      quarantinedMalformedLines: number;
      status: "validated" | "repaired";
    }>;
    undoClaudeTranscriptRepair: (input: { threadId: ThreadId; backupId: string }) => Promise<void>;
    /** With a remote `environmentId`, that host's configuration (providers, versions). */
    getConfig: (environmentId?: string) => Promise<ServerConfig>;
    /** Slow routes, slow SQL statements and event-loop delay since the server started. */
    getHealth: () => Promise<ServerHealth>;
    getResourceUsage?: (
      input: ResourceUsageInput,
      context?: NativeRequestContext,
    ) => Promise<ResourceUsage>;
    captureCpuProfile?: (input: CaptureCpuProfileInput) => Promise<CpuProfileArtifact>;
    listProfileArtifacts?: () => Promise<ReadonlyArray<CpuProfileArtifact>>;
    /** Point-in-time redacted diagnostic report across environment, database, providers, and storage. */
    getDoctorReport: () => Promise<ServerDoctorReport>;
    updateSettings: (input: ServerSettingsPatch) => Promise<ServerSettings>;
    getProjectSettings: (input: { projectId: ProjectId }) => Promise<ProjectSettingsResult>;
    migrateClientSetting: (input: MigrateClientSettingInput) => Promise<MigrateClientSettingResult>;
    refreshProviders: (
      input?: ServerRefreshProvidersInput,
    ) => Promise<ServerProviderUpdatedPayload>;
    checkProviderUpdates: (
      input?: ServerCheckProviderUpdatesInput,
    ) => Promise<ServerProviderUpdatedPayload>;
    runProviderUpdate: (
      input: ServerRunProviderUpdateInput,
    ) => Promise<ServerRunProviderUpdateResult>;
    validateHarnesses: (input?: {
      providerOptions?: ProviderStartOptions;
    }) => Promise<{ results: ReadonlyArray<ServerHarnessValidationResult> }>;
    getProviderInventory: (
      input: ServerGetProviderInventoryInput,
    ) => Promise<ProviderInstanceInventory>;
    codexConfiguration?: (
      input: import("./codexConfiguration").ServerCodexConfigurationInput,
    ) => Promise<import("./codexConfiguration").CodexConfigurationResult>;
    saveProviderFeedback?: (
      input: import("./providerInventory").ServerSaveProviderFeedbackInput,
    ) => Promise<{ path: string }>;
    trustProviderHooks?: (
      input: import("./providerInventory").ServerTrustProviderHooksInput,
    ) => Promise<import("./providerInventory").ServerTrustProviderHooksResult>;
    upsertKeybinding: (input: ServerUpsertKeybindingInput) => Promise<ServerUpsertKeybindingResult>;
    addKeybinding: (input: ServerAddKeybindingInput) => Promise<ServerKeybindingMutationResult>;
    updateKeybinding: (
      input: ServerUpdateKeybindingInput,
    ) => Promise<ServerKeybindingMutationResult>;
    removeKeybinding: (
      input: ServerRemoveKeybindingInput,
    ) => Promise<ServerKeybindingMutationResult>;
    resetKeybindings: (
      input?: ServerResetKeybindingsInput,
    ) => Promise<ServerKeybindingMutationResult>;
  };
  mcp: {
    getCommonConfig: (input: McpGetCommonConfigRequest) => Promise<McpCommonConfigResult>;
    replaceCommonConfig: (input: McpReplaceCommonConfigRequest) => Promise<McpCommonConfigResult>;
    getProjectConfig: (input: McpGetProjectConfigRequest) => Promise<McpProjectConfigResult>;
    replaceProjectConfig: (
      input: McpReplaceProjectConfigRequest,
    ) => Promise<McpProjectConfigResult>;
    getEffectiveConfig: (input: McpGetEffectiveConfigRequest) => Promise<McpEffectiveConfigResult>;
    getProviderStatus: (
      input: McpGetProviderStatusRequest,
      context?: NativeRequestContext,
    ) => Promise<McpProviderStatusResult>;
    getServerStatuses: (
      input: McpGetServerStatusesRequest,
      context?: NativeRequestContext,
    ) => Promise<McpServerStatusesResult>;
    listImportCandidates: (
      input: McpListImportCandidatesRequest,
    ) => Promise<McpListImportCandidatesResult>;
    probeServer: (input: McpProbeServerRequest) => Promise<McpProbeServerResult>;
    storeSecret: (input: McpStoreSecretRequest) => Promise<McpStoreSecretResult>;
    inspectServer: (input: McpInspectServerRequest) => Promise<McpInspectServerResult>;
    reconnectServer: (input: McpReconnectServerRequest) => Promise<McpReconnectServerResult>;
    startLogin: (input: McpStartLoginRequest) => Promise<McpLoginStatusResult>;
    getLoginStatus: (input: McpGetLoginStatusRequest) => Promise<McpLoginStatusResult>;
    applyToLiveSessions: (
      input: McpApplyToLiveSessionsRequest,
    ) => Promise<McpApplyToLiveSessionsResult>;
    getHubStatus: (
      input: McpGetHubStatusRequest,
      context?: NativeRequestContext,
    ) => Promise<McpGetHubStatusResult>;
    reconnectHubServer: (
      input: McpReconnectHubServerRequest,
    ) => Promise<McpReconnectHubServerResult>;
    getHubAuthStatus: (
      input: McpGetHubAuthStatusRequest,
      context?: NativeRequestContext,
    ) => Promise<McpGetHubAuthStatusResult>;
    startHubSignIn: (input: McpStartHubSignInRequest) => Promise<McpStartHubSignInResult>;
    completeHubSignIn: (input: McpCompleteHubSignInRequest) => Promise<McpCompleteHubSignInResult>;
    signOutHubServer: (input: McpSignOutHubServerRequest) => Promise<McpSignOutHubServerResult>;
    listToolPins: (input: McpListToolPinsRequest) => Promise<McpListToolPinsResult>;
    acceptToolChanges: (input: McpAcceptToolChangesRequest) => Promise<McpAcceptToolChangesResult>;
    listActivity: (
      input: McpListActivityRequest,
      context?: NativeRequestContext,
    ) => Promise<McpListActivityResult>;
    getThreadServers: (input: McpGetThreadServersRequest) => Promise<McpThreadServersResult>;
    setThreadServerEnabled: (
      input: McpSetThreadServerEnabledRequest,
    ) => Promise<McpThreadServersResult>;
    listComposerPrompts: (
      input: McpListComposerPromptsRequest,
      context?: NativeRequestContext,
    ) => Promise<McpListComposerPromptsResult>;
    getComposerPrompt: (input: McpGetComposerPromptRequest) => Promise<McpGetComposerPromptResult>;
    completeComposerPrompt: (
      input: McpCompleteComposerPromptRequest,
      context?: NativeRequestContext,
    ) => Promise<McpCompleteComposerPromptResult>;
    listComposerResources: (
      input: McpListComposerResourcesRequest,
      context?: NativeRequestContext,
    ) => Promise<McpListComposerResourcesResult>;
    readComposerResource: (
      input: McpReadComposerResourceRequest,
    ) => Promise<McpReadComposerResourceResult>;
    searchCatalog: (
      input: McpSearchCatalogRequest,
      context?: NativeRequestContext,
    ) => Promise<McpSearchCatalogResult>;
    getRepositoryServers: (
      input: McpGetRepositoryServersRequest,
      context?: NativeRequestContext,
    ) => Promise<McpRepositoryServersResult>;
    setRepositoryServerTrust: (
      input: McpSetRepositoryServerTrustRequest,
    ) => Promise<McpRepositoryServersResult>;
    onStatusUpdated: (callback: (payload: McpStatusUpdatedPayload) => void) => () => void;
  };
  storage: {
    getUsage: (input?: StorageGetUsageRequest) => Promise<StorageGetUsageResult>;
    cleanup: (input: StorageCleanupRequest) => Promise<StorageCleanupStatus>;
    cancelCleanup: (input: StorageCancelCleanupRequest) => Promise<void>;
    /** Runs the pending one-time database compaction on the next server start, or cancels it. */
    scheduleCompaction: (
      input: StorageScheduleCompactionRequest,
    ) => Promise<StorageScheduleCompactionResult>;
    /** What automatic cleanup and auto-pull would do now, with exact skip reasons. */
    automationDryRun: () => Promise<StorageAutomationDryRunResult>;
    automationAudit: (
      input?: StorageAutomationAuditInput,
      context?: NativeRequestContext,
    ) => Promise<StorageAutomationAuditResult>;
    onInvalidated: (callback: (payload: StorageInvalidatedPayload) => void) => () => void;
    getStatus: () => Promise<StorageStatus>;
    getTargets: (input: StorageGetTargetsRequest) => Promise<StorageGetTargetsResult>;
    getOperation: (
      input: StorageGetOperationRequest,
      context?: NativeRequestContext,
    ) => Promise<StorageGetOperationResult>;
    onStatusUpdated: (callback: (payload: StorageStatus) => void) => () => void;
    /** Free space on the volumes F5 and its providers write to. */
    getDiskSpace: (input?: StorageGetDiskSpaceRequest) => Promise<DiskSpaceStatus>;
    onDiskSpaceUpdated: (callback: (payload: DiskSpaceStatus) => void) => () => void;
  };
  nextTurnQueue: {
    list: (input: NextTurnQueueListInput) => Promise<NextTurnQueueSnapshot>;
    diagnostics: (input: NextTurnQueueListInput) => Promise<NextTurnQueueDiagnostics>;
    setSendCondition: (input: NextTurnQueueSetSendConditionInput) => Promise<NextTurnQueueSnapshot>;
    submit: (input: NextTurnQueueSubmitInput) => Promise<TurnSubmissionResult>;
    summary: (context?: NativeRequestContext) => Promise<NextTurnQueueSummary>;
    update: (input: NextTurnQueueUpdateInput) => Promise<NextTurnQueueSnapshot>;
    cancel: (input: NextTurnQueueCancelInput) => Promise<NextTurnQueueMutationResult>;
    reorder: (input: NextTurnQueueReorderInput) => Promise<NextTurnQueueSnapshot>;
    retry: (input: NextTurnQueueRetryInput) => Promise<NextTurnQueueSnapshot>;
    promote: (
      input: NextTurnQueuePromoteInput & { environmentId?: string },
    ) => Promise<NextTurnQueueSnapshot>;
    steer: (input: NextTurnQueueSteerInput) => Promise<NextTurnQueueSnapshot>;
    setPaused: (input: NextTurnQueueSetPausedInput) => Promise<NextTurnQueueSnapshot>;
    scheduleUsageLimitResume: (
      input: NextTurnQueueScheduleUsageLimitResumeInput,
    ) => Promise<NextTurnQueueSnapshot>;
    resendAuthFailedTurn: (
      input: NextTurnQueueResendAuthFailedTurnInput,
    ) => Promise<NextTurnQueueResendAuthFailedTurnResult>;
    cancelUsageLimitResume: (input: NextTurnQueueCancelUsageLimitResumeInput) => Promise<{
      readonly kind: "cancelled" | "already_sending";
      readonly snapshot: NextTurnQueueSnapshot;
    }>;
    refreshUsageLimitResume: (
      input: NextTurnQueueRefreshUsageLimitResumeInput,
    ) => Promise<NextTurnQueueSnapshot>;
    duplicate: (input: NextTurnQueueDuplicateInput) => Promise<NextTurnQueueSnapshot>;
    refreshGate: (input: NextTurnQueueRefreshGateInput) => Promise<NextTurnQueueSnapshot>;
    clear: (input: NextTurnQueueClearInput) => Promise<NextTurnQueueMutationResult>;
    restore: (input: NextTurnQueueRestoreInput) => Promise<NextTurnQueueMutationResult>;
    recheckDelivery: (input: NextTurnQueueRecheckDeliveryInput) => Promise<NextTurnQueueSnapshot>;
    retryDelivery: (input: NextTurnQueueRetryDeliveryInput) => Promise<NextTurnQueueSnapshot>;
    discardDelivery: (input: NextTurnQueueDiscardDeliveryInput) => Promise<NextTurnQueueSnapshot>;
    onUpdated: (callback: (payload: NextTurnQueueSnapshot) => void) => () => void;
    onHoldPlaced: (callback: (payload: NextTurnQueueHoldPlacement) => void) => () => void;
    onSummaryUpdated: (callback: (payload: NextTurnQueueSummary) => void) => () => void;
  };
  worktrees: {
    moveThread: (input: WorktreesMoveThreadInput) => Promise<WorktreesMoveThreadResult>;
    discardMovedChanges: (
      input: WorktreesDiscardMovedChangesInput,
    ) => Promise<WorktreesDiscardMovedChangesResult>;
    list: (input: WorktreesListInput) => Promise<WorktreesListResult>;
    switchWorkspace: (input: WorktreesSwitchWorkspaceInput) => Promise<WorkspaceTransitionSnapshot>;
    getTransition: (
      input: WorktreesGetTransitionInput,
    ) => Promise<WorkspaceTransitionSnapshot | null>;

    inspect: (input: WorktreesInspectInput) => Promise<WorktreesInspectResult>;
    remove: (input: WorktreesRemoveInput) => Promise<WorktreesRemoveResult>;
    threadState: (input: WorktreesThreadStateInput) => Promise<WorktreesThreadStateResult>;
    /** Informational: what would block switching this checkout's branch in place now. */
    switchAvailability: (
      input: WorktreesSwitchAvailabilityInput,
    ) => Promise<WorktreesSwitchAvailabilityResult>;
    recover: (input: WorktreesRecoverInput) => Promise<WorktreesRecoverResult>;
  };
  worktreeSetup: {
    /** Current snapshot (null when nothing is tracked); updates arrive on `onUpdated`. */
    subscribe: (input: WorktreeSetupThreadInput) => Promise<WorktreeSetupSubscribeResult>;
    cancel: (input: WorktreeSetupActionInput) => Promise<WorktreeSetupActionResult>;
    retry: (input: WorktreeSetupActionInput) => Promise<WorktreeSetupActionResult>;
    workLocally: (input: WorktreeSetupActionInput) => Promise<WorktreeSetupActionResult>;
    /** Runs the setup script again after it failed or a restart cut it off. */
    rerunScript: (input: WorktreeSetupActionInput) => Promise<WorktreeSetupActionResult>;
    onUpdated: (
      callback: (payload: WorktreeSetupUpdatedPayload) => void,
      environmentId?: string,
    ) => () => void;
  };
  globalSearch: {
    query: (input: GlobalSearchQueryInput) => Promise<GlobalSearchQueryResult>;
  };
  agentBridge: {
    getState: () => Promise<AgentBridgeState>;
    setSchedulingGrant: (
      input: import("./agentBridge").AgentBridgeSchedulingGrantInput,
    ) => Promise<void>;
    /** Invalidation only: refetch state when it fires. */
    onStateChanged: (callback: (payload: AgentBridgeStateChanged) => void) => () => void;
    getTasks: (input: AgentBridgeGetTasksInput) => Promise<AgentBridgeGetTasksResult>;
    getTask: (taskId: string) => Promise<BotTask>;
    getTaskActivities: (
      input: AgentBridgeGetTaskActivitiesInput,
    ) => Promise<AgentBridgeGetTaskActivitiesResult>;
    createTask: (input: AgentBridgeCreateTaskInput) => Promise<BotTask>;
    replyToTask: (input: AgentBridgeReplyToTaskInput) => Promise<BotTask>;
    pauseTask: (input: AgentBridgeTaskControlInput) => Promise<BotTask>;
    resumeTask: (input: AgentBridgeTaskControlInput) => Promise<BotTask>;
    cancelTask: (input: AgentBridgeTaskControlInput) => Promise<BotTask>;
  };
  agents: {
    readTranscript: (input: AgentsReadTranscriptInput) => Promise<AgentTranscriptPage>;
    getSnapshot: (input?: AgentsGetSnapshotInput) => Promise<AgentsSnapshot>;
    dismiss: (input: AgentsDismissInput) => Promise<AgentsDismissResult>;
    onSnapshotUpdated: (callback: (snapshot: AgentsSnapshot) => void) => () => void;
  };
  usage: {
    consumeResetCredit: (
      input: UsageConsumeResetCreditInput,
    ) => Promise<UsageConsumeResetCreditResult>;
    getAccounts: (
      input: UsageGetAccountsInput,
      context?: NativeRequestContext,
    ) => Promise<UsageAccounts>;
    getSummary: (
      input: UsageGetSummaryInput,
      context?: NativeRequestContext,
    ) => Promise<UsageSummary>;
    getQuotaHistory: () => Promise<UsageQuotaHistory>;
    /** Scan local Claude transcripts for usage recommendations (up to a minute). */
    analyzeClaudeUsage: (input: UsageAnalyzeClaudeUsageInput) => Promise<ClaudeUsageAnalysis>;
    /** One thread's recorded per-turn token counts, oldest first. */
    getThreadTurns: (
      input: UsageGetThreadTurnsInput,
      context?: NativeRequestContext,
    ) => Promise<UsageThreadTurns>;
  };
  /** Private provider form/URL answers; never go through orchestration commands. */
  nativeOperations?: {
    markRead?: (input: { threadId: ThreadId }) => Promise<void>;
    historyRecovery?: (input: NativeHistoryRecoveryInput) => Promise<NativeHistoryRecovery | null>;
    resolve: (input: NativeOperationResolutionInput) => Promise<NativeOperationRecord>;
    fork: (input: NativeForkInput) => Promise<NativeOperationRecord>;
    execute: (input: NativeOperationInput) => Promise<NativeOperationRecord>;
    list: (input: { threadId: ThreadId }) => Promise<readonly NativeOperationRecord[]>;
    inspect: (input: NativeOperationInspectInput) => Promise<unknown>;
  };
  elicitation: {
    submit: (input: ElicitationSubmitInput) => Promise<ElicitationSubmitResult>;
  };
  workflowPlatform: {
    listTemplates: () => Promise<WorkflowPlatformListTemplatesResult>;
    createRun: (input: WorkflowPlatformCreateRunInput) => Promise<WorkflowPlatformCreateRunResult>;
    inspectRun: (
      input: WorkflowPlatformInspectRunInput,
    ) => Promise<WorkflowPlatformInspectRunResult>;
  };
  upstreamPorts: {
    listProjects: () => Promise<UpstreamPortsListProjectsResult>;
    getOverview: (
      input: UpstreamPortsProjectInput,
      context?: NativeRequestContext,
    ) => Promise<UpstreamOverview>;
    listTopics: (
      input: UpstreamListTopicsInput,
      context?: NativeRequestContext,
    ) => Promise<UpstreamListTopicsResult>;
    listTopicIds: (input: UpstreamListTopicIdsInput) => Promise<UpstreamListTopicIdsResult>;
    getTopic: (
      input: UpstreamGetTopicInput,
      context?: NativeRequestContext,
    ) => Promise<UpstreamTopicDetail>;
    getTopicFiles: (
      input: UpstreamGetTopicInput,
      context?: NativeRequestContext,
    ) => Promise<UpstreamTopicFiles>;
    decide: (input: UpstreamDecideInput) => Promise<UpstreamDecideResult>;
    acceptSuggestions: (input: UpstreamAcceptSuggestionsInput) => Promise<UpstreamDecideResult>;
    undoDecisions: (input: UpstreamUndoDecisionsInput) => Promise<UpstreamDecideResult>;
    expireBacklog: (input: UpstreamExpireBacklogInput) => Promise<UpstreamExpireBacklogResult>;
    run: (input: UpstreamRunInput) => Promise<UpstreamRunResult>;
    startPort: (input: UpstreamStartPortInput) => Promise<UpstreamStartPortResult>;
    previewPortGroups: (
      input: UpstreamPreviewPortGroupsInput,
    ) => Promise<UpstreamPreviewPortGroupsResult>;
    enqueuePort: (input: UpstreamEnqueuePortInput) => Promise<UpstreamEnqueuePortResult>;
    getPortQueue: (
      input: UpstreamGetPortQueueInput,
      context?: NativeRequestContext,
    ) => Promise<UpstreamGetPortQueueResult>;
    dequeuePort: (input: UpstreamDequeuePortInput) => Promise<UpstreamRevisionResult>;
    controlPortQueue: (input: UpstreamControlPortQueueInput) => Promise<UpstreamRevisionResult>;
    unlinkPort: (input: UpstreamUnlinkPortInput) => Promise<UpstreamRevisionResult>;
    retryPortReview: (input: UpstreamRetryPortReviewInput) => Promise<UpstreamRevisionResult>;
    getPortPrompt: (input: UpstreamGetPortPromptInput) => Promise<UpstreamGetPortPromptResult>;
    resolvePublication: (input: UpstreamResolvePublicationInput) => Promise<UpstreamRevisionResult>;
    addRemote: (input: UpstreamPortsProjectInput) => Promise<UpstreamRevisionResult>;
    takeOverWriter: (input: UpstreamPortsProjectInput) => Promise<UpstreamRevisionResult>;
    /** Invalidation only: refetch when it fires. */
    onChanged: (callback: (payload: UpstreamPortsChanged) => void) => () => void;
  };
  prHub: {
    listAccounts: () => Promise<ReadonlyArray<ForgeAccount>>;
    saveAccount: (input: ForgeAccountInput) => Promise<ForgeAccount>;
    removeAccount: (input: { accountId: string }) => Promise<void>;
    listAccountRouting: () => Promise<ReadonlyArray<ForgeAccountRouting>>;
    setAccountRouting: (input: ForgeAccountRouting) => Promise<void>;
    removeAccountRouting: (input: ForgeAccountRouting) => Promise<void>;
    peek: (input: PrHubPeekInput) => Promise<PrHubPeek | null>;
    getStack: (input: PrHubStackInput) => Promise<PrHubStack | null>;
    getViewedFiles: (input: PrHubViewedFilesInput) => Promise<ReadonlyArray<string>>;
    setViewedFile: (input: PrHubSetViewedFileInput) => Promise<ReadonlyArray<string>>;
    getThreadLinks: (input: {
      threadId: ThreadId;
    }) => Promise<ReadonlyArray<ThreadPullRequestLink>>;
    getThreadsForPr: (input: {
      key: PullRequestKey;
    }) => Promise<ReadonlyArray<{ threadId: ThreadId; title: string }>>;
    prepareOperation: (input: ForgePrepareOperationInput) => Promise<ForgeOperation>;
    submitOperation: (input: ForgeOperationInput) => Promise<ForgeOperation>;
    getOperation: (input: ForgeOperationInput) => Promise<ForgeOperation | null>;
    recoverOperation: (input: ForgeOperationInput) => Promise<ForgeOperation>;
    cancelOperation: (input: ForgeOperationInput) => Promise<ForgeOperation>;
    listReviewerCandidates: (input: PrHubStackInput) => Promise<unknown>;
    completions: (input: PrHubCompletionsInput) => Promise<ReadonlyArray<PrHubCompletion>>;
    getChecks: (input: PrHubChecksInput) => Promise<PrHubChecksResult>;
    getCheckLog: (input: PrHubCheckLogInput) => Promise<PrHubCheckLog>;

    getOverview: (input?: PrHubOverviewInput) => Promise<PrHubOverview>;
    claimNotifications: (input: PrHubClaimNotificationsInput) => Promise<PrHubNotificationBatch>;
    acknowledgeNotifications: (input: PrHubAcknowledgeNotificationsInput) => Promise<PrHubOverview>;
    listPullRequests: (input: PrHubListInput) => Promise<PrHubListPage>;
    refresh: (input: PrHubRefreshInput) => Promise<PrHubOverview>;
    approve: (input: PrHubReviewInput) => Promise<PrHubOverview>;
    requestChanges: (input: PrHubRequestChangesInput) => Promise<PrHubOverview>;
    comment: (input: PrHubCommentInput) => Promise<PrHubOverview>;
    merge: (input: PrHubMergeInput) => Promise<PrHubOverview>;
    markReady: (input: PrHubMarkReadyInput) => Promise<PrHubOverview>;
    reRequestReview: (input: PrHubReRequestInput) => Promise<PrHubOverview>;
    snooze: (input: PrHubSnoozeInput) => Promise<PrHubOverview>;
    unsnooze: (input: PrHubUnsnoozeInput) => Promise<PrHubOverview>;
    ignore: (input: PrHubIgnoreInput) => Promise<PrHubOverview>;
    unignore: (input: PrHubIgnoreInput) => Promise<PrHubOverview>;
    bulkUpdate: (input: PrHubBulkUpdateInput) => Promise<PrHubBulkUpdateResult>;
    acknowledgeAttention: (input: PrHubAcknowledgeAttentionInput) => Promise<PrHubOverview>;
    markSeen: (input: PrHubMarkSeenInput) => Promise<PrHubOverview>;
    markNotified: (input: PrHubMarkNotifiedInput) => Promise<PrHubOverview>;
    analyzeAdvisories: (input?: PrHubAnalyzeAdvisoriesInput) => Promise<PrHubAdvisorySnapshot>;
    getAdvisories: (input?: PrHubGetAdvisoriesInput) => Promise<PrHubAdvisorySnapshot>;
    getReviewGuide: (input: PrHubReviewGuideInput) => Promise<PullRequestReviewGuideResult>;
    generateReviewGuide: (input: PrHubReviewGuideInput) => Promise<PullRequestReviewGuideResult>;
    resolveLocalCheckout: (input: PrHubResolveCheckoutInput) => Promise<PrHubResolvedCheckout[]>;
    listLocalCheckoutCandidates: (
      input: PrHubLocalCandidatesInput,
    ) => Promise<PrHubLocalCheckoutCandidate[]>;
    getDetail: (input: PrHubDetailInput) => Promise<PrHubDetailResult>;
    getTimeline: (input: PrHubTimelineInput) => Promise<PrHubTimelinePage>;
    getUnresolvedThreads: (input: PrHubDetailInput) => Promise<PrHubUnresolvedThreadsResult>;
    getFiles: (input: PrHubFilesInput) => Promise<PrHubFilesPage>;
    getChangeBreakdown: (input: PrHubDetailInput) => Promise<PrHubChangeBreakdownResult | null>;
    replyReviewThread: (input: PrHubReplyInput) => Promise<PrHubReplyOperation>;
    getReplyOperation: (input: PrHubThreadsInput) => Promise<PrHubReplyOperation | null>;
    recoverReply: (input: PrHubRecoverReplyInput) => Promise<PrHubReplyOperation>;
    getReplyDraft: (input: PrHubThreadsInput) => Promise<PrHubReplyDraft | null>;
    saveReplyDraft: (input: PrHubSaveReplyDraftInput) => Promise<PrHubReplyDraftResult>;
    getReviewThreads: (input: PrHubThreadsInput) => Promise<PrHubThreadsPage>;
    setReviewThreadState: (input: PrHubThreadStateInput) => Promise<PrHubReviewThread>;
    getReviewDraft: (input: PrHubDetailInput) => Promise<PrHubReviewDraftResult>;
    prepareComment: (input: PrHubPrepareCommentInput) => Promise<PrHubCommentOperation>;
    submitComment: (input: PrHubCommentOperationInput) => Promise<PrHubCommentOperation>;
    getCommentOperation: (input: PrHubCommentReadInput) => Promise<PrHubCommentOperation | null>;
    recoverComment: (input: PrHubRecoverCommentInput) => Promise<PrHubCommentOperation>;
    prepareQuickReview: (input: PrHubPrepareQuickReviewInput) => Promise<PrHubReviewOperation>;
    prepareReview: (input: PrHubPrepareReviewInput) => Promise<PrHubReviewOperation>;
    track: (input: PrHubTrackInput) => Promise<TrackedPullRequest>;
    recoverReview: (input: PrHubRecoverReviewInput) => Promise<PrHubReviewOperation>;
    submitReview: (input: PrHubReviewOperationInput) => Promise<PrHubReviewOperation>;
    getReviewOperation: (input: PrHubDetailInput) => Promise<PrHubReviewOperation | null>;
    cancelReviewPreparation: (input: PrHubReviewOperationInput) => Promise<PrHubReviewOperation>;
    saveReviewDraft: (input: PrHubSaveReviewDraftInput) => Promise<PrHubReviewDraftResult>;
    updateComment: (input: PrHubUpdateCommentInput) => Promise<PrHubDetailMutationResult>;
    setReaction: (input: PrHubSetReactionInput) => Promise<PrHubDetailMutationResult>;
    changeReviewers: (input: PrHubChangeReviewersInput) => Promise<PrHubDetailMutationResult>;
    updateBranch: (input: PrHubUpdateBranchInput) => Promise<PrHubDetailMutationResult>;
    clearData: (input?: PrHubClearDataInput) => Promise<PrHubOverview>;
    onChanged: (callback: (snapshot: PrHubChanged) => void) => () => void;
    onAdvisoriesUpdated: (callback: (snapshot: PrHubAdvisoriesChanged) => void) => () => void;
  };
  orchestration: {
    searchThread: (input: ThreadSearchInput) => Promise<ThreadSearchResult>;
    getLatestSequence: (
      input?: OrchestrationGetLatestSequenceInput,
    ) => Promise<OrchestrationGetLatestSequenceResult>;
    getSnapshot: () => Promise<OrchestrationReadModel>;
    getStartupSnapshot: (
      input?: OrchestrationGetStartupSnapshotInput,
    ) => Promise<OrchestrationGetStartupSnapshotResult>;
    getThreadTailDetails: (
      input: OrchestrationGetThreadTailDetailsInput,
      context?: NativeRequestContext,
    ) => Promise<OrchestrationThreadTailDetails>;
    getRewindDrafts: (
      input: OrchestrationGetRewindDraftsInput,
    ) => Promise<OrchestrationGetRewindDraftsResult>;
    getThreadPeek: (
      input: OrchestrationGetThreadPeekInput,
      context?: NativeRequestContext,
    ) => Promise<OrchestrationThreadPeek>;
    getThreadPeeks: (
      input: OrchestrationGetThreadPeeksInput,
      context?: NativeRequestContext,
    ) => Promise<OrchestrationThreadPeeks>;
    getThreadHistoryPage: (
      input: OrchestrationGetThreadHistoryPageInput,
    ) => Promise<OrchestrationThreadHistoryPage>;
    getThreadDetails: (
      input: OrchestrationGetThreadDetailsInput,
    ) => Promise<OrchestrationGetThreadDetailsResult>;
    dispatchCommand: (command: ClientOrchestrationCommand) => Promise<{ sequence: number }>;
    getTurnDiff: (input: OrchestrationGetTurnDiffInput) => Promise<OrchestrationGetTurnDiffResult>;
    retryCheckpointCapture: (input: OrchestrationRetryCheckpointCaptureInput) => Promise<void>;
    getFullThreadDiff: (
      input: OrchestrationGetFullThreadDiffInput,
    ) => Promise<OrchestrationGetFullThreadDiffResult>;
    getThreadCommandExecutions: (
      input: OrchestrationGetThreadCommandExecutionsInput,
    ) => Promise<OrchestrationGetThreadCommandExecutionsResult>;
    getThreadCommandExecution: (
      input: OrchestrationGetThreadCommandExecutionInput,
    ) => Promise<OrchestrationGetThreadCommandExecutionResult>;
    getThreadFileChanges: (
      input: OrchestrationGetThreadFileChangesInput,
    ) => Promise<OrchestrationGetThreadFileChangesResult>;
    getThreadFileChange: (
      input: OrchestrationGetThreadFileChangeInput,
    ) => Promise<OrchestrationGetThreadFileChangeResult>;
    createWorkflow: (
      input: OrchestrationCreateWorkflowInput,
    ) => Promise<OrchestrationCreateWorkflowResult>;
    archiveWorkflow: (input: OrchestrationArchiveWorkflowInput) => Promise<void>;
    unarchiveWorkflow: (input: OrchestrationUnarchiveWorkflowInput) => Promise<void>;
    createCodeReviewWorkflow: (
      input: OrchestrationCreateCodeReviewWorkflowInput,
    ) => Promise<OrchestrationCreateCodeReviewWorkflowResult>;
    createInvestigationWorkflow: (
      input: OrchestrationCreateInvestigationWorkflowInput,
    ) => Promise<OrchestrationCreateInvestigationWorkflowResult>;
    archiveCodeReviewWorkflow: (
      input: OrchestrationArchiveCodeReviewWorkflowInput,
    ) => Promise<void>;
    archiveInvestigationWorkflow: (
      input: OrchestrationArchiveInvestigationWorkflowInput,
    ) => Promise<void>;
    unarchiveCodeReviewWorkflow: (
      input: OrchestrationUnarchiveCodeReviewWorkflowInput,
    ) => Promise<void>;
    unarchiveInvestigationWorkflow: (
      input: OrchestrationUnarchiveInvestigationWorkflowInput,
    ) => Promise<void>;
    deleteWorkflow: (
      input: OrchestrationDeleteWorkflowInput,
    ) => Promise<OrchestrationDeleteWorkflowResult>;
    deleteCodeReviewWorkflow: (
      input: OrchestrationDeleteCodeReviewWorkflowInput,
    ) => Promise<OrchestrationDeleteWorkflowResult>;
    deleteInvestigationWorkflow: (
      input: OrchestrationDeleteInvestigationWorkflowInput,
    ) => Promise<OrchestrationDeleteWorkflowResult>;
    skipDocumentReaderPass: (
      input: OrchestrationSkipDocumentReaderPassInput,
    ) => Promise<OrchestrationSkipDocumentReaderPassResult>;
    retryWorkflow: (
      input: OrchestrationRetryWorkflowInput,
    ) => Promise<OrchestrationRetryWorkflowResult>;
    retryCodeReviewWorkflow: (
      input: OrchestrationRetryCodeReviewWorkflowInput,
    ) => Promise<OrchestrationRetryWorkflowResult>;
    postCodeReviewWorkflow: (
      input: OrchestrationPostCodeReviewWorkflowInput,
    ) => Promise<OrchestrationPostCodeReviewWorkflowResult>;
    retryInvestigationWorkflow: (
      input: OrchestrationRetryInvestigationWorkflowInput,
    ) => Promise<void>;
    startImplementation: (input: OrchestrationStartImplementationInput) => Promise<void>;
    onDomainEvent: (callback: (event: OrchestrationEvent) => void) => () => void;
  };
}
