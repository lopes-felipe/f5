import { mobileResults } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { decodeMobileTail } from "./decode";
import type { PairedServer } from "./pairing";
import { connectMobile, MobileRpcError } from "./wsClient";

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
  text: string | undefined,
  isCurrent: () => boolean,
) {
  const { serverId, threadId, requestId, kind } = target;
  const decision = action === "F5_APPROVE" ? "accept" : action === "F5_DENY" ? "decline" : null;
  const answer = text?.trim();
  if (
    server.serverId !== serverId ||
    !requestId ||
    !(decision ? kind === "approval" : kind === "input" && action === "F5_ANSWER") ||
    (!decision && (!answer || answer.length > 8000))
  )
    return "open";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const socket = await connectMobile(server, controller.signal, {
      push() {},
      disconnected() {},
    });
    const tail = decodeMobileTail(await socket.rpc("getThreadTail", { threadId, messageLimit: 1 }));
    if (controller.signal.aborted || !isCurrent()) return "open";
    if (decision) {
      const approval = tail.approvals.find((item) => item.requestId === requestId);
      if (!approval) return "stale";
      if (approval.defaultToNo || !approval.decisions.includes(decision)) return "open";
      Schema.decodeUnknownSync(mobileResults.respondToApproval)(
        await socket.rpc("respondToApproval", { threadId, requestId, decision }),
      );
    } else {
      const input = tail.pendingInputs.find((item) => item.requestId === requestId);
      if (!input) return "stale";
      const question = input.questions[0];
      if (
        input.hostOnly ||
        input.responseMode !== "native" ||
        input.questions.length !== 1 ||
        !question ||
        question.multiSelect ||
        question.options.length ||
        question.allowCustomAnswer === false ||
        !answer
      )
        return "open";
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
