import { LOCAL_ENVIRONMENT_ID, WS_METHODS } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useObservedEnvironmentRow } from "../environmentConnections";
import { cn } from "../lib/utils";
import { remoteEnvironmentRequest } from "../remoteEnvironments";
import {
  environmentStatusPill,
  environmentVersionLine,
  relativeTime,
  type EnvironmentStatusTone,
} from "../remoteEnvironmentStatus";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "./ui/preview-card";
import { Spinner } from "./ui/spinner";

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
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  if (!environmentId || environmentId === LOCAL_ENVIRONMENT_ID) return null;
  const name = row?.name ?? "Remote host";
  const pill = row ? environmentStatusPill(row) : { label: "Offline", tone: "outline" as const };
  const connected = row?.status === "connected";
  const busy = row?.status === "connecting" || row?.status === "installing";
  const version = row ? environmentVersionLine(row) : undefined;
  const lastConnected = relativeTime(row?.lastConnectedAt, Date.now());
  const toggle = async () => {
    if (!row) return;
    setPending(true);
    setError("");
    try {
      await remoteEnvironmentRequest(
        connected || busy ? WS_METHODS.environmentsDisconnect : WS_METHODS.environmentsConnect,
        { id: row.id },
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The remote could not connect.");
    } finally {
      setPending(false);
    }
  };
  return (
    <PreviewCard>
      <PreviewCardTrigger
        render={<span tabIndex={0} />}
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
      <PreviewCardPopup className="w-64 space-y-2 p-3 text-ui">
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
          {row ? (
            <Button size="xs" variant="outline" disabled={pending} onClick={() => void toggle()}>
              {pending ? <Spinner className="size-3" /> : null}
              {busy ? "Cancel" : connected ? "Disconnect" : "Connect"}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void navigate({ to: "/settings", search: { category: "environments" } })}
          >
            Settings
          </Button>
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}
