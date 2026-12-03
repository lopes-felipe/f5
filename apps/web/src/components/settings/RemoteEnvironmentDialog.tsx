import {
  WS_METHODS,
  type RemoteEnvironmentRecord,
  type RemoteEnvironmentSettings,
  type RemoteEnvironmentTestResult,
  type RemoteEnvironmentView,
} from "@t3tools/contracts";
import { AlertTriangleIcon, CheckIcon, CircleIcon, CopyIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { remoteEnvironmentRequest } from "../../remoteEnvironments";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { NativeSelect } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsCard";

type Settings = typeof RemoteEnvironmentSettings.Type;
type Check = RemoteEnvironmentTestResult["checks"][number];

const CHECK_LABELS: Record<Check["id"], string> = {
  openssh: "OpenSSH 8.7 or later",
  "host-key": "Host key",
  "sign-in": "Non-interactive sign-in",
  platform: "Linux ARM64 or x64",
  glibc: "glibc 2.28 or later",
  disk: "Disk space",
  runtime: "F5 runtime",
};

/** Spoken in place of the status icon, which is hidden from assistive technology. */
const STATUS_LABELS: Record<Check["status"], string> = {
  ok: "Passed",
  fail: "Failed",
  warn: "Warning",
  skipped: "Skipped",
};

/** Aliases from ~/.ssh/config, read each time the dialog opens so new aliases show up. */
function hostSuggestions(): Promise<readonly string[]> {
  return remoteEnvironmentRequest<{ hosts: readonly string[] }>(
    WS_METHODS.environmentsSuggestHosts,
    {},
  ).then(
    (result) => result.hosts,
    () => [],
  );
}

function CheckRow({ check }: { readonly check: Check }) {
  const icon =
    check.status === "ok" ? (
      <CheckIcon className="size-4 text-success-foreground" aria-hidden />
    ) : check.status === "fail" ? (
      <XIcon className="size-4 text-destructive-foreground" aria-hidden />
    ) : check.status === "warn" ? (
      <AlertTriangleIcon className="size-4 text-warning-foreground" aria-hidden />
    ) : (
      <CircleIcon className="size-3 text-muted-foreground" aria-hidden />
    );
  return (
    <li className="flex items-start gap-2" data-check={check.id} data-status={check.status}>
      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">{icon}</span>
      <span className="min-w-0">
        <span className={check.status === "skipped" ? "text-muted-foreground" : undefined}>
          {CHECK_LABELS[check.id]}
        </span>
        <span className="sr-only">: {STATUS_LABELS[check.status]}</span>
        {check.detail ? (
          <span className="block text-ui text-muted-foreground">{check.detail}</span>
        ) : null}
      </span>
    </li>
  );
}

/**
 * Add or edit an SSH remote. Test connection runs every check without installing anything;
 * the host-key consent switch appears only when the alias disables host-key checking.
 */
export function RemoteEnvironmentDialog({
  open,
  onOpenChange,
  editing,
  onSaved,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly editing?: RemoteEnvironmentView;
  readonly onSaved?: (row: RemoteEnvironmentRecord) => void;
}) {
  const listId = useId();
  const ssh = editing?.routes.find((route) => route.kind === "ssh");
  const [host, setHost] = useState("");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [keepRunning, setKeepRunning] = useState(true);
  const [stayConnected, setStayConnected] = useState(false);
  const [autoUpdate, setAutoUpdate] = useState(true);
  const [installSource, setInstallSource] = useState<"" | "auto" | "upload">("");
  const [consent, setConsent] = useState(false);
  // The alias a test found to need host-key consent; it cannot be saved without it.
  const [consentRequiredFor, setConsentRequiredFor] = useState<string | null>(null);
  const [hosts, setHosts] = useState<readonly string[]>([]);
  const [test, setTest] = useState<RemoteEnvironmentTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // Bumped whenever a running test's answer stops describing the form: another host, another
  // consent setting, or another dialog session. Late answers with an old token are dropped.
  const testToken = useRef(0);
  // Bumped per dialog session, so a save that finishes after Cancel or a row switch cannot
  // close, or show its error in, the dialog that replaced it.
  const session = useRef(0);
  const invalidateTest = () => {
    testToken.current++;
    setTest(null);
    setTesting(false);
  };

  useEffect(() => {
    if (!open) return;
    invalidateTest();
    setHost(ssh?.host ?? "");
    setName(editing?.name ?? "");
    setNameEdited(Boolean(editing));
    setKeepRunning(editing?.keepRunning ?? true);
    setStayConnected(editing?.stayConnected ?? false);
    setAutoUpdate(editing?.autoUpdate !== "off");
    setInstallSource(editing?.installSource ?? "");
    setConsent(ssh?.allowUnverifiedHostKey ?? false);
    setConsentRequiredFor(null);
    setSaving(false);
    setError("");
    let cancelled = false;
    void hostSuggestions().then((result) => {
      if (!cancelled) setHosts(result);
    });
    return () => {
      cancelled = true;
      // Closing or switching rows also ends interest in a running test or save.
      testToken.current++;
      session.current++;
    };
  }, [open, editing?.id]); // Reset only when the dialog opens or switches rows.

  const trimmedHost = host.trim();
  const consentRequired = consentRequiredFor !== null && consentRequiredFor === trimmedHost;
  const missingConsent = consentRequired && !consent;
  const showConsent = consent || consentRequired || Boolean(test?.hostKeyConsentRequired);
  const changeHost = (value: string) => {
    setHost(value);
    invalidateTest();
    setConsentRequiredFor(null);
    // Consent belongs to the alias it was given for; another alias needs it again.
    setConsent(Boolean(ssh?.allowUnverifiedHostKey) && value.trim() === ssh?.host);
    if (!nameEdited) setName(value.trim());
  };
  const runTest = async () => {
    const token = ++testToken.current;
    setTesting(true);
    setError("");
    try {
      const result = await remoteEnvironmentRequest<RemoteEnvironmentTestResult>(
        WS_METHODS.environmentsTest,
        {
          host: trimmedHost,
          ...(consent ? { allowUnverifiedHostKey: true } : {}),
        },
      );
      if (token === testToken.current) {
        setTest(result);
        if (result.hostKeyConsentRequired) setConsentRequiredFor(trimmedHost);
      }
    } catch (cause) {
      if (token === testToken.current)
        setError(cause instanceof Error ? cause.message : "The connection test failed.");
    } finally {
      if (token === testToken.current) setTesting(false);
    }
  };
  const save = async () => {
    // The server refuses this alias without consent, so saving it would only fail later.
    if (missingConsent) return;
    const current = session.current;
    const routes = editing?.routes ?? [];
    const index = routes.findIndex((route) => route.kind === "ssh");
    const route = {
      ...routes[index],
      kind: "ssh",
      host: trimmedHost,
      allowUnverifiedHostKey: consent,
    };
    const settings: Settings = {
      name: name.trim() || trimmedHost,
      routes:
        index === -1 ? [...routes, route] : routes.map((entry, i) => (i === index ? route : entry)),
      keepRunning,
      stayConnected,
      ...(installSource ? { installSource } : {}),
      ...(autoUpdate ? {} : { autoUpdate: "off" as const }),
    };
    setSaving(true);
    setError("");
    try {
      const saved = editing
        ? await remoteEnvironmentRequest<RemoteEnvironmentRecord>(WS_METHODS.environmentsUpdate, {
            id: editing.id,
            settings,
          })
        : await remoteEnvironmentRequest<RemoteEnvironmentRecord>(
            WS_METHODS.environmentsAdd,
            settings,
          );
      if (current !== session.current) return;
      onSaved?.(saved);
      onOpenChange(false);
    } catch (cause) {
      if (current !== session.current) return;
      setError(cause instanceof Error ? cause.message : "The remote could not be saved.");
    } finally {
      if (current === session.current) setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${editing.name}` : "Add remote"}</DialogTitle>
            <DialogDescription>
              Use an SSH alias that already connects from Terminal. F5 needs a non-interactive
              sign-in and a Linux ARM64 or x64 host with glibc.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <label className="block space-y-1 text-sm font-medium">
              <span>SSH host</span>
              <Input
                required
                autoFocus
                list={listId}
                placeholder="devbox"
                value={host}
                onChange={(event) => changeHost(event.target.value)}
              />
              <datalist id={listId}>
                {hosts.map((alias) => (
                  <option key={alias} value={alias} />
                ))}
              </datalist>
            </label>
            <label className="block space-y-1 text-sm font-medium">
              <span>Name</span>
              <Input
                maxLength={100}
                placeholder={trimmedHost || "Name shown in the sidebar"}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setNameEdited(true);
                }}
              />
            </label>

            <div className="space-y-2 rounded-lg border border-border p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-medium">Connection check</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!trimmedHost || testing}
                  onClick={() => void runTest()}
                >
                  {testing ? <Spinner className="size-3.5" /> : null}
                  {testing ? "Testing…" : "Test connection"}
                </Button>
              </div>
              {test ? (
                <ul className="space-y-1.5 text-sm" aria-label="Connection check results">
                  {test.checks.map((check) => (
                    <CheckRow key={check.id} check={check} />
                  ))}
                </ul>
              ) : (
                <p className="text-ui text-muted-foreground">
                  Checks OpenSSH, the host key, sign-in, platform, glibc, disk space and the
                  installed runtime. Nothing is installed.
                </p>
              )}
              {test?.command ? (
                <div className="flex items-center gap-2 text-ui text-muted-foreground">
                  <span>Fix it in a terminal:</span>
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono">{test.command}</code>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Copy command"
                    onClick={() => void navigator.clipboard?.writeText(test.command ?? "")}
                  >
                    <CopyIcon />
                  </Button>
                </div>
              ) : null}
            </div>

            {showConsent ? (
              <SettingsRow
                title="Allow an unverified host key"
                description="This alias turns off host-key checking in your SSH config, so F5 cannot detect a host that impersonates it. Allow it only for hosts you reach through a trusted proxy."
                control={
                  <Switch
                    checked={consent}
                    aria-label="Allow an unverified host key"
                    onCheckedChange={(checked) => {
                      setConsent(checked);
                      invalidateTest();
                    }}
                  />
                }
              />
            ) : null}
            <div>
              <SettingsRow
                title="Keep agents running when F5 disconnects"
                description="The remote server keeps running turns after this computer sleeps or quits."
                control={
                  <Switch
                    checked={keepRunning}
                    aria-label="Keep agents running when F5 disconnects"
                    onCheckedChange={setKeepRunning}
                  />
                }
              />
              <SettingsRow
                title="Stay connected"
                description="Skip the ten-minute idle disconnect."
                control={
                  <Switch
                    checked={stayConnected}
                    aria-label="Stay connected"
                    onCheckedChange={setStayConnected}
                  />
                }
              />
              <SettingsRow
                title="Update the runtime automatically"
                description="Stage newer runtimes in the background and apply them while no agents are running."
                control={
                  <Switch
                    checked={autoUpdate}
                    aria-label="Update the runtime automatically"
                    onCheckedChange={setAutoUpdate}
                  />
                }
              />
              <SettingsRow
                title="Runtime install source"
                control={
                  <NativeSelect
                    aria-label="Runtime install source"
                    value={installSource}
                    onChange={(event) =>
                      setInstallSource(event.target.value as typeof installSource)
                    }
                  >
                    <option value="">Default</option>
                    <option value="upload">Upload from this computer</option>
                    <option value="auto">Download on the host first</option>
                  </NativeSelect>
                }
              />
            </div>
            {error ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!trimmedHost || saving || missingConsent}>
              {saving ? <Spinner className="size-3.5" /> : null}
              {editing ? "Save" : "Add remote"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
