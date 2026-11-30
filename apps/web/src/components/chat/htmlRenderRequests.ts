import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  HTML_RENDER_MAX_STATE_BYTES,
  type HtmlRenderReference,
  type ThreadId,
} from "@t3tools/contracts";
import { stringifyWithinBytes } from "@t3tools/shared/boundedJson";
import type { HtmlRenderPageRequest } from "@t3tools/shared/htmlRender";
import { ensureNativeApi } from "../../nativeApi";
import { submitThreadMessage, useHostApproval } from "./hostApproval";

export type HtmlRenderRequestHandler = (
  request: HtmlRenderPageRequest,
  frame: HTMLIFrameElement | null,
) => Promise<unknown>;

// Clicks in the parent also activate the page; a message counts only when the page's own input
// activated it, with no parent input this recently.
const PAGE_ACTIVATION_MS = 5_000;

export interface StateWrites {
  sending: boolean;
  /** The one write waiting behind the one being sent. */
  queued: {
    readonly send: () => Promise<unknown>;
    readonly settle: (error?: unknown) => void;
  } | null;
  closed: boolean;
}

/**
 * Sends writes one at a time, in order. A write that is still waiting when a newer one arrives
 * resolves without being sent, since each write replaces the whole state.
 */
export function queueStateWrite(writes: StateWrites, send: () => Promise<unknown>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (writes.closed) return resolve();
    writes.queued?.settle();
    writes.queued = {
      send,
      settle: (error) => (error === undefined ? resolve() : reject(error)),
    };
    if (writes.sending) return;
    writes.sending = true;
    void (async () => {
      while (writes.queued && !writes.closed) {
        const next = writes.queued;
        writes.queued = null;
        try {
          await next.send();
          next.settle();
        } catch (error) {
          next.settle(error ?? new Error("The page state was not saved."));
        }
      }
      writes.sending = false;
    })();
  });
}

/**
 * Answers an interactive page's `window.f5` calls, or null when the page stays display-only.
 * `sendMessage` needs a click or key press inside the page, then the user's confirmation, and
 * one can wait at a time; `setState` calls reach the server in the order the page made them.
 */
export function useHtmlRenderRequests(
  threadId: ThreadId | null,
  reference: Pick<HtmlRenderReference, "attachmentId" | "title">,
) {
  const { approval, pending, request, decide } = useHostApproval();
  const lastParentInputAt = useRef(Number.NEGATIVE_INFINITY);
  useEffect(() => {
    if (!threadId) return;
    const note = () => {
      lastParentInputAt.current = performance.now();
    };
    const types = ["pointerdown", "pointerup", "touchend", "keydown"] as const;
    for (const type of types) window.addEventListener(type, note, true);
    return () => {
      for (const type of types) window.removeEventListener(type, note, true);
    };
  }, [threadId]);
  // A page that unmounts, or whose thread or setting changes, while asking leaves no dialog
  // behind and no request stuck pending.
  useEffect(
    () => () => {
      const waiting = pending.current;
      pending.current = null;
      waiting?.finish("deny");
    },
    [pending, threadId],
  );
  // Only the latest state is worth sending: a write that is still waiting is replaced, and
  // writes not yet sent are dropped when the page goes away.
  const states = useRef<StateWrites>({ sending: false, queued: null, closed: false });
  useEffect(() => {
    const writes: StateWrites = { sending: false, queued: null, closed: false };
    states.current = writes;
    return () => {
      writes.closed = true;
      writes.queued?.settle();
      writes.queued = null;
    };
  }, [threadId, reference.attachmentId]);
  const { attachmentId, title } = reference;
  const handle = useCallback<HtmlRenderRequestHandler>(
    async (page, frame) => {
      if (!threadId) throw new Error("Interactive HTML pages are off.");
      if (page.type === "setState") {
        const value = page.value;
        if (value !== null && (typeof value !== "object" || Array.isArray(value)))
          throw new Error("State is a plain object, or null to clear it.");
        // What reaches the agent comes from the reader's input, never from a script on its own,
        // such as a remote one. Clearing state needs no input: it can only take state away.
        if (value !== null && !(page.userActive && navigator.userActivation?.isActive === true))
          throw new Error("State can only be saved from a click or key press in the page.");
        const json =
          value === null ? null : stringifyWithinBytes(value, HTML_RENDER_MAX_STATE_BYTES);
        if (json === undefined)
          throw new Error(
            `A page's state can be at most ${HTML_RENDER_MAX_STATE_BYTES / 1024} KiB.`,
          );
        await queueStateWrite(states.current, () =>
          ensureNativeApi().htmlRender.updateModelContext({
            threadId,
            attachmentId,
            ...(json === null ? {} : { structuredContent: JSON.parse(json) }),
          }),
        );
        return null;
      }
      const activated =
        page.userActive &&
        frame !== null &&
        document.activeElement === frame &&
        navigator.userActivation?.isActive === true &&
        performance.now() - lastParentInputAt.current >= PAGE_ACTIVATION_MS;
      if (!activated)
        throw new Error("Messages can only be sent from a click or key press in the page.");
      if (pending.current) throw new Error("Another message is awaiting the user.");
      const decision = await request(`Send this message from “${title}”?`, page.value);
      if (decision === "deny") return false;
      const outcome = await submitThreadMessage(threadId, page.value);
      if (outcome === "unavailable") throw new Error("This thread is unavailable.");
      if (outcome === "rejected") throw new Error("The message was not accepted.");
      return true;
    },
    [threadId, attachmentId, title, pending, request],
  );
  return useMemo(
    () => (threadId ? { handle, approval, decide } : null),
    [threadId, handle, approval, decide],
  );
}
