import {
  MobileReplyReceipt,
  MobileStartConversation,
  MobileSubmitReply,
  MobileUploadId,
} from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { MobileRpcError } from "./wsClient";

export type Reply = typeof MobileSubmitReply.Type;
export type Receipt = typeof MobileReplyReceipt.Type;
export const ReplyDraft = Schema.Struct({
  text: Schema.String,
  images: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        uploadId: MobileUploadId,
        sizeBytes: Schema.Number,
        /** A cached preview for the composer; may be gone after iOS clears caches. */
        thumbnailUri: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
      }),
    ),
  ),
  pending: Schema.optionalKey(MobileSubmitReply),
  newConversation: Schema.optionalKey(MobileStartConversation),
  /**
   * A new conversation's thread id, chosen when its first photo uploads: uploads are scoped to
   * the thread, so the start request must reuse it.
   */
  draftThreadId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type ReplyDraft = typeof ReplyDraft.Type;
export const emptyDraft: ReplyDraft = { text: "" };

type Submission = Pick<Reply, "threadId" | "messageId" | "submissionId">;
type Transport = {
  send: (body: Reply) => Promise<unknown>;
  status: (body: Submission) => Promise<unknown>;
};
const decodeReceipt = Schema.decodeUnknownSync(MobileReplyReceipt);
const unknown: Receipt = { disposition: "unknown" };

async function readReceipt(read: () => Promise<unknown>) {
  try {
    return decodeReceipt(await read());
  } catch {
    return unknown;
  }
}

export function replyStatus({ threadId, messageId, submissionId }: Reply, transport: Transport) {
  return readReceipt(() => transport.status({ threadId, messageId, submissionId }));
}

export async function sendReply(
  draft: ReplyDraft & { pending: Reply },
  persist: (draft: ReplyDraft) => Promise<void>,
  transport: Transport,
  retry: boolean,
) {
  await persist(draft);
  if (retry) {
    const known = await replyStatus(draft.pending, transport);
    if (known.disposition !== "unknown") return known;
  }
  try {
    return decodeReceipt(await transport.send(draft.pending));
  } catch (error) {
    if (
      error instanceof MobileRpcError &&
      (error.code === "workspace-unavailable" ||
        error.code === "forbidden" ||
        error.code === "invalid-request")
    )
      return { disposition: "rejected", reason: error.code } satisfies Receipt;
    return unknown;
  }
}

export function applyReceipt(draft: ReplyDraft, receipt: Receipt): ReplyDraft {
  if (receipt.disposition === "unknown") return draft;
  if (
    (draft.pending?.intent === "steer" || draft.pending?.implementationRevision) &&
    (receipt.disposition === "queued" || receipt.disposition === "paused")
  )
    return draft;
  const { pending, ...saved } = draft;
  if (receipt.disposition === "rejected") return saved;
  if (pending?.implementationRevision) return saved;
  return !pending?.attachments?.length && draft.text !== pending?.text ? saved : emptyDraft;
}
