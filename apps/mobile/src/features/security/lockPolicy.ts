/** Whether returning to F5 should ask for Face ID. */
export function shouldLock(options: {
  enabled: boolean;
  afterMinutes: number;
  /** When F5 last left the foreground, or null on a cold start. */
  backgroundedAt: number | null;
  now: number;
}) {
  if (!options.enabled) return false;
  if (options.backgroundedAt === null) return true;
  return options.now - options.backgroundedAt >= options.afterMinutes * 60_000;
}

/**
 * Outcomes of a biometric prompt. A phone without a passcode has nothing to check against, so it
 * passes; a cancel or failure does not.
 */
export function authenticationPassed(result: { success: boolean; error?: string }) {
  return result.success || result.error === "passcode_not_set" || result.error === "not_enrolled";
}
