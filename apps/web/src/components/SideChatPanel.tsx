import type { ThreadId } from "@t3tools/contracts";
import { useThreadDetail } from "../lib/orchestrationReactQuery";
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
  const detail = useThreadDetail(threadId);
  if (detail.isError)
    return (
      <p role="alert">
        {label} could not load. {detail.error instanceof Error ? detail.error.message : ""}{" "}
        <button onClick={() => void detail.refetch()}>Retry</button>
      </p>
    );
  return <ChatView threadId={threadId} openInShortcutEnabled={false} liveAgentCount={0} embedded />;
}
