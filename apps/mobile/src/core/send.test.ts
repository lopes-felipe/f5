import { Schema } from "effect";
import { expect, it, vi } from "vitest";
import fixtures from "../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";
import { applyReceipt, ReplyDraft, replyStatus, sendReply } from "./send";
import { MobileRpcError } from "./wsClient";

const pending = fixtures.methods.submitReply.request;
const draft = { text: pending.text, pending };

it("unlocks a definite rejection and preserves the marker after a timeout or generic error", async () => {
  const run = (send: () => Promise<unknown>) =>
    sendReply(draft, async () => {}, { send, status: vi.fn() }, false);
  const known = await run(async () => ({ disposition: "rejected", reason: "queue-full" }));
  expect(applyReceipt(draft, known)).toEqual({ text: draft.text });
  for (const code of ["timeout", "rejected"]) {
    const ambiguous = await run(async () => {
      throw new MobileRpcError(code);
    });
    expect(applyReceipt(draft, ambiguous)).toBe(draft);
  }
});

it("persists the exact request before sending and recovers a lost response after restart", async () => {
  let disk = "";
  const transport = {
    send: vi.fn(async () => {
      expect(Schema.decodeUnknownSync(ReplyDraft)(JSON.parse(disk))).toEqual(draft);
      throw new Error("Reply lost after host commit");
    }),
    status: vi.fn(async () => ({ disposition: "started" })),
  };
  const saved = await sendReply(
    draft,
    async (value) => {
      disk = JSON.stringify(value);
    },
    transport,
    false,
  );
  expect(saved).toEqual({ disposition: "unknown" });
  const restored = Schema.decodeUnknownSync(ReplyDraft)(JSON.parse(disk));
  const receipt = await replyStatus(restored.pending!, transport);
  expect(applyReceipt(restored, receipt)).toEqual({ text: "" });
  expect(transport.send).toHaveBeenCalledTimes(1);
  expect(transport.status).toHaveBeenCalledWith(fixtures.methods.submissionStatus.request);
});

it("checks status before retrying and resends the same request when still unknown", async () => {
  const steer = { ...pending, intent: "steer", observedTurnId: "turn-seen-before-disconnect" };
  const reloaded = Schema.decodeUnknownSync(ReplyDraft)(
    JSON.parse(JSON.stringify({ ...draft, pending: steer })),
  );
  const transport = {
    send: vi.fn(async () => ({ disposition: "steered" })),
    status: vi.fn(async () => ({ disposition: "unknown" })),
  };
  const receipt = await sendReply(
    { ...reloaded, pending: reloaded.pending! },
    async () => {},
    transport,
    true,
  );
  expect(transport.status.mock.invocationCallOrder[0]).toBeLessThan(
    transport.send.mock.invocationCallOrder[0]!,
  );
  expect(transport.send).toHaveBeenCalledExactlyOnceWith(steer);
  expect(applyReceipt(reloaded, receipt)).toEqual({ text: "" });
  expect(applyReceipt(draft, { disposition: "rejected" })).toEqual({ text: draft.text });
});

it("keeps an unresolved draft and avoids a network send if storage fails", async () => {
  const transport = { send: vi.fn(), status: vi.fn() };
  await expect(
    sendReply(
      draft,
      async () => {
        throw new Error("disk");
      },
      transport,
      false,
    ),
  ).rejects.toThrow("disk");
  expect(transport.send).not.toHaveBeenCalled();
  expect(applyReceipt(draft, { disposition: "unknown" })).toBe(draft);
});

it("retains uploaded image references through a restart and definite rejection", () => {
  const uploadId = "12345678-abcd-abcd-abcd-123456789abc";
  const imageDraft = {
    text: "",
    images: [{ uploadId, sizeBytes: 100 }],
    pending: { ...pending, attachments: [{ type: "upload", uploadId }] },
  };
  const restored = Schema.decodeUnknownSync(ReplyDraft)(JSON.parse(JSON.stringify(imageDraft)));
  expect(applyReceipt(restored, { disposition: "unknown" })).toEqual(imageDraft);
  expect(applyReceipt(restored, { disposition: "rejected" })).toEqual({
    text: "",
    images: imageDraft.images,
  });
  expect(applyReceipt(restored, { disposition: "started" })).toEqual({ text: "" });
});
