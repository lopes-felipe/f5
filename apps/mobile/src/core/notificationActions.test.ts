import { beforeEach, expect, it, vi } from "vitest";
import { answerNotification, notificationTarget } from "./notificationActions";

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

beforeEach(() => {
  mocks.connect.mockReset().mockResolvedValue({ rpc: mocks.rpc });
  mocks.rpc.mockReset();
});

it("authorizes a single approval and closes the temporary connection", async () => {
  mocks.rpc
    .mockResolvedValueOnce({ approvals: [{ requestId: "request", decisions: ["accept"] }] })
    .mockResolvedValueOnce({ sequence: 10 });
  await expect(
    answerNotification(server, target, "F5_APPROVE", undefined, () => true),
  ).resolves.toBe("sent");
  expect(mocks.rpc).toHaveBeenLastCalledWith("respondToApproval", {
    threadId: "thread",
    requestId: "request",
    decision: "accept",
  });
  expect(mocks.connect.mock.calls[0]?.[1].aborted).toBe(true);
});

it("takes no action when the paired device changed or an approval defaults to no", async () => {
  const approvals = [{ requestId: "request", decisions: ["accept"], defaultToNo: true }];
  mocks.rpc.mockResolvedValue({ approvals });
  await expect(
    answerNotification(server, target, "F5_APPROVE", undefined, () => true),
  ).resolves.toBe("open");
  await expect(
    answerNotification(server, target, "F5_APPROVE", undefined, () => false),
  ).resolves.toBe("open");
  expect(mocks.rpc.mock.calls.map(([method]) => method)).toEqual([
    "getThreadTail",
    "getThreadTail",
  ]);
});

it("submits a native free-text answer with the current question id", async () => {
  mocks.rpc
    .mockResolvedValueOnce({
      pendingInputs: [
        {
          requestId: "request",
          hostOnly: false,
          responseMode: "native",
          questions: [{ id: "question", options: [] }],
        },
      ],
    })
    .mockResolvedValueOnce({ sequence: 12 });
  await expect(
    answerNotification(server, { ...target, kind: "input" }, "F5_ANSWER", " yes ", () => true),
  ).resolves.toBe("sent");
  expect(mocks.rpc).toHaveBeenLastCalledWith("respondToQuestion", {
    threadId: "thread",
    requestId: "request",
    answers: { question: "yes" },
  });
});
