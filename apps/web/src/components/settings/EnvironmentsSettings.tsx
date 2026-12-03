import {
  WS_METHODS,
  type RemoteEnvironmentSettings,
  type RemoteEnvironmentView,
} from "@t3tools/contracts";
import { useState } from "react";
import { remoteEnvironmentRequest, useRemoteEnvironments } from "../../remoteEnvironments";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsCard } from "./SettingsCard";

type Settings = typeof RemoteEnvironmentSettings.Type;
const blank = {
  name: "",
  host: "",
  keepRunning: true,
  stayConnected: false,
  consent: false,
  installSource: "" as "" | "auto" | "upload",
  autoUpdate: true,
};

export function EnvironmentsSettings() {
  const { enabled, rows } = useRemoteEnvironments();
  const [editing, setEditing] = useState<RemoteEnvironmentView | "new" | null>(null);
  const [form, setForm] = useState(blank);
  const [pendingById, setPending] = useState<Record<string, number>>({});
  const pending = Boolean(pendingById[editing && editing !== "new" ? editing.id : "new"]);
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState<{
    row: RemoteEnvironmentView;
    name: string;
  } | null>(null);
  if (!enabled) return null;

  const run = async (method: string, input: unknown, success?: () => void) => {
    const id = (input as { id?: string }).id ?? "new";
    setPending((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }));
    setError("");
    try {
      await remoteEnvironmentRequest(method, input);
      success?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The operation failed.");
    } finally {
      setPending((current) => ({ ...current, [id]: Math.max(0, (current[id] ?? 1) - 1) }));
    }
  };
  const edit = (row: RemoteEnvironmentView | "new") => {
    const ssh = row === "new" ? undefined : row.routes.find((route) => route.kind === "ssh");
    setEditing(row);
    setForm(
      row === "new"
        ? blank
        : {
            name: row.name,
            host: ssh?.host ?? "",
            keepRunning: row.keepRunning ?? true,
            stayConnected: row.stayConnected ?? false,
            consent: ssh?.allowUnverifiedHostKey ?? false,
            installSource: row.installSource ?? "",
            autoUpdate: row.autoUpdate !== "off",
          },
    );
  };
  const save = () => {
    const routes = editing === null || editing === "new" ? [] : editing.routes;
    const index = routes.findIndex((route) => route.kind === "ssh");
    const ssh = {
      ...routes[index],
      kind: "ssh",
      host: form.host.trim(),
      allowUnverifiedHostKey: form.consent,
    };
    const settings: Settings = {
      name: form.name.trim(),
      routes:
        index === -1 ? [...routes, ssh] : routes.map((route, i) => (i === index ? ssh : route)),
      keepRunning: form.keepRunning,
      stayConnected: form.stayConnected,
      ...(form.installSource ? { installSource: form.installSource } : {}),
      ...(form.autoUpdate ? {} : { autoUpdate: "off" as const }),
    };
    void (editing === null || editing === "new"
      ? run(WS_METHODS.environmentsAdd, settings, () => setEditing(null))
      : run(WS_METHODS.environmentsUpdate, { id: editing.id, settings }, () => setEditing(null)));
  };

  return (
    <SettingsCard title="Environments" description="SSH hosts available to this profile.">
      <div className="space-y-3">
        {rows.map((row) => {
          const command = (method: string) => void run(method, { id: row.id });
          const { id, name, routes, keepRunning, stayConnected, installSource, autoUpdate } = row;
          const connected = row.status === "connected";
          const connecting = row.status === "connecting" || row.status === "installing";
          const pending = Boolean(pendingById[id]);
          return (
            <section key={id} className="space-y-2 rounded-md border p-3">
              <div className="flex flex-wrap items-baseline gap-2">
                <strong>{name}</strong>
                <span className="text-sm text-muted-foreground">
                  {row.status.replaceAll("-", " ")}
                </span>
                {row.version && (
                  <span className="text-sm text-muted-foreground">
                    {[
                      row.version,
                      row.platform,
                      row.updateStaged && `update ${row.updateStaged} staged`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                )}
              </div>
              {row.reason && <p className="text-sm">{row.reason}</p>}
              {!!row.providers?.length && (
                <p className="text-sm text-muted-foreground">{row.providers.join(", ")}</p>
              )}
              {row.bytesTotal !== undefined && row.status === "installing" && (
                <progress
                  aria-label="Runtime upload"
                  max={row.bytesTotal}
                  value={row.bytesReceived}
                />
              )}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={pending} onClick={() => edit(row)}>
                  Edit
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending && !connecting}
                  onClick={() =>
                    command(
                      connected || connecting
                        ? WS_METHODS.environmentsDisconnect
                        : WS_METHODS.environmentsConnect,
                    )
                  }
                >
                  {connecting ? "Cancel" : connected ? "Disconnect" : "Connect"}
                </Button>
                {row.status === "update-required" && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => {
                      if (
                        !row.activeTurns ||
                        window.confirm("Updating will interrupt active turns. Continue?")
                      )
                        command(WS_METHODS.environmentsUpdateRuntime);
                    }}
                  >
                    Update runtime
                  </Button>
                )}
                {row.installed !== false && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => command(WS_METHODS.environmentsStopServer)}
                  >
                    Stop server
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => {
                    if (
                      window.confirm(
                        "Remove this environment from the profile? Its data stays on the host.",
                      )
                    )
                      command(WS_METHODS.environmentsRemove);
                  }}
                >
                  Remove
                </Button>
                {row.installed !== false && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => setConfirmation({ row, name: "" })}
                  >
                    Uninstall from host
                  </Button>
                )}
                {row.pinnedEnvironmentId && row.status === "refused" && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => {
                      if (window.confirm("Forget the identity pinned for this SSH host?"))
                        void run(
                          WS_METHODS.environmentsUpdate,
                          {
                            id,
                            settings: {
                              name,
                              routes,
                              keepRunning,
                              stayConnected,
                              installSource,
                              autoUpdate,
                            },
                            forgetIdentity: true,
                          },
                          () => command(WS_METHODS.environmentsConnect),
                        );
                    }}
                  >
                    Forget identity and reconnect
                  </Button>
                )}
              </div>
            </section>
          );
        })}
        <Button size="sm" variant="outline" onClick={() => edit("new")}>
          Add remote
        </Button>
        {editing && (
          <form
            className="space-y-2 rounded-md border p-3"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <label className="block text-sm">
              Name
              <Input
                required
                maxLength={100}
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
              />
            </label>
            <label className="block text-sm">
              SSH host
              <Input
                required
                value={form.host}
                onChange={(event) => setForm({ ...form, host: event.target.value })}
              />
            </label>
            <label className="flex gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.keepRunning}
                onChange={(event) => setForm({ ...form, keepRunning: event.target.checked })}
              />
              Keep agents running when F5 disconnects
            </label>
            <label className="flex gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.stayConnected}
                onChange={(event) => setForm({ ...form, stayConnected: event.target.checked })}
              />
              Stay connected
            </label>
            <label className="flex gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.autoUpdate}
                onChange={(event) => setForm({ ...form, autoUpdate: event.target.checked })}
              />
              Update the remote runtime automatically while no agents are running
            </label>
            <label className="block text-sm">
              Runtime install source{" "}
              <select
                className="rounded border bg-background p-1"
                value={form.installSource}
                onChange={(event) =>
                  setForm({
                    ...form,
                    installSource: event.target.value as typeof form.installSource,
                  })
                }
              >
                <option value="">Default (upload for SSH ProxyCommand)</option>
                <option value="upload">Upload from this computer</option>
                <option value="auto">Try download on host first</option>
              </select>
            </label>
            <details>
              <summary className="text-sm">Advanced</summary>
              <label className="flex gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={form.consent}
                  onChange={(event) => setForm({ ...form, consent: event.target.checked })}
                />
                Allow unverified host key when SSH config disables verification
              </label>
            </details>
            <div className="flex gap-2">
              <Button
                size="sm"
                type="submit"
                disabled={pending || !form.name.trim() || !form.host.trim()}
              >
                Save
              </Button>
              <Button size="sm" type="button" variant="outline" onClick={() => setEditing(null)}>
                Cancel
              </Button>
            </div>
          </form>
        )}
        {confirmation && (
          <section className="space-y-2 rounded-md border p-3">
            <p className="text-sm">
              Uninstalling deletes the host’s F5 projects and threads and interrupts any active
              turns.
            </p>
            <label className="block text-sm">
              Type {confirmation.row.name} to confirm
              <Input
                value={confirmation.name}
                onChange={(event) => setConfirmation({ ...confirmation, name: event.target.value })}
              />
            </label>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="destructive"
                disabled={
                  Boolean(pendingById[confirmation.row.id]) ||
                  confirmation.name !== confirmation.row.name
                }
                onClick={() =>
                  void run(
                    WS_METHODS.environmentsUninstall,
                    { id: confirmation.row.id, confirmation: confirmation.name },
                    () => setConfirmation(null),
                  )
                }
              >
                Uninstall
              </Button>
              <Button size="sm" variant="outline" onClick={() => setConfirmation(null)}>
                Cancel
              </Button>
            </div>
          </section>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </SettingsCard>
  );
}
