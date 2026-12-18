import {
  AGENTS_WS_CHANNELS,
  AGENT_BRIDGE_WS_CHANNELS,
  PR_HUB_WS_CHANNELS,
  WsPush,
  WS_CHANNELS,
  type WsPushChannel,
  type WsPushData,
  type WsPushEnvelopeBase,
} from "@t3tools/contracts";
import { Deferred, Effect, Metric, Queue, Ref, Schema } from "effect";
import type { Scope } from "effect";
import type { WebSocket } from "ws";

import {
  wsSlowClientClosesTotal,
  wsCoalescedPushesReplacedTotal,
  wsPushFrameBytes,
  wsPushQueueDepth,
} from "../observability/Metrics.ts";
import { WEB_SOCKET_MAX_PAYLOAD_BYTES } from "./webSocketTransport.ts";

type PushTarget =
  | { readonly kind: "all" }
  | { readonly kind: "client"; readonly client: WebSocket };

interface PushJob<C extends WsPushChannel = WsPushChannel> {
  readonly channel: C;
  readonly data: WsPushData<C>;
  readonly target: PushTarget;
  readonly delivered: Deferred.Deferred<boolean> | null;
}

type PushQueueEntry =
  | { readonly kind: "job"; readonly job: PushJob }
  | { readonly kind: "coalesced"; readonly key: string };

const DEFAULT_PUSH_QUEUE_CAPACITY = 2_048;
const DEFAULT_MAX_CLIENT_OUTSTANDING_FRAMES = 2_000;
const DEFAULT_MAX_CLIENT_BUFFERED_BYTES = 4 * 1024 * 1024;
const SLOW_CLIENT_CLOSE_CODE = 1013;
const SLOW_CLIENT_CLOSE_REASON = "Client fell behind; reconnecting to resynchronize.";
// The transport may only report progress once a large write finishes.
const OVERSIZED_FRAME_DRAIN_TIMEOUT_MS = 30_000;

export interface WebSocketSendController {
  readonly send: (
    client: WebSocket,
    message: string,
    droppable?: boolean,
  ) => Effect.Effect<boolean>;
  readonly logicalOutstandingBytes: (client: WebSocket) => number;
}

export function makeWebSocketSendController(input: {
  readonly clients: Ref.Ref<Set<WebSocket>>;
  readonly maxClientBufferedBytes?: number;
  readonly maxClientOutstandingFrames?: number;
}): WebSocketSendController {
  const maxClientBufferedBytes = Math.max(
    1,
    input.maxClientBufferedBytes ?? DEFAULT_MAX_CLIENT_BUFFERED_BYTES,
  );
  const maxClientOutstandingFrames = Math.max(
    1,
    input.maxClientOutstandingFrames ?? DEFAULT_MAX_CLIENT_OUTSTANDING_FRAMES,
  );
  interface PendingFrame {
    readonly message: string;
    readonly logicalBytes: number;
  }
  interface ClientSendState {
    inFlightBytes: number;
    pendingBytes: number;
    pendingOversizedBytes: number;
    readonly pending: PendingFrame[];
    oversizedDrainTimer: ReturnType<typeof setTimeout> | null;
    onClose: () => void;
  }
  const sendStateByClient = new WeakMap<WebSocket, ClientSendState>();
  const closedClients = new WeakSet<WebSocket>();

  const discardSendState = (client: WebSocket, state: ClientSendState) => {
    if (state.oversizedDrainTimer) clearTimeout(state.oversizedDrainTimer);
    state.oversizedDrainTimer = null;
    state.pending.length = 0;
    state.inFlightBytes = state.pendingBytes = state.pendingOversizedBytes = 0;
    client.off("close", state.onClose);
    sendStateByClient.delete(client);
  };

  const getSendState = (client: WebSocket): ClientSendState => {
    const existing = sendStateByClient.get(client);
    if (existing) return existing;
    const created: ClientSendState = {
      inFlightBytes: 0,
      pendingBytes: 0,
      pendingOversizedBytes: 0,
      pending: [],
      oversizedDrainTimer: null,
      onClose: () => {
        closedClients.add(client);
        discardSendState(client, created);
        Effect.runSync(removeClient(client));
      },
    };
    client.once("close", created.onClose);
    sendStateByClient.set(client, created);
    return created;
  };

  const removeClient = (client: WebSocket) =>
    Ref.update(input.clients, (current) => {
      if (!current.has(client)) return current;
      const next = new Set(current);
      next.delete(client);
      return next;
    });

  const closeSlowClient = (client: WebSocket) =>
    Effect.suspend(() => {
      if (closedClients.has(client)) return Effect.void;
      closedClients.add(client);
      return Effect.sync(() => {
        const state = sendStateByClient.get(client);
        if (state) discardSendState(client, state);
        try {
          client.close(SLOW_CLIENT_CLOSE_CODE, SLOW_CLIENT_CLOSE_REASON);
        } catch {
          // The socket may already be tearing down. Removing it from the
          // broadcast set is sufficient; its close handler is idempotent.
        }
      }).pipe(
        Effect.andThen(Metric.update(wsSlowClientClosesTotal, 1)),
        Effect.andThen(removeClient(client)),
      );
    });

  const startFrame = (client: WebSocket, state: ClientSendState, frame: PendingFrame): boolean => {
    state.inFlightBytes = frame.logicalBytes;
    let bufferedBytes = 0;
    const checkDrain = () => {
      const remaining = client.bufferedAmount;
      if (remaining < bufferedBytes) {
        bufferedBytes = remaining;
        armDrainTimer();
      } else {
        state.oversizedDrainTimer = null;
        Effect.runFork(closeSlowClient(client));
      }
    };
    const armDrainTimer = () => {
      state.oversizedDrainTimer = setTimeout(checkDrain, OVERSIZED_FRAME_DRAIN_TIMEOUT_MS);
      state.oversizedDrainTimer.unref();
    };
    if (frame.logicalBytes > maxClientBufferedBytes) {
      armDrainTimer();
    }
    try {
      client.send(frame.message, (error) => {
        if (closedClients.has(client) || sendStateByClient.get(client) !== state) return;
        if (state.oversizedDrainTimer) {
          clearTimeout(state.oversizedDrainTimer);
          state.oversizedDrainTimer = null;
        }
        state.inFlightBytes = 0;
        if (error || client.readyState !== client.OPEN) {
          Effect.runFork(closeSlowClient(client));
          return;
        }
        const next = state.pending.shift();
        if (!next) return;
        state.pendingBytes -= next.logicalBytes;
        if (next.logicalBytes > maxClientBufferedBytes) state.pendingOversizedBytes = 0;
        if (!startFrame(client, state, next)) {
          Effect.runFork(closeSlowClient(client));
        }
      });
      bufferedBytes = client.bufferedAmount;
      return true;
    } catch {
      if (state.oversizedDrainTimer) {
        clearTimeout(state.oversizedDrainTimer);
        state.oversizedDrainTimer = null;
      }
      state.inFlightBytes = 0;
      return false;
    }
  };

  const send: WebSocketSendController["send"] = (client, message, droppable) =>
    Effect.gen(function* () {
      if (closedClients.has(client) || client.readyState !== client.OPEN) {
        yield* removeClient(client);
        return false;
      }

      const logicalBytes = Buffer.byteLength(message);
      const state = getSendState(client);
      const logicalOutstanding = state.inFlightBytes + state.pendingBytes;
      // Interim status is optional. Keep it out of the queue and leave
      // headroom for the final response and unrelated traffic.
      if (
        droppable &&
        (logicalOutstanding > 0 ||
          client.bufferedAmount + logicalBytes > maxClientBufferedBytes / 2)
      )
        return false;
      const oversizedFrameInFlight = state.inFlightBytes > maxClientBufferedBytes;
      if (!oversizedFrameInFlight && client.bufferedAmount > maxClientBufferedBytes) {
        yield* closeSlowClient(client);
        return false;
      }
      if (logicalOutstanding > 0) {
        // Config and thread snapshots can both exceed the ordinary queue budget.
        // Reserve one bounded slot behind the active write, preserving frame order.
        const oversized = logicalBytes > maxClientBufferedBytes;
        const ordinaryOutstanding =
          state.pendingBytes -
          state.pendingOversizedBytes +
          (oversizedFrameInFlight ? 0 : state.inFlightBytes);
        if (
          (oversized
            ? state.pendingOversizedBytes > 0 || logicalBytes > WEB_SOCKET_MAX_PAYLOAD_BYTES
            : ordinaryOutstanding + logicalBytes > maxClientBufferedBytes) ||
          state.pending.length + 1 >= maxClientOutstandingFrames
        ) {
          yield* closeSlowClient(client);
          return false;
        }
        state.pending.push({ message, logicalBytes });
        state.pendingBytes += logicalBytes;
        if (oversized) state.pendingOversizedBytes = logicalBytes;
        return true;
      }

      if (!startFrame(client, state, { message, logicalBytes })) {
        if (!droppable) yield* closeSlowClient(client);
        return false;
      }
      return true;
    });

  return {
    send,
    logicalOutstandingBytes: (client) => {
      const state = sendStateByClient.get(client);
      return state ? state.inFlightBytes + state.pendingBytes : 0;
    },
  };
}

// These channels carry latest-state notifications. Replacing an older queued
// value with a newer one is safe and prevents a burst of invalidations or
// progress frames from crowding lossless orchestration/terminal events.
const COALESCIBLE_BROADCAST_CHANNELS = new Set<WsPushChannel>([
  AGENTS_WS_CHANNELS.snapshotUpdated,
  AGENT_BRIDGE_WS_CHANNELS.stateChanged,
  WS_CHANNELS.serverConfigUpdated,
  WS_CHANNELS.providerAdvisoriesUpdated,
  WS_CHANNELS.gitStatusInvalidated,
  WS_CHANNELS.previewLocalServersUpdated,
  WS_CHANNELS.mcpStatusUpdated,
  WS_CHANNELS.storageInvalidated,
  WS_CHANNELS.storageStatusUpdated,
  WS_CHANNELS.storageDiskSpaceUpdated,
  WS_CHANNELS.nextTurnQueueUpdated,
  WS_CHANNELS.nextTurnQueueSummaryUpdated,
  PR_HUB_WS_CHANNELS.changed,
  PR_HUB_WS_CHANNELS.advisoriesUpdated,
]);

export function pushCoalescingKey<C extends WsPushChannel>(
  channel: C,
  data: WsPushData<C>,
): string {
  if (channel === WS_CHANNELS.nextTurnQueueUpdated) {
    const snapshot = data as WsPushData<typeof WS_CHANNELS.nextTurnQueueUpdated>;
    return `${channel}:${snapshot.threadId}`;
  }
  if (channel === WS_CHANNELS.gitStatusInvalidated) {
    const payload = data as WsPushData<typeof WS_CHANNELS.gitStatusInvalidated>;
    return payload.cwd ? `${channel}:${JSON.stringify(payload.cwd)}` : channel;
  }
  if (channel === WS_CHANNELS.mcpStatusUpdated) {
    const payload = data as WsPushData<typeof WS_CHANNELS.mcpStatusUpdated>;
    return `${channel}:${JSON.stringify([payload.instanceId ?? null, payload.provider ?? null, payload.scope, payload.projectId ?? null])}`;
  }
  return channel;
}

const hasGlobalScope = (channel: WsPushChannel) => channel === WS_CHANNELS.gitStatusInvalidated;
// Channel names come exclusively from the shared static channel schema.
const channelFamily = (channel: WsPushChannel) => channel.split(".")[0]!;

export interface ServerPushBus {
  readonly publishAll: <C extends WsPushChannel>(
    channel: C,
    data: WsPushData<C>,
  ) => Effect.Effect<void>;
  readonly publishClient: <C extends WsPushChannel>(
    client: WebSocket,
    channel: C,
    data: WsPushData<C>,
  ) => Effect.Effect<boolean>;
}

export const makeServerPushBus = (input: {
  readonly clients: Ref.Ref<Set<WebSocket>>;
  readonly logOutgoingPush: (push: WsPushEnvelopeBase, recipients: number) => void;
  readonly queueCapacity?: number;
  readonly maxClientBufferedBytes?: number;
  readonly sendClient?: WebSocketSendController["send"];
}): Effect.Effect<ServerPushBus, never, Scope.Scope> =>
  Effect.gen(function* () {
    const nextSequence = yield* Ref.make(0);
    const queueCapacity = Math.max(1, input.queueCapacity ?? DEFAULT_PUSH_QUEUE_CAPACITY);
    const sendClient =
      input.sendClient ??
      makeWebSocketSendController({
        clients: input.clients,
        ...(input.maxClientBufferedBytes !== undefined
          ? { maxClientBufferedBytes: input.maxClientBufferedBytes }
          : {}),
      }).send;
    const queue = yield* Queue.bounded<PushQueueEntry>(queueCapacity);
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep("250 millis").pipe(
          Effect.andThen(Queue.size(queue)),
          Effect.flatMap((depth) => Metric.update(wsPushQueueDepth, depth)),
        ),
      ),
    );
    const coalescedJobs = yield* Ref.make<ReadonlyMap<string, PushJob>>(new Map());
    const encodePush = Schema.encodeUnknownEffect(Schema.fromJsonString(WsPush));

    const settleDelivery = (job: PushJob, delivered: boolean) =>
      job.delivered === null
        ? Effect.void
        : Deferred.succeed(job.delivered, delivered).pipe(Effect.orDie);

    const send = Effect.fnUntraced(function* (job: PushJob) {
      const sequence = yield* Ref.updateAndGet(nextSequence, (current) => current + 1);
      const push: WsPushEnvelopeBase = {
        type: "push",
        sequence,
        channel: job.channel,
        data: job.data,
      };
      const recipients =
        job.target.kind === "all" ? yield* Ref.get(input.clients) : new Set([job.target.client]);

      const message = yield* encodePush(push);
      yield* Metric.update(
        Metric.withAttributes(wsPushFrameBytes, { channelFamily: channelFamily(job.channel) }),
        Buffer.byteLength(message),
      );
      let recipientCount = 0;

      for (const client of recipients) {
        if (
          yield* sendClient(
            client,
            message,
            job.channel === WS_CHANNELS.gitStatusProgress ||
              (job.channel === WS_CHANNELS.nativeAsideDelta &&
                !!(job.data as WsPushData<typeof WS_CHANNELS.nativeAsideDelta>).text),
          )
        ) {
          recipientCount += 1;
        }
      }

      input.logOutgoingPush(push, recipientCount);
      return recipientCount > 0;
    });

    const takeCoalescedJob = (key: string) =>
      Ref.modify(coalescedJobs, (current) => {
        const job = current.get(key) ?? null;
        if (job === null) return [null, current] as const;
        const next = new Map(current);
        next.delete(key);
        return [job, next] as const;
      });

    const processEntry = (entry: PushQueueEntry) =>
      entry.kind === "job"
        ? send(entry.job).pipe(
            Effect.tap((delivered) => settleDelivery(entry.job, delivered)),
            Effect.tapCause(() => settleDelivery(entry.job, false)),
          )
        : takeCoalescedJob(entry.key).pipe(
            Effect.flatMap((job) => (job === null ? Effect.void : send(job).pipe(Effect.asVoid))),
          );

    yield* Effect.forkScoped(
      Effect.forever(
        Queue.take(queue).pipe(Effect.flatMap(processEntry), Effect.ignoreCause({ log: true })),
      ),
    );

    const offerCoalesced = (key: string, job: PushJob) =>
      Ref.modify(coalescedJobs, (current) => {
        // A pending global invalidation already covers every narrower scope.
        if (hasGlobalScope(job.channel) && key !== job.channel && current.has(job.channel)) {
          return [{ enqueue: false, replaced: 1 }, current] as const;
        }
        const next = new Map(current);
        let replaced = current.has(key) ? 1 : 0;
        if (hasGlobalScope(job.channel) && key === job.channel) {
          for (const [pendingKey, pending] of next) {
            if (pending.channel === job.channel && pendingKey !== key) {
              next.delete(pendingKey);
              replaced++;
            }
          }
        }
        const enqueue = !current.has(key);
        next.set(key, job);
        return [{ enqueue, replaced }, next] as const;
      }).pipe(
        Effect.flatMap(({ enqueue, replaced }) =>
          Effect.gen(function* () {
            if (replaced)
              yield* Metric.update(
                Metric.withAttributes(wsCoalescedPushesReplacedTotal, {
                  channelFamily: channelFamily(job.channel),
                }),
                replaced,
              );
            if (enqueue) yield* Queue.offer(queue, { kind: "coalesced", key });
          }),
        ),
        Effect.asVoid,
      );

    const publish =
      (target: PushTarget) =>
      <C extends WsPushChannel>(channel: C, data: WsPushData<C>) => {
        const job: PushJob<C> = {
          channel,
          data,
          target,
          delivered: null,
        };
        return target.kind === "all" && COALESCIBLE_BROADCAST_CHANNELS.has(channel)
          ? offerCoalesced(pushCoalescingKey(channel, data), job)
          : Queue.offer(queue, { kind: "job", job }).pipe(Effect.asVoid);
      };

    return {
      publishAll: publish({ kind: "all" }),
      publishClient: (client, channel, data) =>
        Effect.gen(function* () {
          const delivered = yield* Deferred.make<boolean>();
          yield* Queue.offer(queue, {
            kind: "job",
            job: {
              channel,
              data,
              target: { kind: "client", client },
              delivered,
            },
          }).pipe(Effect.asVoid);
          return yield* Deferred.await(delivered);
        }),
    } satisfies ServerPushBus;
  });
