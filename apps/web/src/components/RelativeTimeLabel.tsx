import { useNowMinute } from "../lib/nowTicker";
import { formatRelativeTimeLabel } from "../lib/relativeTime";

/**
 * A "5m ago" label that keeps counting: it subscribes to the shared minute
 * clock and passes it in, so React Compiler recomputes it as the minute turns.
 */
export function RelativeTimeLabel(props: { iso: string }) {
  const now = useNowMinute();
  return <>{formatRelativeTimeLabel(props.iso, now)}</>;
}
