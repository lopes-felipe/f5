import { OrchestrationEvent, ThreadId } from "@t3tools/contracts";
import { Effect, Schema } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { defaultNotificationPrefs, makeMobilePushReactor } from "./pushReactor.ts";
import type { MobileDevice } from "./deviceStore.ts";
import fixtures from "../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";

afterEach(() => vi.useRealTimers());

it("seeds silently, isolates retries and skips a resolved approval even after a presence lease expires", async () => {
  vi.useFakeTimers();
  const original = fixtures.methods.getThreadShells.response.threads[0]!;
  let approvalIds = ["old-approval"];
  const thread = () => ({
    ...original,
    attention: { ...original.attention, pendingApprovalRequestIds: approvalIds },
  });
  const device = (id: string): MobileDevice => ({
    device_id: id,
    name: id,
    bundle_id: "io.github.lopesfelipe.f5.mobile",
    platform: "ios",
    app_version: "0.1.0",
    token_hash: id,
    created_at: original.createdAt,
    last_seen_at: original.createdAt,
    push_token: id,
    push_environment: "production",
    notify_json: null,
  });
  const first = device("first");
  first.notify_json = JSON.stringify({ ...defaultNotificationPrefs, previews: true });
  const second = device("second");
  second.notify_json = JSON.stringify({ ...defaultNotificationPrefs, requestDetails: true });
  const sent = vi.fn(async (value: { token: string; payload: string }) => ({
    status: value.token === "first" ? 429 : 200,
  }));
  const action = { category: "F5_APPROVAL", preview: "Private action" };
  const actionLookup = vi.fn(async () => action);
  const reactor = makeMobilePushReactor({
    serverId: () => "fixture",
    notificationAction: actionLookup,
    isQueueHoldCurrent: async () => true,
    readShell: async () => ({
      ...fixtures.methods.getThreadShells.response,
      threads: [thread()],
    }),
    store: {
      active: () => true,
      devices: () => [first, second].values(),
      clearPush: () => Effect.void,
    },
    client: () => ({ client: { send: sent, close() {} }, baseBundleId: first.bundle_id }),
  });
  try {
    reactor.enabled(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).not.toHaveBeenCalled();
    const peer = { device: second, send() {}, onClose: vi.fn() };
    for (let index = 0; index < 12; index++) {
      reactor.presence(peer, true, original.id);
      reactor.presence(peer, true, null);
    }
    reactor.presence(peer, true, original.id);
    expect(peer.onClose).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(16_000);
    approvalIds = ["old-approval", "new-approval"];
    const activity = Schema.decodeUnknownSync(OrchestrationEvent)({
      type: "thread.activity-appended",
      sequence: 12,
      eventId: "event",
      aggregateKind: "thread",
      aggregateId: original.id,
      occurredAt: original.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      payload: {
        threadId: original.id,
        activity: {
          id: "approval",
          turnId: null,
          createdAt: original.createdAt,
          tone: "approval",
          kind: "approval.requested",
          summary: "Approval",
          payload: { requestId: "new-approval" },
        },
      },
    });
    reactor.event(activity);
    await vi.advanceTimersByTimeAsync(250);
    expect(sent.mock.calls.map(([input]) => input.token)).toEqual(["first", "second"]);
    for (const [input] of sent.mock.calls)
      expect(JSON.parse(input.payload).f5.requestId).toBe("new-approval");
    expect(JSON.parse(sent.mock.calls[0]![0].payload).aps).not.toHaveProperty("category");
    expect(JSON.parse(sent.mock.calls[0]![0].payload).aps.alert.body).toContain(original.title);
    expect(sent.mock.calls[0]![0].payload).not.toContain("Private action");
    expect(JSON.parse(sent.mock.calls[1]![0].payload).aps).toMatchObject({
      category: "F5_APPROVAL",
      alert: { body: "Private action" },
    });
    approvalIds = [];
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveBeenCalledTimes(2);
    const pending = Promise.withResolvers<typeof action>();
    actionLookup.mockClear().mockImplementation(() => pending.promise);
    approvalIds = ["another-approval"];
    reactor.event(activity);
    await vi.advanceTimersByTimeAsync(250);
    expect(actionLookup).toHaveBeenCalledTimes(2);
    vi.setSystemTime(new Date(original.createdAt));
    reactor.presence(peer, true, original.id);
    pending.resolve(action);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.mock.calls.map(([input]) => input.token)).toEqual(["first", "second", "first"]);
  } finally {
    reactor.enabled(false);
  }
});

it("honors queue preferences and cancels retries when a hold is released", async () => {
  vi.useFakeTimers();
  const original = fixtures.methods.getThreadShells.response.threads[0]!;
  const device = (id: string, queue: boolean, failed: boolean): MobileDevice => ({
    device_id: id,
    name: id,
    bundle_id: "io.github.lopesfelipe.f5.mobile",
    platform: "ios",
    app_version: "0.1.0",
    token_hash: id,
    created_at: original.createdAt,
    last_seen_at: original.createdAt,
    push_token: id,
    push_environment: "production",
    notify_json: JSON.stringify({ ...defaultNotificationPrefs, queue, failed }),
  });
  const both = device("both", true, true);
  const queueOnly = device("queue-only", true, false);
  const queueDisabled = device("queue-disabled", false, false);
  let current = true;
  let latestFailedTurnId = "old-failure";
  const sent = vi.fn(async (_input: { token: string }) => ({ status: 429 }));
  const reactor = makeMobilePushReactor({
    serverId: () => "fixture",
    isQueueHoldCurrent: async () => current,
    notificationAction: async () => undefined,
    readShell: async () => ({
      ...fixtures.methods.getThreadShells.response,
      threads: [{ ...original, attention: { ...original.attention, latestFailedTurnId } }],
    }),
    store: {
      active: () => true,
      devices: () => [both, queueOnly, queueDisabled].values(),
      clearPush: () => Effect.void,
    },
    client: () => ({ client: { send: sent, close() {} }, baseBundleId: both.bundle_id }),
  });
  try {
    reactor.enabled(true);
    await vi.advanceTimersByTimeAsync(0);
    const placement = {
      id: 1,
      threadId: ThreadId.makeUnsafe(original.id),
      at: original.createdAt,
      reasonCode: "turn_failed" as const,
      detail: null,
    };
    await reactor.queueHold(placement);
    await vi.advanceTimersByTimeAsync(0);
    // The failure was already present when the phone connected, so the new
    // hold is the first notification for it.
    expect(sent.mock.calls.map(([input]) => input.token)).toEqual(["both", "queue-only"]);
    current = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toHaveBeenCalledTimes(2);

    sent.mockClear();
    current = true;
    latestFailedTurnId = "new-failure";
    await reactor.queueHold({ ...placement, id: 2 });
    reactor.event(
      Schema.decodeUnknownSync(OrchestrationEvent)({
        type: "thread.turn-processing-quiesced",
        sequence: 12,
        eventId: "quiesced",
        aggregateKind: "thread",
        aggregateId: original.id,
        occurredAt: original.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId: original.id,
          turnId: latestFailedTurnId,
          processingQuiescedAt: original.createdAt,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(sent.mock.calls.map(([input]) => input.token)).toEqual(["both", "queue-only"]);
  } finally {
    reactor.enabled(false);
  }
});
