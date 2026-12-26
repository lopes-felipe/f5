import { useCallback, useEffect, useRef, useState } from "react";
import { MobileConnectionError, MobileRpcError } from "../../core/wsClient";

const COPY: Record<string, string> = {
  "stale-action": "This changed on the host. Check the latest state, then try again.",
  "host-only": "Open this on the host.",
  forbidden: "The host denied this request.",
  "workspace-unavailable": "The workspace isn't available on the host.",
  "invalid-request": "The host couldn't accept this request.",
  rejected: "The host declined this request.",
  busy: "The host is busy. Try again in a moment.",
};
const UNREACHABLE = "Couldn't reach the host. Check the connection, then try again.";

/** The error code of a host or connection failure, or "" for anything else. */
export function rpcErrorCode(error: unknown) {
  if (error instanceof MobileRpcError) return error.code;
  if (error instanceof MobileConnectionError) return error.state;
  return "";
}

/** One wording for host failures; callers override the codes their context explains better. */
export function describeRpcError(
  error: unknown,
  overrides: Readonly<Record<string, string>> = {},
  fallback = "The request could not be confirmed.",
) {
  const code = rpcErrorCode(error);
  if (overrides[code]) return overrides[code];
  if (COPY[code]) return COPY[code];
  if (
    code === "starting" ||
    code === "offline" ||
    code === "timeout" ||
    code === "rate-limited" ||
    code.startsWith("http-")
  )
    return UNREACHABLE;
  return fallback;
}

/**
 * Runs one host action at a time with a shared busy and error state. After success the control can
 * stay disabled for `settleMs` while the host's change arrives through sync (an approval card
 * disappearing, for example); if it hasn't by then, the control unlocks with a prompt to check.
 */
export function useHostAction(
  options: { settleMs?: number; overrides?: Record<string, string> } = {},
) {
  const { settleMs = 0, overrides } = options;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);
  const run = useCallback(
    async <T>(action: () => Promise<T>): Promise<T | undefined> => {
      if (busy.current) return undefined;
      busy.current = true;
      setPending(true);
      setError("");
      try {
        const result = await action();
        if (!mounted.current) return result;
        if (settleMs > 0) {
          timer.current = setTimeout(() => {
            busy.current = false;
            if (!mounted.current) return;
            setPending(false);
            setError("Check the current state before sending again.");
          }, settleMs);
        } else {
          busy.current = false;
          setPending(false);
        }
        return result;
      } catch (failure) {
        busy.current = false;
        if (mounted.current) {
          setPending(false);
          setError(describeRpcError(failure, overrides));
        }
        return undefined;
      }
    },
    [overrides, settleMs],
  );
  return { run, pending, error, clearError: () => setError("") };
}
