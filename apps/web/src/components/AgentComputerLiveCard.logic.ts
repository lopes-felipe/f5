import { COMPUTER_ACTION_VERB } from "@t3tools/shared/computerAction";
import type { ComputerActivity, ComputerAppTier, ComputerBackendKind } from "@t3tools/contracts";

export type ComputerStatusTone = "ok" | "pending" | "warning" | "error" | "off";

/** Status dot colors shared by the live strip and the timeline session cards. */
export const COMPUTER_STATUS_TONE_CLASS: Record<ComputerStatusTone, string> = {
  ok: "bg-success",
  pending: "bg-info animate-pulse",
  warning: "bg-warning",
  error: "bg-destructive",
  off: "bg-muted-foreground",
};

export const COMPUTER_TIER_LABEL: Record<ComputerAppTier, string> = {
  view: "View only",
  click: "Click",
  full: "Full control",
  blocked: "Blocked",
};

/** Click-tier grants can separately allow typing, which can run commands. */
export function computerGrantLabel(tier: ComputerAppTier, allowTyping: boolean): string {
  return tier === "click" && allowTyping ? "Click + typing" : COMPUTER_TIER_LABEL[tier];
}

/** Built-in provider backends stop after the current action, so name them in the strip. */
export function computerBackendLabel(backend: ComputerBackendKind | undefined): string | undefined {
  if (backend === "claude-builtin") return "via Claude";
  if (backend === "codex-builtin") return "via Codex";
  return undefined;
}

/** Ongoing and finished wording, so a completed action does not read as still running. */

function humanizeOp(op: string): string {
  return op
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

type ActivitySummary = Pick<ComputerActivity, "op" | "status">;

interface ComputerCardState {
  readonly paused?: boolean | undefined;
  readonly held?: boolean | undefined;
  /** The thread holds the Chrome lease: "unknown" when its session doesn't report calls. */
  readonly chrome?: "idle" | "working" | "unknown" | undefined;
}

/**
 * While the thread holds the Chrome lease, its Chrome state outranks any finished native
 * action: the store keeps the last one indefinitely, and it predates the lease.
 */
function showsChrome(activity: ActivitySummary | undefined, state: ComputerCardState): boolean {
  return state.chrome !== undefined && activity?.status !== "started";
}

/** The activity the card describes: none while the Chrome state outranks it. */
export function cardActivity<T extends ActivitySummary>(
  activity: T | undefined,
  chrome: ComputerCardState["chrome"],
): T | undefined {
  return showsChrome(activity, { chrome }) ? undefined : activity;
}

/**
 * What an active Chrome holder is doing: `live` while a call runs (or just ended), `ready`
 * between calls, `unreported` when its session doesn't report calls.
 */
export type ChromePhase = "live" | "ready" | "unreported";

/** One wording for every surface that shows agent Chrome: the card, the header chip. */
export const CHROME_PHASE_LABEL: Record<ChromePhase, string> = {
  live: "Agent is using Chrome",
  ready: "Chrome ready",
  unreported: "Chrome connected · activity not reported",
};

/**
 * What a live region announces for `live` and `ready`: calls start and end every few
 * seconds, so the announcement stays put while the visible text follows the phase.
 */
export const CHROME_IN_USE_ANNOUNCEMENT = "Agent has Chrome";

/** The status dot for each phase: a running call pulses. */
export const CHROME_PHASE_TONE: Record<ChromePhase, ComputerStatusTone> = {
  live: "pending",
  ready: "ok",
  unreported: "off",
};

/**
 * `lingering`: a Chrome call ended moments ago, so an idle runtime still reads as in use
 * and back-to-back calls don't flicker. Undefined for a holder without Chrome.
 */
export function chromePhase(
  holder: { readonly browser?: ComputerCardState["chrome"] } | undefined,
  lingering: boolean,
): ChromePhase | undefined {
  if (!holder?.browser) return undefined;
  if (holder.browser === "unknown") return "unreported";
  return holder.browser === "working" || lingering ? "live" : "ready";
}

/**
 * An active Chrome holder with nothing to warn about. Agent Chrome never takes the mouse or
 * keyboard, so it stays out of the global banner: its own thread's card and the other
 * threads' header chip show it instead. A local pause or a pending takeover keeps the banner.
 */
export function isQuietChromeHolder(
  holder: { readonly browser?: ComputerCardState["chrome"]; readonly state: string } | undefined,
  options: {
    readonly pausedLocally?: boolean | undefined;
    readonly pendingTakeover?: boolean | undefined;
    /** A Stop that didn't confirm keeps the holder in the banner, named, with its controls. */
    readonly stopUnconfirmed?: boolean | undefined;
  },
): boolean {
  return (
    !!holder?.browser &&
    holder.state === "active" &&
    !options.pausedLocally &&
    !options.pendingTakeover &&
    !options.stopUnconfirmed
  );
}

/** Plain-language line for what the agent is doing on the computer. */
export function describeComputerAction(
  activity: ActivitySummary | undefined,
  state: ComputerCardState,
): string {
  if (state.paused) return "You have control";
  if (showsChrome(activity, state))
    return CHROME_PHASE_LABEL[chromePhase({ browser: state.chrome }, false) ?? "unreported"];
  if (!activity) return state.held ? "Agent is controlling this computer" : "Idle";
  const words = humanizeOp(activity.op) || "action";
  const [ongoing, done] = COMPUTER_ACTION_VERB[activity.op] ?? [
    capitalize(words),
    `Finished ${words}`,
  ];
  switch (activity.status) {
    case "started":
      return `${ongoing}…`;
    case "failed":
      return `${ongoing} failed`;
    case "interrupted":
      return `${ongoing} was interrupted`;
    case "completed":
      return done;
  }
}

export interface ChromeReleaseState {
  /** This thread's lease holder, if any. */
  readonly holder?:
    | { readonly browser?: "idle" | "working" | "unknown" | undefined; readonly state: string }
    | undefined;
  /**
   * The thread's turn is running. `browser: "idle"` only means no Chrome call is running
   * right now, so mid-turn the agent may call Chrome again at any moment.
   */
  readonly turnRunning?: boolean | undefined;
  /** A Chrome call ended moments ago, so the runtime still reads as in use. */
  readonly lingering?: boolean | undefined;
}

/**
 * The thread holds Chrome at rest: no Chrome call, no turn, past the linger. Release can
 * free it now, so every surface that offers Release uses this one check.
 */
export function canReleaseChrome(state: ChromeReleaseState): boolean {
  return (
    state.holder?.browser === "idle" &&
    state.holder.state === "active" &&
    !state.turnRunning &&
    !state.lingering
  );
}

export interface ChromeOnlyHolderState {
  /** This thread's lease holder, if any. */
  readonly holder?: ChromeReleaseState["holder"];
  readonly pendingTakeover?: boolean | undefined;
  /**
   * Status of the thread's last computer action while it is still relevant: started, or
   * finished within `AGENT_ACTIVITY_WINDOW_MS`. The store keeps the last action forever,
   * and Chrome calls don't record one, so an older action must not hold the full card.
   */
  readonly recentActivityStatus?: ComputerActivity["status"] | undefined;
  readonly paused?: boolean | undefined;
  readonly stopUnconfirmed?: boolean | undefined;
  readonly grantCount: number;
}

/**
 * The thread only uses Chrome, in any phase, with nothing to act on or warn about, so the
 * live card shrinks to a one-line strip: there is no capture to show and no app granted. A
 * recent failure (a Busy refusal, an unknown outcome or any other) or interruption keeps
 * the full card so it stays visible.
 */
export function isChromeOnlyHolder(state: ChromeOnlyHolderState): boolean {
  return (
    !!state.holder?.browser &&
    state.holder.state === "active" &&
    !state.pendingTakeover &&
    (state.recentActivityStatus === undefined || state.recentActivityStatus === "completed") &&
    !state.paused &&
    !state.stopUnconfirmed &&
    state.grantCount === 0
  );
}

export function computerStatusTone(
  activity: ActivitySummary | undefined,
  state: ComputerCardState,
): ComputerStatusTone {
  if (state.paused) return "warning";
  if (showsChrome(activity, state)) return state.chrome === "idle" ? "ok" : "pending";
  if (activity?.status === "failed") return "error";
  if (activity?.status === "interrupted") return "warning";
  if (activity?.status === "started" || state.held) return "pending";
  if (activity?.status === "completed") return "ok";
  return "off";
}
