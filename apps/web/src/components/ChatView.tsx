import { ThreadFindBar } from "./chat/ThreadFindBar";
import { attachmentSources } from "../lib/attachmentUploadQueue";
import { mergeChatMcpServers, useMcpHubChatServers } from "../lib/mcpHubChat";
import { composerModelMentionItems } from "./chat/composerModelMentions";
import { formatComposerModelMention } from "@t3tools/shared/composerModelMentions";
import { useFreshSessionStore } from "../freshSessionStore";
import {
  shouldOfferComposerFocus,
  isDiffSearchEditingKey,
  isEditableFocused,
  isEventInFindScope,
} from "../lib/keyboardFocus";
import { ThreadTokenUsageProvider } from "./chat/MessageTokenUsage";
import { withTimelineApprovals, createTimelineApprovalCache } from "./chat/timelineApprovals";
import { usePublishComposerSelection } from "../activeComposerSelection";
import { useComposerTypingGuard } from "./chat/useComposerTypingGuard";
import { settleListScroll } from "./chat/settleListScroll";
import { jumpNearTimelineEnd } from "./chat/timelineFollow";
import { useReducedMotion } from "../hooks/useReducedMotion";
import { ThreadFindContext } from "./chat/threadFindContext";
import { queuedTurnLabel } from "./chat/NextTurnQueuePanel.logic";
import {
  hasPullRequestReferenceDrag,
  readPullRequestReferenceDrag,
} from "../lib/pullRequestReference";
import { hasThreadReferenceDrag, readThreadReferenceDrag } from "../lib/threadReferenceDrag";
import {
  formatThreadReference,
  threadIdOfThreadReferenceUrl,
  referencedThreadIds,
  THREAD_REFERENCE_MAX_PER_MESSAGE,
} from "@t3tools/shared/threadReferences";
import { projectProviderSnapshots } from "@t3tools/shared/serverSettings";
import { deriveProviderInstanceEntries } from "../providerInstances";
import { preserveTimelineAnchorDuringHistoryLoad } from "./chat/timelineScrollAnchors";
import { messageAttachmentSources } from "../lib/streamingTextRevision";
import { restoreClipboardSnapshot } from "../lib/snapshotClipboard";
import { WorkspaceStatusCard } from "./chat/WorkspaceStatusCard";
import { flushSync } from "react-dom";
import { AgentComputerLiveCard } from "./AgentComputerLiveCard";
import { parseNativeReviewTarget } from "@t3tools/shared/nativeReviewTarget";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { readWorkflowDetails } from "../hooks/useWorkflowDetails";
import {
  canContinue,
  captureConversation,
  captureInvestigation,
  completedInvestigation,
  hasWorkflowReply,
  useContinueWithWorkflow,
  type SelectedResponse,
} from "../lib/continueWithWorkflow";
import type { ContinuationDestination } from "../lib/workflowContinuation";
import {
  resolveThreadWorkspaceCwd,
  threadWorkspaceCwd,
  threadAttachmentWorkspaceRoots,
  threadTerminalCommandCwd,
  threadTerminalRuntimeEnv as workspaceTerminalRuntimeEnv,
} from "@t3tools/shared/threadWorkspace";
import { NativeRuntimePanel } from "./chat/NativeRuntimePanel";
import { NativeRuntimeTray } from "./chat/NativeRuntimeTray";
import { McpSignInTray } from "./chat/McpSignInTray";
import { latestNativeGoal, resolveNativeGoalMenuState } from "./chat/nativeGoal";
import { TranscriptRepairAction } from "./TranscriptRepairAction";
import { isSessionActionSupported } from "@t3tools/shared/providerRuntimeCapabilities";
import { isBlockingUserInput } from "@t3tools/shared/pendingUserInputs";
import { OpenLinkThread } from "../hooks/useOpenLink";
import { formatUsageLimits } from "../lib/usageLimits";
import { useServerCapability } from "~/protocolState";
import { hasHandoffableConversation } from "@t3tools/shared/conversationHandoff";
import { describeTaskSync, ThreadTasksPanel } from "./chat/composer/ThreadTasksPanel";
import {
  ComposerStatusStrip,
  ComposerStatusStripHostProvider,
  ComposerStatusStripSlot,
} from "./chat/composer/ComposerStatusStrip";
import {
  NoticeStatusChip,
  QueueStatusChip,
  TasksStatusChip,
  WorktreeStatusChip,
} from "./chat/composer/StatusStripChips";
import { isWorktreeSetupChip, summarizeQueueChip } from "./chat/composer/ComposerStatusStrip.logic";
import { findWorkspaceBasenameFile, isWorkspaceBasenameLookup } from "../lib/workspaceBasename";
import { resolveChatAssetTarget } from "../lib/chatAssetTarget";
import { isExternalTextPreviewPath, resolveFilePreviewTarget } from "../lib/filePreviewTarget";
import { WorkspaceMediaView } from "./WorkspaceMediaView";
import { isHomeRelativePath } from "@t3tools/shared/path";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { Dialog, DialogPopup, DialogTitle } from "./ui/dialog";
import { PROVIDER_DISPLAY_NAMES, type ProjectIssueAssetUrlInput } from "@t3tools/contracts";
import { partitionDroppedAttachments } from "../lib/droppedAttachments";
import { composerAttachmentStatus } from "../lib/attachmentValidation";
import { foldedPasteFile } from "../lib/textPaste";
import { ensureComposerUpload, persistComposerAttachment } from "../composerDraftStore";
import { useContinuationLinks } from "../continuationLinks";
import { useLocalDraftErrorStore } from "../localDraftErrorStore";
import { defaultDraftRuntimeMode } from "../lib/draftSettingsDefaults";
import { RepositoryLinks, repositoryLinksForThread } from "../repositoryLinkContext";
import { AssistantQuoteToolbar } from "./chat/AssistantQuoteToolbar";
import {
  assistantQuoteLimitError,
  type AssistantQuote,
} from "./chat/composer/ComposerAssistantQuoteNode";
import { isDocumentWorkflow } from "@t3tools/shared/documentWorkflow";
import { shouldScrollTimeline } from "./chat/timelineScrollTarget";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { isMacPlatform } from "../lib/utils";
import { shouldSubmitComposer } from "./chat/composer/sendShortcut";
import { useComposerState } from "./chat/composer/useComposerState";
import { useComposerDraft } from "./chat/composer/useComposerDraft";
import { useInitialComposerFocus } from "../hooks/useInitialComposerFocus";
import { useComposerFocus } from "./chat/useComposerFocus";
import {
  selectModelCatalogSettings,
  useComposerDispatchSettings,
} from "./chat/composer/useComposerDispatchSettings";
import { ChatComposer } from "./chat/composer/ChatComposer";
import type {
  ComposerAttachments,
  ComposerModeControls,
  ComposerNativeGoalControls,
  ComposerModelControls,
  ComposerPendingInteraction,
  ComposerProjectPickerControls,
  ComposerSendControls,
} from "./chat/composer/composerControls";
import { getServerSendLimits, useProtocolState } from "../protocolState";
import {
  type AttachmentUpload,
  type ApprovalRequestId,
  type CommandId,
  DEFAULT_MODEL_BY_PROVIDER,
  type EditorId,
  MessageId,
  type OrchestrationCommandExecutionSummary,
  type OrchestrationGetThreadFileChangesResult,
  type OrchestrationFileChangeId,
  type OrchestrationFileChangeSummary,
  type ProjectId,
  type ProjectScript,
  type ModelSlug,
  type NativeOperationCommand,
  type ResolvedKeybindingsConfig,
  type ProviderApprovalDecision,
  type ServerProvider,
  type ProviderInstanceId,
  type ProviderModelOptions,
  ThreadId,
  type TurnId,
  OrchestrationThreadActivity,
  RuntimeMode,
  ProviderInteractionMode,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts";
import {
  getMessageTextLengthIssue,
  getMessageTextMaxChars,
  getThreadReferenceLimitIssue,
} from "@t3tools/shared/providerInput";
import { formatByteSize } from "@t3tools/shared/byteSize";
import {
  createModelSelection,
  inferProviderForModel,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import {
  latestMcpStatusActivities,
  readRuntimeConfiguredPayload,
} from "@t3tools/shared/orchestrationActivityPayload";
import { areProviderModelOptionsEqual } from "@t3tools/shared/providerOptions";
import {
  type ComponentProps,
  type SetStateAction,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import {
  gitBranchesQueryOptions,
  gitStatusQueryOptions,
  observeChatGitCwd,
  selectChatRepositoryStatus,
  selectGitWorkingTree,
} from "~/lib/gitReactQuery";
import { projectSearchEntriesQueryOptions } from "~/lib/projectReactQuery";
import { providerQueryKeys } from "~/lib/providerReactQuery";
import { serverConfigQueryOptions } from "~/lib/serverReactQuery";
import { isElectron } from "../env";
import { agentBrowserPolicyFromSettings } from "@t3tools/shared/projectSettings";
import { AgentBrowserLiveCard, BrowserCapabilityChip } from "./AgentBrowserLiveCard";
import { respondToApproval } from "~/lib/respondToApproval";
import { useResolvedThemePalette } from "../hooks/useThemePalette";
import {
  buildTurnDiffSearch,
  clearFileViewSearchParams,
  clearTurnDiffSearchParams,
  parseDiffRouteSearch,
} from "../diffRouteSearch";
import { resolveAutoDockDiffTurnId, useAutoDockPanel } from "../hooks/useAutoDockPanel";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { requestDiffFileReveal } from "../diffFileReveal";
import { FileNavigationProvider } from "../fileNavigationContext";
import { TerminalCommandProvider } from "../terminalCommandContext";
import {
  clampCollapsedComposerCursor,
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  isPathSuggestionCurrent,
  expandCollapsedComposerCursor,
  isStandaloneModelPickerSlashCommand,
  parseStandaloneComposerSlashCommand,
  replaceTextRange,
} from "../composer-logic";
import {
  collectComposerMentionPaths,
  type ComposerMention,
  createComposerMention,
  reconcileComposerMentions,
  replaceComposerMentionRange,
  composerMentionsEqual,
  serializeComposerMentionPath,
} from "../composer-editor-mentions";
import {
  derivePendingApprovals,
  derivePendingUserInputs,
  derivePhase,
  createTimelineEntryCache,
  deriveTimelineEntries,
  type TimelineEntryCache,
  deriveActiveWorkStartedAt,
  deriveActivePlanState,
  deriveLatestAssistantOutputAt,
  deriveLiveWorkActivity,
  deriveLiveWorkTurnId,
  type LiveWorkActivity,
  createLocalDispatchSnapshot,
  findLatestProposedPlan,
  deriveWorkLogEntries,
  hasServerAcknowledgedLocalDispatch,
  hasActionableProposedPlan,
  isLatestTurnSettled,
  formatElapsed,
  PROVIDER_OPTIONS,
} from "../session-logic";
import {
  notifyComposerModelPick,
  pendingComposerModelPick,
  queueComposerModelPick,
  subscribeComposerModelPicks,
} from "../composerModelPicks";
import { type LegendListRef } from "@legendapp/list/react";
import { Debouncer } from "@tanstack/react-pacer";
import {
  buildPendingUserInputAnswers,
  carryDisplacedCustomAnswerIntoPrompt,
  seedPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  appendPendingUserInputFileReferences,
  togglePendingUserInputOption,
} from "../pendingUserInput";
import {
  prunableUserInputRequestIds,
  usePendingUserInputDraftStore,
  type PendingUserInputAnswersByRequestId,
  type PendingUserInputQuestionIndexByRequestId,
} from "../pendingUserInputDraftStore";
import { EMPTY_PENDING_ANSWERS, readPendingQuestion } from "./chat/composer/usePendingQuestion";
import { nextRewindDraftReadTicket, useStore } from "../store";
import {
  selectThreadById,
  selectThreadIndexById,
  useThread,
  useThreadSummaries,
} from "../threadSelectors";
import { useTestRenderCountProps } from "../lib/testRenderCount";
import {
  deletePendingTurnDispatchArtifacts,
  getPendingTurnDispatchArtifacts,
  listPendingTurnDispatchArtifacts,
  rememberAcceptedTurnMentions,
  setPendingTurnDispatchArtifacts,
  type PendingTurnDispatchState,
  type PendingTurnStartCommand,
  usePendingTurnDispatchStore,
} from "../pendingTurnDispatchStore";
import { useRecoveryStateStore } from "../recoveryStateStore";
import { isTransportConnectionErrorMessage, sanitizeThreadErrorMessage } from "../transportError";
import {
  buildPlanImplementationThreadTitle,
  buildPlanImplementationPrompt,
  resolvePlanFollowUpSubmission,
} from "../proposedPlan";
import { normalizeGeneratedThreadTitle } from "../threadTitle";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_THREAD_TERMINAL_ID,
  MAX_TERMINALS_PER_GROUP,
  type ChatMessage,
  type TaskItem as ThreadTaskItem,
  type TurnDiffSummary,
} from "../types";
import { basenameOfPath } from "../vscode-icons";
import { useTheme } from "../hooks/useTheme";
import { usePromptStashController } from "../hooks/usePromptStashController";
import { useProjectBreadcrumbActions } from "../hooks/useProjectBreadcrumbActions";
import { useSwitchDraftProject } from "../hooks/useSwitchDraftProject";
import { type ThreadActionId, useThreadActionController } from "../hooks/useThreadActionController";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import {
  ensureThreadHistoryBackfill,
  fetchAndSyncThreadDetail,
  fetchThreadFileChangesDelta,
  fullThreadFileChangesQueryOptions,
  loadOlderThreadActivitiesPage,
  loadThreadHistoryAroundMessage,
  mergeThreadFileChangesResult,
  orchestrationQueryKeys,
  shouldBackfillThreadHistory,
} from "../lib/orchestrationReactQuery";
import { buildLocalDraftThread } from "../lib/draftThreads";
import { ensureThreadHistoryState } from "../lib/threadHistory";
import { finishThreadOpenTrace } from "../lib/threadOpenTrace";
import { isTerminalFocused } from "../lib/terminalFocus";
import { createTerminalCloseRepeatGuard } from "../lib/terminalCloseShortcut";
import { isKeyboardEventComposing } from "../lib/keyboardComposition";
import { recordModelSelection } from "../modelPreferencesStore";
import { selectServerSettings, useSettings, useUpdateSettings } from "../hooks/useSettings";
import {
  type FavoritePreset,
  type FavoritePresetSelection,
  listUsableFavoritePresets,
  resolveCurrentFavoritePresetIndex,
  type UsableFavoritePreset,
} from "../favoritePresets";
import { rememberRecentModel } from "../recentModels";
import {
  applyFavoritePresetEffort,
  useFavoritePresetShortcuts,
} from "./chat/useFavoritePresetShortcuts";
import { useWsConnectionState } from "../wsConnectionState";
import { UnconfirmedSubmissionError } from "../wsTransport";
import BranchToolbar, { BranchToolbarRow } from "./BranchToolbar";
import {
  PlainGroupWorkspacePicker,
  projectRepositoriesQueryOptions,
  resolveWorktreeRepositorySelection,
  useWorktreeRepositoryChoices,
  WorktreeRepositoryPicker,
} from "./RepositoryPicker";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import {
  selectSurfaceHeaderState,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { setSearchParamsForSurface } from "../rightPanelNavigation";
import { ThreadSplitDropZone, type ThreadSplitDropTarget } from "./chat/ThreadSplitDropZone";
import {
  canMakeThreadMain,
  canOpenThreadBeside,
  makeThreadMain,
  openThreadBeside,
} from "../lib/splitThreads";
import { useProactivePanels } from "../hooks/useProactivePanels";
import { canStartImplementation, workflowContainsThread } from "./workflow/workflowUtils";
import { codeReviewWorkflowContainsThread } from "./workflow/codeReviewWorkflowUtils";
import { investigationWorkflowContainsThread } from "./workflow/investigationWorkflowUtils";
import { HardDriveIcon, MessagesSquareIcon } from "lucide-react";
import { Button } from "./ui/button";

import { randomUUID } from "~/lib/utils";

import { toastManager } from "./ui/toast";
import { useProjectScriptMutations } from "~/hooks/useProjectScriptMutations";
import { projectScriptIdFromCommand, projectScriptTerminalOptions } from "~/projectScripts";
import { AppTitlebar } from "./AppTitlebar";
import { workflowDisplayType } from "../lib/workflowType";
import { resolveThreadStatusPillForThread } from "../threadStatus";
import { newCommandId, newMessageId, newThreadId } from "~/lib/utils";
import { wasBootstrapThreadRolledBack } from "~/lib/bootstrapErrors";
import { ensureNativeApi, readNativeApi } from "~/nativeApi";
import { normalizeLocalPath } from "~/localPathBridge";
import { environmentAllows, useThreadEnvironmentId } from "~/environmentCapabilities";
import { useAppSettingsSelector } from "../appSettings";
import {
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  type PersistedComposerImageAttachment,
  type PromptStashDraftSelection,
  useComposerDraftStore,
  hasSendableComposerDraftContent,
  settleDraftThreadPromotion,
} from "../composerDraftStore";
import {
  appendAttachedFilesToPrompt,
  sanitizeAttachedFileReferencePaths,
} from "../lib/attachedFiles";
import {
  normalizeFilePathForDiffLookup,
  shouldOpenFileInDiffPanel,
} from "../lib/normalizeFilePathForDiff";
import {
  appendTerminalContextsToPrompt,
  deriveDisplayedUserMessageState,
  insertInlineTerminalContextPlaceholder,
  removeInlineTerminalContextPlaceholder,
  type TerminalContextDraft,
  type TerminalContextSelection,
} from "../lib/terminalContext";
import { shouldUseCompactComposerFooter } from "./composerFooterLayout";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";

import {
  authorizeComposerMentionPaths,
  authorizeFileTreeMention,
  composerFileMention,
  dataTransferHasFileTreeMention,
  readFileTreeDragMention,
  workspaceIdentityForRoot,
} from "./fileTreeDragMention";
import { registerComposerFileMentionInserter } from "./composerFileMentionInsertion";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";
import {
  type ChatDiffContext,
  type IssueNavigationRequest,
  MessagesTimeline,
  type MessagesTimelineEmptyState,
  type TimelineGutters,
} from "./chat/MessagesTimeline";
import {
  GUTTER_CARDS_MIN_GUTTER,
  nextFollowTailRequest,
  resolveGutterFeature,
} from "./chat/MessagesTimeline.logic";
import { ChatRightGutter } from "./chat/ChatRightGutter";
import {
  promptLinkRepositoryOf,
  promptLinkScheme,
  threadLinkFor,
} from "./promptLinks/copyPromptLink";
import { OlderActivityHistoryControl } from "./chat/OlderActivityHistoryControl";
import { NewerMessageHistoryControl } from "./chat/NewerMessageHistoryControl";

import { ChatHeader } from "./chat/ChatHeader";
import { ChatStatusAnnouncer, deriveChatStatusOutcome } from "./chat/ChatStatusAnnouncer";
import { TurnDetailAnnouncer } from "./chat/TurnDetailAnnouncer";
import { stripMarkdownToPlainText } from "./sidebar/sidebarPeek";
import { serializeAssistantResponseContext } from "@t3tools/shared/assistantResponseContext";
import { AssistantResponseCard } from "./chat/AssistantResponseCard";
import { useComposerFocusRequestStore } from "../composerFocusRequestStore";
import { JumpToLatestButton, timelineTailSnapshot } from "./chat/JumpToLatestButton";
import { TimelineNavigationStatusBanner } from "./chat/TimelineNavigationStatus";
import { useThreadFind } from "./chat/useThreadFind";
import { useTimelineNavigation } from "./chat/useTimelineNavigation";
import { ComposerDock, ComposerDockColumn } from "./chat/composer/ComposerDock";
import { COMPOSER_TRAY_PANEL_CLASS_NAME, ComposerTray } from "./chat/composer/ComposerTray";
import { ThreadNoticeStack, type ThreadNotice } from "./chat/ThreadNoticeStack";
import {
  ExpandedImageDialog,
  refreshExpandedImageActionSources,
  type ExpandedImagePreview,
} from "./chat/ExpandedImagePreview";
import { type ImageAttachmentActionItem } from "./chat/imageAttachmentActions";
import { type ImageAttachmentAction } from "./chat/useImageAttachmentActions";
import { useImageAttachmentActions } from "./chat/useImageAttachmentActions";

import { RewindDraftPanel } from "./chat/RewindDraftPanel";
import { computeRevertImpact } from "./chat/revertImpact";
import {
  describePendingRevert,
  isRewindInFlight,
  withoutSettledRewindFailures,
} from "./chat/rewindDraftCopy";
import {
  ensureRewindUiSubscription,
  rewindUi,
  useRewindUiStore,
  type LandedRewind,
} from "../rewindUi";
import { nextRewindUiExpiry } from "../rewindUi.logic";
import type { RewindDraft } from "@t3tools/contracts";
import { UserInputAttachments } from "./chat/UserInputAttachments";
import { AsyncUserInputPanel } from "./chat/AsyncUserInputPanel";
import { ElicitationPanel } from "./chat/ElicitationPanel";
import { NextTurnQueuePanel, NextTurnQueueSync } from "./chat/NextTurnQueuePanel";
import {
  canRerunWorktreeSetupScript,
  canStopWorktreeSetupScript,
  shouldShowWorktreeSetupCard,
  WorktreeSetupCard,
} from "./chat/WorktreeSetupCard";
import { useWorktreeSetup } from "../hooks/useWorktreeSetup";
import { runFanOut, toggleFanOutModel, type FanOutAttempt, type FanOutModel } from "./chat/fanOut";

import {
  resolvePlanningWorkflowThreadSlot,
  resolveCodeReviewWorkflowThreadSlot,
  resolveInvestigationWorkflowThreadSlot,
  extendReplacementRangeForTrailingSpace,
  syncTerminalContextsByIds,
  terminalContextIdListsEqual,
  summarizeTaskCounts,
  deriveFallbackTasksFromPlan,
  isEventInDialogKeybindingContext,
  providerKindForDriver,
  selectChatViewSettings,
  selectFavoritePresets,
} from "./chat/chatViewHelpers";
import {
  keepDraftWorkspaceChoice,
  readPendingWorkspaceDefault,
  useCreateProjectBackedDraftThread,
  waitForWorkspaceDefault,
} from "../hooks/useCreateProjectBackedDraftThread";
import { isDraftWorkspaceChoicePending } from "../lib/draftWorkspaceChoice";
import { EMPTY_QUEUE_THREAD_STATE, useNextTurnQueueStore } from "../nextTurnQueueStore";
const EMPTY_FAN_OUT: ReadonlyArray<FanOutModel> = [];

import { ComposerCommandItem } from "./chat/ComposerCommandMenu";
import { McpPromptDialog, type McpPromptRequest } from "./chat/composer/McpPromptDialog";
import { MCP_COMPOSER_RESOURCE_TEXT_BYTES } from "@t3tools/contracts";
import {
  fitMcpResourceContext,
  formatMcpResourceContext,
  formatMcpResourceReference,
  type McpResourceContextPart,
  neutralizeMcpResourceReferences,
  uniqueMcpResourceReferences,
} from "@t3tools/shared/mcpComposer";
import {
  mcpComposerPromptsQueryOptions,
  mcpComposerResourcesQueryOptions,
} from "../lib/mcpReactQuery";
import {
  isMcpImageResource,
  mcpPromptMenuItems,
  mcpResourceImageFiles,
  mcpResourceMenuItems,
  mcpResourceTextParts,
} from "../lib/mcpComposerMenu";

import { getComposerReasoningStep } from "./chat/composerProviderState";

import { ProviderHealthBanner, providerHealthChip } from "./chat/ProviderHealthBanner";
import { fullestLowDiskVolume, LowDiskSpaceBanner } from "./chat/LowDiskSpaceBanner";
import { useDiskSpaceStatus } from "../hooks/useDiskSpaceStatus";
import {
  ProviderRuntimeInfoBanner,
  ProviderRuntimeInfoChip,
} from "./chat/ProviderRuntimeInfoBanner";
import { UsageLimitNotice } from "./chat/UsageLimitNotice";
import { resolveUsageLimitNotice } from "./chat/UsageLimitNotice.logic";
import { ThreadErrorBanner } from "./chat/ThreadErrorBanner";
import { AuthFailureNotice } from "./chat/AuthFailureNotice";
import { dismissThreadSessionError } from "../threadErrorDismissals";
import { PendingSendRecoveryBanner } from "./chat/PendingSendRecoveryBanner";

import {
  buildComposerSkillReplacement,
  buildFirstSendBootstrap,
  buildSlashComposerMenuItems,
  resolveComposerNativeSlashCommands,
  createAttachmentPreviewHandoffProjector,
  deriveTimelineMessages,
  buildRevertIndexByUserMessageId,
  deriveProviderRuntimeInfoEntries,
  buildExpiredTerminalContextToastCopy,
  shouldRenderTimelineContent,
  cloneComposerImageForRetry,
  collectUserMessageBlobPreviewUrls,
  createCachedAbsolutePathComparisonNormalizer,
  deriveComposerSendState,
  DISMISSED_PROVIDER_STATUS_KEY,
  DismissedProviderStatusSchema,
  LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
  LastInvokedScriptByProjectSchema,
  type PendingTurnDispatchRollback,
  PullRequestDialogState,
  attachedFileReferenceWarnings,
  resolveAttachedFileReferencePaths,
  rewriteComposerRuntimeSkillInvocationForSend,
  revokeBlobPreviewUrl,
  revokeComposerImagePreviewUrls,
  revokeUserMessagePreviewUrls,
  resolveSubmissionIntent,
  shouldRunNativeReviewShortcut,
  shouldRunNativeAsideShortcut,
} from "./ChatView.logic";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { ThreadDetailsLoadingState } from "./StartupLoadingState";
import { threadTimelineMemory } from "./chat/threadTimelineMemory";
import { useStableCallback } from "../hooks/useStableCallback";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./ui/empty";
import { WORK_LOG_PAGE_SIZE } from "./chat/workLogConstants";
import { useThreadPromptCache } from "../lib/useThreadCacheTurns";
import {
  IMAGE_ONLY_BOOTSTRAP_PROMPT,
  isImageOnlyBootstrapPrompt,
} from "@t3tools/shared/composerSendText";
import { CODEX_NATIVE_ASIDE_COMMAND } from "@t3tools/shared/slashCommands";
import { openNewSideChat } from "../lib/sideChats";
import { sendThreadReply } from "../lib/sendThreadReply";

const ATTACHMENT_PREVIEW_HANDOFF_TTL_MS = 5000;
const EMPTY_ACTIVITIES: OrchestrationThreadActivity[] = [];
const EMPTY_COMMAND_EXECUTIONS: OrchestrationCommandExecutionSummary[] = [];
const EMPTY_TASKS: ThreadTaskItem[] = [];
const EMPTY_TIMELINE_MESSAGES: ChatMessage[] = [];
const EMPTY_KEYBINDINGS: ResolvedKeybindingsConfig = [];
const EMPTY_AVAILABLE_EDITORS: EditorId[] = [];
const EMPTY_PROVIDER_STATUSES: ServerProvider[] = [];
const COMPOSER_PATH_QUERY_DEBOUNCE_MS = 120;
const COMPOSER_FOCUS_REQUEST_MAX_FRAMES = 120;
const SCRIPT_TERMINAL_COLS = 120;
type SendIntent = "auto" | "queue-tail" | "queue-head" | "send-now" | "steer";
const SCRIPT_TERMINAL_ROWS = 30;

const WorkflowImplementDialog = lazy(() =>
  import("./workflow/WorkflowImplementDialog").then((module) => ({
    default: module.WorkflowImplementDialog,
  })),
);
const ThreadTerminalDrawer = lazy(() => import("./ThreadTerminalDrawer"));
// The composer dock floats inside the conversation; the nearest area wins.
const CONVERSATION_WORKSPACE_AREA = workspaceAreaProps("conversation", 1, "Conversation");
const COMPOSER_WORKSPACE_AREA = workspaceAreaProps("composer", 2, "Message input");
const CHAT_PANE_STYLE = { containerType: "inline-size" } as const;

type NativeApiClient = NonNullable<ReturnType<typeof readNativeApi>>;
type PendingTurnDispatch = PendingTurnDispatchState;

type ChatHeaderPanelStateProp = "diffState" | "filesState" | "agentsState" | "previewState";

// Subscribes to the header's panel toggle states here, so opening or closing a panel re-renders
// the header without re-rendering ChatView and the composer.
function ChatHeaderWithPanelState(
  props: Omit<ComponentProps<typeof ChatHeader>, ChatHeaderPanelStateProp | "workingTree"> & {
    panelThreadId: ThreadId;
    repositoryQueryOptions: ReturnType<typeof gitStatusQueryOptions>;
  },
) {
  const { panelThreadId, repositoryQueryOptions, ...headerProps } = props;
  const { data: workingTree } = useQuery({
    ...repositoryQueryOptions,
    enabled: false,
    select: selectGitWorkingTree,
  });
  const panelState =
    (surfaceId: string) => (store: ReturnType<typeof useRightPanelStore.getState>) =>
      selectSurfaceHeaderState(
        selectThreadRightPanelState(store.byThreadId, panelThreadId),
        surfaceId,
      );
  const diffState = useRightPanelStore(panelState("diff"));
  const filesState = useRightPanelStore(panelState("files"));
  const agentsState = useRightPanelStore(panelState("agents"));
  const previewState = useRightPanelStore(panelState("preview"));
  return (
    <ChatHeader
      {...headerProps}
      workingTree={workingTree}
      diffState={diffState}
      filesState={filesState}
      agentsState={agentsState}
      previewState={previewState}
    />
  );
}

interface ChatViewProps {
  embedded?: boolean;
  threadId: ThreadId;
  openInShortcutEnabled: boolean;
  liveAgentCount: number;
  focusTimelineEntryId?: string | undefined;
  focusTimelineEntryKind?: "message" | "activity" | undefined;
}

// Memoized: props are primitives, so streamed tokens and panel updates only re-render this
// component when they change a prop, such as which surface owns the editor shortcut.
function makePendingQuestionReader(
  threadId: ThreadId,
  request: Parameters<typeof readPendingQuestion>[1],
) {
  return () => readPendingQuestion(threadId, request);
}

function setThreadError(targetThreadId: ThreadId | null, error: string | null) {
  if (!targetThreadId) return;
  const nextError = sanitizeThreadErrorMessage(error);
  const store = useStore.getState();
  if (selectThreadIndexById(store).has(targetThreadId)) {
    store.setError(targetThreadId, nextError);
    return;
  }
  useLocalDraftErrorStore.getState().setError(targetThreadId, nextError);
}

export default memo(function ChatView({
  embedded = false,
  threadId,
  openInShortcutEnabled,
  liveAgentCount,
  focusTimelineEntryId: routeFocusTimelineEntryId,
  focusTimelineEntryKind = "message",
}: ChatViewProps) {
  const testRenderCountProps = useTestRenderCountProps();
  const nextTurnQueueState = useNextTurnQueueStore(
    (store) => store.byThreadId[threadId] ?? EMPTY_QUEUE_THREAD_STATE,
  );
  // Summaries only: other threads' streaming deltas must not re-render this view.
  const threadSummaries = useThreadSummaries();
  const projects = useStore((store) => store.projects);
  const [referencedAsset, setReferencedAsset] = useState<{
    identity: ProjectIssueAssetUrlInput["identity"];
    path: string;
    name: string;
    cwd?: string | undefined;
  } | null>(null);
  const planningWorkflows = useStore((store) => store.planningWorkflows);
  const codeReviewWorkflows = useStore((store) => store.codeReviewWorkflows);
  const investigationWorkflows = useStore((store) => store.investigationWorkflows);
  const markThreadVisited = useStore((store) => store.markThreadVisited);
  const syncStartupSnapshot = useStore((store) => store.syncStartupSnapshot);
  const syncThreadTailDetails = useStore((store) => store.syncThreadTailDetails);
  const setStoreThreadError = useStore((store) => store.setError);
  const setChangedFilesExpandedForThread = useStore(
    (store) => store.setChangedFilesExpandedForThread,
  );
  const changedFilesExpandedByThreadId = useStore((store) => store.changedFilesExpandedByThreadId);
  const settings = useAppSettingsSelector(selectChatViewSettings);
  const reducedMotion = useReducedMotion();
  // Jump to latest glides like tail-following unless motion is reduced or off.
  const smoothFollow = !reducedMotion && settings.timelineFollowMotion !== "instant";
  const smoothFollowRef = useRef(smoothFollow);
  smoothFollowRef.current = smoothFollow;
  const unifiedSettings = useSettings(selectModelCatalogSettings);
  const favoritePresets = useSettings(selectFavoritePresets);
  const { updateSettings: updateUnifiedSettings } = useUpdateSettings();
  const saveFavoritePresets = useStableCallback(
    (favorites: ReadonlyArray<FavoritePreset>) => void updateUnifiedSettings({ favorites }),
  );
  const environmentId = useThreadEnvironmentId(threadId);
  const serverConfigQuery = useQuery(serverConfigQueryOptions(environmentId));
  const diskSpaceStatus = useDiskSpaceStatus();
  const timestampFormat = settings.timestampFormat;
  // Space the timeline measured beside the conversation column. Status cards
  // move into the right gutter once it is wide enough (with hysteresis).
  // Only the boolean lives in state: the measured width changes every frame
  // while a panel animates and reaches the gutter column through CSS instead.
  const [gutterCardsFit, setGutterCardsFit] = useState(false);
  const wideScreenGuttersRef = useRef(settings.wideScreenGutters);
  wideScreenGuttersRef.current = settings.wideScreenGutters;
  const lastRightGutterRef = useRef(0);
  const onTimelineGuttersChange = useCallback((gutters: TimelineGutters) => {
    lastRightGutterRef.current = gutters.right;
    // A crossing must not re-render the conversation while the feature is off.
    if (!wideScreenGuttersRef.current) return;
    setGutterCardsFit((current) =>
      resolveGutterFeature(gutters.right, current, GUTTER_CARDS_MIN_GUTTER),
    );
  }, []);
  useEffect(() => {
    setGutterCardsFit(
      settings.wideScreenGutters &&
        resolveGutterFeature(lastRightGutterRef.current, false, GUTTER_CARDS_MIN_GUTTER),
    );
  }, [settings.wideScreenGutters]);
  const showGutterCards = settings.wideScreenGutters && gutterCardsFit;
  const tasksPanelAutoOpen = settings.tasksPanelAutoOpen;
  const tasksPanelAutoOpenRef = useRef(tasksPanelAutoOpen);
  useEffect(() => {
    tasksPanelAutoOpenRef.current = tasksPanelAutoOpen;
  }, [tasksPanelAutoOpen]);
  const wsConnectionState = useWsConnectionState();
  const wsInteractionBlocked =
    wsConnectionState.phase !== "connected" || !wsConnectionState.synchronized;
  const navigate = useNavigate();
  const router = useRouter();
  // Drag-to-split targets the main conversation only, and only where the
  // right panel docks inline (the sheet layout has no room beside it).
  const messagesWrapperRef = useRef<HTMLDivElement>(null);
  const rightPanelUsesSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const splitDropEnabled = !embedded && !rightPanelUsesSheet;
  const splitDropTarget = useMemo<ThreadSplitDropTarget>(
    () => ({
      canOpenBeside: (otherId) => canOpenThreadBeside(threadId, otherId as ThreadId),
      onOpenBeside: (otherId) => {
        openThreadBeside(threadId, otherId as ThreadId);
      },
      canMakeMain: (surfaceId) => canMakeThreadMain(threadId, surfaceId),
      onMakeMain: (surfaceId) => {
        const nextMain = makeThreadMain(threadId, surfaceId);
        if (nextMain) void navigate({ to: "/$threadId", params: { threadId: nextMain } });
      },
    }),
    [navigate, threadId],
  );
  const threadActionController = useThreadActionController({ activeThreadId: threadId });
  const { resolvedTheme } = useTheme();
  const { revision: themePaletteRevision } = useResolvedThemePalette(resolvedTheme);
  const queryClient = useQueryClient();
  const {
    composerDraft,
    prompt,
    composerImages,
    composerFilePaths,
    composerTerminalContexts,
    composerSendState,
    nonPersistedComposerImageIds,
    setComposerDraftPrompt,
    setComposerDraftFilePaths,
    setComposerDraftProvider,
    setComposerDraftProviderInstance,
    setComposerDraftModel,
    setComposerDraftModelOptions,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    addComposerDraftImages,
    importComposerDraftImages,
    pendingComposerImageImportCount,
    addComposerDraftFilePaths,
    removeComposerDraftImage,
    removeComposerDraftFilePath,
    insertComposerDraftTerminalContext,
    removeComposerDraftTerminalContext,
    setComposerDraftTerminalContexts,
    clearComposerDraftPersistedAttachments,
    syncComposerDraftPersistedAttachments,
    clearComposerDraftContent,
    setDraftThreadContext,
    getDraftThreadByProjectId,
    getDraftThread,
    setProjectDraftThreadId,
    draftThread,
  } = useComposerDraft(threadId);
  const replyToResponse = useComposerDraftStore(
    (state) => state.draftsByThreadId[threadId]?.replyTo ?? null,
  );
  const {
    isDragOverComposer,
    setIsDragOverComposer,
    composerDropKind,
    setComposerDropKind,
    isComposerFooterCompact,
    setIsComposerFooterCompact,
    isModelPickerOpen,
    setIsModelPickerOpen,
    composerCursor,
    setComposerCursor,
    composerTrigger,
    setComposerTrigger,
    composerEditorRef,
    composerFileMentionInserterRef,
    composerFormRef,
    composerImagesRef,
    composerSelectLockRef,
    composerMenuOpenRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    dragDepthRef,
  } = useComposerState(prompt, composerDraft.mentions);
  const promptRef = useRef(prompt);
  const composerMentionsRef = useRef(composerDraft.mentions);
  const composerRedesign = useServerCapability("composer-redesign");
  const getComposerTimeline = useCallback(() => {
    const node = legendListRef.current?.getScrollableNode?.();
    return node instanceof HTMLElement ? node : null;
  }, []);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [isJumpingToLatest, setIsJumpingToLatest] = useState(false);
  // The tail when the reader left the end. The pill mounts after a debounce,
  // so it compares against this rather than the tail at mount.
  const latestTimelineTailRef = useRef<ReturnType<typeof timelineTailSnapshot> | null>(null);
  // Scopes the selection quote actions to this chat when another one is open beside it.
  const quoteRootRef = useRef<HTMLDivElement>(null);
  const [leftEndTail, setLeftEndTail] = useState<ReturnType<typeof timelineTailSnapshot> | null>(
    null,
  );

  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  // Issue shortcuts ask the timeline for a jump; each press is a new nonce.
  const [issueNavigationRequest, setIssueNavigationRequest] =
    useState<IssueNavigationRequest | null>(null);
  const {
    canCopyImage,
    usesCustomImageContextMenu,
    pendingAction,
    runImageAction,
    showImageActionMenu,
  } = useImageAttachmentActions(threadId);
  const [optimisticUserMessages, setOptimisticUserMessages] = useState<ChatMessage[]>([]);
  const optimisticUserMessagesRef = useRef(optimisticUserMessages);
  optimisticUserMessagesRef.current = optimisticUserMessages;
  const composerFilePathsRef = useRef<string[]>(composerFilePaths);
  const composerTerminalContextsRef = useRef<TerminalContextDraft[]>(composerTerminalContexts);
  const localDraftErrorsByThreadId = useLocalDraftErrorStore((store) => store.errorsByThreadId);
  const pendingTurnDispatch = usePendingTurnDispatchStore(
    (store) => store.pendingByThreadId[threadId] ?? null,
  );
  const setStorePendingTurnDispatch = usePendingTurnDispatchStore(
    (store) => store.setPendingTurnDispatch,
  );
  const updateStorePendingTurnDispatch = usePendingTurnDispatchStore(
    (store) => store.updatePendingTurnDispatch,
  );
  const isConnecting = !useProtocolState().ready;
  // Only covers the dispatch round trip; the revert itself is tracked by `rewindUi`.
  const [isDispatchingRevert, setIsDispatchingRevert] = useState(false);
  const [respondingRequestIds, setRespondingRequestIds] = useState<ApprovalRequestId[]>([]);
  const [answerAttachments, setAnswerAttachments] = useState<Record<string, AttachmentUpload[]>>(
    {},
  );
  const [respondingUserInputRequestIds, setRespondingUserInputRequestIds] = useState<
    ApprovalRequestId[]
  >([]);
  const setPendingUserInputAnswersByRequestId = useCallback(
    (update: SetStateAction<PendingUserInputAnswersByRequestId>) =>
      usePendingUserInputDraftStore.getState().setAnswers(threadId, update),
    [threadId],
  );
  const setPendingUserInputQuestionIndexByRequestId = useCallback(
    (update: SetStateAction<PendingUserInputQuestionIndexByRequestId>) =>
      usePendingUserInputDraftStore.getState().setQuestionIndex(threadId, update),
    [threadId],
  );
  const [expandedWorkGroups, setExpandedWorkGroups] = useState<Record<string, number>>({});
  const [workGroupCollapseOverrides, setWorkGroupCollapseOverrides] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [expandedFileChangeDiffs, setExpandedFileChangeDiffs] = useState<Record<string, boolean>>(
    {},
  );
  const [expandedCommandExecutions, setExpandedCommandExecutions] = useState<
    Record<string, boolean>
  >({});
  const [tasksPanelOpen, setTasksPanelOpen] = useState(false);
  const previousTaskPanelThreadIdRef = useRef<ThreadId | null>(null);
  const previousThreadTaskCountRef = useRef(0);
  const tasksPanelManuallyCollapsedRef = useRef(false);
  const onToggleTasksPanel = useStableCallback(() => {
    setTasksPanelOpen((open) => {
      tasksPanelManuallyCollapsedRef.current = open;
      return !open;
    });
  });
  const planSidebarOpen = useRightPanelStore((store) => {
    const state = selectThreadRightPanelState(store.byThreadId, threadId);
    return state.isOpen && state.surfaces.some((surface) => surface.id === "plan");
  });
  const [workflowImplementDialogOpen, setWorkflowImplementDialogOpen] = useState(false);
  const [mcpPromptRequest, setMcpPromptRequest] = useState<McpPromptRequest | null>(null);
  // Set every render; the memoized menu handler calls through these.
  const mcpComposerActionsRef = useRef<{
    insertMcpPrompt: (
      request: McpPromptRequest,
      values: Record<string, string>,
    ) => Promise<boolean>;
    attachMcpResourceImage: (serverName: string, uri: string, label: string) => Promise<void>;
  } | null>(null);
  const readComposerSnapshotRef = useRef<() => { value: string; expandedCursor: number }>(() => ({
    value: "",
    expandedCursor: 0,
  }));
  const applyPromptReplacementRef = useRef<
    (rangeStart: number, rangeEnd: number, replacement: string) => boolean
  >(() => false);

  // Tracks whether the user explicitly dismissed the sidebar for the active turn.
  const planSidebarDismissedForTurnRef = useRef<string | null>(null);
  const [terminalFocusRequestId, setTerminalFocusRequestId] = useState(0);
  const [composerHighlightedItemId, setComposerHighlightedItemId] = useState<string | null>(null);
  const [pullRequestDialogState, setPullRequestDialogState] =
    useState<PullRequestDialogState | null>(null);
  const [attachmentPreviewHandoffByMessageId, setAttachmentPreviewHandoffByMessageId] = useState<
    Record<string, string[]>
  >({});

  const [lastInvokedScriptByProjectId, setLastInvokedScriptByProjectId] = useLocalStorage(
    LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
    {},
    LastInvokedScriptByProjectSchema,
  );
  const legendListRef = useRef<LegendListRef | null>(null);
  const timelineEntryRowIndexMapRef = useRef<ReadonlyMap<string, number> | null>(null);
  const timelineLeaveEndRef = useRef<(() => void) | null>(null);
  const isAtEndRef = useRef(true);

  const onSendRef = useRef<
    | ((
        event?: { preventDefault: () => void },
        intent?: SendIntent,
        onAdmitted?: () => void,
      ) => Promise<void>)
    | null
  >(null);

  const attachmentPreviewHandoffByMessageIdRef = useRef<Record<string, string[]>>({});
  const attachmentPreviewHandoffTimeoutByMessageIdRef = useRef<Record<string, number>>({});
  const pendingTurnDispatchRef = useRef<PendingTurnDispatch | null>(null);
  pendingTurnDispatchRef.current = pendingTurnDispatch;
  const sendInFlightRef = useRef(false);
  const sideChatRetryRef = useRef<{
    parentId: ThreadId;
    childId: ThreadId;
    draftKey: string;
  } | null>(null);

  const terminalOpenByThreadRef = useRef<Record<string, boolean>>({});
  const endScrollGenerationRef = useRef(0);
  const latestJumpControllerRef = useRef<AbortController | null>(null);
  const cancelEndScroll = useCallback(() => {
    endScrollGenerationRef.current++;
    latestJumpControllerRef.current?.abort();
  }, []);
  const scrollToEnd = useCallback(async (animated = false) => {
    const list = legendListRef.current;
    if (!list) return;
    const generation = ++endScrollGenerationRef.current;
    const cancelled = () =>
      !isMountedRef.current ||
      legendListRef.current !== list ||
      generation !== endScrollGenerationRef.current;
    // Do not wait for an estimated virtual-list scroll to resolve before
    // correcting it against the measured layout.
    void Promise.resolve(list.scrollToEnd?.({ animated })).catch((error) => {
      if (!cancelled()) console.warn("Could not start scrolling to the latest message", error);
    });
    await settleListScroll(list, cancelled);
    if (cancelled()) return;
    const node = list.getScrollableNode?.();
    const atEnd =
      node instanceof HTMLElement && node.scrollHeight - node.scrollTop - node.clientHeight <= 2;
    isAtEndRef.current = atEnd;
    showScrollDebouncer.current?.cancel();
    setShowScrollToBottom(!atEnd);
  }, []);
  // Pin the scroll position to the bottom before a new row is appended.
  // Flipping `isAtEndRef`/`setShowScrollToBottom` optimistically is only safe
  // once LegendList is mounted and can observe the scroll position - otherwise
  // the debouncer-driven pill fights the optimistic state the moment the user
  // nudges the wheel. When the ref isn't attached yet (first send before the
  // list has mounted) retry on the next animation frame so the flip applies
  // as soon as the list is available.
  // Admission can resolve after the user switched threads (this view is keyed
  // per thread); an unmounted view must neither scroll nor keep retrying.
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      latestJumpControllerRef.current?.abort();
    };
  }, []);
  const pinToEnd = useCallback((framesLeft = 30) => {
    if (!isMountedRef.current) return;
    const list = legendListRef.current;
    if (!list) {
      if (
        framesLeft > 0 &&
        typeof window !== "undefined" &&
        typeof window.requestAnimationFrame === "function"
      ) {
        window.requestAnimationFrame(() => pinToEnd(framesLeft - 1));
      }
      return;
    }
    isAtEndRef.current = true;
    showScrollDebouncer.current?.cancel();
    setShowScrollToBottom(false);
    // With smooth following the timeline's follow request decides: it glides
    // when the end is near and jumps exactly when it is far. An instant jump
    // here would land first and leave nothing to glide.
    if (smoothFollowRef.current) return;
    list.scrollToEnd?.({ animated: false });
  }, []);
  const [followNextTailNonce, setFollowNextTailNonce] = useState(0);
  // Only a send that starts a new turn follows the tail; steering, queueing
  // and rejected sends leave the reader where they are.
  const followNewTurn = useCallback(() => {
    if (!isMountedRef.current) return;
    setFollowNextTailNonce(nextFollowTailRequest);
    pinToEnd();
  }, [pinToEnd]);
  // Lazy-init so the Debouncer instance is constructed exactly once — passing
  // `new Debouncer(...)` directly to `useRef` would allocate a fresh instance on
  // every render (only the first is retained, the rest are thrown away).
  const showScrollDebouncer = useRef<Debouncer<() => void> | null>(null);
  if (showScrollDebouncer.current === null) {
    showScrollDebouncer.current = new Debouncer(() => setShowScrollToBottom(true), { wait: 150 });
  }
  useEffect(() => {
    const debouncer = showScrollDebouncer.current;
    return () => {
      // Cancel any pending timer so the `setShowScrollToBottom` callback cannot
      // fire after the component unmounts.
      debouncer?.cancel();
    };
  }, []);
  const onIsAtEndChange = useStableCallback((isAtEnd: boolean) => {
    if (isAtEndRef.current === isAtEnd && !isAtEnd) return;
    isAtEndRef.current = isAtEnd;
    if (isAtEnd) {
      showScrollDebouncer.current?.cancel();
      setShowScrollToBottom(false);
    } else {
      setLeftEndTail(latestTimelineTailRef.current);
      showScrollDebouncer.current?.maybeExecute();
    }
  });
  const timelineNavigation = useTimelineNavigation({
    threadId,
    listRef: legendListRef,
    entryRowIndexMapRef: timelineEntryRowIndexMapRef,
    loadAround: (entryId, anchorKind, signal) =>
      loadThreadHistoryAroundMessage(threadId, entryId as MessageId, anchorKind, signal),
    onLeaveEnd: () => {
      endScrollGenerationRef.current++;
      timelineLeaveEndRef.current?.();
      onIsAtEndChange(false);
    },
    followNextTailNonce,
  });
  const navigateTimeline = timelineNavigation.navigate;
  const cancelTimelineNavigation = timelineNavigation.cancel;
  const threadFind = useThreadFind({ threadId, navigation: timelineNavigation });
  const findMatch = threadFind.match;
  const clearFindMatch = threadFind.clearMatch;
  // Jumps that are not a find result take over from the active match; the
  // find query stays, so Previous/Next pick it back up.
  const navigateToTimelineEntry = useCallback(
    (entryId: string, position: number) => {
      clearFindMatch();
      navigateTimeline(entryId, { position });
    },
    [clearFindMatch, navigateTimeline],
  );
  const jumpToLatest = useCallback(() => {
    cancelTimelineNavigation();
    clearFindMatch();
    latestJumpControllerRef.current?.abort();
    const controller = new AbortController();
    latestJumpControllerRef.current = controller;
    const generation = ++endScrollGenerationRef.current;
    setIsJumpingToLatest(true);
    const node = legendListRef.current?.getScrollableNode?.();
    if (node instanceof HTMLElement) {
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
        node.addEventListener(type, cancelEndScroll, {
          passive: true,
          signal: controller.signal,
        });
      }
    }
    void (async () => {
      try {
        const history = ensureThreadHistoryState(
          useStore.getState().threads.find((thread) => thread.id === threadId)?.history,
        );
        if (history.hasNewerMessages || history.hasNewerActivities) {
          await fetchAndSyncThreadDetail(queryClient, threadId, {
            force: true,
            signal: controller.signal,
          });
          // Let the refreshed tail commit to the virtual list.
          await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        }
        if (
          controller.signal.aborted ||
          !isMountedRef.current ||
          generation !== endScrollGenerationRef.current
        )
          return;
        const list = legendListRef.current;
        if (smoothFollow && list) {
          // Land half a viewport short of a far end; the timeline's follow glide,
          // resumed by the nonce below, covers the rest (and a near end entirely).
          await jumpNearTimelineEnd(
            list,
            () =>
              controller.signal.aborted ||
              !isMountedRef.current ||
              generation !== endScrollGenerationRef.current,
          );
          if (
            controller.signal.aborted ||
            !isMountedRef.current ||
            generation !== endScrollGenerationRef.current
          )
            return;
        } else {
          await scrollToEnd(false);
        }
        // Resume following explicitly: a list already at the end emits no
        // scroll event that would resume it.
        if (!controller.signal.aborted && isMountedRef.current) {
          setFollowNextTailNonce(nextFollowTailRequest);
        }
      } catch (error) {
        if (!controller.signal.aborted && isMountedRef.current) {
          toastManager.add({
            type: "error",
            title: "Could not jump to latest",
            description: error instanceof Error ? error.message : "Please try again.",
          });
        }
      } finally {
        controller.abort();
        if (latestJumpControllerRef.current === controller) {
          latestJumpControllerRef.current = null;
          if (isMountedRef.current) setIsJumpingToLatest(false);
        }
      }
    })();
  }, [
    cancelEndScroll,
    cancelTimelineNavigation,
    clearFindMatch,
    queryClient,
    scrollToEnd,
    smoothFollow,
    threadId,
  ]);
  const [navigationHost, setNavigationHost] = useState<HTMLElement | null>(null);

  const terminalState = useTerminalStateStore((state) =>
    selectThreadTerminalState(state.terminalStateByThreadId, threadId),
  );
  const storeSetTerminalOpen = useTerminalStateStore((s) => s.setTerminalOpen);
  const storeSetTerminalHeight = useTerminalStateStore((s) => s.setTerminalHeight);
  const storeSplitTerminal = useTerminalStateStore((s) => s.splitTerminal);
  const storeNewTerminal = useTerminalStateStore((s) => s.newTerminal);
  const storeSetActiveTerminal = useTerminalStateStore((s) => s.setActiveTerminal);
  const storeCloseTerminal = useTerminalStateStore((s) => s.closeTerminal);

  const setPrompt = useCallback(
    (nextPrompt: string, mentions?: readonly ComposerMention[]) => {
      setComposerDraftPrompt(threadId, nextPrompt, mentions);
      composerMentionsRef.current =
        useComposerDraftStore.getState().draftsByThreadId[threadId]?.mentions ?? [];
    },
    [setComposerDraftPrompt, threadId],
  );
  const addComposerImagesToDraft = useCallback(
    (images: ComposerImageAttachment[]) => {
      addComposerDraftImages(threadId, images);
    },
    [addComposerDraftImages, threadId],
  );
  const addComposerFilePathsToDraft = useCallback(
    (filePaths: string[]) => {
      addComposerDraftFilePaths(threadId, filePaths);
    },
    [addComposerDraftFilePaths, threadId],
  );
  const removeComposerImageFromDraft = useCallback(
    (imageId: string) => {
      removeComposerDraftImage(threadId, imageId);
    },
    [removeComposerDraftImage, threadId],
  );
  const removeComposerFilePathFromDraft = useCallback(
    (filePath: string) => {
      removeComposerDraftFilePath(threadId, filePath);
    },
    [removeComposerDraftFilePath, threadId],
  );
  const removeComposerTerminalContextFromDraft = useStableCallback((contextId: string) => {
    if (pendingTurnDispatchRef.current) {
      return;
    }
    const contextIndex = composerTerminalContexts.findIndex((context) => context.id === contextId);
    if (contextIndex < 0) {
      return;
    }
    const nextPrompt = removeInlineTerminalContextPlaceholder(promptRef.current, contextIndex);
    promptRef.current = nextPrompt.prompt;
    setPrompt(nextPrompt.prompt);
    removeComposerDraftTerminalContext(threadId, contextId);
    setComposerCursor(
      collapseExpandedComposerCursor(
        nextPrompt.prompt,
        nextPrompt.cursor,
        composerMentionsRef.current,
      ),
    );
    setComposerTrigger(detectComposerTrigger(nextPrompt.prompt, nextPrompt.cursor));
  });

  const serverThread = useThread(threadId);
  const threadDetailLoading = serverThread !== undefined && !serverThread.detailsLoaded;
  const fallbackDraftProject = projects.find((project) => project.id === draftThread?.projectId);
  const localDraftError = serverThread ? null : (localDraftErrorsByThreadId[threadId] ?? null);
  const localDraftThread = useMemo(
    () =>
      draftThread
        ? buildLocalDraftThread({
            threadId,
            draftThread,
            projectModel: fallbackDraftProject?.model ?? DEFAULT_MODEL_BY_PROVIDER.codex,
            error: localDraftError,
          })
        : undefined,
    [draftThread, fallbackDraftProject?.model, localDraftError, threadId],
  );
  const activeThread = serverThread ?? localDraftThread;
  const activeThreadIdForRewind = activeThread?.id ?? null;
  const pendingRewind = useRewindUiStore((state) =>
    activeThreadIdForRewind ? state.pendingByThreadId[activeThreadIdForRewind] : undefined,
  );
  const landedRewind = useRewindUiStore((state) =>
    activeThreadIdForRewind ? state.landedByThreadId[activeThreadIdForRewind] : undefined,
  );
  const hiddenRewindDraftIds = useRewindUiStore((state) => state.hiddenDraftOperationIds);
  const revertReopenRequest = useRewindUiStore((state) =>
    activeThreadIdForRewind ? state.reopenByThreadId[activeThreadIdForRewind] : undefined,
  );
  // A rewind the server is still working on, known from the snapshot (e.g. after a reload).
  const inFlightRewindDraft = activeThread?.rewindDrafts?.find((draft) => isRewindInFlight(draft));
  const isRevertingCheckpoint =
    isDispatchingRevert || pendingRewind !== undefined || inFlightRewindDraft !== undefined;
  const activeWorkflow = useMemo(() => {
    if (activeThread == null) {
      return null;
    }
    const planningWorkflow = planningWorkflows.find((workflow) =>
      workflowContainsThread(workflow, activeThread.id),
    );
    if (planningWorkflow) {
      return {
        workflow: planningWorkflow,
        type: "planning" as const,
      };
    }
    const codeReviewWorkflow = codeReviewWorkflows.find((workflow) =>
      codeReviewWorkflowContainsThread(workflow, activeThread.id),
    );
    if (codeReviewWorkflow) {
      return {
        workflow: codeReviewWorkflow,
        type: "codeReview" as const,
      };
    }
    const investigationWorkflow = investigationWorkflows.find((workflow) =>
      investigationWorkflowContainsThread(workflow, activeThread.id),
    );
    if (investigationWorkflow) {
      return {
        workflow: investigationWorkflow,
        type: "investigation" as const,
      };
    }
    return null;
  }, [activeThread, codeReviewWorkflows, investigationWorkflows, planningWorkflows]);
  const projectSettings = useSettings(selectServerSettings, activeThread?.projectId);
  const runtimeMode =
    composerDraft.runtimeMode ?? activeThread?.runtimeMode ?? projectSettings.defaultRuntimeMode;
  const interactionMode =
    composerDraft.interactionMode ?? activeThread?.interactionMode ?? DEFAULT_INTERACTION_MODE;
  const isServerThread = serverThread !== undefined;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const canCheckoutPullRequestIntoThread = isLocalDraftThread;
  // Read at call time rather than subscribed: the header subscribes to these itself, so opening
  // or closing a panel re-renders the header instead of the whole conversation.
  const readSurfaceHeaderState = useCallback(
    (surfaceId: string) =>
      selectSurfaceHeaderState(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, threadId),
        surfaceId,
      ),
    [threadId],
  );
  const activeThreadId = activeThread?.id ?? null;
  const activeLatestTurn = activeThread?.latestTurn ?? null;
  const latestTurnSettled = isLatestTurnSettled(activeLatestTurn, activeThread?.session ?? null);
  const activeTurnPromptStartedAt = activeLatestTurn?.requestedAt ?? activeLatestTurn?.startedAt;
  const activeProject = projects.find((p) => p.id === activeThread?.projectId);
  const synthesis =
    activeWorkflow?.type === "investigation" &&
    activeWorkflow.workflow.synthesis.threadId === threadId
      ? activeWorkflow.workflow
      : null;
  const eligibleForContinuation =
    !embedded &&
    serverThread?.detailsLoaded &&
    !serverThread.sideChatOf &&
    !serverThread.scheduledOrigin &&
    canContinue(serverThread, activeProject) &&
    !activeWorkflow?.workflow.archivedAt &&
    !activeWorkflow?.workflow.deletedAt;
  // A retry replaces the synthesis pin, but earlier completed replies remain selectable.
  const canContinueFromHeader =
    eligibleForContinuation &&
    (synthesis
      ? completedInvestigation(synthesis)
      : !activeWorkflow || hasWorkflowReply(serverThread));
  const continueWith = useContinueWithWorkflow(eligibleForContinuation ? threadId : null);
  const handleContinue = useStableCallback(
    (destination: ContinuationDestination, selected?: SelectedResponse) => {
      void continueWith(destination, async (source) => {
        if (!synthesis || selected) return captureConversation(source, selected, activeWorkflow);
        const workflow = await readWorkflowDetails("investigation", synthesis.id);
        return captureInvestigation(source, workflow);
      });
    },
  );
  const projectBreadcrumbActions = useProjectBreadcrumbActions({
    project: activeProject,
    thread: activeThread,
  });
  const { switchProject: switchDraftProject, pending: draftProjectSwitchPending } =
    useSwitchDraftProject();
  const pickerProjects = useMemo(
    () => projects.filter((project) => !isScratchProject(project)),
    [projects],
  );
  const workspaceRoot = threadWorkspaceCwd(activeThread, activeProject);
  const workflowThreadSlot = useMemo(() => {
    if (!activeThread || !activeWorkflow) {
      return null;
    }
    switch (activeWorkflow.type) {
      case "planning":
        return resolvePlanningWorkflowThreadSlot(activeWorkflow.workflow, activeThread.id);
      case "codeReview":
        return resolveCodeReviewWorkflowThreadSlot(activeWorkflow.workflow, activeThread.id);
      case "investigation":
        return resolveInvestigationWorkflowThreadSlot(activeWorkflow.workflow, activeThread.id);
    }
  }, [activeThread, activeWorkflow]);
  const documentWorkflow =
    activeWorkflow?.type === "planning" && isDocumentWorkflow(activeWorkflow.workflow)
      ? activeWorkflow.workflow
      : null;
  const planningMergeWorkflow =
    activeWorkflow?.type === "planning" &&
    activeThread != null &&
    activeWorkflow.workflow.merge.threadId === activeThread.id
      ? activeWorkflow.workflow
      : null;
  const planImplementationManagedByWorkflow =
    planningMergeWorkflow != null || documentWorkflow != null;

  useEffect(() => {
    if (!workflowThreadSlot) {
      return;
    }
    if (composerDraft.provider === null) {
      setComposerDraftProvider(threadId, workflowThreadSlot.provider);
    }
    if (composerDraft.model === null) {
      setComposerDraftModel(threadId, workflowThreadSlot.model);
    }
    const nextModelOptions: ProviderModelOptions | null = workflowThreadSlot.modelOptions ?? null;
    if (
      composerDraft.modelOptions === null &&
      nextModelOptions !== null &&
      !areProviderModelOptionsEqual(composerDraft.modelOptions, nextModelOptions)
    ) {
      setComposerDraftModelOptions(threadId, nextModelOptions);
    }
  }, [
    composerDraft.model,
    composerDraft.modelOptions,
    composerDraft.provider,
    setComposerDraftModel,
    setComposerDraftModelOptions,
    setComposerDraftProvider,
    threadId,
    workflowThreadSlot,
  ]);

  const openPullRequestDialog = useCallback(
    (reference?: string) => {
      if (!canCheckoutPullRequestIntoThread) {
        return;
      }
      setPullRequestDialogState({
        initialReference: reference ?? null,
        key: Date.now(),
      });
      setComposerHighlightedItemId(null);
    },
    [canCheckoutPullRequestIntoThread],
  );

  const closePullRequestDialog = useCallback(() => {
    setPullRequestDialogState(null);
  }, []);

  const openOrReuseProjectDraftThread = useCallback(
    async (input: { branch: string; worktreePath: string | null; envMode: DraftThreadEnvMode }) => {
      if (!activeProject) {
        throw new Error("No active project is available for this pull request.");
      }
      const runtimeMode = await ensureNativeApi()
        .server.getProjectSettings({ projectId: activeProject.id })
        .then((result) => result.settings.defaultRuntimeMode)
        .catch(() => defaultDraftRuntimeMode(activeProject.id));
      const storedDraftThread = getDraftThreadByProjectId(activeProject.id, input);
      if (storedDraftThread) {
        keepDraftWorkspaceChoice(storedDraftThread.threadId);
        setDraftThreadContext(storedDraftThread.threadId, input);
        setProjectDraftThreadId(activeProject.id, storedDraftThread.threadId, input);
        if (storedDraftThread.threadId !== threadId) {
          await navigate({
            to: "/$threadId",
            params: { threadId: storedDraftThread.threadId },
          });
        }
        return;
      }

      const activeDraftThread = getDraftThread(threadId);
      if (
        !isServerThread &&
        activeDraftThread?.projectId === activeProject.id &&
        activeDraftThread.envMode === input.envMode &&
        activeDraftThread.worktreePath === input.worktreePath
      ) {
        keepDraftWorkspaceChoice(threadId);
        setDraftThreadContext(threadId, input);
        setProjectDraftThreadId(activeProject.id, threadId, input);
        return;
      }

      const nextThreadId = newThreadId();
      setProjectDraftThreadId(activeProject.id, nextThreadId, {
        createdAt: new Date().toISOString(),
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        ...input,
      });
      await navigate({
        to: "/$threadId",
        params: { threadId: nextThreadId },
      });
    },
    [
      activeProject,
      getDraftThread,
      getDraftThreadByProjectId,
      isServerThread,
      navigate,
      setDraftThreadContext,
      setProjectDraftThreadId,
      threadId,
    ],
  );

  const handlePreparedPullRequestThread = useCallback(
    async (input: { branch: string; worktreePath: string | null }) => {
      await openOrReuseProjectDraftThread({
        branch: input.branch,
        worktreePath: input.worktreePath,
        envMode: input.worktreePath ? "worktree" : "local",
      });
    },
    [openOrReuseProjectDraftThread],
  );

  useEffect(() => {
    if (!activeThread?.id) return;
    if (!latestTurnSettled) return;
    if (!activeLatestTurn?.completedAt) return;
    const turnCompletedAt = Date.parse(activeLatestTurn.completedAt);
    if (Number.isNaN(turnCompletedAt)) return;
    const lastVisitedAt = activeThread.lastVisitedAt ? Date.parse(activeThread.lastVisitedAt) : NaN;
    if (!Number.isNaN(lastVisitedAt) && lastVisitedAt >= turnCompletedAt) return;

    markThreadVisited(activeThread.id);
  }, [
    activeThread?.id,
    activeThread?.lastVisitedAt,
    activeLatestTurn?.completedAt,
    latestTurnSettled,
    markThreadVisited,
  ]);

  const sessionProvider = activeThread?.session?.provider ?? null;
  useEffect(() => {
    if (!activeThread || sessionProvider !== "codex") return;
    const threadId = activeThread.id;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      timer = setTimeout(() => {
        if (document.visibilityState === "visible" && document.hasFocus())
          void readNativeApi()
            ?.nativeOperations?.markRead?.({ threadId })
            .catch(() => undefined);
      }, 1000);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("focus", schedule);
    window.addEventListener("blur", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("focus", schedule);
      window.removeEventListener("blur", schedule);
    };
  }, [
    activeThread?.id,
    activeThread?.lastVisitedAt,
    activeLatestTurn?.completedAt,
    sessionProvider,
  ]);
  const providerStatuses = useMemo(
    () =>
      projectProviderSnapshots(
        serverConfigQuery.data?.providers ?? EMPTY_PROVIDER_STATUSES,
        projectSettings,
        activeThread?.projectId,
      ),
    [serverConfigQuery.data?.providers, projectSettings, activeThread?.projectId],
  );
  const selectedProviderByThreadId = composerDraft.provider;
  const {
    hasThreadStarted,
    providerContextHandoff,
    providerLocked,
    lockedProvider,
    sessionInstanceId,
    requestedInstanceId,
    noProviderAvailable,
    selectedProvider,
    selectedProviderDriver,
    selectedProviderInstanceId,
    selectedProviderSnapshot,
    selectedProviderModels,
    showInteractionModeToggle,
    modelOptionsByInstance,
    selectedModel,
    selectedModelForPickerWithCustomFallback,
    selectedProviderModelOptions,
    selectedProviderModelOptionsForDispatch,
    selectedComposerEffort,
    genericProviderTraitsMenuContent,
    genericProviderTraitsPicker,
    isClaudeUltrathink,
    showClaudeTraitsControls,
    selectedModelOptionsForDispatch,
    selectedModelSelectionForDispatch,
    providerOptionsForDispatch,
    selectedThreadTitleModel,
    selectedThreadTitleModelSelection,
  } = useComposerDispatchSettings({
    threadId,
    composerDraft,
    serverThread,
    localDraftThread,
    project: activeProject,
    providerStatuses,
    serverConfig: serverConfigQuery.data,
    settings,
    modelCatalogSettings: unifiedSettings,
    seedsModelOptions: !workflowThreadSlot,
  });
  usePublishComposerSelection(
    threadId,
    noProviderAvailable ? null : selectedProviderInstanceId,
    selectedProvider,
    selectedModel,
  );
  const phase = derivePhase(activeThread?.session ?? null);
  const showAgentCommandTranscripts = settings.showAgentCommandTranscripts;
  const alwaysExpandAgentCommandTranscripts = settings.alwaysExpandAgentCommandTranscripts;
  const showFileChangeDiffsInline = settings.showFileChangeDiffsInline;
  const workLogMode = settings.workLogMode;
  const threadFileChangesQueryKey = useMemo(
    () => orchestrationQueryKeys.threadFileChanges(threadId),
    [threadId],
  );
  const threadFileChangesQuery = useQuery(
    fullThreadFileChangesQueryOptions({
      threadId,
      enabled: showFileChangeDiffsInline,
    }),
  );
  const commandExecutions = showAgentCommandTranscripts
    ? (activeThread?.commandExecutions ?? EMPTY_COMMAND_EXECUTIONS)
    : EMPTY_COMMAND_EXECUTIONS;
  const fileChangeSummariesById = useMemo<Record<string, OrchestrationFileChangeSummary>>(() => {
    if (!showFileChangeDiffsInline) {
      return {};
    }
    return Object.fromEntries(
      (threadFileChangesQuery.data?.fileChanges ?? []).map((fileChange) => [
        fileChange.id,
        fileChange,
      ]),
    );
  }, [showFileChangeDiffsInline, threadFileChangesQuery.data?.fileChanges]);
  const refreshThreadFileChanges = useCallback(async () => {
    const current =
      queryClient.getQueryData<OrchestrationGetThreadFileChangesResult>(threadFileChangesQueryKey);
    if (!current) {
      await queryClient.fetchQuery(
        fullThreadFileChangesQueryOptions({
          threadId,
          enabled: true,
        }),
      );
      return;
    }

    const result = await fetchThreadFileChangesDelta({
      threadId,
      afterSequenceExclusive: current.latestSequence,
    });
    queryClient.setQueryData<OrchestrationGetThreadFileChangesResult>(
      threadFileChangesQueryKey,
      (existing) => mergeThreadFileChangesResult(existing, result),
    );
  }, [queryClient, threadFileChangesQueryKey, threadId]);
  const onToggleCommandExecution = useStableCallback((commandExecutionId: string) => {
    setExpandedCommandExecutions((current) => ({
      ...current,
      [commandExecutionId]: !(current[commandExecutionId] ?? false),
    }));
  });
  const onToggleFileChangeDiff = useCallback((workEntryId: string) => {
    setExpandedFileChangeDiffs((current) => ({
      ...current,
      [workEntryId]: !(current[workEntryId] ?? true),
    }));
  }, []);

  const allDirectoriesExpanded = activeThreadId
    ? (changedFilesExpandedByThreadId[activeThreadId] ?? true)
    : true;
  const onToggleAllDirectories = useStableCallback(() => {
    if (!activeThreadId) return;
    setChangedFilesExpandedForThread(activeThreadId, !allDirectoriesExpanded);
  });

  useEffect(() => {
    setExpandedCommandExecutions({});
  }, [alwaysExpandAgentCommandTranscripts, threadId]);

  // Rewind drafts live outside the event-sourced read model, so `getSnapshot`
  // never carries them. Read them from their own endpoint after every rewind
  // event, and when the thread opens in case a revert finished while another
  // thread was open. The store's read tickets drop responses that land after
  // a newer read (including a startup snapshot).
  useEffect(() => {
    const api = readNativeApi();
    if (!api) return;
    let latestTicket = 0;
    let disposed = false;
    const refreshRewindDrafts = (reportFailure: boolean) => {
      const ticket = nextRewindDraftReadTicket();
      latestTicket = ticket;
      void api.orchestration
        .getRewindDrafts({ threadId })
        .then((result) => {
          useStore.getState().setThreadRewindDrafts(threadId, result.drafts ?? [], ticket);
        })
        .catch((error: unknown) => {
          if (disposed || ticket !== latestTicket) return;
          // The read on open is a background top-up of what the startup
          // snapshot already delivered, so it fails quietly.
          if (!reportFailure) {
            console.warn("Could not refresh rewind drafts.", { threadId, error });
            return;
          }
          toastManager.add({
            type: "error",
            title: "Could not refresh the reverted prompt",
            ...(error instanceof Error ? { description: error.message } : {}),
            data: { threadId },
          });
        });
    };
    refreshRewindDrafts(false);
    const unsubscribe = api.orchestration.onDomainEvent((event) => {
      const affectsDraft =
        (event.type === "thread.reverted" && event.payload.operationId) ||
        event.type === "thread.rewind-draft-resolved" ||
        (event.type === "thread.activity-appended" &&
          event.payload.activity.kind === "conversation.rewind.failed");
      if (affectsDraft && "threadId" in event.payload && event.payload.threadId === threadId)
        refreshRewindDrafts(true);
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [threadId]);
  useEffect(() => {
    if (!showFileChangeDiffsInline) {
      return;
    }
    // This background read can be cancelled when recovery unmounts the thread.
    // Prefetch keeps failures in query state without an unhandled promise.
    void queryClient.prefetchQuery(
      fullThreadFileChangesQueryOptions({
        threadId,
        enabled: true,
      }),
    );
  }, [queryClient, showFileChangeDiffsInline, threadId]);

  useEffect(() => {
    if (!showAgentCommandTranscripts) {
      return;
    }
    setExpandedCommandExecutions((current) => {
      let changed = false;
      const next = { ...current };
      for (const commandExecution of commandExecutions) {
        const shouldExpandByDefault =
          alwaysExpandAgentCommandTranscripts || commandExecution.status === "running";
        if (!shouldExpandByDefault || commandExecution.id in next) {
          continue;
        }
        next[commandExecution.id] = true;
        changed = true;
      }
      return changed ? next : current;
    });
  }, [alwaysExpandAgentCommandTranscripts, commandExecutions, showAgentCommandTranscripts]);
  useEffect(() => {
    if (!showFileChangeDiffsInline) {
      return;
    }
    const api = readNativeApi();
    if (!api) {
      return;
    }
    return api.orchestration.onDomainEvent((event) => {
      if (event.type === "thread.deleted" && event.payload.threadId === threadId) {
        queryClient.removeQueries({
          queryKey: threadFileChangesQueryKey,
          exact: true,
        });
        queryClient.removeQueries({
          queryKey: orchestrationQueryKeys.threadFileChangePrefix(threadId),
        });
        queryClient.removeQueries({
          queryKey: providerQueryKeys.checkpointDiffPrefix(threadId),
        });
        return;
      }
      if (event.type === "thread.reverted" && event.payload.threadId === threadId) {
        queryClient.removeQueries({
          queryKey: threadFileChangesQueryKey,
          exact: true,
        });
        queryClient.removeQueries({
          queryKey: orchestrationQueryKeys.threadFileChangePrefix(threadId),
        });
        queryClient.removeQueries({
          queryKey: providerQueryKeys.checkpointDiffPrefix(threadId),
        });
        void queryClient.prefetchQuery(
          fullThreadFileChangesQueryOptions({
            threadId,
            enabled: true,
          }),
        );
        return;
      }
      if (event.type === "thread.turn-diff-completed" && event.payload.threadId === threadId) {
        void queryClient.invalidateQueries({
          queryKey: providerQueryKeys.checkpointDiffPrefix(threadId),
        });
        return;
      }
      if (event.type === "thread.file-change-recorded" && event.payload.threadId === threadId) {
        void refreshThreadFileChanges().catch((error) => {
          console.warn("Failed to refresh thread file-change transcripts from domain event", {
            threadId,
            error,
          });
        });
        void queryClient.invalidateQueries({
          queryKey: orchestrationQueryKeys.threadFileChange(threadId, event.payload.fileChange.id),
          exact: true,
        });
      }
    });
  }, [
    queryClient,
    refreshThreadFileChanges,
    showFileChangeDiffsInline,
    threadFileChangesQueryKey,
    threadId,
  ]);
  const canCompactConversation =
    activeThread !== undefined &&
    (activeThread.messages.length > 1 || activeThread.activities.length > 0);
  const threadActivities = activeThread?.activities ?? EMPTY_ACTIVITIES;
  const threadTasks = activeThread?.tasks ?? EMPTY_TASKS;
  const nativeGoal = useMemo(() => latestNativeGoal(threadActivities), [threadActivities]);
  const latestConfiguredRuntimeActivity = useMemo(() => {
    for (let index = threadActivities.length - 1; index >= 0; index -= 1) {
      const activity = threadActivities[index];
      if (!activity || activity.kind !== "runtime.configured") {
        continue;
      }
      const payload = readRuntimeConfiguredPayload(activity.payload);
      if (payload) {
        return payload;
      }
    }
    return null;
  }, [threadActivities]);
  const composerNativeSlashCommands = useMemo(() => {
    const resolved = resolveComposerNativeSlashCommands({
      runtimeSlashCommands: latestConfiguredRuntimeActivity?.slashCommands,
      sessionInstanceId: activeThread?.session?.providerInstanceId,
      selectedInstanceId: selectedProviderInstanceId,
      instanceSlashCommands: selectedProviderSnapshot?.slashCommands,
    });
    return {
      ...resolved,
      commands: resolved.commands.filter(
        (command) =>
          command.name !== "aside" ||
          command.description !== CODEX_NATIVE_ASIDE_COMMAND.description ||
          latestTurnSettled,
      ),
    };
  }, [
    activeThread?.session?.providerInstanceId,
    latestConfiguredRuntimeActivity?.slashCommands,
    selectedProviderInstanceId,
    selectedProviderSnapshot?.slashCommands,
    latestTurnSettled,
  ]);
  const latestModelRerouteActivity = useMemo(() => {
    for (let index = threadActivities.length - 1; index >= 0; index -= 1) {
      const activity = threadActivities[index];
      if (!activity || activity.kind !== "runtime.model-rerouted") {
        continue;
      }
      return activity.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : null;
    }

    return null;
  }, [threadActivities]);
  // Servers F5's hub serves report their status from the hub; Codex and Claude report
  // the servers they configure themselves as thread activities.
  const hubMcpServers = useMcpHubChatServers(sessionProvider, activeThread?.projectId ?? null);
  const mcpRuntimeSummary = useMemo(() => {
    const { servers, hubNames } = mergeChatMcpServers(hubMcpServers, [
      ...latestMcpStatusActivities(threadActivities).values(),
    ]);

    if (servers.length === 0) {
      return null;
    }

    const connectedCount = servers.filter((status) => status?.status === "ready").length;
    return {
      summary: `${connectedCount}/${servers.length} connected`,
      servers,
      hubNames,
    };
  }, [hubMcpServers, threadActivities]);
  const openRewindOperationIds = useMemo(
    () => new Set((activeThread?.rewindDrafts ?? []).map((draft) => draft.operationId as string)),
    [activeThread?.rewindDrafts],
  );
  // The rewind panel and toasts explain failures; the timeline only keeps those
  // whose rewind is still open, instead of every attempt forever.
  const workLogActivities = useMemo(
    () => withoutSettledRewindFailures(threadActivities, openRewindOperationIds),
    [openRewindOperationIds, threadActivities],
  );
  const pendingUserInputs = useMemo(
    () =>
      activeThread?.pendingUserInputs
        ? activeThread.pendingUserInputs.map((input) => ({ ...input }))
        : derivePendingUserInputs(threadActivities),
    [threadActivities, activeThread?.pendingUserInputs],
  );
  // Q&A cards say "waiting" exactly while the composer still asks.
  const pendingUserInputRequestIds = useMemo(
    () => new Set<string>(pendingUserInputs.map((input) => input.requestId)),
    [pendingUserInputs],
  );
  const workLogEntries = useMemo(
    () =>
      deriveWorkLogEntries(workLogActivities, activeLatestTurn?.turnId ?? undefined, {
        runtimeWarningVisibility: settings.runtimeWarningVisibility,
        suppressCommandToolLifecycle: showAgentCommandTranscripts && commandExecutions.length > 0,
        mode: workLogMode,
        pendingUserInputRequestIds,
        keepEarlierTurnWork: settings.keepEarlierTurnWork,
      }),
    [
      activeLatestTurn?.turnId,
      commandExecutions.length,
      pendingUserInputRequestIds,
      settings.keepEarlierTurnWork,
      settings.runtimeWarningVisibility,
      showAgentCommandTranscripts,
      workLogActivities,
      workLogMode,
    ],
  );
  const announcementWorkLogEntries = useMemo(
    () =>
      settings.screenReaderAnnouncements === "status"
        ? []
        : deriveWorkLogEntries(workLogActivities, activeLatestTurn?.turnId ?? undefined, {
            mode: "diagnostics",
            pendingUserInputRequestIds,
          }),
    [
      settings.screenReaderAnnouncements,
      workLogActivities,
      activeLatestTurn?.turnId,
      pendingUserInputRequestIds,
    ],
  );
  const pendingApprovals = useMemo(
    () => derivePendingApprovals(threadActivities),
    [threadActivities],
  );
  const typingGuard = useComposerTypingGuard(threadId, [
    ...pendingApprovals.map((request) => request.requestId),
    ...pendingUserInputs.map((request) => request.requestId),
  ]);
  // The projected list is complete only once the server thread's details loaded.
  const pendingUserInputsLoaded =
    serverThread?.detailsLoaded === true && serverThread.pendingUserInputs !== undefined;
  // Provider forms render in their own panel and never feed the question drafts.
  const blockingUserInputs = pendingUserInputs.filter(
    (input) =>
      !typingGuard.heldRequestIds.has(input.requestId) &&
      !input.elicitation &&
      isBlockingUserInput(input),
  );
  const elicitationInputs = pendingUserInputs.filter((input) => input.elicitation);
  const activePendingUserInput = blockingUserInputs[0] ?? null;
  const readActivePendingQuestion = useMemo(
    () => makePendingQuestionReader(threadId, activePendingUserInput),
    [threadId, activePendingUserInput],
  );
  const preservedDismissedAnswers = useRef(new Set<string>());
  useEffect(() => {
    const resolvedRequestIds: string[] = [];
    for (const activity of threadActivities) {
      if (activity.kind !== "user-input.resolved") continue;
      const payload = activity.payload as { requestId?: string; resolution?: string } | null;
      if (!payload?.requestId) continue;
      resolvedRequestIds.push(payload.requestId);
      if (payload.resolution !== "dismissed") continue;
      const key = `${threadId}:${payload.requestId}`;
      if (preservedDismissedAnswers.current.has(key)) continue;
      const answers =
        usePendingUserInputDraftStore.getState().answersByThreadId[threadId]?.[payload.requestId];
      if (!answers) continue;
      preservedDismissedAnswers.current.add(key);
      const original = useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt ?? "";
      const restored = Object.values(answers).reduce(
        (text, answer) => carryDisplacedCustomAnswerIntoPrompt(text, answer.customAnswer),
        original,
      );
      if (restored !== original) setComposerDraftPrompt(threadId, restored);
    }
    // Prune after a dismissed answer was carried into the draft. A request
    // missing from a partly loaded thread is not resolved.
    const drafts = usePendingUserInputDraftStore.getState();
    drafts.pruneRequests(
      threadId,
      prunableUserInputRequestIds(drafts, threadId, {
        pendingRequestIds: pendingUserInputs.map((input) => input.requestId),
        resolvedRequestIds,
        threadLoaded: pendingUserInputsLoaded,
      }),
    );
  }, [
    threadActivities,
    threadId,
    pendingUserInputs,
    pendingUserInputsLoaded,
    setComposerDraftPrompt,
  ]);

  useEffect(() => {
    if (!activePendingUserInput) return;
    setPendingUserInputAnswersByRequestId((existing) => {
      const drafts = existing[activePendingUserInput.requestId] ?? EMPTY_PENDING_ANSWERS;
      const seeded = seedPendingUserInputAnswers(activePendingUserInput.questions, drafts);
      return seeded === drafts
        ? existing
        : { ...existing, [activePendingUserInput.requestId]: seeded };
    });
  }, [activePendingUserInput, setPendingUserInputAnswersByRequestId]);

  const activePendingIsResponding = activePendingUserInput
    ? respondingUserInputRequestIds.includes(activePendingUserInput.requestId)
    : false;
  const activeProposedPlan = useMemo(() => {
    if (!latestTurnSettled) {
      return null;
    }
    return findLatestProposedPlan(
      activeThread?.proposedPlans ?? [],
      activeLatestTurn?.turnId ?? null,
    );
  }, [activeLatestTurn?.turnId, activeThread?.proposedPlans, latestTurnSettled]);
  // The server re-validates the latest merge-thread plan in startImplementation,
  // so keep the affordance visible while the approvedPlanId upsert catches up.
  const canImplementMergeFromChat =
    planningMergeWorkflow != null &&
    canStartImplementation(planningMergeWorkflow) &&
    activeProposedPlan != null;
  const activePlan = useMemo(
    () =>
      deriveActivePlanState(threadActivities, activeLatestTurn?.turnId ?? undefined, {
        tasks: threadTasks,
        turnId: activeThread?.tasksTurnId ?? null,
        updatedAt: activeThread?.tasksUpdatedAt ?? null,
      }),
    [
      activeLatestTurn?.turnId,
      activeThread?.tasksTurnId,
      activeThread?.tasksUpdatedAt,
      threadActivities,
      threadTasks,
    ],
  );
  const effectiveThreadTasks = useMemo(
    () => (threadTasks.length > 0 ? threadTasks : deriveFallbackTasksFromPlan(activePlan)),
    [activePlan, threadTasks],
  );
  const hasIncompleteThreadTasks = useMemo(
    () => effectiveThreadTasks.some((task) => task.status !== "completed"),
    [effectiveThreadTasks],
  );
  const taskPanelSummary = useMemo(
    () => summarizeTaskCounts(effectiveThreadTasks),
    [effectiveThreadTasks],
  );
  // A sync notice can apply before the first task lands in the snapshot.
  const showThreadTasksPanel =
    effectiveThreadTasks.length > 0 || describeTaskSync(activeThread?.tasksTracking) !== null;
  useEffect(() => {
    const activeThreadId = activeThread?.id ?? null;
    const threadChanged = previousTaskPanelThreadIdRef.current !== activeThreadId;
    const trackedTaskCount = effectiveThreadTasks.length;
    const trackedTasksAppeared = previousThreadTaskCountRef.current === 0 && trackedTaskCount > 0;

    if (threadChanged) {
      tasksPanelManuallyCollapsedRef.current = false;
      setTasksPanelOpen(
        tasksPanelAutoOpenRef.current && trackedTaskCount > 0 && hasIncompleteThreadTasks,
      );
    } else if (trackedTaskCount === 0) {
      tasksPanelManuallyCollapsedRef.current = false;
      setTasksPanelOpen(false);
    } else if (
      tasksPanelAutoOpenRef.current &&
      trackedTasksAppeared &&
      hasIncompleteThreadTasks &&
      !tasksPanelManuallyCollapsedRef.current
    ) {
      setTasksPanelOpen(true);
    }

    previousTaskPanelThreadIdRef.current = activeThreadId;
    previousThreadTaskCountRef.current = trackedTaskCount;
  }, [activeThread?.id, effectiveThreadTasks.length, hasIncompleteThreadTasks]);
  const showPlanFollowUpPrompt =
    blockingUserInputs.length === 0 &&
    interactionMode === "plan" &&
    latestTurnSettled &&
    hasActionableProposedPlan(activeProposedPlan);
  const activePendingApproval =
    pendingApprovals.find((request) => !typingGuard.heldRequestIds.has(request.requestId)) ?? null;
  const localRecoveryEpoch = useRecoveryStateStore((store) => store.recoveryEpoch);
  const remoteRecoveryEpoch = useStore((state) => state.environmentSnapshots?.[environmentId] ?? 0);
  const recoveryEpoch = environmentId === "local" ? localRecoveryEpoch : remoteRecoveryEpoch;
  const serverAcknowledgedPendingTurnDispatch = useMemo(
    () =>
      hasServerAcknowledgedLocalDispatch({
        localDispatch: pendingTurnDispatch?.localDispatch ?? null,
        phase,
        latestTurn: activeLatestTurn,
        session: activeThread?.session ?? null,
        hasPendingApproval: activePendingApproval !== null,
        hasPendingUserInput: activePendingUserInput !== null,
        threadError: activeThread?.error,
      }),
    [
      activeLatestTurn,
      activePendingApproval,
      activePendingUserInput,
      activeThread?.error,
      activeThread?.session,
      pendingTurnDispatch?.localDispatch,
      phase,
    ],
  );
  const hasPendingTurnDispatch = pendingTurnDispatch !== null;
  const isPendingTurnDispatchBlocked = hasPendingTurnDispatch;
  const pendingTurnDispatchAwaitingUserAction =
    pendingTurnDispatch?.status === "awaiting-user-action";
  const isPreparingWorktree = pendingTurnDispatch?.preparingWorktree ?? false;
  const localDispatchStartedAt = pendingTurnDispatch?.localDispatch.startedAt ?? null;
  const isSendBusy =
    pendingTurnDispatch !== null && pendingTurnDispatch.status !== "awaiting-user-action";
  const isComposerImageImportPending = pendingComposerImageImportCount > 0;
  const isComposerSendBusy = isSendBusy || isComposerImageImportPending;
  const composerSendBusyLabel =
    isComposerImageImportPending && !isSendBusy ? "Preparing image" : "Sending";
  // A running revert is not "working": the timeline marks it with its own status
  // pill and the composer reports it, instead of the agent working indicator.
  const isWorking = phase === "running" || isSendBusy || isConnecting;
  useEffect(() => {
    if (isPendingTurnDispatchBlocked) {
      setIsModelPickerOpen(false);
    }
  }, [isPendingTurnDispatchBlocked]);
  const liveTurnId = deriveLiveWorkTurnId(activeThread?.session, activeLatestTurn?.turnId);
  // Includes blocking provider forms, which `blockingUserInputs` leaves out.
  const isAwaitingUser =
    activePendingApproval !== null || pendingUserInputs.some(isBlockingUserInput);
  // Reconnecting is not agent work; counting it would re-announce outcomes.
  const chatStatusOutcome = deriveChatStatusOutcome({
    isWorking: phase === "running" || isSendBusy,
    hasPendingApproval: activePendingApproval !== null,
    hasBlockingUserInput: pendingUserInputs.some(isBlockingUserInput),
    latestTurnState: activeLatestTurn?.state ?? null,
  });
  const latestAssistantOutputAt = useMemo(
    () => deriveLatestAssistantOutputAt(activeThread?.messages ?? [], liveTurnId),
    [activeThread?.messages, liveTurnId],
  );
  // Unfiltered activities, so transcript and work-log filters cannot hide it.
  const derivedLiveActivity = useMemo(
    () =>
      deriveLiveWorkActivity(threadActivities, liveTurnId, {
        awaitingUser: isAwaitingUser,
        latestAssistantOutputAt,
      }),
    [threadActivities, liveTurnId, isAwaitingUser, latestAssistantOutputAt],
  );
  const liveActivityKind = derivedLiveActivity?.kind ?? null;
  const liveActivityText =
    derivedLiveActivity?.kind === "thinking"
      ? derivedLiveActivity.detail
      : derivedLiveActivity?.kind === "tool"
        ? derivedLiveActivity.title
        : derivedLiveActivity?.kind === "reconnecting"
          ? derivedLiveActivity.attempt
          : null;
  const liveActivityProviderItemId =
    derivedLiveActivity?.kind === "tool" ? derivedLiveActivity.providerItemId : null;
  const liveActivity = useMemo<LiveWorkActivity>(() => {
    switch (liveActivityKind) {
      case "thinking":
        return { kind: "thinking", detail: liveActivityText };
      case "tool":
        return {
          kind: "tool",
          providerItemId: liveActivityProviderItemId,
          title: liveActivityText ?? "",
        };
      case "reconnecting":
        return { kind: "reconnecting", attempt: liveActivityText };
      case "idle":
        return { kind: "idle" };
      default:
        return null;
    }
  }, [liveActivityKind, liveActivityText, liveActivityProviderItemId]);
  const activeWorkStartedAt = useMemo(
    () =>
      deriveActiveWorkStartedAt(
        activeLatestTurn,
        activeThread?.session ?? null,
        localDispatchStartedAt,
      ),
    [activeLatestTurn, activeThread?.session, localDispatchStartedAt],
  );
  const isComposerApprovalState = activePendingApproval !== null;
  // The next send switches provider instances; the server hands the conversation off.
  const pendingProviderHandoff = useMemo(() => {
    if (!providerContextHandoff || !activeThread || noProviderAvailable) return null;
    if (!hasHandoffableConversation(activeThread.messages)) return null;
    const fromInstanceId =
      activeThread.session?.providerInstanceId ??
      (activeThread.session
        ? defaultInstanceIdForDriver(ProviderDriverKind.make(activeThread.session.provider))
        : activeThread.modelSelection?.instanceId);
    if (!fromInstanceId || fromInstanceId === selectedProviderInstanceId) return null;
    const entries = deriveProviderInstanceEntries(providerStatuses);
    const nameOf = (instanceId: ProviderInstanceId) =>
      entries.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId;
    return {
      from: { name: nameOf(fromInstanceId), model: activeThread.model ?? null },
      to: { name: nameOf(selectedProviderInstanceId), model: selectedModel ?? null },
    };
  }, [
    providerContextHandoff,
    activeThread,
    noProviderAvailable,
    selectedProviderInstanceId,
    selectedModel,
    providerStatuses,
  ]);
  // A started thread keeps an unavailable selection rather than handing the
  // conversation to a provider nobody picked; say why it cannot send.
  const unavailableProviderSelection = useMemo(() => {
    if (!providerContextHandoff || !hasThreadStarted || !noProviderAvailable) return null;
    if (requestedInstanceId === undefined) return null;
    const entry = deriveProviderInstanceEntries(providerStatuses).find(
      (candidate) => candidate.instanceId === requestedInstanceId,
    );
    return {
      name: entry?.displayName ?? requestedInstanceId,
      reason: !entry
        ? "It is no longer configured."
        : !entry.enabled
          ? "It is turned off in Settings."
          : (entry.snapshot.unavailableReason ??
            entry.snapshot.message ??
            "It is not available right now."),
    };
  }, [
    providerContextHandoff,
    hasThreadStarted,
    noProviderAvailable,
    requestedInstanceId,
    providerStatuses,
  ]);
  const hasComposerHeader =
    blockingUserInputs.length > 0 ||
    (showPlanFollowUpPrompt && activeProposedPlan !== null) ||
    pendingProviderHandoff !== null ||
    unavailableProviderSelection !== null;
  const composerFooterHasWideActions = showPlanFollowUpPrompt || activePendingUserInput !== null;
  const wasAnswering = useRef(false);
  useEffect(() => {
    if (wasAnswering.current && activePendingUserInput === null) {
      promptRef.current = prompt;
      setComposerCursor(
        collapseExpandedComposerCursor(prompt, prompt.length, composerMentionsRef.current),
      );
      setComposerTrigger(detectComposerTrigger(prompt, prompt.length));
    }
    wasAnswering.current = activePendingUserInput !== null;
  }, [prompt, activePendingUserInput, setComposerCursor, setComposerTrigger]);
  const onSyncPendingAnswer = useStableCallback((text: string) => {
    if (promptRef.current === text) return;
    promptRef.current = text;
    setComposerTrigger(detectComposerTrigger(text, text.length));
    setComposerHighlightedItemId(null);
  });
  useEffect(() => {
    attachmentPreviewHandoffByMessageIdRef.current = attachmentPreviewHandoffByMessageId;
  }, [attachmentPreviewHandoffByMessageId]);
  const clearAttachmentPreviewHandoffs = useCallback(() => {
    for (const timeoutId of Object.values(attachmentPreviewHandoffTimeoutByMessageIdRef.current)) {
      window.clearTimeout(timeoutId);
    }
    attachmentPreviewHandoffTimeoutByMessageIdRef.current = {};
    for (const previewUrls of Object.values(attachmentPreviewHandoffByMessageIdRef.current)) {
      for (const previewUrl of previewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    attachmentPreviewHandoffByMessageIdRef.current = {};
    setAttachmentPreviewHandoffByMessageId({});
  }, []);
  useEffect(() => {
    return () => {
      clearAttachmentPreviewHandoffs();
      for (const message of optimisticUserMessagesRef.current) {
        revokeUserMessagePreviewUrls(message);
      }
    };
  }, [clearAttachmentPreviewHandoffs]);
  const handoffAttachmentPreviews = useCallback((messageId: MessageId, previewUrls: string[]) => {
    if (previewUrls.length === 0) return;

    const previousPreviewUrls = attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
    for (const previewUrl of previousPreviewUrls) {
      if (!previewUrls.includes(previewUrl)) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    setAttachmentPreviewHandoffByMessageId((existing) => {
      const next = {
        ...existing,
        [messageId]: previewUrls,
      };
      attachmentPreviewHandoffByMessageIdRef.current = next;
      return next;
    });

    const existingTimeout = attachmentPreviewHandoffTimeoutByMessageIdRef.current[messageId];
    if (typeof existingTimeout === "number") {
      window.clearTimeout(existingTimeout);
    }
    attachmentPreviewHandoffTimeoutByMessageIdRef.current[messageId] = window.setTimeout(() => {
      const currentPreviewUrls = attachmentPreviewHandoffByMessageIdRef.current[messageId];
      if (currentPreviewUrls) {
        for (const previewUrl of currentPreviewUrls) {
          revokeBlobPreviewUrl(previewUrl);
        }
      }
      setAttachmentPreviewHandoffByMessageId((existing) => {
        if (!(messageId in existing)) return existing;
        const next = { ...existing };
        delete next[messageId];
        attachmentPreviewHandoffByMessageIdRef.current = next;
        return next;
      });
      delete attachmentPreviewHandoffTimeoutByMessageIdRef.current[messageId];
    }, ATTACHMENT_PREVIEW_HANDOFF_TTL_MS);
  }, []);
  const serverMessages = activeThread?.messages;
  const [projectAttachmentPreviewHandoff] = useState(createAttachmentPreviewHandoffProjector);
  const timelineMessages = useMemo(
    () =>
      deriveTimelineMessages({
        serverMessages: serverMessages ?? EMPTY_TIMELINE_MESSAGES,
        attachmentPreviewHandoffByMessageId,
        optimisticUserMessages,
        projectAttachmentPreviewHandoff,
      }),
    [
      serverMessages,
      attachmentPreviewHandoffByMessageId,
      optimisticUserMessages,
      projectAttachmentPreviewHandoff,
    ],
  );
  // Shown while the reader is away from the end, and while a jump runs.
  const showFollowingControls =
    timelineMessages.length > 0 && (showScrollToBottom || isJumpingToLatest);
  const imageSources = messageAttachmentSources(timelineMessages);
  useEffect(() => {
    setExpandedImage((existing) =>
      existing ? refreshExpandedImageActionSources(existing, imageSources) : existing,
    );
  }, [imageSources]);
  // Reuses unchanged entries (and the array itself) across streaming deltas so
  // memoized timeline rows only re-render when their own entry changed.
  const timelineEntryCacheRef = useRef<TimelineEntryCache | null>(null);
  timelineEntryCacheRef.current ??= createTimelineEntryCache();
  const timelineEntryCache = timelineEntryCacheRef.current;
  const [timelineApprovalCache] = useState(createTimelineApprovalCache);
  const timelineEntries = useMemo(
    () =>
      withTimelineApprovals(
        deriveTimelineEntries(
          timelineMessages,
          findMatch?.plan &&
            !activeThread?.proposedPlans.some((plan) => plan.id === findMatch.plan?.id)
            ? [...(activeThread?.proposedPlans ?? []), findMatch.plan]
            : (activeThread?.proposedPlans ?? []),
          workLogEntries,
          commandExecutions,
          timelineEntryCache,
        ),
        pendingApprovals,
        timelineApprovalCache,
        typingGuard.heldRequestIds,
      ),
    [
      activeThread?.proposedPlans,
      findMatch?.plan,
      commandExecutions,
      timelineEntryCache,
      timelineMessages,
      workLogEntries,
      pendingApprovals,
      typingGuard.heldRequestIds,
      timelineApprovalCache,
    ],
  );
  const [announcementTimelineCache] = useState(createTimelineEntryCache);
  const announcementTimelineEntries = useMemo(
    () =>
      settings.screenReaderAnnouncements === "status"
        ? timelineEntries
        : deriveTimelineEntries(
            timelineMessages,
            [],
            announcementWorkLogEntries,
            commandExecutions,
            announcementTimelineCache,
          ),
    [
      settings.screenReaderAnnouncements,
      timelineEntries,
      timelineMessages,
      announcementWorkLogEntries,
      commandExecutions,
      announcementTimelineCache,
    ],
  );
  const timelineTail = useMemo(
    () => timelineTailSnapshot(timelineEntries.at(-1)),
    [timelineEntries],
  );
  useLayoutEffect(() => {
    latestTimelineTailRef.current = timelineTail;
  }, [timelineTail]);
  // A route focus request (deep link, search result) is one navigation, issued
  // once the thread details are loaded and the timeline had a frame to mount.
  const routeFocusRequestedRef = useRef<string | null>(null);
  const routeFocusReady = Boolean(activeThread?.detailsLoaded);
  useEffect(() => {
    if (
      !routeFocusReady ||
      !routeFocusTimelineEntryId ||
      routeFocusRequestedRef.current === routeFocusTimelineEntryId
    ) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      routeFocusRequestedRef.current = routeFocusTimelineEntryId;
      navigateTimeline(routeFocusTimelineEntryId, {
        anchorKind: focusTimelineEntryKind,
        position: 0.3,
        animated: true,
        focus: true,
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusTimelineEntryKind, navigateTimeline, routeFocusReady, routeFocusTimelineEntryId]);
  useEffect(() => {
    const onSource = (event: Event) => {
      const record = (event as CustomEvent<import("@t3tools/contracts").AssistantResponseContext>)
        .detail;
      if (record?.threadId === threadId)
        navigateTimeline(record.messageId, { anchorKind: "message", position: 0.3, focus: true });
    };
    window.addEventListener("f5:response-source", onSource);
    return () => window.removeEventListener("f5:response-source", onSource);
  }, [threadId, navigateTimeline]);
  const shouldRenderTimeline =
    activePendingApproval !== null ||
    shouldRenderTimelineContent({
      detailsLoaded: activeThread?.detailsLoaded ?? false,
      hasRenderableMessage: timelineMessages.length > 0,
    });
  const displayedTimelineEntries = threadTimelineMemory.resolve(
    threadId,
    threadDetailLoading,
    shouldRenderTimeline ? timelineEntries : [],
  );
  const showTimelineLoading = !shouldRenderTimeline && displayedTimelineEntries.length === 0;
  useLayoutEffect(() => {
    if (serverThread?.detailsLoaded && optimisticUserMessages.length === 0 && !findMatch) {
      threadTimelineMemory.remember(threadId, timelineEntries);
    }
  }, [
    findMatch,
    optimisticUserMessages.length,
    serverThread?.detailsLoaded,
    timelineEntries,
    threadId,
  ]);
  useEffect(() => {
    if (!activeThread?.detailsLoaded || !shouldRenderTimeline) {
      return;
    }
    finishThreadOpenTrace(activeThread.id, "timeline-visible", {
      timelineEntryCount: timelineEntries.length,
      messageCount: activeThread.messages.length,
      checkpointCount: activeThread.turnDiffSummaries.length,
    });
  }, [
    activeThread?.detailsLoaded,
    activeThread?.id,
    activeThread?.messages.length,
    activeThread?.turnDiffSummaries.length,
    shouldRenderTimeline,
    timelineEntries.length,
  ]);
  const { turnDiffSummaries, inferredCheckpointTurnCountByTurnId } =
    useTurnDiffSummaries(activeThread);
  const activeThreadHistory = ensureThreadHistoryState(activeThread?.history);
  const hasOlderTimelineHistory = shouldBackfillThreadHistory(activeThreadHistory, {
    includeCommandExecutionHistory: settings.showAgentCommandTranscripts,
  });
  const timelineHistoryRequests = useRef(Promise.resolve());
  const historyThreadId = activeThread?.id ?? null;
  const loadOlderTimelineHistory = async (
    signal: AbortSignal,
    activityOnly = false,
    throughUserMessage = false,
  ) => {
    if (!historyThreadId) return;
    const request = timelineHistoryRequests.current.then(() => {
      if (signal.aborted) return;
      const scrollGeneration = endScrollGenerationRef.current;
      return preserveTimelineAnchorDuringHistoryLoad({
        getList: () => legendListRef.current,
        getRowIndex: (id) => timelineEntryRowIndexMapRef.current?.get(id),
        signal,
        canRestore: () => endScrollGenerationRef.current === scrollGeneration,
        load: () =>
          activityOnly
            ? loadOlderThreadActivitiesPage(historyThreadId, signal)
            : ensureThreadHistoryBackfill(queryClient, historyThreadId, {
                signal,
                throughUserMessage,
                includeCommandExecutionHistory: settings.showAgentCommandTranscripts,
              }),
      });
    });
    timelineHistoryRequests.current = request.catch(() => undefined);
    await request;
  };
  const loadTimelineHistory = useStableCallback(loadOlderTimelineHistory);
  const historyStage = activeThreadHistory.stage;
  const olderHistoryControllerRef = useRef<AbortController | null>(null);
  const pendingOlderHistoryRef = useRef(new Set<boolean>());
  useEffect(
    () => () => {
      olderHistoryControllerRef.current?.abort();
      pendingOlderHistoryRef.current.clear();
    },
    [historyThreadId],
  );
  const [loadingEarlierWork, setLoadingEarlierWork] = useState(false);
  const requestOlderHistory = (activityOnly: boolean) => {
    if (olderHistoryControllerRef.current && !olderHistoryControllerRef.current.signal.aborted) {
      pendingOlderHistoryRef.current.add(activityOnly);
      return;
    }
    const controller = new AbortController();
    olderHistoryControllerRef.current = controller;
    void (async () => {
      let next: boolean | undefined = activityOnly;
      while (next !== undefined && !controller.signal.aborted) {
        setLoadingEarlierWork(next);
        try {
          await loadOlderTimelineHistory(controller.signal, next, !next);
        } catch (error) {
          if (!controller.signal.aborted) {
            console.warn("Failed to load earlier conversation history.", error);
            if (next)
              toastManager.add({ type: "error", title: "Earlier work could not be loaded" });
          }
        }
        next = pendingOlderHistoryRef.current.values().next().value;
        if (next !== undefined) pendingOlderHistoryRef.current.delete(next);
      }
    })().finally(() => {
      if (olderHistoryControllerRef.current === controller) {
        olderHistoryControllerRef.current = null;
        setLoadingEarlierWork(false);
      }
    });
  };
  const retryOlderTimelineHistory = useStableCallback(() => requestOlderHistory(false));
  const loadEarlierWork = useStableCallback((groupId: string) => {
    setExpandedWorkGroups((existing) => ({ ...existing, [groupId]: Infinity }));
    requestOlderHistory(true);
  });
  const onSetWorkGroupExpanded = useStableCallback(
    (groupId: string, expanded: boolean, needsEarlierWork?: boolean) => {
      setWorkGroupCollapseOverrides((existing) =>
        existing[groupId] === expanded ? existing : { ...existing, [groupId]: expanded },
      );
      if (expanded && needsEarlierWork) loadEarlierWork(groupId);
    },
  );
  // Memoized so a ChatView render that changes nothing in the timeline (opening an image,
  // a dialog) keeps the timeline's props equal and skips its render.
  const timelineListHeaderContent = useMemo(
    () =>
      historyThreadId === null ? null : (
        <>
          {historyStage === "backfilling" ? (
            <div className="mx-auto mb-4 w-full max-w-(--chat-content-max-width) rounded-2xl border border-border/70 bg-card/70 px-4 py-3 text-sm text-muted-foreground shadow-sm backdrop-blur-sm">
              Loading earlier messages...
            </div>
          ) : historyStage === "error" ? (
            <div className="mx-auto mb-4 flex w-full max-w-(--chat-content-max-width) items-center justify-between gap-3 rounded-2xl border border-border/70 bg-card/70 px-4 py-3 shadow-sm backdrop-blur-sm">
              <p className="text-sm text-muted-foreground">Retry loading earlier messages.</p>
              <Button size="sm" variant="outline" onClick={retryOlderTimelineHistory}>
                Retry
              </Button>
            </div>
          ) : hasOlderTimelineHistory ? (
            <div className="mx-auto mb-4 flex w-full max-w-(--chat-content-max-width) items-center justify-between gap-3 rounded-2xl border border-border/70 bg-card/70 px-4 py-3">
              <p className="text-sm text-muted-foreground">
                Earlier conversation history is available.
              </p>
              <Button size="sm" variant="outline" onClick={retryOlderTimelineHistory}>
                Load earlier history
              </Button>
            </div>
          ) : null}
          <NewerMessageHistoryControl threadId={historyThreadId} />
          <OlderActivityHistoryControl threadId={historyThreadId} />
        </>
      ),
    [hasOlderTimelineHistory, historyStage, historyThreadId, retryOlderTimelineHistory],
  );
  const openThreadFind = threadFind.open;
  const turnDiffSummaryByAssistantMessageId = useMemo(() => {
    const byMessageId = new Map<MessageId, TurnDiffSummary>();
    for (const summary of turnDiffSummaries) {
      if (!summary.assistantMessageId) continue;
      byMessageId.set(summary.assistantMessageId, summary);
    }
    return byMessageId;
  }, [turnDiffSummaries]);
  const turnDiffSummaryByTurnId = useMemo(() => {
    const byTurnId = new Map<TurnId, TurnDiffSummary>();
    for (const summary of turnDiffSummaries) {
      byTurnId.set(summary.turnId, summary);
    }
    // Checkpoints can arrive after the turn settles, including turns without tools.
    if (latestTurnSettled && activeLatestTurn?.completedAt) {
      const turnId = activeLatestTurn.turnId;
      byTurnId.set(turnId, {
        ...byTurnId.get(turnId),
        turnId,
        ...(activeTurnPromptStartedAt ? { startedAt: activeTurnPromptStartedAt } : {}),
        completedAt: activeLatestTurn.completedAt,
        files: byTurnId.get(turnId)?.files ?? [],
      });
    }
    return byTurnId;
  }, [turnDiffSummaries, latestTurnSettled, activeLatestTurn, activeTurnPromptStartedAt]);
  const promptCache = useThreadPromptCache({
    threadId: isServerThread ? threadId : null,
    enabled: settings.showPromptCacheIndicator,
    messages: timelineMessages,
    onSelectMessage: (messageId) => navigateToTimelineEntry(messageId, 0.5),
  });
  const diffFilePathsByTurnId = useMemo(() => {
    const pathsByTurnId = new Map<TurnId, Set<string>>();
    for (const summary of turnDiffSummaries) {
      const filePaths = new Set<string>();
      for (const file of summary.files) {
        filePaths.add(file.path);
      }
      pathsByTurnId.set(summary.turnId, filePaths);
    }
    return pathsByTurnId;
  }, [turnDiffSummaries]);
  const completionSummary = useMemo(() => {
    if (!latestTurnSettled) return null;
    if (!activeTurnPromptStartedAt) return null;
    if (!activeLatestTurn?.completedAt) return null;

    const elapsed = formatElapsed(activeTurnPromptStartedAt, activeLatestTurn.completedAt);
    return elapsed ? `Worked for ${elapsed}` : null;
  }, [activeLatestTurn?.completedAt, activeTurnPromptStartedAt, latestTurnSettled]);
  const completionDividerBeforeEntryId = useMemo(() => {
    if (!latestTurnSettled) return null;
    if (!activeTurnPromptStartedAt) return null;
    if (!activeLatestTurn?.completedAt) return null;
    if (!completionSummary) return null;

    const turnStartedAt = Date.parse(activeTurnPromptStartedAt);
    const turnCompletedAt = Date.parse(activeLatestTurn.completedAt);
    if (Number.isNaN(turnStartedAt)) return null;
    if (Number.isNaN(turnCompletedAt)) return null;

    let inRangeMatch: string | null = null;
    let fallbackMatch: string | null = null;
    for (const timelineEntry of timelineEntries) {
      if (timelineEntry.kind !== "message") continue;
      if (timelineEntry.message.role !== "assistant") continue;
      const messageAt = Date.parse(timelineEntry.message.createdAt);
      if (Number.isNaN(messageAt) || messageAt < turnStartedAt) continue;
      fallbackMatch = timelineEntry.id;
      if (messageAt <= turnCompletedAt) {
        inRangeMatch = timelineEntry.id;
      }
    }
    return inRangeMatch ?? fallbackMatch;
  }, [
    activeLatestTurn?.completedAt,
    activeTurnPromptStartedAt,
    completionSummary,
    latestTurnSettled,
    timelineEntries,
  ]);
  const workspaceCwd = threadWorkspaceCwd(activeThread, activeProject) ?? null;
  // A thread without a project has a folder but no repository, so nothing asks Git about it.
  const gitCwd = isScratchProject(activeProject) ? null : workspaceCwd;
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const pathTriggerQuery = composerTrigger?.kind === "path" ? composerTrigger.query : "";
  const isPathTrigger = composerTriggerKind === "path";
  const [debouncedPathQuery, composerPathQueryDebouncer] = useDebouncedValue(
    pathTriggerQuery,
    { wait: COMPOSER_PATH_QUERY_DEBOUNCE_MS },
    (debouncerState) => ({ isPending: debouncerState.isPending }),
  );
  const effectivePathQuery = pathTriggerQuery.length > 0 ? debouncedPathQuery : "";
  const gitAutoRefreshIntervalMs = settings.gitStatusAutoRefreshIntervalSeconds * 1000;
  const gitAutoRefreshEnabled = settings.gitStatusAutoRefreshIntervalSeconds > 0;
  const repositoryQueryOptions = useMemo(
    () =>
      gitStatusQueryOptions({
        cwd: gitCwd ?? null,
        environmentId,
        autoRefresh: gitAutoRefreshEnabled,
        refetchIntervalMs: gitAutoRefreshIntervalMs,
      }),
    [environmentId, gitCwd, gitAutoRefreshEnabled, gitAutoRefreshIntervalMs],
  );
  useEffect(() => {
    if (gitCwd && !embedded && (!environmentId || environmentId === "local"))
      return observeChatGitCwd(threadId, gitCwd, repositoryQueryOptions.queryKey);
  }, [embedded, environmentId, gitCwd, repositoryQueryOptions.queryKey, threadId]);
  const repositoryStatus = useQuery({
    ...repositoryQueryOptions,
    select: selectChatRepositoryStatus,
  });
  const repositoryLinks = useMemo(
    () =>
      repositoryLinksForThread(
        repositoryStatus.data?.pr
          ? {
              url: repositoryStatus.data.pr.url,
              provider: repositoryStatus.data.sourceControl?.kind ?? "github",
            }
          : undefined,
        repositoryStatus.data?.sourceControl,
      ),
    [repositoryStatus.data?.pr, repositoryStatus.data?.sourceControl],
  );
  const promptLinkRepository = useMemo(
    () => promptLinkRepositoryOf(repositoryStatus.data?.sourceControl),
    [repositoryStatus.data?.sourceControl],
  );

  const branchesQuery = useQuery(
    gitBranchesQueryOptions({
      cwd: gitCwd,
      environmentId,
      autoRefresh: gitAutoRefreshEnabled,
    }),
  );
  const workspaceEntriesQuery = useQuery(
    projectSearchEntriesQueryOptions({
      cwd: workspaceCwd,
      environmentId,
      query: effectivePathQuery,
      enabled: isPathTrigger,
      limit: 80,
    }),
  );
  // MCP prompts and resources come from the conversation's live hub servers, read on demand.
  const mcpComposerPromptsQuery = useQuery(
    mcpComposerPromptsQueryOptions({
      threadId: isServerThread ? threadId : null,
      enabled: composerTriggerKind === "slash-command" && !composerTrigger?.inline,
    }),
  );
  const mcpComposerResourcesQuery = useQuery(
    mcpComposerResourcesQueryOptions({
      threadId: isServerThread ? threadId : null,
      enabled: isPathTrigger,
    }),
  );
  const composerMenuItems = useMemo<ComposerCommandItem[]>(() => {
    if (!composerTrigger || (composerTrigger.kind === "skill" && selectedProvider !== "codex"))
      return [];
    if (composerTrigger.kind === "path") {
      const search = workspaceEntriesQuery.data;
      return [
        ...(search?.entries ?? []).map(
          (entry) =>
            ({
              id: `path:${entry.kind}:${entry.path}`,
              type: "path",
              path: entry.path,
              pathKind: entry.kind,
              searchTarget: search!.searchedTarget,
              label: basenameOfPath(entry.path),
              description: entry.parentPath ?? "",
            }) as ComposerCommandItem,
        ),
        ...composerModelMentionItems(providerStatuses, composerTrigger.query),
        ...mcpResourceMenuItems(mcpComposerResourcesQuery.data?.servers, composerTrigger.query),
      ];
    }

    const items = buildSlashComposerMenuItems({
      query: composerTrigger.query,
      runtimeSlashCommands: composerNativeSlashCommands.commands,
      runtimeSlashCommandsSource: composerNativeSlashCommands.source,
      provider: selectedProvider,
      projectSkills: activeProject?.skills,
      providerSkills: selectedProviderSnapshot?.skills,
    });
    return composerTrigger.kind === "skill" || composerTrigger.inline
      ? items.filter((item) => item.type === "skill")
      : [
          ...items,
          ...mcpPromptMenuItems(mcpComposerPromptsQuery.data?.servers, composerTrigger.query),
        ];
  }, [
    activeProject?.skills,
    selectedProviderSnapshot?.skills,
    composerTrigger,
    composerNativeSlashCommands,
    selectedProvider,
    workspaceEntriesQuery.data,
    providerStatuses,
    mcpComposerPromptsQuery.data,
    mcpComposerResourcesQuery.data,
  ]);
  const dismissedComposerPromptRef = useRef<string | null>(null);
  const composerMenuOpen =
    Boolean(composerTrigger) &&
    (composerTrigger?.kind !== "skill" ||
      (selectedProvider === "codex" && composerMenuItems.length > 0)) &&
    // A mid-message slash is often a path, so it opens only on a matching skill.
    (!composerTrigger?.inline || composerMenuItems.length > 0) &&
    dismissedComposerPromptRef.current !== prompt;
  const activeComposerMenuItem = useMemo(
    () =>
      composerMenuItems.find((item) => item.id === composerHighlightedItemId) ??
      composerMenuItems[0] ??
      null,
    [composerHighlightedItemId, composerMenuItems],
  );
  composerMenuOpenRef.current = composerMenuOpen;
  composerMenuItemsRef.current = composerMenuItems;
  activeComposerMenuItemRef.current = activeComposerMenuItem;
  const nonPersistedComposerImageIdSet = useMemo(
    () => new Set(nonPersistedComposerImageIds),
    [nonPersistedComposerImageIds],
  );
  const keybindings = serverConfigQuery.data?.keybindings ?? EMPTY_KEYBINDINGS;
  const availableEditors = serverConfigQuery.data?.availableEditors ?? EMPTY_AVAILABLE_EDITORS;
  const activeProvider = activeThread?.session?.provider ?? "codex";
  const activeProviderDefaultInstanceId = defaultInstanceIdForDriver(
    ProviderDriverKind.make(activeProvider),
  );
  const activeProviderInstanceId =
    activeThread?.session?.providerInstanceId ??
    activeThread?.modelSelection?.instanceId ??
    activeProviderDefaultInstanceId;
  const activeProviderStatus = useMemo(
    () =>
      providerStatuses.find((status) => status.instanceId === activeProviderInstanceId) ??
      providerStatuses.find(
        (status) => status.driver === ProviderDriverKind.make(activeProvider),
      ) ??
      null,
    [activeProvider, activeProviderInstanceId, providerStatuses],
  );
  const activeProviderStatusKey = activeProviderStatus
    ? `${activeProviderStatus.instanceId}:${activeProviderStatus.status}:${activeProviderStatus.message ?? activeProviderStatus.unavailableReason ?? ""}`
    : null;
  const [dismissedProviderStatusKey, setDismissedProviderStatusKey] = useLocalStorage(
    DISMISSED_PROVIDER_STATUS_KEY,
    null as string | null,
    DismissedProviderStatusSchema,
  );
  const isProviderStatusDismissed =
    activeProviderStatusKey !== null && dismissedProviderStatusKey === activeProviderStatusKey;
  const providerRuntimeInfoEntries = useMemo(() => {
    return deriveProviderRuntimeInfoEntries({
      provider: sessionProvider ?? selectedProviderByThreadId ?? null,
      threadModel: activeThread?.model ?? null,
      configuredRuntime: latestConfiguredRuntimeActivity,
      rerouteActivity: latestModelRerouteActivity,
      activities: threadActivities,
      cliVersion: activeProviderStatus?.version ?? null,
      mcpSummary: mcpRuntimeSummary?.summary ?? null,
    });
  }, [
    activeProviderStatus?.version,
    activeThread?.model,
    latestConfiguredRuntimeActivity,
    latestModelRerouteActivity,
    threadActivities,
    mcpRuntimeSummary,
    selectedProviderByThreadId,
    sessionProvider,
  ]);
  const activeProjectCwd = activeProject?.cwd ?? null;
  const activeProjectKind = activeProject?.kind;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeThreadScratchPath = activeThread?.scratchPath ?? null;
  const threadTerminalRuntimeEnv = useMemo(() => {
    if (!activeProjectCwd) return {};
    return workspaceTerminalRuntimeEnv(
      { worktreePath: activeThreadWorktreePath, scratchPath: activeThreadScratchPath },
      { cwd: activeProjectCwd, kind: activeProjectKind },
    );
  }, [activeProjectCwd, activeProjectKind, activeThreadWorktreePath, activeThreadScratchPath]);
  // Default true while loading to avoid toolbar flicker.
  const isGitRepo =
    !isScratchProject(activeProject) &&
    (branchesQuery.data?.worktreeMissing || (branchesQuery.data?.isRepo ?? true));
  const worktreeSetup = useWorktreeSetup(
    isServerThread && activeThread ? activeThread.id : null,
    activeThread?.activities,
  );
  const [worktreeSetupBusy, setWorktreeSetupBusy] = useState(false);
  const createProjectDraftThread = useCreateProjectBackedDraftThread();
  const runWorktreeSetupAction = useCallback(
    async (action: "cancel" | "retry" | "workLocally" | "rerunScript") => {
      const api = readNativeApi();
      if (!api || !worktreeSetup) return;
      const setupThreadId = worktreeSetup.threadId;
      // Discarding a settled setup deletes the still-empty thread; keep its text.
      const queuedText =
        action === "cancel" && worktreeSetup.phase !== "running"
          ? (useNextTurnQueueStore
              .getState()
              .byThreadId[setupThreadId]?.snapshot?.items.find(
                (item) => item.itemId === worktreeSetup.itemId,
              )?.command.message.text ?? null)
          : null;
      // An image-only turn has no words of the user's to keep.
      const discardedText =
        queuedText !== null && isImageOnlyBootstrapPrompt(queuedText) ? null : queuedText;
      setWorktreeSetupBusy(true);
      try {
        await api.worktreeSetup[action]({
          threadId: setupThreadId,
          expectedOperationId: worktreeSetup.operationId,
        });
        if (discardedText !== null && activeProject) {
          const draft = await createProjectDraftThread(activeProject.id);
          if (draft) useComposerDraftStore.getState().setPrompt(draft.threadId, discardedText);
        }
      } catch (error) {
        toastManager.add({
          type: "error",
          title: error instanceof Error ? error.message : "Worktree setup action failed.",
        });
      } finally {
        setWorktreeSetupBusy(false);
      }
    },
    [activeProject, createProjectDraftThread, worktreeSetup],
  );
  const onOpenFileChangeDiff = useCallback(
    (fileChangeId: OrchestrationFileChangeId, filePath?: string) => {
      if (filePath) requestDiffFileReveal();
      void navigate({
        to: "/$threadId",
        params: { threadId },
        search: (previous) => {
          const rest = clearTurnDiffSearchParams(previous);
          return filePath
            ? { ...rest, diff: "1", diffFileChangeId: fileChangeId, diffFilePath: filePath }
            : { ...rest, diff: "1", diffFileChangeId: fileChangeId };
        },
      });
    },
    [navigate, threadId],
  );
  const chatDiffContext = useMemo<ChatDiffContext>(
    () => ({
      threadId: activeThread?.id ?? null,
      isGitRepo:
        branchesQuery.data?.isRepo === true || branchesQuery.data?.worktreeMissing === true,
      promptLinkRepository,
      inferredCheckpointTurnCountByTurnId,
      expandedFileChangeDiffs,
      fileChangeSummariesById,
      onToggleFileChangeDiff,
      onOpenFileChangeDiff,
    }),
    [
      activeThread?.id,
      branchesQuery.data?.isRepo,
      branchesQuery.data?.worktreeMissing,
      expandedFileChangeDiffs,
      fileChangeSummariesById,
      inferredCheckpointTurnCountByTurnId,
      onToggleFileChangeDiff,
      onOpenFileChangeDiff,
      promptLinkRepository,
    ],
  );
  const splitTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.split"),
    [keybindings],
  );
  const newTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.new"),
    [keybindings],
  );
  const closeTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.close"),
    [keybindings],
  );
  const diffPanelShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "diff.toggle"),
    [keybindings],
  );
  const agentsPanelShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "agents.toggle"),
    [keybindings],
  );
  const terminalToggleShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.toggle"),
    [keybindings],
  );
  const scrollToBottomShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "chat.scrollToBottom"),
    [keybindings],
  );
  // Header toggles: a visible tab closes, a background tab comes to front, a closed one opens.
  const onToggleDiff = useCallback(() => {
    const diffState = readSurfaceHeaderState("diff");
    if (diffState === "background") {
      // Same as clicking the tab: keep the selected turn/scope, drop any file-view params.
      useRightPanelStore.getState().activateSurface(threadId, "diff");
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        search: (previous) => setSearchParamsForSurface(previous, { id: "diff", kind: "diff" }),
      });
      return;
    }
    const closing = diffState === "active";
    if (closing) {
      useRightPanelStore.getState().closeSurface(threadId, "diff");
    } else {
      useRightPanelStore.getState().open(threadId, "diff");
    }
    void navigate({
      to: "/$threadId",
      params: { threadId },
      replace: true,
      search: (previous) => {
        const rest = clearTurnDiffSearchParams(previous);
        return closing
          ? rest
          : { ...clearFileViewSearchParams(rest), diff: "1", diffScope: "working-tree" };
      },
    });
  }, [navigate, readSurfaceHeaderState, threadId]);
  const onToggleFiles = useStableCallback(() => {
    if (readSurfaceHeaderState("files") === "active") {
      useRightPanelStore.getState().closeSurface(threadId, "files");
      return;
    }
    useRightPanelStore.getState().open(threadId, "files");
  });
  const onToggleAgents = useCallback(() => {
    if (readSurfaceHeaderState("agents") === "active") {
      useRightPanelStore.getState().closeSurface(threadId, "agents");
      return;
    }
    useRightPanelStore.getState().open(threadId, "agents");
  }, [readSurfaceHeaderState, threadId]);
  const onViewAgents = useStableCallback(() => {
    useRightPanelStore.getState().open(threadId, "agents");
  });
  const onTogglePreview = useStableCallback(() => {
    if (readSurfaceHeaderState("preview") === "active") {
      useRightPanelStore.getState().closeSurface(threadId, "preview");
      return;
    }
    useRightPanelStore.getState().open(threadId, "preview");
  });

  const activeTerminalGroup =
    terminalState.terminalGroups.find(
      (group) => group.id === terminalState.activeTerminalGroupId,
    ) ??
    terminalState.terminalGroups.find((group) =>
      group.terminalIds.includes(terminalState.activeTerminalId),
    ) ??
    null;
  const hasReachedSplitLimit =
    (activeTerminalGroup?.terminalIds.length ?? 0) >= MAX_TERMINALS_PER_GROUP;
  const { focusComposer, scheduleComposerFocus } = useComposerFocus(composerEditorRef);
  const previousCompletionRef = useRef({
    threadId,
    turnId: activeLatestTurn?.turnId,
    settled: latestTurnSettled,
  });
  useEffect(() => {
    const previous = previousCompletionRef.current;
    previousCompletionRef.current = {
      threadId,
      turnId: activeLatestTurn?.turnId,
      settled: latestTurnSettled,
    };
    if (
      previous.threadId !== threadId ||
      previous.turnId !== activeLatestTurn?.turnId ||
      previous.settled ||
      !latestTurnSettled ||
      !document.hasFocus()
    )
      return;
    const frame = requestAnimationFrame(() => {
      if (!shouldOfferComposerFocus()) return;
      focusComposer();
    });
    return () => cancelAnimationFrame(frame);
  }, [threadId, activeLatestTurn?.turnId, latestTurnSettled, focusComposer]);
  // Home's quick start prefills a draft and asks this thread to take focus.
  // The request stays pending until the composer has actually mounted.
  const composerFocusRequest = useComposerFocusRequestStore((state) => state.request);
  const hasActiveThread = activeThread !== undefined && activeThread !== null;
  useEffect(() => {
    if (!composerFocusRequest || composerFocusRequest.threadId !== threadId) return;
    if (!hasActiveThread) return;
    // The editor ref can attach a few frames after the thread does (details
    // still loading), and a ref attaching does not re-run this effect, so
    // retry for up to ~2s of frames.
    let frame = 0;
    let attempts = 0;
    const tryFocus = () => {
      const editor = composerEditorRef.current;
      if (!editor) {
        if (attempts < COMPOSER_FOCUS_REQUEST_MAX_FRAMES) {
          attempts += 1;
          frame = window.requestAnimationFrame(tryFocus);
          return;
        }
        // Give up, and drop the request so a later visit to this thread
        // doesn't grab focus unexpectedly.
        useComposerFocusRequestStore
          .getState()
          .clearComposerFocusRequest(composerFocusRequest.nonce);
        return;
      }
      editor.focusAtEnd();
      useComposerFocusRequestStore.getState().clearComposerFocusRequest(composerFocusRequest.nonce);
    };
    frame = window.requestAnimationFrame(tryFocus);
    return () => window.cancelAnimationFrame(frame);
  }, [composerFocusRequest, hasActiveThread, threadId]);
  const promptStashFallbackSelection = useMemo<PromptStashDraftSelection>(
    () => ({
      provider: noProviderAvailable ? null : selectedProvider,
      providerInstanceId: noProviderAvailable ? null : selectedProviderInstanceId,
      model: noProviderAvailable ? null : selectedModel,
      modelOptions: composerDraft.modelOptions,
      runtimeMode,
      interactionMode,
      effort: composerDraft.effort,
      codexFastMode: composerDraft.codexFastMode,
    }),
    [
      composerDraft.codexFastMode,
      composerDraft.effort,
      composerDraft.modelOptions,
      interactionMode,
      runtimeMode,
      selectedModel,
      selectedProvider,
      selectedProviderInstanceId,
      noProviderAvailable,
    ],
  );
  const onPromptStashed = useStableCallback(() => {
    promptRef.current = "";
    setComposerCursor(0);
    setComposerTrigger(null);
    scheduleComposerFocus();
  });
  const onPromptStashRestored = useStableCallback((restoredPrompt: string) => {
    promptRef.current = restoredPrompt;
    composerMentionsRef.current =
      useComposerDraftStore.getState().draftsByThreadId[threadId]?.mentions ?? [];
    const cursor = collapseExpandedComposerCursor(
      restoredPrompt,
      restoredPrompt.length,
      composerMentionsRef.current,
    );
    setComposerCursor(cursor);
    setComposerTrigger(detectComposerTrigger(restoredPrompt, restoredPrompt.length));
    scheduleComposerFocus();
  });
  const { stash: onStashPrompt } = usePromptStashController({
    activeThread,
    activeProject,
    disabled: isPendingTurnDispatchBlocked,
    keybindings,
    providers: providerStatuses,
    modelOptionsByInstance,
    fallbackSelection: promptStashFallbackSelection,
    onStashed: onPromptStashed,
    onRestored: onPromptStashRestored,
  });
  const addTerminalContextToDraft = useCallback(
    (selection: TerminalContextSelection) => {
      if (pendingTurnDispatchRef.current) {
        return;
      }
      if (!activeThread) {
        return;
      }
      const snapshot = composerEditorRef.current?.readSnapshot() ?? {
        value: promptRef.current,
        mentions: composerMentionsRef.current,
        cursor: composerCursor,
        expandedCursor: expandCollapsedComposerCursor(
          promptRef.current,
          composerCursor,
          composerMentionsRef.current,
        ),
        terminalContextIds: composerTerminalContexts.map((context) => context.id),
      };
      const insertion = insertInlineTerminalContextPlaceholder(
        snapshot.value,
        snapshot.expandedCursor,
      );
      const nextCollapsedCursor = collapseExpandedComposerCursor(
        insertion.prompt,
        insertion.cursor,
        reconcileComposerMentions(snapshot.value, insertion.prompt, snapshot.mentions),
      );
      const inserted = insertComposerDraftTerminalContext(
        activeThread.id,
        insertion.prompt,
        {
          id: randomUUID(),
          threadId: activeThread.id,
          createdAt: new Date().toISOString(),
          ...selection,
        },
        insertion.contextIndex,
      );
      if (!inserted) {
        return;
      }
      promptRef.current = insertion.prompt;
      composerMentionsRef.current =
        useComposerDraftStore.getState().draftsByThreadId[activeThread.id]?.mentions ?? [];
      setComposerCursor(nextCollapsedCursor);
      setComposerTrigger(detectComposerTrigger(insertion.prompt, insertion.cursor));
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAt(nextCollapsedCursor);
      });
    },
    [activeThread, composerCursor, composerTerminalContexts, insertComposerDraftTerminalContext],
  );
  const setTerminalOpen = useCallback(
    (open: boolean) => {
      if (!activeThreadId) return;
      storeSetTerminalOpen(activeThreadId, open);
    },
    [activeThreadId, storeSetTerminalOpen],
  );
  const setTerminalHeight = useStableCallback((height: number) => {
    if (!activeThreadId) return;
    storeSetTerminalHeight(activeThreadId, height);
  });
  const toggleTerminalVisibility = useCallback(() => {
    if (!activeThreadId) return;
    setTerminalOpen(!terminalState.terminalOpen);
  }, [activeThreadId, setTerminalOpen, terminalState.terminalOpen]);
  const splitTerminal = useCallback(() => {
    if (!activeThreadId || hasReachedSplitLimit) return;
    const terminalId = `terminal-${randomUUID()}`;
    storeSplitTerminal(activeThreadId, terminalId);
    setTerminalFocusRequestId((value) => value + 1);
  }, [activeThreadId, hasReachedSplitLimit, storeSplitTerminal]);
  const createNewTerminal = useCallback(() => {
    if (!activeThreadId) return;
    const terminalId = `terminal-${randomUUID()}`;
    storeNewTerminal(activeThreadId, terminalId);
    setTerminalFocusRequestId((value) => value + 1);
  }, [activeThreadId, storeNewTerminal]);
  const activateTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadId) return;
      storeSetActiveTerminal(activeThreadId, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [activeThreadId, storeSetActiveTerminal],
  );
  const closingTerminalIdsRef = useRef(new Set<string>());
  const closeTerminal = useCallback(
    (terminalId: string) => {
      const api = readNativeApi();
      if (!activeThreadId || !api) return;
      const closeKey = `${activeThreadId}:${terminalId}`;
      if (closingTerminalIdsRef.current.has(closeKey)) return;
      closingTerminalIdsRef.current.add(closeKey);
      void (async () => {
        if (
          terminalState.runningTerminalIds.includes(terminalId) &&
          !(await api.dialogs.confirm("Close this terminal and stop its running process?"))
        )
          return;
        if (typeof api.terminal.close === "function") {
          await api.terminal.close({ threadId: activeThreadId, terminalId, deleteHistory: true });
        } else {
          await api.terminal.write({ threadId: activeThreadId, terminalId, data: "exit\n" });
        }
        storeCloseTerminal(activeThreadId, terminalId);
        setTerminalFocusRequestId((value) => value + 1);
      })()
        .catch((error: unknown) => {
          toastManager.add({
            type: "error",
            title: "Could not close terminal",
            description: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => closingTerminalIdsRef.current.delete(closeKey));
    },
    [activeThreadId, storeCloseTerminal, terminalState.runningTerminalIds],
  );
  const runTerminalCommand = useCallback(
    async (
      command: string,
      options?: {
        cwd?: string;
        env?: Record<string, string>;
        worktreePath?: string | null;
        preferNewTerminal?: boolean;
        stopOnSettle?: boolean;
      },
    ) => {
      const api = readNativeApi();
      if (!api || !activeThreadId || !activeProject || !activeThread || !isServerThread) {
        throw new Error("The thread terminal is unavailable.");
      }
      const terminalThread = {
        worktreePath: options?.worktreePath ?? activeThread.worktreePath,
        scratchPath: activeThread.scratchPath,
      };
      const targetCwd = threadTerminalCommandCwd(terminalThread, activeProject, options?.cwd);
      const baseTerminalId =
        terminalState.activeTerminalId ||
        terminalState.terminalIds[0] ||
        DEFAULT_THREAD_TERMINAL_ID;
      const isBaseTerminalBusy = terminalState.runningTerminalIds.includes(baseTerminalId);
      const wantsNewTerminal =
        Boolean(options?.preferNewTerminal || options?.stopOnSettle) || isBaseTerminalBusy;
      const shouldCreateNewTerminal = wantsNewTerminal;
      const targetTerminalId = shouldCreateNewTerminal
        ? `terminal-${randomUUID()}`
        : baseTerminalId;

      setTerminalOpen(true);
      if (shouldCreateNewTerminal) {
        storeNewTerminal(activeThreadId, targetTerminalId);
      } else {
        storeSetActiveTerminal(activeThreadId, targetTerminalId);
      }
      setTerminalFocusRequestId((value) => value + 1);

      const runtimeEnv = workspaceTerminalRuntimeEnv(terminalThread, activeProject, options?.env);
      const openTerminalInput: Parameters<typeof api.terminal.open>[0] = shouldCreateNewTerminal
        ? {
            threadId: activeThreadId,
            terminalId: targetTerminalId,
            cwd: targetCwd,
            env: runtimeEnv,
            cols: SCRIPT_TERMINAL_COLS,
            rows: SCRIPT_TERMINAL_ROWS,
          }
        : {
            threadId: activeThreadId,
            terminalId: targetTerminalId,
            cwd: targetCwd,
            env: runtimeEnv,
          };

      await api.terminal.open({
        ...openTerminalInput,
        stopOnSettle: options?.stopOnSettle ?? false,
      });
      await api.terminal.write({
        threadId: activeThreadId,
        terminalId: targetTerminalId,
        data: `${command}\r`,
      });
    },
    [
      activeProject,
      activeThread,
      activeThreadId,
      isServerThread,
      setTerminalOpen,
      storeNewTerminal,
      storeSetActiveTerminal,
      terminalState.activeTerminalId,
      terminalState.runningTerminalIds,
      terminalState.terminalIds,
    ],
  );
  const runProjectScript = useCallback(
    async (
      script: ProjectScript,
      options?: Parameters<typeof runTerminalCommand>[1] & { rememberAsLastInvoked?: boolean },
    ) => {
      if (!activeThreadId || !activeProject || !isServerThread) return;
      if (options?.rememberAsLastInvoked !== false) {
        setLastInvokedScriptByProjectId((current) =>
          current[activeProject.id] === script.id
            ? current
            : { ...current, [activeProject.id]: script.id },
        );
      }
      try {
        await runTerminalCommand(script.command, projectScriptTerminalOptions(script, options));
      } catch (error) {
        setThreadError(
          activeThreadId,
          error instanceof Error ? error.message : `Failed to run script "${script.name}".`,
        );
      }
    },
    [
      activeThreadId,
      activeProject,
      isServerThread,
      runTerminalCommand,
      setLastInvokedScriptByProjectId,
      setThreadError,
    ],
  );
  // A fresh terminal preserves any partially typed command in the current shell.
  const runShellCode = useCallback(
    (command: string) => runTerminalCommand(command, { preferNewTerminal: true }),
    [runTerminalCommand],
  );
  const {
    addScript: saveProjectScript,
    updateScript: updateProjectScript,
    deleteScript: deleteProjectScript,
  } = useProjectScriptMutations(activeProject ?? null);

  const handleRuntimeModeChange = useStableCallback((mode: RuntimeMode) => {
    if (isPendingTurnDispatchBlocked) return;
    if (mode === runtimeMode) return;
    setComposerDraftRuntimeMode(threadId, mode);
    if (isLocalDraftThread) {
      setDraftThreadContext(threadId, { runtimeMode: mode });
    }
    scheduleComposerFocus();
  });

  const handleInteractionModeChange = useCallback(
    (mode: ProviderInteractionMode) => {
      if (isPendingTurnDispatchBlocked) return;
      if (mode === interactionMode) return;
      setComposerDraftInteractionMode(threadId, mode);
      if (isLocalDraftThread) {
        setDraftThreadContext(threadId, { interactionMode: mode });
      }
      scheduleComposerFocus();
    },
    [
      interactionMode,
      isPendingTurnDispatchBlocked,
      isLocalDraftThread,
      scheduleComposerFocus,
      setComposerDraftInteractionMode,
      setDraftThreadContext,
      threadId,
    ],
  );
  const toggleInteractionMode = useCallback(() => {
    handleInteractionModeChange(interactionMode === "plan" ? "default" : "plan");
  }, [handleInteractionModeChange, interactionMode]);
  const togglePlanSidebar = useStableCallback(() => {
    if (planSidebarOpen) {
      const turnKey = activePlan?.turnId ?? activeProposedPlan?.turnId ?? null;
      if (turnKey) {
        planSidebarDismissedForTurnRef.current = turnKey;
      }
      useRightPanelStore.getState().closeSurface(threadId, "plan");
      return;
    }
    planSidebarDismissedForTurnRef.current = null;
    useRightPanelStore.getState().open(threadId, "plan");
  });
  // Persist only explicit choices. Draft hydration, provider discovery and defaults also
  // change the resolved selection, but must not overwrite the server thread's settings.
  const [modelPick, setModelPick] = useState<{ threadId: ThreadId } | null>(null);
  const savedModelPick = useRef<typeof modelPick>(null);
  useLayoutEffect(
    () =>
      subscribeComposerModelPicks((pickedThreadId) => {
        if (pickedThreadId === threadId && isServerThread) setModelPick({ threadId });
      }),
    [threadId, isServerThread],
  );
  useLayoutEffect(() => {
    if (modelPick?.threadId !== threadId || savedModelPick.current === modelPick || !serverThread)
      return;
    savedModelPick.current = modelPick;
    const api = readNativeApi();
    if (
      !api ||
      noProviderAvailable ||
      selectedModelSelectionForDispatch.instanceId !==
        (serverThread.session?.providerInstanceId ??
          serverThread.modelSelection?.instanceId ??
          defaultInstanceIdForDriver(
            ProviderDriverKind.make(
              serverThread.session?.provider ?? inferProviderForModel(serverThread.model, "codex"),
            ),
          ))
    )
      return;
    void queueComposerModelPick(threadId, () =>
      api.orchestration.dispatchCommand({
        type: "thread.meta.update",
        commandId: newCommandId(),
        threadId,
        model: selectedModel,
        modelSelection: selectedModelSelectionForDispatch,
        deferModelSwitch: true,
      }),
    ).catch((error: unknown) => {
      toastManager.add({
        type: "error",
        title: "Could not save model selection",
        description: error instanceof Error ? error.message : undefined,
      });
    });
  }, [
    modelPick,
    noProviderAvailable,
    selectedModel,
    selectedModelSelectionForDispatch,
    serverThread,
    threadId,
  ]);
  // Every applied pick (picker, alt+tab, favorite shortcuts, draft or started thread)
  // also leads the model picker's Recent list, so Recent starts with the model in use.
  const [recentPick, setRecentPick] = useState<{ threadId: ThreadId } | null>(null);
  const recordedRecentPick = useRef<typeof recentPick>(null);
  useLayoutEffect(
    () =>
      subscribeComposerModelPicks((pickedThreadId) => {
        if (pickedThreadId === threadId) setRecentPick({ threadId });
      }),
    [threadId],
  );
  useLayoutEffect(() => {
    if (recentPick?.threadId !== threadId || recordedRecentPick.current === recentPick) return;
    recordedRecentPick.current = recentPick;
    if (noProviderAvailable) return;
    rememberRecentModel(
      selectedModelSelectionForDispatch.instanceId,
      selectedModelSelectionForDispatch.model,
    );
  }, [noProviderAvailable, recentPick, selectedModelSelectionForDispatch, threadId]);

  // LegendList owns scroll state now; we keep a footer-resize observer only
  // to drive the compact composer footer layout (no scroll side effects).
  useLayoutEffect(() => {
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    const measureComposerFormWidth = () => composerForm.clientWidth;
    let measuredWidth = measureComposerFormWidth();

    setIsComposerFooterCompact(
      shouldUseCompactComposerFooter(measuredWidth, {
        hasWideActions: composerFooterHasWideActions,
      }),
    );
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver((entries) => {
      const [entry] = entries;
      if (!entry) return;
      const width = measureComposerFormWidth();
      if (width === measuredWidth) return;
      measuredWidth = width;

      const nextCompact = shouldUseCompactComposerFooter(width, {
        hasWideActions: composerFooterHasWideActions,
      });
      setIsComposerFooterCompact((previous) => (previous === nextCompact ? previous : nextCompact));
    });

    observer.observe(composerForm);
    return () => {
      observer.disconnect();
    };
  }, [activeThread?.id, composerFooterHasWideActions]);

  useEffect(() => {
    setExpandedWorkGroups({});
    setWorkGroupCollapseOverrides({});
    setExpandedFileChangeDiffs({});
    setPullRequestDialogState(null);
    planSidebarDismissedForTurnRef.current = null;
    // maintainScrollAtEnd + initialScrollAtEnd handle thread-switch pinning;
    // reset the pill-visibility state so we don't briefly flash stale state.
    isAtEndRef.current = true;
    showScrollDebouncer.current?.cancel();
    setShowScrollToBottom(false);
  }, [activeThread?.id, threadId]);

  useEffect(() => {
    setExpandedWorkGroups({});
    setWorkGroupCollapseOverrides({});
  }, [workLogMode]);

  useEffect(() => {
    if (!composerMenuOpen) {
      setComposerHighlightedItemId(null);
      return;
    }
    setComposerHighlightedItemId((existing) =>
      existing && composerMenuItems.some((item) => item.id === existing) ? existing : null,
    );
  }, [composerMenuItems, composerMenuOpen]);

  useEffect(() => {
    setIsDispatchingRevert(false);
  }, [activeThread?.id]);

  useEffect(() => {
    const api = readNativeApi();
    if (api) ensureRewindUiSubscription(api);
  }, []);

  useInitialComposerFocus(activeThread?.id, terminalState.terminalOpen, focusComposer);

  useEffect(() => {
    composerImagesRef.current = composerImages;
  }, [composerImages]);

  useEffect(() => {
    composerFilePathsRef.current = composerFilePaths;
  }, [composerFilePaths]);

  useEffect(() => {
    composerTerminalContextsRef.current = composerTerminalContexts;
  }, [composerTerminalContexts]);

  useEffect(() => {
    if (!activeThread?.id) return;
    if (activeThread.messages.length === 0) {
      return;
    }
    const serverIds = new Set(activeThread.messages.map((message) => message.id));
    const removedMessages = optimisticUserMessages.filter((message) => serverIds.has(message.id));
    if (removedMessages.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => !serverIds.has(message.id)),
      );
    }, 0);
    for (const removedMessage of removedMessages) {
      const previewUrls = collectUserMessageBlobPreviewUrls(removedMessage);
      if (previewUrls.length > 0) {
        handoffAttachmentPreviews(removedMessage.id, previewUrls);
        continue;
      }
      revokeUserMessagePreviewUrls(removedMessage);
    }
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeThread?.id, activeThread?.messages, handoffAttachmentPreviews, optimisticUserMessages]);

  useEffect(() => {
    composerMentionsRef.current = composerDraft.mentions;
    if (activePendingUserInput) return;
    promptRef.current = prompt;
    setComposerCursor((existing) =>
      clampCollapsedComposerCursor(prompt, existing, composerDraft.mentions),
    );
  }, [prompt, composerDraft.mentions, activePendingUserInput]);

  useEffect(() => {
    setOptimisticUserMessages((existing) => {
      for (const message of existing) {
        revokeUserMessagePreviewUrls(message);
      }
      return [];
    });
    setComposerHighlightedItemId(null);
    setComposerCursor(
      collapseExpandedComposerCursor(
        promptRef.current,
        promptRef.current.length,
        composerMentionsRef.current,
      ),
    );
    setComposerTrigger(detectComposerTrigger(promptRef.current, promptRef.current.length));
    dragDepthRef.current = 0;
    setIsDragOverComposer(false);
    setExpandedImage(null);
  }, [threadId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (composerImages.length === 0) {
        clearComposerDraftPersistedAttachments(threadId);
        return;
      }
      const getPersistedAttachmentsForThread = () =>
        useComposerDraftStore.getState().draftsByThreadId[threadId]?.persistedAttachments ?? [];
      try {
        const currentPersistedAttachments = getPersistedAttachmentsForThread();
        const existingPersistedById = new Map(
          currentPersistedAttachments.map((attachment) => [attachment.id, attachment]),
        );
        const stagedAttachmentById = new Map<string, PersistedComposerImageAttachment>();
        await Promise.all(
          composerImages.map(async (image) => {
            try {
              stagedAttachmentById.set(image.id, await persistComposerAttachment(threadId, image));
            } catch {
              const existingPersisted = existingPersistedById.get(image.id);
              if (existingPersisted) {
                stagedAttachmentById.set(image.id, existingPersisted);
              }
            }
          }),
        );
        const serialized = Array.from(stagedAttachmentById.values());
        if (cancelled) {
          return;
        }
        // Stage attachments in persisted draft state first so persist middleware can write them.
        syncComposerDraftPersistedAttachments(threadId, serialized);
      } catch {
        const currentImageIds = new Set(composerImages.map((image) => image.id));
        const fallbackPersistedAttachments = getPersistedAttachmentsForThread();
        const fallbackPersistedIds = fallbackPersistedAttachments
          .map((attachment) => attachment.id)
          .filter((id) => currentImageIds.has(id));
        const fallbackPersistedIdSet = new Set(fallbackPersistedIds);
        const fallbackAttachments = fallbackPersistedAttachments.filter((attachment) =>
          fallbackPersistedIdSet.has(attachment.id),
        );
        if (cancelled) {
          return;
        }
        syncComposerDraftPersistedAttachments(threadId, fallbackAttachments);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    clearComposerDraftPersistedAttachments,
    composerImages,
    syncComposerDraftPersistedAttachments,
    threadId,
  ]);

  const closeExpandedImage = useStableCallback(() => {
    setExpandedImage(null);
  });
  const navigateExpandedImage = useStableCallback((direction: -1 | 1) => {
    setExpandedImage((existing) => {
      if (!existing || existing.images.length <= 1) {
        return existing;
      }
      const nextIndex =
        (existing.index + direction + existing.images.length) % existing.images.length;
      if (nextIndex === existing.index) {
        return existing;
      }
      return { ...existing, index: nextIndex };
    });
  });

  const activeWorktreePath = activeThread?.worktreePath;
  const worktreeRepositoriesQuery = useQuery(
    projectRepositoriesQueryOptions(isLocalDraftThread ? (activeProject?.id ?? null) : null),
  );
  const worktreeRepositories = (worktreeRepositoriesQuery.data ?? []).filter(
    (repository) => repository.relativePath !== "." && !repository.submodule,
  );
  const repositoryChoices = useWorktreeRepositoryChoices(activeProject?.id ?? null);
  const worktreeRepositoryPaths = worktreeRepositoriesQuery.data
    ? repositoryChoices.selection?.filter((entry) =>
        worktreeRepositories.some((repository) => repository.relativePath === entry),
      )
    : repositoryChoices.selection;
  const plainWorktreeDraft =
    isLocalDraftThread &&
    worktreeRepositories.length > 0 &&
    !worktreeRepositoriesQuery.data?.some((repository) => repository.relativePath === ".");
  // A project folder that is not a git repository runs in place unless the
  // user explicitly picks a worktree of its repositories; the thread-mode
  // default only applies to git projects.
  const isNonGitProject =
    !isScratchProject(activeProject) &&
    branchesQuery.data?.isRepo === false &&
    !branchesQuery.data.worktreeMissing;
  // The opt-in is only ever set on such a folder; a git project ignores it.
  const plainWorktreeOptIn =
    isLocalDraftThread &&
    draftThread?.plainWorktreeOptIn === true &&
    !isScratchProject(activeProject) &&
    branchesQuery.data?.isRepo !== true;
  // A restored worktree choice whose repositories are still being listed (or
  // could not be listed) stays a worktree: falling back to the project folder
  // would run an isolated thread in the real checkout.
  const plainWorktreePending = plainWorktreeOptIn && !worktreeRepositoriesQuery.isSuccess;
  const envMode: DraftThreadEnvMode = activeWorktreePath
    ? "worktree"
    : isLocalDraftThread
      ? plainWorktreePending
        ? "worktree"
        : isNonGitProject || plainWorktreeDraft
          ? plainWorktreeDraft && plainWorktreeOptIn
            ? "worktree"
            : "local"
          : (draftThread?.envMode ?? "local")
      : "local";
  const plainWorktreeSelection = resolveWorktreeRepositorySelection(
    worktreeRepositories,
    worktreeRepositoryPaths,
    true,
  );
  const [plainWorktreeBase, setPlainWorktreeBase] = useState("");
  const activeProjectName = activeProject?.name ?? null;
  const activeThreadBranch = activeThread?.branch ?? null;
  const timelineEmptyState = useMemo<MessagesTimelineEmptyState>(
    () => ({ projectName: activeProjectName, envMode, branch: activeThreadBranch }),
    [activeProjectName, activeThreadBranch, envMode],
  );

  const removeOptimisticMessage = useCallback((messageId: MessageId) => {
    setOptimisticUserMessages((existing) => {
      const removedMessages = existing.filter((message) => message.id === messageId);
      if (removedMessages.length === 0) {
        return existing;
      }
      for (const message of removedMessages) {
        revokeUserMessagePreviewUrls(message);
      }
      return existing.filter((message) => message.id !== messageId);
    });
  }, []);

  const composerMatchesClearedState = useCallback(
    () =>
      promptRef.current.length === 0 &&
      composerImagesRef.current.length === 0 &&
      composerFilePathsRef.current.length === 0 &&
      composerTerminalContextsRef.current.length === 0 &&
      !useComposerDraftStore.getState().draftsByThreadId[threadId]?.replyTo,
    [threadId],
  );

  const composerRoutePath = router.state.location.pathname;
  const restoreComposerRollback = useCallback(
    (rollback: PendingTurnDispatchRollback) => {
      const restoredImages = rollback.images.map(cloneComposerImageForRetry);
      const composerIsOnScreen = () =>
        isMountedRef.current && router.state.location.pathname === composerRoutePath;
      if (composerIsOnScreen()) {
        promptRef.current = rollback.prompt;
        setPrompt(rollback.prompt, rollback.mentions ?? []);
        setComposerCursor(
          collapseExpandedComposerCursor(
            rollback.prompt,
            rollback.prompt.length,
            rollback.mentions,
          ),
        );
        setComposerTrigger(detectComposerTrigger(rollback.prompt, rollback.prompt.length));
      } else {
        setComposerDraftPrompt(threadId, rollback.prompt, rollback.mentions ?? []);
      }
      setComposerDraftFilePaths(threadId, rollback.filePaths);
      addComposerImagesToDraft(restoredImages);
      setComposerDraftTerminalContexts(threadId, rollback.terminalContexts);
      useComposerDraftStore.getState().setReplyTo(threadId, rollback.replyTo ?? null);
      setComposerDraftInteractionMode(threadId, rollback.interactionMode);
      if (draftThread) {
        setDraftThreadContext(threadId, {
          interactionMode: rollback.interactionMode,
          promoting: false,
        });
      }
      if (composerIsOnScreen()) {
        setComposerHighlightedItemId(null);
        window.requestAnimationFrame(() => {
          if (composerIsOnScreen()) focusComposer();
        });
      }
    },
    [
      addComposerImagesToDraft,
      composerRoutePath,
      setComposerDraftFilePaths,
      draftThread,
      focusComposer,
      router,
      setComposerDraftInteractionMode,
      setComposerDraftPrompt,
      setComposerDraftTerminalContexts,
      setDraftThreadContext,
      setPrompt,
      threadId,
    ],
  );

  /** Keep rollback/retry recovery on the same path, even after navigating to another draft. */
  const restoreFailedBootstrapDraft = useCallback(
    (failedThreadId: ThreadId, message: string, error: unknown) => {
      const isCurrentRoute = router.state.location.pathname === "/" + failedThreadId;
      settleDraftThreadPromotion(failedThreadId, "restored");
      let retryThreadId = failedThreadId;
      if (wasBootstrapThreadRolledBack(error)) {
        const freshThreadId = newThreadId();
        if (useComposerDraftStore.getState().rekeyDraftThread(failedThreadId, freshThreadId)) {
          retryThreadId = freshThreadId;
          if (isCurrentRoute) {
            void navigate({ to: "/$threadId", params: { threadId: freshThreadId }, replace: true });
          }
        }
      }
      toastManager.add({
        type: "error",
        title: message,
        actionProps: {
          children: "Open draft",
          onClick: () => {
            void navigate({ to: "/$threadId", params: { threadId: retryThreadId } });
          },
        },
      });
      return retryThreadId;
    },
    [navigate, router],
  );

  const clearPendingTurnDispatchArtifacts = useCallback(
    (
      commandId?: CommandId | null,
      options?: {
        preserveRollbackImages?: boolean;
      },
    ) => {
      if (commandId) {
        const artifacts = getPendingTurnDispatchArtifacts(commandId);
        if (!artifacts) {
          return;
        }
        if (!options?.preserveRollbackImages) {
          revokeComposerImagePreviewUrls(artifacts.rollback.images);
        }
        deletePendingTurnDispatchArtifacts(commandId);
        return;
      }

      for (const artifacts of listPendingTurnDispatchArtifacts()) {
        if (!options?.preserveRollbackImages) {
          revokeComposerImagePreviewUrls(artifacts.rollback.images);
        }
        deletePendingTurnDispatchArtifacts(artifacts.command.commandId);
      }
    },
    [],
  );

  const clearPendingTurnDispatch = useCallback(
    (options?: { commandId?: CommandId | null; preserveRollbackImages?: boolean }) => {
      const commandId = options?.commandId ?? pendingTurnDispatchRef.current?.commandId ?? null;
      clearPendingTurnDispatchArtifacts(
        commandId,
        options?.preserveRollbackImages === undefined
          ? undefined
          : { preserveRollbackImages: options.preserveRollbackImages },
      );
      updateStorePendingTurnDispatch(threadId, (current) => {
        if (!current) {
          return current;
        }
        if (options?.commandId && current.commandId !== options.commandId) {
          return current;
        }
        return null;
      });
    },
    [clearPendingTurnDispatchArtifacts, threadId, updateStorePendingTurnDispatch],
  );

  const beginPendingTurnDispatch = useCallback(
    (input: {
      command: PendingTurnStartCommand;
      rollback: PendingTurnDispatchRollback;
      preparingWorktree: boolean;
      localDispatch: ReturnType<typeof createLocalDispatchSnapshot>;
    }) => {
      setPendingTurnDispatchArtifacts(input.command.commandId, {
        command: input.command,
        rollback: input.rollback,
      });
      const nextPendingTurnDispatch: PendingTurnDispatch = {
        status: "dispatching",
        commandId: input.command.commandId,
        messageId: input.command.message.messageId,
        optimisticMessageId: input.command.message.messageId,
        createdAt: input.command.createdAt,
        preparingWorktree: input.preparingWorktree,
        localDispatch: input.localDispatch,
        acceptedSequence: null,
        awaitingRecoveryAfterEpoch: null,
        lastResolvedRecoveryEpoch: null,
      };
      setStorePendingTurnDispatch(input.command.threadId, nextPendingTurnDispatch);
      return nextPendingTurnDispatch;
    },
    [setStorePendingTurnDispatch],
  );

  const dispatchPendingTurnStartCommand = useCallback(
    async (input: {
      api: NativeApiClient;
      command: PendingTurnStartCommand;
      rollback: PendingTurnDispatchRollback;
      preparingWorktree: boolean;
      localDispatch: ReturnType<typeof createLocalDispatchSnapshot>;
      failureMessage: string;
      onNonTransportFailure?: (
        message: string,
        rollback: PendingTurnDispatchRollback,
        error: unknown,
      ) => void;
      /** Called for a turn that started or a message steered into the active turn. */
      onStarted?: (disposition: "started" | "steered") => void;
      onQueued?: () => void;
      intent?: SendIntent;
      interruptActiveForSendNow?: boolean;
    }) => {
      const existingPending = pendingTurnDispatchRef.current;
      if (existingPending?.commandId === input.command.commandId) {
        setPendingTurnDispatchArtifacts(input.command.commandId, {
          command: input.command,
          rollback: input.rollback,
        });
        setStorePendingTurnDispatch(input.command.threadId, {
          ...existingPending,
          status: "dispatching",
          preparingWorktree: input.preparingWorktree,
          localDispatch: input.localDispatch,
          awaitingRecoveryAfterEpoch: null,
        });
      } else {
        beginPendingTurnDispatch(input);
      }

      try {
        await pendingComposerModelPick(input.command.threadId);
        if (!input.command.bootstrap) {
          useNextTurnQueueStore.getState().addOptimistic({
            submissionId: input.command.commandId,
            threadId: input.command.threadId,
            // Uploaded attachments carry no kind, so the composer snapshot says which they were.
            text: queuedTurnLabel(deriveDisplayedUserMessageState(input.command.message.text), {
              imageCount: input.rollback.images.filter((image) => image.type === "image").length,
              fileCount: input.rollback.images.filter((image) => image.type === "file").length,
            }),
            createdAtMs: Date.now(),
          });
        }
        // Every send, including a new thread's first one, goes through durable
        // queue admission. The submission id makes a retried send idempotent.
        const result = await input.api.nextTurnQueue
          .submit({
            submissionId: input.command.commandId,
            command: input.command,
            intent: resolveSubmissionIntent({
              bootstrap: Boolean(input.command.bootstrap),
              intent: input.intent,
              running: phase === "running",
              followUpBehavior: settings.followUpBehavior,
              switchesProvider:
                input.command.freshContext === true ||
                (sessionInstanceId !== null &&
                  input.command.modelSelection !== undefined &&
                  input.command.modelSelection.instanceId !== sessionInstanceId),
            }),
          })
          .then(async (submission) => {
            if (submission.disposition === "queued") {
              const snapshot =
                input.intent === "send-now"
                  ? await input.api.nextTurnQueue.promote({
                      itemId: submission.itemId,
                      ...(environmentId && environmentId !== "local" ? { environmentId } : {}),
                      interruptActive: input.interruptActiveForSendNow ?? false,
                      expectedRevision: submission.snapshot.revision,
                    })
                  : submission.snapshot;
              useNextTurnQueueStore.getState().applySnapshot(snapshot);
              settleDraftThreadPromotion(
                input.command.threadId,
                "accepted",
                useStore.getState().threads.some((thread) => thread.id === input.command.threadId),
              );
              rememberAcceptedTurnMentions(input.command.commandId);
              clearPendingTurnDispatch({ commandId: input.command.commandId });
              input.onQueued?.();
              return null;
            }
            if (submission.disposition !== "started" && submission.disposition !== "steered") {
              throw new Error(submission.detail ?? "The turn was not accepted.");
            }
            return { sequence: submission.sequence, disposition: submission.disposition };
          });
        if (result === null) {
          return { ok: true as const, disposition: "queued" as const };
        }
        useNextTurnQueueStore
          .getState()
          .removeOptimistic(input.command.threadId, input.command.commandId);
        rememberAcceptedTurnMentions(input.command.commandId);
        settleDraftThreadPromotion(
          input.command.threadId,
          "accepted",
          useStore.getState().threads.some((thread) => thread.id === input.command.threadId),
        );
        input.onStarted?.(result.disposition);
        updateStorePendingTurnDispatch(input.command.threadId, (current) => {
          if (!current || current.commandId !== input.command.commandId) {
            return current;
          }
          return {
            ...current,
            acceptedSequence: result.sequence,
          };
        });
        return { ok: true as const, disposition: result.disposition };
      } catch (error) {
        const message = error instanceof Error ? error.message : input.failureMessage;
        const resendStopped = error instanceof UnconfirmedSubmissionError;
        if (resendStopped || isTransportConnectionErrorMessage(message)) {
          updateStorePendingTurnDispatch(input.command.threadId, (current) => {
            if (!current || current.commandId !== input.command.commandId) {
              return current;
            }
            return {
              ...current,
              status: resendStopped ? "awaiting-user-action" : "awaiting-recovery",
              awaitingRecoveryAfterEpoch: resendStopped ? null : recoveryEpoch,
            };
          });
          if (input.command.bootstrap) {
            if (!resendStopped) setThreadError(input.command.threadId, message);
          } else {
            toastManager.add({ type: "error", title: message });
          }
          return { ok: false as const, transportFailure: true as const };
        }

        clearPendingTurnDispatch({ commandId: input.command.commandId });
        useNextTurnQueueStore
          .getState()
          .removeOptimistic(input.command.threadId, input.command.commandId);
        // Recovery chooses between the original prompt and new input typed during send.
        try {
          input.onNonTransportFailure?.(message, input.rollback, error);
        } finally {
          settleDraftThreadPromotion(input.command.threadId, "restored");
        }
        return { ok: false as const, transportFailure: false as const };
      }
    },
    [
      beginPendingTurnDispatch,
      clearPendingTurnDispatch,
      recoveryEpoch,
      phase,
      sessionInstanceId,
      settings.followUpBehavior,
      setStorePendingTurnDispatch,
      setThreadError,
      updateStorePendingTurnDispatch,
    ],
  );

  useEffect(() => {
    if (!pendingTurnDispatch) {
      return;
    }
    // A temporary bootstrap thread can still roll back until admission resolves.
    if (
      pendingTurnDispatch.status === "dispatching" &&
      pendingTurnDispatch.acceptedSequence === null &&
      getPendingTurnDispatchArtifacts(pendingTurnDispatch.commandId)?.command.bootstrap
    )
      return;
    const messageAccepted = activeThread?.messages.some(
      (message) => message.id === pendingTurnDispatch.messageId,
    );
    if (!messageAccepted && !serverAcknowledgedPendingTurnDispatch) {
      return;
    }

    rememberAcceptedTurnMentions(pendingTurnDispatch.commandId);
    settleDraftThreadPromotion(
      threadId,
      "accepted",
      useStore.getState().threads.some((thread) => thread.id === threadId),
    );
    clearPendingTurnDispatch();
    const activeThreadError = activeThread?.error ?? localDraftErrorsByThreadId[threadId] ?? null;
    if (isTransportConnectionErrorMessage(activeThreadError)) {
      setThreadError(threadId, null);
    }
  }, [
    activeThread?.error,
    activeThread?.messages,
    clearPendingTurnDispatch,
    localDraftErrorsByThreadId,
    pendingTurnDispatch,
    serverAcknowledgedPendingTurnDispatch,
    setThreadError,
    threadId,
  ]);

  useEffect(() => {
    if (
      !pendingTurnDispatch ||
      pendingTurnDispatch.status !== "awaiting-recovery" ||
      pendingTurnDispatch.awaitingRecoveryAfterEpoch === null ||
      recoveryEpoch <= pendingTurnDispatch.awaitingRecoveryAfterEpoch ||
      pendingTurnDispatch.lastResolvedRecoveryEpoch === recoveryEpoch
    ) {
      return;
    }

    const messageAccepted = activeThread?.messages.some(
      (message) => message.id === pendingTurnDispatch.messageId,
    );
    if (messageAccepted || serverAcknowledgedPendingTurnDispatch) {
      rememberAcceptedTurnMentions(pendingTurnDispatch.commandId);
      settleDraftThreadPromotion(
        threadId,
        "accepted",
        useStore.getState().threads.some((thread) => thread.id === threadId),
      );
      clearPendingTurnDispatch();
      const activeThreadError = activeThread?.error ?? localDraftErrorsByThreadId[threadId] ?? null;
      if (isTransportConnectionErrorMessage(activeThreadError)) {
        setThreadError(threadId, null);
      }
      return;
    }

    updateStorePendingTurnDispatch(threadId, (current) => {
      if (!current || current.commandId !== pendingTurnDispatch.commandId) {
        return current;
      }
      return {
        ...current,
        status: "awaiting-user-action",
        lastResolvedRecoveryEpoch: recoveryEpoch,
      };
    });
  }, [
    activeThread?.error,
    activeThread?.messages,
    clearPendingTurnDispatch,
    localDraftErrorsByThreadId,
    pendingTurnDispatch,
    recoveryEpoch,
    serverAcknowledgedPendingTurnDispatch,
    setThreadError,
    threadId,
    updateStorePendingTurnDispatch,
  ]);

  useEffect(() => {
    if (!activeThreadId) return;
    const previous = terminalOpenByThreadRef.current[activeThreadId] ?? false;
    const current = Boolean(terminalState.terminalOpen);

    if (!previous && current) {
      terminalOpenByThreadRef.current[activeThreadId] = current;
      setTerminalFocusRequestId((value) => value + 1);
      return;
    } else if (previous && !current) {
      terminalOpenByThreadRef.current[activeThreadId] = current;
      const frame = window.requestAnimationFrame(() => {
        focusComposer();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    terminalOpenByThreadRef.current[activeThreadId] = current;
  }, [activeThreadId, focusComposer, terminalState.terminalOpen]);

  const [terminalCloseRepeatGuard] = useState(createTerminalCloseRepeatGuard);
  useEffect(() => {
    const release = () => terminalCloseRepeatGuard.release();
    window.addEventListener("keyup", release, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keyup", release, true);
      window.removeEventListener("blur", release);
    };
  }, [terminalCloseRepeatGuard]);

  const getShortcutContext = useCallback(
    (event: globalThis.KeyboardEvent) => {
      const composerForm = composerFormRef.current;
      const composerFocus = Boolean(
        composerForm &&
        ((event.target instanceof Node && composerForm.contains(event.target)) ||
          composerForm.contains(document.activeElement)),
      );
      return {
        terminalFocus: isTerminalFocused(),
        terminalOpen: Boolean(terminalState.terminalOpen),
        dialogFocus: isEventInDialogKeybindingContext(event),
        // Rules like the work log issue keys stay out of text fields, where Alt+arrows move the caret.
        editableFocus: isEditableFocused(event.target),
        composerFocus,
        newThreadComposer: composerFocus && !isServerThread,
        modelPickerOpen: isModelPickerOpen,
      };
    },
    [composerFormRef, isModelPickerOpen, isServerThread, terminalState.terminalOpen],
  );

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      const owner =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-chat-thread]")?.dataset.chatThread
          : undefined;
      if (owner ? owner !== threadId : embedded) return;
      // Capture phase, so a held close-terminal shortcut stops here before it
      // reaches the next terminal, a right-panel tab or the browser tab.
      if (terminalCloseRepeatGuard.preventRepeat(event, keybindings)) {
        event.stopPropagation();
        return;
      }
      if (isDiffSearchEditingKey(event)) return;
      if (!activeThreadId || event.defaultPrevented || isKeyboardEventComposing(event)) return;
      const context = getShortcutContext(event);
      const { dialogFocus, composerFocus: composerFocused } = context;
      const command = resolveShortcutCommand(event, keybindings, {
        context,
      });
      if (
        command === "chat.find" &&
        isServerThread &&
        !dialogFocus &&
        !isTerminalFocused() &&
        !isEventInFindScope(event, "preview") &&
        !isEventInFindScope(event, "diff")
      ) {
        event.preventDefault();
        event.stopPropagation();
        openThreadFind();
        document.querySelector<HTMLInputElement>('input[aria-label="Find in thread"]')?.focus();
        return;
      }
      if (command === "timeline.nextIssue" || command === "timeline.previousIssue") {
        // A rebinding without the default `when` still never takes a key from the composer.
        if (composerFocused || dialogFocus || isTerminalFocused()) return;
        event.preventDefault();
        event.stopPropagation();
        const direction = command === "timeline.nextIssue" ? 1 : -1;
        setIssueNavigationRequest((current) => ({
          direction,
          nonce: (current?.nonce ?? 0) + 1,
        }));
        return;
      }
      if (command === "chat.pageUp" || command === "chat.pageDown") {
        if (composerFocused || dialogFocus || isTerminalFocused()) return;
        const scroller = document.querySelector<HTMLElement>(
          '[data-slot="messages-scroll-container"]',
        );
        if (
          scroller &&
          shouldScrollTimeline(event.target, scroller, command === "chat.pageUp" ? -1 : 1)
        ) {
          event.preventDefault();
          scroller.scrollBy({
            top: (command === "chat.pageUp" ? -1 : 1) * scroller.clientHeight * 0.9,
          });
        }
        return;
      }
      if (command === "thread.regenerateTitle") {
        if (
          !isServerThread ||
          wsInteractionBlocked ||
          event.repeat ||
          dialogFocus ||
          isTerminalFocused()
        )
          return;
        event.preventDefault();
        void threadActionController.executeAction(activeThreadId, "regenerate-title");
        return;
      }
      if (command === "thread.toggleSettled") {
        if (event.repeat || dialogFocus || isTerminalFocused()) return;
        event.preventDefault();
        // The controller reports a refused settle with the server's reason.
        void threadActionController.executeAction(
          activeThreadId,
          activeThread?.settledAt ? "unsettle" : "settle",
        );
        return;
      }
      if (command === "thread.togglePin" || command === "thread.copyReference") {
        if (dialogFocus || isTerminalFocused()) return;
        event.preventDefault();
        if (command === "thread.copyReference") {
          void (async () => {
            const api = readNativeApi();
            const status =
              gitCwd && api
                ? await api.git
                    .status({ cwd: gitCwd, environmentId: environmentId ?? "local" })
                    .catch(() => null)
                : null;
            await writeTextToClipboard(status?.pr?.url ?? threadLinkFor(activeThreadId));
            toastManager.add({
              type: "success",
              title: status?.pr?.url ? "Pull request link copied" : "Thread link copied",
            });
          })().catch((error) =>
            toastManager.add({
              type: "error",
              title: "Could not copy thread reference",
              description: String(error),
            }),
          );
        } else {
          void threadActionController.executeAction(
            activeThreadId,
            activeThread?.pinnedAt ? "unpin" : "pin",
          );
        }
        return;
      }
      if (command === "thread.stop" && phase === "running") {
        event.preventDefault();
        void readNativeApi()
          ?.orchestration.dispatchCommand({
            type: "thread.turn.interrupt",
            commandId: newCommandId(),
            threadId: activeThreadId,
            createdAt: new Date().toISOString(),
          })
          .catch((error) =>
            toastManager.add({
              type: "error",
              title: "Could not stop turn",
              description: String(error),
            }),
          );
        return;
      }
      if (command === "rightPanel.tabMenu") {
        event.preventDefault();
        const state = useRightPanelStore.getState();
        const panel = state.byThreadId[activeThreadId];
        if (panel?.surfaces.length) {
          state.activateSurface(activeThreadId, panel.activeSurfaceId ?? panel.surfaces[0]!.id);
          state.setTabMenuThread(activeThreadId);
        }
        return;
      }
      if (command === "rightPanel.closeTab") {
        const state = useRightPanelStore.getState();
        const panel = state.byThreadId[activeThreadId];
        if (panel?.activeSurfaceId && panel.isOpen) {
          event.preventDefault();
          state.closeSurface(activeThreadId, panel.activeSurfaceId);
        }
        return;
      }
      if (command === "composer.effortUp" || command === "composer.effortDown") {
        event.preventDefault();
        if (
          event.repeat ||
          wsInteractionBlocked ||
          dialogFocus ||
          isTerminalFocused() ||
          isComposerApprovalState ||
          blockingUserInputs.length > 0
        )
          return;
        const options = getComposerReasoningStep({
          provider: selectedProviderDriver,
          model: selectedModel,
          models: selectedProviderModels,
          modelOptions: selectedProviderModelOptionsForDispatch,
          direction: command === "composer.effortUp" ? 1 : -1,
        });
        if (options)
          useComposerDraftStore
            .getState()
            .setProviderModelOptions(activeThreadId, selectedProviderDriver, options, {
              model: selectedModel,
              persistSticky: true,
            });
        return;
      }
      if (command === "composer.interactionMode") {
        event.preventDefault();
        toggleInteractionMode();
        return;
      }
      if (
        command === "composer.effort" ||
        command === "composer.runtimeMode" ||
        command === "composer.envMode" ||
        command === "composer.branch"
      ) {
        // One workspace picker answers both the workspace and the branch command.
        const name = command === "composer.envMode" ? "branch" : command.slice("composer.".length);
        const trigger =
          document.querySelector<HTMLButtonElement>(`[data-composer-control="${name}"]`) ??
          (name === "effort" || name === "runtimeMode"
            ? document.querySelector<HTMLButtonElement>('[data-composer-control="compact"]')
            : null);
        if (trigger && !trigger.disabled) {
          event.preventDefault();
          trigger.click();
        }
        return;
      }
      if (command === "composer.pasteAsText" && composerFocused) {
        pasteAsTextUntilRef.current = Date.now() + 1000;
        return;
      }
      if (command === "composer.stash" && composerFocused) {
        event.preventDefault();
        event.stopPropagation();
        void onStashPrompt();
        return;
      }
      if (wsInteractionBlocked) return;
      if (command === "chat.sendAndNew") {
        if (
          event.repeat ||
          !composerFocused ||
          dialogFocus ||
          isTerminalFocused() ||
          !isServerThread ||
          !activeProject ||
          isComposerApprovalState ||
          blockingUserInputs.length > 0
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const originalPath = router.state.location.pathname;
        const canNavigate = () => router.state.location.pathname === originalPath;
        void onSendRef.current?.(undefined, "auto", () => {
          if (!canNavigate()) return;
          void createProjectDraftThread(activeProject.id, {
            branch: activeThread?.branch ?? null,
            worktreePath: activeThread?.worktreePath ?? null,
            canNavigate,
          }).catch(() =>
            toastManager.add({
              type: "error",
              title: "Message accepted; could not open a new draft",
            }),
          );
        });
        return;
      }
      if (command === "chat.newBackground" && !isServerThread && composerFocused) {
        // Let the editor resolve mention/slash menus and the configured send key.
        // Background send owns mod+Enter only with the ordinary Enter preference.
        if (
          settings.sendShortcut !== "enter" ||
          (dismissedComposerPromptRef.current !== promptRef.current &&
            (composerMenuOpenRef.current || resolveActiveComposerTrigger().trigger !== null))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const draftLocation = window.location.pathname;
        void onSendRef.current?.(undefined, "auto", () => {
          if (window.location.pathname === draftLocation) void navigate({ to: "/" });
          toastManager.add({ type: "success", title: "Thread started in background" });
        });
        return;
      }
      if (
        command === "chat.queueTurn" ||
        command === "chat.queueTurnNext" ||
        command === "chat.steerTurn"
      ) {
        event.preventDefault();
        event.stopPropagation();
        void onSendRef.current?.(
          undefined,
          command === "chat.steerTurn"
            ? "steer"
            : command === "chat.queueTurn"
              ? "queue-tail"
              : "queue-head",
        );
        return;
      }
      if (command !== "chat.scrollToBottom") return;
      if (composerFocused && settings.sendShortcut !== "enter") return;

      if (showScrollToBottom) {
        event.preventDefault();
        event.stopPropagation();
        jumpToLatest();
        return;
      }

      if (!composerFocused) return;
      event.preventDefault();
      event.stopPropagation();
    };

    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [
    terminalCloseRepeatGuard,
    activeThreadId,
    selectedProviderModels,
    embedded,
    threadId,
    selectedModel,
    selectedProviderDriver,
    selectedProviderModelOptionsForDispatch,
    isComposerApprovalState,
    blockingUserInputs.length,
    keybindings,
    getShortcutContext,
    onStashPrompt,
    threadActionController,
    gitCwd,
    activeThread?.pinnedAt,
    isServerThread,
    activeProject,
    activeThread?.branch,
    activeThread?.worktreePath,
    createProjectDraftThread,
    router,
    navigate,
    phase,
    toggleInteractionMode,
    jumpToLatest,
    openThreadFind,
    showScrollToBottom,
    settings.sendShortcut,
    wsInteractionBlocked,
  ]);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      const owner =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-chat-thread]")?.dataset.chatThread
          : undefined;
      if (owner ? owner !== threadId : embedded) return;
      if (!activeThreadId || event.defaultPrevented) return;
      if (wsInteractionBlocked) return;
      const shortcutContext = getShortcutContext(event);

      const command = resolveShortcutCommand(event, keybindings, {
        context: shortcutContext,
      });
      if (!command) return;

      if (command === "terminal.toggle") {
        event.preventDefault();
        event.stopPropagation();
        toggleTerminalVisibility();
        return;
      }

      if (command === "terminal.split") {
        event.preventDefault();
        event.stopPropagation();
        if (!terminalState.terminalOpen) {
          setTerminalOpen(true);
        }
        splitTerminal();
        return;
      }

      if (command === "terminal.close") {
        event.preventDefault();
        event.stopPropagation();
        if (!terminalState.terminalOpen) return;
        terminalCloseRepeatGuard.arm(shortcutContext);
        closeTerminal(terminalState.activeTerminalId);
        return;
      }

      if (command === "terminal.new") {
        event.preventDefault();
        event.stopPropagation();
        if (!terminalState.terminalOpen) {
          setTerminalOpen(true);
        }
        createNewTerminal();
        return;
      }

      if (command === "diff.toggle") {
        event.preventDefault();
        event.stopPropagation();
        onToggleDiff();
        return;
      }

      if (command === "agents.toggle") {
        // An embedded chat has no right-panel host for its own surfaces.
        if (embedded || isKeyboardEventComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) onToggleAgents();
        return;
      }

      if (command === "modelPicker.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (isPendingTurnDispatchBlocked) {
          setIsModelPickerOpen(false);
          return;
        }
        setIsModelPickerOpen((open) => !open);
        return;
      }

      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject) return;
      const script = activeProject.scripts.find((entry) => entry.id === scriptId);
      if (!script) return;
      event.preventDefault();
      event.stopPropagation();
      void runProjectScript(script);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    activeProject,
    terminalState.terminalOpen,
    terminalState.activeTerminalId,
    terminalCloseRepeatGuard,
    embedded,
    threadId,
    activeThreadId,
    closeTerminal,
    createNewTerminal,
    isPendingTurnDispatchBlocked,
    getShortcutContext,
    setTerminalOpen,
    runProjectScript,
    splitTerminal,
    keybindings,
    onToggleAgents,
    onToggleDiff,
    toggleTerminalVisibility,
    wsInteractionBlocked,
  ]);

  const addComposerImages = async (files: File[]) => {
    if (!activeThreadId || files.length === 0) return;
    if (isPendingTurnDispatchBlocked) return;

    if (blockingUserInputs.length > 0) {
      toastManager.add({
        type: "error",
        title: "Attach images after answering plan questions.",
      });
      return;
    }
    const destinationThreadId = activeThreadId;
    const result = await importComposerDraftImages(destinationThreadId, files);
    if (result.cancelled) return;
    for (const imported of result.imported) {
      if (!imported.recompressed) continue;
      toastManager.add({
        type: "success",
        title: `Compressed ${imported.name}`,
        description: `${formatByteSize(imported.originalSizeBytes)} → ${formatByteSize(imported.finalSizeBytes)}`,
      });
    }
    for (const failure of result.failures) {
      toastManager.add({ type: "error", title: failure.message });
    }
    const latestFailure = result.failures.at(-1);
    setThreadError(destinationThreadId, latestFailure?.message ?? null);
  };

  /** Fetches an MCP prompt and puts its text at the caret for review; it is never sent from here. */
  const insertMcpPrompt = async (
    request: McpPromptRequest,
    values: Record<string, string>,
  ): Promise<boolean> => {
    try {
      const result = await ensureNativeApi().mcp.getComposerPrompt({
        threadId,
        serverName: request.serverName,
        name: request.prompt.name,
        ...(Object.keys(values).length > 0 ? { arguments: values } : {}),
      });
      if (result.omitted > 0)
        toastManager.add({
          type: "warning",
          title: `Left out ${result.omitted === 1 ? "one part" : `${result.omitted} parts`} of the prompt`,
          description: "Images, audio and binary content cannot go into the composer.",
        });
      if (!result.text.trim()) {
        toastManager.add({ type: "warning", title: "The prompt returned no text." });
        return true;
      }
      const snapshot = readComposerSnapshotRef.current();
      const at = snapshot.expandedCursor;
      const before = snapshot.value.slice(0, at);
      const separator = before.length > 0 && !/\s$/.test(before) ? " " : "";
      // A server's prompt can never make F5 read another resource on send.
      return applyPromptReplacementRef.current(
        at,
        at,
        `${separator}${neutralizeMcpResourceReferences(result.text)}`,
      );
    } catch (error) {
      toastManager.add({
        type: "error",
        title: `Could not get /${request.serverName}:${request.prompt.name}`,
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  /** An image resource goes through the image attachment path as soon as it is chosen. */
  const attachMcpResourceImage = async (serverName: string, uri: string, label: string) => {
    try {
      const read = await ensureNativeApi().mcp.readComposerResource({ threadId, serverName, uri });
      const files = mcpResourceImageFiles(read, label);
      if (files.length === 0) {
        toastManager.add({
          type: "warning",
          title: "This resource has no image F5 can attach.",
          description: "Only PNG, JPEG, GIF and WebP images are attached.",
        });
        return;
      }
      await addComposerImages(files);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: `Could not read ${label} from ${serverName}`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };
  mcpComposerActionsRef.current = { insertMcpPrompt, attachMcpResourceImage };

  const addComposerFileAttachments = (files: File[]) => {
    if (!activeThreadId || !activeProject || files.length === 0) return;
    if (isPendingTurnDispatchBlocked) return;

    const activePendingProgress = readActivePendingQuestion()?.progress;
    if (
      blockingUserInputs.length > 0 &&
      (!activePendingProgress?.activeQuestion ||
        activePendingProgress.activeQuestion.allowCustomAnswer === false)
    ) {
      toastManager.add({
        type: "error",
        title: "Attach files after answering plan questions.",
      });
      return;
    }

    const workspaceRoots = threadAttachmentWorkspaceRoots(activeThread, activeProject);
    const normalizeAbsolutePathForComparison = createCachedAbsolutePathComparisonNormalizer(
      normalizeLocalPath(environmentId),
    );
    const {
      filePaths: paths,
      missingPathCount,
      invalidPathCount,
    } = resolveAttachedFileReferencePaths({
      files,
      isElectron,
      desktopBridge: window.desktopBridge,
      workspaceRoots,
      normalizeAbsolutePathForComparison,
    });

    if (paths.length > 0) {
      if (activePendingProgress?.activeQuestion) {
        const next = appendPendingUserInputFileReferences(
          {
            ...activePendingProgress.activeDraft,
            customAnswer: activePendingProgress.customAnswer,
          },
          paths,
        );
        const text = next.customAnswer ?? "";
        onChangeActivePendingUserInputCustomAnswer(
          activePendingProgress.activeQuestion.id,
          text,
          text.length,
          text.length,
          false,
          next.mentions ?? [],
        );
      } else {
        addComposerFilePathsToDraft(paths);
      }
    }

    for (const warning of attachedFileReferenceWarnings({ missingPathCount, invalidPathCount })) {
      toastManager.add({
        type: "warning",
        title: warning,
      });
    }
  };

  const removeComposerImage = (imageId: string) => {
    if (isPendingTurnDispatchBlocked) {
      return;
    }
    removeComposerImageFromDraft(imageId);
  };

  const removeComposerFilePath = (filePath: string) => {
    if (isPendingTurnDispatchBlocked) {
      return;
    }
    removeComposerFilePathFromDraft(filePath);
  };

  const pasteAsTextUntilRef = useRef(0);
  const onComposerPaste = (event: React.ClipboardEvent<HTMLElement>) => {
    // Paste as text is one-shot and wins over both folding and file import, even
    // when the clipboard also carries files (e.g. a spreadsheet selection).
    if (pasteAsTextUntilRef.current > Date.now()) {
      pasteAsTextUntilRef.current = 0;
      return;
    }
    const { files, folders } = partitionDroppedAttachments(event.clipboardData);
    if (folders.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      addComposerFileAttachments(folders);
    }
    if (files.length === 0) {
      if (folders.length > 0) return;
      if (isConnecting) return;
      const text = event.clipboardData.getData("text/plain");
      const linkedThreadId = threadIdOfThreadReferenceUrl(text.trim());
      if (linkedThreadId) {
        event.preventDefault();
        event.stopPropagation();
        appendThreadReferences(
          [{ threadId: linkedThreadId, title: "Thread" }],
          "Could not paste thread reference",
          composerEditorRef.current?.readSelectionRange(),
        );
        return;
      }
      const folded = foldedPasteFile(
        text,
        prompt,
        getServerSendLimits().maxInputChars,
        composerImages.map((file) => file.name),
      );
      if (folded) {
        event.preventDefault();
        void addComposerImages([folded]);
      }
      return;
    }
    event.preventDefault();
    void restoreClipboardSnapshot(files, event.clipboardData).then(addComposerImages);
  };
  const pasteIntoComposer = useStableCallback(onComposerPaste);
  const attachComposerFiles = useStableCallback((files: File[]) => {
    void addComposerImages(files);
  });

  const onComposerDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
    dragDepthRef.current += 1;
    setComposerDropKind("files");
    setIsDragOverComposer(true);
  };

  const onComposerDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setComposerDropKind("files");
    setIsDragOverComposer(true);
  };

  const onComposerDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) {
      return;
    }
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOverComposer(false);
    }
  };

  const hasComposerReferenceDrag = (types: ArrayLike<string>): boolean =>
    dataTransferHasFileTreeMention(types) ||
    hasPullRequestReferenceDrag(types) ||
    hasThreadReferenceDrag(types);

  const claimFileTreeMentionDrag = (event: React.DragEvent<HTMLDivElement>): boolean => {
    if (!hasComposerReferenceDrag(event.dataTransfer.types)) return false;
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopPropagation();
    return true;
  };

  const onComposerFileMentionDragEnterCapture = (event: React.DragEvent<HTMLDivElement>) => {
    if (!claimFileTreeMentionDrag(event)) return;
    setComposerDropKind("reference");
    setIsDragOverComposer(true);
  };

  const onComposerFileMentionDragOverCapture = (event: React.DragEvent<HTMLDivElement>) => {
    if (!claimFileTreeMentionDrag(event)) return;
    event.dataTransfer.dropEffect = "copy";
    setComposerDropKind("reference");
    setIsDragOverComposer(true);
  };

  const onComposerFileMentionDragLeaveCapture = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasComposerReferenceDrag(event.dataTransfer.types)) return;
    event.stopPropagation();
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setIsDragOverComposer(false);
  };

  /** Inserts references at the selected range, or appends them when no range is supplied. */
  const appendComposerReferences = (
    links: ReadonlyArray<string>,
    errorTitle: string,
    range?: { start: number; end: number },
  ): boolean => {
    if (
      links.length === 0 ||
      isConnecting ||
      isComposerApprovalState ||
      isPendingTurnDispatchBlocked ||
      blockingUserInputs.length > 0
    ) {
      toastManager.add({ type: "error", title: errorTitle });
      return false;
    }
    const current = promptRef.current;
    const start = range?.start ?? current.length;
    const end = range?.end ?? current.length;
    return applyPromptReplacement(
      start,
      end,
      `${start > 0 && !/\s/.test(current[start - 1]!) ? " " : ""}${links.join(" ")}${/^\s/.test(current.slice(end)) ? "" : " "}`,
    );
  };

  const appendThreadReferences = (
    dragged: ReadonlyArray<{ threadId: string; title: string }>,
    errorTitle: string,
    range?: { start: number; end: number },
  ) => {
    const current = promptRef.current;
    const remaining = range ? current.slice(0, range.start) + current.slice(range.end) : current;
    const existing = referencedThreadIds([remaining]);
    const candidates = dragged.filter(
      (item, index) =>
        item.threadId !== threadId &&
        !existing.includes(item.threadId) &&
        dragged.findIndex((other) => other.threadId === item.threadId) === index,
    );
    if (candidates.length === 0) {
      if (dragged.some((item) => item.threadId === threadId))
        toastManager.add({ type: "info", title: "A thread can't reference itself." });
      return;
    }
    const room = Math.max(0, THREAD_REFERENCE_MAX_PER_MESSAGE - existing.length);
    const accepted = candidates.slice(0, room);
    const state = useStore.getState();
    const links = accepted.map((item) =>
      formatThreadReference({
        threadId: item.threadId,
        title: selectThreadById(state, item.threadId as ThreadId)?.title ?? item.title,
        scheme: promptLinkScheme,
      }),
    );
    if (accepted.length > 0 && !appendComposerReferences(links, errorTitle, range)) return;
    if (accepted.length < candidates.length)
      toastManager.add({
        type: "warning",
        title: `Up to ${THREAD_REFERENCE_MAX_PER_MESSAGE} thread references per message.`,
      });
  };

  const onComposerFileMentionDropCapture = (event: React.DragEvent<HTMLDivElement>) => {
    if (hasThreadReferenceDrag(event.dataTransfer.types)) {
      claimFileTreeMentionDrag(event);
      dragDepthRef.current = 0;
      setIsDragOverComposer(false);
      const errorTitle = "Unable to add the thread reference to chat.";
      const dragged = readThreadReferenceDrag(event.dataTransfer);
      if (!dragged) {
        toastManager.add({ type: "error", title: errorTitle });
        return;
      }
      appendThreadReferences(dragged, errorTitle);
      return;
    }
    if (hasPullRequestReferenceDrag(event.dataTransfer.types)) {
      claimFileTreeMentionDrag(event);
      dragDepthRef.current = 0;
      setIsDragOverComposer(false);
      const reference = readPullRequestReferenceDrag(event.dataTransfer);
      appendComposerReferences(
        reference ? [reference] : [],
        "Unable to add the PR reference to chat.",
      );
      return;
    }
    if (!dataTransferHasFileTreeMention(event.dataTransfer.types)) return;
    const payload = readFileTreeDragMention(event.dataTransfer);
    claimFileTreeMentionDrag(event);
    dragDepthRef.current = 0;
    setIsDragOverComposer(false);

    const api = readNativeApi();
    const workspaceRoot = threadWorkspaceCwd(activeThread, activeProject) ?? null;
    if (!payload || !api || !activeProject || !workspaceRoot) {
      toastManager.add({ type: "error", title: "Unable to add the dragged file to chat." });
      return;
    }
    void authorizeFileTreeMention({
      api,
      payload,
      expectedProjectId: activeProject.id,
      expectedWorkspaceIdentity: workspaceIdentityForRoot(activeProject.id, workspaceRoot),
      workspaceRoot,
    })
      .then((relativePath) => {
        if (!composerFileMentionInserterRef.current(relativePath)) {
          throw new Error("The composer is not ready to accept input.");
        }
      })
      .catch((error) => {
        toastManager.add({
          type: "error",
          title: "Unable to add the dragged file to chat.",
          description: error instanceof Error ? error.message : "The file could not be authorized.",
        });
      });
  };

  const onComposerDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOverComposer(false);
    const { files, folders } = partitionDroppedAttachments(event.dataTransfer);
    if (folders.length) addComposerFileAttachments(folders);
    void addComposerImages(files);
    focusComposer();
  };

  // Confirmation happens in the revert popover. The trigger is disabled (with the
  // reason) while the agent runs or a send is pending; these checks only catch a
  // click that raced a state change, and say so rather than doing nothing.
  const onRevertUserMessage = useCallback(
    async (
      messageId: MessageId,
      restoreFiles = false,
      expectedLatestMessageId: MessageId | null = null,
    ) => {
      const api = readNativeApi();
      if (!api || !activeThread) return;
      const blockedReason = isRevertingCheckpoint
        ? "A revert is already in progress."
        : hasPendingTurnDispatch
          ? "Wait for the message to send, then try again."
          : isConnecting
            ? "Reconnecting to the server. Try again in a moment."
            : phase === "running"
              ? "Wait for the agent to finish, then try again."
              : null;
      if (blockedReason) {
        toastManager.add({
          type: "info",
          title: "Couldn't revert yet",
          description: blockedReason,
          data: { threadId: activeThread.id },
        });
        return;
      }
      const target = activeThread.messages.find((message) => message.id === messageId);
      if (!target || target.role !== "user") return;

      const threadIdForRevert = activeThread.id;
      const operationId = newCommandId();
      const impact = computeRevertImpact(activeThread.messages, messageId, turnDiffSummaryByTurnId);
      // Optimistic, so rows dim and sending pauses on click rather than after
      // the server's event arrives.
      rewindUi.markPending({
        operationId,
        threadId: threadIdForRevert,
        targetMessageId: messageId,
        restoreFiles,
        changedFileCount: impact?.changedFileCount,
        prompt: {
          text: target.text,
          attachments: (target.attachments ?? []).map((attachment) => ({
            id: attachment.id,
            name: attachment.name,
            type: attachment.type,
          })),
        },
        requestedAt: new Date().toISOString(),
      });
      setIsDispatchingRevert(true);
      try {
        // The tail the user saw when opening the confirmation, not the current one:
        // anything that arrived while they were deciding must reject the revert.
        const latestMessageId = expectedLatestMessageId ?? activeThread.messages.at(-1)?.id;
        await api.orchestration.dispatchCommand({
          type: "thread.conversation.revert",
          operationId,
          commandId: newCommandId(),
          threadId: threadIdForRevert,
          targetMessageId: messageId,
          restoreFiles,
          ...(latestMessageId ? { expectedLatestMessageId: latestMessageId } : {}),
          ...(activeThread.session?.capabilities
            ? { expectedSessionGeneration: activeThread.session.capabilities.generation }
            : {}),
          createdAt: new Date().toISOString(),
        });
      } catch (err) {
        rewindUi.clearPending(threadIdForRevert, operationId);
        toastManager.add({
          type: "error",
          title: "Couldn't revert",
          description: err instanceof Error ? err.message : "The revert was not started.",
          data: { threadId: threadIdForRevert },
        });
      } finally {
        setIsDispatchingRevert(false);
      }
    },
    [
      activeThread,
      hasPendingTurnDispatch,
      isConnecting,
      isRevertingCheckpoint,
      phase,
      turnDiffSummaryByTurnId,
    ],
  );

  const onCompactConversation = useStableCallback(async () => {
    const api = readNativeApi();
    if (!api || !activeThread) {
      return;
    }

    if (hasPendingTurnDispatch) {
      setThreadError(
        activeThread.id,
        "Resolve the pending send before compacting the conversation.",
      );
      return;
    }
    if (phase === "running" || isConnecting || isRevertingCheckpoint) {
      setThreadError(
        activeThread.id,
        "Interrupt the current turn before compacting the conversation.",
      );
      return;
    }

    setThreadError(activeThread.id, null);
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.compact.request",
        commandId: newCommandId(),
        threadId: activeThread.id,
        trigger: "manual",
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      setThreadError(
        activeThread.id,
        err instanceof Error ? err.message : "Failed to compact the conversation.",
      );
    }
  });

  /** Runs a goal command; resolves true once the provider admitted it. */
  const [nativeGoalRequestPending, setNativeGoalRequestPending] = useState(false);
  const nativeGoalRequestInFlight = useRef(false);
  const executeNativeGoalCommand = useCallback(
    async (command: NativeOperationCommand): Promise<boolean> => {
      const title =
        command.kind === "goalClear" ? "Goal could not be cleared" : "Goal could not start";
      const api = readNativeApi();
      const capabilities = activeThread?.session?.capabilities;
      if (!api?.nativeOperations || !activeThread || !capabilities) {
        toastManager.add({
          type: "error",
          title,
          description: "Goals are unavailable until the provider session is ready.",
        });
        return false;
      }
      if (nativeGoalRequestInFlight.current) return false;
      nativeGoalRequestInFlight.current = true;
      setNativeGoalRequestPending(true);
      try {
        const record = await api.nativeOperations.execute({
          threadId: activeThread.id,
          operationId: crypto.randomUUID(),
          generation: capabilities.generation,
          command,
        });
        if (["requested", "dispatched", "running", "completed"].includes(record.state)) {
          return true;
        }
        toastManager.add({ type: "error", title, description: record.error ?? record.state });
      } catch (cause) {
        toastManager.add({
          type: "error",
          title,
          description:
            cause instanceof Error ? cause.message : "Retry after the current operation settles.",
        });
      } finally {
        nativeGoalRequestInFlight.current = false;
        setNativeGoalRequestPending(false);
      }
      return false;
    },
    [activeThread],
  );
  const nativeGoalControls = useMemo<ComposerNativeGoalControls | null>(() => {
    const state = resolveNativeGoalMenuState({
      supported:
        activeThread?.session?.capabilities?.actions.some(
          (action) => action.action === "nativeGoals" && action.supported,
        ) === true,
      goal: nativeGoal,
      turnBusy: isWorking || isRevertingCheckpoint || hasPendingTurnDispatch,
      requestPending: nativeGoalRequestPending,
    });
    return state
      ? {
          ...state,
          onSet: (objective, tokenBudget) =>
            executeNativeGoalCommand({ kind: "goalSet", objective, tokenBudget }),
          onClear: async () => {
            await executeNativeGoalCommand({ kind: "goalClear" });
          },
        }
      : null;
  }, [
    activeThread?.session?.capabilities,
    executeNativeGoalCommand,
    hasPendingTurnDispatch,
    isRevertingCheckpoint,
    isWorking,
    nativeGoal,
    nativeGoalRequestPending,
  ]);

  const isLocalClearCommand = () =>
    promptRef.current.trim().toLowerCase() === "/clear" &&
    composerImages.length === 0 &&
    composerFilePaths.length === 0 &&
    composerTerminalContexts.length === 0;
  const isUsageLimitsCommand = (hasPendingQuestion: boolean) =>
    !hasPendingQuestion &&
    !sendInFlightRef.current &&
    !hasPendingTurnDispatch &&
    promptRef.current.trim() === "/usage-limits";
  const resolveStandaloneModeCommand = (
    prompt: string,
    imageCount: number,
    fileCount: number,
    terminalContextCount: number,
  ) =>
    imageCount === 0 && fileCount === 0 && terminalContextCount === 0
      ? parseStandaloneComposerSlashCommand(prompt)
      : null;
  const workspaceChoiceBlocksSend = () => {
    if (!isLocalDraftThread || !isDraftWorkspaceChoicePending(threadId)) return false;
    setThreadError(
      threadId,
      "The workspace is still being selected. Review it and send again when it is ready.",
    );
    return true;
  };

  const onSend = async (
    e?: { preventDefault: () => void },
    intent: SendIntent = "auto",
    onAdmittedCallback?: () => void,
  ): Promise<void> => {
    e?.preventDefault();
    if (threadDetailLoading) {
      toastManager.add({
        type: "info",
        title: "Messages are loading",
        description: "You can keep editing and send when the conversation is ready.",
      });
      return;
    }
    const activePendingProgress = readActivePendingQuestion()?.progress;
    const sideChatCommand = /^\/(?:side|btw)(?:\s+([\s\S]*))?$/i.exec(promptRef.current.trim());
    if (sideChatCommand && embedded) {
      // Its tab would open in this thread's own panel, which is not shown.
      toastManager.add({
        type: "info",
        title: "Start side chats from the main thread",
        description: "Make this thread the main one to open a side chat from it.",
      });
      return;
    }
    if (isLocalClearCommand()) {
      useFreshSessionStore.getState().arm(threadId);
      promptRef.current = "";
      setPrompt("");
      return;
    }
    const freshArm = useFreshSessionStore.getState().arms[threadId];
    const onAdmitted = () => {
      if (freshArm) useFreshSessionStore.getState().consume(threadId, freshArm);
      typingGuard.onSend();
      onAdmittedCallback?.();
    };
    if (wsInteractionBlocked) {
      toastManager.add({
        type: "info",
        title: "Waiting for connection",
        description: "Your draft is preserved. Send after synchronization finishes.",
      });
      return;
    }
    const api = readNativeApi();
    if (api && isUsageLimitsCommand(Boolean(activePendingProgress))) {
      try {
        const accounts = await api.usage.getAccounts({ refresh: "none" });
        toastManager.add({
          type: "info",
          title: "Usage limits",
          description: formatUsageLimits(accounts),
        });
        setPrompt("");
        promptRef.current = "";
        onAdmitted?.();
      } catch {
        toastManager.add({
          type: "error",
          title: "Usage limits are unavailable",
          description: "Retry when the server connection is ready.",
        });
      }
      return;
    }

    if (
      !api ||
      !activeThread ||
      isConnecting ||
      sendInFlightRef.current ||
      // The server rejects sends while a revert is open; keep the draft instead.
      (!sideChatCommand && (hasPendingTurnDispatch || isRevertingCheckpoint))
    ) {
      return;
    }
    if (pendingComposerImageImportCount > 0) {
      toastManager.add({
        type: "info",
        title: "Still preparing an image.",
        description: "Send once its thumbnail appears.",
      });
      return;
    }
    if (!sideChatCommand && activePendingProgress) {
      onAdvanceActivePendingUserInput();
      return;
    }
    if (!sideChatCommand && noProviderAvailable) return;
    if (
      /^\/aside(?:\s|$)/u.test(promptRef.current.trim()) &&
      activeThread.session?.provider === "codex" &&
      composerNativeSlashCommands.commands.some(
        (command) =>
          command.name === "aside" &&
          command.description === CODEX_NATIVE_ASIDE_COMMAND.description,
      )
    ) {
      const session = activeThread.session;
      const question = promptRef.current.trim().slice(6).trim();
      if (
        !question ||
        question.length > 8000 ||
        !api.nativeOperations ||
        !session.capabilities ||
        !shouldRunNativeAsideShortcut({
          prompt: promptRef.current,
          sessionProvider: session.provider,
          sessionInstanceId,
          selectedInstanceId: selectedProviderInstanceId,
          nativeAsideSupported: session.capabilities.actions.some(
            (action) => action.action === "nativeAside" && action.supported,
          ),
        })
      ) {
        toastManager.add({
          type: "error",
          title: "Aside unavailable",
          description: "Enter a question of 1–8000 characters in a Codex 0.166.0 session.",
        });
        return;
      }
      sendInFlightRef.current = true;
      try {
        const record = await api.nativeOperations.execute({
          threadId: activeThread.id,
          operationId: crypto.randomUUID(),
          generation: session.capabilities.generation,
          command: { kind: "aside", question },
        });
        if (["requested", "dispatched", "running", "completed"].includes(record.state)) {
          setPrompt("");
          promptRef.current = "";
          onAdmitted?.();
        } else
          toastManager.add({
            type: "error",
            title: "Aside requires attention",
            description: record.error ?? record.state,
          });
      } catch (cause) {
        toastManager.add({
          type: "error",
          title: "Aside could not start",
          description: cause instanceof Error ? cause.message : String(cause),
        });
      } finally {
        sendInFlightRef.current = false;
      }
      return;
    }
    if (
      api.nativeOperations &&
      activeThread.session?.capabilities &&
      shouldRunNativeReviewShortcut({
        prompt: promptRef.current,
        sessionProvider: activeThread.session.provider,
        sessionInstanceId,
        selectedInstanceId: selectedProviderInstanceId,
        nativeReviewSupported: activeThread.session.capabilities.actions.some(
          (action) => action.action === "nativeReview" && action.supported,
        ),
      })
    ) {
      const argument = promptRef.current.trim().slice(7).trim();
      sendInFlightRef.current = true;
      try {
        const record = await api.nativeOperations.execute({
          threadId: activeThread.id,
          operationId: crypto.randomUUID(),
          generation: activeThread.session.capabilities.generation,
          command: {
            kind: "review",
            target: parseNativeReviewTarget(argument),
          },
        });
        if (["requested", "dispatched", "running", "completed"].includes(record.state)) {
          setPrompt("");
          promptRef.current = "";
          onAdmitted?.();
        } else
          toastManager.add({
            type: "error",
            title: "Review requires attention",
            description: record.error ?? record.state,
          });
      } catch (cause) {
        toastManager.add({
          type: "error",
          title: "Review could not start",
          description:
            cause instanceof Error ? cause.message : "Retry after the current operation settles.",
        });
      } finally {
        sendInFlightRef.current = false;
      }
      return;
    }
    const promptForSend = promptRef.current;
    const pendingSideQuestion = sideChatCommand ? activePendingProgress?.activeQuestion : undefined;
    const replyToForSend = pendingSideQuestion
      ? null
      : (useComposerDraftStore.getState().draftsByThreadId[threadId]?.replyTo ?? null);
    const composerImagesSnapshot = pendingSideQuestion ? [] : [...composerImages];
    const composerFilePathsSnapshotBeforePreflight = pendingSideQuestion
      ? []
      : [...composerFilePaths];
    const composerTerminalContextsSnapshotBeforePreflight = pendingSideQuestion
      ? []
      : [...composerTerminalContexts];
    const {
      trimmedPrompt: trimmed,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      expiredTerminalContextCount,
      hasSendableContent,
    } = deriveComposerSendState({
      prompt: promptForSend,
      imageCount: composerImagesSnapshot.length,
      filePathCount: composerFilePathsSnapshotBeforePreflight.length,
      terminalContexts: composerTerminalContextsSnapshotBeforePreflight,
    });
    if (!sideChatCommand && !freshArm && showPlanFollowUpPrompt && activeProposedPlan) {
      const followUp = resolvePlanFollowUpSubmission({
        draftText: trimmed,
        planMarkdown: activeProposedPlan.planMarkdown,
      });
      if (planImplementationManagedByWorkflow && followUp.interactionMode === "default") {
        if (canImplementMergeFromChat) {
          setWorkflowImplementDialogOpen(true);
        }
        return;
      }
      await onSubmitPlanFollowUp({
        text: followUp.text,
        interactionMode: followUp.interactionMode,
        onAdmitted,
      });
      return;
    }
    const standaloneSlashCommand = resolveStandaloneModeCommand(
      trimmed,
      composerImagesSnapshot.length,
      composerFilePathsSnapshotBeforePreflight.length,
      sendableComposerTerminalContexts.length,
    );
    if (standaloneSlashCommand) {
      await handleInteractionModeChange(standaloneSlashCommand);
      promptRef.current = "";
      clearComposerDraftContent(activeThread.id);
      setComposerHighlightedItemId(null);
      setComposerCursor(0);
      setComposerTrigger(null);
      return;
    }
    if (!hasSendableContent && !replyToForSend) {
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "empty",
        );
        toastManager.add({
          type: "warning",
          title: toastCopy.title,
          description: toastCopy.description,
        });
      }
      return;
    }
    if (!activeProject) return;
    let sendLimits;
    try {
      sendLimits = getServerSendLimits();
    } catch (error) {
      setThreadError(activeThread.id, error instanceof Error ? error.message : String(error));
      return;
    }
    const attachmentIssue = composerAttachmentStatus(
      composerImagesSnapshot,
      selectedProvider,
    ).error;
    if (attachmentIssue) {
      setThreadError(activeThread.id, attachmentIssue);
      return;
    }
    if (workspaceChoiceBlocksSend()) return;
    const readDraftWorkspace = () =>
      useComposerDraftStore.getState().getDraftThread(activeThread.id);
    const workspaceBeforePreflight = isLocalDraftThread ? readDraftWorkspace() : null;
    const draftWorkspaceChanged = () => {
      if (!workspaceBeforePreflight) return false;
      const current = readDraftWorkspace();
      return (
        !current ||
        current.envMode !== workspaceBeforePreflight.envMode ||
        current.worktreePath !== workspaceBeforePreflight.worktreePath ||
        current.plainWorktreeOptIn !== workspaceBeforePreflight.plainWorktreeOptIn
      );
    };
    const reportDraftChanged = () => {
      sendInFlightRef.current = false;
      setThreadError(
        activeThread.id,
        "Draft changed while preparing this message. Review it and send again.",
      );
    };
    sendInFlightRef.current = true;
    const mentionsForSend = [
      ...(pendingSideQuestion
        ? (activePendingProgress?.activeDraft?.mentions ?? [])
        : composerMentionsRef.current),
    ];
    const mentionedPaths = collectComposerMentionPaths(promptForSend, mentionsForSend);
    if (mentionedPaths.length > 0) {
      try {
        const mentionRoot = threadWorkspaceCwd(activeThread, activeProject);
        if (!mentionRoot) throw new Error("This thread's folder is not ready yet.");
        await authorizeComposerMentionPaths({
          api,
          workspaceRoot: mentionRoot,
          relativePaths: mentionedPaths,
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: "A mentioned workspace path is no longer available.",
          description: error instanceof Error ? error.message : "Re-add the path and try again.",
        });
        sendInFlightRef.current = false;
        return;
      }
    }
    // Chosen MCP resources are read now, so the message carries their current contents.
    // Side chats never carry resource context, so they skip the read (and its failures).
    let mcpResourceParts: McpResourceContextPart[] = [];
    const mcpResourceReferences = sideChatCommand ? [] : uniqueMcpResourceReferences(promptForSend);
    if (mcpResourceReferences.length > 0) {
      try {
        const reads = await Promise.all(
          mcpResourceReferences.map(async (reference) =>
            mcpResourceTextParts(
              reference.serverName,
              await api.mcp.readComposerResource({
                threadId: activeThread.id,
                serverName: reference.serverName,
                uri: reference.uri,
              }),
            ),
          ),
        );
        mcpResourceParts = fitMcpResourceContext(
          reads.flatMap((read) => read.parts),
          MCP_COMPOSER_RESOURCE_TEXT_BYTES,
        );
        const omitted = reads.reduce((total, read) => total + read.omitted, 0);
        if (omitted > 0)
          toastManager.add({
            type: "warning",
            title: `Left out ${omitted === 1 ? "one binary part" : `${omitted} binary parts`} of the MCP resources`,
            description:
              "Only text is added to the message. Choose an image resource to attach it.",
          });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: "An MCP resource could not be read.",
          description: error instanceof Error ? error.message : "Try sending again.",
        });
        sendInFlightRef.current = false;
        return;
      }
    }
    const threadIdForSend = activeThread.id;
    if (workspaceChoiceBlocksSend()) {
      sendInFlightRef.current = false;
      return;
    }
    if (draftWorkspaceChanged()) {
      reportDraftChanged();
      return;
    }
    const isFirstMessage = !isServerThread || activeThread.messages.length === 0;
    let worktreeRequested = !sideChatCommand && isFirstMessage && envMode === "worktree";
    let worktreeBaseBranch =
      activeThread.branch ??
      (isLocalDraftThread
        ? (branchesQuery.data?.branches.find((branch) => branch.current)?.name ?? null)
        : null);
    if (
      worktreeRequested &&
      isLocalDraftThread &&
      !plainWorktreeOptIn &&
      !activeThread.worktreePath &&
      branchesQuery.data === undefined
    ) {
      // A plain folder ignores the default. Resolve its Git status even on an early send.
      const draftBeforeRead = useComposerDraftStore.getState().draftsByThreadId[threadIdForSend];
      const { data } = await branchesQuery.refetch({ cancelRefetch: false });
      const drafts = useComposerDraftStore.getState();
      const draftNow = drafts.getDraftThread(threadIdForSend);
      if (!isMountedRef.current || router.state.location.pathname !== composerRoutePath) {
        sendInFlightRef.current = false;
        return;
      }
      if (
        !draftNow ||
        draftWorkspaceChanged() ||
        isDraftWorkspaceChoicePending(threadIdForSend) ||
        drafts.draftsByThreadId[threadIdForSend] !== draftBeforeRead
      ) {
        reportDraftChanged();
        return;
      }
      if (data?.isRepo === false && !data.worktreeMissing) worktreeRequested = false;
      worktreeBaseBranch =
        draftNow.branch ?? data?.branches.find((branch) => branch.current)?.name ?? null;
    }
    // Always request worktree preparation on the first send in worktree mode,
    // even if the client cache shows a non-null `worktreePath`. The client
    // cache can be stale after preload/restore, and the server has the
    // authoritative state — it will skip worktree creation idempotently when
    // the thread's read-model already has a worktree. Previously we only
    // requested preparation when `!activeThread.worktreePath`, which meant a
    // stale cached value silently skipped worktree creation and caused the
    // agent to run in the project root (main branch).
    const baseBranchForWorktree = worktreeRequested
      ? plainWorktreeDraft
        ? plainWorktreeBase.trim() || "HEAD"
        : worktreeBaseBranch
      : null;

    // In worktree mode, require an explicit base branch so we don't silently
    // fall back to local execution when branch selection is missing.
    const shouldCreateWorktree = worktreeRequested;
    // setThreadError, not the store setter: these fire before a draft has a
    // server thread, and the store drops errors for threads it does not know.
    if (shouldCreateWorktree && plainWorktreePending) {
      setThreadError(
        threadIdForSend,
        worktreeRepositoriesQuery.isError
          ? "This folder's repositories could not be listed. Pick Project folder in the workspace picker, or try again later."
          : "Still finding this folder's repositories. Try again in a moment.",
      );
      sendInFlightRef.current = false;
      return;
    }
    if (shouldCreateWorktree && !baseBranchForWorktree) {
      setThreadError(
        threadIdForSend,
        // Until branches load, a non-git folder still shows the thread default.
        branchesQuery.isLoading
          ? "Still loading this project's workspace. Try again in a moment."
          : "Select a base branch before sending in New worktree mode.",
      );
      sendInFlightRef.current = false;
      return;
    }
    // The server rejects an empty group; say so before anything is dispatched.
    if (shouldCreateWorktree && plainWorktreeDraft && plainWorktreeSelection.length === 0) {
      setThreadError(threadIdForSend, "Select at least one repository for the new worktree.");
      sendInFlightRef.current = false;
      return;
    }

    const preparingWorktree = Boolean(baseBranchForWorktree);

    const normalizeAbsolutePathForComparison = createCachedAbsolutePathComparisonNormalizer(
      normalizeLocalPath(environmentId),
    );
    const { filePaths: composerFilePathsSnapshot, invalidPathCount: invalidComposerFilePathCount } =
      sanitizeAttachedFileReferencePaths({
        filePaths: composerFilePathsSnapshotBeforePreflight,
        workspaceRoots: threadAttachmentWorkspaceRoots(activeThread, activeProject),
        normalizeAbsolutePathForComparison,
      });
    if (invalidComposerFilePathCount > 0) {
      toastManager.add({
        type: "error",
        title: "Remove or reattach invalid file attachments before sending.",
      });
      sendInFlightRef.current = false;
      return;
    }
    const sendableTerminalContextIds = new Set(
      sendableComposerTerminalContexts.map((context) => context.id),
    );
    const composerTerminalContextsSnapshot = composerTerminalContextsSnapshotBeforePreflight.filter(
      (context) => sendableTerminalContextIds.has(context.id),
    );
    const rollback: PendingTurnDispatchRollback = {
      replyTo: replyToForSend,
      prompt: promptForSend,
      mentions: mentionsForSend,
      images: composerImagesSnapshot.map(cloneComposerImageForRetry),
      filePaths: composerFilePathsSnapshot,
      terminalContexts: composerTerminalContextsSnapshot,
      interactionMode,
    };
    const { text: rewrittenPromptForSend, skillCall } =
      rewriteComposerRuntimeSkillInvocationForSend({
        text: promptForSend,
        provider: selectedProvider,
        runtimeSlashCommands: composerNativeSlashCommands.commands,
        projectSkills: activeProject?.skills,
        providerSkills: selectedProviderSnapshot?.skills,
      });
    const attachedFilesReserve =
      appendAttachedFilesToPrompt("", composerFilePathsSnapshot).length +
      (composerFilePathsSnapshot.length > 0 ? 2 : 0);
    // Resource text gets what the rest of the message leaves, so a large resource is
    // cut with a note instead of blocking the send.
    const mcpResourceContext = (() => {
      if (sideChatCommand || mcpResourceParts.length === 0) return "";
      const rest = appendTerminalContextsToPrompt(
        rewrittenPromptForSend,
        composerTerminalContextsSnapshot,
        Number.MAX_SAFE_INTEGER,
      );
      const replyReserve = replyToForSend
        ? serializeAssistantResponseContext(replyToForSend).length + 2
        : 0;
      return formatMcpResourceContext(
        mcpResourceParts,
        getMessageTextMaxChars(rest, sendLimits.maxInputChars) -
          rest.length -
          2 -
          attachedFilesReserve -
          replyReserve,
      );
    })();
    // Rewrite provider-specific runtime skill syntax before any send-time
    // context helpers append extra text ahead of the user's leading token.
    const messageTextWithContexts = appendTerminalContextsToPrompt(
      sideChatCommand
        ? (sideChatCommand[1] ?? "")
        : mcpResourceContext
          ? `${rewrittenPromptForSend.trim()}\n\n${mcpResourceContext}`
          : rewrittenPromptForSend,
      composerTerminalContextsSnapshot,
      sendLimits.maxInputChars - attachedFilesReserve,
    );
    const messageTextForSend = appendAttachedFilesToPrompt(
      messageTextWithContexts,
      composerFilePathsSnapshot,
    );
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText =
      [replyToForSend ? serializeAssistantResponseContext(replyToForSend) : "", messageTextForSend]
        .filter(Boolean)
        .join("\n\n") || IMAGE_ONLY_BOOTSTRAP_PROMPT;
    const inputLengthIssue =
      getMessageTextLengthIssue(outgoingMessageText, sendLimits.maxInputChars) ??
      getThreadReferenceLimitIssue(outgoingMessageText);
    if (inputLengthIssue) {
      setThreadError(threadIdForSend, inputLengthIssue.message);
      sendInFlightRef.current = false;
      return;
    }
    const titleSourceText =
      trimmed.length > 0
        ? trimmed
        : composerFilePathsSnapshot[0]
          ? basenameOfPath(composerFilePathsSnapshot[0])
          : trimmed;
    const prepareAttachments = (ownerId: ThreadId) =>
      Promise.all(
        composerImagesSnapshot.map(async (image) => {
          const uploadId = await ensureComposerUpload(ownerId, image);
          const saved = await api.attachments.getUploads({
            threadId: ownerId,
            uploadIds: [uploadId],
          });
          if (!saved[0])
            throw new Error(`${image.name} expired. Remove it and re-attach the file.`);
          return { type: "upload" as const, uploadId };
        }),
      );
    const optimisticAttachments = composerImagesSnapshot.map((image) => ({
      type: image.type,
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      ...(attachmentSources.get(image.file) ? { source: attachmentSources.get(image.file) } : {}),
      previewUrl: image.previewUrl,
      ...(image.uploadId ? {} : { sourceBlob: image.file }),
    }));
    setThreadError(threadIdForSend, null);
    if (expiredTerminalContextCount > 0) {
      const toastCopy = buildExpiredTerminalContextToastCopy(
        expiredTerminalContextCount,
        "omitted",
      );
      toastManager.add({
        type: "warning",
        title: toastCopy.title,
        description: toastCopy.description,
      });
    }
    const composerStillMatchesCapturedDraft = () =>
      (useComposerDraftStore.getState().draftsByThreadId[threadId]?.replyTo ?? null) ===
        replyToForSend &&
      promptRef.current === promptForSend &&
      composerMentionsEqual(composerMentionsRef.current, mentionsForSend) &&
      composerImagesRef.current.length === composerImagesSnapshot.length &&
      composerImagesRef.current.every(
        (image, index) => image.id === composerImagesSnapshot[index]?.id,
      ) &&
      composerFilePathsRef.current.length === composerFilePathsSnapshotBeforePreflight.length &&
      composerFilePathsRef.current.every(
        (filePath, index) => filePath === composerFilePathsSnapshotBeforePreflight[index],
      ) &&
      composerTerminalContextsRef.current.length ===
        composerTerminalContextsSnapshotBeforePreflight.length &&
      composerTerminalContextsRef.current.every(
        (context, index) =>
          context.id === composerTerminalContextsSnapshotBeforePreflight[index]?.id,
      );
    const clearCapturedDraft = () => {
      if (!composerStillMatchesCapturedDraft()) return;
      promptRef.current = "";
      clearComposerDraftContent(threadIdForSend);
      setComposerHighlightedItemId(null);
      setComposerCursor(0);
      setComposerTrigger(null);
    };
    if (sideChatCommand) {
      try {
        const draftKey = JSON.stringify([
          promptForSend,
          outgoingMessageText,
          composerImagesSnapshot.map(({ id }) => id),
        ]);
        const retry = sideChatRetryRef.current;
        const retryChild =
          retry?.parentId === threadIdForSend &&
          retry.draftKey === draftKey &&
          selectThreadRightPanelState(
            useRightPanelStore.getState().byThreadId,
            threadIdForSend,
          ).surfaces.some((surface) => surface.id === `side:${retry.childId}`)
            ? useStore
                .getState()
                .threads.find(
                  (thread) =>
                    thread.id === retry.childId &&
                    thread.sideChatOf === threadIdForSend &&
                    thread.messages.length === 0 &&
                    !thread.latestTurn,
                )
            : undefined;
        sideChatRetryRef.current = null;
        if (retry?.parentId === threadIdForSend && retry.draftKey === draftKey && !retryChild) {
          throw new Error(
            "The previous side chat is no longer empty or available. Check it before sending again.",
          );
        }
        const childId = retryChild?.id ?? (await openNewSideChat(threadIdForSend));
        sideChatRetryRef.current = { parentId: threadIdForSend, childId, draftKey };
        if (
          sideChatCommand[1]?.trim() ||
          messageTextForSend ||
          replyToForSend ||
          composerImagesSnapshot.length
        ) {
          const child = useStore.getState().threads.find((thread) => thread.id === childId);
          if (!child) throw new Error("The side chat is no longer available.");
          await sendThreadReply({
            thread: child,
            text: outgoingMessageText,
            attachments: await prepareAttachments(childId),
          });
        }
        sideChatRetryRef.current = null;
        if (pendingSideQuestion) {
          if (promptRef.current === promptForSend)
            onChangeActivePendingUserInputCustomAnswer(pendingSideQuestion.id, "", 0, 0, false, []);
        } else {
          clearCapturedDraft();
        }
        onAdmittedCallback?.();
      } catch (cause) {
        toastManager.add({
          type: "error",
          title: "Side chat could not start",
          description: cause instanceof Error ? cause.message : String(cause),
        });
      } finally {
        sendInFlightRef.current = false;
      }
      return;
    }
    const turnAttachmentsPromise = prepareAttachments(threadIdForSend);
    if (isLocalDraftThread) {
      setDraftThreadContext(threadIdForSend, { promoting: true });
    }
    clearCapturedDraft();

    if (fanOutModels.length > 1 && isLocalDraftThread) {
      try {
        await sendToFanOutModels({
          api,
          draftThreadId: threadIdForSend,
          projectId: activeProject.id,
          projectCwd: activeProject.cwd,
          projectModel: activeProject.model,
          projectScripts: activeProject.scripts,
          baseBranch: baseBranchForWorktree ?? activeThread.branch,
          createdAt: activeThread.createdAt,
          images: composerImagesSnapshot,
          text: outgoingMessageText,
          ...(skillCall !== undefined ? { skillCall } : {}),
          titleSourceText,
          messageCreatedAt,
          rollback,
        });
      } finally {
        setDraftThreadContext(threadIdForSend, { promoting: false });
        sendInFlightRef.current = false;
      }
      return;
    }

    const restoreDraftAfterFailure = (
      message: string,
      failureRollback: PendingTurnDispatchRollback,
      error?: unknown,
    ) => {
      removeOptimisticMessage(messageIdForSend);
      const liveDraft = useComposerDraftStore.getState().draftsByThreadId[threadIdForSend];
      if (
        (!liveDraft || !hasSendableComposerDraftContent(liveDraft)) &&
        composerMatchesClearedState()
      ) {
        restoreComposerRollback(failureRollback);
      }
      if (isLocalDraftThread) {
        // The draft (possibly rekeyed) keeps the error, so recovery notices such as
        // "Send in Local" can offer a fix; the toast alone leaves nothing to act on.
        const retryThreadId = restoreFailedBootstrapDraft(threadIdForSend, message, error);
        setThreadError(retryThreadId, message);
      } else toastManager.add({ type: "error", title: message });
    };

    try {
      const bootstrap = buildFirstSendBootstrap({
        repositoryPaths: worktreeRepositoryPaths,
        worktreeBranchName:
          useComposerDraftStore.getState().getDraftThread(threadIdForSend)?.worktreeBranchName ??
          null,
        runSetupScript:
          useComposerDraftStore.getState().getDraftThread(threadIdForSend)?.runSetupScript ?? null,
        sharedFilesystemConfirmed:
          useComposerDraftStore.getState().getDraftThread(threadIdForSend)
            ?.sharedFilesystemConfirmed ?? false,
        isLocalDraftThread,
        projectId: activeProject.id,
        projectCwd: activeProject.cwd,
        projectModel: activeProject.model,
        projectScripts: activeProject.scripts,
        selectedModel,
        selectedModelSelection: selectedModelSelectionForDispatch,
        runtimeMode,
        interactionMode,
        thread: {
          branch: activeThread.branch,
          worktreePath: activeThread.worktreePath,
          createdAt: activeThread.createdAt,
        },
        baseBranchForWorktree,
      });

      const turnAttachments = await turnAttachmentsPromise;
      const command: PendingTurnStartCommand = {
        type: "thread.turn.start",
        ...(freshArm ? { freshContext: true } : {}),
        commandId: newCommandId(),
        threadId: threadIdForSend,
        message: {
          messageId: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          ...(skillCall !== undefined ? { skillCall } : {}),
          attachments: turnAttachments,
        },
        model: selectedModel || undefined,
        modelSelection: selectedModelSelectionForDispatch,
        titleGenerationModel: selectedThreadTitleModel,
        titleGenerationModelSelection: selectedThreadTitleModelSelection,
        titleSourceText,
        ...(selectedModelOptionsForDispatch
          ? { modelOptions: selectedModelOptionsForDispatch }
          : {}),
        ...(providerOptionsForDispatch ? { providerOptions: providerOptionsForDispatch } : {}),
        provider: selectedProvider,
        assistantDeliveryMode: projectSettings.enableAssistantStreaming ? "streaming" : "buffered",
        runtimeMode,
        interactionMode,
        ...(bootstrap ? { bootstrap } : {}),
        createdAt: messageCreatedAt,
      };
      const localDispatch = createLocalDispatchSnapshot(activeThread, { preparingWorktree });
      const addOptimisticTimelineMessage = () => {
        setOptimisticUserMessages((existing) => [
          ...existing.filter((message) => message.id !== messageIdForSend),
          {
            id: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            ...(skillCall !== undefined ? { skillCall } : {}),
            ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
            createdAt: messageCreatedAt,
            streaming: false,
            sending: true,
          },
        ]);
      };
      // A first send creates its thread inside the submit request, so its bubble
      // is shown right away instead of waiting for the admission result.
      if (bootstrap) {
        addOptimisticTimelineMessage();
        followNewTurn();
      }
      await dispatchPendingTurnStartCommand({
        api,
        command,
        rollback,
        preparingWorktree,
        localDispatch,
        failureMessage: "Failed to send message.",
        intent,
        interruptActiveForSendNow: intent === "send-now" && phase === "running",
        onNonTransportFailure: restoreDraftAfterFailure,
        onStarted: (disposition) => {
          // Add the timeline bubble only after durable admission reports that
          // this turn actually started. Queued turns belong in the queue panel.
          if (!bootstrap) {
            addOptimisticTimelineMessage();
            if (disposition === "started") followNewTurn();
          }
          onAdmitted?.();
        },
        onQueued: () => {
          onAdmitted?.();
          if (bootstrap) {
            // The worktree is being prepared in the background; the queued
            // message shows in the queue panel next to the setup card.
            removeOptimisticMessage(messageIdForSend);
            return;
          }
          toastManager.add({ type: "success", title: "Turn added to the queue." });
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to send message.";
      restoreDraftAfterFailure(message, rollback, error);
    } finally {
      sendInFlightRef.current = false;
    }
  };
  const sendLatest = useStableCallback(onSend);
  const submitComposer = useStableCallback((...args: Parameters<typeof onSend>) => {
    if (
      isLocalClearCommand() ||
      isUsageLimitsCommand(Boolean(readActivePendingQuestion()?.progress))
    )
      return onSend(...args);
    const pending =
      isLocalDraftThread && !wsInteractionBlocked
        ? readPendingWorkspaceDefault(threadId)
        : undefined;
    if (!pending) return onSend(...args);
    if (
      composerImages.length === 0 &&
      composerFilePaths.length === 0 &&
      (!showPlanFollowUpPrompt ||
        !activeProposedPlan ||
        useFreshSessionStore.getState().arms[threadId])
    ) {
      const { trimmedPrompt, sendableTerminalContexts } = deriveComposerSendState({
        prompt: promptRef.current,
        imageCount: 0,
        filePathCount: 0,
        terminalContexts: composerTerminalContexts,
      });
      if (resolveStandaloneModeCommand(trimmedPrompt, 0, 0, sendableTerminalContexts.length))
        return onSend(...args);
    }
    args[0]?.preventDefault();
    if (sendInFlightRef.current) return Promise.resolve();
    const readContent = () => {
      const draft = useComposerDraftStore.getState().draftsByThreadId[threadId];
      return [
        promptRef.current,
        draft?.prompt,
        draft?.mentions,
        draft?.replyTo,
        draft?.images,
        draft?.persistedAttachments,
        draft?.filePaths,
        draft?.terminalContexts,
      ];
    };
    const content = readContent();
    const readWorkspaceMode = () =>
      useComposerDraftStore.getState().getDraftThread(threadId)?.envMode;
    const workspaceMode = readWorkspaceMode();
    return (async () => {
      sendInFlightRef.current = true;
      let ready: boolean;
      try {
        ready = await waitForWorkspaceDefault(pending);
      } finally {
        sendInFlightRef.current = false;
      }
      if (!isMountedRef.current || router.state.location.pathname !== composerRoutePath) return;
      if (!ready) {
        setThreadError(
          threadId,
          "The project workspace default could not be applied. Review the workspace and send again.",
        );
        return;
      }
      if (readContent().some((value, index) => !Object.is(value, content[index]))) {
        setThreadError(
          threadId,
          "Draft changed while preparing this message. Review it and send again.",
        );
        return;
      }
      if (workspaceMode === "worktree" && readWorkspaceMode() === "local") {
        setThreadError(
          threadId,
          "The project default changed to the local checkout. Review the workspace and send again.",
        );
        return;
      }
      return sendLatest(undefined, args[1], args[2]);
    })();
  });
  onSendRef.current = submitComposer;

  const onInterrupt = useStableCallback(async () => {
    const api = readNativeApi();
    if (!api || !activeThread) return;
    await api.orchestration.dispatchCommand({
      type: "thread.turn.interrupt",
      commandId: newCommandId(),
      threadId: activeThread.id,
      createdAt: new Date().toISOString(),
    });
  });

  const onRespondToApproval = useCallback(
    async (requestId: ApprovalRequestId, decision: ProviderApprovalDecision) => {
      if (!readNativeApi() || !activeThreadId) return;

      setRespondingRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      await respondToApproval({ threadId: activeThreadId, requestId, decision }).catch(
        (err: unknown) => {
          setStoreThreadError(
            activeThreadId,
            err instanceof Error ? err.message : "Failed to submit approval decision.",
          );
        },
      );
      setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
    },
    [activeThreadId, setStoreThreadError],
  );

  const [focusedApprovalIds] = useState(() => new Set<string>());
  const timelineApprovalActions = useMemo(
    () => ({ respondingRequestIds, onRespondToApproval, focusedRequestIds: focusedApprovalIds }),
    [respondingRequestIds, onRespondToApproval, focusedApprovalIds],
  );
  const onRespondToUserInput = useCallback(
    async (requestId: ApprovalRequestId, answers: Record<string, unknown>, dismissed = false) => {
      const api = readNativeApi();
      if (!api || !activeThreadId) return;

      setRespondingUserInputRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      await api.orchestration
        .dispatchCommand({
          type: dismissed ? "thread.user-input.dismiss" : "thread.user-input.respond",
          commandId: newCommandId(),
          threadId: activeThreadId,
          requestId,
          answers,
          attachments: (answerAttachments[requestId] ?? []).map((attachment) => ({
            type: "upload" as const,
            uploadId: attachment.uploadId,
          })),
          createdAt: new Date().toISOString(),
        })
        .then(async () => {
          if (dismissed && answerAttachments[requestId]?.length)
            await api.attachments.releaseUploads({
              threadId: activeThreadId,
              uploadIds: answerAttachments[requestId]!.map((attachment) => attachment.uploadId),
            });
          setAnswerAttachments((current) => {
            const next = { ...current };
            delete next[requestId];
            return next;
          });
        })
        .catch((err: unknown) => {
          setStoreThreadError(
            activeThreadId,
            err instanceof Error ? err.message : "Failed to submit user input.",
          );
        });
      setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
    },
    [activeThreadId, setStoreThreadError, answerAttachments],
  );

  const setActivePendingUserInputQuestionIndex = useCallback(
    (nextQuestionIndex: number) => {
      if (!activePendingUserInput) {
        return;
      }
      setPendingUserInputQuestionIndexByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: nextQuestionIndex,
      }));
    },
    [activePendingUserInput, setPendingUserInputQuestionIndexByRequestId],
  );

  const onSelectActivePendingUserInputOption = useStableCallback(
    (questionId: string, optionLabel: string) => {
      if (!activePendingUserInput) {
        return;
      }
      const displaced =
        usePendingUserInputDraftStore.getState().answersByThreadId[threadId]?.[
          activePendingUserInput.requestId
        ]?.[questionId]?.customAnswer;
      const currentPrompt =
        useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt ?? "";
      const nextPrompt = carryDisplacedCustomAnswerIntoPrompt(currentPrompt, displaced);
      if (nextPrompt !== currentPrompt) setComposerDraftPrompt(threadId, nextPrompt);
      setPendingUserInputAnswersByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: {
          ...existing[activePendingUserInput.requestId],
          [questionId]: {
            selectedOptionLabels: [optionLabel],
            customAnswer: "",
          },
        },
      }));
      promptRef.current = "";
      setComposerTrigger(null);
    },
  );

  const onToggleActivePendingUserInputOption = useStableCallback(
    (questionId: string, optionLabel: string) => {
      if (!activePendingUserInput) {
        return;
      }
      const displaced =
        usePendingUserInputDraftStore.getState().answersByThreadId[threadId]?.[
          activePendingUserInput.requestId
        ]?.[questionId]?.customAnswer;
      const currentPrompt =
        useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt ?? "";
      const nextPrompt = carryDisplacedCustomAnswerIntoPrompt(currentPrompt, displaced);
      if (nextPrompt !== currentPrompt) setComposerDraftPrompt(threadId, nextPrompt);
      setPendingUserInputAnswersByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: {
          ...existing[activePendingUserInput.requestId],
          [questionId]: togglePendingUserInputOption(
            existing[activePendingUserInput.requestId]?.[questionId],
            optionLabel,
          ),
        },
      }));
      promptRef.current = "";
      setComposerTrigger(null);
    },
  );

  const onChangeActivePendingUserInputCustomAnswer = useCallback(
    (
      questionId: string,
      value: string,
      _nextCursor: number,
      expandedCursor: number,
      cursorAdjacentToMention: boolean,
      mentions: readonly ComposerMention[],
    ) => {
      if (!activePendingUserInput) {
        return;
      }
      promptRef.current = value;
      setPendingUserInputAnswersByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: {
          ...existing[activePendingUserInput.requestId],
          [questionId]: setPendingUserInputCustomAnswer(
            existing[activePendingUserInput.requestId]?.[questionId],
            value,
            mentions,
          ),
        },
      }));
      setComposerTrigger(
        cursorAdjacentToMention ? null : detectComposerTrigger(value, expandedCursor),
      );
    },
    [activePendingUserInput, setPendingUserInputAnswersByRequestId],
  );

  const onAdvanceActivePendingUserInput = () => {
    const pending = readActivePendingQuestion();
    if (activePendingIsResponding || !activePendingUserInput || !pending) {
      return;
    }
    const { progress: activePendingProgress } = pending;
    if (/^\/(?:side|btw)(?:\s|$)/i.test(promptRef.current.trim())) {
      void submitComposer();
      return;
    }
    if (activePendingProgress.isLastQuestion) {
      if (wsInteractionBlocked || isConnecting || threadDetailLoading) return;
      const activePendingResolvedAnswers = buildPendingUserInputAnswers(
        activePendingUserInput.questions,
        pending.answers,
      );
      if (activePendingResolvedAnswers) {
        void onRespondToUserInput(activePendingUserInput.requestId, activePendingResolvedAnswers);
      }
      return;
    }
    if (!activePendingProgress.canAdvance) return;
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  };
  const advancePendingQuestion = useStableCallback(onAdvanceActivePendingUserInput);

  const onPreviousActivePendingUserInputQuestion = useStableCallback(() => {
    const activePendingProgress = readActivePendingQuestion()?.progress;
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  });

  const onSubmitPlanFollowUp = async ({
    text,
    interactionMode: nextInteractionMode,
    onAdmitted,
  }: {
    text: string;
    interactionMode: "default" | "plan";
    onAdmitted?: () => void;
  }) => {
    const api = readNativeApi();
    if (
      noProviderAvailable ||
      !api ||
      !activeThread ||
      !isServerThread ||
      hasPendingTurnDispatch ||
      isConnecting ||
      sendInFlightRef.current
    ) {
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }

    const threadIdForSend = activeThread.id;
    const replyTo = useComposerDraftStore.getState().draftsByThreadId[threadId]?.replyTo ?? null;
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const { text: rewrittenText, skillCall } = rewriteComposerRuntimeSkillInvocationForSend({
      text: trimmed,
      provider: selectedProvider,
      runtimeSlashCommands: composerNativeSlashCommands.commands,
      projectSkills: activeProject?.skills,
      providerSkills: selectedProviderSnapshot?.skills,
    });
    const outgoingMessageText = [
      replyTo ? serializeAssistantResponseContext(replyTo) : "",
      rewrittenText,
    ]
      .filter(Boolean)
      .join("\n\n");
    const inputLengthIssue =
      getMessageTextLengthIssue(outgoingMessageText, getServerSendLimits().maxInputChars) ??
      getThreadReferenceLimitIssue(outgoingMessageText);
    if (inputLengthIssue) {
      setThreadError(threadIdForSend, inputLengthIssue.message);
      return;
    }
    const rollback: PendingTurnDispatchRollback = {
      replyTo,
      prompt: promptRef.current,
      mentions: [...composerMentionsRef.current],
      images: composerImagesRef.current.map(cloneComposerImageForRetry),
      filePaths: [...composerFilePathsRef.current],
      terminalContexts: [...composerTerminalContextsRef.current],
      interactionMode,
    };

    sendInFlightRef.current = true;
    setThreadError(threadIdForSend, null);

    promptRef.current = "";
    clearComposerDraftContent(threadIdForSend);
    setComposerHighlightedItemId(null);
    setComposerCursor(0);
    setComposerTrigger(null);

    const restorePlanFollowUp = (failedDraft: PendingTurnDispatchRollback) => {
      const liveDraft = useComposerDraftStore.getState().draftsByThreadId[threadIdForSend];
      if (!liveDraft || !hasSendableComposerDraftContent(liveDraft)) {
        restoreComposerRollback(failedDraft);
      } else {
        setComposerDraftInteractionMode(threadIdForSend, failedDraft.interactionMode);
        if (draftThread) {
          setDraftThreadContext(threadIdForSend, { interactionMode: failedDraft.interactionMode });
        }
      }
    };

    try {
      // Keep the mode toggle and plan-follow-up banner in sync immediately
      // while the same-thread implementation turn is starting.
      setComposerDraftInteractionMode(threadIdForSend, nextInteractionMode);
      const command: PendingTurnStartCommand = {
        type: "thread.turn.start",
        commandId: newCommandId(),
        threadId: threadIdForSend,
        message: {
          messageId: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          ...(skillCall !== undefined ? { skillCall } : {}),
          attachments: [],
        },
        provider: selectedProvider,
        model: selectedModel || undefined,
        modelSelection: selectedModelSelectionForDispatch,
        titleGenerationModel: selectedThreadTitleModel,
        titleGenerationModelSelection: selectedThreadTitleModelSelection,
        titleSourceText: trimmed,
        ...(selectedModelOptionsForDispatch
          ? { modelOptions: selectedModelOptionsForDispatch }
          : {}),
        ...(providerOptionsForDispatch ? { providerOptions: providerOptionsForDispatch } : {}),
        assistantDeliveryMode: projectSettings.enableAssistantStreaming ? "streaming" : "buffered",
        runtimeMode,
        interactionMode: nextInteractionMode,
        ...(nextInteractionMode === "default" && activeProposedPlan
          ? {
              sourceProposedPlan: {
                threadId: activeThread.id,
                planId: activeProposedPlan.id,
              },
            }
          : {}),
        createdAt: messageCreatedAt,
      };
      const localDispatch = createLocalDispatchSnapshot(activeThread);
      await dispatchPendingTurnStartCommand({
        api,
        command,
        rollback,
        preparingWorktree: false,
        localDispatch,
        failureMessage: "Failed to send plan follow-up.",
        onStarted: (disposition) => {
          onAdmitted?.();
          if (disposition === "started") followNewTurn();
          setOptimisticUserMessages((existing) => [
            ...existing,
            {
              id: messageIdForSend,
              role: "user",
              text: outgoingMessageText,
              ...(skillCall !== undefined ? { skillCall } : {}),
              createdAt: messageCreatedAt,
              streaming: false,
            },
          ]);
        },
        onQueued: () => {
          onAdmitted?.();
          toastManager.add({ type: "success", title: "Plan follow-up added to the queue." });
        },
        onNonTransportFailure: (message, failureRollback) => {
          removeOptimisticMessage(messageIdForSend);
          restorePlanFollowUp(failureRollback);
          setThreadError(threadIdForSend, message);
        },
      });
      // Optimistically open the plan sidebar when implementing (not refining).
      // "default" mode here means the agent is executing the plan, which produces
      // step-tracking activities that the sidebar will display.
      if (nextInteractionMode === "default" && tasksPanelAutoOpen) {
        planSidebarDismissedForTurnRef.current = null;
        useRightPanelStore.getState().open(threadIdForSend, "plan");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to send plan follow-up.";
      removeOptimisticMessage(messageIdForSend);
      restorePlanFollowUp(rollback);
      setThreadError(threadIdForSend, message);
    } finally {
      sendInFlightRef.current = false;
    }
  };

  const onImplementPlanInNewThread = useStableCallback(async () => {
    if (noProviderAvailable) return;
    if (planImplementationManagedByWorkflow) {
      if (canImplementMergeFromChat) {
        setWorkflowImplementDialogOpen(true);
      }
      return;
    }

    const api = readNativeApi();
    if (
      !api ||
      !activeThread ||
      !activeProject ||
      !activeProposedPlan ||
      !isServerThread ||
      hasPendingTurnDispatch ||
      isConnecting ||
      sendInFlightRef.current
    ) {
      return;
    }

    const createdAt = new Date().toISOString();
    const nextThreadId = newThreadId();
    const planMarkdown = activeProposedPlan.planMarkdown;
    const implementationPrompt = buildPlanImplementationPrompt(planMarkdown);
    const outgoingImplementationPrompt = implementationPrompt;
    const inputLengthIssue = getMessageTextLengthIssue(
      outgoingImplementationPrompt,
      getServerSendLimits().maxInputChars,
    );
    if (inputLengthIssue) {
      setThreadError(activeThread.id, inputLengthIssue.message);
      return;
    }
    const nextThreadTitle = normalizeGeneratedThreadTitle(
      buildPlanImplementationThreadTitle(planMarkdown),
    );
    const nextThreadModel: ModelSlug =
      selectedModel ||
      (activeThread.model as ModelSlug) ||
      (activeProject.model as ModelSlug) ||
      DEFAULT_MODEL_BY_PROVIDER.codex;

    sendInFlightRef.current = true;
    const finish = () => {
      sendInFlightRef.current = false;
    };

    // One bootstrap submit creates the thread and starts its first turn, so a
    // failure rolls the new thread back on the server instead of leaving it empty.
    const implementationCommandId = newCommandId();
    await api.nextTurnQueue
      .submit({
        submissionId: implementationCommandId,
        intent: "auto",
        command: {
          type: "thread.turn.start",
          commandId: implementationCommandId,
          threadId: nextThreadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: outgoingImplementationPrompt,
            attachments: [],
          },
          provider: selectedProvider,
          model: selectedModel || undefined,
          modelSelection: selectedModelSelectionForDispatch,
          titleGenerationModel: selectedThreadTitleModel,
          titleGenerationModelSelection: selectedThreadTitleModelSelection,
          titleSourceText: outgoingImplementationPrompt,
          ...(selectedModelOptionsForDispatch
            ? { modelOptions: selectedModelOptionsForDispatch }
            : {}),
          ...(providerOptionsForDispatch ? { providerOptions: providerOptionsForDispatch } : {}),
          assistantDeliveryMode: projectSettings.enableAssistantStreaming
            ? "streaming"
            : "buffered",
          runtimeMode,
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: activeProject.id,
              title: nextThreadTitle,
              model: nextThreadModel,
              runtimeMode,
              interactionMode: "default",
              branch: activeThread.branch,
              worktreePath: activeThread.worktreePath,
              createdAt,
            },
          },
          createdAt,
        },
      })
      .then((submission) => {
        if (
          submission.disposition === "canceled" ||
          submission.disposition === "cleared" ||
          submission.disposition === "rejected"
        ) {
          throw new Error(submission.detail ?? "The implementation thread was not started.");
        }
      })
      .then(() => api.orchestration.getStartupSnapshot({ detailThreadId: nextThreadId }))
      .then((startup) => {
        syncStartupSnapshot(startup.snapshot);
        if (startup.threadTailDetails) {
          syncThreadTailDetails(nextThreadId, startup.threadTailDetails);
        }
        if (tasksPanelAutoOpen) {
          useRightPanelStore.getState().open(nextThreadId, "plan");
        }
        return navigate({
          to: "/$threadId",
          params: { threadId: nextThreadId },
        });
      })
      .catch(async (err) => {
        await api.orchestration
          .getStartupSnapshot()
          .then(({ snapshot }) => {
            syncStartupSnapshot(snapshot);
          })
          .catch(() => undefined);
        toastManager.add({
          type: "error",
          title: "Could not start implementation thread",
          description:
            err instanceof Error ? err.message : "An error occurred while creating the new thread.",
        });
      })
      .then(finish, finish);
  });

  const onRetryPendingTurnDispatch = useStableCallback(async () => {
    const api = readNativeApi();
    const pending = pendingTurnDispatchRef.current;
    if (!api || !pending || sendInFlightRef.current) {
      return;
    }
    const artifacts = getPendingTurnDispatchArtifacts(pending.commandId);
    if (!artifacts) {
      clearPendingTurnDispatch({ commandId: pending.commandId });
      settleDraftThreadPromotion(threadId, "restored");
      return;
    }

    sendInFlightRef.current = true;
    setThreadError(artifacts.command.threadId, null);
    try {
      await dispatchPendingTurnStartCommand({
        api,
        command: artifacts.command,
        rollback: artifacts.rollback,
        preparingWorktree: pending.preparingWorktree,
        localDispatch: activeThread
          ? createLocalDispatchSnapshot(activeThread, {
              preparingWorktree: pending.preparingWorktree,
            })
          : pending.localDispatch,
        failureMessage: "Failed to retry send.",
        onQueued: () => {
          removeOptimisticMessage(pending.optimisticMessageId);
          toastManager.add({ type: "success", title: "Turn recovered in the queue." });
        },
        onNonTransportFailure: (message, failureRollback, error) => {
          removeOptimisticMessage(pending.optimisticMessageId);
          if (composerMatchesClearedState()) {
            restoreComposerRollback(failureRollback);
          } else {
            setComposerDraftInteractionMode(threadId, failureRollback.interactionMode);
            if (draftThread) {
              setDraftThreadContext(threadId, {
                interactionMode: failureRollback.interactionMode,
                promoting: false,
              });
            }
          }
          if (artifacts.command.bootstrap) {
            const retryThreadId = restoreFailedBootstrapDraft(
              artifacts.command.threadId,
              message,
              error,
            );
            setThreadError(retryThreadId, message);
          } else {
            toastManager.add({ type: "error", title: message });
          }
        },
      });
    } finally {
      sendInFlightRef.current = false;
    }
  });

  const onRestorePendingTurnDispatchDraft = useStableCallback(() => {
    const pending = pendingTurnDispatchRef.current;
    if (!pending) {
      return;
    }
    const artifacts = getPendingTurnDispatchArtifacts(pending.commandId);
    removeOptimisticMessage(pending.optimisticMessageId);
    clearPendingTurnDispatch({ commandId: pending.commandId });
    if (artifacts) restoreComposerRollback(artifacts.rollback);
    settleDraftThreadPromotion(threadId, "restored");
    setThreadError(artifacts?.command.threadId ?? threadId, null);
  });

  /** Returns the model actually selected, or null when the selection was refused. */
  const onProviderModelSelect = (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    model: ModelSlug,
  ): ModelSlug | null => {
    if (!activeThread || isPendingTurnDispatchBlocked) return null;
    const provider = providerKindForDriver(driver);
    if (!provider) return null;
    if (lockedProvider !== null && provider !== lockedProvider) {
      scheduleComposerFocus();
      return null;
    }
    if (providerLocked && instanceId !== selectedProviderInstanceId) {
      scheduleComposerFocus();
      return null;
    }
    const pickerOptions = modelOptionsByInstance.get(instanceId) ?? [];
    const pickerResolvedModel =
      resolveSelectableModel(driver, model, pickerOptions) ?? pickerOptions[0]?.slug;
    if (!pickerResolvedModel) return null;
    setComposerDraftProvider(activeThread.id, provider);
    setComposerDraftProviderInstance(activeThread.id, instanceId);
    setComposerDraftModel(activeThread.id, pickerResolvedModel);
    recordModelSelection(provider, pickerResolvedModel, composerDraft.modelOptions);
    notifyComposerModelPick(activeThread.id);
    scheduleComposerFocus();
    return pickerResolvedModel;
  };
  // Multi-model fan-out: only a new thread's first message, in a git project.
  const [fanOutByThreadId, setFanOutByThreadId] = useState<
    Readonly<Record<string, ReadonlyArray<FanOutModel>>>
  >({});
  const fanOutGuardRef = useRef(new Set<string>());
  // Unconfirmed fan-out submissions, resent unchanged on retry.
  const fanOutAttemptsRef = useRef(new Map<string, FanOutAttempt>());
  const canFanOut = isLocalDraftThread && isGitRepo && !hasThreadStarted;
  const fanOutModels = canFanOut ? (fanOutByThreadId[threadId] ?? EMPTY_FAN_OUT) : EMPTY_FAN_OUT;
  const clearFanOut = useCallback((id: ThreadId) => {
    setFanOutByThreadId((current) => {
      if (!(id in current)) return current;
      const { [id]: _removed, ...rest } = current;
      return rest;
    });
  }, []);
  // The favorite preset applied last. An effort-less preset leaves the model's
  // sticky effort in place, so the composer alone can't tell it apart from a
  // sibling preset of the same model.
  const [lastAppliedFavoritePreset, setLastAppliedFavoritePreset] = useState<FavoritePreset | null>(
    null,
  );
  const onComposerModelSelect = useStableCallback(
    (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      model: ModelSlug,
      preset?: FavoritePreset,
    ): FavoritePresetSelection | null => {
      // A regular click returns to a single model.
      clearFanOut(threadId);
      const selected = onProviderModelSelect(instanceId, driver, model);
      if (!selected) return null;
      setLastAppliedFavoritePreset(preset ?? null);
      // A favorite preset also pins its effort.
      const effort = preset?.effort;
      const effortApplied =
        effort !== undefined && activeThread
          ? applyFavoritePresetEffort({
              threadId: activeThread.id,
              provider: providerKindForDriver(driver),
              driver,
              model: selected,
              models:
                providerStatuses.find((entry) => entry.instanceId === instanceId)?.models ?? [],
              effort,
            })
          : false;
      return { model: selected, effort: effortApplied ? (effort ?? null) : null };
    },
  );
  const providerInstanceEntries = useMemo(
    () => deriveProviderInstanceEntries(providerStatuses),
    [providerStatuses],
  );
  const usableFavoritePresets = useMemo(
    () =>
      listUsableFavoritePresets(favoritePresets, providerInstanceEntries, modelOptionsByInstance),
    [favoritePresets, modelOptionsByInstance, providerInstanceEntries],
  );
  const currentFavoritePresetIndex = useMemo(
    () =>
      resolveCurrentFavoritePresetIndex(
        usableFavoritePresets,
        {
          instanceId: selectedProviderInstanceId,
          model: selectedModel,
          effort: selectedComposerEffort,
        },
        lastAppliedFavoritePreset,
      ),
    [
      lastAppliedFavoritePreset,
      selectedComposerEffort,
      selectedModel,
      selectedProviderInstanceId,
      usableFavoritePresets,
    ],
  );
  const activeFavoritePreset = usableFavoritePresets[currentFavoritePresetIndex]?.favorite ?? null;
  const selectFavoritePreset = useStableCallback((preset: UsableFavoritePreset) =>
    onComposerModelSelect(
      preset.instance.instanceId,
      preset.instance.driverKind,
      preset.model,
      preset.favorite,
    ),
  );
  // Mirrors the guards in `onProviderModelSelect`, so cycling can skip refused presets.
  const canSelectProviderInstance = useCallback(
    (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
      const provider = providerKindForDriver(driver);
      if (!provider) return false;
      if (lockedProvider !== null && provider !== lockedProvider) return false;
      return !(providerLocked && instanceId !== selectedProviderInstanceId);
    },
    [lockedProvider, providerLocked, selectedProviderInstanceId],
  );
  useFavoritePresetShortcuts({
    threadId: activeThread ? activeThread.id : null,
    keybindings,
    modelPickerOpen: isModelPickerOpen,
    terminalOpen: Boolean(terminalState.terminalOpen),
    blocked:
      wsInteractionBlocked ||
      isPendingTurnDispatchBlocked ||
      isComposerApprovalState ||
      blockingUserInputs.length > 0,
    favorites: favoritePresets,
    presets: usableFavoritePresets,
    currentIndex: currentFavoritePresetIndex,
    current: {
      instanceId: selectedProviderInstanceId,
      model: selectedModel,
      effort: selectedComposerEffort,
    },
    modelOptionsByInstance,
    lockedProviderLabel:
      lockedProvider === null && !providerLocked
        ? null
        : (providerInstanceEntries.find((entry) => entry.instanceId === selectedProviderInstanceId)
            ?.displayName ?? selectedProvider),
    canSelectInstance: canSelectProviderInstance,
    selectPreset: selectFavoritePreset,
    isDialogEvent: isEventInDialogKeybindingContext,
    saveFavorites: saveFavoritePresets,
  });
  const onToggleFanOutModel = useStableCallback(
    (instanceId: ProviderInstanceId, driver: ProviderDriverKind, model: ModelSlug) => {
      if (!canFanOut || isPendingTurnDispatchBlocked || noProviderAvailable) return;
      const current: FanOutModel = {
        instanceId: selectedProviderInstanceId,
        driver: ProviderDriverKind.make(selectedProvider),
        model: selectedModel,
      };
      const next = toggleFanOutModel(fanOutModels, current, { instanceId, driver, model });
      if (next.length <= 1) {
        clearFanOut(threadId);
        const only = next[0];
        if (only) onProviderModelSelect(only.instanceId, only.driver, only.model as ModelSlug);
        return;
      }
      setFanOutByThreadId((existing) => ({ ...existing, [threadId]: next }));
    },
  );
  const sendToFanOutModels = async (input: {
    readonly api: NativeApiClient;
    readonly draftThreadId: ThreadId;
    readonly projectId: ProjectId;
    readonly projectCwd: string;
    readonly projectModel: string | null | undefined;
    readonly projectScripts: ProjectScript[];
    readonly baseBranch: string | null;
    readonly createdAt: string;
    readonly images: ReadonlyArray<ComposerImageAttachment>;
    readonly text: string;
    readonly skillCall?: NonNullable<PendingTurnStartCommand["message"]["skillCall"]>;
    readonly titleSourceText: string;
    readonly messageCreatedAt: string;
    readonly rollback: PendingTurnDispatchRollback;
  }) => {
    if (!input.baseBranch) {
      if (composerMatchesClearedState()) restoreComposerRollback(input.rollback);
      // The store drops errors for drafts the server does not know yet.
      setThreadError(input.draftThreadId, "Select a base branch before sending to several models.");
      return;
    }
    const baseBranch = input.baseBranch;
    const origin = useComposerDraftStore
      .getState()
      .getDraftThread(input.draftThreadId)?.continuedFrom;
    const outcome = await runFanOut({
      draftThreadId: input.draftThreadId,
      onAdmitted: (childId) => {
        if (origin) useContinuationLinks.getState().link(origin, "thread:" + childId);
      },
      targets: fanOutModels,
      guard: fanOutGuardRef.current,
      attempts: fanOutAttemptsRef.current,
      isDefinitelyNotStarted: wasBootstrapThreadRolledBack,
      newThreadId,
      buildCommand: async (target, childThreadId) => {
        // Each thread owns its own copy of every upload.
        const attachments = await Promise.all(
          input.images.map(async (image) => ({
            type: "upload" as const,
            uploadId: await ensureComposerUpload(childThreadId, image, environmentId),
          })),
        );
        const modelSelection = createModelSelection(target.instanceId, target.model);
        const bootstrap = buildFirstSendBootstrap({
          repositoryPaths: worktreeRepositoryPaths,
          runSetupScript:
            useComposerDraftStore.getState().getDraftThread(input.draftThreadId)?.runSetupScript ??
            null,
          isLocalDraftThread: true,
          projectId: input.projectId,
          projectCwd: input.projectCwd,
          projectModel: input.projectModel,
          projectScripts: input.projectScripts,
          selectedModel: target.model,
          selectedModelSelection: modelSelection,
          runtimeMode,
          interactionMode,
          thread: { branch: baseBranch, worktreePath: null, createdAt: input.createdAt },
          baseBranchForWorktree: baseBranch,
        });
        const provider = providerKindForDriver(target.driver) ?? selectedProvider;
        return {
          type: "thread.turn.start",
          commandId: newCommandId(),
          threadId: childThreadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: input.text,
            // Runtime skill syntax is provider specific.
            ...(input.skillCall !== undefined && provider === selectedProvider
              ? { skillCall: input.skillCall }
              : {}),
            attachments,
          },
          model: target.model,
          modelSelection,
          provider,
          titleGenerationModel: selectedThreadTitleModel,
          titleGenerationModelSelection: selectedThreadTitleModelSelection,
          titleSourceText: input.titleSourceText,
          assistantDeliveryMode: projectSettings.enableAssistantStreaming
            ? "streaming"
            : "buffered",
          runtimeMode,
          interactionMode,
          ...(bootstrap
            ? {
                bootstrap: {
                  ...bootstrap,
                  ...(bootstrap.prepareWorktree
                    ? { prepareWorktree: { ...bootstrap.prepareWorktree, requireWorktree: true } }
                    : {}),
                },
              }
            : {}),
          createdAt: input.messageCreatedAt,
        } satisfies PendingTurnStartCommand;
      },
      submit: (command) =>
        input.api.nextTurnQueue.submit({
          submissionId: command.commandId,
          command,
          intent: "auto",
        }),
    });
    if (outcome.failed.length === 0) {
      // Every thread claimed its own upload copies; the draft's are no longer needed.
      const draftUploadIds = input.images
        .filter((image) => image.uploadId && image.uploadThreadId === input.draftThreadId)
        .map((image) => image.uploadId!);
      if (draftUploadIds.length > 0) {
        await input.api.attachments
          .releaseUploads({ threadId: input.draftThreadId, uploadIds: draftUploadIds })
          .catch(() => undefined);
      }
      clearFanOut(input.draftThreadId);
      for (const key of fanOutGuardRef.current) {
        if (key.startsWith(`${input.draftThreadId}\u0000`)) fanOutGuardRef.current.delete(key);
      }
      toastManager.add({
        type: "success",
        title: `Started ${outcome.started.length + outcome.skipped.length} threads, each in its own worktree.`,
      });
      return;
    }
    if (composerMatchesClearedState()) restoreComposerRollback(input.rollback);
    toastManager.add({
      type: "error",
      title:
        outcome.started.length > 0
          ? `Started ${outcome.started.length} of ${fanOutModels.length} threads. Send again to retry the rest.`
          : "Could not start the threads.",
      description: outcome.failed
        .map((failure) => `${failure.target.model}: ${failure.message}`)
        .join("\n"),
    });
  };
  const onEnvModeChange = useStableCallback((mode: DraftThreadEnvMode) => {
    if (isPendingTurnDispatchBlocked) {
      return;
    }
    if (isLocalDraftThread) {
      keepDraftWorkspaceChoice(threadId);
      // A non-git folder reads its mode from the opt-in, not `envMode`
      // (the "Send in Local" recovery goes through here).
      setDraftThreadContext(threadId, {
        envMode: mode,
        plainWorktreeOptIn: mode === "worktree" && (isNonGitProject || plainWorktreeDraft),
      });
    }
    scheduleComposerFocus();
  });

  const applyPromptReplacement = useCallback(
    (
      rangeStart: number,
      rangeEnd: number,
      replacement: string,
      options?: { expectedText?: string; mention?: ComposerMention },
    ): boolean => {
      const activePendingProgress = readActivePendingQuestion()?.progress;
      const currentText = promptRef.current;
      const safeStart = Math.max(0, Math.min(currentText.length, rangeStart));
      const safeEnd = Math.max(safeStart, Math.min(currentText.length, rangeEnd));
      if (
        options?.expectedText !== undefined &&
        currentText.slice(safeStart, safeEnd) !== options.expectedText
      ) {
        return false;
      }
      const next = replaceTextRange(promptRef.current, rangeStart, rangeEnd, replacement);
      const mentions = replaceComposerMentionRange(
        activePendingProgress
          ? (activePendingProgress.activeDraft?.mentions ?? [])
          : composerMentionsRef.current,
        safeStart,
        safeEnd,
        replacement.length,
      );
      if (options?.mention) mentions.push(options.mention);
      mentions.sort((a, b) => a.start - b.start);
      const nextCursor = collapseExpandedComposerCursor(next.text, next.cursor, mentions);
      promptRef.current = next.text;
      const activePendingQuestion = activePendingProgress?.activeQuestion;
      if (activePendingQuestion && activePendingUserInput) {
        setPendingUserInputAnswersByRequestId((existing) => ({
          ...existing,
          [activePendingUserInput.requestId]: {
            ...existing[activePendingUserInput.requestId],
            [activePendingQuestion.id]: setPendingUserInputCustomAnswer(
              existing[activePendingUserInput.requestId]?.[activePendingQuestion.id],
              next.text,
              mentions,
            ),
          },
        }));
      } else {
        setPrompt(next.text, mentions);
      }
      if (!activePendingProgress) setComposerCursor(nextCursor);
      setComposerTrigger(
        detectComposerTrigger(
          next.text,
          expandCollapsedComposerCursor(next.text, nextCursor, mentions),
        ),
      );
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAt(nextCursor);
      });
      return true;
    },
    [
      readActivePendingQuestion,
      activePendingUserInput,
      setPendingUserInputAnswersByRequestId,
      setPrompt,
    ],
  );

  const insertComposerFileMention = useCallback(
    (relativePath: string): boolean => {
      const mention = composerFileMention(relativePath);
      if (
        mention === null ||
        isConnecting ||
        isComposerApprovalState ||
        isPendingTurnDispatchBlocked ||
        blockingUserInputs.length > 0 ||
        !activeProject
      ) {
        return false;
      }
      const currentText = promptRef.current;
      const leadingBoundary = currentText.length > 0 && !/\s$/.test(currentText) ? " " : "";
      return applyPromptReplacement(
        currentText.length,
        currentText.length,
        `${leadingBoundary}${mention} `,
        {
          mention: createComposerMention(relativePath, currentText.length + leadingBoundary.length),
        },
      );
    },
    [
      activeProject,
      applyPromptReplacement,
      isComposerApprovalState,
      isConnecting,
      isPendingTurnDispatchBlocked,
      blockingUserInputs.length,
    ],
  );
  composerFileMentionInserterRef.current = insertComposerFileMention;
  useEffect(
    () => registerComposerFileMentionInserter(threadId, insertComposerFileMention),
    [insertComposerFileMention, threadId],
  );

  const readComposerSnapshot = useCallback((): {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
    mentions: readonly ComposerMention[];
  } => {
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      return editorSnapshot;
    }
    return {
      value: promptRef.current,
      mentions: composerMentionsRef.current,
      cursor: composerCursor,
      expandedCursor: expandCollapsedComposerCursor(
        promptRef.current,
        composerCursor,
        composerMentionsRef.current,
      ),
      terminalContextIds: composerTerminalContexts.map((context) => context.id),
    };
  }, [composerCursor, composerTerminalContexts]);
  readComposerSnapshotRef.current = readComposerSnapshot;
  applyPromptReplacementRef.current = applyPromptReplacement;

  const resolveActiveComposerTrigger = useCallback((): {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  } => {
    const snapshot = readComposerSnapshot();
    const candidate = detectComposerTrigger(snapshot.value, snapshot.expandedCursor);
    const trigger =
      candidate?.kind === "skill" &&
      (selectedProvider !== "codex" ||
        !buildSlashComposerMenuItems({
          query: candidate.query,
          provider: selectedProvider,
          runtimeSlashCommands: composerNativeSlashCommands.commands,
          runtimeSlashCommandsSource: composerNativeSlashCommands.source,
          projectSkills: activeProject?.skills,
          providerSkills: selectedProviderSnapshot?.skills,
        }).some((item) => item.type === "skill"))
        ? null
        : candidate;
    return { snapshot, trigger };
  }, [
    readComposerSnapshot,
    selectedProvider,
    composerNativeSlashCommands,
    activeProject?.skills,
    selectedProviderSnapshot?.skills,
  ]);

  const onSelectComposerItem = useCallback(
    (item: ComposerCommandItem) => {
      if (isPendingTurnDispatchBlocked) {
        return;
      }
      if (composerSelectLockRef.current) return;
      const { snapshot, trigger } = resolveActiveComposerTrigger();
      if (!trigger) return;
      if (
        item.type === "path" &&
        !isPathSuggestionCurrent(item.searchTarget, trigger, workspaceCwd)
      )
        return;
      composerSelectLockRef.current = true;
      window.requestAnimationFrame(() => {
        composerSelectLockRef.current = false;
      });
      if (item.type === "model") {
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          trigger.rangeEnd,
          formatComposerModelMention(item.instanceId, item.model) + " ",
          {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          },
        );
        if (applied) setComposerHighlightedItemId(null);
        return;
      }
      if (item.type === "path") {
        const replacement = `@${serializeComposerMentionPath(item.path)} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          {
            expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
            mention: createComposerMention(item.path, trigger.rangeStart),
          },
        );
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (item.type === "slash-command") {
        if (item.command === "clear") {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          });
          if (applied) {
            useFreshSessionStore.getState().arm(threadId);
            setComposerHighlightedItemId(null);
          }
          return;
        }
        if (item.command === "model") {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          });
          if (applied) {
            setComposerHighlightedItemId(null);
            setIsModelPickerOpen(true);
          }
          return;
        }
        void handleInteractionModeChange(item.command === "plan" ? "plan" : "default");
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        });
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (item.type === "mcp-resource") {
        const expectedText = snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd);
        if (isMcpImageResource(item)) {
          if (!applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", { expectedText }))
            return;
          setComposerHighlightedItemId(null);
          void mcpComposerActionsRef.current?.attachMcpResourceImage(
            item.serverName,
            item.resource.uri,
            item.label,
          );
          return;
        }
        const replacement = `${formatMcpResourceReference(item.serverName, item.resource)} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) setComposerHighlightedItemId(null);
        return;
      }
      if (item.type === "mcp-prompt") {
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        });
        if (!applied) return;
        setComposerHighlightedItemId(null);
        const request = { serverName: item.serverName, prompt: item.prompt };
        if (item.prompt.arguments.length > 0) setMcpPromptRequest(request);
        else void mcpComposerActionsRef.current?.insertMcpPrompt(request, {});
        return;
      }
      if (item.type === "skill") {
        const replacement = buildComposerSkillReplacement(item.name, selectedProvider);
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
    },
    [
      applyPromptReplacement,
      handleInteractionModeChange,
      isPendingTurnDispatchBlocked,
      resolveActiveComposerTrigger,
      selectedProvider,
      workspaceCwd,
    ],
  );
  const onComposerMenuItemHighlighted = useStableCallback((itemId: string | null) => {
    setComposerHighlightedItemId(itemId);
  });
  const nudgeComposerMenuHighlight = useCallback(
    (key: "ArrowDown" | "ArrowUp") => {
      if (composerMenuItems.length === 0) {
        return;
      }
      const highlightedIndex = composerMenuItems.findIndex(
        (item) => item.id === activeComposerMenuItem?.id,
      );
      const normalizedIndex =
        highlightedIndex >= 0 ? highlightedIndex : key === "ArrowDown" ? -1 : 0;
      const offset = key === "ArrowDown" ? 1 : -1;
      const nextIndex =
        (normalizedIndex + offset + composerMenuItems.length) % composerMenuItems.length;
      const nextItem = composerMenuItems[nextIndex];
      setComposerHighlightedItemId(nextItem?.id ?? null);
    },
    [activeComposerMenuItem, composerMenuItems],
  );
  const isComposerMenuLoading =
    composerTriggerKind === "path" &&
    ((pathTriggerQuery.length > 0 && composerPathQueryDebouncer.state.isPending) ||
      workspaceEntriesQuery.isLoading ||
      workspaceEntriesQuery.isFetching);

  const onPromptChange = useStableCallback(
    (
      nextPrompt: string,
      nextCursor: number,
      expandedCursor: number,
      cursorAdjacentToMention: boolean,
      terminalContextIds: string[],
      mentions: readonly ComposerMention[],
      options?: { suppressAutocomplete?: boolean },
    ) => {
      const activePendingProgress = readActivePendingQuestion()?.progress;
      if (activePendingProgress?.activeQuestion && activePendingUserInput) {
        if (activePendingProgress.activeQuestion.allowCustomAnswer === false) return;
        onChangeActivePendingUserInputCustomAnswer(
          activePendingProgress.activeQuestion.id,
          nextPrompt,
          nextCursor,
          expandedCursor,
          cursorAdjacentToMention,
          mentions,
        );
        return;
      }
      if (!isPendingTurnDispatchBlocked && isStandaloneModelPickerSlashCommand(nextPrompt)) {
        promptRef.current = "";
        setPrompt("");
        setComposerCursor(0);
        setComposerTrigger(null);
        setComposerHighlightedItemId(null);
        setIsModelPickerOpen(true);
        return;
      }
      typingGuard.onDraftChange();
      promptRef.current = nextPrompt;
      setPrompt(nextPrompt, mentions);
      if (!terminalContextIdListsEqual(composerTerminalContexts, terminalContextIds)) {
        setComposerDraftTerminalContexts(
          threadId,
          syncTerminalContextsByIds(composerTerminalContexts, terminalContextIds),
        );
      }
      setComposerCursor(nextCursor);
      setComposerTrigger(
        options?.suppressAutocomplete || cursorAdjacentToMention
          ? null
          : detectComposerTrigger(nextPrompt, expandedCursor),
      );
    },
  );

  const onComposerCommandKey = useStableCallback(
    (key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab" | "Escape", event: KeyboardEvent) => {
      if (key === "Tab" && event.shiftKey) {
        toggleInteractionMode();
        return true;
      }

      if (key === "Enter" && isKeyboardEventComposing(event)) {
        return true;
      }

      const { trigger } = resolveActiveComposerTrigger();
      const menuIsActive =
        dismissedComposerPromptRef.current !== promptRef.current &&
        (composerMenuOpenRef.current || trigger !== null);
      if (key === "Escape" && menuIsActive) {
        dismissedComposerPromptRef.current = promptRef.current;
        setComposerTrigger(null);
        return true;
      }

      if (menuIsActive) {
        const currentItems = composerMenuItemsRef.current;
        if (key === "ArrowDown" && currentItems.length > 0) {
          nudgeComposerMenuHighlight("ArrowDown");
          return true;
        }
        if (key === "ArrowUp" && currentItems.length > 0) {
          nudgeComposerMenuHighlight("ArrowUp");
          return true;
        }
        if (key === "Tab" || key === "Enter") {
          const selectedItem = activeComposerMenuItemRef.current ?? currentItems[0];
          if (selectedItem) onSelectComposerItem(selectedItem);
          // An empty/loading completion menu must not submit a partial token.
          return true;
        }
      }

      if (
        key === "Enter" &&
        shouldSubmitComposer({
          shortcut: settings.sendShortcut,
          prompt: promptRef.current,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          modifierKey: isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey,
        })
      ) {
        void submitComposer();
        return true;
      }
      return false;
    },
  );
  const onToggleWorkGroup = useStableCallback((groupId: string, paginatedEntryCount: number) => {
    setExpandedWorkGroups((existing) => ({
      ...existing,
      [groupId]:
        (existing[groupId] ?? WORK_LOG_PAGE_SIZE) >= paginatedEntryCount
          ? WORK_LOG_PAGE_SIZE
          : Math.min(
              paginatedEntryCount,
              (existing[groupId] ?? WORK_LOG_PAGE_SIZE) + WORK_LOG_PAGE_SIZE,
            ),
    }));
  });
  const onShowAllWorkGroup = useStableCallback((groupId: string) => {
    setExpandedWorkGroups((existing) => ({ ...existing, [groupId]: Infinity }));
  });
  const onExpandTimelineImage = useStableCallback((preview: ExpandedImagePreview) => {
    setExpandedImage(preview);
  });
  const onImageAction = useCallback(
    (action: ImageAttachmentAction, item: ImageAttachmentActionItem) => {
      void runImageAction(action, item);
    },
    [runImageAction],
  );
  const onImageActionMenu = useStableCallback(
    (item: ImageAttachmentActionItem, position: { x: number; y: number }) => {
      void showImageActionMenu(item, position);
    },
  );
  const onOpenTurnDiff = useCallback(
    (turnId: TurnId, filePath?: string, automatic = false) => {
      if (!automatic) useRightPanelStore.getState().open(threadId, "diff");
      if (filePath) requestDiffFileReveal();
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: automatic,
        search: (previous) => buildTurnDiffSearch(previous, turnId, filePath, automatic),
      });
    },
    [navigate, threadId],
  );
  const onProactiveTurnDiff = useStableCallback((turnId: TurnId) =>
    onOpenTurnDiff(turnId, undefined, true),
  );
  const fileNavigationGeneration = useRef(0);
  useProactivePanels({
    // Not embedded: an offer would navigate the route away from the main thread.
    threadId: isServerThread && !embedded ? activeThreadId : null,
    enabled: settings.proactivePanelsEnabled,
    ready: activeThread?.detailsLoaded === true,
    runningTurnId: !latestTurnSettled ? (activeLatestTurn?.turnId ?? null) : null,
    completedTurnId:
      latestTurnSettled && activeLatestTurn?.state === "completed" ? activeLatestTurn.turnId : null,
    checkpoints: turnDiffSummaries,
    isRepo: branchesQuery.data?.isRepo,
    linkedPullRequest: activeThread?.pullRequests?.[0] ?? null,
    openTurnDiff: onProactiveTurnDiff,
  });
  // Wide windows dock Plan, or the latest turn's changes, instead of leaving
  // the space beside the conversation empty. Only the routed thread: an
  // embedded chat has no panel of its own.
  const rightPanelInlineLayout = !rightPanelUsesSheet;
  const routeRequestsPanel = useSearch({
    strict: false,
    select: (search) => {
      const parsed = parseDiffRouteSearch(search);
      return parsed.diff === "1" || parsed.fileViewPath !== undefined;
    },
  });
  const clearAutoDockDiffSearch = useStableCallback(() => {
    void navigate({
      to: "/$threadId",
      params: { threadId },
      replace: true,
      search: (previous) => clearTurnDiffSearchParams(previous),
    });
  });
  useAutoDockPanel({
    threadId:
      !embedded && isServerThread && activeThread?.detailsLoaded === true && !activeThread.offlineAt
        ? activeThreadId
        : null,
    enabled: settings.autoDockPanels,
    inlineLayout: rightPanelInlineLayout,
    routeRequestsPanel,
    planAvailable: activePlan !== null || activeProposedPlan !== null,
    diffTurnId: resolveAutoDockDiffTurnId({
      completedTurnId:
        latestTurnSettled && activeLatestTurn?.state === "completed"
          ? activeLatestTurn.turnId
          : null,
      checkpoints: turnDiffSummaries,
      isRepo: branchesQuery.data?.isRepo,
    }),
    openTurnDiff: onProactiveTurnDiff,
    clearDiffSearch: clearAutoDockDiffSearch,
  });
  useEffect(
    () => () => {
      fileNavigationGeneration.current++;
    },
    [threadId],
  );
  const handleFileNavigation = useCallback(
    (filePath: string, turnId?: TurnId): boolean => {
      const generation = ++fileNavigationGeneration.current;
      if (!settings.openFileLinksInPanel) {
        return false;
      }

      const parsed = normalizeFilePathForDiffLookup(filePath, workspaceRoot);
      if (!parsed) return false;
      const openFile = (previewPath: string) => {
        if (generation !== fileNavigationGeneration.current) return;
        const target = resolveFilePreviewTarget(previewPath, workspaceRoot);
        void queryClient.invalidateQueries({
          queryKey: providerQueryKeys.fileContent({
            cwd: target?.cwd,
            relativePath: target?.relativePath,
          }),
        });
        void navigate({
          to: "/$threadId",
          params: { threadId },
          search: (previous) => ({
            ...clearFileViewSearchParams(previous),
            fileViewPath: previewPath,
            ...(parsed.line ? { fileLine: parsed.line } : {}),
            ...(parsed.column ? { fileColumn: parsed.column } : {}),
          }),
        });
      };
      if (!parsed.workspaceRelative) {
        if (
          isHomeRelativePath(parsed.path) &&
          resolveFilePreviewTarget(parsed.path, workspaceRoot)
        ) {
          openFile(parsed.path);
          return true;
        }
        const roots = useStore.getState();
        const target = resolveChatAssetTarget(
          filePath,
          workspaceRoot,
          roots.projects,
          roots.threads,
        );
        if (target) {
          const { identity } = target;
          const thread =
            identity.kind === "thread"
              ? roots.threads.find((entry) => entry.id === identity.threadId)
              : undefined;
          const projectId = identity.kind === "project" ? identity.projectId : thread?.projectId;
          const project = roots.projects.find((entry) => entry.id === projectId);
          const cwd =
            identity.kind === "thread"
              ? threadWorkspaceCwd(thread, project)
              : identity.kind === "project"
                ? project?.cwd
                : undefined;
          setReferencedAsset({ ...target, name: target.path, cwd });
          return true;
        }
        const basename = parsed.path.split(/[\\/]/u).at(-1);
        for (const thread of roots.threads)
          for (const message of thread.messages)
            for (const attachment of message.attachments ?? []) {
              try {
                const pathname = new URL(
                  attachment.sourceUrl ?? attachment.previewUrl ?? "",
                  window.location.href,
                ).pathname;
                if (
                  pathname.startsWith("/attachments/") &&
                  decodeURIComponent(pathname.split("/").at(-1)!) === basename
                ) {
                  setReferencedAsset({
                    identity: { kind: "attachments" },
                    path: decodeURIComponent(pathname.slice("/attachments/".length)),
                    name: attachment.name,
                  });
                  return true;
                }
              } catch {
                /* An optimistic attachment may not have a durable URL yet. */
              }
            }
        if (
          isExternalTextPreviewPath(parsed.path) &&
          resolveFilePreviewTarget(parsed.path, workspaceRoot)
        ) {
          openFile(parsed.path);
          return true;
        }
        return false;
      }

      if (/[\\/]$/.test(filePath)) {
        useRightPanelStore.getState().openDirectory(threadId, parsed.path.replace(/[\\/]+$/, ""));
        return true;
      }

      if (
        shouldOpenFileInDiffPanel({
          parsedFilePath: parsed,
          turnId,
          diffFilePathsByTurnId,
        })
      ) {
        requestDiffFileReveal();
        void navigate({
          to: "/$threadId",
          params: { threadId },
          search: (previous) => ({
            ...clearTurnDiffSearchParams(previous),
            diff: "1",
            diffFilePath: parsed.path,
            ...(turnId ? { diffTurnId: turnId } : {}),
          }),
        });
        return true;
      }

      const api = readNativeApi();
      if (workspaceRoot && api && isWorkspaceBasenameLookup(parsed.path)) {
        void findWorkspaceBasenameFile(api, workspaceRoot, parsed.path, environmentId)
          .then((match) => openFile(match ?? parsed.path))
          .catch(() => openFile(parsed.path));
      } else openFile(parsed.path);
      return true;
    },
    [
      diffFilePathsByTurnId,
      navigate,
      queryClient,
      settings.openFileLinksInPanel,
      threadId,
      workspaceRoot,
    ],
  );
  const onRevertUserMessageFromTimeline = useStableCallback(
    (messageId: MessageId, restoreFiles?: boolean, expectedLatestMessageId?: MessageId | null) =>
      void onRevertUserMessage(messageId, restoreFiles ?? false, expectedLatestMessageId ?? null),
  );
  const onRevertReopenHandled = useStableCallback((nonce: number) => {
    if (activeThread) rewindUi.consumeReopen(activeThread.id, nonce);
  });
  // Live events can be missed (reconnect, restart mid-rewind), so the pending
  // and landed entries are re-checked against every snapshot of this thread,
  // and once more when the oldest of them could go stale.
  const [rewindReconcileTick, setRewindReconcileTick] = useState(0);
  const rewindReconcileThreadId = activeThread?.id ?? null;
  const rewindReconcileMessages = activeThread?.messages;
  const rewindReconcileDrafts = activeThread?.rewindDrafts;
  useEffect(() => {
    // Nothing to check until there is something to clear.
    if (!rewindReconcileThreadId || (!pendingRewind && !landedRewind)) return;
    const now = Date.now();
    rewindUi.reconcile(
      {
        threadId: rewindReconcileThreadId,
        messageIds: new Set((rewindReconcileMessages ?? []).map((message) => message.id)),
        drafts: (rewindReconcileDrafts ?? []).map((draft) => ({
          operationId: draft.operationId,
          inFlight: isRewindInFlight(draft),
        })),
      },
      now,
    );
    const wait = nextRewindUiExpiry(useRewindUiStore.getState(), rewindReconcileThreadId, now);
    if (wait === null) return;
    const timer = window.setTimeout(() => setRewindReconcileTick((tick) => tick + 1), wait);
    return () => window.clearTimeout(timer);
  }, [
    rewindReconcileThreadId,
    rewindReconcileMessages,
    rewindReconcileDrafts,
    pendingRewind,
    landedRewind,
    rewindReconcileTick,
  ]);
  const activeProviderLabel =
    PROVIDER_OPTIONS.find((option) => option.value === activeProvider)?.label ?? "This provider";
  const revertSupported = isSessionActionSupported(
    activeThread?.session?.capabilities,
    "rollback",
    Boolean(
      activeProviderStatus?.runtimeCapabilities?.conversationRollback &&
      activeProviderStatus.runtimeCapabilities.rollbackReadback,
    ),
  );
  // Every user message gets a revert trigger once the provider is known; when it
  // can't roll back, the trigger stays visible and says why instead of vanishing.
  // Streaming text keeps the map's identity, so timeline rows skip rebuilding.
  const revertIndexRef = useRef<ReadonlyMap<MessageId, number> | null>(null);
  const activeThreadMessages = activeThread?.messages;
  const revertTurnCountByUserMessageId = useMemo(() => {
    const next = buildRevertIndexByUserMessageId(
      activeProviderStatus && activeThreadMessages ? activeThreadMessages : [],
      revertIndexRef.current,
    );
    revertIndexRef.current = next;
    return next;
  }, [activeProviderStatus, activeThreadMessages]);
  const rewindWorkspaceShared =
    Boolean(workspaceRoot) &&
    threadSummaries.some(
      (other) =>
        other.id !== activeThread?.id &&
        resolveThreadWorkspaceCwd({ thread: other, projects }) === workspaceRoot,
    );
  const revertDisabledReason = !revertSupported
    ? `${activeProviderLabel} doesn't support revert`
    : hasPendingTurnDispatch || isSendBusy
      ? "Wait for the message to send"
      : isConnecting
        ? "Reconnecting to the server"
        : phase === "running"
          ? "Stop the agent to revert"
          : null;
  const pendingRevertDisplay = useMemo(() => {
    const target = pendingRewind
      ? { targetMessageId: pendingRewind.targetMessageId, restoreFiles: pendingRewind.restoreFiles }
      : inFlightRewindDraft?.targetMessageId
        ? {
            targetMessageId: inFlightRewindDraft.targetMessageId,
            restoreFiles: inFlightRewindDraft.restoreFiles ?? false,
          }
        : null;
    if (!target) return null;
    return {
      targetMessageId: target.targetMessageId,
      label: describePendingRevert({
        restoreFiles: target.restoreFiles,
        state: inFlightRewindDraft?.state,
        providerLabel: activeProviderLabel,
      }),
    };
  }, [activeProviderLabel, inFlightRewindDraft, pendingRewind]);
  // Real drafts from the snapshot, plus the just-landed revert rendered from its
  // captured prompt until the snapshot refetch delivers the real draft.
  const visibleRewindDrafts = useMemo(() => {
    const entries: Array<{
      operationId: string;
      draft?: RewindDraft;
      provisional?: LandedRewind;
    }> = (activeThread?.rewindDrafts ?? [])
      .filter((draft) => !hiddenRewindDraftIds[draft.operationId] && !isRewindInFlight(draft))
      .map((draft) => ({ operationId: draft.operationId, draft }));
    if (
      landedRewind?.prompt &&
      !hiddenRewindDraftIds[landedRewind.operationId] &&
      !(activeThread?.rewindDrafts ?? []).some(
        (draft) => draft.operationId === landedRewind.operationId,
      )
    )
      entries.push({ operationId: landedRewind.operationId, provisional: landedRewind });
    return entries;
  }, [activeThread?.rewindDrafts, hiddenRewindDraftIds, landedRewind]);
  const headerThreadActionItems = useMemo(
    () => (activeThread ? threadActionController.menuItemsForThread(activeThread) : []),
    [
      activeThread?.archivedAt,
      activeThread?.scheduledOrigin,
      activeThread?.id,
      activeThread?.pinnedAt,
      activeThread?.pinOrderKey,
      activeThread?.snoozedUntil,
      activeThread?.titleRegeneration,
      // Scheduling into the conversation needs a server thread with settings.
      activeThread?.modelSelection,
      isServerThread,
      threadActionController.menuItemsForThread,
    ],
  );
  const handleHeaderThreadAction = useStableCallback((actionId: ThreadActionId) => {
    if (!activeThread) return;
    void threadActionController.executeAction(activeThread.id, actionId);
  });
  const handleHeaderRenameThread = useStableCallback((title: string) => {
    if (!activeThread) return;
    void threadActionController.renameThread(activeThread.id, title);
  });
  const handleHeaderRunProjectScript = useStableCallback((script: ProjectScript) => {
    void runProjectScript(script);
  });
  const handleOpenActiveWorkflow = useStableCallback(() => {
    if (!activeWorkflow) return;
    void navigate({
      to:
        activeWorkflow.type === "planning"
          ? "/workflow/$workflowId"
          : activeWorkflow.type === "codeReview"
            ? "/code-review/$workflowId"
            : "/investigation/$workflowId",
      params: { workflowId: activeWorkflow.workflow.id },
    });
  });

  /** Shared by the selection quote toolbar and the message menu's "Quote in reply". */
  const insertAssistantQuote = async (
    quote: AssistantQuote,
    send: boolean,
  ): Promise<{ inserted: boolean; error?: string; limitError?: boolean }> => {
    const source = activeThread?.messages.find((message) => message.id === quote.messageId);
    const plainSource = source ? stripMarkdownToPlainText(source.text) : "";
    const selectedAt = plainSource.indexOf(quote.text);
    quote = {
      ...quote,
      threadId: activeThread?.id,
      ...(selectedAt >= 0
        ? {
            prefix: plainSource.slice(Math.max(0, selectedAt - 100), selectedAt),
            suffix: plainSource.slice(
              selectedAt + quote.text.length,
              selectedAt + quote.text.length + 100,
            ),
          }
        : {}),
    };
    if (activePendingUserInput)
      return {
        inserted: false,
        error: "Finish the pending question before quoting into chat.",
      };
    if (
      isConnecting ||
      sendInFlightRef.current ||
      hasPendingTurnDispatch ||
      pendingComposerImageImportCount > 0
    )
      return {
        inserted: false,
        error: "Wait for the connection, current send, or image import before adding this quote.",
      };
    const editor = composerEditorRef.current;
    if (!editor) return { inserted: false };
    if (quote.reply && activeThread && source) {
      const subagents = deriveWorkLogEntries(workLogActivities, source.turnId ?? undefined, {
        mode: "diagnostics",
        pendingUserInputRequestIds,
      })
        .filter((entry) => entry.turnId === source.turnId && entry.subagentThreadId)
        .filter(
          (entry, index, entries) =>
            entries.findIndex((other) => other.subagentThreadId === entry.subagentThreadId) ===
            index,
        )
        .slice(0, 20)
        .map((entry) => ({
          threadId: ThreadId.make(entry.subagentThreadId!),
          title:
            (entry.subagentDescription ?? entry.label).replace(/\s+/g, " ").trim().slice(0, 120) ||
            "Subagent",
        }));
      useComposerDraftStore.getState().setReplyTo(activeThread.id, {
        version: 1,
        kind: "response",
        threadId: activeThread.id,
        messageId: source.id,
        ...(source.turnId ? { turnId: source.turnId } : {}),
        text: source.text.slice(0, 300),
        subagents,
      });
      editor.focus();
      return { inserted: true };
    }
    const limitError = assistantQuoteLimitError(
      editor.readSnapshot().value.length,
      quote,
      isConnecting ? 0 : getServerSendLimits().maxInputChars,
    );
    if (limitError) return { inserted: false, error: limitError, limitError: true };
    editor.insertAssistantQuote(quote);
    if (send) {
      promptRef.current = editor.readSnapshot().value;
      let admitted = false;
      await submitComposer(undefined, "auto", () => {
        admitted = true;
      });
      if (!admitted)
        return {
          inserted: true,
          error:
            "Quote added to the composer, but sending was not confirmed. Review the draft or pending send before trying again.",
        };
    }
    return { inserted: true };
  };
  const insertAssistantQuoteRef = useRef(insertAssistantQuote);
  useLayoutEffect(() => {
    insertAssistantQuoteRef.current = insertAssistantQuote;
  });
  const onQuoteAssistantMessage = useStableCallback(
    (messageId: MessageId, text: string, reply?: boolean) => {
      const quote: AssistantQuote = { messageId, text, comment: "", reply };
      void insertAssistantQuoteRef.current(quote, false).then(
        (result) => {
          if (result.inserted && !result.error) {
            composerEditorRef.current?.focusAtEnd();
            return;
          }
          toastManager.add({
            type: "error",
            title:
              result.limitError && result.error ? result.error : "Could not quote this message",
            ...(!result.limitError && result.error ? { description: result.error } : {}),
          });
        },
        () => toastManager.add({ type: "error", title: "Could not quote this message" }),
      );
    },
  );

  // Empty state: no active thread
  if (!activeThread) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <AppTitlebar webVisibility="mobile-only" />
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MessagesSquareIcon />
            </EmptyMedia>
            <EmptyTitle>No thread selected</EmptyTitle>
            <EmptyDescription>Select a thread or create a new one to get started.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const compactChatLayout = settings.compactChatLayout;
  const threadNotices: ThreadNotice[] = [];
  let lowDiskSpaceNotice: ThreadNotice | null = null;
  if (diskSpaceStatus && diskSpaceStatus.level !== "ok") {
    const fullestVolume = fullestLowDiskVolume(diskSpaceStatus);
    const notice: ThreadNotice = {
      id: "low-disk-space",
      // Held turns explain why nothing sends, so a critical notice never folds into a chip.
      ...(diskSpaceStatus.level !== "critical" && fullestVolume
        ? {
            chip: {
              icon: HardDriveIcon,
              tone: "warning" as const,
              label: `${formatByteSize(fullestVolume.freeBytes)} free`,
              ariaLabel: `Low disk space: ${formatByteSize(fullestVolume.freeBytes)} free`,
            },
          }
        : {}),
      content: (
        <LowDiskSpaceBanner
          status={diskSpaceStatus}
          onOpenStorage={() => {
            void navigate({
              to: "/system",
              search: { tab: "storage" },
            });
          }}
        />
      ),
    };
    // Held turns explain why nothing sends, so that notice stays in view.
    if (diskSpaceStatus.level === "critical") threadNotices.push(notice);
    else lowDiskSpaceNotice = notice;
  }
  const dismissActiveThreadError = () => {
    dismissThreadSessionError(activeThread.id, activeThread.session?.lastErrorId ?? null);
    setThreadError(activeThread.id, null);
  };
  const activeUsageLimit =
    activeThread.error && activeThread.session?.lastError === activeThread.error
      ? (activeThread.session.usageLimit ?? null)
      : null;
  const activeAuthFailure =
    activeThread.error && activeThread.session?.lastError === activeThread.error
      ? (activeThread.session.authFailure ?? null)
      : null;
  const usageLimitNotice = activeUsageLimit
    ? resolveUsageLimitNotice(activeUsageLimit, nextTurnQueueState.snapshot)
    : null;
  // A sent continue leaves nothing to show; skip the slot instead of stacking an empty row.
  if (activeThread.error && !usageLimitNotice?.hidden) {
    threadNotices.push({
      id: "thread-error",
      content: activeUsageLimit ? (
        <UsageLimitNotice
          threadId={activeThread.id}
          limit={activeUsageLimit}
          providerLabel={
            activeThread.session
              ? PROVIDER_DISPLAY_NAMES[activeThread.session.provider]
              : "Provider"
          }
          onDismiss={dismissActiveThreadError}
        />
      ) : activeAuthFailure && activeThread.session ? (
        <AuthFailureNotice
          threadId={activeThread.id}
          environmentId={activeThread.environmentId}
          failure={activeAuthFailure}
          providerLabel={PROVIDER_DISPLAY_NAMES[activeThread.session.provider]}
          driver={activeThread.session.provider}
          authType={
            serverConfigQuery.data?.providers?.find(
              (provider) => provider.instanceId === activeAuthFailure.providerInstanceId,
            )?.auth.type
          }
          error={activeThread.error}
          onDismiss={dismissActiveThreadError}
        />
      ) : (
        <ThreadErrorBanner
          error={activeThread.error}
          occurredAt={
            activeThread.session?.lastError === activeThread.error
              ? (activeThread.session.lastErrorOccurredAt ?? null)
              : null
          }
          onDismiss={dismissActiveThreadError}
        />
      ),
    });
  }
  if (
    activeThread.error?.startsWith("Worktree isolation unavailable:") &&
    isLocalDraftThread &&
    envMode === "worktree" &&
    !activeThread.worktreePath
  ) {
    threadNotices.push({
      id: "worktree-isolation-recovery",
      content: (
        <Button
          variant="outline"
          size="sm"
          disabled={isPendingTurnDispatchBlocked}
          onClick={() => {
            flushSync(() => onEnvModeChange("local"));
            void onSendRef.current?.();
          }}
        >
          Send in Local
        </Button>
      ),
    });
  }
  if (activeThread.session?.provider === "claudeAgent") {
    threadNotices.push({
      id: "transcript-repair",
      content: (
        <TranscriptRepairAction
          key={activeThread.id}
          threadId={activeThread.id}
          refreshKey={`${activeThread.session.status}:${activeThread.latestTurn?.turnId}:${activeThread.latestTurn?.state}`}
        />
      ),
    });
  }
  if (pendingTurnDispatchAwaitingUserAction) {
    threadNotices.push({
      id: "pending-send",
      content: (
        <PendingSendRecoveryBanner
          visible
          retryDisabled={wsInteractionBlocked}
          onRetrySend={() => {
            void onRetryPendingTurnDispatch();
          }}
          onRestoreDraft={onRestorePendingTurnDispatchDraft}
        />
      ),
    });
  }
  if (
    activeProviderStatus &&
    !isProviderStatusDismissed &&
    activeProviderStatus.status !== "ready"
  ) {
    const providerChip = providerHealthChip(activeProviderStatus);
    threadNotices.push({
      id: "provider-health",
      ...(providerChip ? { chip: providerChip } : {}),
      content: (
        <ProviderHealthBanner
          status={activeProviderStatus}
          onDismiss={() => {
            if (activeProviderStatusKey) {
              setDismissedProviderStatusKey(activeProviderStatusKey);
            }
          }}
        />
      ),
    });
  }
  if (lowDiskSpaceNotice) threadNotices.push(lowDiskSpaceNotice);
  const inlineThreadNotices = compactChatLayout
    ? threadNotices.filter((notice) => !notice.chip)
    : threadNotices;
  const chipThreadNotices = compactChatLayout ? threadNotices.filter((notice) => notice.chip) : [];
  const worktreeSetupCardVisible =
    isServerThread &&
    !!worktreeSetup &&
    shouldShowWorktreeSetupCard(worktreeSetup, {
      firstTurnQueued:
        nextTurnQueueState.snapshot?.items.some((item) => item.itemId === worktreeSetup.itemId) ??
        false,
    });
  const worktreeSetupAsChip =
    compactChatLayout && worktreeSetupCardVisible && isWorktreeSetupChip(worktreeSetup);
  const queueChip =
    compactChatLayout && isServerThread
      ? summarizeQueueChip({
          snapshot: nextTurnQueueState.snapshot,
          optimistic: nextTurnQueueState.optimistic,
          syncError: nextTurnQueueState.syncError,
          foldedItemId: usageLimitNotice?.foldedItemId ?? null,
        })
      : null;
  const tasksPanelVisible = activeThread.detailsLoaded && showThreadTasksPanel;
  const runtimeRowVisible =
    activeThread.session != null ||
    latestConfiguredRuntimeActivity != null ||
    (settings.showProviderRuntimeMetadata && providerRuntimeInfoEntries.length > 0);
  // `expanded` opens a warnings-only setup in full, as its chip's popover does.
  const renderWorktreeSetupCard = (expanded: boolean) =>
    worktreeSetup ? (
      <WorktreeSetupCard
        variant="tray"
        defaultExpanded={expanded}
        snapshot={worktreeSetup}
        busy={worktreeSetupBusy}
        onCancel={worktreeSetup.agentStarted ? null : () => void runWorktreeSetupAction("cancel")}
        onRetry={
          worktreeSetup.phase === "failed" ||
          worktreeSetup.phase === "cancelled" ||
          worktreeSetup.phase === "cancelled_kept"
            ? () => void runWorktreeSetupAction("retry")
            : null
        }
        // A running setup offers only Cancel; the other ways out follow a setup that stopped.
        onWorkLocally={
          worktreeSetup.agentStarted ||
          worktreeSetup.phase === "done" ||
          worktreeSetup.phase === "running"
            ? null
            : () => void runWorktreeSetupAction("workLocally")
        }
        onRerunScript={
          canRerunWorktreeSetupScript(worktreeSetup)
            ? () => void runWorktreeSetupAction("rerunScript")
            : null
        }
        // The server stops only the script when the setup itself has finished.
        onStopScript={
          canStopWorktreeSetupScript(worktreeSetup)
            ? () => void runWorktreeSetupAction("cancel")
            : null
        }
      />
    ) : null;
  const nextTurnQueuePanel = (
    <NextTurnQueuePanel
      variant="tray"
      synced
      turnSteering={isSessionActionSupported(
        activeThread.session?.capabilities,
        "steer",
        activeProviderStatus?.runtimeCapabilities?.turnSteering === true,
      )}
      threadId={activeThread.id}
      foldedItemId={usageLimitNotice?.foldedItemId ?? null}
      provider={selectedProvider}
      runtimeSlashCommands={composerNativeSlashCommands.commands}
      projectSkills={activeProject?.skills}
    />
  );
  // The compact layout moves the same panel from its own row into the header.
  const nativeRuntimePanel = (compact: boolean) => (
    <NativeRuntimePanel
      compact={compact}
      provider={sessionProvider}
      sessionStatus={activeThread.session?.status}
      projectId={activeThread.projectId}
      threadId={activeThread.id}
      capabilities={activeThread.session?.capabilities}
      activities={activeThread.activities}
      runtime={latestConfiguredRuntimeActivity}
      requestedModel={activeThread.model}
      outcome={activeThread.latestTurn?.state}
    />
  );

  const composerPendingInteraction: ComposerPendingInteraction = {
    activePendingApproval,
    pendingApprovals,
    pendingUserInputs: blockingUserInputs,
    respondingRequestIds,
    activePendingIsResponding,
    onSyncPendingAnswer,
    isComposerApprovalState,
    onSelectActivePendingUserInputOption,
    onToggleActivePendingUserInputOption,
    onAdvanceActivePendingUserInput: advancePendingQuestion,
    onPreviousActivePendingUserInputQuestion,
    onRespondToApproval,
  };
  const composerModelControls: ComposerModelControls = {
    noProviderAvailable,
    selectedProvider,
    selectedProviderInstanceId,
    selectedModel,
    selectedModelForPickerWithCustomFallback,
    hasThreadStarted,
    providerLocked,
    modelOptionsByInstance,
    isClaudeUltrathink,
    providerStatuses,
    keybindings,
    terminalOpen: Boolean(terminalState.terminalOpen),
    isModelPickerOpen,
    setIsModelPickerOpen,
    onProviderModelSelect: onComposerModelSelect,
    activeFavoritePreset,
    ...(canFanOut ? { fanOutModels, onToggleFanOutModel } : {}),
    showClaudeTraitsControls,
    selectedProviderModels,
    selectedProviderModelOptions,
    genericProviderTraitsPicker,
    genericProviderTraitsMenuContent,
  };
  const composerModeControls: ComposerModeControls = {
    interactionMode,
    showInteractionModeToggle,
    toggleInteractionMode,
    runtimeMode,
    availableRuntimeModes: selectedProviderSnapshot?.availableRuntimeModes,
    handleRuntimeModeChange,
    activePlan,
    activeProposedPlan,
    showPlanFollowUpPrompt,
    planSidebarOpen,
    togglePlanSidebar,
    canCompactConversation,
    onCompactConversation,
    nativeGoal: nativeGoalControls,
  };
  const composerSendControls: ComposerSendControls = {
    mutationsUnavailable:
      threadDetailLoading ||
      wsInteractionBlocked ||
      (noProviderAvailable && !activePendingUserInput && prompt.trim() !== "/usage-limits"),
    onSend: submitComposer,
    onInterrupt,
    phase,
    isConnecting,
    isWorking: isWorking || isRevertingCheckpoint,
    isSendBusy,
    hasPendingTurnDispatch,
    isPendingTurnDispatchBlocked,
    composerSendState,
    isComposerSendBusy,
    composerSendBusyLabel,
    revertInProgress: isRevertingCheckpoint,
    nextTurnQueueState,
    isServerThread,
    isPreparingWorktree,
    isComposerImageImportPending,
    pendingComposerImageImportCount,
    planImplementationManagedByWorkflow,
    canImplementMergeFromChat,
    setWorkflowImplementDialogOpen,
    onImplementPlanInNewThread,
  };
  // Only an unsent draft can change project; once a send starts the project is committed.
  const draftProjectPicker: ComposerProjectPickerControls | undefined =
    isLocalDraftThread && draftThread && !isSendBusy && !hasPendingTurnDispatch
      ? {
          projects: pickerProjects,
          selection: isScratchProject(activeProject)
            ? { kind: "none" }
            : { kind: "project", projectId: draftThread.projectId },
          disabled: draftProjectSwitchPending,
          onSelect: (selection) => {
            void switchDraftProject(threadId, selection);
          },
        }
      : undefined;
  const composerAttachments: ComposerAttachments = {
    composerImages,
    nonPersistedComposerImageIdSet,
    removeComposerImage,
    usesCustomImageContextMenu,
    onImageActionMenu,
    setExpandedImage,
    composerFilePaths,
    removeComposerFilePath,
    composerTerminalContexts,
    removeComposerTerminalContextFromDraft,
    onAttachFiles: attachComposerFiles,
    onComposerPaste: pasteIntoComposer,
    isDragOverComposer,
    composerDropKind,
    onComposerFileMentionDragEnterCapture,
    onComposerFileMentionDragOverCapture,
    onComposerFileMentionDragLeaveCapture,
    onComposerFileMentionDropCapture,
  };

  const workspace = (
    <FileNavigationProvider value={handleFileNavigation}>
      <TerminalCommandProvider
        value={isServerThread && !wsInteractionBlocked ? runShellCode : null}
      >
        <Dialog
          open={referencedAsset !== null}
          onOpenChange={(open) => {
            if (!open) setReferencedAsset(null);
          }}
        >
          <DialogPopup className="h-[80vh] max-w-5xl p-4">
            <DialogTitle>{referencedAsset?.name}</DialogTitle>
            {referencedAsset && (
              <WorkspaceMediaView
                name={referencedAsset.name}
                relativePath={referencedAsset.path}
                identity={referencedAsset.identity}
                cwd={referencedAsset.cwd}
              />
            )}
          </DialogPopup>
        </Dialog>
        <div
          ref={quoteRootRef}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background"
          // The chat pane is the container the fluid column width (`cqi`) resolves
          // against, so banners, the timeline and the composer share one width.
          style={CHAT_PANE_STYLE}
          data-chat-pane=""
          data-chat-view-thread-id={threadId}
          {...testRenderCountProps}
          onDragEnter={onComposerDragEnter}
          onDragOver={onComposerDragOver}
          onDragLeave={onComposerDragLeave}
          onDrop={onComposerDrop}
        >
          <AssistantQuoteToolbar
            key={`quotes:${activeThread.id}`}
            currentLength={prompt.length}
            maxLength={isConnecting ? 0 : getServerSendLimits().maxInputChars}
            onInsert={insertAssistantQuote}
            rootRef={quoteRootRef}
          />
          {/* Top bar */}
          <AppTitlebar className={isElectron ? undefined : "sm:px-4"}>
            <ChatHeaderWithPanelState
              panelThreadId={threadId}
              onContinue={canContinueFromHeader ? handleContinue : undefined}
              repositoryQueryOptions={repositoryQueryOptions}
              navigationHostRef={setNavigationHost}
              isServerThread={isServerThread}
              activeThreadId={activeThread.id}
              activeThreadTitle={activeThread.title}
              scheduledOrigin={activeThread.scheduledOrigin}
              nativeGoalSummary={
                nativeGoal ? `Goal: ${nativeGoal.objective} · ${nativeGoal.status}` : undefined
              }
              activeProjectId={activeProject?.id}
              activeProjectKind={activeProject?.kind}
              activeProjectIcon={activeProject?.icon}
              activeProjectName={activeProject?.name}
              activeProjectCwd={activeProject?.cwd}
              activeEnvironmentId={environmentId}
              projectPicker={draftProjectPicker}
              onNewThreadInProject={projectBreadcrumbActions.createThread}
              onOpenProjectSettings={
                isScratchProject(activeProject) ? undefined : projectBreadcrumbActions.openSettings
              }
              onOpenProjectActions={
                isScratchProject(activeProject)
                  ? undefined
                  : projectBreadcrumbActions.openActionsSettings
              }
              workflowTitle={activeWorkflow?.workflow.title}
              workflowType={
                activeWorkflow
                  ? workflowDisplayType(activeWorkflow.type, activeWorkflow.workflow)
                  : undefined
              }
              threadStatus={resolveThreadStatusPillForThread(activeThread)}
              runtimeControls={
                compactChatLayout && runtimeRowVisible ? (
                  <>
                    {settings.showProviderRuntimeMetadata ? (
                      <ProviderRuntimeInfoChip
                        provider={sessionProvider ?? selectedProviderByThreadId ?? null}
                        entries={providerRuntimeInfoEntries}
                        mcpServers={mcpRuntimeSummary?.servers}
                        mcpHubServerNames={mcpRuntimeSummary?.hubNames}
                        projectId={activeThread.projectId}
                        threadId={activeThread.id}
                        className="hidden @[36rem]/header-actions:flex"
                      />
                    ) : null}
                    {nativeRuntimePanel(true)}
                  </>
                ) : undefined
              }
              onOpenWorkflow={activeWorkflow ? handleOpenActiveWorkflow : undefined}
              isGitRepo={isGitRepo}
              openInCwd={threadWorkspaceCwd(activeThread, activeProject) ?? null}
              openInShortcutEnabled={openInShortcutEnabled}
              activeProjectScripts={
                isScratchProject(activeProject) ? undefined : activeProject?.scripts
              }
              preferredScriptId={
                activeProject ? (lastInvokedScriptByProjectId[activeProject.id] ?? null) : null
              }
              keybindings={keybindings}
              availableEditors={availableEditors}
              terminalAvailable={workspaceRoot !== undefined}
              terminalOpen={terminalState.terminalOpen}
              workspaceFilesAvailable={workspaceRoot !== undefined}
              previewAvailable={
                environmentAllows(environmentId, "preview") &&
                Boolean(window.desktopBridge?.preview)
              }
              liveAgentCount={liveAgentCount}
              terminalToggleShortcutLabel={terminalToggleShortcutLabel}
              diffToggleShortcutLabel={diffPanelShortcutLabel}
              agentsToggleShortcutLabel={agentsPanelShortcutLabel}
              gitCwd={gitCwd}
              threadActionItems={headerThreadActionItems}
              onThreadAction={handleHeaderThreadAction}
              onRenameThread={handleHeaderRenameThread}
              onRunProjectScript={handleHeaderRunProjectScript}
              onAddProjectScript={saveProjectScript}
              onUpdateProjectScript={updateProjectScript}
              onDeleteProjectScript={deleteProjectScript}
              onToggleTerminal={toggleTerminalVisibility}
              onToggleFiles={onToggleFiles}
              onToggleAgents={onToggleAgents}
              onTogglePreview={onTogglePreview}
              onToggleDiff={onToggleDiff}
            />
          </AppTitlebar>

          {threadFind.openThreadId === activeThread.id && isServerThread ? (
            <ThreadFindBar
              key={`find:${activeThread.id}`}
              threadId={activeThread.id}
              onMatch={(match, signal) => threadFind.selectMatch(activeThread.id, match, signal)}
              onClose={() => {
                threadFind.close();
                scheduleComposerFocus();
              }}
            />
          ) : null}

          {runtimeRowVisible && !compactChatLayout && (
            <div className="flex shrink-0 items-center border-b border-border">
              <div className="min-w-0 flex-1">
                {settings.showProviderRuntimeMetadata ? (
                  <ProviderRuntimeInfoBanner
                    provider={sessionProvider ?? selectedProviderByThreadId ?? null}
                    entries={providerRuntimeInfoEntries}
                    mcpServers={mcpRuntimeSummary?.servers}
                    mcpHubServerNames={mcpRuntimeSummary?.hubNames}
                    projectId={activeThread.projectId}
                    threadId={activeThread.id}
                  />
                ) : null}
              </div>
              {nativeRuntimePanel(false)}
            </div>
          )}
          {latestConfiguredRuntimeActivity?.agentBrowser ? (
            // The toast stack starts below this strip instead of covering it.
            <div className="flex justify-end px-3 pt-1" data-toast-avoid="">
              <BrowserCapabilityChip
                agentBrowser={latestConfiguredRuntimeActivity.agentBrowser}
                access={{
                  previewEnabled: agentBrowserPolicyFromSettings(projectSettings, undefined)
                    .previewAutomation,
                  // Only the desktop app can host the preview agents drive.
                  previewHostAvailable:
                    (!environmentId || environmentId === "local") &&
                    isElectron &&
                    Boolean(window.desktopBridge?.preview),
                }}
              />
            </div>
          ) : null}
          {/* Keyed so a pending Release or error never lands on another thread's card. */}
          {showGutterCards ? null : (
            <>
              <AgentComputerLiveCard
                key={`computer:${activeThread.id}`}
                threadId={activeThread.id}
              />
              <AgentBrowserLiveCard threadId={activeThread.id} />
            </>
          )}
          {/* Main content area with optional plan sidebar */}
          <div className="flex min-h-0 min-w-0 flex-1">
            {/* Chat column */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col" style={{ containerType: "size" }}>
              {/* Messages Wrapper */}
              <div
                {...CONVERSATION_WORKSPACE_AREA}
                ref={messagesWrapperRef}
                className="relative flex min-h-0 flex-1 flex-col"
                data-composer-dock-host
              >
                <ThreadSplitDropZone
                  targetRef={messagesWrapperRef}
                  enabled={splitDropEnabled}
                  target={splitDropTarget}
                />
                <TurnDetailAnnouncer
                  threadId={activeThread.id}
                  turnId={activeLatestTurn?.turnId ?? null}
                  level={settings.screenReaderAnnouncements}
                  working={chatStatusOutcome === "working"}
                  active={
                    chatStatusOutcome === "working" ||
                    chatStatusOutcome === "awaiting-approval" ||
                    chatStatusOutcome === "awaiting-input"
                  }
                  entries={announcementTimelineEntries}
                />
                <ChatStatusAnnouncer
                  threadId={activeThread.id}
                  turnId={activeLatestTurn?.turnId ?? null}
                  outcome={chatStatusOutcome}
                  attentionRequestId={
                    activePendingApproval?.requestId ??
                    pendingUserInputs.find(isBlockingUserInput)?.requestId ??
                    null
                  }
                />
                <>
                  <ThreadTokenUsageProvider threadId={isServerThread ? activeThread.id : null}>
                    <ThreadFindContext value={threadFind.contextValue}>
                      <MessagesTimeline
                        approvalActions={timelineApprovalActions}
                        key={activeThread.id}
                        threadId={activeThread.id}
                        hasMessages={displayedTimelineEntries.length > 0}
                        loading={showTimelineLoading}
                        isWorking={isWorking && !showTimelineLoading}
                        activeTurnStartedAt={activeWorkStartedAt}
                        activeTurnId={latestTurnSettled ? null : activeLatestTurn?.turnId}
                        liveActivity={liveActivity}
                        listRef={legendListRef}
                        entryRowIndexMapRef={timelineEntryRowIndexMapRef}
                        leaveEndRef={timelineLeaveEndRef}
                        onLeaveEnd={cancelEndScroll}
                        onIsAtEndChange={onIsAtEndChange}
                        followNextTailNonce={followNextTailNonce}
                        hasOlderHistory={hasOlderTimelineHistory}
                        isLoadingOlderHistory={activeThreadHistory.stage === "backfilling"}
                        hasHistoryLoadError={activeThreadHistory.stage === "error"}
                        onLoadOlderHistory={loadTimelineHistory}
                        timelineEntries={displayedTimelineEntries}
                        completionDividerBeforeEntryId={completionDividerBeforeEntryId}
                        completionSummary={completionSummary}
                        turnDiffSummaryByAssistantMessageId={turnDiffSummaryByAssistantMessageId}
                        turnDiffSummaryByTurnId={turnDiffSummaryByTurnId}
                        cacheMissByAssistantMessageId={promptCache.missByAssistantMessageId}
                        expandedWorkGroups={expandedWorkGroups}
                        onToggleWorkGroup={onToggleWorkGroup}
                        workGroupCollapseOverrides={workGroupCollapseOverrides}
                        onSetWorkGroupExpanded={onSetWorkGroupExpanded}
                        olderActivityBoundaryId={
                          activeThreadHistory.hasOlderActivities
                            ? activeThreadHistory.oldestLoadedActivityCursor?.activityId
                            : undefined
                        }
                        loadingEarlierWork={loadingEarlierWork || historyStage === "backfilling"}
                        onLoadEarlierWork={loadEarlierWork}
                        onShowAllWorkGroup={onShowAllWorkGroup}
                        emptyState={timelineEmptyState}
                        onOpenTurnDiff={onOpenTurnDiff}
                        revertTurnCountByUserMessageId={revertTurnCountByUserMessageId}
                        nativeSessionCapabilities={activeThread.session?.capabilities}
                        canRestoreFiles={
                          !rewindWorkspaceShared &&
                          (Boolean(activeThread.worktreePath) ||
                            (branchesQuery.data?.isRepo === false &&
                              activeThread.session?.provider === "claudeAgent" &&
                              activeThread.session.capabilities?.actions.some(
                                (action) =>
                                  action.action === "fileCheckpointing" && action.supported,
                              ) === true))
                        }
                        onRevertUserMessage={onRevertUserMessageFromTimeline}
                        isRevertingCheckpoint={isRevertingCheckpoint}
                        revertDisabledReason={revertDisabledReason}
                        revertPreferenceKey={activeThread.projectId}
                        pendingRevert={pendingRevertDisplay}
                        revertReopenRequest={revertReopenRequest ?? null}
                        issueNavigationRequest={issueNavigationRequest}
                        onRevertReopenHandled={onRevertReopenHandled}
                        latestMessageId={activeThread.messages.at(-1)?.id ?? null}
                        onImageExpand={onExpandTimelineImage}
                        onImageActionMenu={onImageActionMenu}
                        usesCustomImageContextMenu={usesCustomImageContextMenu}
                        markdownCwd={workspaceCwd ?? undefined}
                        resolvedTheme={resolvedTheme}
                        timestampFormat={timestampFormat}
                        wideScreenGutters={settings.wideScreenGutters}
                        onGuttersChange={onTimelineGuttersChange}
                        workspaceRoot={workspaceRoot}
                        expandedCommandExecutions={expandedCommandExecutions}
                        onToggleCommandExecution={onToggleCommandExecution}
                        allDirectoriesExpanded={allDirectoriesExpanded}
                        onToggleAllDirectories={onToggleAllDirectories}
                        chatDiffContext={chatDiffContext}
                        onWorkingRibbonFocusLost={scheduleComposerFocus}
                        onQuoteAssistantMessage={onQuoteAssistantMessage}
                        onContinueMessage={eligibleForContinuation ? handleContinue : undefined}
                        incompleteTurnId={
                          activeLatestTurn?.state === "completed"
                            ? undefined
                            : activeLatestTurn?.turnId
                        }
                        listHeaderContent={timelineListHeaderContent}
                        onNavigateToEntry={navigateToTimelineEntry}
                        onEntryRowIndexMapCommit={timelineNavigation.handleRowMapCommit}
                        navigationHost={navigationHost}
                        onOpenThreadFind={isServerThread ? openThreadFind : undefined}
                        onRetryOlderHistory={retryOlderTimelineHistory}
                      />
                    </ThreadFindContext>
                  </ThreadTokenUsageProvider>
                  {showTimelineLoading ? (
                    <div className="pointer-events-none absolute inset-x-0 top-0">
                      <ThreadDetailsLoadingState testId="chat-thread-details-loading" />
                    </div>
                  ) : null}
                </>

                {/* The live cards remount when they move here; their pending
                Release and error live in keyed state, so nothing is lost. */}
                {showGutterCards ? (
                  <ChatRightGutter>
                    <AgentComputerLiveCard
                      key={`computer:${activeThread.id}`}
                      threadId={activeThread.id}
                      placement="gutter"
                    />
                    <AgentBrowserLiveCard threadId={activeThread.id} placement="gutter" />
                    {tasksPanelVisible ? (
                      <div data-testid="tasks-gutter-card">
                        <ThreadTasksPanel
                          threadId={activeThread.id}
                          tasks={effectiveThreadTasks}
                          tracking={activeThread.tasksTracking}
                          open={tasksPanelOpen}
                          summary={taskPanelSummary}
                          onToggle={onToggleTasksPanel}
                        />
                      </div>
                    ) : null}
                  </ChatRightGutter>
                ) : null}
                {/* One tree position for both placements, so the pill keeps
                its latched "new messages" state when the gutter appears. */}
                {showFollowingControls && (
                  <JumpToLatestButton
                    tail={timelineTail}
                    leftEndTail={leftEndTail}
                    shortcutLabel={scrollToBottomShortcutLabel ?? null}
                    onJump={jumpToLatest}
                    isAtEnd={!showScrollToBottom}
                    jumping={isJumpingToLatest}
                    placement={showGutterCards ? "gutter" : "overlay"}
                  />
                )}
                <TimelineNavigationStatusBanner
                  status={timelineNavigation.status}
                  onRetry={threadFind.retryNavigation}
                  onDismiss={cancelTimelineNavigation}
                />

                {/* Composer dock: tray, composer and branch line float over the timeline end */}
                <ComposerDock redesign={composerRedesign} workspaceArea={COMPOSER_WORKSPACE_AREA}>
                  <ComposerDockColumn
                    redesign={composerRedesign}
                    className={isGitRepo ? "pb-0.5" : "pb-3 sm:pb-4"}
                  >
                    {activePendingApproval ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          const entry = timelineEntries.find(
                            (entry) =>
                              entry.kind === "work" &&
                              entry.entry.pendingApproval?.requestId ===
                                activePendingApproval.requestId,
                          );
                          if (entry) navigateTimeline(entry.id, { focus: true, position: 0.6 });
                        }}
                      >
                        Approval pending · Jump to request
                      </Button>
                    ) : null}
                    <ComposerStatusStripHostProvider>
                      {/* The panel unmounts inside a closed chip popover, so the
                      queue's loading and announcements live here. */}
                      {isServerThread ? <NextTurnQueueSync threadId={activeThread.id} /> : null}
                      {compactChatLayout ? (
                        <ComposerStatusStrip>
                          {tasksPanelVisible && !showGutterCards ? (
                            <TasksStatusChip
                              tasks={effectiveThreadTasks}
                              tracking={activeThread.tasksTracking}
                              summary={taskPanelSummary}
                            />
                          ) : null}
                          {chipThreadNotices.map((notice) => (
                            <NoticeStatusChip key={notice.id} notice={notice} />
                          ))}
                          {worktreeSetupAsChip && worktreeSetup ? (
                            <WorktreeStatusChip snapshot={worktreeSetup}>
                              {renderWorktreeSetupCard(true)}
                            </WorktreeStatusChip>
                          ) : null}
                          <ComposerStatusStripSlot />
                          {queueChip ? (
                            <QueueStatusChip summary={queueChip}>
                              {nextTurnQueuePanel}
                            </QueueStatusChip>
                          ) : null}
                        </ComposerStatusStrip>
                      ) : null}
                      <ComposerTray redesign={composerRedesign}>
                        {/* The task list stays attached to the composer so it is
                        visible in long threads. Tasks come only from the
                        detail payload, so keep this gated on `detailsLoaded`. */}
                        {tasksPanelVisible && !compactChatLayout && !showGutterCards ? (
                          <ThreadTasksPanel
                            attached
                            threadId={activeThread.id}
                            tasks={effectiveThreadTasks}
                            tracking={activeThread.tasksTracking}
                            open={tasksPanelOpen}
                            summary={taskPanelSummary}
                            onToggle={onToggleTasksPanel}
                          />
                        ) : null}
                        {inlineThreadNotices.length > 0 ? (
                          <ThreadNoticeStack notices={inlineThreadNotices} />
                        ) : null}
                        {/* The only workspace surface in the tray. On a compact
                        layout a setup that fits a chip lives in the strip above. */}
                        {isServerThread && !worktreeSetupAsChip ? (
                          <WorkspaceStatusCard
                            threadId={threadId}
                            turnActive={
                              phase === "running" || Boolean(activeThread?.session?.activeTurnId)
                            }
                            setup={worktreeSetupCardVisible ? renderWorktreeSetupCard(false) : null}
                          />
                        ) : null}
                        {isServerThread && !queueChip ? nextTurnQueuePanel : null}
                        {activeThread?.pendingUserInputs
                          ?.filter((input) => !input.elicitation && !isBlockingUserInput(input))
                          .map((input) => (
                            <AsyncUserInputPanel
                              variant="tray"
                              key={input.requestId}
                              threadId={activeThread.id}
                              input={input}
                              cwd={workspaceCwd ?? undefined}
                            />
                          ))}
                        {activeThread
                          ? elicitationInputs.map((input) => (
                              <ElicitationPanel
                                variant="tray"
                                key={input.requestId}
                                threadId={activeThread.id}
                                input={input}
                              />
                            ))
                          : null}
                        {activePendingUserInput && activeThread ? (
                          <div className={COMPOSER_TRAY_PANEL_CLASS_NAME}>
                            <UserInputAttachments
                              key={activePendingUserInput.requestId}
                              threadId={activeThread.id}
                              attachments={
                                answerAttachments[activePendingUserInput.requestId] ?? []
                              }
                              onChange={(update) =>
                                setAnswerAttachments((current) => ({
                                  ...current,
                                  [activePendingUserInput.requestId]: update(
                                    current[activePendingUserInput.requestId] ?? [],
                                  ),
                                }))
                              }
                              onUploadBusyChange={(busy) =>
                                setRespondingUserInputRequestIds((current) =>
                                  busy
                                    ? [...new Set([...current, activePendingUserInput.requestId])]
                                    : current.filter(
                                        (id) => id !== activePendingUserInput.requestId,
                                      ),
                                )
                              }
                              disabled={activePendingIsResponding}
                              onDismiss={() =>
                                void onRespondToUserInput(
                                  activePendingUserInput.requestId,
                                  {},
                                  true,
                                )
                              }
                            />
                          </div>
                        ) : null}
                        {/* One keyed list, so the panel keeps its identity (and doesn't
                    replay its entrance) when the real draft replaces the provisional one. */}
                        {activeThread
                          ? visibleRewindDrafts.map((entry) => (
                              <RewindDraftPanel
                                variant="tray"
                                key={entry.operationId}
                                threadId={activeThread.id}
                                draft={entry.draft}
                                provisional={entry.provisional}
                                onFocusComposer={focusComposer}
                              />
                            ))
                          : null}
                        <McpSignInTray
                          provider={sessionProvider}
                          sessionStatus={activeThread.session?.status}
                          sessionGeneration={activeThread.session?.capabilities?.generation}
                          projectId={activeThread.projectId}
                          threadId={activeThread.id}
                          activities={activeThread.activities}
                        />
                        <NativeRuntimeTray
                          threadId={activeThread.id}
                          capabilities={activeThread.session?.capabilities}
                          activities={activeThread.activities}
                          prompt={prompt}
                          latestMessageAt={activeThread.messages.at(-1)?.createdAt}
                          onSuggestion={setPrompt}
                          onViewAgents={onViewAgents}
                          backgroundTasksPresentation={compactChatLayout ? "chip" : "row"}
                        />
                      </ComposerTray>
                    </ComposerStatusStripHostProvider>
                    {replyToResponse ? (
                      <div className="flex items-center gap-2 px-3" aria-label="Replying to">
                        <div className="min-w-0 flex-1">
                          <AssistantResponseCard record={replyToResponse} />
                        </div>
                        <button
                          type="button"
                          aria-label="Cancel reply"
                          className="text-xs text-muted-foreground"
                          onClick={() =>
                            useComposerDraftStore.getState().setReplyTo(threadId, null)
                          }
                        >
                          Cancel
                        </button>
                      </div>
                    ) : null}
                    <ChatComposer
                      onEditorFocus={typingGuard.onFocus}
                      onEditorBlur={typingGuard.onBlur}
                      redesignEnabled={composerRedesign}
                      getTimeline={getComposerTimeline}
                      composerFormRef={composerFormRef}
                      composerEditorRef={composerEditorRef}
                      threadId={threadId}
                      activeThread={activeThread}
                      activeProject={activeProject}
                      resolvedTheme={resolvedTheme}
                      hasComposerHeader={hasComposerHeader}
                      pendingProviderHandoff={pendingProviderHandoff}
                      unavailableProviderSelection={unavailableProviderSelection}
                      isComposerFooterCompact={isComposerFooterCompact}
                      prompt={prompt}
                      mentions={composerDraft.mentions}
                      composerCursor={composerCursor}
                      onPromptChange={onPromptChange}
                      onComposerCommandKey={onComposerCommandKey}
                      composerMenuOpen={composerMenuOpen}
                      composerMenuItems={composerMenuItems}
                      isComposerMenuLoading={isComposerMenuLoading}
                      composerTriggerKind={composerTriggerKind}
                      activeComposerMenuItem={activeComposerMenuItem}
                      onComposerMenuItemHighlighted={onComposerMenuItemHighlighted}
                      onSelectComposerItem={onSelectComposerItem}
                      tokenUsage={{
                        estimatedContextTokens: activeThread.estimatedContextTokens,
                        estimatedThinkingTokens: activeThread.estimatedThinkingTokens,
                        modelContextWindowTokens: activeThread.modelContextWindowTokens,
                        model: activeThread.model,
                        provider: activeThread.session?.provider ?? null,
                        tokenUsageSource: activeThread.session?.tokenUsageSource,
                        autoCompactThreshold: activeThread.session?.autoCompactThreshold,
                      }}
                      promptCache={promptCache.meter}
                      pendingInteraction={composerPendingInteraction}
                      modelControls={composerModelControls}
                      modeControls={composerModeControls}
                      sendControls={composerSendControls}
                      attachments={composerAttachments}
                      projectPicker={draftProjectPicker}
                    />
                    {isGitRepo && !plainWorktreeDraft && (
                      <BranchToolbar
                        threadId={activeThread.id}
                        disabled={isPendingTurnDispatchBlocked}
                        multiModel={fanOutModels.length > 1}
                        onOpenTerminal={createNewTerminal}
                        onComposerFocusRequest={scheduleComposerFocus}
                        preparingWorktree={
                          worktreeSetup?.phase === "running" || worktreeSetup?.phase === "done"
                        }
                        {...(canCheckoutPullRequestIntoThread
                          ? { onCheckoutPullRequestRequest: openPullRequestDialog }
                          : {})}
                        {...(isLocalDraftThread && envMode === "worktree"
                          ? {
                              trailing: (
                                <WorktreeRepositoryPicker
                                  repositories={worktreeRepositories}
                                  selected={worktreeRepositoryPaths}
                                  onChange={repositoryChoices.select}
                                  disabled={isPendingTurnDispatchBlocked}
                                />
                              ),
                            }
                          : {})}
                      />
                    )}
                    {(plainWorktreeDraft || (plainWorktreePending && isNonGitProject)) &&
                      activeProject && (
                        <BranchToolbarRow>
                          <PlainGroupWorkspacePicker
                            projectCwd={activeProject.cwd}
                            repositoriesStatus={
                              plainWorktreePending
                                ? worktreeRepositoriesQuery.isError
                                  ? "error"
                                  : "loading"
                                : "ready"
                            }
                            worktree={envMode === "worktree"}
                            onWorktreeChange={(worktree) => {
                              keepDraftWorkspaceChoice(threadId);
                              setDraftThreadContext(threadId, { plainWorktreeOptIn: worktree });
                            }}
                            repositories={worktreeRepositories}
                            selected={worktreeRepositoryPaths}
                            onSelectedChange={repositoryChoices.select}
                            baseBranch={plainWorktreeBase}
                            onBaseBranchChange={setPlainWorktreeBase}
                            disabled={isPendingTurnDispatchBlocked}
                          />
                        </BranchToolbarRow>
                      )}
                  </ComposerDockColumn>
                </ComposerDock>
              </div>

              {pullRequestDialogState ? (
                <PullRequestThreadDialog
                  threadId={isServerThread && !activeThread?.worktreePath ? threadId : undefined}
                  key={pullRequestDialogState.key}
                  open
                  cwd={activeProject?.cwd ?? null}
                  initialReference={pullRequestDialogState.initialReference}
                  onOpenChange={(open) => {
                    if (!open) {
                      closePullRequestDialog();
                    }
                  }}
                  onPrepared={handlePreparedPullRequestThread}
                />
              ) : null}
            </div>
            {/* end chat column */}
          </div>
          {/* end horizontal flex container */}

          {(() => {
            if (!terminalState.terminalOpen || !activeProject || !workspaceCwd) {
              return null;
            }
            return (
              <Suspense
                fallback={
                  <div
                    className="flex shrink-0 items-center justify-center border-t border-border bg-card text-xs text-muted-foreground"
                    style={{ height: terminalState.terminalHeight }}
                  >
                    Loading terminal…
                  </div>
                }
              >
                <ThreadTerminalDrawer
                  key={activeThread.id}
                  threadId={activeThread.id}
                  cwd={workspaceCwd}
                  runtimeEnv={threadTerminalRuntimeEnv}
                  height={terminalState.terminalHeight}
                  terminalIds={terminalState.terminalIds}
                  activeTerminalId={terminalState.activeTerminalId}
                  terminalGroups={terminalState.terminalGroups}
                  activeTerminalGroupId={terminalState.activeTerminalGroupId}
                  focusRequestId={terminalFocusRequestId}
                  onSplitTerminal={splitTerminal}
                  onNewTerminal={createNewTerminal}
                  splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
                  newShortcutLabel={newTerminalShortcutLabel ?? undefined}
                  closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
                  onActiveTerminalChange={activateTerminal}
                  onCloseTerminal={closeTerminal}
                  onHeightChange={setTerminalHeight}
                  onAddTerminalContext={addTerminalContextToDraft}
                  onHideTerminal={toggleTerminalVisibility}
                  hideShortcutLabel={terminalToggleShortcutLabel ?? undefined}
                  resolvedTheme={resolvedTheme}
                  themePaletteRevision={themePaletteRevision}
                />
              </Suspense>
            );
          })()}

          {planningMergeWorkflow != null ? (
            <Suspense fallback={null}>
              <WorkflowImplementDialog
                open={workflowImplementDialogOpen && canStartImplementation(planningMergeWorkflow)}
                workflow={planningMergeWorkflow}
                onOpenChange={setWorkflowImplementDialogOpen}
              />
            </Suspense>
          ) : null}

          {isServerThread ? (
            <McpPromptDialog
              threadId={threadId}
              request={mcpPromptRequest}
              onOpenChange={(open) => {
                if (!open) setMcpPromptRequest(null);
              }}
              onInsert={(values) =>
                mcpPromptRequest
                  ? insertMcpPrompt(mcpPromptRequest, values)
                  : Promise.resolve(false)
              }
            />
          ) : null}

          {expandedImage && (
            <ExpandedImageDialog
              preview={expandedImage}
              canCopyImage={canCopyImage}
              usesCustomImageContextMenu={usesCustomImageContextMenu}
              pendingAction={pendingAction}
              onClose={closeExpandedImage}
              onNavigate={navigateExpandedImage}
              onAction={onImageAction}
              onActionMenu={onImageActionMenu}
            />
          )}
        </div>
      </TerminalCommandProvider>
    </FileNavigationProvider>
  );
  return (
    <OpenLinkThread.Provider value={threadId}>
      <RepositoryLinks.Provider value={repositoryLinks}>
        <div className="contents" data-chat-thread={threadId}>
          {workspace}
        </div>
      </RepositoryLinks.Provider>
    </OpenLinkThread.Provider>
  );
});
