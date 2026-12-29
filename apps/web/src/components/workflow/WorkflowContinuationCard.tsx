import { EyeIcon } from "lucide-react";
import {
  continuationOmissions,
  continuationSourceLabels,
  type WorkflowContinuation,
} from "../../lib/workflowContinuation";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { WorkflowOptionCheckbox } from "./WorkflowOptions";

export function WorkflowContinuationCard({
  source,
  include,
  onInclude,
  sourceAvailable,
  allowSourceAccess,
  onAllowSourceAccess,
  prompt,
  disabled,
}: {
  source: WorkflowContinuation;
  include: boolean;
  onInclude: (include: boolean) => void;
  sourceAvailable: boolean;
  allowSourceAccess: boolean;
  onAllowSourceAccess: (allow: boolean) => void;
  prompt: string;
  disabled: boolean;
}) {
  const omitted = continuationOmissions(source, include);
  return (
    <Collapsible
      aria-label="Transferred context"
      className="min-w-0 space-y-2 rounded-xl border border-border p-3 text-ui"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-2xs text-muted-foreground">
            Context from {continuationSourceLabels[source.kind]}
          </p>
          <p className="truncate font-medium" title={source.title}>
            {source.title}
          </p>
        </div>
        <CollapsibleTrigger render={<Button type="button" size="xs" variant="outline" />}>
          <EyeIcon /> Preview
        </CollapsibleTrigger>
      </div>
      {source.originalRequest && (
        <WorkflowOptionCheckbox
          disabled={disabled}
          checked={include}
          onCheckedChange={onInclude}
          label="Include original request"
          description={null}
        />
      )}
      <WorkflowOptionCheckbox
        disabled={disabled || !sourceAvailable}
        checked={allowSourceAccess}
        onCheckedChange={onAllowSourceAccess}
        label="Allow access to source thread"
        description={null}
      />
      {omitted.length > 0 && <p>Excluded source material — {omitted.join(", ")}.</p>}
      {source.neutralized && <p>F5 links or control tags were converted to plain text.</p>}
      <CollapsiblePanel>
        <pre
          aria-label="Workflow input"
          tabIndex={0}
          className="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {prompt}
        </pre>
      </CollapsiblePanel>
    </Collapsible>
  );
}
