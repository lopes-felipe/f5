import type { MobileThreadShell } from "@t3tools/contracts/mobile/v1";
import type { makeApnsClient } from "./apnsClient.ts";

type Shell = typeof MobileThreadShell.Type;
type Client = ReturnType<typeof makeApnsClient>;
type Environment = "sandbox" | "production";

export type ActivityPhase = "working" | "approval" | "input" | "completed" | "failed";
export const LIVE_ACTIVITY_UPDATE_MS = 10_000;
export const LIVE_ACTIVITY_DISMISS_SECONDS = 15 * 60;
/** Activities one phone may follow at a time. iOS itself caps running activities lower. */
export const MAX_FOLLOWED_PER_DEVICE = 8;
/** Waits before resending an end the APNs service didn't accept. */
export const LIVE_ACTIVITY_END_RETRY_MS = [2_000, 10_000, 30_000];
const MAX_LIVE_ACTIVITY_PAYLOAD_BYTES = 4096;
const SUMMARY_CHARS = 120;

const isEnd = (phase: ActivityPhase) => phase === "completed" || phase === "failed";
const isRequest = (phase: ActivityPhase) => phase === "approval" || phase === "input";

/**
 * What a followed thread's Live Activity shows, or null while it has nothing to show. A turn that
 * had already finished when the phone started following (`baselineTurnId`) doesn't end it.
 */
export function activityPhase(thread: Shell, baselineTurnId?: string | null): ActivityPhase | null {
  if (thread.attention.pendingApprovalRequestIds.length) return "approval";
  if (thread.attention.pendingInputRequestIds.length) return "input";
  if (thread.sessionStatus === "running" || thread.sessionStatus === "connecting") return "working";
  if (baselineTurnId && thread.latestTurn?.turnId === baselineTurnId) return null;
  if (thread.latestTurn?.state === "completed") return "completed";
  if (thread.latestTurn?.state === "error" || thread.latestTurn?.state === "interrupted")
    return "failed";
  return null;
}

/**
 * The ActivityKit push body. `startedAt` is Unix seconds; the widget renders the elapsed time.
 * `alert` only rings the phone when its notification settings allow that request kind.
 */
export function activityPayload(input: {
  phase: ActivityPhase;
  startedAt: number;
  title: string | null;
  alert: boolean;
  now: number;
}) {
  const ended = isEnd(input.phase);
  const seconds = Math.floor(input.now / 1000);
  const build = (title: string | null) =>
    JSON.stringify({
      aps: {
        timestamp: seconds,
        event: ended ? "end" : "update",
        "content-state": {
          state: input.phase,
          startedAt: input.startedAt,
          toolCount: 0,
          ...(title !== null && { summary: title }),
        },
        ...(ended && { "dismissal-date": seconds + LIVE_ACTIVITY_DISMISS_SECONDS }),
        ...(input.alert &&
          isRequest(input.phase) && {
            alert: {
              title: input.phase === "approval" ? "Approval needed" : "Answer needed",
              body: title ?? "Open F5 to respond.",
            },
          }),
      },
    });
  const title = input.title === null ? null : input.title.slice(0, SUMMARY_CHARS);
  const payload = build(title);
  // Long titles in other scripts can still outgrow the limit; drop the text before the update.
  return Buffer.byteLength(payload) <= MAX_LIVE_ACTIVITY_PAYLOAD_BYTES ? payload : build(null);
}

interface Followed {
  readonly deviceId: string;
  readonly threadId: string;
  readonly activityId: string;
  readonly token: string;
  readonly environment: Environment;
  readonly bundleId: string;
  /** The turn that had already finished when following began, which mustn't end the activity. */
  readonly baselineTurnId: string | null;
  startedAt: number;
  /** The phase last sent, whether or not the APNs service has answered yet. */
  lastPhase: ActivityPhase | null;
  /** The newest phase the APNs service accepted, which a failed send falls back to. */
  acceptedPhase: ActivityPhase | null;
  acceptedSeq: number;
  /** Numbers each send, so overlapping answers resolve to the newest one. */
  sentSeq: number;
  /** The phase waiting behind the throttle, if any. */
  pendingPhase: ActivityPhase | null;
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
  /** Whether the device's notification settings allow alerts for approvals or questions. */
  alerts: (deviceId: string, phase: "approval" | "input") => boolean;
  /** The same bundle allowlist regular pushes use. */
  acceptsBundle: (baseBundleId: string, bundleId: string) => boolean;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const devices = new Map<
    string,
    { pushToStartToken: string | null; environment: Environment; bundleId: string }
  >();
  const followed = new Map<string, Followed>();
  const byThread = new Map<string, Set<string>>();
  const key = (deviceId: string, activityId: string) => deviceId + "\u0000" + activityId;

  function drop(entry: Followed) {
    clearTimeout(entry.pending);
    entry.pending = undefined;
    const id = key(entry.deviceId, entry.activityId);
    // An in-flight send for a replaced registration mustn't remove the newer one.
    if (followed.get(id) !== entry) return;
    followed.delete(id);
    const keys = byThread.get(entry.threadId);
    keys?.delete(id);
    if (keys?.size === 0) byThread.delete(entry.threadId);
  }

  async function send(entry: Followed, thread: Shell, phase: ActivityPhase, attempt = 0) {
    if (followed.get(key(entry.deviceId, entry.activityId)) !== entry) return;
    const config = options.client();
    if (!config) return;
    if (
      !options.active(entry.deviceId) ||
      !options.acceptsBundle(config.baseBundleId, entry.bundleId)
    ) {
      drop(entry);
      return;
    }
    const seq = ++entry.sentSeq;
    entry.lastSentAt = now();
    entry.lastPhase = phase;
    entry.pendingPhase = null;
    const payload = activityPayload({
      phase,
      startedAt: entry.startedAt,
      title: options.previews(entry.deviceId) ? thread.title : null,
      alert: isRequest(phase) && options.alerts(entry.deviceId, phase as "approval" | "input"),
      now: now(),
    });
    const response = await config.client
      .send({
        environment: entry.environment,
        token: entry.token,
        bundleId: entry.bundleId,
        priority: phase === "working" ? 5 : 10,
        payload,
        pushType: "liveactivity",
      })
      .catch(() => ({ status: 0, reason: undefined }));
    if (response.status === 410 || response.reason === "BadDeviceToken") {
      drop(entry);
      return;
    }
    const retryable = response.status === 0 || response.status === 429 || response.status >= 500;
    if (!isEnd(phase)) {
      if (response.status >= 200 && response.status < 300 && seq > entry.acceptedSeq) {
        entry.acceptedPhase = phase;
        entry.acceptedSeq = seq;
      }
      // The phone never saw it: fall back to what it last accepted, so the next thread change
      // sends it again. An older send failing while a newer one is in flight leaves that to it.
      if (
        retryable &&
        seq === entry.sentSeq &&
        followed.get(key(entry.deviceId, entry.activityId)) === entry
      )
        entry.lastPhase = entry.acceptedPhase;
      return;
    }
    const wait = LIVE_ACTIVITY_END_RETRY_MS[attempt];
    // An end that didn't land would leave the activity on "working" until iOS expires it.
    if (
      retryable &&
      wait !== undefined &&
      followed.get(key(entry.deviceId, entry.activityId)) === entry
    ) {
      entry.pending = setTimeout(() => {
        entry.pending = undefined;
        void send(entry, thread, phase, attempt + 1);
      }, wait);
      return;
    }
    drop(entry);
  }

  function update(entry: Followed, thread: Shell) {
    const phase = activityPhase(thread, entry.baselineTurnId);
    if (!phase) return;
    if (phase === entry.lastPhase) {
      // Back to what the phone shows: whatever was queued behind the throttle is now wrong. An
      // end's retry has no queued phase and keeps running.
      if (entry.pendingPhase !== null) {
        clearTimeout(entry.pending);
        entry.pending = undefined;
        entry.pendingPhase = null;
      }
      return;
    }
    if (phase === entry.pendingPhase) return;
    if (phase === "working" && entry.lastPhase === null) entry.startedAt = Math.floor(now() / 1000);
    const wait = entry.lastSentAt + LIVE_ACTIVITY_UPDATE_MS - now();
    clearTimeout(entry.pending);
    entry.pending = undefined;
    entry.pendingPhase = null;
    if (phase !== "working" || wait <= 0) {
      void send(entry, thread, phase);
      return;
    }
    entry.pendingPhase = phase;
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
      const config = options.client();
      if (config && !options.acceptsBundle(config.baseBundleId, body.bundleId)) return false;
      devices.set(deviceId, body);
      return true;
    },
    /**
     * Starts updating an activity. `thread` is the thread's current shell; an unknown thread or a
     * device at its limit is refused.
     */
    follow(
      deviceId: string,
      thread: Shell | undefined,
      activityId: string,
      token: string,
    ): boolean {
      const device = devices.get(deviceId);
      if (!device || !thread) return false;
      const id = key(deviceId, activityId);
      const existing = followed.get(id);
      if (existing) drop(existing);
      let count = 0;
      for (const entry of followed.values()) if (entry.deviceId === deviceId) count++;
      if (count >= MAX_FOLLOWED_PER_DEVICE) return false;
      const running = thread.sessionStatus === "running" || thread.sessionStatus === "connecting";
      const entry: Followed = {
        deviceId,
        threadId: thread.id,
        activityId,
        token,
        environment: device.environment,
        bundleId: device.bundleId,
        baselineTurnId: running ? null : (thread.latestTurn?.turnId ?? null),
        startedAt: Math.floor(now() / 1000),
        lastPhase: null,
        acceptedPhase: null,
        acceptedSeq: 0,
        sentSeq: 0,
        pendingPhase: null,
        lastSentAt: 0,
        pending: undefined,
      };
      followed.set(id, entry);
      const keys = byThread.get(thread.id) ?? new Set<string>();
      keys.add(id);
      byThread.set(thread.id, keys);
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
      for (const id of byThread.get(thread.id) ?? []) {
        const entry = followed.get(id);
        if (entry) update(entry, thread);
      }
    },
    /** Drops activities for a thread that no longer exists. */
    threadRemoved(threadId: string) {
      for (const id of byThread.get(threadId) ?? []) {
        const entry = followed.get(id);
        if (entry) drop(entry);
      }
    },
    clear() {
      for (const entry of followed.values()) drop(entry);
      devices.clear();
    },
    followedCount: () => followed.size,
  };
}
