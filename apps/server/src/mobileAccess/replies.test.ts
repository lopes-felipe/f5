import { expect, it, vi } from "vitest";
import { makeMobileReplies } from "./replies.ts";

it("recovers a committed user message when the submission ledger has no receipt", async () => {
  const submit = vi.fn();
  const replies = makeMobileReplies({
    ledger: async () => null,
    projectedUserMessage: async (threadId, messageId) =>
      threadId === "thread" && messageId === "message" ? "hello" : undefined,
    paused: async () => false,
    submit,
  });
  const identity = { threadId: "thread", messageId: "message", submissionId: "submission" };
  expect(await replies.status(identity)).toEqual({ disposition: "started" });
  expect(await replies.status({ ...identity, threadId: "elsewhere" })).toEqual({
    disposition: "unknown",
  });
  const request = {
    ...identity,
    text: "hello",
    intent: "auto",
    replyRevision: "old-revision",
    createdAt: "2026-11-28T00:00:00.000Z",
  };
  expect(await replies.submit(request, undefined, () => true)).toEqual({ disposition: "started" });
  expect(await replies.submit({ ...request, text: "different" }, undefined, () => true)).toEqual({
    disposition: "rejected",
    reason: "id-conflict",
  });
  expect(submit).not.toHaveBeenCalled();
});
