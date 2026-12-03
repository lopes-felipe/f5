import { mobileResults } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { useCallback, useEffect, useRef, useState } from "react";
import { useMobileModel } from "../../core/model";
import { mobileSync } from "../../core/sync";
import { describeRpcError } from "../shared/hostAction";
import type { Thread } from "../threads/status";

const decode = Schema.decodeUnknownSync(mobileResults.listThreads);
type Cursor = (typeof mobileResults.listThreads.Type)["cursor"];

/** Archived conversations, paged from the host when it supports `listThreads`. */
export function useArchivedThreads(enabled: boolean) {
  const ready = useMobileModel((state) => state.status === "ready");
  const serverId = useMobileModel((state) => state.server?.serverId);
  const [threads, setThreads] = useState<readonly Thread[]>([]);
  const [cursor, setCursor] = useState<Cursor>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);

  const load = useCallback(
    async (more: boolean) => {
      const request = ++generation.current;
      setLoading(true);
      setError("");
      try {
        const page = decode(
          await mobileSync.rpc("listThreads", {
            filter: "archived",
            limit: 50,
            ...(more && cursor ? { cursor } : {}),
          }),
        );
        if (request !== generation.current) return;
        setThreads((previous) => {
          if (!more) return page.threads;
          const seen = new Set(previous.map((thread) => thread.id));
          return [...previous, ...page.threads.filter((thread) => !seen.has(thread.id))];
        });
        setCursor(page.cursor);
      } catch (failure) {
        if (request === generation.current)
          setError(describeRpcError(failure, {}, "Couldn't load archived conversations."));
      } finally {
        if (request === generation.current) setLoading(false);
      }
    },
    [cursor],
  );

  // Another host's archive never shows, even for a moment.
  useEffect(() => {
    generation.current++;
    setThreads([]);
    setCursor(null);
    setError("");
    setLoading(false);
  }, [serverId]);

  useEffect(() => {
    if (!enabled || !ready) return;
    void load(false);
    // Reload when the tab opens the filter, the host changes or the connection comes back.
  }, [enabled, ready, serverId]);

  const remove = useCallback(
    (threadId: string) => setThreads((previous) => previous.filter((t) => t.id !== threadId)),
    [],
  );

  return {
    threads,
    loading,
    error,
    hasMore: cursor !== null,
    refresh: () => void load(false),
    loadMore: () => {
      if (cursor && !loading) void load(true);
    },
    remove,
  };
}
