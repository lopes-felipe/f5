import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

/** "Off", "30 seconds", "1 minute", "2 minutes", "1 minute 30 seconds". */
export function formatRefreshInterval(seconds: number): string {
  if (seconds <= 0) return "Off";
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  const minuteText = minutes > 0 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : "";
  const secondText = rest > 0 ? `${rest} second${rest === 1 ? "" : "s"}` : "";
  return [minuteText, secondText].filter(Boolean).join(" ");
}

/**
 * One select for a background refresh: "Off" (0) or an interval. A value saved before the
 * presets existed stays listed, so opening the menu never changes it.
 */
export function RefreshIntervalSelect({
  value,
  presets,
  onChange,
  label,
}: {
  readonly value: number;
  /** Intervals in seconds, shortest first; "Off" is always offered first. */
  readonly presets: readonly number[];
  readonly onChange: (seconds: number) => void;
  readonly label: string;
}) {
  const options = [...new Set([0, ...presets, ...(value > 0 ? [value] : [])])]
    .toSorted((left, right) => left - right)
    .map(String);
  return (
    <Select
      value={String(value)}
      onValueChange={(next) => {
        // `Number(null)` and `Number("")` are 0, which would silently mean "Off".
        if (next === null || next === "") return;
        const seconds = Number(next);
        if (Number.isFinite(seconds) && seconds !== value) onChange(seconds);
      }}
    >
      <SelectTrigger className="w-40" aria-label={label}>
        <SelectValue>{formatRefreshInterval(value)}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end">
        {options.map((option) => (
          <SelectItem key={option} value={option}>
            {formatRefreshInterval(Number(option))}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
