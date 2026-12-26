import { WS_METHODS, type RemoteEnvironmentView } from "@t3tools/contracts";
import { ChevronDownIcon, EllipsisIcon, PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { remoteEnvironmentRequest, useRemoteEnvironments } from "../../remoteEnvironments";
import {
  environmentActions,
  environmentStatusPill,
  environmentVersionLine,
  installProgress,
  relativeTime,
  type EnvironmentMenuAction,
  type EnvironmentPrimaryAction,
  type InstallSample,
} from "../../remoteEnvironmentStatus";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { RemoteProviderAccounts } from "./RemoteProviderAccounts";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { RemoteEnvironmentDialog } from "./RemoteEnvironmentDialog";
import { SettingsCard } from "./SettingsCard";

type Confirm =
  | { readonly kind: "remove" | "forget" | "update"; readonly row: RemoteEnvironmentView }
  | { readonly kind: "uninstall"; readonly row: RemoteEnvironmentView; readonly typed: string };

const PRIMARY_LABELS: Record<EnvironmentPrimaryAction, string> = {
  connect: "Connect",
  retry: "Retry",
  disconnect: "Disconnect",
  cancel: "Cancel",
  update: "Update runtime",
};
const MENU_LABELS: Record<EnvironmentMenuAction, string> = {
  edit: "Edit…",
  update: "Update runtime",
  stop: "Stop remote server",
  forget: "Forget identity and reconnect…",
  remove: "Remove from F5…",
  uninstall: "Uninstall from host…",
};
const OUTCOME_LABELS: Record<NonNullable<RemoteEnvironmentView["outcomeClass"]>, string> = {
  "host-key": "Host key",
  auth: "Sign-in",
  platform: "Unsupported platform",
  glibc: "glibc too old",
  disk: "Not enough disk space",
  openssh: "OpenSSH",
  forward: "Socket forward",
  transport: "Connection lost or unreachable",
  version: "Version window",
  identity: "Environment identity",
  runtime: "Runtime",
  "not-installed": "Nothing installed",
};

/** Upload samples for rate and ETA; reset whenever the row leaves the installing state. */
/**
 * Progress samples for the install rate, kept in state so a render sees the sample its own
 * progress event added. `now` ticks while installing, so a stalled upload drops its rate.
 */
function useInstallSamples(row: RemoteEnvironmentView): {
  readonly samples: readonly InstallSample[];
  readonly now: number;
} {
  const [samples, setSamples] = useState<readonly InstallSample[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const installing = row.status === "installing";
  useEffect(() => {
    if (!installing || row.bytesReceived === undefined) {
      setSamples([]);
      return;
    }
    const bytes = row.bytesReceived;
    // A repeated effect run (StrictMode) reports the same bytes; keep one sample for them.
    setSamples((previous) =>
      previous.at(-1)?.bytes === bytes
        ? previous
        : [...previous.slice(-30), { at: Date.now(), bytes }],
    );
    setNow(Date.now());
  }, [installing, row.bytesReceived]);
  useEffect(() => {
    if (!installing) return;
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [installing]);
  return { samples, now };
}

function EnvironmentRow({
  row,
  pending,
  error,
  onCommand,
  onMenu,
}: {
  readonly row: RemoteEnvironmentView;
  readonly pending: boolean;
  readonly error: string | undefined;
  readonly onCommand: (method: string) => void;
  readonly onMenu: (action: EnvironmentMenuAction) => void;
}) {
  const host = row.routes.find((route) => route.kind === "ssh")?.host;
  const pill = environmentStatusPill(row);
  const version = environmentVersionLine(row);
  const install = useInstallSamples(row);
  const progress = installProgress(row, install.samples, install.now);
  const { primary, menu } = environmentActions(row);
  const lastConnected = relativeTime(row.lastConnectedAt, Date.now());
  const [details, setDetails] = useState(false);
  const runPrimary = () => {
    if (primary === "update") onMenu("update");
    else
      onCommand(
        primary === "disconnect" || primary === "cancel"
          ? WS_METHODS.environmentsDisconnect
          : WS_METHODS.environmentsConnect,
      );
  };
  return (
    <li className="space-y-2 border-b border-border py-3 last:border-b-0" data-environment={row.id}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_16rem] space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate text-sm font-medium text-foreground">{row.name}</p>
            <Badge variant={pill.tone} size="sm" data-status={row.status}>
              {pill.label}
            </Badge>
          </div>
          <p className="text-ui text-muted-foreground">
            {[host, version].filter(Boolean).join(" · ")}
          </p>
          {row.providers?.length || lastConnected ? (
            <p className="text-ui text-muted-foreground">
              {[
                row.providers?.length ? row.providers.join(", ") : undefined,
                lastConnected ? `Last connected ${lastConnected}` : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant={primary === "update" ? "default" : "outline"}
            disabled={pending && primary !== "cancel"}
            onClick={runPrimary}
          >
            {pending && primary !== "cancel" ? <Spinner className="size-3.5" /> : null}
            {PRIMARY_LABELS[primary]}
          </Button>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  aria-label={`More actions for ${row.name}`}
                  size="icon-sm"
                  variant="ghost"
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end" side="bottom">
              {menu.map((action) => (
                <span key={action} className="contents">
                  {action === "remove" ? <MenuSeparator /> : null}
                  <MenuItem
                    variant={
                      action === "remove" || action === "uninstall" ? "destructive" : "default"
                    }
                    disabled={pending && action !== "edit"}
                    onClick={() => onMenu(action)}
                  >
                    {MENU_LABELS[action]}
                  </MenuItem>
                </span>
              ))}
            </MenuPopup>
          </Menu>
        </div>
      </div>

      {progress ? (
        <div className="space-y-1" aria-live="polite">
          <div className="flex flex-wrap justify-between gap-2 text-ui text-muted-foreground">
            <span>
              {progress.phase}
              {progress.bytes ? ` · ${progress.bytes}` : ""}
            </span>
            <span>{[progress.rate, progress.eta].filter(Boolean).join(" · ")}</span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label={`Runtime install on ${row.name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            {...(progress.fraction === undefined
              ? {}
              : { "aria-valuenow": Math.round(progress.fraction * 100) })}
          >
            <div
              className={
                progress.fraction === undefined
                  ? "h-full w-1/3 animate-pulse rounded-full bg-primary/60"
                  : "h-full rounded-full bg-primary transition-[width]"
              }
              style={
                progress.fraction === undefined
                  ? undefined
                  : { width: `${Math.round(progress.fraction * 100)}%` }
              }
            />
          </div>
          <p className="text-ui text-muted-foreground">
            Cancel keeps the uploaded part; the next connection resumes from it.
          </p>
        </div>
      ) : null}

      {row.reason && row.status !== "connected" ? (
        <p
          className={
            pill.tone === "error" || pill.tone === "warning"
              ? "text-ui text-warning-foreground"
              : "text-ui text-muted-foreground"
          }
        >
          {row.reason}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui text-destructive-foreground">
          {error}
        </p>
      ) : null}

      <Collapsible open={details} onOpenChange={setDetails}>
        <CollapsibleTrigger className="flex items-center gap-1 text-ui text-muted-foreground hover:text-foreground">
          <ChevronDownIcon
            className={
              details ? "size-3.5 rotate-180 transition-transform" : "size-3.5 transition-transform"
            }
            aria-hidden
          />
          Details
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-ui">
            <dt className="text-muted-foreground">Last outcome</dt>
            <dd>{row.outcomeClass ? OUTCOME_LABELS[row.outcomeClass] : "None"}</dd>
            <dt className="text-muted-foreground">Automatic updates</dt>
            <dd>
              {row.autoUpdate === "off" ? "Off" : "While idle"}
              {row.updateStaged ? ` · ${row.updateStaged} staged` : ""}
            </dd>
            <dt className="text-muted-foreground">Runtime</dt>
            <dd>
              {row.installed === false
                ? "Not installed"
                : (row.version ?? "Unknown until connected")}
            </dd>
            <dt className="text-muted-foreground">Agents</dt>
            <dd>{row.keepRunning === false ? "Stop when F5 disconnects" : "Keep running"}</dd>
            {row.activeTurns ? (
              <>
                <dt className="text-muted-foreground">Active turns</dt>
                <dd>{row.activeTurns}</dd>
              </>
            ) : null}
          </dl>
          <p className="mt-2 text-ui text-muted-foreground">
            Settings → General → System health check (Doctor) lists OpenSSH, the SSH agent and every
            remote's recent outcome.
          </p>
          {details && row.status === "connected" ? (
            <RemoteProviderAccounts environmentId={row.id} name={row.name} />
          ) : null}
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

export function EnvironmentsSettings() {
  const { enabled, rows } = useRemoteEnvironments();
  const [dialog, setDialog] = useState<{ editing?: RemoteEnvironmentView } | null>(null);
  const [pendingById, setPending] = useState<Record<string, number>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  if (!enabled) return null;

  const run = async (id: string, method: string, input: unknown) => {
    setPending((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }));
    setErrors(({ [id]: _cleared, ...rest }) => rest);
    try {
      await remoteEnvironmentRequest(method, input);
      return true;
    } catch (cause) {
      setErrors((current) => ({
        ...current,
        [id]: cause instanceof Error ? cause.message : "The operation failed.",
      }));
      return false;
    } finally {
      setPending((current) => ({ ...current, [id]: Math.max(0, (current[id] ?? 1) - 1) }));
    }
  };
  const menu = (row: RemoteEnvironmentView, action: EnvironmentMenuAction) => {
    switch (action) {
      case "edit":
        setDialog({ editing: row });
        return;
      case "update":
        if (row.activeTurns) setConfirm({ kind: "update", row });
        else void run(row.id, WS_METHODS.environmentsUpdateRuntime, { id: row.id });
        return;
      case "stop":
        void run(row.id, WS_METHODS.environmentsStopServer, { id: row.id });
        return;
      case "uninstall":
        setConfirm({ kind: "uninstall", row, typed: "" });
        return;
      case "forget":
      case "remove":
        setConfirm({ kind: action, row });
        return;
    }
  };
  const confirmAction = async () => {
    if (!confirm) return;
    const { row } = confirm;
    setConfirm(null);
    switch (confirm.kind) {
      case "remove":
        await run(row.id, WS_METHODS.environmentsRemove, { id: row.id });
        return;
      case "update":
        await run(row.id, WS_METHODS.environmentsUpdateRuntime, { id: row.id });
        return;
      case "uninstall":
        await run(row.id, WS_METHODS.environmentsUninstall, {
          id: row.id,
          confirmation: confirm.typed,
        });
        return;
      case "forget": {
        const { id, name, routes, keepRunning, stayConnected, installSource, autoUpdate } = row;
        const settings = {
          name,
          routes,
          ...(keepRunning === undefined ? {} : { keepRunning }),
          ...(stayConnected === undefined ? {} : { stayConnected }),
          ...(installSource === undefined ? {} : { installSource }),
          ...(autoUpdate === undefined ? {} : { autoUpdate }),
        };
        if (await run(id, WS_METHODS.environmentsUpdate, { id, settings, forgetIdentity: true }))
          await run(id, WS_METHODS.environmentsConnect, { id });
        return;
      }
    }
  };

  return (
    <SettingsCard
      title="Environments"
      description="SSH hosts this profile can run projects on. Provider CLIs use the remote user's own sign-ins."
      actions={
        <Button size="sm" variant="outline" onClick={() => setDialog({})}>
          <PlusIcon />
          Add remote
        </Button>
      }
    >
      {rows.length ? (
        <ul>
          {rows.map((row) => (
            <EnvironmentRow
              key={row.id}
              row={row}
              pending={Boolean(pendingById[row.id])}
              error={errors[row.id]}
              onCommand={(method) => void run(row.id, method, { id: row.id })}
              onMenu={(action) => menu(row, action)}
            />
          ))}
        </ul>
      ) : (
        <p className="text-ui text-muted-foreground">
          No remotes yet. Add an SSH alias that already connects from Terminal.
        </p>
      )}

      <RemoteEnvironmentDialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        {...(dialog?.editing ? { editing: dialog.editing } : {})}
      />

      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        <AlertDialogPopup>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void confirmAction();
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>
                {confirm?.kind === "remove"
                  ? `Remove ${confirm.row.name}?`
                  : confirm?.kind === "forget"
                    ? `Forget the identity of ${confirm.row.name}?`
                    : confirm?.kind === "update"
                      ? `Update ${confirm.row.name} now?`
                      : `Uninstall F5 from ${confirm?.row.name ?? "this host"}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {confirm?.kind === "remove"
                  ? "F5 forgets this remote. Its runtime, projects and threads stay on the host."
                  : confirm?.kind === "forget"
                    ? "F5 pins the environment it meets first. Forget it only if you reinstalled or replaced the host on purpose."
                    : confirm?.kind === "update"
                      ? `The update restarts the remote server and interrupts ${confirm.row.activeTurns ?? 0} active turn(s).`
                      : "This stops the remote server, interrupts active turns and deletes the host's F5 runtime, projects and threads."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {confirm?.kind === "uninstall" ? (
              <label className="mx-6 block space-y-1 text-sm">
                <span>
                  Type <strong>{confirm.row.name}</strong> to confirm
                </span>
                <Input
                  autoFocus
                  value={confirm.typed}
                  onChange={(event) => setConfirm({ ...confirm, typed: event.target.value })}
                />
              </label>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogClose render={<Button type="button" size="sm" variant="outline" />}>
                Cancel
              </AlertDialogClose>
              <Button
                type="submit"
                size="sm"
                variant={
                  confirm?.kind === "update" || confirm?.kind === "forget"
                    ? "default"
                    : "destructive"
                }
                disabled={confirm?.kind === "uninstall" && confirm.typed !== confirm.row.name}
              >
                {confirm?.kind === "remove"
                  ? "Remove"
                  : confirm?.kind === "forget"
                    ? "Forget and reconnect"
                    : confirm?.kind === "update"
                      ? "Update now"
                      : "Uninstall"}
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsCard>
  );
}
