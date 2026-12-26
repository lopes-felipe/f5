import type { LinkState } from "../../core/wsClient";
import type { Status } from "../../design/tokens";

export interface ConnectionNotice {
  readonly label: string;
  readonly detail: string;
  readonly tone: Status;
  readonly retry: boolean;
  /** Transient states wait a moment before showing so quick reconnects don't flash. */
  readonly transient: boolean;
}

/** What the phone shows about its link to the host, or null when nothing needs saying. */
export function connectionNotice(
  status: LinkState,
  syncTimedOut: boolean,
  cachedAt?: string | null,
  now = Date.now(),
): ConnectionNotice | null {
  if (syncTimedOut)
    return {
      label: "Still syncing",
      detail: "The host is taking longer than usual to answer.",
      tone: "warning",
      retry: true,
      transient: false,
    };
  switch (status) {
    case "ready":
      return null;
    case "connecting":
      return {
        label: "Connecting…",
        detail: "Connecting to F5 over Tailscale.",
        tone: "info",
        retry: false,
        transient: true,
      };
    case "syncing":
      return {
        label: "Syncing…",
        detail: "Reading the latest state from F5.",
        tone: "info",
        retry: false,
        transient: true,
      };
    case "offline":
      return {
        label: cachedAt ? "Offline · updated " + relativeTime(cachedAt, now) : "Host offline",
        detail: "Check Tailscale and make sure the host is awake.",
        tone: "warning",
        retry: true,
        transient: false,
      };
    case "access-off":
      return {
        label: "Phone access is off",
        detail: "Turn on Allow paired phones in Settings → Phone access on the host.",
        tone: "warning",
        retry: true,
        transient: false,
      };
    case "update-required":
      return {
        label: "Update required",
        detail: "Update F5 on the host or this phone to connect.",
        tone: "destructive",
        retry: false,
        transient: false,
      };
    case "rate-limited":
      return {
        label: "Too many attempts",
        detail: "F5 will retry when the host's limit expires.",
        tone: "warning",
        retry: false,
        transient: false,
      };
    case "identity-changed":
      return {
        label: "Server identity changed",
        detail: "This address now belongs to a different F5 server. Pair again from the host.",
        tone: "destructive",
        retry: false,
        transient: false,
      };
    case "revoked":
      return {
        label: "Access revoked",
        detail: "Pair again to connect.",
        tone: "destructive",
        retry: false,
        transient: false,
      };
  }
}

/** "now", "5m ago", "3h ago", "2d ago", or a short date. */
export function relativeTime(iso: string, now = Date.now()) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + "h ago";
  const days = Math.round(hours / 24);
  if (days < 7) return days + "d ago";
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Compact age for list rows: "now", "5m", "3h", "2d", or a short date. */
export function shortAge(iso: string, now = Date.now()) {
  const label = relativeTime(iso, now);
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}
