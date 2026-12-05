import { useShallow } from "zustand/react/shallow";
import { useNavigate } from "@tanstack/react-router";
import { AGENT_ACTIVITY_WINDOW_MS, isAgentActivityRecent } from "../agentActivityWindow";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ComputerAccessPush, ComputerGrant, ThreadId } from "@t3tools/contracts";
import {
  CheckIcon,
  ClockIcon,
  HistoryIcon,
  MonitorIcon,
  PauseIcon,
  PlayIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  useAgentComputerActivityStore,
  computerHolderFor,
  isAgentComputerActive,
  EMPTY_COMPUTER_REQUESTS,
} from "../agentComputerActivityStore";
import { useKeyedUiState } from "../lib/keyedUiState";
import { cn } from "../lib/utils";
import { readNativeApi } from "../nativeApi";
import { useStore } from "../store";
import {
  canReleaseChrome,
  cardActivity,
  CHROME_IN_USE_ANNOUNCEMENT,
  CHROME_PHASE_LABEL,
  CHROME_PHASE_TONE,
  chromePhase,
  computerBackendLabel,
  computerGrantLabel,
  computerStatusTone,
  describeComputerAction,
  isChromeOnlyHolder,
  COMPUTER_STATUS_TONE_CLASS,
} from "./AgentComputerLiveCard.logic";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";
import {
  CHROME_RELEASE_TITLE,
  pauseComputerThread,
  releaseChromeReservation,
  stopComputerTurn,
  useLinger,
  waitingForAgentText,
} from "./computerControls";
const EMPTY_GRANTS: ReadonlyArray<ComputerGrant> = [];
type AccessRequest = typeof ComputerAccessPush.Type & { settled?: boolean; allowed?: boolean };
const KIND_LABEL: Record<AccessRequest["kind"], string> = {
  apps: "Apps",
  "session-actions": "Session actions",
  "chrome-setup": "Browser setup",
  "chrome-session": "Browser session",
  "foreground-takeover": "Foreground takeover",
};

export function AgentComputerLiveCard({
  threadId,
  placement = "inline",
}: {
  threadId: ThreadId;
  /** `gutter` stacks the card for the narrow column beside a wide conversation. */
  placement?: "inline" | "gutter";
}) {
  const gutter = placement === "gutter";
  const placementClassName = gutter
    ? "flex w-full flex-wrap"
    : "mx-auto mt-2 flex w-full max-w-(--chat-content-max-width)";
  const activity = useAgentComputerActivityStore((state) => state.activity[threadId]);
  const capture = useAgentComputerActivityStore((state) => state.lastCapture[threadId]);
  const grants = useAgentComputerActivityStore((state) => state.grants[threadId] ?? EMPTY_GRANTS);
  const appNames = useAgentComputerActivityStore(
    useShallow((state) =>
      Object.fromEntries(grants.map((grant) => [grant.appId, state.appNames[grant.appId]])),
    ),
  );
  const requests = useAgentComputerActivityStore(
    (state) => state.requestsByThread[threadId] ?? EMPTY_COMPUTER_REQUESTS,
  );
  const actions = useAgentComputerActivityStore((state) => state.history[threadId]);
  const stopUnconfirmed = useAgentComputerActivityStore((state) => state.stopUnconfirmed[threadId]);
  const pausedLocally = useAgentComputerActivityStore((state) => state.paused[threadId]);
  const held = useAgentComputerActivityStore(
    (state) =>
      state.leases.holders.some((holder) => holder.threadId === threadId) ||
      state.leases.pendingTakeover?.threadId === threadId,
  );
  const chrome = useAgentComputerActivityStore(
    (state) => computerHolderFor(state.leases, threadId)?.browser,
  );
  const execution = useAgentComputerActivityStore((state) =>
    computerHolderFor(state.leases, threadId),
  );
  const waiting =
    execution?.state === "paused" || execution?.state === "recovery"
      ? undefined
      : execution?.state === "waiting-agent"
        ? waitingForAgentText(execution.blockedBy)
        : execution?.state === "waiting-user"
          ? execution.appName
            ? "Waiting for you to finish in " + execution.appName
            : "Waiting while you use the computer"
          : undefined;
  const paused = pausedLocally || execution?.state === "paused" || execution?.state === "recovery";
  const pendingTakeover = useAgentComputerActivityStore(
    (state) => state.leases.pendingTakeover?.threadId === threadId,
  );
  const chromeLinger = useLinger(execution?.browser === "working");
  const turnRunning = useStore(
    (store) =>
      store.threads.find((thread) => thread.id === threadId)?.session?.status === "running",
  );
  const lastLeaseAt = useAgentComputerActivityStore((state) => state.lastLeaseAt[threadId]);
  const navigate = useNavigate();
  const [now, setNow] = useState(Date.now());
  // Outlive a remount: the card moves between the inline slot and the wide-window
  // gutter, and a pending Release must stay single-flight across that move.
  const [error, setError] = useKeyedUiState(`computer-card:error:${threadId}`, "");
  const [releasing, setReleasing] = useKeyedUiState(`computer-card:releasing:${threadId}`, false);
  // The store keeps the last action forever and Chrome calls record none, so a finished
  // action only counts while it is recent: an old refusal or failure must not stick.
  const recentActivity =
    activity && (activity.status === "started" || isAgentActivityRecent(activity.at, now))
      ? activity
      : undefined;
  // The last call was refused because another thread in this profile holds control.
  const heldBy =
    recentActivity?.status === "failed" && recentActivity.outcome === "Busy"
      ? (recentActivity.heldByThreadId as ThreadId | undefined)
      : undefined;
  const heldByTitle = useStore((store) =>
    heldBy ? store.threads.find((thread) => thread.id === heldBy)?.title : undefined,
  );
  const releasable = canReleaseChrome({
    holder: execution,
    turnRunning,
    lingering: chromeLinger,
  });
  const chromeOnly = isChromeOnlyHolder({
    holder: execution,
    pendingTakeover,
    recentActivityStatus: recentActivity?.status,
    paused,
    stopUnconfirmed,
    grantCount: grants.length,
  });
  // At rest Release can free Chrome; otherwise the agent may call it at any moment, so the
  // strip keeps Pause and Stop.
  const chromeStripPhase =
    chromeOnly && !releasable ? chromePhase(execution, chromeLinger) : undefined;
  // A message belongs to the controls that showed it: a Release refusal must not carry over
  // into the full card or the strip's Pause and Stop, nor a Stop error onto Release.
  // Only on a real layout change: moving into or out of the gutter remounts the
  // card, and that must not clear the message it was showing.
  const layout = chromeOnly ? (chromeStripPhase ? "strip-controls" : "strip-release") : "card";
  const lastLayoutRef = useRef(layout);
  useEffect(() => {
    if (lastLayoutRef.current === layout) return;
    lastLayoutRef.current = layout;
    setError("");
  }, [layout, setError]);
  useEffect(() => {
    setNow(Date.now());
  }, [activity, lastLeaseAt, held]);
  // Also runs while held: a recent action's expiry decides between the strip and full card.
  useEffect(() => {
    const expiries = [
      activity && activity.status !== "started"
        ? activity.at + AGENT_ACTIVITY_WINDOW_MS
        : undefined,
      lastLeaseAt !== undefined ? lastLeaseAt + AGENT_ACTIVITY_WINDOW_MS : undefined,
    ].filter((expiry): expiry is number => expiry !== undefined && expiry > now);
    if (!expiries.length) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, Math.min(...expiries) - Date.now()) + 50,
    );
    return () => clearTimeout(timer);
  }, [activity, lastLeaseAt, held, now]);
  const history = useMemo(() => [...requests].reverse(), [requests]);
  const run = (action: () => Promise<unknown>) => {
    setError("");
    void action().catch((cause) =>
      setError(cause instanceof Error ? cause.message : "Computer control could not be updated."),
    );
  };
  const releaseButton = (
    <Button
      size="xs"
      variant="ghost"
      title={CHROME_RELEASE_TITLE}
      // One request at a time: a second click would report "no longer holds Chrome" after
      // the first one succeeded.
      disabled={releasing}
      onClick={() => {
        setError("");
        setReleasing(true);
        void releaseChromeReservation(threadId).then((message) => {
          setReleasing(false);
          setError(message);
        });
      }}
    >
      Release
    </Button>
  );
  const visible =
    stopUnconfirmed ||
    paused ||
    grants.length > 0 ||
    isAgentComputerActive(activity, now, held, lastLeaseAt);
  if (!visible) {
    const latest = history[0];
    if (!latest && !actions?.length) return null;
    return (
      <div
        className={cn(
          placementClassName,
          "items-center gap-2 rounded-lg border border-border bg-card px-3 py-1 text-muted-foreground text-xs shadow-xs",
        )}
        data-testid="computer-access-summary"
        data-placement={placement}
      >
        <MonitorIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate" aria-live="polite">
          {latest ? "Computer access · last request" : "Computer actions"}{" "}
          {latest ? (!latest.settled ? "pending" : latest.allowed ? "allowed" : "not allowed") : ""}
        </span>
        {actions?.length ? <ComputerActionsHistory history={actions} /> : null}
        {history.length ? <ComputerAccessHistory history={history} /> : null}
      </div>
    );
  }
  const shown = cardActivity(activity, chrome);
  if (chromeOnly) {
    // Stop is quiet: Chrome never takes the mouse or keyboard.
    const phase = chromeStripPhase;
    return (
      <div
        className={cn(
          placementClassName,
          "flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-1 text-muted-foreground text-xs shadow-xs",
        )}
        data-testid="computer-chrome-strip"
        data-chrome-phase={phase ?? "idle"}
        data-placement={placement}
      >
        <MonitorIcon className="size-3.5 shrink-0" />
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full motion-reduce:animate-none",
              COMPUTER_STATUS_TONE_CLASS[phase ? CHROME_PHASE_TONE[phase] : "ok"],
            )}
          />
          {/* Read on demand, the label gives the accurate phase, as the header chip's name
              does. Only the announcement is phase-neutral across calls, so assistive tech
              isn't told "using" then "ready" every few seconds. */}
          <span className={cn("truncate", phase === "live" && "text-foreground")}>
            {phase ? CHROME_PHASE_LABEL[phase] : "Chrome idle"}
          </span>
          <span className="sr-only" aria-live="polite">
            {phase === "live" || phase === "ready"
              ? CHROME_IN_USE_ANNOUNCEMENT
              : phase
                ? CHROME_PHASE_LABEL[phase]
                : "Chrome idle"}
          </span>
        </span>
        {actions?.length ? <ComputerActionsHistory history={actions} /> : null}
        {history.length ? <ComputerAccessHistory history={history} /> : null}
        {phase ? (
          <>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => run(() => pauseComputerThread(threadId, true))}
            >
              <PauseIcon />
              Pause
            </Button>
            <Button
              size="xs"
              variant="ghost"
              className="text-destructive-foreground"
              title={
                execution?.backend === "native"
                  ? "Stop computer input"
                  : "Stops after the current action"
              }
              onClick={() => run(() => stopComputerTurn(threadId))}
            >
              <SquareIcon />
              Stop
            </Button>
          </>
        ) : (
          releaseButton
        )}
        {error ? (
          <span role="alert" className="w-full text-destructive-foreground">
            {error}
          </span>
        ) : null}
      </div>
    );
  }
  const native = shown?.backend === "native";
  const backendLabel = computerBackendLabel(shown?.backend);
  const tone = paused
    ? "warning"
    : waiting
      ? "pending"
      : computerStatusTone(shown, { paused, held, chrome });
  const summary =
    execution?.state === "recovery"
      ? "Needs recovery"
      : paused
        ? "Paused"
        : (waiting ??
          (execution?.delivery === "background" && execution.state === "active"
            ? "Working in background"
            : describeComputerAction(shown, { paused, held, chrome })));
  return (
    <div
      className={cn(
        placementClassName,
        "flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-card px-3 py-2 text-sm shadow-xs",
        paused && "border-warning/50",
      )}
      data-testid="computer-live-card"
      data-placement={placement}
    >
      {capture?.thumbnailDataUrl ? (
        <img
          src={capture.thumbnailDataUrl}
          alt="Last captured computer action"
          title={capture.appName ? `Last capture · ${capture.appName}` : "Last capture"}
          className={cn(
            "shrink-0 rounded border border-border object-cover object-top",
            gutter ? "aspect-video w-full" : "h-12 w-20",
          )}
        />
      ) : null}
      <div className={cn("space-y-1", gutter ? "min-w-0 basis-full" : "min-w-40 flex-1")}>
        <p className="flex items-center gap-1.5 truncate font-medium" aria-live="polite">
          <span
            className={cn("size-1.5 shrink-0 rounded-full", COMPUTER_STATUS_TONE_CLASS[tone])}
          />
          <span className="truncate">{stopUnconfirmed ? "Stop unconfirmed" : summary}</span>
          {shown?.appName && !paused && !waiting ? (
            <span className="truncate font-normal text-muted-foreground">· {shown.appName}</span>
          ) : null}
          {backendLabel ? (
            <span className="shrink-0 font-normal text-muted-foreground">· {backendLabel}</span>
          ) : null}
        </p>
        <div className="flex flex-wrap items-center gap-1">
          {grants.length === 0 ? (
            <span className="text-muted-foreground text-xs">No apps allowed</span>
          ) : (
            grants.map((grant) => {
              const name = appNames[grant.appId] ?? grant.appId;
              return (
                <Badge key={grant.appId} variant="outline" className="gap-1 pr-0.5">
                  {name} · {computerGrantLabel(grant.tier, grant.allowTyping)}
                  <button
                    type="button"
                    aria-label={`Revoke ${name}`}
                    title={`Revoke ${name}`}
                    className="rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={() =>
                      run(async () =>
                        readNativeApi()?.computer?.access.revoke({ threadId, appId: grant.appId }),
                      )
                    }
                  >
                    <XIcon className="size-3" />
                  </button>
                </Badge>
              );
            })
          )}
        </div>
        {heldBy ? (
          <p className="flex flex-wrap items-center gap-1 text-muted-foreground text-xs">
            Held by
            <Button
              size="xs"
              variant="outline"
              data-testid="computer-held-by"
              title="Go to the thread holding control"
              onClick={() => void navigate({ to: "/$threadId", params: { threadId: heldBy } })}
            >
              {heldByTitle ?? "another thread"}
            </Button>
          </p>
        ) : null}
        {/* From the recent action, not `shown`: a Chrome holder hides the action it predates. */}
        {(shown ?? recentActivity)?.outcome === "OutcomeUnknown" ? (
          <p className="text-warning-foreground text-xs">
            Check the app before resuming. Observe the result before another action.
          </p>
        ) : null}
        {paused && !window.desktopBridge?.computerAutomation ? (
          <p className="text-muted-foreground text-xs">Resume on the computer running F5.</p>
        ) : null}
        {error ? (
          <p role="alert" className="text-destructive-foreground text-xs">
            {error}
          </p>
        ) : null}
      </div>
      {/* Controls wrap onto another row so Stop remains reachable at narrow widths. */}
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
        {actions?.length ? <ComputerActionsHistory history={actions} /> : null}
        {history.length > 0 ? <ComputerAccessHistory history={history} /> : null}
        {/* Whatever keeps the full card (grants, a recent failure, a pause), Chrome at rest
            stays releasable from its own thread. */}
        {releasable ? releaseButton : null}
        <Button
          size="xs"
          variant="outline"
          onClick={() => run(() => pauseComputerThread(threadId, !paused))}
        >
          {paused ? <PlayIcon /> : <PauseIcon />}
          {paused ? "Resume" : "Pause"}
        </Button>
        <Button
          size="xs"
          variant="destructive"
          title={native ? "Stop computer input" : "Stops after the current action"}
          onClick={() => run(() => stopComputerTurn(threadId))}
        >
          <SquareIcon />
          {stopUnconfirmed ? "Retry Stop" : "Stop"}
        </Button>
      </div>
    </div>
  );
}

function ComputerAccessHistory({ history }: { history: ReadonlyArray<AccessRequest> }) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button size="xs" variant="ghost">
            <HistoryIcon />
            History ({history.length})
          </Button>
        }
      />
      <PopoverPopup className="w-96" align="end">
        <PopoverTitle className="mb-2 text-sm">Access requests</PopoverTitle>
        <ul className="max-h-72 space-y-1 overflow-y-auto" data-testid="computer-access-history">
          {history.map((request) => (
            <li key={request.requestId} className="flex gap-2 rounded-md px-1 py-1.5 text-sm">
              {!request.settled ? (
                <ClockIcon
                  aria-label="Pending"
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                />
              ) : request.allowed ? (
                <CheckIcon aria-label="Allowed" className="mt-0.5 size-3.5 shrink-0 text-success" />
              ) : (
                <XIcon
                  aria-label="Not allowed"
                  className="mt-0.5 size-3.5 shrink-0 text-destructive-foreground"
                />
              )}
              <div className="min-w-0 flex-1">
                {/* Settlement is request-wide, so list what was asked for, not what was granted. */}
                <p className="truncate font-medium">
                  <span className="font-normal text-muted-foreground">Requested: </span>
                  {request.apps.length > 0
                    ? request.apps
                        .map(
                          (app) =>
                            `${app.name} · ${computerGrantLabel(app.tier, request.typingRequested ?? false)}`,
                        )
                        .join(", ")
                    : KIND_LABEL[request.kind]}
                </p>
                {request.reason ? (
                  <p className="line-clamp-2 text-muted-foreground text-xs">{request.reason}</p>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </PopoverPopup>
    </Popover>
  );
}

function ComputerActionsHistory({
  history,
}: {
  history: ReadonlyArray<import("@t3tools/contracts").ComputerActivity & { at: number }>;
}) {
  const [openedAt, setOpenedAt] = useState(Date.now());
  return (
    <Popover
      onOpenChange={(open) => {
        if (open) setOpenedAt(Date.now());
      }}
    >
      <PopoverTrigger
        render={
          <Button size="xs" variant="ghost">
            <HistoryIcon />
            Actions ({history.length})
          </Button>
        }
      />
      <PopoverPopup className="w-96" align="end">
        <PopoverTitle className="mb-2 text-sm">Computer actions</PopoverTitle>
        <ul className="max-h-72 space-y-2 overflow-y-auto">
          {[...history].reverse().map((entry, index) => (
            <li key={`${entry.at}:${index}`} className="text-sm">
              <p>
                {describeComputerAction(entry, {})}
                {entry.appName ? ` · ${entry.appName}` : ""}{" "}
                {entry.delivery === "background" ? (
                  <Badge variant="outline">background</Badge>
                ) : null}
              </p>
              <p className="text-muted-foreground text-xs">
                {entry.outcome ? `${entry.outcome} · ` : ""}
                {Math.max(0, Math.floor((openedAt - entry.at) / 1000))}s ago
              </p>
            </li>
          ))}
        </ul>
      </PopoverPopup>
    </Popover>
  );
}
