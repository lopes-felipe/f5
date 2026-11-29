import { ThreadId } from "@t3tools/contracts";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";

export function mobileAttachmentScope(deviceId: string, threadId: ThreadId): ThreadId {
  return ThreadId.makeUnsafe("mobile-" + canonicalJsonHash([deviceId, threadId]));
}
