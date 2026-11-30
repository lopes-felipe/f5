import { useCallback, useRef, useState } from "react";
import type { ThreadId } from "@t3tools/contracts";
import { useStore } from "../../store";
import { selectThreadById } from "../../threadSelectors";
import { ensureNativeApi } from "../../nativeApi";
import { newCommandId, newMessageId } from "../../lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";

/**
 * What the user decided about a request an embedded app or page made. `session` is only offered
 * where the request allows it (MCP app tool calls).
 */
export type HostApprovalDecision = "deny" | "allow" | "session";
export interface HostApproval {
  readonly title: string;
  readonly detail: string;
  readonly allowSession: boolean;
  readonly finish: (decision: HostApprovalDecision) => void;
}

/** One request awaiting the user at a time; `pending` reads it without a render. */
export function useHostApproval() {
  const [approval, setApproval] = useState<HostApproval | null>(null);
  const pending = useRef<HostApproval | null>(null);
  const request = useCallback(
    (title: string, detail: string, allowSession = false) =>
      new Promise<HostApprovalDecision>((finish) => {
        const value = { title, detail, allowSession, finish };
        pending.current = value;
        setApproval(value);
      }),
    [],
  );
  const decide = useCallback((decision: HostApprovalDecision) => {
    const value = pending.current;
    pending.current = null;
    setApproval(null);
    value?.finish(decision);
  }, []);
  return { approval, pending, request, decide };
}

export function HostApprovalDialog(props: {
  readonly approval: HostApproval | null;
  readonly onDecide: (decision: HostApprovalDecision) => void;
}) {
  const { approval, onDecide } = props;
  return (
    <Dialog
      open={approval !== null}
      onOpenChange={(open) => {
        if (!open) onDecide("deny");
      }}
    >
      <DialogPopup className="max-w-xl gap-3 p-6">
        <DialogTitle className="shrink-0 break-words pr-6">{approval?.title}</DialogTitle>
        <pre className="max-h-[min(24rem,60dvh)] min-h-0 overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded border p-3 text-xs select-text">
          {approval?.detail}
        </pre>
        <div className="flex shrink-0 justify-end gap-2">
          <Button variant="outline" onClick={() => onDecide("deny")}>
            Cancel
          </Button>
          {approval?.allowSession ? (
            <Button variant="outline" onClick={() => onDecide("session")}>
              Allow for this session
            </Button>
          ) : null}
          <Button onClick={() => onDecide("allow")}>Allow</Button>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Sends a message the user confirmed as their own next turn, queued behind a running one like a
 * composer send.
 */
export async function submitThreadMessage(
  threadId: ThreadId,
  text: string,
): Promise<"sent" | "unavailable" | "rejected"> {
  const thread = selectThreadById(useStore.getState(), threadId);
  if (!thread || thread.archivedAt) return "unavailable";
  const commandId = newCommandId();
  const result = await ensureNativeApi().nextTurnQueue.submit({
    submissionId: commandId,
    intent: "auto",
    command: {
      type: "thread.turn.start",
      commandId,
      threadId,
      message: { messageId: newMessageId(), role: "user", text, attachments: [] },
      model: thread.model,
      ...(thread.modelSelection ? { modelSelection: thread.modelSelection } : {}),
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      createdAt: new Date().toISOString(),
    },
  });
  return ["canceled", "cleared", "rejected"].includes(result.disposition) ? "rejected" : "sent";
}
