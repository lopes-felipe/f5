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

export type AuthenticationOutcome = "passed" | "cancelled" | "unavailable" | "failed";

/**
 * Outcome of a Face ID or passcode prompt. A phone without a passcode has nothing to check against,
 * so it never passes: the lock and approval confirmation need one.
 */
export function authenticationOutcome(result: {
  success: boolean;
  error?: string;
}): AuthenticationOutcome {
  if (result.success) return "passed";
  switch (result.error) {
    case "user_cancel":
    case "system_cancel":
    case "app_cancel":
      return "cancelled";
    case "passcode_not_set":
    case "not_enrolled":
    case "not_available":
      return "unavailable";
    default:
      return "failed";
  }
}

export const AUTHENTICATION_UNAVAILABLE = "Set a passcode in iOS Settings to use this.";
