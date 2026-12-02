import type { OrchestrationThread, ServerProvider } from "@t3tools/contracts";
import type { MobileThreadShell } from "@t3tools/contracts/mobile/v1";
import { mobileResults } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";
import { mobileAttachmentScope } from "./attachmentScope.ts";
import { activityPayload, activityPhase, makeLiveActivities } from "./liveActivities.ts";
import { makeMobileNewConversations } from "./newConversations.ts";
import { MobileRouteError } from "./listener.ts";
import { makeReportLimiter, truncateUtf8 } from "./mobileAccessService.ts";
import { mobileAppearance } from "./mobileAppearance.ts";
import { archivedThreadPage, mobileTurnSummaries } from "./mobileApi.ts";
import { alertPayload, MAX_PUSH_PAYLOAD_BYTES, pushCounts } from "./pushReactor.ts";
import {
  mobileThreadControls,
  raisesThreadAccess,
  threadControlCommands,
  threadControlsRevision,
} from "./threadControls.ts";

type Shell = typeof MobileThreadShell.Type;

function thread(change: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: "Fix the build",
    model: "gpt-5-codex",
    modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    session: null,
    latestTurn: null,
    checkpoints: [],
    archivedAt: null,
    deletedAt: null,
    lastInteractionAt: "2026-12-01T10:00:00.000Z",
    ...change,
  } as never;
}

const providers = [
  {
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    models: [
      { slug: "gpt-5-codex", name: "GPT-5 Codex" },
      { slug: "gpt-5-mini", name: "GPT-5 mini" },
    ],
  },
] as never as ServerProvider[];

function shell(change: Partial<Shell> = {}, attention: Partial<Shell["attention"]> = {}): Shell {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: "Fix the build",
    branch: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
    latestActivityAt: "2026-12-01T09:00:00.000Z",
    archivedAt: null,
    snoozedUntil: null,
    settledAt: null,
    interactionMode: "default",
    runtimeMode: "approval-required",
    sessionStatus: null,
    activeTurnId: null,
    latestTurn: null,
    workflowRole: null,
    isSideChat: false,
    ...change,
    attention: {
      pendingApprovalRequestIds: [],
      pendingInputRequestIds: [],
      planReady: false,
      latestFailedTurnId: null,
      latestCompletedTurnId: null,
      ...attention,
    },
  };
}

describe("thread controls", () => {
  it("offers the thread's provider models and access modes, least access first", () => {
    const controls = mobileThreadControls(thread(), providers);
    expect(controls.models.map((model) => model.id)).toEqual(["gpt-5-codex", "gpt-5-mini"]);
    expect(controls.runtimeModes.map((mode) => mode.id)).toEqual([
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ]);
    expect(controls.canChangeModel).toBe(true);
    expect(
      mobileThreadControls(
        thread({ session: { status: "running", activeTurnId: "t" } as never }),
        providers,
      ).canChangeModel,
    ).toBe(false);
  });

  it("turns a change into orchestration commands and rejects stale or unknown choices", () => {
    const current = thread();
    const revision = threadControlsRevision(current);
    const steps = threadControlCommands(current, providers, {
      threadId: current.id,
      revision,
      model: "gpt-5-mini",
      interactionMode: "plan",
      runtimeMode: "full-access",
    });
    expect(steps.map(({ command }) => command.type)).toEqual([
      "thread.meta.update",
      "thread.interaction-mode.set",
      "thread.runtime-mode.set",
    ]);
    expect(steps[0]!.command).toMatchObject({ deferModelSwitch: true, model: "gpt-5-mini" });
    // Each step admits only the state the phone saw plus the earlier steps.
    const afterModel = thread({
      model: "gpt-5-mini",
      modelSelection: { instanceId: "codex", model: "gpt-5-mini" } as never,
    });
    const afterMode = thread({ ...afterModel, interactionMode: "plan" });
    expect(steps[0]!.admits(current)).toBe(true);
    expect(steps[1]!.admits(afterModel)).toBe(true);
    expect(steps[2]!.admits(afterMode)).toBe(true);
    // A desktop write between steps (here, lowering access) stops the rest.
    expect(steps[2]!.admits(thread({ ...afterMode, runtimeMode: "auto-accept-edits" }))).toBe(
      false,
    );
    // A turn that starts before the model switch lands blocks it.
    expect(
      steps[0]!.admits(thread({ session: { status: "running", activeTurnId: "t" } as never })),
    ).toBe(false);
    expect(() =>
      threadControlCommands(current, providers, { threadId: current.id, revision: "old" }),
    ).toThrow(MobileRouteError);
    expect(() =>
      threadControlCommands(current, providers, {
        threadId: current.id,
        revision,
        model: "not-offered",
      }),
    ).toThrow(MobileRouteError);
    expect(raisesThreadAccess(current, "full-access")).toBe(true);
    expect(raisesThreadAccess(current, "approval-required")).toBe(false);
  });
});

describe("archived threads", () => {
  const threads = [
    thread({ id: "a" as never, archivedAt: "x", lastInteractionAt: "2026-12-01T03:00:00Z" }),
    thread({ id: "b" as never, archivedAt: "x", lastInteractionAt: "2026-12-01T02:00:00Z" }),
    thread({ id: "c" as never, archivedAt: "x", lastInteractionAt: "2026-12-01T02:00:00Z" }),
    thread({ id: "d" as never, archivedAt: null, lastInteractionAt: "2026-12-01T05:00:00Z" }),
  ];

  it("pages newest first with a cursor after the last thread", () => {
    const first = archivedThreadPage(threads, undefined, 2);
    expect(first.threads.map((entry) => entry.id)).toEqual(["a", "c"]);
    expect(first.cursor).toEqual({ latestActivityAt: "2026-12-01T02:00:00Z", threadId: "c" });
    const second = archivedThreadPage(threads, first.cursor!, 2);
    expect(second.threads.map((entry) => entry.id)).toEqual(["b"]);
    expect(second.cursor).toBeNull();
  });

  it("finds the cursor in the same order it sorts, whatever the id case", () => {
    const at = "2026-12-01T02:00:00Z";
    const mixed = ["B", "a", "C"].map((id) =>
      thread({ id: id as never, archivedAt: "x", lastInteractionAt: at }),
    );
    const seen: string[] = [];
    let cursor: ReturnType<typeof archivedThreadPage>["cursor"] | undefined;
    do {
      const page = archivedThreadPage(mixed, cursor ?? undefined, 1);
      seen.push(...page.threads.map((entry) => entry.id));
      cursor = page.cursor;
    } while (cursor);
    expect(seen.toSorted()).toEqual(["B", "C", "a"]);
  });
});

describe("turn summaries", () => {
  it("adds diff stats from checkpoints and the latest turn while it has no checkpoint", () => {
    const turns = mobileTurnSummaries({
      checkpoints: [
        {
          turnId: "t1",
          checkpointTurnCount: 1,
          status: "ready",
          completedAt: "2026-12-01T01:00:00Z",
          files: [
            { path: "a", kind: "modified", additions: 3, deletions: 1 },
            { path: "b", kind: "added", additions: 2, deletions: 0 },
          ],
        },
      ] as never,
      latestTurn: {
        turnId: "t2",
        state: "running",
        startedAt: "2026-12-01T02:00:00Z",
        completedAt: null,
      } as never,
    });
    expect(turns).toEqual([
      expect.objectContaining({
        turnId: "t1",
        diffStats: { files: 2, additions: 5, deletions: 1 },
        review: { turnCount: 1, canReviewTurn: true },
      }),
      expect.objectContaining({ turnId: "t2", state: "running" }),
    ]);
    expect(turns[1]).not.toHaveProperty("review");
  });

  it("can't review a turn alone when the previous checkpoint is missing", () => {
    const checkpoint = (turnId: string, checkpointTurnCount: number) => ({
      turnId,
      checkpointTurnCount,
      status: "ready",
      completedAt: "2026-12-01T01:00:00Z",
      files: [],
    });
    const turns = mobileTurnSummaries({
      checkpoints: [checkpoint("t1", 1), checkpoint("t3", 3), checkpoint("t4", 4)] as never,
      latestTurn: null,
    });
    expect(turns.map((turn) => turn.review)).toEqual([
      { turnCount: 1, canReviewTurn: true },
      { turnCount: 3, canReviewTurn: false },
      { turnCount: 4, canReviewTurn: true },
    ]);
  });
});

describe("push payloads", () => {
  it("groups by thread, counts the badge and breaks through Focus for requests", () => {
    const counts = pushCounts([
      shell({}, { pendingApprovalRequestIds: ["r"] }),
      shell({ id: "2", sessionStatus: "running" }),
      shell({ id: "3", settledAt: "x" }, { pendingApprovalRequestIds: ["r"] }),
      shell({ id: "4", workflowRole: "step" }, { planReady: true }),
    ]);
    expect(counts).toEqual({ needsYou: 1, running: 1 });
    const payload = JSON.parse(
      alertPayload({
        title: "F5: Approval needed",
        serverId: "s",
        threadId: "thread-1",
        kind: "approval",
        requestId: "r",
        counts,
      }),
    );
    expect(payload.aps).toMatchObject({
      badge: 1,
      "thread-id": "thread-1",
      "interruption-level": "time-sensitive",
    });
    expect(payload.f5.counts).toEqual(counts);
    const completed = JSON.parse(
      alertPayload({ title: "F5", serverId: "s", threadId: "t", kind: "completed", counts }),
    );
    expect(completed.aps["interruption-level"]).toBeUndefined();
    const large = alertPayload({
      title: "F5",
      body: "x".repeat(4000),
      serverId: "s",
      threadId: "t",
      kind: "completed",
      counts,
    });
    expect(Buffer.byteLength(large)).toBeGreaterThan(MAX_PUSH_PAYLOAD_BYTES);
  });
});

describe("live activities", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("maps thread state to an activity phase", () => {
    expect(activityPhase(shell({ sessionStatus: "running" }))).toBe("working");
    expect(activityPhase(shell({}, { pendingInputRequestIds: ["q"] }))).toBe("input");
    expect(
      activityPhase(shell({ latestTurn: { turnId: "t", state: "completed", completedAt: "x" } })),
    ).toBe("completed");
    // The turn that had finished before following doesn't end the activity.
    expect(
      activityPhase(
        shell({ latestTurn: { turnId: "t", state: "completed", completedAt: "x" } }),
        "t",
      ),
    ).toBeNull();
    const ended = JSON.parse(
      activityPayload({
        phase: "completed",
        startedAt: 10,
        title: null,
        alert: false,
        now: 1_000_000,
      }),
    );
    expect(ended.aps).toMatchObject({ event: "end", "dismissal-date": 1000 + 15 * 60 });
    expect(ended.aps["content-state"].summary).toBeUndefined();
    const quiet = JSON.parse(
      activityPayload({ phase: "approval", startedAt: 10, title: "T", alert: false, now: 0 }),
    );
    expect(quiet.aps.alert).toBeUndefined();
    const long = JSON.parse(
      activityPayload({
        phase: "approval",
        startedAt: 0,
        title: "x".repeat(500),
        alert: true,
        now: 0,
      }),
    );
    expect(long.aps.alert.body).toHaveLength(120);
  });

  function activitiesFixture(
    send: (input: { payload: string; priority: number }) => Promise<{ status: number }>,
    clock: { now: number },
    change: Partial<Parameters<typeof makeLiveActivities>[0]> = {},
  ) {
    const activities = makeLiveActivities({
      client: () => ({ client: { send } as never, baseBundleId: "app" }),
      active: () => true,
      previews: () => false,
      alerts: () => true,
      acceptsBundle: (base, bundle) => bundle === base,
      now: () => clock.now,
      ...change,
    });
    activities.register("device", {
      pushToStartToken: null,
      environment: "sandbox",
      bundleId: "app",
    });
    return activities;
  }

  it("throttles working updates, sends alerts and ends at once, and stops after the end", async () => {
    const send = vi.fn(async (_input: { payload: string; priority: number }) => ({ status: 200 }));
    const clock = { now: 1_000_000 };
    const activities = activitiesFixture(send, clock);
    let now = clock.now;
    const tick = (ms: number) => {
      now += ms;
      clock.now = now;
    };
    expect(activities.follow("device", shell(), "activity", "a".repeat(64))).toBe(true);
    activities.threadChanged(shell({ sessionStatus: "running" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    tick(2000);
    activities.threadChanged(shell({}, { pendingApprovalRequestIds: ["r"] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[1]![0].payload).aps.alert.title).toBe("Approval needed");
    tick(1000);
    activities.threadChanged(shell({ sessionStatus: "running" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    tick(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(3);
    activities.threadChanged(
      shell({ latestTurn: { turnId: "t", state: "completed", completedAt: "x" } }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[3]![0].priority).toBe(10);
    expect(activities.followedCount()).toBe(0);
  });

  it("cancels a queued update when the thread returns to the phase the phone shows", async () => {
    const send = vi.fn(async (_input: { payload: string; priority: number }) => ({ status: 200 }));
    const clock = { now: 1_000_000 };
    const activities = activitiesFixture(send, clock);
    activities.follow("device", shell(), "activity", "a".repeat(64));
    activities.threadChanged(shell({}, { pendingApprovalRequestIds: ["r"] }));
    await vi.advanceTimersByTimeAsync(0);
    clock.now += 1000;
    activities.threadChanged(shell({ sessionStatus: "running" }));
    clock.now += 1000;
    activities.threadChanged(shell({}, { pendingApprovalRequestIds: ["r"] }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps an activity started after a finished turn, and retries an end that failed", async () => {
    const send = vi.fn(async (_input: { payload: string; priority: number }) => ({ status: 503 }));
    const clock = { now: 1_000_000 };
    const activities = activitiesFixture(send, clock);
    const done = shell({ latestTurn: { turnId: "old", state: "completed", completedAt: "x" } });
    activities.follow("device", done, "activity", "a".repeat(64));
    activities.threadChanged(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
    expect(activities.followedCount()).toBe(1);
    activities.threadChanged(
      shell({ latestTurn: { turnId: "new", state: "error", completedAt: "x" } }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(4);
    expect(activities.followedCount()).toBe(0);
  });

  it("keeps an end's retry when the same end is reported again", async () => {
    const send = vi.fn(async (_input: { payload: string; priority: number }) => ({ status: 503 }));
    const clock = { now: 1_000_000 };
    const activities = activitiesFixture(send, clock);
    activities.follow("device", shell(), "activity", "a".repeat(64));
    const failed = shell({ latestTurn: { turnId: "t", state: "error", completedAt: "x" } });
    activities.threadChanged(failed);
    await vi.advanceTimersByTimeAsync(0);
    // A project rename or title change reports the thread again before the retry fires.
    activities.threadChanged(failed);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(4);
    expect(activities.followedCount()).toBe(0);
  });

  it("resends an update the APNs service didn't accept", async () => {
    let status = 503;
    const send = vi.fn(async (_input: { payload: string; priority: number }) => ({ status }));
    const clock = { now: 1_000_000 };
    const activities = activitiesFixture(send, clock);
    activities.follow("device", shell(), "activity", "a".repeat(64));
    const approval = shell({}, { pendingApprovalRequestIds: ["r"] });
    activities.threadChanged(approval);
    await vi.advanceTimersByTimeAsync(0);
    status = 200;
    activities.threadChanged(approval);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    // Once delivered, the same phase isn't sent again.
    activities.threadChanged(approval);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("falls back to the last accepted phase when overlapping updates both fail", async () => {
    const answers: Array<(status: number) => void> = [];
    const send = vi.fn(
      (_input: { payload: string; priority: number }) =>
        new Promise<{ status: number }>((resolve) => answers.push((status) => resolve({ status }))),
    );
    const clock = { now: 1_000_000 };
    const activities = activitiesFixture(send, clock);
    activities.follow("device", shell(), "activity", "a".repeat(64));
    const approval = shell({}, { pendingApprovalRequestIds: ["r"] });
    activities.threadChanged(approval);
    activities.threadChanged(shell({}, { pendingInputRequestIds: ["q"] }));
    expect(send).toHaveBeenCalledTimes(2);
    // The approval fails first, then the input: neither reached the phone.
    answers[0]!(503);
    await vi.advanceTimersByTimeAsync(0);
    answers[1]!(503);
    await vi.advanceTimersByTimeAsync(0);
    activities.threadChanged(approval);
    expect(send).toHaveBeenCalledTimes(3);
    expect(JSON.parse(send.mock.calls[2]![0].payload).aps.alert.title).toBe("Approval needed");
  });

  it("checks the bundle allowlist, the device's alert settings and its activity limit", async () => {
    const send = vi.fn(async (_input: { payload: string; priority: number }) => ({ status: 200 }));
    const clock = { now: 1_000_000 };
    const activities = activitiesFixture(send, clock, { alerts: () => false });
    expect(
      activities.register("other", {
        pushToStartToken: null,
        environment: "sandbox",
        bundleId: "elsewhere",
      }),
    ).toBe(false);
    activities.follow("device", shell(), "activity", "a".repeat(64));
    activities.threadChanged(shell({}, { pendingApprovalRequestIds: ["r"] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(send.mock.calls[0]![0].payload).aps.alert).toBeUndefined();
    for (let index = 1; index < 8; index++)
      expect(
        activities.follow("device", shell({ id: "t" + index }), "a" + index, "b".repeat(64)),
      ).toBe(true);
    expect(activities.follow("device", shell({ id: "t9" }), "a9", "b".repeat(64))).toBe(false);
    activities.threadRemoved("t1");
    expect(activities.followedCount()).toBe(7);
  });

  it("refuses tokens before the device registers or for unknown threads, and forgets a device", () => {
    const activities = makeLiveActivities({
      client: () => null,
      active: () => true,
      previews: () => false,
      alerts: () => true,
      acceptsBundle: () => true,
    });
    expect(activities.follow("device", shell(), "a", "b".repeat(64))).toBe(false);
    activities.register("device", {
      pushToStartToken: null,
      environment: "sandbox",
      bundleId: "app",
    });
    expect(activities.follow("device", undefined, "a", "b".repeat(64))).toBe(false);
    activities.follow("device", shell(), "a", "b".repeat(64));
    activities.clearDevice("device");
    expect(activities.followedCount()).toBe(0);
  });

  it("limits client error reports per device and cuts them by bytes", () => {
    let now = 0;
    const limiter = makeReportLimiter(() => now);
    for (let index = 0; index < 5; index++) expect(limiter.allow("d")).toBe(true);
    expect(limiter.allow("d")).toBe(false);
    expect(limiter.allow("other")).toBe(true);
    now += 10 * 60_000 + 1;
    expect(limiter.allow("d")).toBe(true);
    expect(truncateUtf8("é".repeat(100), 51)).toBe("é".repeat(25));
    expect(truncateUtf8("a😀b", 4)).toBe("a");
    expect(truncateUtf8("a😀b", 5)).toBe("a😀");
    expect(truncateUtf8("short", 100)).toBe("short");
  });
});

describe("host appearance", () => {
  it("resolves the selected theme to hex tokens the phone accepts", () => {
    const appearance = mobileAppearance({ environmentThemes: [], environmentThemeSelection: {} });
    expect(Schema.decodeUnknownSync(mobileResults.getAppearance)(appearance)).toBeTruthy();
    expect(appearance.light.background).toMatch(/^#[0-9a-f]{6}$/);
    const other = mobileAppearance({
      environmentThemes: [],
      environmentThemeSelection: { theme: { value: "f5-ocean", generation: "1" } },
    });
    expect(other.themeId).toBe("f5-ocean");
    expect(other.revision).not.toBe(appearance.revision);
  });
});

describe("new conversation photos", () => {
  const limits = { maxCount: 2, maxImageBytes: 100, maxImagesBytes: 150 };
  const project = {
    id: "project-1",
    workspaceRoot: "/work",
    deletedAt: null,
  } as never;
  const model = { projects: [project], threads: [] } as never;
  const defaults = {
    modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
    runtimeMode: "approval-required",
    interactionMode: "default",
  } as never;
  const upload = (uploadId: string, sizeBytes: number) =>
    ({ uploadId, kind: "image", sizeBytes }) as never;

  function conversations(
    uploads: Record<string, unknown>,
    overrides: Partial<Parameters<typeof makeMobileNewConversations>[0]> = {},
  ) {
    const submit = vi.fn(async () => ({ disposition: "started" }) as never);
    const service = makeMobileNewConversations({
      resolve: async () => defaults,
      ledger: async () => null,
      projected: async () => undefined,
      imageLimits: async () => limits,
      uploadedImages: async (_scope, ids) => ids.map((id) => (uploads[id] as never) ?? null),
      submit,
      ...overrides,
    });
    return { service, submit };
  }

  async function start(
    service: ReturnType<typeof conversations>["service"],
    ids: string[],
    deviceId?: string,
  ) {
    const { revision } = await service.defaults("project-1", model).then((value) => ({
      revision: value.revision,
    }));
    return service.start(
      {
        threadId: "thread-new",
        submissionId: "submission-1",
        messageId: "message-1",
        projectId: "project-1",
        text: "Look at these",
        createdAt: "2026-12-02T10:00:00.000Z",
        defaultsRevision: revision,
        attachments: ids.map((uploadId) => ({
          type: "upload" as const,
          uploadId: uploadId as never,
        })),
      },
      model,
      () => true,
      deviceId,
    );
  }

  it("offers the provider's photo limits with the defaults", async () => {
    const { service } = conversations({});
    expect((await service.defaults("project-1", model)).imageLimits).toEqual(limits);
  });

  it("starts with uploaded photos scoped to the phone and the new thread", async () => {
    const { service, submit } = conversations({ a: upload("a", 60), b: upload("b", 80) });
    await expect(start(service, ["a", "b"], "device-1")).resolves.toEqual({
      disposition: "started",
    });
    const [command, , , , scope] = submit.mock.calls[0]! as unknown as [
      { command: { message: { attachments: unknown[] } } },
      unknown,
      unknown,
      unknown,
      string,
    ];
    expect(command.command.message.attachments).toHaveLength(2);
    expect(scope).toBe(mobileAttachmentScope("device-1", "thread-new" as never));
  });

  it("rejects photos over the limits, missing uploads, or without a device", async () => {
    const { service, submit } = conversations({ a: upload("a", 90), b: upload("b", 90) });
    await expect(start(service, ["a", "b"], "device-1")).resolves.toMatchObject({
      reason: "image-limit",
    });
    await expect(start(service, ["a", "missing"], "device-1")).resolves.toMatchObject({
      reason: "image-unavailable",
    });
    await expect(start(service, ["a"])).resolves.toMatchObject({ reason: "image-limit" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("replays a retry whose uploads the first request already used", async () => {
    let record: unknown = null;
    const { service, submit } = conversations(
      {},
      {
        // The first request records its start while this retry is checking uploads.
        ledger: vi.fn(async () => record as never),
        uploadedImages: async (_scope, ids) => {
          record = {
            threadId: "thread-new",
            messageId: "message-1",
            requestHash: lastHash,
            disposition: "started",
          };
          return ids.map(() => null);
        },
      },
    );
    let lastHash = "";
    const { revision } = await service.defaults("project-1", model);
    const body = {
      threadId: "thread-new",
      submissionId: "submission-1",
      messageId: "message-1",
      projectId: "project-1",
      text: "Look at these",
      createdAt: "2026-12-02T10:00:00.000Z",
      defaultsRevision: revision,
      attachments: [{ type: "upload" as const, uploadId: "a" as never }],
    };
    lastHash = canonicalJsonHash({ mobileNewConversation: body });
    await expect(service.start(body, model, () => true, "device-1")).resolves.toEqual({
      disposition: "started",
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it("doesn't take a projected message as proof that its photos were sent", async () => {
    const { service } = conversations(
      { a: upload("a", 60) },
      { projected: async () => "Look at these" },
    );
    await expect(start(service, ["a"], "device-1")).resolves.toMatchObject({
      reason: "id-conflict",
    });
  });

  it("leaves photo limits out when the provider lookup fails", async () => {
    const { service } = conversations(
      {},
      {
        imageLimits: async () => {
          throw new Error("registry unavailable");
        },
      },
    );
    const offered = await service.defaults("project-1", model);
    expect(offered).not.toHaveProperty("imageLimits");
    expect(offered.revision).toEqual(expect.any(String));
  });
});
