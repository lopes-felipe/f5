import { accountLoginOutput } from "./accountLoginOutput";
import { ChevronDownIcon, CopyIcon, ExternalLinkIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  LOCAL_ENVIRONMENT_ID,
  type ProfileSummary,
  type ProviderAccountEvent,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { holdSignInCallback } from "../../remoteSignInForward";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { readNativeApi } from "../../nativeApi";
import { refreshProfiles } from "../../profileState";
import { onProviderAccountEvent } from "../../wsNativeApi";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

type AccountStatus = ProfileSummary["providerAccounts"][number]["status"];
type ProviderAccountEventPayload = typeof ProviderAccountEvent.Type;
/** Exit data for a remote sign-in that ended because its socket closed; never "0". */
const CONNECTION_LOST = "connection lost";

export function ProviderAccountPanel({
  instanceId,
  driver,
  status,
  className,
  autoStart = false,
  cancelOnUnmount = false,
  onLoginFinished,
  onAccountChanged,
  authType,
  environmentId,
}: {
  readonly instanceId: ProviderInstanceId;
  /** A remote environment runs the sign-in on that host, under the remote user. */
  readonly environmentId?: string | undefined;
  readonly driver?: string;
  /** The instance's sign-in method from its provider snapshot, when the caller has it. */
  readonly authType?: string | undefined;
  /**
   * When the caller already knows the account state (the Profiles surface),
   * only the relevant primary action is offered. Omitted on the Providers
   * surface, which shows both.
   */
  readonly status?: AccountStatus;
  readonly className?: string;
  /** Start the default sign-in as soon as the panel mounts (one-click recovery). */
  readonly autoStart?: boolean;
  /**
   * Cancel the sign-ins this panel started when it unmounts. A transient surface
   * (a dialog) sets it so closing mid-login frees the shared login lease instead
   * of blocking every profile's sign-in until the CLI times out.
   */
  readonly cancelOnUnmount?: boolean;
  /** Called once per sign-in this panel started, when its CLI process exits. */
  readonly onLoginFinished?: (succeeded: boolean) => void;
  /**
   * Called after anything this panel ran may have changed the account: a sign-in or sign-out
   * exiting, or Recheck finishing. Unlike `onLoginFinished` it also fires for sign-out.
   */
  readonly onAccountChanged?: () => void;
}) {
  const finishedHandles = useRef(new Set<string>());
  // Exit codes for handles that ended, and the sign-ins this panel itself started:
  // another surface may run a login for the same instance at the same time.
  const exitCodes = useRef(new Map<string, string>());
  const ownLoginHandles = useRef(new Set<string>());
  // Sign-outs this panel started; their exit refreshes the account state but resends nothing.
  const ownLogoutHandles = useRef(new Set<string>());
  const onLoginFinishedRef = useRef(onLoginFinished);
  onLoginFinishedRef.current = onLoginFinished;
  const onAccountChangedRef = useRef(onAccountChanged);
  onAccountChangedRef.current = onAccountChanged;
  const mountedRef = useRef(true);
  const remoteId =
    environmentId && environmentId !== LOCAL_ENVIRONMENT_ID ? environmentId : undefined;
  const remoteIdRef = useRef(remoteId);
  remoteIdRef.current = remoteId;
  const withEnvironment = <T extends object>(input: T) =>
    remoteId ? { ...input, environmentId: remoteId } : input;
  const [pending, setPending] = useState(false);
  const [handle, setHandle] = useState<string | null>(null);
  const [output, setOutput] = useState("");
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [details, setDetails] = useState("");
  const [outputOpen, setOutputOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const api = readNativeApi()?.profiles;
  // API-key instances verify the key instead of signing in through a browser.
  const signInLabel =
    driver === "antigravity" && authType === "gemini-api-key" ? "Connect" : "Sign in";

  useEffect(() => {
    const handleEvent = (event: ProviderAccountEventPayload) => {
      if (event.instanceId !== instanceId) return;
      if (event.type === "output") setOutput((value) => (value + event.data).slice(-100000));
      else {
        if (event.type === "exited") {
          finishedHandles.current.add(event.handle);
          exitCodes.current.set(event.handle, event.data);
          if (ownLoginHandles.current.delete(event.handle)) {
            onLoginFinishedRef.current?.(event.data === "0");
            onAccountChangedRef.current?.();
          }
          if (ownLogoutHandles.current.delete(event.handle)) onAccountChangedRef.current?.();
        }
        if (finishedHandles.current.size > 32)
          finishedHandles.current.delete(finishedHandles.current.values().next().value!);
        if (exitCodes.current.size > 32)
          exitCodes.current.delete(exitCodes.current.keys().next().value!);
        setHandle((current) => (current === event.handle ? null : current));
        if (event.type === "error") setError(event.data);
        else if (event.data !== CONNECTION_LOST)
          setOutput((value) => value + `\nAccount setup exited: ${event.data}`);
      }
    };
    // The host cancels a sign-in when the socket that started it closes, and the exit goes to
    // that socket, so end this panel's own sign-ins and sign-outs here as failed.
    const ownerLost = () => {
      const running = [...ownLoginHandles.current, ...ownLogoutHandles.current];
      for (const handle of running)
        handleEvent({ handle, instanceId, type: "exited", data: CONNECTION_LOST });
      if (running.length)
        setError("The connection to this host dropped, which stopped the sign-in. Try again.");
    };
    return onProviderAccountEvent(handleEvent, remoteId, remoteId ? ownerLost : undefined);
  }, [instanceId, remoteId]);

  // The setup log is the main event while a login is running, and irrelevant
  // once it finishes — but never force it closed if the user opened it.
  useEffect(() => {
    if (handle !== null) setOutputOpen(true);
  }, [handle]);

  const cancelOnUnmountRef = useRef(cancelOnUnmount);
  cancelOnUnmountRef.current = cancelOnUnmount;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // A remote sign-in's callback forward belongs to the login (see holdSignInCallback), so it
  // closes when the login ends whether or not this panel is still mounted.
  useEffect(
    () => () => {
      if (!cancelOnUnmountRef.current) return;
      const profiles = readNativeApi()?.profiles;
      const id = remoteIdRef.current;
      for (const running of ownLoginHandles.current)
        void profiles
          ?.cancel(id ? { handle: running, environmentId: id } : { handle: running })
          .catch(() => undefined);
      ownLoginHandles.current.clear();
    },
    [],
  );

  // Assigned below once the API is known; the mount effect starts sign-in exactly once.
  const startLoginRef = useRef<(() => void) | null>(null);
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStart || autoStarted.current || !startLoginRef.current) return;
    autoStarted.current = true;
    startLoginRef.current();
  }, [autoStart]);

  if (!api) return null;

  const { text: cleanOutput, urls: completeUrls } = accountLoginOutput(output);
  const urls = handle ? completeUrls : [];
  const outputLines = cleanOutput ? cleanOutput.trimEnd().split("\n").length : 0;
  const isRunning = handle !== null;

  const run = async (operation: () => Promise<unknown>) => {
    setError("");
    setPending(true);
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  const showSignIn = status !== "authenticated";
  const showSignOut = status === undefined || status === "authenticated";

  const startLogin = (method?: "device-code") =>
    run(async () => {
      if (remoteId && driver === "antigravity" && authType !== "gemini-api-key")
        // Its Google sign-in redirects to a random localhost port, which F5 cannot forward,
        // and Antigravity offers no device code. Refuse instead of leaving the login hanging.
        throw new Error(
          "Antigravity's Google sign-in returns to a random port on this computer, which F5 cannot forward to this host. Use a Gemini API key for Antigravity on this host instead.",
        );
      if (method && handle) await api.cancel(withEnvironment({ handle }));
      if (method) setHandle(null);
      setOutput("");
      setDetails("");
      const result = await api.loginStart(
        withEnvironment({ instanceId, ...(method ? { method } : {}) }),
      );
      const cancelStarted = () =>
        api.cancel(withEnvironment({ handle: result.handle })).catch(() => undefined);
      if (finishedHandles.current.has(result.handle)) {
        // The CLI finished before the start call returned.
        const exitCode = exitCodes.current.get(result.handle);
        setHandle(null);
        if (exitCode !== undefined) {
          onLoginFinishedRef.current?.(exitCode === "0");
          onAccountChangedRef.current?.();
        }
        return;
      }
      // Registered at once, so an exit while the forward opens is reported exactly once and an
      // unmount from here on cancels it (with cancelOnUnmount).
      ownLoginHandles.current.add(result.handle);
      if (!mountedRef.current && (cancelOnUnmountRef.current || remoteId)) {
        // Closed before the login started: nobody can see its prompts, so stop it now.
        ownLoginHandles.current.delete(result.handle);
        await cancelStarted();
        return;
      }
      if (remoteId && !method && driver === "codex" && result.callbackPort === undefined) {
        // A runtime before protocol 57 does not report the callback port, and its redirect to
        // localhost on this computer would never reach the host.
        ownLoginHandles.current.delete(result.handle);
        await cancelStarted();
        throw new Error(
          "Browser sign-in on this host needs a newer F5 runtime there. Update the runtime from Settings → Environments, or use device code sign-in.",
        );
      }
      if (remoteId && result.callbackPort) {
        // The browser redirects to localhost:<port> on this computer; carry it to the host.
        try {
          await holdSignInCallback(remoteId, result.handle, result.callbackPort);
        } catch (cause) {
          ownLoginHandles.current.delete(result.handle);
          await cancelStarted();
          throw new Error(
            `${cause instanceof Error ? cause.message : "The sign-in callback could not be forwarded."} Free port ${result.callbackPort} on this computer${driver === "codex" ? " or use device code sign-in" : ""}, then try again.`,
          );
        }
      }
      // An exit that arrived meanwhile was already reported through ownLoginHandles.
      if (!mountedRef.current) return;
      setHandle(finishedHandles.current.has(result.handle) ? null : result.handle);
    });
  startLoginRef.current = () => void startLogin();

  return (
    <div className={cn("space-y-2.5", className)}>
      <div className="flex flex-wrap items-center gap-1.5">
        {/* Installing a CLI on a remote host stays with the remote user. */}
        {driver === "antigravity" && !remoteId ? (
          <Button
            size="xs"
            variant="outline"
            disabled={pending || isRunning}
            onClick={() =>
              void run(async () => {
                setOutput("");
                setDetails("");
                const result = await api.loginStart(
                  withEnvironment({ instanceId, method: "install" as const }),
                );
                setHandle(finishedHandles.current.has(result.handle) ? null : result.handle);
              })
            }
          >
            {status === "authenticated" ? "Update Antigravity" : "Install or update Antigravity"}
          </Button>
        ) : null}
        {showSignIn ? (
          <Button size="xs" disabled={pending || isRunning} onClick={() => void startLogin()}>
            {signInLabel}
          </Button>
        ) : null}
        {showSignIn && driver === "codex" ? (
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => void startLogin("device-code")}
          >
            Use device code
          </Button>
        ) : null}
        {showSignOut ? (
          <Button
            size="xs"
            variant="outline"
            disabled={pending || isRunning}
            onClick={() =>
              void run(async () => {
                setOutput("");
                setDetails("");
                const result = await api.logout(withEnvironment({ instanceId }));
                if (finishedHandles.current.has(result.handle)) {
                  setHandle(null);
                  onAccountChangedRef.current?.();
                } else {
                  ownLogoutHandles.current.add(result.handle);
                  setHandle(result.handle);
                }
              })
            }
          >
            Sign out
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          disabled={pending || isRunning}
          onClick={() =>
            void run(async () => {
              const result = await api.accountStatus(withEnvironment({ instanceId }));
              setDetails(JSON.stringify(result, null, 2));
              // Refresh so the *structured* status badge updates; the raw
              // payload stays behind "Technical details". Local profiles say
              // nothing about a remote host's account.
              if (!remoteId) await refreshProfiles().catch(() => {});
              onAccountChangedRef.current?.();
              toastManager.add({ type: "success", title: "Account status refreshed" });
            })
          }
        >
          <RotateCwIcon className="size-3" />
          Recheck
        </Button>
        {isRunning ? (
          <Button
            size="xs"
            variant="destructive-outline"
            onClick={() => void run(() => api.cancel(withEnvironment({ handle })))}
          >
            Cancel
          </Button>
        ) : null}
      </div>

      {showSignIn && driver === "codex" ? (
        <p className="text-xs text-muted-foreground">
          If browser sign-in fails, try a device code. Your account or workspace must allow
          device-code login.
        </p>
      ) : null}
      {isRunning ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3" />
          Signing in — follow the prompts below.
        </p>
      ) : null}

      {error ? (
        <Alert variant="error" className="text-xs">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {urls.map((url) => (
        <Alert key={url} variant="info" className="text-xs">
          <ExternalLinkIcon />
          <AlertTitle>Finish signing in</AlertTitle>
          <AlertDescription>
            <span className="break-all font-mono text-2xs">{url}</span>
          </AlertDescription>
          <AlertAction>
            <Button size="xs" render={<a href={url} target="_blank" rel="noreferrer" />}>
              Open
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Copy verification link"
              onClick={() => copyToClipboard(url, undefined)}
            >
              <CopyIcon className="size-3" />
            </Button>
          </AlertAction>
        </Alert>
      ))}

      {cleanOutput ? (
        <Collapsible open={outputOpen} onOpenChange={setOutputOpen}>
          <CollapsibleTrigger
            render={
              <button
                type="button"
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <ChevronDownIcon
                  className={cn("size-3 transition-transform", outputOpen && "rotate-180")}
                />
                Setup output
                {!outputOpen && outputLines > 0 ? (
                  <span className="text-2xs tabular-nums opacity-70">({outputLines} lines)</span>
                ) : null}
              </button>
            }
          />
          <CollapsibleContent>
            <pre
              aria-label="Account setup output"
              className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-background p-3 text-xs"
            >
              {cleanOutput}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      {isRunning ? (
        <form
          className="grid gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api.input(withEnvironment({ handle, data: input + "\r" }));
              setInput("");
            });
          }}
        >
          <span className="text-xs font-medium text-foreground">Reply to the prompt</span>
          <div className="flex gap-2">
            <Input
              aria-label="Account terminal input"
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
            <Button type="submit" size="sm">
              Send
            </Button>
          </div>
          <span className="text-2xs text-muted-foreground">Sent to the CLI followed by Enter.</span>
        </form>
      ) : null}

      {details ? (
        <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
          <CollapsibleTrigger
            render={
              <button
                type="button"
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <ChevronDownIcon
                  className={cn("size-3 transition-transform", detailsOpen && "rotate-180")}
                />
                Technical details
              </button>
            }
          />
          <CollapsibleContent>
            <pre
              aria-label="Account status details"
              className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-background p-3 text-xs"
            >
              {details}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}
