import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import { continuationOmissions, type WorkflowContinuation } from "../../lib/workflowContinuation";
import { useStore } from "../../store";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { WorkflowOptionCheckbox } from "./WorkflowOptions";

function Inspector({
  text,
  label,
  expanded = false,
  preview = false,
}: {
  text: string;
  label: string;
  expanded?: boolean;
  preview?: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      {!open && preview && (
        <p className="mb-2 line-clamp-2 [overflow-wrap:anywhere]">{text.slice(0, 240)}</p>
      )}
      <CollapsibleTrigger className="group flex w-full items-center gap-1 text-start font-medium">
        {label}
        <ChevronDownIcon className="size-3 group-data-panel-open:rotate-180" />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div
          tabIndex={0}
          className="mt-1 max-h-40 overflow-auto rounded-md bg-muted p-2 whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {text}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function WorkflowContinuationCard({
  source,
  include,
  onInclude,
  onRemove,
  onClose,
  disabled,
}: {
  source: WorkflowContinuation;
  include: boolean;
  onInclude: (include: boolean) => void;
  onRemove: () => void;
  onClose: () => void;
  disabled: boolean;
}) {
  const navigate = useNavigate();
  const omitted = continuationOmissions(source, include);
  const latest = source.kind === "conversation" && source.selection === "latest";
  const available = useStore((state) =>
    source.kind === "investigation"
      ? state.investigationWorkflows.some(
          (w) => w.id === source.workflowId && !w.archivedAt && !w.deletedAt,
        )
      : state.threads.some(
          (t) =>
            t.id === source.threadId &&
            !t.archivedAt &&
            (!t.detailsLoaded ||
              t.messages.some((m) => m.id === source.messageId) ||
              t.history?.hasOlderMessages),
        ),
  );
  const openSource = () => {
    onClose();
    if (source.kind === "investigation")
      void navigate({
        to: "/investigation/$workflowId",
        params: { workflowId: source.workflowId },
      });
    else {
      window.dispatchEvent(
        new CustomEvent("f5:response-source", {
          detail: { threadId: source.threadId, messageId: source.messageId },
        }),
      );
      void navigate({
        to: "/$threadId",
        params: { threadId: source.threadId },
        search: { timelineEntryId: source.messageId, timelineEntryKind: "message" },
      });
    }
  };
  return (
    <section
      aria-label="Transferred context"
      className="min-w-0 space-y-2 rounded-xl border border-border p-3 text-ui"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-2xs text-muted-foreground">
            Context from {source.kind === "investigation" ? "Investigation" : "Conversation"}
          </p>
          <p className="truncate font-medium" title={source.title}>
            {source.title}
          </p>
        </div>
        <Button size="xs" variant="outline" disabled={disabled} onClick={onRemove}>
          Remove
        </Button>
      </div>
      <p className="text-2xs text-muted-foreground">
        {source.kind === "investigation"
          ? "Pinned synthesis"
          : latest
            ? "Latest completed response"
            : "Selected response"}{" "}
        · {new Date(source.completedAt).toLocaleString()}
      </p>

      <Inspector text={source.result} preview expanded={latest} label="Inspect full response" />
      {source.originalRequest && (
        <>
          <WorkflowOptionCheckbox
            disabled={disabled}
            checked={include}
            onCheckedChange={onInclude}
            label="Include original request"
            description={null}
          />
          <Inspector label="Inspect original request" text={source.originalRequest} />
        </>
      )}
      {omitted.length > 0 && <p>Excluded source material — {omitted.join(", ")}.</p>}
      {source.neutralized && <p>F5 links or control tags were converted to plain text.</p>}
      <button
        className="text-left text-muted-foreground underline disabled:no-underline"
        disabled={!available || disabled}
        onClick={openSource}
      >
        {!available
          ? "Source unavailable"
          : source.kind === "conversation"
            ? "Close and choose another response"
            : "Close and view investigation"}
      </button>
    </section>
  );
}
