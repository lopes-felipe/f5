import { expect, it, vi } from "vitest";

vi.mock("../../core/replyStorage", () => ({ readReplyDraft: vi.fn(), writeReplyDraft: vi.fn() }));
const { withSharedText } = await import("./shareDraft");

it("adds shared text after the typed draft and keeps photos", () => {
  const images = [{ uploadId: "u", sizeBytes: 10 }];
  expect(withSharedText({ text: "Look at this", images }, " https://example.com ")).toEqual({
    text: "Look at this\n\nhttps://example.com",
    images,
  });
  expect(withSharedText({ text: "" }, "Only shared")).toEqual({ text: "Only shared" });
});

it("leaves a draft that is being sent untouched", () => {
  expect(withSharedText({ text: "x", pending: {} as never }, "y")).toBeNull();
  expect(withSharedText({ text: "x", newConversation: {} as never }, "y")).toBeNull();
});
