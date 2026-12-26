import type { ThreadId } from "@t3tools/contracts";
import { useThreadDetail } from "../lib/orchestrationReactQuery";
import { useStore } from "../store";
import { selectThreadById } from "../threadSelectors";
import { EmbeddedChatContext } from "./chat/embeddedChatContext";
import ChatView from "./ChatView";

/** An embedded conversation in the right panel: a side chat or a thread opened beside. */
export function SideChatPanel({
  threadId,
  label = "Side chat",
}: {
  threadId: ThreadId;
  /** Names the conversation in the load error. */
  label?: string;
}) {
  // Same guard as the thread route: an offline thread's details can't load.
  const offline = useStore((state) => Boolean(selectThreadById(state, threadId)?.offlineAt));
  const detail = useThreadDetail(offline ? null : threadId);
  if (offline)
    return (
      <p role="status" className="p-4 text-sm text-muted-foreground">
        {label === "Side chat" ? "This side chat" : "This thread"} is on a host that is offline.
      </p>
    );
  if (detail.isError)
    return (
      <p role="alert">
        {label} could not load. {detail.error instanceof Error ? detail.error.message : ""}{" "}
        <button onClick={() => void detail.refetch()}>Retry</button>
      </p>
    );
  return (
    <EmbeddedChatContext value>
      {/* Keyed: switching between two thread tabs must not carry one thread's
      in-flight send, history loader or caches into the other. */}
      <ChatView
        key={threadId}
        threadId={threadId}
        openInShortcutEnabled={false}
        liveAgentCount={0}
        embedded
      />
    </EmbeddedChatContext>
  );
}
