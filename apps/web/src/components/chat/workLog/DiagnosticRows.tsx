import { memo, useState } from "react";
import { formatDuration } from "../../../session-logic";
import { CheckIcon, ChevronRightIcon, CircleAlertIcon } from "lucide-react";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { type TimelineWorkEntry } from "../timeline/timelineWorkEntryHelpers";
import { cn } from "~/lib/utils";
import { WORK_LOG_PAGE_SIZE } from "../workLogConstants";

function diagnosticSourceLabel(workEntry: TimelineWorkEntry): string | undefined {
  const diagnostic = workEntry.diagnostic;
  if (!diagnostic) {
    return undefined;
  }
  const sourceName = diagnostic.sourcePath
    ?.split(/[\\/]/u)
    .filter((part) => part.length > 0)
    .at(-1);
  if (diagnostic.source && sourceName) {
    return `${diagnostic.source}:${sourceName}`;
  }
  return sourceName ?? diagnostic.source;
}

function diagnosticEntriesText(entries: ReadonlyArray<unknown> | undefined): string | undefined {
  if (!entries || entries.length === 0) {
    return undefined;
  }
  try {
    return JSON.stringify(entries, null, 2);
  } catch {
    return "[Diagnostic entries could not be serialized]";
  }
}

export const DiagnosticWorkEntryRow = memo(function DiagnosticWorkEntryRow(props: {
  workEntry: TimelineWorkEntry;
}) {
  const { workEntry } = props;
  const diagnostic = workEntry.diagnostic;
  const [open, setOpen] = useState(false);
  if (!diagnostic) {
    return null;
  }
  const sourceLabel = diagnosticSourceLabel(workEntry);
  const duration =
    diagnostic.durationMs !== undefined ? formatDuration(diagnostic.durationMs) : undefined;
  const statusLabel =
    diagnostic.status === "stopped" && diagnostic.outcome === "success"
      ? "stopped (output replaced)"
      : diagnostic.status;
  const metadata = [
    sourceLabel,
    diagnostic.displayOrder !== undefined ? `order ${diagnostic.displayOrder}` : undefined,
    diagnostic.handlerType,
    duration,
    statusLabel,
  ].filter((value): value is string => Boolean(value));
  const canExpand = Boolean(
    diagnostic.sourcePath ||
    diagnostic.statusMessage ||
    diagnostic.rationale ||
    diagnostic.output ||
    (diagnostic.entries && diagnostic.entries.length > 0),
  );
  const fullOutput = open
    ? (diagnostic.output ?? diagnosticEntriesText(diagnostic.entries))
    : undefined;
  const failed = workEntry.isIssue === true;
  const StatusIcon = failed ? CircleAlertIcon : CheckIcon;

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-md">
      <CollapsibleTrigger
        disabled={!canExpand}
        className={cn(
          "flex min-h-6 w-full min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
          canExpand && "hover:bg-accent/60",
        )}
      >
        <span className="flex size-5 shrink-0 items-center justify-center">
          <StatusIcon
            className={cn("size-3.5", failed ? "text-destructive" : "text-faint-foreground")}
          />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-ui leading-5 text-muted-foreground">
            <span className={failed ? "text-destructive-foreground" : "text-foreground"}>
              {workEntry.label}
            </span>
            {metadata.length > 0 ? <span> — {metadata.join(" · ")}</span> : null}
          </p>
        </div>
        {canExpand ? (
          <ChevronRightIcon
            className={cn(
              "size-3.5 shrink-0 text-faint-foreground transition-transform duration-(--duration-fast)",
              open && "rotate-90",
            )}
          />
        ) : null}
      </CollapsibleTrigger>
      {canExpand ? (
        <CollapsiblePanel>
          <div className="ml-7 space-y-2 rounded-md bg-muted/40 p-2 text-xs text-muted-foreground">
            {diagnostic.sourcePath ? (
              <div>
                <p className="mb-0.5 text-2xs font-medium">Source</p>
                <p className="break-all font-mono">{diagnostic.sourcePath}</p>
              </div>
            ) : null}
            {diagnostic.statusMessage || diagnostic.rationale ? (
              <div>
                <p className="mb-0.5 text-2xs font-medium">Status</p>
                <p className="whitespace-pre-wrap wrap-break-word">
                  {diagnostic.statusMessage ?? diagnostic.rationale}
                </p>
              </div>
            ) : null}
            {fullOutput ? (
              <div>
                <p className="mb-0.5 text-2xs font-medium">Output</p>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap wrap-break-word rounded-sm bg-muted p-2 font-mono">
                  {fullOutput}
                </pre>
              </div>
            ) : null}
          </div>
        </CollapsiblePanel>
      ) : null}
    </Collapsible>
  );
});

export const NestedDiagnosticList = memo(function NestedDiagnosticList(props: {
  diagnostics: ReadonlyArray<TimelineWorkEntry>;
  className?: string;
}) {
  const [revealedCount, setRevealedCount] = useState(WORK_LOG_PAGE_SIZE);
  const normalizedRevealCount = Math.max(WORK_LOG_PAGE_SIZE, revealedCount);
  const visibleDiagnostics = props.diagnostics.slice(
    -Math.min(props.diagnostics.length, normalizedRevealCount),
  );
  const hiddenCount = props.diagnostics.length - visibleDiagnostics.length;
  const hasOverflow = props.diagnostics.length > WORK_LOG_PAGE_SIZE;

  return (
    <div className={cn("ml-5 border-l border-border pl-2", props.className)}>
      {hasOverflow ? (
        <div className="flex items-center justify-between gap-2 px-1 py-0.5">
          <p className="text-2xs font-medium text-muted-foreground">
            Diagnostics ({props.diagnostics.length})
          </p>
          <button
            type="button"
            className="rounded-sm text-2xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              setRevealedCount((current) =>
                current >= props.diagnostics.length
                  ? WORK_LOG_PAGE_SIZE
                  : Math.min(props.diagnostics.length, current + WORK_LOG_PAGE_SIZE),
              );
            }}
          >
            {hiddenCount === 0
              ? "Show less"
              : `Show ${Math.min(WORK_LOG_PAGE_SIZE, hiddenCount)} more`}
          </button>
        </div>
      ) : null}
      {visibleDiagnostics.map((diagnostic) => (
        <DiagnosticWorkEntryRow key={`nested-diagnostic:${diagnostic.id}`} workEntry={diagnostic} />
      ))}
    </div>
  );
});
