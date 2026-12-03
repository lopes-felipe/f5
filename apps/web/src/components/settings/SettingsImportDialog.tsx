import { useState } from "react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  formatSettingsTransferValue,
  type SettingsImportChange,
  type SettingsImportPlan,
} from "./settingsTransfer";

/**
 * Preview of an import or profile copy: changes grouped by settings page, each page with a
 * checkbox, and what was skipped. Nothing changes until Apply.
 */
export function SettingsImportDialog({
  open,
  title,
  notice,
  plan,
  onOpenChange,
  onApply,
}: {
  readonly open: boolean;
  readonly title: string;
  /** Shown above the changes, e.g. what a profile copy cannot include. */
  readonly notice?: string | undefined;
  readonly plan: SettingsImportPlan | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onApply: (changes: ReadonlyArray<SettingsImportChange>) => void;
}) {
  // Pages left unchecked; reset whenever a new plan opens.
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set());
  const [planShown, setPlanShown] = useState(plan);
  if (planShown !== plan) {
    setPlanShown(plan);
    setExcluded(new Set());
  }
  const groups = plan?.groups ?? [];
  const chosen = groups
    .filter((group) => !excluded.has(group.group))
    .flatMap((group) => group.changes);
  const skipped = plan?.skipped ?? [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {groups.length > 0
              ? "Choose which pages to change. Settings not listed stay as they are."
              : "Nothing to change: these settings already match yours."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto">
          {notice ? <p className="text-ui text-muted-foreground">{notice}</p> : null}
          {groups.map((group) => {
            const included = !excluded.has(group.group);
            return (
              <section key={group.group} aria-label={group.group} className="space-y-1.5">
                <label className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <Checkbox
                    checked={included}
                    onCheckedChange={(checked) =>
                      setExcluded((previous) => {
                        const next = new Set(previous);
                        if (checked === true) next.delete(group.group);
                        else next.add(group.group);
                        return next;
                      })
                    }
                  />
                  {group.group}
                </label>
                <ul className="space-y-0.5 pl-6 text-ui">
                  {group.changes.map((change) => (
                    <li key={change.key} className="text-muted-foreground">
                      <span className="text-foreground">{change.label}</span>:{" "}
                      {formatSettingsTransferValue(change.current)} →{" "}
                      <span className="text-foreground">
                        {formatSettingsTransferValue(change.next)}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          {skipped.length > 0 ? (
            <details className="text-ui text-muted-foreground">
              <summary className="cursor-pointer">Skipped ({skipped.length})</summary>
              <ul className="mt-1 space-y-0.5 pl-4">
                {skipped.map((skip) => (
                  <li key={`${skip.scope}:${skip.key}`}>
                    <span className="font-mono">{skip.key}</span>: {skip.reason}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={chosen.length === 0} onClick={() => onApply(chosen)}>
            Apply{" "}
            {chosen.length > 0 ? `${chosen.length} change${chosen.length === 1 ? "" : "s"}` : ""}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
