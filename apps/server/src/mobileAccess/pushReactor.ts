import { createHmac } from "node:crypto";
import type { NextTurnQueueHoldPlacement, OrchestrationEvent } from "@t3tools/contracts";
import {
  MobileNotificationPrefs,
  type MobileShell,
  type MobileThreadShell,
} from "@t3tools/contracts/mobile/v1";
import { Effect, Schema } from "effect";
import type { makeApnsClient } from "./apnsClient.ts";
import type { makeMobileDeviceStore, MobileDevice } from "./deviceStore.ts";
import type { MobilePeer } from "./listener.ts";
import { mobileEventAffectsShell } from "./mobileApi.ts";

type Shell = typeof MobileThreadShell.Type;
type Kind = Exclude<keyof MobileNotificationPrefs, "previews" | "requestDetails">;
type Push =
  | { threadId: string; kind: Exclude<Kind, "queue">; identity: string }
  | { threadId: string; kind: "queue"; identity: string; placement: NextTurnQueueHoldPlacement };
type Store = Effect.Success<typeof makeMobileDeviceStore>;
type Client = ReturnType<typeof makeApnsClient>;
const RETRY_MS = [1000, 5000, 30_000];
const FAILURE_DEDUPE_MS = 60_000;
const MAX_RECENT_FAILURE_PUSHES = 4_096;

export const defaultNotificationPrefs: MobileNotificationPrefs = {
  requestDetails: false,
  approval: true,
  input: true,
  failed: true,
  "plan-ready": true,
  completed: false,
  queue: true,
  previews: false,
};
const titleByKind: Record<Kind, string> = {
  approval: "Approval needed",
  input: "Answer needed",
  failed: "Turn failed",
  "plan-ready": "Plan ready",
  completed: "Turn completed",
  queue: "Next turns paused",
};

export function deviceNotificationPrefs(device: MobileDevice): MobileNotificationPrefs {
  if (!device.notify_json) return defaultNotificationPrefs;
  try {
    return {
      ...defaultNotificationPrefs,
      ...Schema.decodeUnknownSync(MobileNotificationPrefs)(JSON.parse(device.notify_json)),
    };
  } catch {
    return defaultNotificationPrefs;
  }
}

function visible(thread: Shell) {
  return (
    !thread.isSideChat &&
    !thread.archivedAt &&
    !thread.settledAt &&
    (!thread.snoozedUntil || Date.parse(thread.snoozedUntil) <= Date.now())
  );
}

function notifications(thread: Shell): Push[] {
  const { attention, id } = thread;
  const make = (kind: Exclude<Kind, "queue">, identity: string): Push => ({
    threadId: id,
    kind,
    identity,
  });
  return [
    ...attention.pendingApprovalRequestIds.map((request) => make("approval", request)),
    ...attention.pendingInputRequestIds.map((request) => make("input", request)),
    ...(!thread.workflowRole && attention.latestFailedTurnId
      ? [make("failed", attention.latestFailedTurnId)]
      : []),
    ...(!thread.workflowRole && attention.planReady && thread.latestTurn
      ? [make("plan-ready", thread.latestTurn.turnId)]
      : []),
    ...(!thread.workflowRole && attention.latestCompletedTurnId
      ? [make("completed", attention.latestCompletedTurnId)]
      : []),
  ];
}

/** A decision the thread waits on, as the phone's Inbox counts it. */
function needsDecision(thread: Shell) {
  const { pendingApprovalRequestIds, pendingInputRequestIds, planReady, latestFailedTurnId } =
    thread.attention;
  return (
    pendingApprovalRequestIds.length > 0 ||
    pendingInputRequestIds.length > 0 ||
    (!thread.workflowRole && (planReady || latestFailedTurnId !== null))
  );
}

/** The phone's Inbox counts, for the app badge and widgets updated from a push. */
export function pushCounts(threads: Iterable<Shell>) {
  let needsYou = 0;
  let running = 0;
  for (const thread of threads) {
    if (!visible(thread)) continue;
    if (needsDecision(thread)) needsYou++;
    else if (thread.sessionStatus === "running" || thread.sessionStatus === "connecting") running++;
  }
  return { needsYou, running };
}

export const MAX_PUSH_PAYLOAD_BYTES = 3500;

/** The APNs body for one alert. Grouped per thread; requests break through Focus. */
export function alertPayload(input: {
  title: string;
  body?: string;
  subtitle?: string;
  category?: string;
  serverId: string;
  threadId: string;
  kind: Kind;
  requestId?: string;
  counts: { needsYou: number; running: number };
}) {
  const urgent = input.kind === "approval" || input.kind === "input";
  return JSON.stringify({
    aps: {
      alert: {
        title: input.title,
        ...(input.body !== undefined && { body: input.body }),
        ...(input.subtitle !== undefined && { subtitle: input.subtitle }),
      },
      sound: "default",
      badge: input.counts.needsYou,
      "thread-id": input.threadId,
      ...(urgent && { "interruption-level": "time-sensitive" }),
      // Lets the Notification Service Extension refresh widgets before the alert shows.
      "mutable-content": 1,
      ...(input.category && { category: input.category }),
    },
    f5: {
      serverId: input.serverId,
      threadId: input.threadId,
      kind: input.kind,
      ...(input.requestId !== undefined && { requestId: input.requestId }),
      counts: input.counts,
    },
  });
}

/** A badge-only APNs body: no alert, sound or banner. */
export function badgePayload(serverId: string, counts: { needsYou: number; running: number }) {
  return JSON.stringify({ aps: { badge: counts.needsYou }, f5: { serverId, counts } });
}

export function acceptsPushBundle(base: string, bundle: string) {
  return base.length > 0 && (bundle === base || bundle === base + ".dev");
}

export function makeMobilePushReactor(options: {
  serverId: () => string;
  readShell: (ids?: readonly string[]) => Promise<typeof MobileShell.Type>;
  notificationAction: (
    threadId: string,
    kind: "approval" | "input",
    requestId: string,
  ) => Promise<{ category: string; preview: string } | "missing" | undefined>;
  store: Pick<Store, "active" | "devices" | "clearPush">;
  client: () => { client: Client; baseBundleId: string } | null;
  isQueueHoldCurrent: (placement: NextTurnQueueHoldPlacement) => Promise<boolean>;
  /** Every changed thread after the first full read, for Live Activity updates. */
  onThread?: (thread: Shell) => void;
  /** A thread the shell no longer returns: deleted, or no longer visible to phones. */
  onThreadRemoved?: (threadId: string) => void;
}) {
  const dirty = new Set<string>();
  const previous = new Map<string, Shell>();
  const projects = new Map<string, string>();
  const leases = new Map<MobilePeer, { threadId: string; expiresAt: number }>();
  const observedPeers = new WeakSet<MobilePeer>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const recentFailurePushes = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  let generation = 0;
  let enabled = false;
  let seeded = false;
  let lastCounts: { needsYou: number; running: number } | undefined;
  let projectsDirty = false;

  function schedule(delay: number) {
    if (timer || inFlight || !enabled) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, delay);
  }

  function viewing(device: MobileDevice, threadId: string) {
    const now = Date.now();
    for (const [peer, lease] of leases) {
      if (lease.expiresAt <= now) leases.delete(peer);
      else if (peer.device === device && lease.threadId === threadId) return true;
    }
    return false;
  }

  /** A silent badge and widget-count update, for counts that went down without an alert. */
  async function deliverBadge(device: MobileDevice, counts: { needsYou: number; running: number }) {
    const config = options.client();
    const token = device.push_token;
    const environment = device.push_environment;
    if (
      !config ||
      !enabled ||
      !token ||
      !options.store.active(device) ||
      !acceptsPushBundle(config.baseBundleId, device.bundle_id) ||
      (environment !== "sandbox" && environment !== "production")
    )
      return;
    await config.client
      .send({
        environment,
        token,
        bundleId: device.bundle_id,
        collapseId: "f5-badge",
        priority: 5,
        payload: badgePayload(options.serverId(), counts),
      })
      .catch(() => {});
  }

  async function deliver(
    device: MobileDevice,
    push: Push,
    thread: Shell,
    attempt = 0,
    originalToken = device.push_token,
    originalGeneration = generation,
  ): Promise<void> {
    if (
      !enabled ||
      generation !== originalGeneration ||
      !options.store.active(device) ||
      !originalToken ||
      device.push_token !== originalToken
    )
      return;
    if (attempt > 0) {
      const current = (await options.readShell([push.threadId])).threads[0];
      if (
        !current ||
        !visible(current) ||
        (push.kind !== "queue" &&
          !notifications(current).some(
            (currentPush) =>
              currentPush.kind === push.kind && currentPush.identity === push.identity,
          ))
      )
        return;
      thread = current;
    }
    if (push.kind === "queue" && !(await options.isQueueHoldCurrent(push.placement))) return;
    const now = Date.now();
    if (viewing(device, push.threadId)) return;
    const config = options.client();
    const environment = device.push_environment;
    const preference = deviceNotificationPrefs(device);
    if (
      !config ||
      !enabled ||
      generation !== originalGeneration ||
      !options.store.active(device) ||
      device.push_token !== originalToken ||
      !preference[push.kind] ||
      !acceptsPushBundle(config.baseBundleId, device.bundle_id) ||
      (environment !== "sandbox" && environment !== "production")
    )
      return;
    // Both events can arrive first. Coalesce only when an alert is actually
    // attempted, so an already-failed thread can still notify for a new hold.
    const failedTurnId =
      push.kind === "failed"
        ? push.identity
        : push.kind === "queue" && push.placement.reasonCode === "turn_failed" && preference.failed
          ? notifications(thread).find((entry) => entry.kind === "failed")?.identity
          : undefined;
    if (attempt === 0 && failedTurnId !== undefined) {
      const key = JSON.stringify([device.device_id, push.threadId, failedTurnId]);
      if ((recentFailurePushes.get(key) ?? 0) > now) return;
      recentFailurePushes.delete(key);
      if (recentFailurePushes.size >= MAX_RECENT_FAILURE_PUSHES)
        recentFailurePushes.delete(recentFailurePushes.keys().next().value!);
      recentFailurePushes.set(key, now + FAILURE_DEDUPE_MS);
    }
    const projectName = thread.projectId ? projects.get(thread.projectId) : undefined;
    const preview = [projectName, thread.title].filter(Boolean).join(" · ").slice(0, 120);
    const candidate =
      push.kind === "approval" || push.kind === "input"
        ? await options
            .notificationAction(push.threadId, push.kind, push.identity)
            .catch(() => undefined)
        : undefined;
    if (candidate === "missing") return;
    const action = preference.requestDetails ? candidate : undefined;
    const currentPrefs = deviceNotificationPrefs(device);
    if (
      !enabled ||
      generation !== originalGeneration ||
      !options.store.active(device) ||
      device.push_token !== originalToken ||
      currentPrefs[push.kind] !== true ||
      viewing(device, push.threadId) ||
      preference.previews !== currentPrefs.previews ||
      preference.requestDetails !== currentPrefs.requestDetails
    )
      return;
    const collapseId = createHmac("sha256", device.token_hash)
      .update(JSON.stringify({ threadId: push.threadId, kind: push.kind, identity: push.identity }))
      .digest("base64url")
      .slice(0, 32);
    const payload = alertPayload({
      title: "F5: " + titleByKind[push.kind],
      ...(action
        ? { body: action.preview, ...(preference.previews ? { subtitle: preview } : {}) }
        : preference.previews
          ? { body: preview }
          : {}),
      ...(action && { category: action.category }),
      serverId: options.serverId(),
      threadId: push.threadId,
      kind: push.kind,
      ...(push.kind === "approval" || push.kind === "input" ? { requestId: push.identity } : {}),
      counts: pushCounts(previous.values()),
    });
    if (Buffer.byteLength(payload) > MAX_PUSH_PAYLOAD_BYTES) return;
    const response = await config.client
      .send({
        environment,
        token: originalToken,
        bundleId: device.bundle_id,
        collapseId,
        priority: push.kind === "approval" || push.kind === "input" ? 10 : 5,
        payload,
      })
      .catch(() => ({ status: 0, reason: undefined }));
    if (response.status === 410 || response.reason === "BadDeviceToken") {
      await Effect.runPromise(options.store.clearPush(device, originalToken));
      return;
    }
    const wait = RETRY_MS[attempt];
    if (
      wait === undefined ||
      (response.status !== 429 && response.status !== 0 && response.status < 500)
    )
      return;
    if (!enabled || generation !== originalGeneration || !options.store.active(device)) return;
    const id = device.device_id + ":" + collapseId;
    if (retries.has(id)) return;
    retries.set(
      id,
      setTimeout(() => {
        retries.delete(id);
        void deliver(device, push, thread, attempt + 1, originalToken, originalGeneration).catch(
          () => {},
        );
      }, wait),
    );
  }

  async function flush() {
    inFlight = true;
    const currentGeneration = generation;
    const ids = [...dirty];
    dirty.clear();
    const full = !seeded || projectsDirty;
    projectsDirty = false;
    let failed = false;
    try {
      const snapshot = await options.readShell(full ? undefined : ids);
      if (!enabled || currentGeneration !== generation) return;
      if (full) {
        projects.clear();
        for (const { id, name } of snapshot.projects) projects.set(id, name);
      }
      // Update every thread before delivering, so each alert's badge counts the whole batch.
      const returned = new Set<string>();
      const changed: { thread: Shell; was: Shell | undefined }[] = [];
      for (const thread of snapshot.threads) {
        returned.add(thread.id);
        changed.push({ thread, was: previous.get(thread.id) });
        previous.set(thread.id, thread);
      }
      for (const id of full ? previous.keys() : ids)
        if (!returned.has(id)) {
          if (previous.delete(id) && seeded) options.onThreadRemoved?.(id);
        }
      const before = lastCounts;
      lastCounts = pushCounts(previous.values());
      for (const { thread, was } of changed) {
        if (seeded) options.onThread?.(thread);
        if (!seeded || !visible(thread) || was?.archivedAt) continue;
        const known = new Set(was ? notifications(was).map((push) => JSON.stringify(push)) : []);
        for (const push of notifications(thread)) {
          if (known.has(JSON.stringify(push))) continue;
          for (const device of options.store.devices())
            void deliver(device, push, thread).catch(() => {});
        }
      }
      // A lower count goes out even alongside alerts: a device may suppress every alert (its
      // preferences, or it's viewing the thread), and only this push brings its badge down. A
      // device that did get an alert just receives the same counts twice.
      if (seeded && before && lastCounts.needsYou < before.needsYou)
        for (const device of options.store.devices())
          void deliverBadge(device, lastCounts).catch(() => {});
      seeded = true;
    } catch {
      if (currentGeneration === generation) {
        for (const id of ids) dirty.add(id);
        projectsDirty ||= full;
        failed = true;
      }
    } finally {
      inFlight = false;
      if (!seeded || dirty.size || projectsDirty) schedule(failed ? 1000 : 250);
    }
  }

  return {
    enabled(next: boolean) {
      if (enabled === next) return;
      enabled = next;
      generation++;
      if (enabled) {
        schedule(0);
      } else {
        clearTimeout(timer);
        timer = undefined;
        for (const retry of retries.values()) clearTimeout(retry);
        retries.clear();
        recentFailurePushes.clear();
        previous.clear();
        projects.clear();
        leases.clear();
        dirty.clear();
        seeded = false;
        projectsDirty = false;
      }
    },
    event(event: OrchestrationEvent) {
      if (!enabled || !mobileEventAffectsShell(event)) return;
      if (event.aggregateKind === "project") projectsDirty = true;
      else dirty.add(event.aggregateId);
      schedule(250);
    },
    async queueHold(placement: NextTurnQueueHoldPlacement) {
      if (!enabled) return;
      const { threadId, id, at } = placement;
      const currentGeneration = generation;
      const thread = (await options.readShell([threadId])).threads.find(
        (entry) => entry.id === threadId,
      );
      if (!enabled || generation !== currentGeneration || !thread || !visible(thread)) return;
      for (const device of options.store.devices())
        void deliver(
          device,
          { threadId, kind: "queue", identity: `${id}:${at}`, placement },
          thread,
        ).catch(() => {});
    },
    presence(peer: MobilePeer, foreground: boolean, viewingThreadId: string | null) {
      if (!foreground || !viewingThreadId) {
        leases.delete(peer);
        return;
      }
      if (!observedPeers.has(peer)) {
        observedPeers.add(peer);
        peer.onClose(() => leases.delete(peer));
      }
      leases.set(peer, { threadId: viewingThreadId, expiresAt: Date.now() + 15_000 });
    },
  };
}
