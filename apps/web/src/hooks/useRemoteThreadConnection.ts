import { LOCAL_ENVIRONMENT_ID, type RemoteEnvironmentView } from "@t3tools/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { retainRemoteEnvironment } from "../wsNativeApi";

/**
 * Keeps a thread's remote environment retained while its route is open and reports why it
 * could not connect. `retry` connects again from the offline card.
 *
 * Connecting from the sidebar chip, the palette or Settings bypasses this retain, so an
 * offline card would stay up after the remote connects. The hook retries once on that
 * transition while `offline` is set.
 */
export function useRemoteThreadConnection(input: {
  readonly environmentId: string | undefined;
  readonly status: RemoteEnvironmentView["status"] | undefined;
  /** The thread came from the offline index. */
  readonly offline: boolean;
}): { readonly error: string | null; readonly retry: () => void } {
  const { environmentId, status, offline } = input;
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setError(null);
    if (!environmentId || environmentId === LOCAL_ENVIRONMENT_ID) return;
    let active = true;
    const connection = retainRemoteEnvironment(environmentId);
    void connection.ready.catch((cause: unknown) => {
      if (active)
        setError(
          cause instanceof Error ? cause.message : "The remote environment could not connect.",
        );
    });
    return () => {
      active = false;
      connection.release();
    };
  }, [environmentId, attempt]);
  const showingOffline = offline || error !== null;
  const previousStatus = useRef(status);
  useEffect(() => {
    const previous = previousStatus.current;
    previousStatus.current = status;
    if (status === "connected" && previous !== "connected" && showingOffline)
      setAttempt((value) => value + 1);
  }, [status, showingOffline]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { error, retry };
}
