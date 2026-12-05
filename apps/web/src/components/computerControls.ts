import { useEffect, useMemo, useRef, useState } from "react";
import { useAgentComputerActivityStore } from "../agentComputerActivityStore";
import { useAgentBrowserActivityStore } from "../agentBrowserActivityStore";
import type { AgentComputerUseHolder, ThreadId } from "@t3tools/contracts";
import { readNativeApi } from "../nativeApi";
import { newCommandId } from "../lib/utils";
export function computerStopShortcutLabel(host?: {
  hostPlatform?: "darwin" | "win32" | undefined;
  stopShortcut?: string | undefined;
}): string {
  return (
    host?.stopShortcut ??
    (host?.hostPlatform === "win32"
      ? "Ctrl+Alt+Shift+F12"
      : host?.hostPlatform === "darwin"
        ? "⌃⌘Esc"
        : "Stop in F5")
  );
}
export async function stopComputerTurn(threadId: ThreadId): Promise<void> {
  useAgentComputerActivityStore.getState().markStopUnconfirmed(threadId);
  const outcomes = await Promise.allSettled([
    pauseComputerThread(threadId, true),
    Promise.resolve().then(() => {
      const api = readNativeApi();
      if (!api) throw new Error("The host is disconnected.");
      return api.orchestration.dispatchCommand({
        type: "thread.turn.interrupt",
        commandId: newCommandId(),
        threadId,
        createdAt: new Date().toISOString(),
      });
    }),
  ]);
  const failures = outcomes.flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason] : [],
  );
  if (failures.length)
    throw new AggregateError(failures, "Stop unconfirmed. Check the app and retry Stop.");
  useAgentComputerActivityStore.getState().confirmStopIfReleased(threadId);
}
/**
 * Names who a waiting thread waits for, as main described it: another profile by name
 * only, a thread in this profile by title.
 */
export function waitingForAgentText(blocker: AgentComputerUseHolder["blockedBy"]): string {
  if (!blocker) return "Waiting for another agent";
  const who = blocker.profileName
    ? `an agent in “${blocker.profileName}”`
    : blocker.threadTitle
      ? `“${blocker.threadTitle}”`
      : "another agent";
  const doing =
    blocker.activity === "chrome-call"
      ? "using Chrome"
      : blocker.activity === "chrome-session"
        ? "holding Chrome"
        : "controlling the computer";
  return `Waiting for ${who} · ${doing}`;
}

/**
 * Pauses the agent a waiting thread is blocked by, named only by main's opaque token.
 * Resolves false when that agent no longer holds control.
 */
export async function stopBlockingAgent(token: string): Promise<boolean> {
  const stopHolder = window.desktopBridge?.computerAutomation?.stopHolder;
  if (!stopHolder) throw new Error("Stop it on the computer running F5.");
  return stopHolder(token);
}
export async function pauseComputerThread(threadId: ThreadId, paused: boolean): Promise<void> {
  const bridge = window.desktopBridge?.computerAutomation;
  if (!paused && !bridge) throw new Error("Resume on the computer running F5.");
  useAgentComputerActivityStore.getState().invalidate(threadId);
  const outcomes = await Promise.allSettled([
    (() => {
      try {
        return Promise.resolve(bridge?.setPaused(threadId, paused));
      } catch (error) {
        return Promise.reject(error);
      }
    })(),
    Promise.resolve().then(() => {
      if (!paused) return;
      const api = readNativeApi();
      if (!api) throw new Error("The host is disconnected.");
      return api.preview.automation.setPaused({ threadId, paused });
    }),
  ]);
  const failures = outcomes.flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "Computer control could not be updated.");
  // Main sends the authoritative resume notification only after its checks succeed.
}

/** Preview resume shares the pause latch; computer-bound threads need local approval. */
export async function pausePreviewThread(threadId: ThreadId, paused: boolean): Promise<void> {
  if (paused) useAgentBrowserActivityStore.getState().setPaused(threadId, true);
  // Preload consumes the trusted click synchronously. Starting this after the
  // WebSocket reply can expire the gesture before main sees the resume request.
  const bridge = window.desktopBridge?.computerAutomation;
  const localResume =
    !paused && bridge
      ? bridge.setPaused(threadId, false).then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      : undefined;
  try {
    await readNativeApi()?.preview.automation.setPaused({ threadId, paused });
  } catch (error) {
    if (!localResume) throw error;
    const result = await localResume;
    if (!result.ok) throw result.error;
    return; // The authoritative main echo updates both stores.
  }
  if (!paused) useAgentBrowserActivityStore.getState().setPaused(threadId, false);
}

/** How long Chrome keeps reading as in use after its last call ends. */
export const CHROME_BANNER_LINGER_MS = 3000;

/** True while `active` and for `ms` after it last was, so back-to-back calls don't flicker. */
export function useLinger(active: boolean, ms = CHROME_BANNER_LINGER_MS): boolean {
  const [linger, setLinger] = useState(active);
  useEffect(() => {
    if (active) {
      setLinger(true);
      return;
    }
    const timer = setTimeout(() => setLinger(false), ms);
    return () => clearTimeout(timer);
  }, [active, ms]);
  return active || linger;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();

/**
 * `useLinger` per id: each id in `active`, plus each that left it less than `ms` ago. One
 * thread's Chrome call never makes another thread's idle runtime read as in use.
 */
export function useLingeringIds(
  active: ReadonlyArray<string>,
  ms = CHROME_BANNER_LINGER_MS,
): ReadonlySet<string> {
  const key = [...new Set(active)].toSorted().join("\u0000");
  const [ended, setEnded] = useState<ReadonlySet<string>>(EMPTY_IDS);
  const previous = useRef<ReadonlySet<string>>(EMPTY_IDS);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const current = new Set(key ? key.split("\u0000") : []);
    for (const id of current) {
      clearTimeout(timers.current.get(id));
      timers.current.delete(id);
    }
    const stopped = [...previous.current].filter((id) => !current.has(id));
    previous.current = current;
    setEnded((prior) => {
      const next = new Set([...prior, ...stopped].filter((id) => !current.has(id)));
      return next.size === prior.size && [...next].every((id) => prior.has(id)) ? prior : next;
    });
    for (const id of stopped) {
      clearTimeout(timers.current.get(id));
      timers.current.set(
        id,
        setTimeout(() => {
          timers.current.delete(id);
          setEnded((prior) => {
            if (!prior.has(id)) return prior;
            const next = new Set(prior);
            next.delete(id);
            return next;
          });
        }, ms),
      );
    }
  }, [key, ms]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      // Strict Mode remounts: start over, so a cleared timer can't leave an id lingering.
      previous.current = EMPTY_IDS;
      setEnded(EMPTY_IDS);
    };
  }, []);
  return useMemo(
    () =>
      key || ended.size ? new Set([...(key ? key.split("\u0000") : []), ...ended]) : EMPTY_IDS,
    [key, ended],
  );
}

/**
 * Why Release didn't free Chrome, from the server's outcome (older servers send none).
 * Release lives on the holding thread's own card, so the text speaks of "this thread".
 */
export function chromeReleaseFailureText(
  outcome: "released" | "not-holder" | "working" | "timeout" | undefined,
): string {
  switch (outcome) {
    case "not-holder":
      return "This thread no longer holds Chrome.";
    case "timeout":
      return "This thread is stopping but hasn't let go of Chrome yet. Try again shortly.";
    case "working":
      return "This thread is busy now (a turn, a Chrome call or background work), so it keeps Chrome.";
    default:
      return "Chrome wasn't released. Try again.";
  }
}

/** Tooltip for the holding thread's Release button. */
export const CHROME_RELEASE_TITLE =
  "Stops this thread's idle Chrome session; its next message restarts Chrome control";

/** Releases a thread's idle Chrome lease: "" on success, otherwise the text to show. */
export async function releaseChromeReservation(threadId: ThreadId): Promise<string> {
  const api = readNativeApi();
  if (!api?.computer) return "The host is disconnected.";
  try {
    const { released, outcome } = await api.computer.releaseChrome({ threadId });
    return released ? "" : chromeReleaseFailureText(outcome);
  } catch {
    return "Chrome could not be released. Try again.";
  }
}
