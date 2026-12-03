import { Switch } from "../ui/switch";

/**
 * The page-level "Show advanced" switch. While it is off, advanced rows hide themselves
 * (see `SettingsRegistry.isHiddenAsAdvanced`); `count` is how many the page has.
 */
export function SettingsAdvancedToggle({
  count,
  open,
  onOpenChange,
}: {
  readonly count: number;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  if (count === 0) return null;
  return (
    <div
      data-settings-advanced-toggle
      className="flex w-fit items-center gap-2 self-end text-ui text-muted-foreground"
    >
      <span aria-hidden="true">
        Show advanced <span className="tabular-nums">· {count}</span>
      </span>
      <Switch
        aria-label={`Show advanced settings (${count})`}
        checked={open}
        onCheckedChange={(checked) => onOpenChange(Boolean(checked))}
      />
    </div>
  );
}
