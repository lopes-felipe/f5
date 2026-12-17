import type {
  CodexCollaborationTool,
  CompactSubagentState,
  ComputerStepSummary,
  HtmlRenderReference,
  OrchestrationFileChangeId,
  ProviderItemId,
  RuntimeItemStatus,
  ToolLifecycleItemType,
  TurnId,
} from "@t3tools/contracts";
import type { McpAppView } from "@t3tools/shared/mcpApp";
import type { PendingApproval } from "@t3tools/shared/pendingApprovals";

export interface WorkLogDiagnostic {
  type: "hook" | "approval-review";
  id: string;
  status: string;
  outcome?: "success" | "error" | "cancelled";
  incomplete?: boolean;
  hookEvent?: string;
  /** The provider instance that ran the hook (recorded on newer activities). */
  providerInstanceId?: string;
  handlerType?: string;
  executionMode?: string;
  scope?: string;
  source?: string;
  sourcePath?: string;
  displayOrder?: number;
  statusMessage?: string;
  durationMs?: number;
  output?: string;
  entries?: ReadonlyArray<unknown>;
  actionType?: string;
  riskLevel?: string;
  rationale?: string;
}

export interface WorkLogEntry {
  requestId?: string;
  pendingApproval?: PendingApproval;
  /** A provider pause, rather than a failed tool call. */
  usageLimited?: boolean;
  htmlRender?: HtmlRenderReference;
  mcpApp?: McpAppView;
  imagePath?: string;
  id: string;
  createdAt: string;
  label: string;
  turnId?: TurnId;
  providerItemId?: ProviderItemId;
  status?: RuntimeItemStatus;
  fileChangeId?: OrchestrationFileChangeId;
  cwd?: string;
  detail?: string;
  command?: string;
  readPaths?: ReadonlyArray<string>;
  lineSummary?: string;
  searchSummary?: string;
  changedFiles?: ReadonlyArray<string>;
  tone: "thinking" | "tool" | "info" | "error";
  toolTitle?: string;
  itemType?: ToolLifecycleItemType;
  requestKind?: PendingApproval["requestKind"];
  subagentType?: string;
  subagentDescription?: string;
  subagentPrompt?: string;
  subagentResult?: string;
  subagentModel?: string;
  reasoningEffort?: string;
  mcpServerName?: string;
  /** The server's display name ("Claude Docs"); the raw name stays in `mcpServerName`. */
  mcpServerLabel?: string;
  mcpToolName?: string;
  computerTool?: boolean;
  computerStep?: ComputerStepSummary;
  /** Derived before historical filtering so hidden work cannot join separate runs. */
  automationRunId?: string;
  mcpInput?: string;
  mcpResult?: string;
  mcpImages?: ReadonlyArray<{ attachmentId: string; mimeType: string; sizeBytes: number }>;
  mcpImagesOmitted?: number;
  activityKind?: string;
  category?: "tool" | "hook" | "review" | "issue" | "other";
  isIssue?: boolean;
  warningCategory?: string;
  warningProtocolMethod?: string;
  warningProtocolValue?: string;
  warningCount?: number;
  parentProviderItemId?: ProviderItemId;
  diagnostic?: WorkLogDiagnostic;
  nestedDiagnostics?: ReadonlyArray<WorkLogEntry>;
  /**
   * One row per turn standing in for every hook Codex refused to run until its
   * current contents are approved; the individual failures stay inside it.
   */
  hookApproval?: {
    readonly plugins: ReadonlyArray<string>;
    readonly entries: ReadonlyArray<WorkLogEntry>;
    /** The provider instance that refused them, when the activities record it. */
    readonly instanceId?: string;
  };
  subagentThreadId?: string;
  subagentPath?: string;
  subagentSenderThreadId?: string;
  subagentReceiverThreadIds?: ReadonlyArray<string>;
  codexCollaborationTool?: CodexCollaborationTool;
  subagentStates?: ReadonlyArray<CompactSubagentState>;
  subagentStatesTruncated?: boolean;
  /** When the tool call first showed up; completed rows derive their duration from it. */
  startedAt?: string;
  /** When a coalesced call finished; its `createdAt` stays the first snapshot's. */
  completedAt?: string;
  /** A question request with its answers, rendered as a Q&A card. */
  userInput?: WorkLogUserInput;
}

export interface WorkLogUserInputQuestion {
  id: string;
  header: string;
  question: string;
  answers: ReadonlyArray<{ text: string; custom: boolean }>;
}

export interface WorkLogUserInput {
  state: "answered" | "pending" | "unanswered";
  questions: ReadonlyArray<WorkLogUserInputQuestion>;
  /** The follow-up user message that delivered a message-mode answer; the card replaces it. */
  answerMessageId?: string;
}
