import { beforeEach, expect, it, vi } from "vitest";
import {
  answerNotification,
  clearNotificationDraft,
  notificationTarget,
  readNotificationDraft,
  saveNotificationDraft,
  targetFromNotification,
} from "./notificationActions";

const mocks = vi.hoisted(() => ({ connect: vi.fn(), rpc: vi.fn() }));
vi.mock("./wsClient", () => ({
  connectMobile: mocks.connect,
  MobileRpcError: class extends Error {},
}));
vi.mock("./decode", () => ({ decodeMobileTail: (raw: unknown) => raw }));

const server = {
  origins: ["http://100.64.1.2"],
  serverId: "host",
  deviceId: "device",
  deviceToken: "token",
  profileName: "Test",
  deviceName: "Phone",
};
const target = notificationTarget({
  serverId: "host",
  threadId: "thread",
  requestId: "request",
  kind: "approval",
})!;
const approval = {
  requestId: "request",
  title: "Command",
  detail: "Read a file",
  decisions: ["accept", "decline"],
};
const preview = "Command · Read a file";

it("keeps answers to different notification requests separate", () => {
  saveNotificationDraft("device", "thread", "first", "First answer");
  saveNotificationDraft("device", "thread", "second", "Second answer");
  expect(readNotificationDraft("another", "thread", "second")).toBeUndefined();
  expect(readNotificationDraft("device", "thread", "first")).toBe("First answer");
  clearNotificationDraft("device", "thread", "first");
  expect(readNotificationDraft("device", "thread", "second")).toBe("Second answer");
  clearNotificationDraft("device", "thread", "second");
});

it("keeps every saved answer when lock-screen draft storage is full", () => {
  const requests = Array.from({ length: 16 }, (_, index) => `request-${index}`);
  try {
    for (const request of requests) {
      expect(saveNotificationDraft("device", "thread", request, request)).toBe(true);
    }
    expect(saveNotificationDraft("device", "thread", "overflow", "Overflow")).toBe(false);
    for (const request of requests) {
      expect(readNotificationDraft("device", "thread", request)).toBe(request);
    }
    expect(saveNotificationDraft("device", "thread", requests[0]!, "Updated")).toBe(true);
    expect(readNotificationDraft("device", "thread", requests[0]!)).toBe("Updated");
  } finally {
    for (const request of requests) clearNotificationDraft("device", "thread", request);
    clearNotificationDraft("device", "thread", "overflow");
  }
});

beforeEach(() => {
  mocks.connect.mockReset().mockResolvedValue({ rpc: mocks.rpc });
  mocks.rpc.mockReset();
});

it("authorizes a single approval and closes the temporary connection", async () => {
  mocks.rpc
    .mockResolvedValueOnce({ approvals: [approval] })
    .mockResolvedValueOnce({ sequence: 10 });
  await expect(
    answerNotification(server, target, "F5_DENY", preview, undefined, () => true),
  ).resolves.toBe("sent");
  expect(mocks.rpc).toHaveBeenLastCalledWith("respondToApproval", {
    threadId: "thread",
    requestId: "request",
    decision: "decline",
  });
  expect(mocks.connect.mock.calls[0]?.[1].aborted).toBe(true);
});

it("takes no action when the paired device changed or an approval defaults to no", async () => {
  const approvals = [{ ...approval, defaultToNo: true }];
  mocks.rpc.mockResolvedValue({ approvals });
  await expect(
    answerNotification(server, target, "F5_DENY", preview, undefined, () => true),
  ).resolves.toBe("open");
  await expect(
    answerNotification(server, target, "F5_DENY", preview, undefined, () => false),
  ).resolves.toBe("open");
  expect(mocks.rpc.mock.calls.map(([method]) => method)).toEqual([
    "getThreadTail",
    "getThreadTail",
  ]);
});

it("does not act when the current request differs from the notification preview", async () => {
  mocks.rpc.mockResolvedValue({ approvals: [{ ...approval, detail: "Write a file" }] });
  await expect(
    answerNotification(server, target, "F5_DENY", preview, undefined, () => true),
  ).resolves.toBe("open");
  expect(mocks.rpc).toHaveBeenCalledTimes(1);
});

it("reads the direct APNs payload exposed by Expo's iOS push trigger", () => {
  expect(
    targetFromNotification({
      content: { data: {} },
      trigger: { type: "push", payload: { f5: target } },
    }),
  ).toEqual(target);
});

it("submits a native free-text answer with the current question id", async () => {
  mocks.rpc
    .mockResolvedValueOnce({
      pendingInputs: [
        {
          requestId: "request",
          hostOnly: false,
          responseMode: "native",
          questions: [{ id: "question", question: "Proceed?", options: [] }],
        },
      ],
    })
    .mockResolvedValueOnce({ sequence: 12 });
  await expect(
    answerNotification(
      server,
      { ...target, kind: "input" },
      "F5_ANSWER",
      "Proceed?",
      " yes ",
      () => true,
    ),
  ).resolves.toBe("sent");
  expect(mocks.rpc).toHaveBeenLastCalledWith("respondToQuestion", {
    threadId: "thread",
    requestId: "request",
    answers: { question: "yes" },
  });
});
