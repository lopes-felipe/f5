import { type AutomationSurface } from "./AutomationSessionCard.logic";
import type { ContinuationDestination } from "../../lib/workflowContinuation";
import type { SelectedResponse } from "../../lib/continueWithWorkflow";
import type { PromptLinkRepository } from "@t3tools/shared/promptLinks";
import {
  type MessageId,
  type OrchestrationFileChangeId,
  type OrchestrationFileChangeSummary,
  type ProviderSessionCapabilities,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import {
  createContext,
  useContext,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { type TurnDiffSummary } from "../../types";
import { type ExpandedImagePreview } from "./ExpandedImagePreview";
import type { ImageAttachmentActionItem } from "./imageAttachmentActions";
import type { computeRevertImpact } from "./revertImpact";
import type { TimelineApprovalActions } from "./TimelinePendingApprovalRow";
import { type TimelineEntry, type TimelineWorkEntry } from "./timeline/timelineWorkEntryHelpers";
import type { TurnCacheSummary } from "./cacheIndicator.logic";
import { type WorkGroupIssues } from "./MessagesTimeline.logic";
import type { RibbonPoint } from "./WorkingRibbon.logic";
import { type TimestampFormat, type WorkLogFilter } from "../../appSettings";
import { type ChangedFilesPresentation } from "./changedFilesPresentation";

export interface ChatDiffContext {
  threadId: ThreadId | null;
  isGitRepo: boolean;
  /** The GitHub repository a copied prompt link names, when the thread's remote has one. */
  promptLinkRepository?: PromptLinkRepository | null;
  inferredCheckpointTurnCountByTurnId: Record<TurnId, number>;
  expandedFileChangeDiffs: Record<string, boolean>;
  fileChangeSummariesById: Record<string, OrchestrationFileChangeSummary>;
  /** Derived from `fileChangeSummariesById` for the rows; callers need not pass it. */
  fileChangeCountByTurnId?: Record<TurnId, number>;
  onToggleFileChangeDiff: (workEntryId: string) => void;
  onOpenFileChangeDiff: (fileChangeId: OrchestrationFileChangeId, filePath?: string) => void;
}

export type TimelineMessage = Extract<TimelineEntry, { kind: "message" }>["message"];
type TimelineMessageUserInput = NonNullable<
  Extract<TimelineEntry, { kind: "message" }>["userInput"]
>;
export type TimelineProposedPlan = Extract<
  TimelineEntry,
  { kind: "proposed-plan" }
>["proposedPlan"];
type TimelineCommandExecution = Extract<TimelineEntry, { kind: "command" }>["commandExecution"];

export type TimelineRow =
  | {
      kind: "work";
      id: string;
      createdAt: string;
      groupedEntries: TimelineWorkEntry[];
      /** Above the newest user message, so eligible for collapsing. */
      isPriorTurn: boolean;
      /** Set when the row is one computer or browser-preview run. */
      automationSurface?: AutomationSurface;
      /** The run belongs to the turn that is still working, so its calls may be live. */
      automationActive?: boolean;
      /** Back-to-back MCP calls of one turn, rendered as one MCP card. */
      mcpGroup?: boolean;
      workSummary: string;
      /** Errors and other issues in the group, shown as pills beside the summary. */
      workIssues: WorkGroupIssues;
      /** From the group's first start to its last finish, when known. */
      workDurationMs: number | undefined;
      /** Another tool row follows, so this one keeps a tighter bottom gap. */
      compactBottom?: boolean;
    }
  | {
      kind: "message";
      id: string;
      createdAt: string;
      message: TimelineMessage;
      /** A message-mode answer renders as its question's Q&A card. */
      userInput?: TimelineMessageUserInput;
      durationStart: string | undefined;
      showCompletionDivider: boolean;
      completionSummary: string | null;
      completionStartedAt?: string;
      completionCompletedAt?: string;
      /** The turn ended on reasoning and never produced reply text. */
      finishedWithoutReply: boolean;
    }
  | {
      kind: "proposed-plan";
      id: string;
      createdAt: string;
      proposedPlan: TimelineProposedPlan;
    }
  | {
      kind: "command";
      id: string;
      createdAt: string;
      commandExecution: TimelineCommandExecution;
      nestedDiagnostics?: ReadonlyArray<TimelineWorkEntry>;
      /** Another tool row follows, so this one keeps a tighter bottom gap. */
      compactBottom?: boolean;
    }
  | {
      kind: "working";
      id: string;
      createdAt: string | null;
      activity: string | null;
      /** The latest thought while a later tool runs. */
      thought: string | null;
    };

// ── Timeline rows ────────────────────────────────────────────────────

export type TimelineRevertImpact = ReturnType<typeof computeRevertImpact>;

/**
 * Per-row inputs that live outside the row object (expansion flags, turn
 * diff summaries, revert popover state). Built per row and reused while the
 * row's `rowVersion` is unchanged, so a memoized row re-renders only when
 * something it reads changed.
 */
export type TimelineRowExternals =
  | {
      kind: "work";
      expandedCount: number;
      collapseOverride: boolean | undefined;
      containsOlderActivityBoundary: boolean;
      loadingEarlierWork: boolean;
      turnDiffSummaryByTurnId: Map<TurnId, TurnDiffSummary>;
      chatDiffContext: ChatDiffContext;
      /** The thread's effective work log filter; plain groups apply it to their rows. */
      workLogFilter: WorkLogFilter;
      /** Ids of this group's rows whose full detail is open. */
      expandedDetailIds: ReadonlySet<string>;
    }
  | {
      kind: "user-message";
      canRevert: boolean;
      popoverOpen: boolean;
      revertImpact: TimelineRevertImpact | null;
      presetRestoreFiles: boolean | undefined;
    }
  | {
      kind: "assistant-message";
      turnSummary: TurnDiffSummary | undefined;
      presentationOverride: ChangedFilesPresentation | undefined;
      isNewest: boolean;
      /** The last assistant message in the timeline: its code blocks never fold. */
      /** Part of the latest turn, whose code blocks never fold. */
      inLatestTurn: boolean;
      canContinue: boolean;
      /** Set on a turn's last reply when the turn missed the prompt cache. */
      cacheMiss: TurnCacheSummary | undefined;
    }
  | { kind: "command"; expanded: boolean }
  | { kind: "working"; ribbonActive: boolean }
  | { kind: "static" };

export type TimelineRowExternalsOf<K extends TimelineRowExternals["kind"]> = Extract<
  TimelineRowExternals,
  { kind: K }
>;

export interface TimelineRowActions {
  onToggleWorkGroup: (groupId: string, paginatedEntryCount: number) => void;
  onSetWorkGroupExpanded: (groupId: string, expanded: boolean, needsEarlierWork?: boolean) => void;
  onLoadEarlierWork: (groupId: string) => void;
  onShowAllWorkGroup: (groupId: string) => void;
  /** Sets this thread's work log filter, leaving the Settings default alone. */
  setWorkLogFilter: (filter: WorkLogFilter) => void;
  onToggleWorkEntryDetail: (workEntryId: string) => void;
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onImageActionMenu: (item: ImageAttachmentActionItem, position: { x: number; y: number }) => void;
  onToggleCommandExecution: (commandExecutionId: string) => void;
  onToggleAllDirectories: () => void;
  onToggleFileChangeDiff: (workEntryId: string) => void;
  onOpenFileChangeDiff: (fileChangeId: OrchestrationFileChangeId, filePath?: string) => void;
  setRevertPopoverOpen: (messageId: MessageId, open: boolean) => void;
  confirmRevert: (messageId: MessageId, restoreFiles: boolean) => void;
  setChangedFilesPresentationOverrides: Dispatch<
    SetStateAction<Readonly<Record<string, ChangedFilesPresentation>>>
  >;
  startRibbon: (origin: RibbonPoint) => void;
  quoteAssistantMessage: (messageId: MessageId, text: string, reply?: boolean) => void;
  continueMessage: (destination: ContinuationDestination, selected: SelectedResponse) => void;
}

/**
 * Slow-changing values every row reads (settings, theme, workspace, stable
 * actions). A change re-renders every row, so per-row inputs stay out of it.
 */
export interface TimelineRowContextValue {
  stageDeclarationMessageIds?: readonly MessageId[] | undefined;
  approvalActions?: TimelineApprovalActions | undefined;
  threadId: ThreadId | null;
  nativeSessionCapabilities: ProviderSessionCapabilities | null;
  expandMcpToolCalls: boolean;
  expandMcpToolCallCardsByDefault: boolean;
  showReasoningExpanded: boolean;
  showFileChangeDiffsInline: boolean;
  collapseCompletedWorkLogs: boolean;
  timestampFormat: TimestampFormat;
  workspaceRoot: string | undefined;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  isGitRepo: boolean;
  promptLinkRepository: PromptLinkRepository | null;
  canRestoreFiles: boolean | undefined;
  revertDisabledReason: string | null;
  revertPreferenceKey: string | undefined;
  allDirectoriesExpanded: boolean;
  usesCustomImageContextMenu: boolean;
  hasImageActionMenu: boolean;
  canSetWorkGroupExpanded: boolean;
  /** The parent reveals a whole group at once; without it, groups page through "Show N more". */
  canShowAllWorkGroup: boolean;
  /** Offers the "Hooks" work log filter only where it can match something. */
  threadHasHookEntries: boolean;
  isWorking: boolean;
  reducedMotion: boolean;
  /** User bubbles render code spans, fences and bold (the rich-text composer setting). */
  userMessageMarkup: boolean;
  canQuoteAssistantMessages: boolean;
  grabButtonRef: MutableRefObject<HTMLButtonElement | null>;
  pendingRibbonFocus: MutableRefObject<(() => void) | null>;
  actions: TimelineRowActions;
}

export const TimelineRowContext = createContext<TimelineRowContextValue | null>(null);

export function useTimelineRowContext(): TimelineRowContextValue {
  const value = useContext(TimelineRowContext);
  if (!value) throw new Error("Timeline rows must render inside MessagesTimeline.");
  return value;
}

export type WorkTimelineRow = Extract<TimelineRow, { kind: "work" }>;
export type MessageTimelineRow = Extract<TimelineRow, { kind: "message" }>;
export type ProposedPlanTimelineRow = Extract<TimelineRow, { kind: "proposed-plan" }>;
export type CommandTimelineRow = Extract<TimelineRow, { kind: "command" }>;
export type WorkingTimelineRow = Extract<TimelineRow, { kind: "working" }>;
