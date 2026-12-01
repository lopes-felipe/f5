import type { MobileThreadShell } from "@t3tools/contracts/mobile/v1";
import type { makeApnsClient } from "./apnsClient.ts";

type Shell = typeof MobileThreadShell.Type;
type Client = ReturnType<typeof makeApnsClient>;
type Environment = "sandbox" | "production";

export type ActivityPhase = "working" | "approval" | "input" | "completed" | "failed";
export const LIVE_ACTIVITY_UPDATE_MS = 10_000;
export const LIVE_ACTIVITY_DISMISS_SECONDS = 15 * 60;

/** What a followed thread's Live Activity shows, or null while it has nothing to show. */
export function activityPhase(thread: Shell): ActivityPhase | null {
  if (thread.attention.pendingApprovalRequestIds.length) return "approval";
  if (thread.attention.pendingInputRequestIds.length) return "input";
  if (thread.sessionStatus === "running" || thread.sessionStatus === "connecting") return "working";
  if (thread.latestTurn?.state === "completed") return "completed";
  if (thread.latestTurn?.state === "error" || thread.latestTurn?.state === "interrupted")
    return "failed";
  return null;
}

/** The ActivityKit push body. `startedAt` is Unix seconds; the widget renders the elapsed time. */
export function activityPayload(input: {
  phase: ActivityPhase;
  startedAt: number;
  title: string | null;
  now: number;
}) {
  const ended = input.phase === "completed" || input.phase === "failed";
  const seconds = Math.floor(input.now / 1000);
  return JSON.stringify({
    aps: {
      timestamp: seconds,
      event: ended ? "end" : "update",
      "content-state": {
        state: input.phase,
        startedAt: input.startedAt,
        toolCount: 0,
        ...(input.title !== null && { summary: input.title.slice(0, 120) }),
      },
      ...(ended && { "dismissal-date": seconds + LIVE_ACTIVITY_DISMISS_SECONDS }),
      ...((input.phase === "approval" || input.phase === "input") && {
        alert: {
          title: input.phase === "approval" ? "Approval needed" : "Answer needed",
          body: input.title ?? "Open F5 to respond.",
        },
      }),
    },
  });
}

interface Followed {
  readonly deviceId: string;
  readonly threadId: string;
  readonly activityId: string;
  readonly token: string;
  readonly environment: Environment;
  readonly bundleId: string;
  startedAt: number;
  lastPhase: ActivityPhase | null;
  lastSentAt: number;
  pending: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Live Activities the phones follow. Tokens live in memory: the app registers them again each
 * time it connects, and a host restart only costs updates until then. Updates are throttled per
 * activity; ends and request alerts go out at once.
 */
export function makeLiveActivities(options: {
  client: () => { client: Client; baseBundleId: string } | null;
  /** False once a device is revoked; its activities stop updating. */
  active: (deviceId: string) => boolean;
  previews: (deviceId: string) => boolean;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const devices = new Map<
    string,
    { pushToStartToken: string | null; environment: Environment; bundleId: string }
  >();
  const followed = new Map<string, Followed>();
  const key = (deviceId: string, activityId: string) => deviceId + "\u0000" + activityId;

  function drop(entry: Followed) {
    clearTimeout(entry.pending);
    followed.delete(key(entry.deviceId, entry.activityId));
  }

  async function send(entry: Followed, thread: Shell, phase: ActivityPhase) {
    const config = options.client();
    if (!config) return;
    if (!options.active(entry.deviceId)) {
      drop(entry);
      return;
    }
    entry.lastSentAt = now();
    entry.lastPhase = phase;
    const payload = activityPayload({
      phase,
      startedAt: entry.startedAt,
      title: options.previews(entry.deviceId) ? thread.title : null,
      now: now(),
    });
    const response = await config.client
      .send({
        environment: entry.environment,
        token: entry.token,
        bundleId: entry.bundleId,
        priority: phase === "approval" || phase === "input" || phase === "completed" ? 10 : 5,
        payload,
        pushType: "liveactivity",
      })
      .catch(() => ({ status: 0, reason: undefined }));
    if (response.status === 410 || response.reason === "BadDeviceToken") drop(entry);
    else if (phase === "completed" || phase === "failed") drop(entry);
  }

  function update(entry: Followed, thread: Shell) {
    const phase = activityPhase(thread);
    if (!phase || phase === entry.lastPhase) return;
    if (phase === "working" && entry.lastPhase === null) entry.startedAt = Math.floor(now() / 1000);
    const urgent = phase !== "working";
    const wait = entry.lastSentAt + LIVE_ACTIVITY_UPDATE_MS - now();
    clearTimeout(entry.pending);
    entry.pending = undefined;
    if (urgent || wait <= 0) {
      void send(entry, thread, phase);
      return;
    }
    entry.pending = setTimeout(() => {
      entry.pending = undefined;
      void send(entry, thread, phase);
    }, wait);
  }

  return {
    register(
      deviceId: string,
      body: { pushToStartToken: string | null; environment: Environment; bundleId: string },
    ) {
      devices.set(deviceId, body);
    },
    follow(deviceId: string, threadId: string, activityId: string, token: string) {
      const device = devices.get(deviceId);
      if (!device) return false;
      const existing = followed.get(key(deviceId, activityId));
      if (existing) drop(existing);
      followed.set(key(deviceId, activityId), {
        deviceId,
        threadId,
        activityId,
        token,
        environment: device.environment,
        bundleId: device.bundleId,
        startedAt: Math.floor(now() / 1000),
        lastPhase: null,
        lastSentAt: 0,
        pending: undefined,
      });
      return true;
    },
    end(deviceId: string, activityId: string) {
      const entry = followed.get(key(deviceId, activityId));
      if (entry) drop(entry);
    },
    /** Forgets a device's tokens when it unregisters or its access is revoked. */
    clearDevice(deviceId: string) {
      devices.delete(deviceId);
      for (const entry of followed.values()) if (entry.deviceId === deviceId) drop(entry);
    },
    threadChanged(thread: Shell) {
      for (const entry of followed.values())
        if (entry.threadId === thread.id) update(entry, thread);
    },
    clear() {
      for (const entry of followed.values()) drop(entry);
      devices.clear();
    },
    followedCount: () => followed.size,
  };
}
