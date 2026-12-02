import { LOCAL_ENVIRONMENT_ID, WS_METHODS, type RemoteEnvironmentView } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState, type SyntheticEvent } from "react";
import { useObservedEnvironmentRow } from "../environmentConnections";
import { cn } from "../lib/utils";
import { remoteEnvironmentRequest } from "../remoteEnvironments";
import {
  connectFailure,
  environmentStatusPill,
  environmentVersionLine,
  relativeTime,
  type EnvironmentStatusTone,
} from "../remoteEnvironmentStatus";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "./ui/preview-card";
import { Spinner } from "./ui/spinner";

/**
 * React passes events from the portaled card up its component tree, so a sidebar row would
 * see them: a click toggles the project, Enter or Space is swallowed, a pointerdown starts a
 * drag and a right-click opens the project menu. The badge keeps them to itself.
 */
const stop = (event: SyntheticEvent) => event.stopPropagation();
const isolateFromRow = {
  onClick: stop,
  onKeyDown: stop,
  onPointerDown: stop,
  onContextMenu: stop,
};

const DOT_CLASS: Record<EnvironmentStatusTone, string> = {
  success: "bg-success",
  info: "bg-info animate-pulse",
  outline: "bg-muted-foreground/50",
  warning: "bg-warning",
  error: "bg-destructive",
};

/**
 * The "on <remote>" chip for projects and threads on an SSH host: a status dot, the remote's
 * name and a hover card with its status, reason, Connect or Disconnect and Settings.
 * Renders nothing for this computer.
 */
export function EnvironmentLocationBadge({
  environmentId,
  offline,
  prefix,
  className,
}: {
  readonly environmentId: string | undefined;
  /** The project or thread came from the offline index. */
  readonly offline?: boolean;
  readonly prefix?: string;
  readonly className?: string;
}) {
  const row = useObservedEnvironmentRow(
    environmentId && environmentId !== LOCAL_ENVIRONMENT_ID ? environmentId : undefined,
  );
  const navigate = useNavigate();
  // Counted, so an overlapping connect and cancel do not clear each other's pending state.
  const [pending, setPending] = useState(0);
  const [error, setError] = useState("");
  const connected = row?.status === "connected";
  // Connecting from another surface makes an earlier failure here stale.
  useEffect(() => {
    if (connected) setError("");
  }, [connected]);
  if (!environmentId || environmentId === LOCAL_ENVIRONMENT_ID) return null;
  const name = row?.name ?? "Remote host";
  const pill = row ? environmentStatusPill(row) : { label: "Offline", tone: "outline" as const };
  const busy = row?.status === "connecting" || row?.status === "installing";
  const version = row ? environmentVersionLine(row) : undefined;
  const lastConnected = relativeTime(row?.lastConnectedAt, Date.now());
  // An update restarts the remote and F5 on this computer may need updating first; both go
  // through Settings instead of a Connect that is bound to fail.
  const needsSettings = row?.status === "update-required" || row?.status === "client-outdated";
  const action = busy ? "cancel" : connected ? "disconnect" : "connect";
  const openSettings = () =>
    void navigate({ to: "/settings", search: { category: "environments" } });
  const toggle = async () => {
    if (!row) return;
    setPending((count) => count + 1);
    setError("");
    try {
      const rows = await remoteEnvironmentRequest<readonly RemoteEnvironmentView[]>(
        action === "connect" ? WS_METHODS.environmentsConnect : WS_METHODS.environmentsDisconnect,
        { id: row.id },
      );
      if (action === "connect") setError(connectFailure(rows, row.id) ?? "");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : action === "connect"
            ? "The remote could not connect."
            : "The remote could not disconnect.",
      );
    } finally {
      setPending((count) => count - 1);
    }
  };
  return (
    <PreviewCard>
      <PreviewCardTrigger
        // Inside a sidebar row the chip must not toggle the row or join its roving tab
        // order; keyboard users reach the same actions from the command palette.
        render={<span tabIndex={-1} {...isolateFromRow} />}
        aria-label={`${name}: ${pill.label}`}
        className={cn(
          "inline-flex max-w-28 shrink-0 items-center gap-1 rounded border border-border px-1 text-2xs text-muted-foreground",
          className,
        )}
        data-environment-status={row?.status ?? "unknown"}
      >
        <span className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[pill.tone])} aria-hidden />
        <span className="truncate">
          {prefix ? `${prefix} ` : ""}
          {name}
          {offline && !connected ? " · Offline" : ""}
        </span>
      </PreviewCardTrigger>
      <PreviewCardPopup className="w-64 space-y-2 p-3 text-ui" {...isolateFromRow}>
        <div className="flex items-center justify-between gap-2">
          <p className="truncate font-medium text-foreground">{name}</p>
          <Badge variant={pill.tone} size="sm">
            {pill.label}
          </Badge>
        </div>
        {version ? <p className="text-muted-foreground">{version}</p> : null}
        {row?.reason && !connected ? <p>{row.reason}</p> : null}
        {lastConnected ? (
          <p className="text-muted-foreground">Last connected {lastConnected}</p>
        ) : null}
        {error ? (
          <p role="alert" className="text-destructive-foreground">
            {error}
          </p>
        ) : null}
        <div className="flex gap-2">
          {row && !needsSettings ? (
            <Button
              size="xs"
              variant="outline"
              // Cancel stays available while a connect started here is still running.
              disabled={pending > 0 && action !== "cancel"}
              onClick={() => void toggle()}
            >
              {pending > 0 && action !== "cancel" ? <Spinner className="size-3" /> : null}
              {action === "cancel" ? "Cancel" : action === "disconnect" ? "Disconnect" : "Connect"}
            </Button>
          ) : null}
          <Button size="xs" variant={needsSettings ? "outline" : "ghost"} onClick={openSettings}>
            {row?.status === "update-required" ? "Update in Settings" : "Settings"}
          </Button>
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}
