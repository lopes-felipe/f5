import type { RemoteEnvironmentView } from "@t3tools/contracts";

export type EnvironmentStatusTone = "success" | "info" | "outline" | "warning" | "error";

/** The status pill for a remote: connected, connecting, offline, needs action or error. */
export function environmentStatusPill(row: Pick<RemoteEnvironmentView, "status">): {
  readonly label: string;
  readonly tone: EnvironmentStatusTone;
} {
  switch (row.status) {
    case "connected":
      return { label: "Connected", tone: "success" };
    case "connecting":
      return { label: "Connecting", tone: "info" };
    case "installing":
      return { label: "Installing", tone: "info" };
    case "disconnected":
      return { label: "Offline", tone: "outline" };
    case "update-required":
    case "client-outdated":
    case "refused":
      return { label: "Needs action", tone: "warning" };
    case "error":
      return { label: "Error", tone: "error" };
  }
}

/** "v0.1.14 · linux-arm64 · update 0.1.15 staged", or undefined before the first connect. */
export function environmentVersionLine(
  row: Pick<RemoteEnvironmentView, "version" | "platform" | "updateStaged">,
): string | undefined {
  const parts = [
    row.version && `v${row.version}`,
    row.platform,
    row.updateStaged && `update ${row.updateStaged} staged`,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  const megabytes = bytes / 1024 ** 2;
  return `${megabytes >= 10 ? Math.round(megabytes) : megabytes.toFixed(1)} MB`;
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function relativeTime(iso: string | undefined, now: number): string | undefined {
  if (!iso) return undefined;
  const elapsed = Math.max(0, now - Date.parse(iso));
  if (!Number.isFinite(elapsed)) return undefined;
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

export interface InstallSample {
  readonly at: number;
  readonly bytes: number;
}

/** Rate and ETA use the samples from this window, so a stall shows up quickly. */
const RATE_WINDOW_MS = 10_000;
/** No progress for this long hides the rate and ETA. */
const STALL_MS = 60_000;

export interface InstallProgress {
  readonly phase: "Preparing" | "Uploading" | "Verifying and starting";
  readonly fraction?: number;
  readonly bytes?: string;
  readonly rate?: string;
  readonly eta?: string;
}

/** Install phase, bytes, rate and ETA for an installing remote; undefined otherwise. */
export function installProgress(
  row: Pick<RemoteEnvironmentView, "status" | "bytesReceived" | "bytesTotal">,
  samples: readonly InstallSample[],
  now: number = samples.at(-1)?.at ?? 0,
): InstallProgress | undefined {
  if (row.status !== "installing") return undefined;
  const total = row.bytesTotal;
  const received = row.bytesReceived;
  if (received === undefined || !total) return { phase: "Preparing" };
  const fraction = Math.min(1, received / total);
  const bytes = `${formatBytes(received)} of ${formatBytes(total)}`;
  if (received >= total) return { phase: "Verifying and starting", fraction: 1, bytes };
  const last = samples.at(-1);
  // A stall shows no rate rather than a stale one.
  if (!last || now - last.at > STALL_MS) return { phase: "Uploading", fraction, bytes };
  // Progress arrives once per chunk, so on a slow link the window may hold only the newest
  // sample; the one before it still gives a rate.
  const windowStart = samples.findIndex((sample) => last.at - sample.at <= RATE_WINDOW_MS);
  const first =
    windowStart >= 0 && windowStart < samples.length - 1 ? samples[windowStart] : samples.at(-2);
  if (!first || last.at <= first.at || last.bytes <= first.bytes)
    return { phase: "Uploading", fraction, bytes };
  const perSecond = ((last.bytes - first.bytes) * 1000) / (last.at - first.at);
  return {
    phase: "Uploading",
    fraction,
    bytes,
    rate: `${formatBytes(perSecond)}/s`,
    eta: `${formatDuration((total - received) / perSecond)} left`,
  };
}

export type EnvironmentPrimaryAction = "connect" | "retry" | "disconnect" | "cancel" | "update";
export type EnvironmentMenuAction = "edit" | "update" | "stop" | "forget" | "remove" | "uninstall";

/** The row's one primary button and the overflow entries that apply right now. */
export function environmentActions(
  row: Pick<RemoteEnvironmentView, "status" | "installed" | "pinnedEnvironmentId" | "outcomeClass">,
): {
  readonly primary: EnvironmentPrimaryAction;
  readonly menu: readonly EnvironmentMenuAction[];
} {
  const busy = row.status === "connecting" || row.status === "installing";
  const primary: EnvironmentPrimaryAction = busy
    ? "cancel"
    : row.status === "connected"
      ? "disconnect"
      : row.status === "update-required"
        ? "update"
        : row.status === "error" || row.status === "refused"
          ? "retry"
          : "connect";
  const installed = row.installed !== false;
  const menu: EnvironmentMenuAction[] = ["edit"];
  if (installed && !busy && primary !== "update" && row.status !== "client-outdated")
    menu.push("update");
  if (installed && !busy) menu.push("stop");
  if (row.pinnedEnvironmentId && (row.outcomeClass === "identity" || row.status === "refused"))
    menu.push("forget");
  menu.push("remove");
  // Without a runtime, uninstall still clears staged uploads and layers under ~/.f5/remote.
  menu.push("uninstall");
  return { primary, menu };
}

/** A sync time: hour and minute today, with the date on any other day. */
export function formatSyncedAt(value: string, now: Date): string {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "unknown";
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return at.toDateString() === now.toDateString()
    ? time
    : `${at.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

/**
 * `environments.connect` resolves even when the connection fails: the failure is row state.
 * Returns the reason to show, or undefined for success or a cancellation.
 */
export function connectFailure(
  rows: readonly Pick<RemoteEnvironmentView, "id" | "status" | "reason">[],
  id: string,
): string | undefined {
  const row = rows.find((entry) => entry.id === id);
  if (!row) return "The remote is no longer configured.";
  if (
    row.status === "error" ||
    row.status === "refused" ||
    row.status === "update-required" ||
    row.status === "client-outdated"
  )
    return row.reason ?? "The remote could not connect.";
  return undefined;
}

export type RemoteEnvironmentPaletteAction =
  | {
      readonly kind: "connect" | "disconnect" | "cancel" | "update";
      readonly id: string;
      readonly name: string;
      readonly value: string;
      readonly title: string;
      readonly searchTerms: readonly string[];
    }
  | {
      readonly kind: "add" | "settings";
      readonly value: string;
      readonly title: string;
      readonly searchTerms: readonly string[];
    };

/** Command palette entries: connect or disconnect each remote, add one, open Environments. */
export function remoteEnvironmentPaletteActions(
  rows: readonly Pick<RemoteEnvironmentView, "id" | "name" | "status">[],
): RemoteEnvironmentPaletteAction[] {
  const actions: RemoteEnvironmentPaletteAction[] = rows.flatMap((row) => {
    // F5 on this computer must update first; connecting again cannot help.
    if (row.status === "client-outdated") return [];
    const kind: "connect" | "disconnect" | "cancel" | "update" =
      row.status === "connected"
        ? "disconnect"
        : row.status === "connecting" || row.status === "installing"
          ? "cancel"
          : row.status === "update-required"
            ? "update"
            : "connect";
    const title = {
      connect: `Connect to ${row.name}`,
      disconnect: `Disconnect from ${row.name}`,
      cancel: `Cancel connecting to ${row.name}`,
      // An update restarts the remote, so it goes through Settings and its confirmation.
      update: `Update the runtime on ${row.name}`,
    }[kind];
    return [
      {
        kind,
        id: row.id,
        name: row.name,
        value: `action:remote-${kind}:${row.id}`,
        title,
        searchTerms: ["remote", "ssh", "environment", kind, row.name],
      },
    ];
  });
  actions.push(
    {
      kind: "add",
      value: "action:remote-add",
      title: "Add remote",
      searchTerms: ["add remote", "ssh", "host", "environment"],
    },
    {
      kind: "settings",
      value: "action:remote-settings",
      title: "Open Environments settings",
      searchTerms: ["environments", "remote", "ssh", "settings"],
    },
  );
  return actions;
}

export interface RemoteEnvironmentPaletteDeps {
  readonly connect: (
    id: string,
  ) => Promise<readonly Pick<RemoteEnvironmentView, "id" | "status" | "reason">[]>;
  /** Disconnect also cancels a connect in progress. */
  readonly disconnect: (id: string) => Promise<unknown>;
  readonly openSettings: () => Promise<unknown>;
  readonly openAddRemote: () => void;
  readonly toastError: (title: string, description: string | undefined) => void;
}

/** Runs a palette entry; failures become an error toast instead of a rejected promise. */
export async function runRemoteEnvironmentPaletteAction(
  action: RemoteEnvironmentPaletteAction,
  deps: RemoteEnvironmentPaletteDeps,
): Promise<void> {
  if (!("id" in action)) {
    if (action.kind === "add") deps.openAddRemote();
    else await deps.openSettings();
    return;
  }
  // An update restarts the remote, so it goes through Settings and its confirmation.
  if (action.kind === "update") {
    await deps.openSettings();
    return;
  }
  const kind = action.kind;
  const { id, name } = action;
  const verb = { connect: "connect to", disconnect: "disconnect from", cancel: "cancel" }[kind];
  try {
    if (kind !== "connect") {
      await deps.disconnect(id);
      return;
    }
    // A failed connect resolves with the row in a failed state.
    const reason = connectFailure(await deps.connect(id), id);
    if (reason) deps.toastError(`Could not connect to ${name}`, reason);
  } catch (error) {
    deps.toastError(
      kind === "cancel" ? `Could not cancel connecting to ${name}` : `Could not ${verb} ${name}`,
      error instanceof Error ? error.message : undefined,
    );
  }
}
