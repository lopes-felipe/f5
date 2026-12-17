export interface SnoozePreset {
  readonly label: string;
  readonly until: Date;
}

/** A local wall-clock time `days` from `now`, so DST changes keep "08:00" at 08:00. */
function at(now: Date, days: number, hour: number) {
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, 0, 0, 0);
  return date;
}

/**
 * Snooze choices: an hour, this evening at 18:00 (until 17:00), tomorrow at 08:00, and next week
 * on Monday at 08:00.
 */
export function snoozePresets(now: Date): SnoozePreset[] {
  const presets: SnoozePreset[] = [{ label: "1 hour", until: new Date(now.getTime() + 3600_000) }];
  if (now.getHours() < 17) presets.push({ label: "This evening", until: at(now, 0, 18) });
  presets.push({ label: "Tomorrow morning", until: at(now, 1, 8) });
  const day = now.getDay();
  const daysToMonday = (8 - day) % 7 || 7;
  presets.push({ label: "Next week", until: at(now, daysToMonday, 8) });
  return presets;
}
