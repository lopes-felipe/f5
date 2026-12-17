import { AutomationSessionCard } from "../AutomationSessionCard";
import { formatDuration } from "../../../session-logic";
import { ChevronDownIcon, ChevronRightIcon, EllipsisIcon } from "lucide-react";
import { SectionLabel } from "../../ui/section-label";
import { writeTextToClipboard } from "../../../hooks/useCopyToClipboard";
import { Badge } from "../../ui/badge";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { toastManager } from "../../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../../ui/toggle-group";
import { Button } from "../../ui/button";
import { type TimelineWorkEntry, toolWorkEntryHeading } from "../timeline/timelineWorkEntryHelpers";
import {
  applyWorkLogFilterToEntry,
  hasWorkGroupMarkdownContent,
  isFileChangeWorkEntry,
  summarizeWorkGroupIssues,
  formatWorkGroupIssueCount,
  type WorkGroupIssues,
  formatWorkGroupMarkdown,
  WORK_ENTRY_DURATION_MIN_MS,
} from "../MessagesTimeline.logic";
import { cn } from "~/lib/utils";
import { type WorkLogFilter } from "../../../appSettings";
import { WORK_LOG_PAGE_SIZE } from "../workLogConstants";
import { NestedDiagnosticList } from "./DiagnosticRows";
import { McpToolCallGroupCard } from "./McpCards";
import {
  useTimelineRowContext,
  type TimelineRowExternalsOf,
  type WorkTimelineRow,
} from "../timelineRowContext";
import { WorkEntryRow } from "./WorkEntryRows";

function resolveStandaloneExpandedMcpWorkEntry(
  groupedEntries: TimelineWorkEntry[],
  options: { settingsExpandMcpToolCalls: boolean },
): TimelineWorkEntry | null {
  if (!options.settingsExpandMcpToolCalls || groupedEntries.length !== 1) {
    return null;
  }
  const [entry] = groupedEntries;
  return entry?.itemType === "mcp_tool_call" ? entry : null;
}

interface WorkGroupRenderState {
  groupLabel: string;
  hasOverflow: boolean;
  hiddenCount: number;
  isExpanded: boolean;
  paginatedEntryCount: number;
  showHeader: boolean;
  visibleEntries: TimelineWorkEntry[];
}

function resolveWorkGroupRenderState(
  groupedEntries: TimelineWorkEntry[],
  revealedEntryCount: number,
): WorkGroupRenderState {
  const paginatedEntries = groupedEntries.filter((entry) => !isFileChangeWorkEntry(entry));
  const hasOverflow = paginatedEntries.length > WORK_LOG_PAGE_SIZE;
  const normalizedRevealCount = Math.max(WORK_LOG_PAGE_SIZE, revealedEntryCount);
  const visiblePaginatedEntries = hasOverflow
    ? paginatedEntries.slice(-Math.min(paginatedEntries.length, normalizedRevealCount))
    : paginatedEntries;
  const visiblePaginatedEntrySet = new Set(visiblePaginatedEntries);
  const visibleEntries = hasOverflow
    ? groupedEntries.filter(
        (entry) => isFileChangeWorkEntry(entry) || visiblePaginatedEntrySet.has(entry),
      )
    : groupedEntries;
  const hiddenCount = paginatedEntries.length - visiblePaginatedEntries.length;
  const onlyToolEntries = groupedEntries.every((entry) => entry.tone === "tool");
  return {
    groupLabel: onlyToolEntries ? "Tool calls" : "Work Log",
    hasOverflow,
    hiddenCount,
    isExpanded: hasOverflow && hiddenCount === 0,
    paginatedEntryCount: paginatedEntries.length,
    showHeader: hasOverflow || !onlyToolEntries,
    visibleEntries,
  };
}

// Session cards fold their calls' rows, so correlated hook and review results move into the card.
const renderAutomationDiagnostics = (diagnostics: ReadonlyArray<TimelineWorkEntry>) => (
  <NestedDiagnosticList diagnostics={diagnostics} className="ml-0" />
);

/** Error and warning counts beside a work group's summary; errors never fold into "N more". */
function WorkGroupIssuePills(props: { issues: WorkGroupIssues }) {
  const { errorCount, warningCount } = props.issues;
  if (errorCount === 0 && warningCount === 0) return null;
  // The separators keep a button's accessible name from running the summary into the counts.
  return (
    <>
      <span className="sr-only">, </span>
      <span data-slot="work-group-issues" className="flex shrink-0 items-center gap-1">
        {errorCount > 0 ? (
          <Badge size="sm" variant="error" className="rounded-full px-1.5 tabular-nums">
            {formatWorkGroupIssueCount(errorCount, "error")}
          </Badge>
        ) : null}
        {errorCount > 0 && warningCount > 0 ? <span className="sr-only">, </span> : null}
        {warningCount > 0 ? (
          <Badge size="sm" variant="warning" className="rounded-full px-1.5 tabular-nums">
            {formatWorkGroupIssueCount(warningCount, "warning")}
          </Badge>
        ) : null}
      </span>
    </>
  );
}

/** How long a work group ran, beside its summary; hidden below a second. */
function WorkGroupDuration(props: { durationMs: number | undefined }) {
  if (props.durationMs === undefined || props.durationMs < WORK_ENTRY_DURATION_MIN_MS) return null;
  return (
    <span
      data-slot="work-group-duration"
      className="ml-auto shrink-0 pl-1 text-2xs font-normal tabular-nums text-muted-foreground"
    >
      {formatDuration(props.durationMs)}
    </span>
  );
}

/** "⋯" menu that copies a work group as Markdown, for an issue, a review or another chat. */
function WorkGroupCopyMenu(props: {
  entries: ReadonlyArray<TimelineWorkEntry>;
  issues: WorkGroupIssues;
  durationMs: number | undefined;
  className?: string;
}) {
  const copy = (issuesOnly: boolean) => {
    const markdown = formatWorkGroupMarkdown(props.entries, {
      issuesOnly,
      durationMs: props.durationMs,
      headingOf: toolWorkEntryHeading,
    });
    writeTextToClipboard(markdown).then(
      () =>
        toastManager.add({
          type: "success",
          title: issuesOnly ? "Copied the work log's issues" : "Copied the work log",
        }),
      () => toastManager.add({ type: "error", title: "Could not copy the work log" }),
    );
  };
  const hasIssues = props.issues.errorCount > 0 || props.issues.warningCount > 0;
  // A group of thinking rows alone would copy an empty heading.
  if (!hasWorkGroupMarkdownContent(props.entries)) return null;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Work log actions"
            data-slot="work-group-menu"
            className={cn("size-5 shrink-0 text-muted-foreground", props.className)}
          />
        }
      >
        <EllipsisIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end" side="bottom" sideOffset={4} className="min-w-44">
        <MenuItem onClick={() => copy(false)}>Copy as Markdown</MenuItem>
        {hasIssues ? <MenuItem onClick={() => copy(true)}>Copy issues only</MenuItem> : null}
      </MenuPopup>
    </Menu>
  );
}

const WORK_LOG_FILTER_CHIPS: ReadonlyArray<{ value: WorkLogFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "tools", label: "Tools" },
  { value: "hooks", label: "Hooks" },
  { value: "issues", label: "Issues" },
];

/** Filters this thread's work log; the Settings value stays the default for other threads. */
function WorkLogFilterChips(props: {
  value: WorkLogFilter;
  showHooks: boolean;
  onChange: (filter: WorkLogFilter) => void;
}) {
  return (
    <ToggleGroup
      variant="outline"
      size="xs"
      aria-label="Filter work log"
      data-slot="work-log-filter"
      className="p-px"
      value={[props.value]}
      onValueChange={(value) => {
        const next = WORK_LOG_FILTER_CHIPS.find((chip) => chip.value === value[0]);
        // Pressing the active chip again would leave no selection; keep it.
        if (next) props.onChange(next.value);
      }}
    >
      {WORK_LOG_FILTER_CHIPS.filter((chip) => chip.value !== "hooks" || props.showHooks).map(
        (chip) => (
          <ToggleGroupItem
            key={chip.value}
            value={chip.value}
            className="h-5 min-w-0 px-1.5 text-2xs sm:h-5 sm:min-w-0"
          >
            {chip.label}
          </ToggleGroupItem>
        ),
      )}
    </ToggleGroup>
  );
}

export function WorkGroupRowContent(props: {
  row: WorkTimelineRow;
  externals: TimelineRowExternalsOf<"work">;
}) {
  "use memo";
  const { row, externals } = props;
  const {
    actions,
    canSetWorkGroupExpanded,
    canShowAllWorkGroup,
    collapseCompletedWorkLogs,
    expandMcpToolCallCardsByDefault,
    expandMcpToolCalls,
    markdownCwd,
    resolvedTheme,
    showFileChangeDiffsInline,
    timestampFormat,
    threadHasHookEntries,
    workspaceRoot,
  } = useTimelineRowContext();
  const groupId = row.id;
  const appEntries = row.groupedEntries.filter((entry) => entry.mcpApp);
  const logEntries = row.groupedEntries.filter((entry) => !entry.mcpApp);
  const { workLogFilter } = externals;
  const filterActive = workLogFilter !== "all";
  // Only plain groups filter; automation, MCP and standalone cards keep every row.
  const filteredLogEntries = filterActive
    ? logEntries.flatMap((entry) => applyWorkLogFilterToEntry(entry, workLogFilter) ?? [])
    : logEntries;
  const hiddenByFilterCount = logEntries.length - filteredLogEntries.length;
  const groupState = resolveWorkGroupRenderState(filteredLogEntries, externals.expandedCount);
  const entryProps = {
    timestampFormat,
    expandMcpToolCalls,
    expandMcpByDefault: expandMcpToolCallCardsByDefault,
    turnDiffSummaryByTurnId: externals.turnDiffSummaryByTurnId,
    workspaceRoot,
    markdownCwd,
    resolvedTheme,
    showFileChangeDiffsInline,
    chatDiffContext: externals.chatDiffContext,
    onOpenTurnDiff: actions.onOpenTurnDiff,
    onImageExpand: actions.onImageExpand,
    onToggleDetail: actions.onToggleWorkEntryDetail,
  };
  const appRows = appEntries.map((entry) => (
    <WorkEntryRow
      key={`app:${entry.id}`}
      workEntry={entry}
      detailExpanded={externals.expandedDetailIds.has(entry.id)}
      {...entryProps}
    />
  ));
  const loadEarlierControl = externals.containsOlderActivityBoundary ? (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      disabled={externals.loadingEarlierWork}
      onClick={() => actions.onLoadEarlierWork(groupId)}
    >
      {externals.loadingEarlierWork ? "Loading earlier work\u2026" : "Load earlier work"}
    </Button>
  ) : null;
  if (!logEntries.length)
    return (
      <div className="min-w-0 space-y-2">
        {loadEarlierControl}
        {appRows}
      </div>
    );
  // Automation cards stay visible across turns; only their steps collapse.
  if (row.automationSurface) {
    return (
      <div className="min-w-0 px-1 py-0.5">
        <AutomationSessionCard
          surface={row.automationSurface}
          entries={row.groupedEntries}
          active={row.automationActive ?? false}
          renderDiagnostics={renderAutomationDiagnostics}
          timestampFormat={timestampFormat}
          markdownCwd={markdownCwd}
          onImageExpand={actions.onImageExpand}
        />
        {loadEarlierControl}
      </div>
    );
  }
  // MCP cards stay visible across turns like automation cards; only their rows expand.
  if (row.mcpGroup && !appEntries.length) {
    return (
      <div className="min-w-0 px-1 py-0.5">
        <McpToolCallGroupCard
          entries={logEntries}
          expandByDefault={expandMcpToolCallCardsByDefault}
          markdownCwd={markdownCwd}
          timestampFormat={timestampFormat}
          onImageExpand={actions.onImageExpand}
        />
        {loadEarlierControl}
      </div>
    );
  }
  const expanded = externals.collapseOverride ?? !(row.isPriorTurn && collapseCompletedWorkLogs);
  const canCollapse = row.isPriorTurn && canSetWorkGroupExpanded;
  const standaloneExpandedMcpEntry =
    row.groupedEntries.length === 1 &&
    (row.groupedEntries[0]?.usageLimited ||
      row.groupedEntries[0]?.htmlRender ||
      row.groupedEntries[0]?.mcpApp ||
      row.groupedEntries[0]?.activityKind === "session.context-reset" ||
      row.groupedEntries[0]?.activityKind === "user-input.resolved" ||
      row.groupedEntries[0]?.userInput)
      ? row.groupedEntries[0]
      : resolveStandaloneExpandedMcpWorkEntry(row.groupedEntries, {
          settingsExpandMcpToolCalls: expandMcpToolCalls,
        });

  if (!appEntries.length && standaloneExpandedMcpEntry) {
    return (
      <div className="min-w-0 px-1 py-0.5">
        <WorkEntryRow
          workEntry={standaloneExpandedMcpEntry}
          detailExpanded={externals.expandedDetailIds.has(standaloneExpandedMcpEntry.id)}
          {...entryProps}
        />
        {loadEarlierControl}
      </div>
    );
  }

  const clearFilterButton = (
    <button
      type="button"
      data-slot="work-log-clear-filter"
      className="rounded-sm text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => actions.setWorkLogFilter("all")}
    >
      Show all
    </button>
  );
  const showHeader = groupState.showHeader || canCollapse || filterActive;
  const canShowAll = canShowAllWorkGroup && groupState.hiddenCount > WORK_LOG_PAGE_SIZE;
  const filterCount = (
    <span className="ml-1.5 tabular-nums" data-slot="work-log-filter-count">
      {filteredLogEntries.length} of {logEntries.length}
    </span>
  );
  const log = !expanded ? (
    <div className="group/work-summary flex min-w-0 items-center gap-1 px-1 py-0.5">
      <button
        type="button"
        aria-expanded={false}
        data-slot="work-group-summary"
        className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-ui text-muted-foreground outline-none transition-colors duration-(--duration-fast) hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() =>
          actions.onSetWorkGroupExpanded(groupId, true, externals.containsOlderActivityBoundary)
        }
      >
        <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-faint-foreground" />
        <span className="min-w-0 truncate">{row.workSummary}</span>
        <WorkGroupIssuePills issues={row.workIssues} />
        <WorkGroupDuration durationMs={row.workDurationMs} />
      </button>
      <WorkGroupCopyMenu
        entries={logEntries}
        issues={row.workIssues}
        durationMs={row.workDurationMs}
        className="opacity-0 group-hover/work-summary:opacity-100 group-focus-within/work-summary:opacity-100 data-[popup-open]:opacity-100 pointer-coarse:opacity-100"
      />
    </div>
  ) : filteredLogEntries.length === 0 ? (
    // Everything here is hidden by the filter: one muted line keeps the group findable.
    <div className="min-w-0">
      <div
        data-slot="work-group-filtered-out"
        className="flex min-h-7 min-w-0 items-center gap-1 px-3 text-2xs text-muted-foreground"
      >
        <span className="min-w-0 truncate">{row.workSummary}</span>
        <span className="shrink-0">· hidden by filter ·</span>
        <span className="shrink-0">{clearFilterButton}</span>
      </div>
      {/* Older history may hold what the filter is looking for. */}
      {loadEarlierControl}
    </div>
  ) : (
    <div className="rounded-xl border border-border bg-card/50 px-2 py-1.5">
      {showHeader && (
        <div className="mb-1 flex min-h-6 items-center justify-between gap-2 px-0.5">
          {canCollapse ? (
            <button
              type="button"
              aria-expanded
              data-slot="work-group-collapse"
              className="flex min-w-0 items-center gap-1 rounded-sm text-2xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => actions.onSetWorkGroupExpanded(groupId, false)}
            >
              <ChevronDownIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-faint-foreground"
              />
              <span className="truncate">{row.workSummary}</span>
              {filterActive ? filterCount : null}
              <WorkGroupIssuePills issues={row.workIssues} />
              <WorkGroupDuration durationMs={row.workDurationMs} />
            </button>
          ) : filterActive ? (
            <SectionLabel as="span" className="min-h-0">
              Work log
              {filterCount}
            </SectionLabel>
          ) : (
            <SectionLabel as="span" count={logEntries.length} className="min-h-0">
              {groupState.groupLabel}
            </SectionLabel>
          )}
          <div className="flex shrink-0 items-center gap-2">
            {groupState.hasOverflow && (
              <button
                type="button"
                className="shrink-0 rounded-sm text-2xs text-muted-foreground outline-none transition-colors duration-(--duration-fast) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() =>
                  actions.onToggleWorkGroup(
                    groupId,
                    groupState.isExpanded ? 0 : groupState.paginatedEntryCount,
                  )
                }
              >
                {groupState.isExpanded
                  ? "Show less"
                  : `Show ${Math.min(WORK_LOG_PAGE_SIZE, groupState.hiddenCount)} more`}
              </button>
            )}
            {canShowAll && (
              <button
                type="button"
                data-slot="work-group-show-all"
                className="shrink-0 rounded-sm text-2xs text-muted-foreground outline-none transition-colors duration-(--duration-fast) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => actions.onShowAllWorkGroup(groupId)}
              >
                Show all {groupState.hiddenCount}
              </button>
            )}
            <WorkLogFilterChips
              value={workLogFilter}
              showHooks={threadHasHookEntries || workLogFilter === "hooks"}
              onChange={actions.setWorkLogFilter}
            />
            <WorkGroupCopyMenu
              entries={filteredLogEntries}
              issues={summarizeWorkGroupIssues(filteredLogEntries)}
              durationMs={row.workDurationMs}
            />
          </div>
        </div>
      )}
      <div className="space-y-0.5">
        {loadEarlierControl}
        {groupState.visibleEntries.map((workEntry) => (
          <WorkEntryRow
            key={`work-row:${workEntry.id}`}
            workEntry={workEntry}
            detailExpanded={externals.expandedDetailIds.has(workEntry.id)}
            {...entryProps}
          />
        ))}
        {hiddenByFilterCount > 0 ? (
          <p
            data-slot="work-log-hidden-by-filter"
            className="flex min-h-6 items-center gap-1 pl-8 text-2xs text-muted-foreground"
          >
            {hiddenByFilterCount} {hiddenByFilterCount === 1 ? "step" : "steps"} hidden by filter ·{" "}
            {clearFilterButton}
          </p>
        ) : null}
      </div>
    </div>
  );
  return appRows.length ? (
    <div className="min-w-0 space-y-2">
      {appRows}
      {log}
    </div>
  ) : (
    log
  );
}
