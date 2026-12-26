import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { AgentComputerUseChanged, AgentComputerUseHolder } from "@t3tools/contracts";
import { MonitorIcon, SquareIcon } from "lucide-react";
import { useAgentComputerActivityStore } from "../agentComputerActivityStore";
import { cn } from "../lib/utils";
import { useStore } from "../store";
import { isQuietChromeHolder } from "./AgentComputerLiveCard.logic";
import { Button } from "./ui/button";
import {
  pauseComputerThread,
  stopBlockingAgent,
  stopComputerTurn,
  waitingForAgentText,
  computerStopShortcutLabel,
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

/** Per-thread flags from this renderer, keyed by thread id (the store's `paused`, `stopUnconfirmed`). */
export type ComputerPausedMap = Readonly<Record<string, boolean | undefined>>;

/**
 * The leases the banner speaks about: every holder except quiet Chrome ones. Agent Chrome
 * never takes the mouse or keyboard, so in any phase (a call running, ready between calls,
 * or unreported) the holding thread's card and the other threads' header chip show it; the
 * banner keeps foreground control, takeovers, waits, pauses and recovery. A Chrome holder
 * paused here, with a pending takeover or with an unconfirmed Stop, stays in the banner.
 */
export function computerUseBannerLeases(
  leases: typeof AgentComputerUseChanged.Type,
  paused: ComputerPausedMap,
  stopUnconfirmed: ComputerPausedMap = {},
): typeof AgentComputerUseChanged.Type {
  const holders = leases.holders.filter(
    (holder) =>
      !isQuietChromeHolder(holder, {
        pausedLocally: !!paused[holder.threadId],
        pendingTakeover: leases.pendingTakeover?.threadId === holder.threadId,
        stopUnconfirmed: !!stopUnconfirmed[holder.threadId],
      }),
  );
  return holders.length === leases.holders.length ? leases : { ...leases, holders };
}

/** Threads the banner text speaks for: every active background agent when it summarizes them. */
export function computerUseBannerTargets(
  leases: typeof AgentComputerUseChanged.Type,
  paused: ComputerPausedMap = {},
  stopUnconfirmed: ComputerPausedMap = {},
): ReadonlyArray<AgentComputerUseHolder["threadId"]> {
  const shown = computerUseBannerLeases(leases, paused, stopUnconfirmed);
  const holder = primaryComputerHolder(shown);
  if (!holder) return [];
  if (holder.delivery === "foreground") return [holder.threadId];
  return shown.holders
    .filter((entry) => entry.delivery === "background")
    .map((entry) => entry.threadId);
}

export function computerUseBannerText(
  leases: typeof AgentComputerUseChanged.Type,
  paused: ComputerPausedMap,
  stopUnconfirmed: ComputerPausedMap = {},
): string | null {
  const pending = leases.pendingTakeover;
  if (pending) {
    const app = pending.appName ?? "an app";
    return pending.state === "waiting-idle"
      ? `An agent will take over ${app} when you stop using the mouse and keyboard`
      : `An agent is asking to take over ${app}`;
  }
  const shown = computerUseBannerLeases(leases, paused, stopUnconfirmed);
  const holder = primaryComputerHolder(shown);
  // Quiet Chrome says nothing here; another profile's control still shows.
  if (!holder)
    return leases.otherProfile
      ? "An agent in another F5 profile is controlling this computer"
      : null;
  const pausedLocally = !!paused[holder.threadId];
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
  if (holder.delivery === "foreground")
    return holder.appId
      ? `An agent is controlling ${app} in the foreground`
      : "An agent is controlling this computer";
  const background = shown.holders.filter(
    (entry) => entry.delivery === "background" && entry.state === "active",
  );
  if (background.length <= 1) return `Working in background · ${app ?? "an app"}`;
  const apps = [...new Set(background.flatMap((entry) => (entry.appName ? [entry.appName] : [])))];
  return `${background.length} agents working in background${apps.length ? ` · ${apps.join(", ")}` : ""}`;
}

/** Background-only control is ambient: a quieter style, no takeover of the user's attention. */
export function computerUseBannerAmbient(
  leases: typeof AgentComputerUseChanged.Type,
  paused: ComputerPausedMap,
  stopUnconfirmed: ComputerPausedMap = {},
): boolean {
  const holder = primaryComputerHolder(computerUseBannerLeases(leases, paused, stopUnconfirmed));
  if (leases.pendingTakeover || leases.otherProfile) return false;
  if (holder && paused[holder.threadId]) return false;
  return (
    holder?.state === "waiting-user" ||
    holder?.state === "waiting-agent" ||
    (holder?.delivery === "background" && holder.state === "active")
  );
}

export function ComputerUseBanner() {
  const [error, setError] = useState("");
  const stopUnconfirmed = useAgentComputerActivityStore((state) => state.stopUnconfirmed);
  const leases = useAgentComputerActivityStore((state) => state.leases);
  const pausedThreads = useAgentComputerActivityStore((state) => state.paused);
  const shortcut = computerStopShortcutLabel(leases);
  const holder = primaryComputerHolder(
    computerUseBannerLeases(leases, pausedThreads, stopUnconfirmed),
  );
  const threadId = leases.pendingTakeover?.threadId ?? holder?.threadId;
  const paused = threadId ? !!pausedThreads[threadId] : false;
  const navigate = useNavigate();
  const title = useStore((store) =>
    threadId ? store.threads.find((thread) => thread.id === threadId)?.title : undefined,
  );
  const text = computerUseBannerText(leases, pausedThreads, stopUnconfirmed);
  const retryTargets = Object.entries(stopUnconfirmed)
    .filter(([, value]) => value)
    .map(([id]) => id as AgentComputerUseHolder["threadId"]);
  if (!text && !retryTargets.length) return null;
  const ambient =
    !retryTargets.length && computerUseBannerAmbient(leases, pausedThreads, stopUnconfirmed);
  const label = retryTargets.length ? "Stop unconfirmed · check the app before resuming" : text;
  // The backend says whether Stop acts at once or after the current action.
  const backend = holder?.backend;
  const backendLabel = backend ? (backend === "native" ? "F5" : backend) : undefined;
  const inlineDetails = `${title ? ` · ${title}` : ""}${backendLabel ? ` · ${backendLabel}` : ""}`;
  const blocker = holder?.state === "waiting-agent" ? holder.blockedBy : undefined;
  // A summary of several background agents controls all of them; otherwise just the one shown.
  const summarized = leases.pendingTakeover
    ? []
    : computerUseBannerTargets(leases, pausedThreads, stopUnconfirmed);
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
        "pointer-events-auto flex max-w-full flex-wrap items-center gap-2 rounded-2xl border bg-background/95 py-1 pr-1 pl-3 text-sm [-webkit-app-region:no-drag]",
        ambient ? "border-border text-muted-foreground shadow-sm" : "border-warning/50 shadow-md",
      )}
      data-testid="computer-use-banner"
      data-delivery={holder?.delivery}
    >
      <span className="flex min-w-0 items-center gap-2">
        <MonitorIcon
          className={ambient ? "size-4 shrink-0" : "size-4 shrink-0 text-warning-foreground"}
        />
        <span>
          {label}
          {inlineDetails}
        </span>
      </span>
      {threadId ? (
        <>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void navigate({ to: "/$threadId", params: { threadId } })}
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
            variant="destructive"
            title={backend === "native" ? "Stop computer input" : "Stops after the current action"}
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
      {error ? (
        <span role="alert" className="w-full text-xs">
          {error}
        </span>
      ) : null}
    </div>
  );
}
