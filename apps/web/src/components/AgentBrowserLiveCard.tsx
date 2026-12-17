import type { ThreadId } from "@t3tools/contracts";
import {
  BotIcon,
  GlobeIcon,
  HandIcon,
  MonitorIcon,
  PanelRightOpenIcon,
  PlayIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import {
  AGENT_BROWSER_ACTIVE_WINDOW_MS,
  describeAgentBrowserAction,
  isAgentBrowserActive,
  useAgentBrowserActivityStore,
} from "../agentBrowserActivityStore";
import { cn } from "../lib/utils";
import { pausePreviewThread } from "./computerControls";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import {
  describeAgentBrowserCapabilities,
  type AgentBrowserAccess,
  type BrowserCapabilityItem,
  type RuntimeAgentBrowser,
} from "./AgentBrowserLiveCard.logic";
import { Button } from "./ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const TONE_CLASS: Record<BrowserCapabilityItem["tone"], string> = {
  ok: "bg-success",
  pending: "bg-info animate-pulse",
  warning: "bg-warning",
  off: "bg-muted-foreground",
};

/** Compact "what can this agent reach" indicator for the active session. */
export function BrowserCapabilityChip(props: {
  readonly agentBrowser: RuntimeAgentBrowser | undefined;
  readonly access: AgentBrowserAccess;
}) {
  const items = describeAgentBrowserCapabilities(props.agentBrowser, props.access);
  if (items.length === 0) return null;
  const Icon = items.some((item) => item.key === "computerUse") ? MonitorIcon : GlobeIcon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="inline-flex items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-muted-foreground text-xs"
            data-testid="browser-capability-chip"
          />
        }
      >
        <Icon className="size-3" />
        {items.map((item) => (
          <span key={item.key} className="inline-flex items-center gap-1">
            <span className={cn("size-1.5 rounded-full", TONE_CLASS[item.tone])} />
            {item.label}
          </span>
        ))}
      </TooltipTrigger>
      <TooltipPopup>
        <div className="max-w-xs space-y-1 text-xs">
          <p>Browser and computer access for this session.</p>
          {items
            .filter((item) => item.detail)
            .map((item) => (
              <p key={item.key}>
                {item.label}: {item.detail}
              </p>
            ))}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * Shown in the chat while an agent drives a preview the user is not looking at: a live
 * thumbnail, what it is doing, and controls to watch or take over.
 */
export function AgentBrowserLiveCard(props: {
  readonly threadId: ThreadId;
  /** `gutter` stacks the card for the narrow column beside a wide conversation. */
  readonly placement?: "inline" | "gutter";
}) {
  const activity = useAgentBrowserActivityStore(
    (store) => store.byThreadId[String(props.threadId)],
  );
  const previewVisible = useRightPanelStore((store) => {
    const state = selectThreadRightPanelState(store.byThreadId, props.threadId);
    return state.isOpen && state.activeSurfaceId === "preview";
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => setNow(Date.now()), [activity]);
  useEffect(() => {
    if (!activity || activity.paused || activity.status === "running") return;
    const remaining =
      AGENT_BROWSER_ACTIVE_WINDOW_MS - (Date.now() - (activity.completedAt ?? activity.startedAt));
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), remaining + 50);
    return () => window.clearTimeout(timer);
  }, [activity]);

  if (!activity || previewVisible || !isAgentBrowserActive(activity, now)) return null;
  const setPaused = (paused: boolean) => {
    void pausePreviewThread(props.threadId, paused).catch(() => undefined);
  };
  const gutter = props.placement === "gutter";
  return (
    <div
      className={cn(
        "flex w-full rounded-lg border border-border bg-card text-sm shadow-xs",
        gutter
          ? "flex-wrap items-center gap-2 p-2.5"
          : "mx-auto mt-2 max-w-(--chat-content-max-width) items-center gap-3 px-3 py-2",
      )}
      data-testid="agent-browser-live-card"
      data-placement={gutter ? "gutter" : "inline"}
    >
      {activity.thumbnailDataUrl ? (
        <img
          src={activity.thumbnailDataUrl}
          alt="Live preview thumbnail"
          className={cn(
            "shrink-0 rounded border border-border object-cover object-top",
            gutter ? "aspect-video w-full" : "h-12 w-20",
          )}
        />
      ) : (
        <div
          className={cn(
            "flex shrink-0 items-center justify-center rounded border border-border bg-muted",
            gutter ? "aspect-video w-full" : "h-12 w-20",
          )}
        >
          <BotIcon className="size-4 text-muted-foreground" />
        </div>
      )}
      <div className={cn("min-w-0", gutter ? "basis-full" : "flex-1")}>
        <p className="truncate font-medium" aria-live="polite">
          {describeAgentBrowserAction(activity)}
        </p>
        <p className="truncate text-muted-foreground text-xs">
          {activity.title || activity.url || "F5 browser preview"}
        </p>
      </div>
      <Button
        size="xs"
        variant="ghost"
        onClick={() => useRightPanelStore.getState().open(props.threadId, "preview")}
      >
        <PanelRightOpenIcon />
        Watch
      </Button>
      {activity.paused ? (
        <Button size="xs" variant="outline" onClick={() => setPaused(false)}>
          <PlayIcon />
          Let agent continue
        </Button>
      ) : (
        <Button size="xs" variant="outline" onClick={() => setPaused(true)}>
          <HandIcon />
          Take over
        </Button>
      )}
    </div>
  );
}
