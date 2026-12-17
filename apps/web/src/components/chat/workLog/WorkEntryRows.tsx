import { McpAppFrame } from "../McpAppFrame";
import { HtmlRenderFrame } from "../HtmlRenderFrame";
import { SupersededHtmlRender, useHtmlRenderVersions } from "../htmlRenderVersions";
import { ChatAssetImage } from "../../ChatAssetImage";
import { viewedImageAssetSource } from "~/lib/chatAssetTarget";
import { type TurnId } from "@t3tools/contracts";
import {
  lazy,
  Suspense,
  memo,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { formatDuration } from "../../../session-logic";
import { type TurnDiffSummary } from "../../../types";
import ChatMarkdown from "../../ChatMarkdown";
import { ChevronDownIcon, ChevronRightIcon, MessageCircleQuestionIcon } from "lucide-react";
import { FileChip } from "../FileChip";
import { openFileInEditor } from "../../../lib/openFileInEditor";
import { useFileNavigation } from "../../../fileNavigationContext";
import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { Button } from "../../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { type ExpandedImagePreview } from "../ExpandedImagePreview";
import { HookApprovalWorkEntryRow } from "../HookApprovalWorkEntryRow";
import {
  type TimelineWorkEntry,
  workToneIcon,
  workToneClass,
  changedFilesForPreview,
  workEntryReadFilesForPreview,
  resolveInlineFilePreview,
  workEntryPreview,
  workEntryIcon,
  toolWorkEntryHeading,
} from "../timeline/timelineWorkEntryHelpers";
import {
  deriveCodexCollaborationResponseRows,
  describeDynamicToolEntry,
  allowsTurnFileFallback,
  isFileChangeWorkEntry,
  isFileReadWorkEntry,
  resolveCodexCollaborationHeading,
  resolveCodexCollaborationStatusLabel,
  isWorkEntryDetailExpandable,
  shouldShowWorkEntryDuration,
  workEntryDurationMs,
  formatInlineDiffFileCountLabel,
  isInlineFileChangeDiffExpanded,
} from "../MessagesTimeline.logic";
import { UserInputCard } from "../UserInputCard";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "../../../appSettings";
import { resolvePathLinkTarget } from "../../../terminal-links";
import { formatTimestamp } from "../../../timestampFormat";
import { DiffSurfaceBoundary } from "../../DiffSurfaceBoundary";
import { DiagnosticWorkEntryRow, NestedDiagnosticList } from "./DiagnosticRows";
import {
  InlineExactFileChangeDiff,
  InlineFileChangeDiff,
  preloadInlineDiffComponents,
} from "./lazyInlineDiff";
import { McpToolCallGroupCard } from "./McpCards";
import { useTimelineRowContext, type ChatDiffContext } from "../timelineRowContext";

const TimelinePendingApprovalRow = lazy(() =>
  import("../TimelinePendingApprovalRow").then((module) => ({
    default: module.TimelinePendingApprovalRow,
  })),
);

const WORK_META_CHIP_CLASS_NAME =
  "inline-flex h-5 items-center rounded-md border border-border bg-muted/50 px-1.5 text-2xs text-muted-foreground";

/** A work row's full detail in a scrollable mono block, with a Copy button. */
function WorkEntryDetailBlock(props: { detail: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <div data-slot="work-entry-detail" className="relative mt-1 ml-7 min-w-0">
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/60 p-2 pr-16 font-mono text-xs text-foreground">
        {props.detail}
      </pre>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-slot="work-entry-detail-copy"
        className="absolute top-1.5 right-1.5 h-6 px-2 text-2xs"
        onClick={() => copyToClipboard(props.detail)}
      >
        {isCopied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

const SimpleWorkEntryRow = memo(function SimpleWorkEntryRow(props: {
  workEntry: TimelineWorkEntry;
  turnDiffSummaryByTurnId: Map<TurnId, TurnDiffSummary>;
  workspaceRoot: string | undefined;
  resolvedTheme: "light" | "dark";
  showFileChangeDiffsInline: boolean;
  chatDiffContext: ChatDiffContext;
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
  detailExpanded: boolean;
  onToggleDetail: (workEntryId: string) => void;
}) {
  const {
    workEntry,
    turnDiffSummaryByTurnId,
    workspaceRoot,
    resolvedTheme,
    showFileChangeDiffsInline,
    chatDiffContext,
    onOpenTurnDiff,
    detailExpanded,
    onToggleDetail,
  } = props;
  const [imageExpanded, setImageExpanded] = useState(false);
  const iconConfig = workToneIcon(workEntry.tone);
  const EntryIcon = workEntryIcon(workEntry);
  const heading = toolWorkEntryHeading(workEntry);
  const allowTurnFallback = allowsTurnFileFallback(
    workEntry,
    chatDiffContext.fileChangeCountByTurnId,
  );
  const preview = workEntryPreview(
    workEntry,
    turnDiffSummaryByTurnId,
    workspaceRoot,
    allowTurnFallback,
  );
  const handleFileNavigation = useFileNavigation();
  const fileChangeEntry = isFileChangeWorkEntry(workEntry);
  const inlineFilePreview = useMemo(
    () =>
      resolveInlineFilePreview(
        workEntry,
        turnDiffSummaryByTurnId,
        workspaceRoot,
        allowTurnFallback,
      ),
    [allowTurnFallback, turnDiffSummaryByTurnId, workEntry, workspaceRoot],
  );
  const commandReadFiles = useMemo(
    () => workEntryReadFilesForPreview(workEntry, workEntry.cwd, workspaceRoot),
    [workEntry, workspaceRoot],
  );
  const fileChangePreviews = useMemo(() => {
    if (!fileChangeEntry) {
      return [];
    }
    return (
      changedFilesForPreview(
        workEntry,
        turnDiffSummaryByTurnId,
        workspaceRoot,
        allowTurnFallback,
      ) ?? []
    ).filter((file) => file.targetPath.length > 0);
  }, [allowTurnFallback, fileChangeEntry, turnDiffSummaryByTurnId, workEntry, workspaceRoot]);
  const fileChangeFiles = useMemo(() => {
    if (!fileChangeEntry) {
      return [];
    }
    return fileChangePreviews
      .map((file) => file.targetPath)
      .filter((filePath): filePath is string => filePath.length > 0);
  }, [fileChangeEntry, fileChangePreviews]);
  const displayText = inlineFilePreview
    ? `${heading} - ${inlineFilePreview.text}`
    : preview
      ? `${heading} - ${preview}`
      : heading;
  // A humanized tool row still offers the raw call on hover.
  const dynamicTool = describeDynamicToolEntry(workEntry);
  const hoverText =
    dynamicTool && !inlineFilePreview && heading === dynamicTool.heading && workEntry.detail
      ? `${heading} - ${workEntry.detail}`
      : displayText;
  const hasChangedFiles = fileChangeEntry
    ? fileChangePreviews.length > 0
    : (workEntry.changedFiles?.length ?? 0) > 0;
  const fileChangeTurnSummary = workEntry.turnId
    ? turnDiffSummaryByTurnId.get(workEntry.turnId)
    : undefined;
  const fileChangeCheckpointTurnCount = workEntry.turnId
    ? (fileChangeTurnSummary?.checkpointTurnCount ??
      chatDiffContext.inferredCheckpointTurnCountByTurnId[workEntry.turnId])
    : undefined;
  const exactFileChangeSummary = workEntry.fileChangeId
    ? chatDiffContext.fileChangeSummariesById[workEntry.fileChangeId]
    : undefined;
  const canRenderExactInlineFileDiff =
    showFileChangeDiffsInline &&
    workEntry.status === "completed" &&
    exactFileChangeSummary?.status === "completed" &&
    exactFileChangeSummary.hasPatch === true;
  const canRenderTurnFallbackInlineDiff =
    showFileChangeDiffsInline &&
    chatDiffContext.isGitRepo &&
    workEntry.status === "completed" &&
    Boolean(workEntry.turnId) &&
    typeof fileChangeCheckpointTurnCount === "number" &&
    fileChangeFiles.length > 0;
  const canRenderInlineDiff = canRenderExactInlineFileDiff || canRenderTurnFallbackInlineDiff;
  // Image and inline-diff headings keep their own click; other rows open their full detail.
  const isImageRow =
    workEntry.itemType === "image_view" &&
    Boolean(workEntry.imagePath) &&
    workEntry.status !== "failed";
  const detailExpandable =
    !isImageRow && !canRenderInlineDiff && isWorkEntryDetailExpandable(workEntry);
  const DetailChevron = detailExpanded ? ChevronDownIcon : ChevronRightIcon;
  const inlineDiffExpanded = isInlineFileChangeDiffExpanded(
    workEntry.id,
    chatDiffContext.expandedFileChangeDiffs,
  );
  // An empty list means unknown, not zero files.
  const inlineDiffFileCount =
    [exactFileChangeSummary?.changedFiles, fileChangeFiles, workEntry.changedFiles].find(
      (files) => (files?.length ?? 0) > 0,
    )?.length ?? 0;
  const previewIsChangedFiles =
    hasChangedFiles &&
    !workEntry.command &&
    (isFileReadWorkEntry(workEntry) || isFileChangeWorkEntry(workEntry) || !workEntry.detail);
  const openFileChip = useCallback(
    (filePath: string) => {
      if (handleFileNavigation(filePath, workEntry.turnId ?? undefined)) {
        return;
      }
      const targetPath = workspaceRoot ? resolvePathLinkTarget(filePath, workspaceRoot) : filePath;
      void openFileInEditor(targetPath);
    },
    [handleFileNavigation, workEntry.turnId, workspaceRoot],
  );

  return (
    <div className="rounded-lg px-1 py-0.5">
      <div className="flex min-h-6 items-center gap-2 transition-[opacity,translate] duration-200">
        <span
          className={cn("flex size-5 shrink-0 items-center justify-center", iconConfig.className)}
        >
          <EntryIcon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1 overflow-hidden">
          <p
            className={cn(
              "truncate text-ui leading-6",
              workToneClass(workEntry.tone),
              preview ? "text-muted-foreground" : "",
            )}
            title={hoverText}
          >
            {workEntry.itemType === "image_view" &&
            workEntry.imagePath &&
            workEntry.status !== "failed" ? (
              <button
                type="button"
                aria-expanded={imageExpanded}
                onClick={() => setImageExpanded(!imageExpanded)}
              >
                {heading}
              </button>
            ) : canRenderInlineDiff ? (
              <button
                type="button"
                aria-expanded={inlineDiffExpanded}
                className={cn("text-left text-foreground", workToneClass(workEntry.tone))}
                onClick={() => {
                  if (!window.getSelection()?.isCollapsed) return;
                  chatDiffContext.onToggleFileChangeDiff(workEntry.id);
                }}
              >
                {heading}
              </button>
            ) : detailExpandable ? (
              <button
                type="button"
                aria-expanded={detailExpanded}
                data-slot="work-entry-detail-toggle"
                className={cn(
                  "rounded-sm text-left text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  workToneClass(workEntry.tone),
                )}
                onClick={(event) => {
                  if (isSelectingTextIn(event)) return;
                  onToggleDetail(workEntry.id);
                }}
              >
                {heading}
              </button>
            ) : (
              <span className={cn("text-foreground", workToneClass(workEntry.tone))}>
                {heading}
              </span>
            )}
            {(workEntry.warningCount ?? 1) > 1 ? (
              <span className="ml-1 rounded-sm bg-secondary px-1 py-0.5 text-2xs tabular-nums text-muted-foreground">
                ×{workEntry.warningCount}
              </span>
            ) : null}
            {inlineFilePreview ? (
              <>
                <span className="text-muted-foreground"> {" - "}</span>
                <button
                  type="button"
                  className="max-w-full cursor-pointer truncate text-left text-muted-foreground underline decoration-dotted underline-offset-2 transition-colors hover:text-foreground hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
                  onClick={() => openFileChip(inlineFilePreview.targetPath)}
                  title={inlineFilePreview.label}
                >
                  {inlineFilePreview.label}
                </button>
                {inlineFilePreview.trailingText ? (
                  <span className="text-muted-foreground">{inlineFilePreview.trailingText}</span>
                ) : null}
              </>
            ) : preview ? (
              <span className="text-muted-foreground"> - {preview}</span>
            ) : null}
          </p>
          {imageExpanded && workEntry.imagePath && workEntry.status !== "failed" && (
            <div className="mt-1 max-w-48">
              <ChatAssetImage
                src={viewedImageAssetSource(workEntry.imagePath)}
                alt="Viewed image"
                cwd={workspaceRoot}
              />
            </div>
          )}
        </div>
        {detailExpandable ? (
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="flex size-5 shrink-0 items-center justify-center rounded-sm text-faint-foreground hover:text-foreground"
            onClick={() => onToggleDetail(workEntry.id)}
          >
            <DetailChevron className="size-3.5" />
          </button>
        ) : null}
      </div>
      {detailExpandable && detailExpanded && workEntry.detail ? (
        <WorkEntryDetailBlock detail={workEntry.detail} />
      ) : null}
      {hasChangedFiles && !previewIsChangedFiles && (
        <div className="mt-1 flex flex-wrap gap-1 pl-7">
          {(fileChangeEntry
            ? fileChangePreviews.slice(0, 4)
            : (workEntry.changedFiles?.slice(0, 4) ?? [])
          ).map((file) => {
            const filePath = typeof file === "string" ? file : file.targetPath;
            const fileLabel = typeof file === "string" ? file : file.displayPath;
            return (
              <FileChip
                key={`${workEntry.id}:${filePath}`}
                path={filePath}
                label={fileLabel}
                title={filePath}
                theme={resolvedTheme}
                size="sm"
                onClick={() => openFileChip(filePath)}
              />
            );
          })}
          {(fileChangeEntry ? fileChangePreviews.length : (workEntry.changedFiles?.length ?? 0)) >
            4 && (
            <span className="px-1 text-2xs text-muted-foreground">
              +
              {(fileChangeEntry
                ? fileChangePreviews.length
                : (workEntry.changedFiles?.length ?? 0)) - 4}
            </span>
          )}
        </div>
      )}
      {!hasChangedFiles && !inlineFilePreview && commandReadFiles.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1 pl-7">
          {commandReadFiles.slice(0, 4).map((file) => (
            <FileChip
              key={`${workEntry.id}:${file.rawPath}`}
              path={file.targetPath}
              label={file.displayPath}
              title={file.rawPath}
              theme={resolvedTheme}
              size="sm"
              onClick={() => openFileChip(file.targetPath)}
            />
          ))}
          {commandReadFiles.length > 4 && (
            <span className="px-1 text-2xs text-muted-foreground">
              +{commandReadFiles.length - 4}
            </span>
          )}
        </div>
      )}
      {canRenderInlineDiff ? (
        <div className="mt-1 flex items-center justify-between gap-2 pl-7 pr-1">
          <span className="text-2xs text-muted-foreground">
            {formatInlineDiffFileCountLabel(inlineDiffFileCount)}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="h-6 px-2 text-2xs text-muted-foreground hover:text-foreground"
            onMouseEnter={() => void preloadInlineDiffComponents()}
            onFocus={() => void preloadInlineDiffComponents()}
            onClick={() => chatDiffContext.onToggleFileChangeDiff(workEntry.id)}
          >
            {inlineDiffExpanded ? "Hide diff" : "Show diff"}
          </Button>
        </div>
      ) : null}
      {inlineDiffExpanded && canRenderExactInlineFileDiff && workEntry.fileChangeId ? (
        <div className="mt-1 pl-6">
          <DiffSurfaceBoundary
            fallback={<div className="py-3 text-xs text-muted-foreground">Loading diff…</div>}
          >
            <InlineExactFileChangeDiff
              workEntryId={workEntry.id}
              threadId={chatDiffContext.threadId}
              fileChangeId={workEntry.fileChangeId}
              workspaceRoot={workspaceRoot}
              resolvedTheme={resolvedTheme}
              onOpenFileChangeDiff={chatDiffContext.onOpenFileChangeDiff}
              fallback={
                canRenderTurnFallbackInlineDiff && workEntry.turnId ? (
                  <InlineFileChangeDiff
                    workEntryId={workEntry.id}
                    threadId={chatDiffContext.threadId}
                    turnId={workEntry.turnId}
                    checkpointTurnCount={fileChangeCheckpointTurnCount}
                    filePaths={fileChangeFiles}
                    workspaceRoot={workspaceRoot}
                    resolvedTheme={resolvedTheme}
                    turnDiffSummary={fileChangeTurnSummary}
                    onOpenTurnDiff={onOpenTurnDiff}
                  />
                ) : null
              }
            />
          </DiffSurfaceBoundary>
        </div>
      ) : inlineDiffExpanded && canRenderTurnFallbackInlineDiff && workEntry.turnId ? (
        <div className="mt-1 pl-6">
          <DiffSurfaceBoundary
            fallback={<div className="py-3 text-xs text-muted-foreground">Loading diff…</div>}
          >
            <InlineFileChangeDiff
              workEntryId={workEntry.id}
              threadId={chatDiffContext.threadId}
              turnId={workEntry.turnId}
              checkpointTurnCount={fileChangeCheckpointTurnCount}
              filePaths={fileChangeFiles}
              workspaceRoot={workspaceRoot}
              resolvedTheme={resolvedTheme}
              turnDiffSummary={fileChangeTurnSummary}
              onOpenTurnDiff={onOpenTurnDiff}
            />
          </DiffSurfaceBoundary>
        </div>
      ) : null}
    </div>
  );
});

const SubagentWorkEntryRow = memo(function SubagentWorkEntryRow(props: {
  workEntry: TimelineWorkEntry;
  turnDiffSummaryByTurnId: Map<TurnId, TurnDiffSummary>;
  workspaceRoot: string | undefined;
  markdownCwd: string | undefined;
}) {
  const { workEntry, turnDiffSummaryByTurnId, workspaceRoot, markdownCwd } = props;
  const isCodexCollaboration = Boolean(workEntry.codexCollaborationTool);
  const responseRows = isCodexCollaboration
    ? deriveCodexCollaborationResponseRows(
        workEntry.subagentReceiverThreadIds ?? [],
        workEntry.subagentStates ?? [],
      )
    : [];
  const isCompletedEmptyWait =
    workEntry.codexCollaborationTool === "wait" &&
    workEntry.status === "completed" &&
    responseRows.length === 0;
  const hasResponseDetails =
    responseRows.length > 0 || Boolean(workEntry.subagentStatesTruncated) || isCompletedEmptyWait;
  const hasCorrelatedAgentPath = Boolean(
    workEntry.subagentPath &&
    workEntry.subagentThreadId &&
    workEntry.subagentReceiverThreadIds?.includes(workEntry.subagentThreadId),
  );
  const [open, setOpen] = useState(Boolean(workEntry.subagentResult) || hasResponseDetails);
  const [userOverrodeOpen, setUserOverrodeOpen] = useState(false);

  useEffect(() => {
    if (userOverrodeOpen) {
      return;
    }
    setOpen(Boolean(workEntry.subagentResult) || hasResponseDetails);
  }, [hasResponseDetails, userOverrodeOpen, workEntry.subagentResult]);

  const iconConfig = workToneIcon(workEntry.tone);
  const EntryIcon = workEntryIcon(workEntry);
  const heading = workEntry.codexCollaborationTool
    ? resolveCodexCollaborationHeading(
        workEntry.codexCollaborationTool,
        workEntry.status,
        workEntry.subagentReceiverThreadIds?.length ?? 0,
      )
    : toolWorkEntryHeading(workEntry);
  const preview =
    (isCodexCollaboration
      ? (workEntry.subagentPrompt ?? workEntry.subagentDescription ?? workEntry.subagentPath)
      : workEntry.subagentDescription) ??
    workEntry.detail ??
    (!isCodexCollaboration ? workEntry.subagentPath : undefined) ??
    workEntry.subagentResult ??
    workEntryPreview(workEntry, turnDiffSummaryByTurnId, workspaceRoot);
  const displayText = preview ? `${heading} - ${preview}` : heading;
  const hasNestedContent = isCodexCollaboration
    ? hasResponseDetails || hasCorrelatedAgentPath
    : Boolean(workEntry.subagentPrompt) ||
      Boolean(workEntry.subagentResult) ||
      Boolean(workEntry.subagentPath) ||
      Boolean(workEntry.subagentThreadId);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setUserOverrodeOpen(true);
    setOpen(nextOpen);
  }, []);

  return (
    <Collapsible className="rounded-lg px-1 py-0.5" open={open} onOpenChange={handleOpenChange}>
      <CollapsibleTrigger
        className={cn(
          "flex min-h-6 w-full items-start gap-2 rounded-md px-0 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
          !hasNestedContent && "cursor-default",
        )}
        disabled={!hasNestedContent}
      >
        <span
          className={cn("flex size-5 shrink-0 items-center justify-center", iconConfig.className)}
        >
          <EntryIcon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1 overflow-hidden">
          <p
            className={cn(
              "truncate text-ui leading-5",
              workToneClass(workEntry.tone),
              preview ? "text-muted-foreground" : "",
            )}
            title={displayText}
          >
            <span className={cn("text-foreground", workToneClass(workEntry.tone))}>{heading}</span>
            {preview && <span className="text-muted-foreground"> - {preview}</span>}
          </p>
          {(workEntry.subagentType || workEntry.subagentModel || workEntry.subagentThreadId) && (
            <div className="mt-1 flex flex-wrap gap-1">
              {workEntry.subagentType && (
                <span className={WORK_META_CHIP_CLASS_NAME}>
                  {/* Claude Code 2.1.317 fork sub-agents carry the conversation; label them plainly. */}
                  {workEntry.subagentType === "fork" ? "Fork" : workEntry.subagentType}
                </span>
              )}
              {workEntry.subagentModel && (
                <span className={cn(WORK_META_CHIP_CLASS_NAME, "font-mono")}>
                  {workEntry.subagentModel}
                  {workEntry.reasoningEffort ? " · " + workEntry.reasoningEffort : ""}
                </span>
              )}
              {workEntry.subagentThreadId && (
                <span
                  className={cn(WORK_META_CHIP_CLASS_NAME, "max-w-48 truncate font-mono")}
                  title={workEntry.subagentThreadId}
                >
                  {workEntry.subagentThreadId}
                </span>
              )}
            </div>
          )}
        </div>
        {hasNestedContent && (
          <ChevronDownIcon
            className={cn(
              "mt-1 size-3.5 shrink-0 text-faint-foreground transition-transform duration-(--duration-fast)",
              open ? "rotate-180" : "",
            )}
          />
        )}
      </CollapsibleTrigger>
      {hasNestedContent && (
        <CollapsiblePanel>
          <div className="mt-1 ml-7 space-y-2 rounded-lg bg-muted/40 p-3">
            {workEntry.subagentPath &&
              (!isCodexCollaboration || (hasCorrelatedAgentPath && responseRows.length === 0)) && (
                <div>
                  <p className="mb-1 text-2xs font-medium text-muted-foreground">Agent</p>
                  <p className="break-all font-mono text-xs text-muted-foreground">
                    {workEntry.subagentPath}
                  </p>
                </div>
              )}
            {workEntry.subagentPrompt && !isCodexCollaboration && (
              <div>
                <p className="mb-1 text-2xs font-medium text-muted-foreground">Tool Call</p>
                <div className="text-ui text-muted-foreground">
                  <ChatMarkdown
                    text={workEntry.subagentPrompt}
                    cwd={markdownCwd}
                    isStreaming={false}
                  />
                </div>
              </div>
            )}
            {isCodexCollaboration &&
              responseRows.map((state) => (
                <div key={state.threadId} data-subagent-state={state.status}>
                  <p className="break-all font-mono text-xs text-muted-foreground">
                    {state.threadId}
                  </p>
                  <p className="text-ui text-muted-foreground">
                    {resolveCodexCollaborationStatusLabel(state.status)}
                    {state.message ? ` - ${state.message}` : ""}
                  </p>
                  {workEntry.subagentPath && workEntry.subagentThreadId === state.threadId ? (
                    <p className="break-all font-mono text-xs text-muted-foreground">
                      {workEntry.subagentPath}
                    </p>
                  ) : null}
                </div>
              ))}
            {isCodexCollaboration &&
            workEntry.codexCollaborationTool === "wait" &&
            workEntry.status === "completed" &&
            responseRows.length === 0 ? (
              <p className="text-ui text-muted-foreground">No agents completed yet.</p>
            ) : null}
            {isCodexCollaboration && workEntry.subagentStatesTruncated ? (
              <p className="text-xs text-muted-foreground">Additional agent details omitted</p>
            ) : null}
            {workEntry.subagentResult && !isCodexCollaboration && (
              <div>
                <p className="mb-1 text-2xs font-medium text-muted-foreground">Result</p>
                <div className="text-ui text-muted-foreground">
                  <ChatMarkdown
                    text={workEntry.subagentResult}
                    cwd={markdownCwd}
                    isStreaming={false}
                  />
                </div>
              </div>
            )}
          </div>
        </CollapsiblePanel>
      )}
    </Collapsible>
  );
});

/**
 * Whether a click ended a drag that selected the clicked control's own text, which is not a
 * toggle. Keyboard clicks (detail 0) and selections elsewhere on the page always toggle.
 */
function isSelectingTextIn(event: ReactMouseEvent<HTMLElement>): boolean {
  const selection = window.getSelection();
  return (
    event.detail > 0 &&
    selection?.isCollapsed === false &&
    event.currentTarget.contains(selection.anchorNode)
  );
}

const ASIDE_LABEL_PREFIX = "Aside: ";

/** A side question and its answer, styled like the other work rows. */
const NativeAsideWorkEntryRow = memo(function NativeAsideWorkEntryRow(props: {
  workEntry: TimelineWorkEntry;
  expanded: boolean;
  onToggle: (workEntryId: string) => void;
}) {
  const { workEntry, expanded, onToggle } = props;
  const question = workEntry.label.startsWith(ASIDE_LABEL_PREFIX)
    ? workEntry.label.slice(ASIDE_LABEL_PREFIX.length)
    : workEntry.label;
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  const heading = (
    <>
      <span className="flex size-5 shrink-0 items-center justify-center text-foreground">
        <MessageCircleQuestionIcon aria-hidden="true" className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1 truncate text-ui leading-6" title={question}>
        <span className="text-foreground">Aside</span>
        {question ? <span className="text-muted-foreground"> - {question}</span> : null}
      </span>
    </>
  );
  // Without an answer yet there is nothing to expand, so the row is plain text.
  if (!workEntry.detail) {
    return (
      <div data-slot="native-aside" className="rounded-lg px-1 py-0.5">
        <div className="flex min-h-6 w-full min-w-0 items-center gap-2">{heading}</div>
      </div>
    );
  }
  return (
    <div data-slot="native-aside" className="rounded-lg px-1 py-0.5">
      <button
        type="button"
        aria-expanded={expanded}
        className="flex min-h-6 w-full min-w-0 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={(event) => {
          if (isSelectingTextIn(event)) return;
          onToggle(workEntry.id);
        }}
      >
        {heading}
        <Chevron aria-hidden="true" className="size-3.5 shrink-0 text-faint-foreground" />
      </button>
      {expanded ? (
        <p className="mt-1 whitespace-pre-wrap pl-7 text-ui text-foreground">{workEntry.detail}</p>
      ) : null}
    </div>
  );
});

export const WorkEntryRow = memo(function WorkEntryRow(props: {
  timestampFormat: TimestampFormat;
  workEntry: TimelineWorkEntry;
  expandMcpToolCalls: boolean;
  expandMcpByDefault: boolean;
  turnDiffSummaryByTurnId: Map<TurnId, TurnDiffSummary>;
  workspaceRoot: string | undefined;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  showFileChangeDiffsInline: boolean;
  chatDiffContext: ChatDiffContext;
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  /** The row's full detail is open (output, error text, an aside's answer). */
  detailExpanded: boolean;
  onToggleDetail: (workEntryId: string) => void;
}) {
  const { workEntry } = props;
  const { threadId, approvalActions } = useTimelineRowContext();
  const htmlRenderVersions = useHtmlRenderVersions();
  if (workEntry.pendingApproval)
    return (
      <Suspense
        fallback={
          <pre className="whitespace-pre-wrap text-xs">
            {workEntry.pendingApproval.detail || "Waiting for approval"}
          </pre>
        }
      >
        <TimelinePendingApprovalRow
          approval={workEntry.pendingApproval}
          actions={approvalActions}
        />
      </Suspense>
    );
  if (workEntry.activityKind === "session.context-reset") {
    return (
      <div
        role="separator"
        aria-label="New session"
        className="my-4 flex items-center gap-3 text-xs text-muted-foreground"
      >
        <div className="h-px flex-1 bg-border" />
        <span>New session</span>
        <div className="h-px flex-1 bg-border" />
      </div>
    );
  }
  if (workEntry.activityKind === "native.aside") {
    return (
      <NativeAsideWorkEntryRow
        workEntry={workEntry}
        expanded={props.detailExpanded}
        onToggle={props.onToggleDetail}
      />
    );
  }
  const timestamp = (className: string) => (
    <time
      dateTime={workEntry.createdAt}
      title={new Date(workEntry.createdAt).toLocaleString()}
      className={cn(
        "text-2xs tabular-nums text-muted-foreground opacity-0 transition-opacity duration-(--duration-fast) group-hover/work-entry:opacity-100 group-focus-within/work-entry:opacity-100 pointer-coarse:opacity-100",
        className,
      )}
    >
      {formatTimestamp(workEntry.createdAt, props.timestampFormat)}
    </time>
  );
  const durationMs = workEntryDurationMs(workEntry);
  // A bordered MCP card spans the full row and keeps its time in the duration tooltip; a
  // time in the shared right gutter overlapped the card's corner whenever it was wider.
  const mcpCard =
    !workEntry.diagnostic && workEntry.itemType === "mcp_tool_call" && props.expandMcpToolCalls;
  const ownsTimestamp = mcpCard || Boolean(workEntry.userInput);
  const renderHtmlRenderEntry = (reference: NonNullable<TimelineWorkEntry["htmlRender"]>) => {
    const frame = (
      <HtmlRenderFrame
        reference={reference}
        threadId={threadId}
        onImageExpand={props.onImageExpand}
      />
    );
    const newest = htmlRenderVersions?.newest.get(reference.attachmentId);
    return newest !== undefined && htmlRenderVersions ? (
      <SupersededHtmlRender
        title={reference.title}
        onShowNewest={() => htmlRenderVersions.show(newest)}
      >
        {frame}
      </SupersededHtmlRender>
    ) : (
      frame
    );
  };
  const row = workEntry.userInput ? (
    <UserInputCard userInput={workEntry.userInput} timestamp={timestamp("shrink-0")} />
  ) : workEntry.mcpApp && threadId ? (
    <McpAppFrame app={workEntry.mcpApp} threadId={threadId} />
  ) : workEntry.htmlRender ? (
    renderHtmlRenderEntry(workEntry.htmlRender)
  ) : workEntry.diagnostic ? (
    <DiagnosticWorkEntryRow workEntry={workEntry} />
  ) : workEntry.hookApproval ? (
    <HookApprovalWorkEntryRow
      label={workEntry.label}
      threadId={threadId}
      instanceId={workEntry.hookApproval.instanceId}
    >
      <NestedDiagnosticList diagnostics={workEntry.hookApproval.entries} />
    </HookApprovalWorkEntryRow>
  ) : workEntry.itemType === "collab_agent_tool_call" ? (
    <SubagentWorkEntryRow
      workEntry={workEntry}
      turnDiffSummaryByTurnId={props.turnDiffSummaryByTurnId}
      workspaceRoot={props.workspaceRoot}
      markdownCwd={props.markdownCwd}
    />
  ) : mcpCard ? (
    <McpToolCallGroupCard
      entries={[workEntry]}
      expandByDefault={props.expandMcpByDefault}
      markdownCwd={props.markdownCwd}
      timestampFormat={props.timestampFormat}
      onImageExpand={props.onImageExpand}
    />
  ) : (
    <SimpleWorkEntryRow
      workEntry={workEntry}
      turnDiffSummaryByTurnId={props.turnDiffSummaryByTurnId}
      workspaceRoot={props.workspaceRoot}
      resolvedTheme={props.resolvedTheme}
      showFileChangeDiffsInline={props.showFileChangeDiffsInline}
      chatDiffContext={props.chatDiffContext}
      onOpenTurnDiff={props.onOpenTurnDiff}
      detailExpanded={props.detailExpanded}
      onToggleDetail={props.onToggleDetail}
    />
  );
  // The gutter shows how long the call took; hovering swaps in when it happened.
  const showDuration = !ownsTimestamp && shouldShowWorkEntryDuration(workEntry, durationMs);

  return (
    <div className={cn("group/work-entry relative min-w-0", !ownsTimestamp && "pr-14")}>
      {showDuration ? (
        <span
          data-slot="work-entry-duration"
          className="pointer-events-none absolute right-1 top-1.5 text-2xs tabular-nums text-muted-foreground transition-opacity duration-(--duration-fast) group-hover/work-entry:opacity-0 group-focus-within/work-entry:opacity-0 pointer-coarse:hidden"
        >
          {formatDuration(durationMs)}
        </span>
      ) : null}
      {ownsTimestamp ? null : timestamp("absolute right-1 top-1.5")}
      {row}
      {/* MCP cards list their calls' diagnostics under each call. */}
      {!mcpCard && workEntry.nestedDiagnostics && workEntry.nestedDiagnostics.length > 0 ? (
        <NestedDiagnosticList diagnostics={workEntry.nestedDiagnostics} />
      ) : null}
    </div>
  );
});
