import { mobileResults } from "@t3tools/contracts/mobile/v1";
import {
  approvalNotificationPreview,
  notificationTextQuestion,
} from "@t3tools/shared/mobileNotificationActions";
import { Schema } from "effect";
import { decodeMobileTail } from "./decode";
import type { PairedServer } from "./pairing";
import { connectMobile, MobileRpcError } from "./wsClient";
export function targetFromNotification(request: {
  content: { data?: Record<string, unknown> | null };
  trigger: unknown;
}) {
  const trigger = request.trigger as { type?: unknown; payload?: { f5?: unknown } } | null;
  const raw = trigger?.type === "push" ? trigger.payload?.f5 : undefined;
  return notificationTarget(request.content.data?.f5) ?? notificationTarget(raw);
}

let draft: { deviceId: string; threadId: string; requestId: string; text: string } | undefined;
const draftListeners = new Set<() => void>();
export function subscribeNotificationDraft(listener: () => void) {
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
}
export function saveNotificationDraft(
  deviceId: string,
  threadId: string,
  requestId: string,
  text: string,
) {
  draft = { deviceId, threadId, requestId, text };
  for (const listener of draftListeners) listener();
}
export function readNotificationDraft(
  deviceId: string | undefined,
  threadId: string,
  requestId: string,
) {
  if (
    draft?.deviceId === deviceId &&
    draft?.threadId === threadId &&
    draft?.requestId === requestId
  )
    return draft.text;
}
export function clearNotificationDraft(
  deviceId: string | undefined,
  threadId: string,
  requestId: string,
) {
  if (readNotificationDraft(deviceId, threadId, requestId) !== undefined) {
    draft = undefined;
    for (const listener of draftListeners) listener();
  }
}

export function notificationTarget(raw: unknown) {
  if (!raw || typeof raw !== "object") return;
  const { serverId, threadId, requestId, kind } = raw as Record<string, unknown>;
  const identifier = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= 256;
  if (!identifier(serverId) || !identifier(threadId)) return;
  return { serverId, threadId, requestId: identifier(requestId) ? requestId : undefined, kind };
}

export async function answerNotification(
  server: PairedServer,
  target: NonNullable<ReturnType<typeof notificationTarget>>,
  action: string,
  preview: string | null,
  text: string | undefined,
  isCurrent: () => boolean,
) {
  const { serverId, threadId, requestId, kind } = target;
  const decision = action === "F5_DENY" ? "decline" : null;
  const answer = text?.trim();
  if (
    server.serverId !== serverId ||
    !requestId ||
    !preview ||
    !(decision ? kind === "approval" : kind === "input" && action === "F5_ANSWER") ||
    (!decision && (!answer || answer.length > 8000))
  )
    return "open";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const socket = await connectMobile(
      server,
      controller.signal,
      {
        push() {},
        disconnected() {},
      },
      1750,
    );
    const tail = decodeMobileTail(await socket.rpc("getThreadTail", { threadId, messageLimit: 1 }));
    if (controller.signal.aborted || !isCurrent()) return "open";
    if (decision) {
      const approval = tail.approvals.find((item) => item.requestId === requestId);
      if (!approval) return "open";
      if (approvalNotificationPreview(approval) !== preview) return "open";
      Schema.decodeUnknownSync(mobileResults.respondToApproval)(
        await socket.rpc("respondToApproval", { threadId, requestId, decision }),
      );
    } else {
      const input = tail.pendingInputs.find((item) => item.requestId === requestId);
      if (!input) return "open";
      const question = notificationTextQuestion(input);
      if (!question || question.question !== preview || !answer) return "open";
      Schema.decodeUnknownSync(mobileResults.respondToQuestion)(
        await socket.rpc("respondToQuestion", {
          threadId,
          requestId,
          answers: { [question.id]: answer },
        }),
      );
    }
    return "sent";
  } catch (error) {
    return error instanceof MobileRpcError && error.code === "stale-action" ? "stale" : "open";
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
