import { MOBILE_REPLY_MAX_CHARS } from "@t3tools/contracts/mobile/v1";
import { readReplyDraft, writeReplyDraft } from "../../core/replyStorage";
import type { ReplyDraft } from "../../core/send";

/** The draft with shared text added after what was already typed, or null while it is sending. */
export function withSharedText(draft: ReplyDraft, text: string): ReplyDraft | null {
  if (draft.pending || draft.newConversation) return null;
  const shared = text.trim();
  if (!shared) return draft;
  const joined = draft.text.trim() ? draft.text.trimEnd() + "\n\n" + shared : shared;
  return { ...draft, text: joined.slice(0, MOBILE_REPLY_MAX_CHARS) };
}

/** Draft key for a new conversation in a project, as the new-conversation sheet uses it. */
export const newConversationDraftKey = (projectId: string) => "new-conversation:" + projectId;

/** Adds shared text to a saved draft. False when the draft is mid-send and can't change. */
export async function addSharedText(deviceId: string, key: string, text: string) {
  const current = await readReplyDraft(deviceId, key);
  const next = withSharedText(current, text);
  if (!next) return false;
  if (next !== current) await writeReplyDraft(deviceId, key, next, current);
  return true;
}
