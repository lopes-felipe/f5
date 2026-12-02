import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { AgentComputerUseChanged, AgentComputerUseHolder } from "@t3tools/contracts";
import { MonitorIcon, SquareIcon } from "lucide-react";
import { useAgentComputerActivityStore } from "../agentComputerActivityStore";
import { cn } from "../lib/utils";
import { useStore } from "../store";
import {
  canReleaseChrome,
  COMPUTER_STATUS_TONE_CLASS,
  type ComputerStatusTone,
} from "./AgentComputerLiveCard.logic";
import { Button } from "./ui/button";
import {
  pauseComputerThread,
  stopBlockingAgent,
  stopComputerTurn,
  waitingForAgentText,
  computerStopShortcutLabel,
  useLinger,
} from "./computerControls";

const PAUSE_CAUSE_LABEL: Record<NonNullable<AgentComputerUseHolder["pauseCause"]>, string> = {
  paused: "",
  "kill-switch": "stop shortcut",
  "user-input": "you used the mouse or keyboard",
  "permit-expired": "F5 lost contact with the helper",
  "target-active": "you are using that app",
  activation: "an app changed focus",
  "outcome-unknown": "last action's result is unknown",
  "access-changed": "access changed",
};

/**
 * The holder the banner speaks for: foreground control first, then the first background
 * one. A Chrome runtime that is only holding its lease comes last. An active Chrome holder
 * that doesn't report its calls yields to one with a call running on the shared lease, so
 * the banner stays loud and its controls reach the thread driving Chrome.
 */
export function primaryComputerHolder(
  leases: typeof AgentComputerUseChanged.Type,
): AgentComputerUseHolder | undefined {
  const busy = leases.holders.filter((holder) => holder.browser !== "idle");
  const primary =
    busy.find((holder) => holder.delivery === "foreground") ??
    busy.find((holder) => holder.state === "active") ??
    busy[0] ??
    leases.holders[0];
  if (primary?.browser !== "unknown" || primary.state !== "active") return primary;
  return (
    busy.find((holder) => holder.browser === "working" && holder.state === "active") ?? primary
  );
}

/** Threads the banner text speaks for: every active background agent when it summarizes them. */
export function computerUseBannerTargets(
  leases: typeof AgentComputerUseChanged.Type,
): ReadonlyArray<AgentComputerUseHolder["threadId"]> {
  const holder = primaryComputerHolder(leases);
  if (!holder) return [];
  if (holder.delivery === "foreground") return [holder.threadId];
  return leases.holders
    .filter((entry) => entry.delivery === "background")
    .map((entry) => entry.threadId);
}
/**
 * A Chrome runtime that only holds its lease at rest (`canReleaseChrome`: idle, no turn,
 * past the linger). Another thread in this profile that needs Chrome or foreground control
 * preempts it, and main hides it from other profiles, so the banner stays out of the way;
 * the holding thread's card shows it with Release. Mid-turn, between Chrome calls, the
 * agent may call Chrome again at any moment, so the banner keeps Pause and Stop, folded
 * into the "Chrome ready" chip.
 */
export function chromeIdleReservation(
  leases: typeof AgentComputerUseChanged.Type,
  pausedLocally: boolean,
  chromeLinger = false,
  turnRunning = false,
): boolean {
  return (
    !leases.pendingTakeover &&
    !pausedLocally &&
    canReleaseChrome({
      holder: primaryComputerHolder(leases),
      turnRunning,
      lingering: chromeLinger,
    })
  );
}
/**
 * What the banner says about an active Chrome holder: `live` while a call runs (or just
 * ended), `ready` while idle mid-turn, `unreported` when its session doesn't report calls.
 * Undefined when the banner speaks about anything else (a takeover, a pause, a wait, an
 * idle reservation it hides, or a holder without Chrome).
 */
export type ChromeBannerPhase = "live" | "ready" | "unreported";
export function chromeBannerPhase(
  leases: typeof AgentComputerUseChanged.Type,
  pausedLocally: boolean,
  chromeLinger = false,
  turnRunning = false,
): ChromeBannerPhase | undefined {
  const holder = primaryComputerHolder(leases);
  if (!holder?.browser || leases.pendingTakeover || holder.state !== "active") return undefined;
  if (pausedLocally) return undefined;
  if (chromeIdleReservation(leases, pausedLocally, chromeLinger, turnRunning)) return undefined;
  if (holder.browser === "unknown") return "unreported";
  return holder.browser === "working" || chromeLinger ? "live" : "ready";
}

const CHROME_PHASE_TEXT: Record<ChromeBannerPhase, string> = {
  live: "An agent is using Chrome",
  ready: "Chrome ready",
  unreported: "Chrome connected · activity not reported",
};

/** The status dot, in the live card's colors: a running call pulses. */
const CHROME_PHASE_TONE: Record<ChromeBannerPhase, ComputerStatusTone> = {
  live: "pending",
  ready: "ok",
  unreported: "off",
};

/**
 * `chromeLinger`: a Chrome call ended moments ago, so an idle runtime still reads as in use
 * and the banner doesn't flicker between back-to-back calls. `turnRunning`: the primary
 * holder's turn is running, so an idle runtime reads as ready rather than hidden.
 */
export function computerUseBannerText(
  leases: typeof AgentComputerUseChanged.Type,
  pausedLocally: boolean,
  chromeLinger = false,
  turnRunning = false,
): string | null {
  const pending = leases.pendingTakeover;
  if (pending) {
    const app = pending.appName ?? "an app";
    return pending.state === "waiting-idle"
      ? `An agent will take over ${app} when you stop using the mouse and keyboard`
      : `An agent is asking to take over ${app}`;
  }
  const holder = primaryComputerHolder(leases);
  // Only Chrome holders carry `browser`; their lease lasts the browser runtime's life.
  const reserved = chromeIdleReservation(leases, pausedLocally, chromeLinger, turnRunning);
  // An idle reservation says nothing; another profile's control still shows.
  if (!holder || reserved)
    return leases.otherProfile
      ? "An agent in another F5 profile is controlling this computer"
      : null;
  const app = holder.appName ?? (holder.appId ? "an app" : undefined);
  const cause = holder.pauseCause ? PAUSE_CAUSE_LABEL[holder.pauseCause] : "";
  const state =
    pausedLocally && ["active", "waiting-user", "waiting-agent"].includes(holder.state)
      ? "paused"
      : holder.state;
  switch (state) {
    case "paused":
      return `Computer control paused${cause ? ` · ${cause}` : ""}`;
    case "recovery":
      return `Needs recovery${app ? ` · check ${app} before resuming` : ""}${cause ? ` · ${cause}` : ""}`;
    case "waiting-secure-input":
      return `Agent waiting${app ? ` in ${app}` : ""} while secure text entry is active`;
    case "pending-consent":
      return "Agent waiting for computer access approval";
    case "waiting-idle":
      return "Agent waiting for you to stop using the mouse and keyboard";
    case "waiting-user":
      return app ? `Waiting for you to finish in ${app}` : "Waiting while you use the computer";
    case "waiting-agent":
      return waitingForAgentText(holder.blockedBy);
    case "active":
      break;
  }
  const phase = chromeBannerPhase(leases, pausedLocally, chromeLinger, turnRunning);
  if (phase) return CHROME_PHASE_TEXT[phase];
  if (holder.delivery === "foreground")
    return holder.appId
      ? `An agent is controlling ${app} in the foreground`
      : "An agent is controlling this computer";
  const background = leases.holders.filter(
    (entry) => entry.delivery === "background" && entry.state === "active",
  );
  if (background.length <= 1) return `Working in background · ${app ?? "an app"}`;
  const apps = [...new Set(background.flatMap((entry) => (entry.appName ? [entry.appName] : [])))];
  return `${background.length} agents working in background${apps.length ? ` · ${apps.join(", ")}` : ""}`;
}

/**
 * Background-only control is ambient: a quieter style, no takeover of the user's attention.
 * So is Chrome that is ready between calls or doesn't report them; a running call is not.
 */
export function computerUseBannerAmbient(
  leases: typeof AgentComputerUseChanged.Type,
  pausedLocally: boolean,
  chromeLinger = false,
  turnRunning = false,
): boolean {
  const holder = primaryComputerHolder(leases);
  if (leases.pendingTakeover || leases.otherProfile || pausedLocally) return false;
  const phase = chromeBannerPhase(leases, pausedLocally, chromeLinger, turnRunning);
  if (phase) return phase !== "live";
  return (
    holder?.state === "waiting-user" ||
    holder?.state === "waiting-agent" ||
    (holder?.delivery === "background" && holder.state === "active")
  );
}

export function ComputerUseBanner() {
  const [error, setError] = useState("");
  const [labelFocused, setLabelFocused] = useState(false);
  const stopUnconfirmed = useAgentComputerActivityStore((state) => state.stopUnconfirmed);
  const leases = useAgentComputerActivityStore((state) => state.leases);
  const shortcut = computerStopShortcutLabel(leases);
  const holder = primaryComputerHolder(leases);
  const threadId = leases.pendingTakeover?.threadId ?? holder?.threadId;
  const paused = useAgentComputerActivityStore((state) =>
    threadId ? !!state.paused[threadId] : false,
  );
  const navigate = useNavigate();
  const title = useStore((store) =>
    threadId ? store.threads.find((thread) => thread.id === threadId)?.title : undefined,
  );
  const holderTurnRunning = useStore((store) =>
    holder
      ? store.threads.find((thread) => thread.id === holder.threadId)?.session?.status === "running"
      : false,
  );
  const chromeLinger = useLinger(leases.holders.some((entry) => entry.browser === "working"));
  const text = computerUseBannerText(leases, paused, chromeLinger, holderTurnRunning);
  const retryTargets = Object.entries(stopUnconfirmed)
    .filter(([, value]) => value)
    .map(([id]) => id as AgentComputerUseHolder["threadId"]);
  if (!text && !retryTargets.length) return null;
  const phase = retryTargets.length
    ? undefined
    : chromeBannerPhase(leases, paused, chromeLinger, holderTurnRunning);
  const ambient =
    !retryTargets.length &&
    computerUseBannerAmbient(leases, paused, chromeLinger, holderTurnRunning);
  // Ready Chrome folds into a chip; hover or focus grows it back (index.css animates it).
  // Only when it is also quiet: another profile's control keeps the full warning banner.
  const collapsible = phase === "ready" && ambient && !error;
  const quietChrome = (phase === "ready" || phase === "unreported") && ambient;
  const label = retryTargets.length ? "Stop unconfirmed · check the app before resuming" : text;
  // The backend says whether Stop acts at once or after the current action, so the chip
  // truncates only the title and keeps it.
  const backend = holder?.backend;
  const backendLabel = backend ? (backend === "native" ? "F5" : backend) : undefined;
  const inlineDetails = `${title ? ` · ${title}` : ""}${backendLabel ? ` · ${backendLabel}` : ""}`;
  const blocker = holder?.state === "waiting-agent" ? holder.blockedBy : undefined;
  // A summary of several background agents controls all of them; otherwise just the one shown.
  const summarized = leases.pendingTakeover ? [] : computerUseBannerTargets(leases);
  const targets = summarized.length > 1 ? summarized : threadId ? [threadId] : [];
  const run = async (
    operation: (target: AgentComputerUseHolder["threadId"]) => Promise<void>,
    snapshot = [...targets],
  ) => {
    setError("");
    const results = await Promise.allSettled(snapshot.map(operation));
    if (results.some((result) => result.status === "rejected"))
      setError(
        "Some controls could not be updated. Check the app. Resume on the computer running F5.",
      );
  };
  return (
    <div
      role="status"
      // Drawn over the frameless titlebar's drag region, which would otherwise take Stop's click.
      className={cn(
        "pointer-events-auto flex max-w-full flex-wrap items-center border bg-background/95 [-webkit-app-region:no-drag]",
        collapsible
          ? "rounded-full py-0.5 pr-2.5 pl-2.5 text-xs"
          : "gap-2 rounded-2xl py-1 pr-1 pl-3 text-sm",
        ambient ? "border-border text-muted-foreground shadow-sm" : "border-warning/50 shadow-md",
      )}
      data-testid="computer-use-banner"
      data-delivery={holder?.delivery}
      data-computer-banner=""
      data-chrome-phase={phase}
      data-collapsible={collapsible ? "true" : "false"}
    >
      <span
        // Focusable while folded, so a tap or Tab grows the chip through :focus-within. It
        // stays focusable while focused, so a Chrome call starting doesn't drop focus.
        tabIndex={collapsible || labelFocused ? 0 : undefined}
        onFocus={() => setLabelFocused(true)}
        onBlur={() => setLabelFocused(false)}
        // iOS Safari doesn't reliably focus a tabindex span on tap.
        onClick={(event) => {
          if (collapsible) event.currentTarget.focus();
        }}
        className={cn(
          "flex min-w-0 items-center gap-2 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring",
          collapsible && "whitespace-nowrap",
        )}
      >
        {phase ? (
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full motion-reduce:animate-none",
              COMPUTER_STATUS_TONE_CLASS[CHROME_PHASE_TONE[phase]],
            )}
          />
        ) : (
          <MonitorIcon
            className={ambient ? "size-4 shrink-0" : "size-4 shrink-0 text-warning-foreground"}
          />
        )}
        {/* The live region keeps one sentence across Chrome calls, so assistive tech isn't
            told "using" then "ready" every few seconds; the visible label shows the phase. */}
        {phase === "live" || phase === "ready" ? (
          <>
            <span aria-hidden key={label} className="motion-safe:animate-fade-in">
              {label}
              {collapsible ? "" : inlineDetails}
            </span>
            <span className="sr-only">
              {CHROME_PHASE_TEXT.live}
              {inlineDetails}
            </span>
          </>
        ) : (
          <span>
            {label}
            {inlineDetails}
          </span>
        )}
      </span>
      {/* Outside the chip the reveal wrappers are `contents`: the controls sit in the
          banner's own wrapping row, unclipped, exactly as they did before the chip. */}
      <div data-computer-banner-reveal="" className={collapsible ? "min-w-0" : "contents"}>
        <div
          className={
            collapsible
              ? "flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden whitespace-nowrap"
              : "contents"
          }
        >
          {collapsible ? (
            <>
              {/* With the row's gap, spaces the reveal from the label; clipped when folded. */}
              <span aria-hidden className="shrink-0" />
              {title ? <span className="min-w-0 max-w-48 truncate">· {title}</span> : null}
              {backendLabel ? <span className="shrink-0">· {backendLabel}</span> : null}
            </>
          ) : null}
          {threadId ? (
            <>
              <Button
                size="xs"
                variant="ghost"
                onClick={(event) => {
                  // The banner outlives the route change; a focused View would hold the chip open.
                  if (collapsible) event.currentTarget.blur();
                  void navigate({ to: "/$threadId", params: { threadId } });
                }}
              >
                View
              </Button>
              <Button
                size="xs"
                variant="ghost"
                title={`Stop shortcut: ${shortcut}`}
                onClick={() => {
                  const snapshot = [...targets];
                  void run(
                    (target) => pauseComputerThread(target, snapshot.length > 1 ? true : !paused),
                    snapshot,
                  );
                }}
              >
                {targets.length > 1 ? "Pause all" : paused ? "Resume" : "Pause"}
              </Button>
              <Button
                size="xs"
                variant={quietChrome ? "ghost" : "destructive"}
                title={
                  backend === "native" ? "Stop computer input" : "Stops after the current action"
                }
                onClick={() => {
                  void run(stopComputerTurn);
                }}
              >
                <SquareIcon />
                {targets.length > 1 ? "Stop all" : "Stop"}
              </Button>
            </>
          ) : (
            <span className="text-xs">{shortcut} to stop</span>
          )}
          {retryTargets.length ? (
            <Button
              size="xs"
              variant="destructive"
              onClick={() => void run(stopComputerTurn, [...retryTargets])}
            >
              Retry Stop
            </Button>
          ) : null}
          {blocker && window.desktopBridge?.computerAutomation?.stopHolder ? (
            <Button
              size="xs"
              variant="outline"
              title="Pauses only that agent's computer and Chrome control. Resume it from its own thread."
              onClick={() => {
                setError("");
                void stopBlockingAgent(blocker.token).then(
                  (stopped) => {
                    if (!stopped) setError("That agent no longer holds control.");
                  },
                  () => setError("That agent could not be stopped. Use the stop shortcut."),
                );
              }}
            >
              Stop that agent
            </Button>
          ) : null}
          {holder?.pauseCause === "outcome-unknown" ? (
            <span className="text-xs">
              Check the app before resuming. Observe the result before another action.
            </span>
          ) : null}
          {paused && !window.desktopBridge?.computerAutomation ? (
            <span className="text-xs">Resume on the computer running F5.</span>
          ) : null}
        </div>
      </div>
      {error ? (
        <span role="alert" className="w-full text-xs">
          {error}
        </span>
      ) : null}
    </div>
  );
}
