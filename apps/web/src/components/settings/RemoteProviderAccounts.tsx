import {
  PROVIDER_DISPLAY_NAMES,
  providerSupportsAccountActions,
  type ServerProvider,
} from "@t3tools/contracts";
import { RotateCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { readNativeApi } from "../../nativeApi";
import { onServerConfigUpdated } from "../../wsNativeApi";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ProviderAccountPanel } from "./ProviderAccountPanel";

const AUTH_BADGE = {
  authenticated: { label: "Signed in", variant: "success" },
  unauthenticated: { label: "Signed out", variant: "warning" },
  unknown: { label: "Unknown", variant: "outline" },
} as const;

function providerName(provider: ServerProvider) {
  return (
    provider.displayName ??
    PROVIDER_DISPLAY_NAMES[provider.driver as keyof typeof PROVIDER_DISPLAY_NAMES] ??
    provider.driver
  );
}

/**
 * The provider CLIs on a connected remote and their sign-in state. Sign-in runs the CLI's own
 * login on that host as the remote user. A browser login forwards its callback port.
 */
export function RemoteProviderAccounts({
  environmentId,
  name,
}: {
  readonly environmentId: string;
  readonly name: string;
}) {
  const [providers, setProviders] = useState<readonly ServerProvider[] | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // Bumped by every load and every pushed update. A load applies its answer only while it is
  // the latest, so an older snapshot never overwrites a newer push or a later load.
  const generation = useRef(0);
  const load = useCallback(async () => {
    const api = readNativeApi();
    if (!api) return;
    const current = ++generation.current;
    setLoading(true);
    setError("");
    try {
      const config = await api.server.getConfig(environmentId);
      if (current === generation.current)
        setProviders(config.providers.filter((provider) => provider.enabled));
    } catch (cause) {
      if (current === generation.current)
        setError(cause instanceof Error ? cause.message : `Could not read providers on ${name}.`);
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, [environmentId, name]);
  useEffect(() => {
    void load();
  }, [load]);
  // The host refreshes its provider registry after a sign-in or sign-out exits, which is after
  // the exit event, so follow its updates instead of trusting the reload on exit alone.
  useEffect(
    () =>
      onServerConfigUpdated((payload) => {
        generation.current++;
        setLoading(false);
        setError("");
        setProviders(payload.providers.filter((provider) => provider.enabled));
      }, environmentId),
    [environmentId],
  );

  return (
    <section className="mt-3 space-y-2" aria-label={`Providers on ${name}`}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-ui font-medium text-foreground">Providers on {name}</p>
        <Button size="xs" variant="ghost" disabled={loading} onClick={() => void load()}>
          {loading ? <Spinner className="size-3" /> : <RotateCwIcon className="size-3" />}
          Refresh
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-ui text-destructive-foreground">
          {error}
        </p>
      ) : null}
      {providers?.length === 0 ? (
        <p className="text-ui text-muted-foreground">No providers are enabled on {name}.</p>
      ) : null}
      <ul className="space-y-3">
        {providers?.map((provider) => {
          const badge = AUTH_BADGE[provider.auth.status] ?? AUTH_BADGE.unknown;
          return (
            <li key={provider.instanceId} className="space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="text-ui text-foreground">{providerName(provider)}</span>
                {provider.installed ? (
                  <Badge size="sm" variant={badge.variant}>
                    {badge.label}
                  </Badge>
                ) : (
                  <Badge size="sm" variant="outline">
                    Not installed
                  </Badge>
                )}
                {provider.auth.email ? (
                  <span className="truncate text-ui text-muted-foreground">
                    {provider.auth.email}
                  </span>
                ) : null}
              </div>
              {provider.installed && providerSupportsAccountActions(provider) ? (
                <ProviderAccountPanel
                  instanceId={provider.instanceId}
                  environmentId={environmentId}
                  driver={provider.driver}
                  authType={provider.auth.type}
                  {...(provider.auth.status === "unknown" ? {} : { status: provider.auth.status })}
                  cancelOnUnmount
                  onAccountChanged={() => void load()}
                />
              ) : provider.installed ? (
                <p className="text-xs text-muted-foreground">
                  F5 cannot sign this provider in on {name}. Configure it there.
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
