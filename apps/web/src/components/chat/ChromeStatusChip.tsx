import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { AgentComputerUseHolder, ThreadId } from "@t3tools/contracts";
import { PauseIcon, SquareIcon } from "lucide-react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useAgentComputerActivityStore } from "../../agentComputerActivityStore";
import { cn } from "../../lib/utils";
import { useStore } from "../../store";
import {
  canReleaseChrome,
  CHROME_PHASE_LABEL,
  CHROME_PHASE_TONE,
  chromePhase,
  COMPUTER_STATUS_TONE_CLASS,
  isQuietChromeHolder,
  type ChromePhase,
} from "../AgentComputerLiveCard.logic";
import {
  computerStopShortcutLabel,
  pauseComputerThread,
  stopComputerTurn,
  useLingeringIds,
} from "../computerControls";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

type ChipPlacement = "header" | "floating";

interface ShownChromeHolder {
  readonly holder: AgentComputerUseHolder;
  readonly phase: ChromePhase;
  readonly title: string | undefined;
}

/** The loudest phase across holders: a running call, then ready, then unreported. */
const PHASE_RANK: Record<ChromePhase, number> = { live: 2, ready: 1, unreported: 0 };

/** How many header chips are mounted: while one is, the floating chip stays away. */
const useHeaderChipCount = create<{ count: number }>(() => ({ count: 0 }));

/**
 * Agent Chrome held by other threads, as a small chip in the chat header's status cluster.
 * It sits in the header's flow, so it never covers the title, and opens a popover on click
 * with View, Pause and Stop. The holding thread's own card shows its Chrome instead, and a
 * runtime at rest (no call, no turn) shows nothing: another thread preempts it on demand.
 * Pauses, takeovers, waits and an unconfirmed Stop stay in the global banner.
 */
export function ChromeStatusChip({ activeThreadId }: { activeThreadId: ThreadId }) {
  useEffect(() => {
    useHeaderChipCount.setState((state) => ({ count: state.count + 1 }));
    return () => useHeaderChipCount.setState((state) => ({ count: state.count - 1 }));
  }, []);
  return <ChromeStatus activeThreadId={activeThreadId} placement="header" />;
}

/**
 * The same chip in the window's top-center stack, for routes without a chat header (home,
 * settings, workflows), so agent Chrome and its Pause and Stop never go missing.
 */
export function FloatingChromeStatusChip() {
  const headerMounted = useHeaderChipCount((state) => state.count > 0);
  return headerMounted ? null : <ChromeStatus placement="floating" />;
}

function ChromeStatus({
  activeThreadId,
  placement,
}: {
  activeThreadId?: ThreadId;
  placement: ChipPlacement;
}) {
  const leases = useAgentComputerActivityStore((state) => state.leases);
  const pausedThreads = useAgentComputerActivityStore((state) => state.paused);
  const stopUnconfirmed = useAgentComputerActivityStore((state) => state.stopUnconfirmed);
  // Per thread: one thread's call never makes another's idle runtime read as in use.
  const lingering = useLingeringIds(
    leases.holders.flatMap((holder) => (holder.browser === "working" ? [holder.threadId] : [])),
  );
  const candidates = leases.holders.filter(
    (holder) =>
      holder.threadId !== activeThreadId &&
      isQuietChromeHolder(holder, {
        pausedLocally: !!pausedThreads[holder.threadId],
        pendingTakeover: leases.pendingTakeover?.threadId === holder.threadId,
        stopUnconfirmed: !!stopUnconfirmed[holder.threadId],
      }),
  );
  // Title and whether the turn runs, flattened per candidate so a shallow compare holds.
  const threadInfo = useStore(
    useShallow((store) =>
      candidates.flatMap((holder) => {
        const thread = store.threads.find((entry) => entry.id === holder.threadId);
        return [thread?.title, thread?.session?.status === "running"] as const;
      }),
    ),
  );
  const shown = candidates.flatMap((holder, index): ShownChromeHolder[] => {
    const title = threadInfo[index * 2] as string | undefined;
    const turnRunning = threadInfo[index * 2 + 1] === true;
    const lingers = lingering.has(holder.threadId);
    const phase = chromePhase(holder, lingers);
    if (!phase || canReleaseChrome({ holder, turnRunning, lingering: lingers })) return [];
    return [{ holder, phase, title }];
  });
  if (!shown.length) return null;
  return (
    <ChromeStatusChipView
      shown={shown}
      placement={placement}
      stopShortcut={computerStopShortcutLabel(leases)}
    />
  );
}

function ChromeStatusChipView({
  shown,
  placement,
  stopShortcut,
}: {
  shown: ReadonlyArray<ShownChromeHolder>;
  placement: ChipPlacement;
  stopShortcut: string;
}) {
  const floating = placement === "floating";
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const navigate = useNavigate();
  const phase = shown.reduce<ChromePhase>(
    (loudest, entry) => (PHASE_RANK[entry.phase] > PHASE_RANK[loudest] ? entry.phase : loudest),
    "unreported",
  );
  const single = shown.length === 1 ? shown[0] : undefined;
  const detail = single ? (single.title ?? "another thread") : `${shown.length} threads`;
  const ariaLabel = single
    ? `${CHROME_PHASE_LABEL[single.phase]} in ${detail}`
    : `Chrome in use by ${detail}`;
  const run = (operation: () => Promise<void>) => {
    setError("");
    void operation().catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : "Chrome control could not be updated."),
    );
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setError("");
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={ariaLabel}
            title={ariaLabel}
            data-testid="chrome-status-chip"
            data-chrome-phase={phase}
            data-placement={placement}
            className={cn(
              "inline-flex min-w-0 shrink items-center gap-1.5 whitespace-nowrap rounded-full border border-border font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              floating
                ? // Over the frameless titlebar's drag region, which would otherwise take the click.
                  "pointer-events-auto h-6 max-w-full bg-background/95 px-2.5 text-xs shadow-sm [-webkit-app-region:no-drag]"
                : "h-5 bg-card px-2 text-2xs",
            )}
          />
        }
      >
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full motion-reduce:animate-none",
            COMPUTER_STATUS_TONE_CLASS[CHROME_PHASE_TONE[phase]],
          )}
        />
        <span className="shrink-0">Chrome</span>
        <span
          className={cn(
            "min-w-0 max-w-40 truncate",
            !floating && "hidden @lg/header-actions:inline",
          )}
        >
          · {detail}
        </span>
      </PopoverTrigger>
      <PopoverPopup className="w-80" align={floating ? "center" : "start"}>
        <PopoverTitle className="mb-2 text-sm">Agent Chrome</PopoverTitle>
        <ul className="space-y-2" data-testid="chrome-status-holders">
          {shown.map(({ holder, phase: holderPhase, title }) => (
            <li key={holder.threadId} className="space-y-1 text-sm">
              <p className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 shrink-0 rounded-full motion-reduce:animate-none",
                    COMPUTER_STATUS_TONE_CLASS[CHROME_PHASE_TONE[holderPhase]],
                  )}
                />
                <span className="shrink-0">{CHROME_PHASE_LABEL[holderPhase]}</span>
                <span className="min-w-0 truncate text-muted-foreground">
                  · {title ?? "another thread"}
                </span>
              </p>
              <div className="flex items-center justify-end gap-1">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setOpen(false);
                    void navigate({ to: "/$threadId", params: { threadId: holder.threadId } });
                  }}
                >
                  View
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  title={`Stop shortcut: ${stopShortcut}`}
                  onClick={() => run(() => pauseComputerThread(holder.threadId, true))}
                >
                  <PauseIcon />
                  Pause
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  className="text-destructive-foreground"
                  title={
                    holder.backend === "native"
                      ? "Stop computer input"
                      : "Stops after the current action"
                  }
                  onClick={() => run(() => stopComputerTurn(holder.threadId))}
                >
                  <SquareIcon />
                  Stop
                </Button>
              </div>
            </li>
          ))}
        </ul>
        {error ? (
          <p role="alert" className="mt-2 text-destructive-foreground text-xs">
            {error}
          </p>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
