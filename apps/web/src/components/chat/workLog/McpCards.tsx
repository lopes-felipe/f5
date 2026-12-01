import { appIconUrl, useAppIcon } from "../../../appIcon";
import { isAutomationEntryFailed } from "../AutomationSessionCard.logic";
import { McpToolCallDetails } from "../McpToolCallDetails";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { formatDuration, formatElapsed } from "../../../session-logic";
import { attachmentPreviewUrlForId } from "../../../orchestrationState";
import {
  BanIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleStopIcon,
  FigmaIcon,
  LoaderCircleIcon,
  type LucideIcon,
  SlackIcon,
  XIcon,
} from "lucide-react";
import { ClaudeAI, GitHubIcon, LinearIcon, McpIcon, NotionIcon } from "../../Icons";
import {
  mcpAggregateStatus,
  mcpServerIconKind,
  mcpServerTint,
  summarizeMcpResult,
  type McpCallDisplayStatus,
} from "../../../lib/mcpServerDisplay";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "../ExpandedImagePreview";
import {
  type TimelineWorkEntry,
  batchPullRequestHeading,
  formatMcpToolHeading,
  toolWorkEntryHeading,
} from "../timeline/timelineWorkEntryHelpers";
import {
  mcpServerMonogram,
  parseJsonObject,
  summarizeToolInputPairs,
} from "../MessagesTimeline.logic";
import { useNowIso } from "../../../lib/nowTicker";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "../../../appSettings";
import { formatTimestamp } from "../../../timestampFormat";
import { NestedDiagnosticList } from "./DiagnosticRows";
import { useTimelineRowContext } from "./timelineRowContext";

// The theme's one six-hue palette; status colors would read as call outcomes.
const MCP_SERVER_TINT_CLASS_NAMES: Record<number, string> = {
  1: "border-effort-low/45 bg-effort-low/20",
  2: "border-effort-medium/45 bg-effort-medium/20",
  3: "border-effort-high/45 bg-effort-high/20",
  4: "border-effort-xhigh/45 bg-effort-xhigh/20",
  5: "border-effort-max/45 bg-effort-max/20",
  6: "border-effort-deepest/45 bg-effort-deepest/20",
};

function McpServerIcon(props: { serverName: string; label: string }) {
  const kind = mcpServerIconKind(props.serverName, props.label);
  const tileClassName =
    "flex size-5.5 shrink-0 items-center justify-center rounded-md border text-foreground";
  if (kind === "monogram") {
    return (
      <span
        aria-hidden="true"
        data-mcp-server-icon="monogram"
        className={cn(
          tileClassName,
          "text-2xs font-semibold",
          MCP_SERVER_TINT_CLASS_NAMES[mcpServerTint(props.serverName)],
        )}
      >
        {mcpServerMonogram(props.label)}
      </span>
    );
  }
  const glyphClassName = "size-3.5";
  return (
    <span
      aria-hidden="true"
      data-mcp-server-icon={kind}
      className={cn(tileClassName, "border-border/70 bg-background/60")}
    >
      {kind === "github" ? (
        <GitHubIcon className={glyphClassName} />
      ) : kind === "linear" ? (
        <LinearIcon className={glyphClassName} />
      ) : kind === "notion" ? (
        <NotionIcon className={glyphClassName} />
      ) : kind === "slack" ? (
        <SlackIcon className={glyphClassName} />
      ) : kind === "figma" ? (
        <FigmaIcon className={glyphClassName} />
      ) : kind === "claude" ? (
        <ClaudeAI className={glyphClassName} />
      ) : (
        <AppIconGlyph className={cn(glyphClassName, "rounded-xs")} />
      )}
    </span>
  );
}

/** F5's own servers carry the app icon the person chose. */
function AppIconGlyph(props: { className: string }) {
  const { id } = useAppIcon();
  return <img src={appIconUrl(id, 32)} alt="" className={props.className} />;
}

const MCP_CALL_STATUS_PRESENTATION: Record<
  McpCallDisplayStatus,
  { label: string; Icon: LucideIcon; iconClassName: string; accentClassName: string }
> = {
  running: {
    label: "Running",
    Icon: LoaderCircleIcon,
    iconClassName: "animate-spin text-info motion-reduce:animate-none",
    accentClassName: "border-l-info/70",
  },
  completed: {
    label: "Completed",
    Icon: CheckIcon,
    iconClassName: "text-success",
    accentClassName: "border-l-success/70",
  },
  failed: {
    label: "Failed",
    Icon: XIcon,
    iconClassName: "text-destructive",
    accentClassName: "border-l-destructive/80",
  },
  interrupted: {
    label: "Interrupted",
    Icon: CircleStopIcon,
    iconClassName: "text-warning",
    accentClassName: "border-l-warning/70",
  },
  declined: {
    label: "Declined",
    Icon: BanIcon,
    iconClassName: "text-muted-foreground",
    accentClassName: "border-l-border",
  },
};

export function mcpCallDisplayStatus(
  entry: TimelineWorkEntry,
  threadWorking: boolean,
): McpCallDisplayStatus {
  // Matches automation step drawers: a declined call isn't a failure.
  if (isAutomationEntryFailed(entry)) return "failed";
  if (entry.status === "declined") return "declined";
  // On an idle thread a running call is a completion that never arrived.
  if (entry.status === "inProgress") return threadWorking ? "running" : "interrupted";
  return "completed";
}

function mcpCallFinishedAt(entry: TimelineWorkEntry): string {
  return entry.completedAt ?? entry.createdAt;
}

/** From the first call's start to the last call's finish. */
function mcpCallGroupSpan(entries: ReadonlyArray<TimelineWorkEntry>): string | null {
  const starts = entries.map((entry) => Date.parse(entry.startedAt ?? entry.createdAt));
  const ends = entries.map((entry) => Date.parse(mcpCallFinishedAt(entry)));
  const spanMs = Math.max(...ends) - Math.min(...starts);
  return Number.isFinite(spanMs) && spanMs > 0 ? formatDuration(spanMs) : null;
}

/**
 * Back-to-back MCP calls of a turn share one card: an "MCP" header, then a row per call
 * that expands on its own. The accent follows the most telling status in the card.
 */
export const McpToolCallGroupCard = memo(function McpToolCallGroupCard(props: {
  entries: ReadonlyArray<TimelineWorkEntry>;
  expandByDefault: boolean;
  markdownCwd: string | undefined;
  timestampFormat: TimestampFormat;
  onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const { isWorking } = useTimelineRowContext();
  const aggregate = mcpAggregateStatus(
    props.entries.map((entry) => mcpCallDisplayStatus(entry, isWorking)),
  );
  const callCount = props.entries.length;
  const span = callCount > 1 && aggregate !== "running" ? mcpCallGroupSpan(props.entries) : null;
  return (
    <div
      className={cn(
        "group rounded-xl border border-l-2 border-border/60 bg-card/35",
        MCP_CALL_STATUS_PRESENTATION[aggregate].accentClassName,
      )}
      data-slot="mcp-tool-card"
      data-mcp-call-count={callCount}
    >
      <div
        className="flex min-h-6 items-center gap-1.5 border-b border-border/60 px-3 py-1 text-2xs text-muted-foreground"
        data-testid="mcp-card-header"
      >
        <McpIcon aria-hidden="true" className="size-3" />
        <span className="font-semibold tracking-wide">MCP</span>
        {callCount > 1 ? (
          <span className="ml-auto tabular-nums" data-testid="mcp-card-call-count">
            {callCount} calls{span ? ` · ${span}` : ""}
          </span>
        ) : null}
      </div>
      <div className="divide-y divide-border/60">
        {props.entries.map((entry) => (
          <McpToolCallRow
            key={entry.id}
            workEntry={entry}
            expandByDefault={props.expandByDefault}
            markdownCwd={props.markdownCwd}
            timestampFormat={props.timestampFormat}
            threadWorking={isWorking}
            onImageExpand={props.onImageExpand}
          />
        ))}
      </div>
    </div>
  );
});

const McpToolCallRow = memo(function McpToolCallRow(props: {
  workEntry: TimelineWorkEntry;
  expandByDefault: boolean;
  markdownCwd: string | undefined;
  timestampFormat: TimestampFormat;
  /** A running call on an idle thread (a lost completion) stops counting. */
  threadWorking: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const { workEntry, markdownCwd, expandByDefault, onImageExpand } = props;
  const hasNestedContent = Boolean(workEntry.mcpInput) || Boolean(workEntry.mcpResult);
  const defaultOpen = hasNestedContent && expandByDefault;
  const [open, setOpen] = useState(defaultOpen);
  const [userOverrodeOpen, setUserOverrodeOpen] = useState(false);

  useEffect(() => {
    if (userOverrodeOpen) {
      return;
    }
    setOpen(defaultOpen);
  }, [defaultOpen, userOverrodeOpen]);

  // The tooltip keeps the fuller "MCP Call - <server>: <tool>" phrasing.
  const hoverTitle = toolWorkEntryHeading(workEntry);
  const serverName = workEntry.mcpServerName;
  const serverLabel = workEntry.mcpServerLabel ?? serverName;
  const toolName = workEntry.mcpToolName ?? formatMcpToolHeading(workEntry);
  const status = mcpCallDisplayStatus(workEntry, props.threadWorking);
  const failed = status === "failed";
  const running = status === "running";
  const statusPresentation = MCP_CALL_STATUS_PRESENTATION[status];
  // Only a running call subscribes to the shared clock.
  const nowIso = useNowIso(running);
  const startedAt = workEntry.startedAt ?? workEntry.createdAt;
  const finishedMs =
    workEntry.startedAt && status !== "interrupted"
      ? Date.parse(mcpCallFinishedAt(workEntry)) - Date.parse(workEntry.startedAt)
      : Number.NaN;
  const duration = running
    ? formatElapsed(startedAt, nowIso)
    : finishedMs > 0
      ? formatDuration(finishedMs)
      : null;
  const inputSummary = useMemo(() => {
    const input = parseJsonObject(workEntry.mcpInput);
    return input ? summarizeToolInputPairs(input, { quoteStrings: true }) : null;
  }, [workEntry.mcpInput]);
  const resultPreview = useMemo(
    () =>
      running
        ? null
        : summarizeMcpResult(workEntry.mcpResult, parseJsonObject, (input) =>
            summarizeToolInputPairs(input, { quoteStrings: true }),
          ),
    [running, workEntry.mcpResult],
  );

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setUserOverrodeOpen(true);
    setOpen(nextOpen);
  }, []);

  return (
    <Collapsible
      open={open}
      onOpenChange={handleOpenChange}
      data-slot="mcp-tool-call"
      data-status={status}
    >
      <CollapsibleTrigger
        className={cn(
          "flex w-full items-center gap-2.5 px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          !hasNestedContent && "cursor-default",
        )}
        disabled={!hasNestedContent}
        title={hoverTitle}
      >
        <statusPresentation.Icon
          role="img"
          aria-label={statusPresentation.label}
          className={cn("size-3.5 shrink-0", statusPresentation.iconClassName)}
        />
        <McpServerIcon serverName={serverName ?? toolName} label={serverLabel ?? toolName} />
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-ui">
          {serverLabel ? (
            <span className="shrink-0 text-muted-foreground">{serverLabel} ›</span>
          ) : null}
          <span className="min-w-0 truncate font-medium text-foreground">
            {batchPullRequestHeading(workEntry) ?? toolName}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2 text-2xs text-muted-foreground tabular-nums">
          {duration ? (
            <span
              title={`Started ${formatTimestamp(startedAt, props.timestampFormat)} · since the call started, including input streaming and any approval wait`}
            >
              {duration}
            </span>
          ) : (
            // Without a start time there's no duration to carry the time in its tooltip.
            <span data-testid="mcp-call-time">
              {formatTimestamp(workEntry.createdAt, props.timestampFormat)}
            </span>
          )}
          {hasNestedContent ? (
            <ChevronDownIcon
              aria-hidden="true"
              className={cn(
                "size-3.5 text-faint-foreground transition-transform duration-(--duration-fast)",
                !open && "-rotate-90",
              )}
            />
          ) : null}
        </span>
      </CollapsibleTrigger>
      {!open && inputSummary ? (
        <p
          className="-mt-1 truncate px-3 pb-2 pl-17 text-xs text-muted-foreground"
          data-testid="mcp-input-summary"
        >
          {inputSummary}
        </p>
      ) : null}
      {!open && resultPreview ? (
        <p
          className={cn(
            "-mt-1 truncate px-3 pb-2 pl-17 font-mono text-xs",
            failed ? "text-destructive-foreground" : "text-muted-foreground",
          )}
          data-testid="mcp-result-preview"
        >
          {failed ? resultPreview : `→ ${resultPreview}`}
        </p>
      ) : null}
      {workEntry.nestedDiagnostics && workEntry.nestedDiagnostics.length > 0 ? (
        <NestedDiagnosticList
          diagnostics={workEntry.nestedDiagnostics}
          className="mr-3 mb-2 ml-17"
        />
      ) : null}
      {workEntry.mcpImages && workEntry.mcpImages.length > 0 ? (
        <div className="flex flex-wrap gap-2 px-3 pb-2.5 pl-17" data-testid="mcp-tool-images">
          {workEntry.mcpImages.map((image) => {
            const url = attachmentPreviewUrlForId(image.attachmentId);
            return (
              // Attachment URLs need the app's session, so open them in the in-app viewer;
              // a plain link handed them to the system browser, which got a 401.
              <button
                key={image.attachmentId}
                type="button"
                className="cursor-zoom-in rounded-md"
                aria-label="Preview tool result screenshot"
                onClick={() => {
                  const preview = buildExpandedImagePreview(
                    (workEntry.mcpImages ?? []).map((candidate, candidateIndex) => ({
                      id: candidate.attachmentId,
                      name: `Screenshot ${candidateIndex + 1}`,
                      mimeType: candidate.mimeType,
                      previewUrl: attachmentPreviewUrlForId(candidate.attachmentId),
                    })),
                    image.attachmentId,
                  );
                  if (preview) onImageExpand(preview);
                }}
              >
                <img
                  src={url}
                  alt="Tool result screenshot"
                  loading="lazy"
                  className="h-24 max-w-64 rounded-md border border-border object-cover object-top"
                />
              </button>
            );
          })}
          {workEntry.mcpImagesOmitted ? (
            <span className="self-end text-2xs text-muted-foreground">
              +{workEntry.mcpImagesOmitted} not shown
            </span>
          ) : null}
        </div>
      ) : null}
      {hasNestedContent && (
        <CollapsiblePanel>
          <div className="border-t border-border/60 px-3 py-3 pl-17">
            <McpToolCallDetails
              mcpInput={workEntry.mcpInput}
              mcpResult={workEntry.mcpResult}
              markdownCwd={markdownCwd}
              failed={failed}
            />
          </div>
        </CollapsiblePanel>
      )}
    </Collapsible>
  );
});
