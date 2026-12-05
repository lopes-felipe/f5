import {
  CommandId,
  EventId,
  MessageId,
  PullRequestKey,
  ThreadId,
  type OrchestrationThread,
  type PullRequestWatchEntry,
  type PullRequestWatchInput,
  type ShipPolicy,
} from "@t3tools/contracts";
import {
  formatSourceControlPullRequestKey,
  hasThreadPullRequestLink,
  parseSourceControlPullRequestKey,
  toThreadPullRequestLink,
} from "@t3tools/shared/sourceControl";
import {
  Cause,
  Clock,
  Effect,
  Exit,
  Layer,
  Option,
  PubSub,
  Schedule,
  Semaphore,
  ServiceMap,
  Stream,
} from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../../config.ts";
import { GitHubRequestPriority, GitHubSyncWait } from "../../git/githubRequestScheduler.ts";
import { NextTurnQueueStore } from "../../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { NextTurnQueueDispatcher } from "../../nextTurnQueue/Services/NextTurnQueueDispatcher.ts";
import { canonicalRequestHash } from "../../nextTurnQueue/canonicalRequestHash.ts";
import { PrHubFederation } from "../../prHub/Layers/PrHubFederation.ts";
import { PrHubExtensions } from "../../prHub/PrHubExtensions.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  makePullRequestWatchStore,
  PullRequestWatchError,
  type PullRequestWatchRow,
} from "../PullRequestWatchStore.ts";
import {
  evaluatePullRequestWatch,
  OWN_TURN_GRACE_MS,
  PULL_REQUEST_WATCH_WAKE_LIMIT,
  pullRequestWatchMessage,
  stackedBaseMergedMessage,
  type PullRequestWatchPolicy,
  type PullRequestWatchTurnWindow,
} from "../pullRequestWatch.ts";
import { pullRequestMergeExclusion } from "../../mcp/pullRequestReadiness.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  readGitHubWatchFingerprint,
  type PullRequestWatchFingerprint,
} from "../pullRequestWatchFingerprint.ts";
import { readPullRequestWatchRemarks } from "../pullRequestWatchRemarks.ts";
import { followGitHubPullRequestEvents } from "../../git/githubPullRequestEvents.ts";
import { githubCredentialEnvironment } from "../../git/githubApi.ts";
import { makePullRequestEventQueue } from "../pullRequestEventQueue.ts";

interface LastRead {
  readonly at: number;
  readonly status: string | null;
  readonly remarks: string | null;
  readonly snapshot: string;
  readonly watches: ReadonlySet<string>;
  readonly inFlight: boolean;
  readonly remarksComplete: boolean;
}
/** How long a turn that never recorded an end may have written comments. */
const ABANDONED_TURN_WINDOW_MS = 30 * 60_000;
const active = (thread: OrchestrationThread) =>
  !thread.deletedAt && !thread.archivedAt && !thread.settledAt;
const storageError = () =>
  new PullRequestWatchError({
    message:
      "The PR watch operation could not complete. Retry after checking the thread and forge account.",
  });

export class PullRequestWatchService extends ServiceMap.Service<
  PullRequestWatchService,
  Effect.Success<typeof makePullRequestWatchService>
>()("t3/orchestration/Layers/PullRequestWatchService") {}

export const makePullRequestWatchService = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
  const optionalFederation = yield* Effect.serviceOption(PrHubFederation);
  const federation = () =>
    Option.isSome(optionalFederation)
      ? Effect.succeed(optionalFederation.value)
      : Effect.fail(storageError());
  const optionalLinks = yield* Effect.serviceOption(PrHubExtensions);
  const queue = yield* NextTurnQueueStore;
  const dispatcher = yield* NextTurnQueueDispatcher;
  const config = yield* ServerConfig;
  const store = yield* makePullRequestWatchStore;
  const settingsService = yield* Effect.serviceOption(ServerSettingsService);
  /** The thread's project ship policy, or undefined when it is off or unreadable. */
  const policyFor = (thread: OrchestrationThread) =>
    Option.isNone(settingsService)
      ? Effect.succeed<ShipPolicy | undefined>(undefined)
      : settingsService.value.getSettings.pipe(
          Effect.map((global): ShipPolicy | undefined => {
            // Ship policy is user-only, so the checked-in project file never matters here.
            const { shipPolicy } = resolveProjectSettings({
              global,
              projectId: thread.projectId,
            }).settings;
            return shipPolicy.mode === "off" ? undefined : shipPolicy;
          }),
          Effect.orElseSucceed(() => undefined),
        );
  /**
   * The thread's turns that could have written comments since `since`, for unmarked comments. A
   * turn without a recorded end counts as open while it is the session's active turn; an
   * abandoned one (a crash, or the gap before the projection records its end) gets a bounded
   * window, so it neither hides the user's comments for good nor turns its own replies fresh.
   */
  const ownTurns = (thread: OrchestrationThread, since: string) =>
    sql<{
      turn_id: string;
      requested_at: string;
      started_at: string | null;
      completed_at: string | null;
    }>`SELECT turn_id, requested_at, started_at, completed_at FROM projection_turns WHERE thread_id=${thread.id} AND turn_id IS NOT NULL AND (completed_at IS NULL OR completed_at>=${new Date(Date.parse(since) - OWN_TURN_GRACE_MS).toISOString()})`.pipe(
      Effect.map(
        (rows): ReadonlyArray<PullRequestWatchTurnWindow> =>
          rows.flatMap((row) => {
            const start = Date.parse(row.started_at ?? row.requested_at);
            if (!Number.isFinite(start)) return [];
            const completed = row.completed_at ? Date.parse(row.completed_at) : NaN;
            const end = Number.isFinite(completed)
              ? completed
              : thread.session?.activeTurnId === row.turn_id
                ? null
                : start + ABANDONED_TURN_WINDOW_MS;
            return [{ start, end }];
          }),
      ),
      // Without turn facts, fall back to skipping every comment by the watch's own login.
      Effect.orElseSucceed(() => undefined),
    );
  const changes = yield* PubSub.unbounded<ThreadId>();
  yield* Effect.addFinalizer(() => PubSub.shutdown(changes));
  const gate = yield* Semaphore.make(1);
  const lastReads = new Map<string, LastRead>();
  let running = false;
  const eventScope = yield* Effect.scope;
  const eventChanges = yield* makePullRequestEventQueue;
  const eventWorkers = new Set<Promise<void>>();
  const cleanupAbort = new AbortController();
  const eventSubscriptions = new Map<
    string,
    { controller: AbortController; retryAt: number; generation: string }
  >();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const subscription of eventSubscriptions.values()) subscription.controller.abort();
    }).pipe(
      Effect.andThen(
        Effect.promise(() => Promise.allSettled([...eventWorkers])).pipe(
          Effect.timeout("5 seconds"),
          Effect.onExit(() => Effect.sync(() => cleanupAbort.abort())),
          Effect.ignore,
        ),
      ),
      Effect.andThen(eventChanges.shutdown),
    ),
  );
  const changed = (threadId: ThreadId) => PubSub.publish(changes, threadId).pipe(Effect.asVoid);
  const readThread = (threadId: ThreadId) =>
    engine.getReadModel().pipe(
      Effect.flatMap((model) => {
        const thread = model.threads.find((thread) => thread.id === threadId && !thread.deletedAt);
        return thread
          ? Effect.succeed(thread)
          : Effect.fail(
              new PullRequestWatchError({ message: "This thread is no longer available." }),
            );
      }),
    );
  const target = (input: PullRequestWatchInput) =>
    Effect.gen(function* () {
      const linked = input.pr
        ? null
        : Option.isSome(optionalLinks)
          ? yield* optionalLinks.value.getThreadLinks(input.threadId)
          : null;
      const ref = input.pr
        ? (parseSourceControlPullRequestKey(input.pr) ??
          (yield* (yield* federation()).parseUrl(input.pr)))
        : linked?.length === 1
          ? linked[0]
          : null;
      if (!ref)
        return yield* new PullRequestWatchError({
          message: "Specify a PR URL or key, or link exactly one PR to this thread.",
        });
      return { ref, key: formatSourceControlPullRequestKey(ref) };
    });
  const list = (threadId: ThreadId) =>
    readThread(threadId).pipe(
      Effect.andThen(store.list(threadId)),
      Effect.map(
        (rows): ReadonlyArray<PullRequestWatchEntry> =>
          rows.map(({ threadId, key, watch }) => ({ threadId, key, watch })),
      ),
    );
  const cancelQueued = (threadId: ThreadId, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (!ids.length) return;
      const pending = yield* queue.listByThread(threadId);
      for (const item of pending.items) {
        if (
          item.status === "dispatching" ||
          !ids.some(
            (id) =>
              item.command.commandId.startsWith(`watch:${id}:`) ||
              item.command.commandId.startsWith(`watch-base:${id}:`),
          )
        )
          continue;
        yield* queue
          .softDelete({ itemId: item.itemId })
          .pipe(
            Effect.catch((error) =>
              error._tag === "NextTurnQueueItemDispatchingError" ||
              error._tag === "NextTurnQueueItemNotFoundError" ||
              error._tag === "NextTurnQueueItemAlreadyRanError"
                ? Effect.void
                : Effect.fail(error),
            ),
          );
      }
      yield* dispatcher.notify(threadId);
    });
  const stopThread = (threadId: ThreadId, key?: PullRequestKey) =>
    Effect.gen(function* () {
      const stopped = yield* sql.withTransaction(
        Effect.gen(function* () {
          const stopped = yield* store.stop(threadId, key);
          yield* cancelQueued(threadId, stopped);
          return stopped;
        }),
      );
      if (stopped.length) yield* changed(threadId);
    });
  const removeWatch = (row: PullRequestWatchRow) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const removed = yield* store.stopExpected(row);
        if (removed) yield* cancelQueued(row.threadId, [row.watchId]);
        return removed;
      }),
    );
  const notice = (row: PullRequestWatchRow, summary: string) =>
    Effect.gen(function* () {
      const at = new Date(yield* Clock.currentTimeMillis).toISOString();
      yield* engine
        .dispatch({
          type: "thread.activity.append",
          threadId: row.threadId,
          commandId: CommandId.makeUnsafe(`watch-notice:${row.watchId}:${row.version}`),
          createdAt: at,
          activity: {
            id: EventId.makeUnsafe(`watch-notice:${row.watchId}:${row.version}`),
            tone: "info",
            kind: "prWatch.stopped",
            summary,
            payload: { key: row.key },
            turnId: null,
            createdAt: at,
          },
        })
        .pipe(Effect.ignore);
    });
  /**
   * `authored` is server-only: the ship-policy autopilot sets it for a PR the thread opened, and
   * it upgrades a watch the agent already started on that PR. No client or tool input reaches it.
   */
  const startWatch = (
    input: PullRequestWatchInput,
    options: { readonly authored?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const thread = yield* readThread(input.threadId);
      if (!active(thread))
        return yield* new PullRequestWatchError({
          message: "Unarchive or unsettle the thread before watching a PR.",
        });
      const expectedStopGeneration = yield* store.stopGeneration(thread.id);
      const { ref, key } = yield* target(input);
      const existing = yield* store.get(thread.id, key);
      if (existing) {
        if (!options.authored || existing.watch.authored)
          return { threadId: thread.id, key, watch: existing.watch };
        const at = new Date(yield* Clock.currentTimeMillis).toISOString();
        const watch = { ...existing.watch, authored: true };
        if (!(yield* store.replace(existing, watch, at)))
          return yield* new PullRequestWatchError({
            message: "The watch changed while F5 updated it. Retry.",
          });
        yield* changed(thread.id);
        return { threadId: thread.id, key, watch };
      }
      const runtime = yield* (yield* federation()).resolve({ key });
      const detail = yield* runtime.provider.getDetail(ref);
      if (detail.state !== "open")
        return yield* new PullRequestWatchError({ message: "Only an open PR can be watched." });
      yield* runtime.hub.track({ url: detail.url, accountGeneration: runtime.account.generation });
      if (!active(yield* readThread(thread.id))) return yield* storageError();
      const now = yield* Clock.currentTimeMillis;
      const startedAt = new Date(now).toISOString();
      const row = yield* store.start({
        threadId: thread.id,
        key,
        accountId: runtime.account.id,
        expectedStopGeneration,
        watch: {
          startedAt,
          headSha: detail.headRefOid ?? null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: new Date(Math.floor(now / 1000) * 1000).toISOString(),
          remarkIds: [],
          conflicting: false,
          wakes: 0,
          ...(options.authored ? { authored: true } : {}),
        },
      });
      yield* changed(thread.id);
      // A watched PR belongs to the thread, so the sidebar and View PR show it.
      const link = toThreadPullRequestLink(ref, { url: detail.url, title: detail.title });
      if (link && !hasThreadPullRequestLink(thread.pullRequests, ref))
        yield* engine
          .dispatch({
            type: "thread.meta.update",
            commandId: CommandId.makeUnsafe(`watch-link:${row.watchId}`),
            threadId: thread.id,
            pullRequest: link,
          })
          .pipe(Effect.ignore);
      // Establish the baseline now, before CI can finish between watch creation and the sweep.
      if (running) {
        eventChanges.offer(JSON.stringify([runtime.account.id, key]));
        yield* syncSubscriptions.pipe(Effect.forkIn(eventScope));
      }
      return { threadId: thread.id, key, watch: row.watch };
    }).pipe(
      Effect.mapError((error) => (error instanceof PullRequestWatchError ? error : storageError())),
    );
  const stopWatch = (input: PullRequestWatchInput) =>
    readThread(input.threadId).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          input.pr
            ? target(input).pipe(Effect.flatMap(({ key }) => stopThread(input.threadId, key)))
            : stopThread(input.threadId),
        ),
      ),
      Effect.mapError((error) => (error instanceof PullRequestWatchError ? error : storageError())),
    );

  const readFailure = (cause: Cause.Cause<unknown>) => {
    const error = Cause.findErrorOption(cause);
    if (Option.isNone(error) || !error.value || typeof error.value !== "object") return null;
    const value = error.value as {
      kind?: unknown;
      rateLimit?: { resetAt?: string | null; retryAfterSeconds?: number | null };
      retryAfterSeconds?: number;
    };
    return value;
  };
  const failedRead = (
    rows: ReadonlyArray<PullRequestWatchRow>,
    cause: Cause.Cause<unknown>,
    now: number,
  ) =>
    Effect.gen(function* () {
      if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt;
      const failure = readFailure(cause);
      const limit = failure?.kind === "rate_limited" ? failure : null;
      const permanent =
        failure?.kind === "not_found" ||
        failure?.kind === "forbidden" ||
        failure?.kind === "unauthenticated";
      const reset = limit?.rateLimit?.resetAt ? Date.parse(limit.rateLimit.resetAt) : NaN;
      const retryAt = Math.max(
        now + 120_000,
        Number.isFinite(reset)
          ? reset
          : now + (limit?.rateLimit?.retryAfterSeconds ?? limit?.retryAfterSeconds ?? 120) * 1000,
      );
      for (const row of rows) {
        if (permanent && row.readFailures >= 7) {
          if (yield* removeWatch(row)) {
            yield* changed(row.threadId);
            yield* notice(
              row,
              "Stopped watching the PR after eight access or not-found errors. Check the forge and restart the watch to try again.",
            );
          }
        } else
          yield* store.failure(
            row,
            new Date(now).toISOString(),
            new Date(retryAt).toISOString(),
            limit ? "rate_limited" : permanent ? "permanent" : "retryable",
          );
      }
    });
  /** Queue a watch message as the thread's next automated turn. */
  const queueWake = (thread: OrchestrationThread, id: CommandId, text: string, at: string) => {
    const command = {
      type: "thread.turn.start" as const,
      commandId: id,
      threadId: thread.id,
      message: {
        messageId: MessageId.makeUnsafe(id),
        role: "user" as const,
        text,
        attachments: [],
      },
      model: thread.model,
      ...(thread.modelSelection ? { modelSelection: thread.modelSelection } : {}),
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      presentation: "continuation" as const,
      createdAt: at,
    };
    return queue.insertSubmission({
      submissionId: id,
      itemId: id,
      command,
      submissionSource: "automation",
      scheduleReason: "pull_request_watch",
      requestHash: canonicalRequestHash(command),
      atHead: false,
    });
  };
  /**
   * After a stacked PR's base merges, wake the threads watching PRs that targeted its branch,
   * when they opened those PRs under a ship policy, so they record the merge and retarget onto
   * the merged PR's own base instead of waiting for a conflict.
   */
  const wakeStackedDependents = (
    mergedKey: string,
    merged: {
      readonly number: number;
      readonly url: string;
      readonly headRefName: string | null;
      readonly baseRefName: string | null;
    },
    pullRequests: ReadonlyArray<{
      readonly key: string;
      readonly state: string;
      readonly baseRefName: string | null;
    }>,
    now: number,
  ) =>
    Effect.gen(function* () {
      const mergedRef = parseSourceControlPullRequestKey(mergedKey);
      const newBase = merged.baseRefName;
      if (!merged.headRefName || !newBase || !mergedRef) return;
      const sameRepository = (key: string) => {
        const ref = parseSourceControlPullRequestKey(key);
        return (
          !!ref &&
          ref.provider === mergedRef.provider &&
          ref.host === mergedRef.host &&
          ref.repository === mergedRef.repository
        );
      };
      const dependents = new Set(
        pullRequests
          .filter(
            (pr) =>
              pr.key !== mergedKey &&
              pr.state === "open" &&
              pr.baseRefName === merged.headRefName &&
              sameRepository(pr.key),
          )
          .map((pr) => pr.key),
      );
      if (dependents.size === 0) return;
      const model = yield* engine.getReadModel();
      const at = new Date(now).toISOString();
      for (const row of yield* store.all()) {
        if (!dependents.has(row.key) || !row.watch.authored) continue;
        const thread = model.threads.find((entry) => entry.id === row.threadId);
        if (!thread || !active(thread) || !(yield* policyFor(thread))) continue;
        const number = parseSourceControlPullRequestKey(row.key)?.number;
        yield* queueWake(
          thread,
          CommandId.makeUnsafe(`watch-base:${row.watchId}:${mergedKey}`),
          stackedBaseMergedMessage({ merged, newBase, oldBase: merged.headRefName, number }),
          at,
        ).pipe(
          Effect.andThen(dispatcher.notify(thread.id)),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not wake a stacked PR's thread", {
              merged: mergedKey,
              dependent: row.key,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }
    });
  const recordReport = (
    row: PullRequestWatchRow,
    detail: Parameters<typeof evaluatePullRequestWatch>[1] & {
      number: number;
      url: string;
      baseBranch: string | null;
      headRefName: string | null;
      labels: ReadonlyArray<string>;
      labelsTruncated: boolean;
      isDraft: boolean;
    },
    remarks: Parameters<typeof evaluatePullRequestWatch>[2],
    now: number,
  ) =>
    Effect.gen(function* () {
      const watched = yield* readThread(row.threadId).pipe(Effect.option);
      // Only a PR the thread opened under the policy is the agent's to push, resolve and merge.
      const shipPolicy =
        Option.isSome(watched) && row.watch.authored ? yield* policyFor(watched.value) : undefined;
      const policy: PullRequestWatchPolicy | undefined =
        shipPolicy && shipPolicy.mode !== "off"
          ? {
              mode: shipPolicy.mode,
              maxSweepRounds: shipPolicy.maxSweepRounds,
              mergeBlocked:
                shipPolicy.mode !== "pr-review-merge"
                  ? null
                  : detail.isDraft
                    ? "it is a draft"
                    : pullRequestMergeExclusion({
                        policy: shipPolicy,
                        headRefName: detail.headRefName,
                        labels: detail.labels,
                        labelsTruncated: detail.labelsTruncated,
                      }),
            }
          : undefined;
      const turns = Option.isSome(watched)
        ? yield* ownTurns(watched.value, row.watch.remarksThrough)
        : undefined;
      // The policy's rounds are all delivered; the batch after the last one hands the PR back.
      const wakeLimit = policy ? policy.maxSweepRounds + 1 : PULL_REQUEST_WATCH_WAKE_LIMIT;
      const report = evaluatePullRequestWatch(row.watch, detail, remarks, {
        ownTurns: turns,
        wakeLimit,
      });
      // Under a ship policy, running out of review rounds hands the PR back instead of waking.
      const handBack = report.exhausted && policy !== undefined;
      const at = new Date(now).toISOString();
      if (Buffer.byteLength(JSON.stringify(report.next), "utf8") > 65536) {
        if (yield* removeWatch(row)) {
          yield* changed(row.threadId);
          yield* notice(
            row,
            "Stopped watching because the PR activity exceeds the bounded watch state. Review the PR directly before restarting.",
          );
        }
        return false;
      }
      const message = pullRequestWatchMessage({
        number: detail.number,
        url: detail.url,
        baseBranch: detail.baseBranch ?? "the base branch",
        headSha: report.next.headSha,
        report,
        policy,
      });
      const applied = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const current = yield* store.get(row.threadId, row.key);
            if (!current || current.watchId !== row.watchId || current.version !== row.version)
              return false;
            const thread = yield* readThread(row.threadId);
            if (!active(thread)) return false;
            const updated = report.exhausted
              ? yield* store.stopExpected(row)
              : yield* store.replace(row, report.next, at);
            if (!updated) return false;
            if (report.changes.length && !handBack)
              yield* queueWake(
                thread,
                CommandId.makeUnsafe(`watch:${row.watchId}:${row.version}`),
                message.text,
                at,
              );
            return true;
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt;
              // The state and queued message roll back together. The hard wake limit still stops a chatty watch.
              if (report.exhausted && (yield* removeWatch(row))) {
                yield* changed(row.threadId);
                yield* notice(
                  row,
                  `Stopped watching after ${policy?.maxSweepRounds ?? PULL_REQUEST_WATCH_WAKE_LIMIT} comment-only updates in a row.`,
                );
              }
              return false;
            }),
          ),
        );
      if (applied) {
        yield* changed(row.threadId);
        if (handBack)
          yield* notice(
            row,
            `#${detail.number} needs you: comments kept coming after ${policy?.maxSweepRounds ?? 0} review rounds in a row, so F5 stopped waking the agent. Review ${detail.url}, then restart the watch if the agent should continue.`,
          );
        else if (report.changes.length) yield* dispatcher.notify(row.threadId);
      }
      return applied;
    });
  const readGroup = (key: string, rows: ReadonlyArray<PullRequestWatchRow>) =>
    Effect.gen(function* () {
      const first = rows[0]!;
      const ref = parseSourceControlPullRequestKey(first.key);
      if (!ref) return;
      const now = yield* Clock.currentTimeMillis;
      const runtime = yield* (yield* federation()).resolve({
        key: first.key,
        accountId: first.accountId,
      });
      const fingerprintExit = runtime.github
        ? yield* readGitHubWatchFingerprint(runtime.github, ref, config.cwd).pipe(Effect.exit)
        : null;
      if (
        fingerprintExit &&
        Exit.isFailure(fingerprintExit) &&
        readFailure(fingerprintExit.cause)?.kind === "rate_limited"
      ) {
        yield* failedRead(rows, fingerprintExit.cause, now);
        return;
      }
      const fingerprint: PullRequestWatchFingerprint | null =
        fingerprintExit && Exit.isSuccess(fingerprintExit) ? fingerprintExit.value : null;
      const snapshot = yield* runtime.hub.getSnapshot;
      const tracked = [...snapshot.pullRequests, ...snapshot.recentlyResolved].find(
        (pr) => pr.key === first.key,
      );
      const snapshotKey = tracked
        ? JSON.stringify([
            tracked.headRefOid,
            tracked.state,
            tracked.updatedAt,
            tracked.checkRollup,
            tracked.mergeable,
          ])
        : "";
      const last = lastReads.get(key);
      const newWatch = rows.some((row) => !last?.watches.has(row.watchId));
      const activity =
        !last ||
        newWatch ||
        !last.remarksComplete ||
        (fingerprint
          ? last.remarks !== fingerprint.remarks || now - last.at >= 30 * 60_000
          : last.snapshot !== snapshotKey || last.inFlight || now - last.at >= 10 * 60_000);
      const detailNeeded =
        activity || !last || last.inFlight || (fingerprint && last.status !== fingerprint.status);
      if (!detailNeeded) {
        yield* Effect.logDebug("PR watch remains quiet", {
          pullRequest: first.key,
          quietForMs: now - last.at,
        });
        return;
      }
      const target = { key: first.key, accountGeneration: runtime.account.generation };
      const { detail: detailRead, remarks: remarksRead } = yield* Effect.all(
        {
          detail: runtime.hub
            .getDetail({ ...target, mode: "force", omitBranchPermission: true })
            .pipe(Effect.timeout("60 seconds"), Effect.exit),
          remarks: (activity
            ? readPullRequestWatchRemarks({
                hub: runtime.hub,
                ...target,
                github: !!runtime.github,
              }).pipe(
                Effect.catch((error) =>
                  error.kind === "unsupported" ? Effect.succeed(null) : Effect.fail(error),
                ),
              )
            : Effect.succeed(null)
          ).pipe(Effect.timeout("60 seconds"), Effect.exit),
        },
        { concurrency: 2 },
      );
      if (Exit.isFailure(detailRead)) {
        lastReads.delete(key);
        yield* failedRead(rows, detailRead.cause, now);
        return;
      }
      if (detailRead.value.stale) {
        lastReads.delete(key);
        yield* failedRead(
          rows,
          Cause.fail({
            kind: detailRead.value.readErrorKind,
            rateLimit: detailRead.value.rateLimit,
          }),
          now,
        );
        return;
      }
      if (Exit.isFailure(remarksRead)) {
        lastReads.delete(key);
        yield* failedRead(rows, remarksRead.cause, now);
        return;
      }
      // Revalidate the account incarnation before publishing remote facts or queued work.
      yield* (yield* federation()).resolve({
        key: first.key,
        accountId: first.accountId,
        accountGeneration: runtime.account.generation,
      });
      const detail = detailRead.value.detail;
      if (detail.state !== "open") {
        lastReads.delete(key);
        for (const row of rows)
          if (yield* removeWatch(row)) {
            yield* changed(row.threadId);
            yield* notice(row, `Stopped watching the ${detail.state} PR.`);
          }
        if (detail.state === "merged")
          // Best effort: the merged PR's watches are gone, so a failed wake is not retried.
          yield* wakeStackedDependents(
            first.key,
            {
              number: ref.number,
              url: detail.url,
              headRefName: detail.headRefName,
              baseRefName: detail.baseRefName,
            },
            snapshot.pullRequests,
            now,
          ).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Could not wake the threads of PRs stacked on a merged PR", {
                    merged: first.key,
                    cause: Cause.pretty(cause),
                  }),
            ),
          );
        return;
      }
      lastReads.set(key, {
        at: activity || !last ? now : last.at,
        status: fingerprint?.status ?? null,
        remarks: fingerprint?.remarks ?? null,
        snapshot: snapshotKey,
        watches: new Set(rows.map((row) => row.watchId)),
        inFlight:
          detail.mergeable === "unknown" ||
          detail.checks.some((check) => check.status === "pending"),
        remarksComplete: activity ? remarksRead.value !== null : (last?.remarksComplete ?? false),
      });
      const normalized = {
        headSha: detail.providerDetails.headRefOid,
        checks: detail.truncatedSections?.includes("checks")
          ? []
          : detail.checks.map((check) => ({ ...check, name: check.name.trim() || "Check" })),
        mergeability: detail.mergeable,
        viewer: runtime.account.login,
        author: detail.author,
        number: ref.number,
        url: detail.url,
        baseBranch: detail.baseRefName,
        headRefName: detail.headRefName,
        labels: detail.labels.map((label) => label.name),
        labelsTruncated: detail.truncatedSections?.includes("labels") ?? false,
        isDraft: detail.isDraft,
      };
      for (const row of rows)
        if (!(yield* recordReport(row, normalized, remarksRead.value, now))) lastReads.delete(key);
    }).pipe(
      Effect.provideService(GitHubRequestPriority, "cold"),
      Effect.provideService(GitHubSyncWait, false),
    );
  const readOnChange = (key: string) =>
    gate
      .withPermits(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const model = yield* engine.getReadModel();
          const live = new Set(model.threads.filter(active).map((thread) => thread.id));
          const rows = (yield* store.due(new Date(now).toISOString())).filter(
            (row) => JSON.stringify([row.accountId, row.key]) === key && live.has(row.threadId),
          );
          if (!rows.length) return;
          lastReads.delete(key);
          yield* readGroup(key, rows).pipe(
            Effect.catchCause((cause) => failedRead(rows, cause, now)),
          );
        }),
      )
      .pipe(Effect.catchCause(() => Effect.logDebug("PR event hint could not be read")));

  const subscriptionGate = yield* Semaphore.make(1);
  const syncSubscriptions = subscriptionGate
    .withPermits(1)(
      Effect.gen(function* () {
        // Explicit opt-in while GitHub's event API is in preview; the sweep always remains enabled.
        if (!config.githubPrEventsEnabled) return;
        const now = Date.now();
        const model = yield* engine.getReadModel();
        const live = new Set(model.threads.filter(active).map((thread) => thread.id));
        const groups = new Map<string, PullRequestWatchRow>();
        for (const row of yield* store.all())
          if (live.has(row.threadId)) groups.set(JSON.stringify([row.accountId, row.key]), row);
        for (const [key, entry] of eventSubscriptions) {
          if (!groups.has(key)) {
            entry.controller.abort();
            eventSubscriptions.delete(key);
          }
        }
        for (const [key, row] of groups) {
          const previous = eventSubscriptions.get(key);
          const ref = parseSourceControlPullRequestKey(row.key);
          if (!ref || ref.provider !== "github" || ref.host !== "github.com") continue;
          const runtime = yield* (yield* federation())
            .resolve({
              key: row.key,
              accountId: row.accountId,
            })
            .pipe(Effect.option);
          if (Option.isNone(runtime)) {
            previous?.controller.abort();
            eventSubscriptions.delete(key);
            continue;
          }
          const resolved = runtime.value;
          const github = resolved.github;
          if (!github) continue;
          if (
            previous &&
            previous.generation === resolved.account.generation &&
            previous.retryAt > now
          )
            continue;
          previous?.controller.abort();
          const contextOption = yield* github
            .getCredentialContext({ cwd: config.cwd, host: ref.host })
            .pipe(Effect.option);
          if (Option.isNone(contextOption)) {
            eventSubscriptions.delete(key);
            continue;
          }
          const context = contextOption.value;
          const entry = {
            controller: new AbortController(),
            retryAt: Infinity,
            generation: resolved.account.generation,
          };
          eventSubscriptions.set(key, entry);
          yield* Effect.tryPromise({
            try: async (scopeSignal) => {
              const signal = AbortSignal.any([scopeSignal, entry.controller.signal]);
              const work = followGitHubPullRequestEvents(
                {
                  subscribe: (signal) =>
                    Effect.runPromise(
                      github.request({
                        cwd: config.cwd,
                        context,
                        method: "POST",
                        endpoint: "event-subscriptions",
                        signal,
                        body: {
                          resource_url: `https://github.com/${ref.repository}/pull/${ref.number}`,
                          event_types: [
                            "com.github.pull_request.review.submitted.v1",
                            "com.github.pull_request.head.changed.v1",
                            "com.github.pull_request.state.changed.v1",
                            "com.github.pull_request.merge_conflict.v1",
                          ],
                        },
                      }),
                      { signal },
                    ),
                  open: (url, signal) => {
                    const environment = githubCredentialEnvironment(context);
                    return fetch(url, {
                      signal,
                      redirect: "error",
                      headers: {
                        accept: "text/event-stream",
                        authorization: "Bearer " + environment.GH_TOKEN,
                        "x-github-api-version": "2022-11-28",
                        "user-agent": "f5",
                      },
                    });
                  },
                  remove: async (id) => {
                    await Effect.runPromise(
                      github
                        .request({
                          cwd: config.cwd,
                          context,
                          method: "DELETE",
                          endpoint: "event-subscriptions/" + encodeURIComponent(String(id)),
                          timeoutMs: 5000,
                        })
                        .pipe(Effect.timeout("5 seconds"), Effect.ignore),
                      { signal: cleanupAbort.signal },
                    );
                  },
                },
                () => eventChanges.offer(key),
                signal,
              ).then(
                (cooldown) => {
                  entry.retryAt = Date.now() + cooldown;
                },
                () => {
                  entry.retryAt = Date.now() + 120_000;
                },
              );
              eventWorkers.add(work);
              try {
                await work;
              } finally {
                eventWorkers.delete(work);
              }
            },
            catch: () => {
              entry.retryAt = Date.now() + 120_000;
            },
          }).pipe(Effect.ignore, Effect.forkIn(eventScope));
        }
      }),
    )
    .pipe(
      Effect.catchCause(() =>
        Effect.logDebug("PR event subscriptions unavailable; polling continues"),
      ),
    );

  const sweep = gate
    .withPermits(1)(
      Effect.gen(function* () {
        const model = yield* engine.getReadModel();
        const threads = new Map(model.threads.map((thread) => [thread.id, thread]));
        const now = yield* Clock.currentTimeMillis;
        const due = yield* store.due(new Date(now).toISOString());
        const groups = new Map<string, PullRequestWatchRow[]>();
        for (const row of due) {
          const thread = threads.get(row.threadId);
          if (!thread || !active(thread)) {
            yield* stopThread(row.threadId, row.key);
            continue;
          }
          const key = JSON.stringify([row.accountId, row.key]);
          const group = groups.get(key) ?? [];
          group.push(row);
          groups.set(key, group);
        }
        for (const key of lastReads.keys()) if (!groups.has(key)) lastReads.delete(key);
        yield* Effect.forEach(
          [...groups],
          ([key, rows]) =>
            readGroup(key, rows).pipe(
              Effect.catchCause((cause) => {
                lastReads.delete(key);
                return failedRead(rows, cause, now);
              }),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("PR watch check could not complete"),
              ),
            ),
          { concurrency: 4, discard: true },
        );
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("PR watch sweep could not complete"),
      ),
      Effect.withSpan("PullRequestWatch.sweep"),
      Effect.andThen(syncSubscriptions),
    );
  const start = Effect.gen(function* () {
    if (running) return;
    running = true;
    yield* Stream.runForEach(Stream.fromPubSub(changes), () => syncSubscriptions).pipe(
      Effect.forkScoped,
    );
    yield* eventChanges.take.pipe(Effect.flatMap(readOnChange), Effect.forever, Effect.forkScoped);
    yield* Stream.runForEach(engine.streamDomainEvents, (event) =>
      [
        "thread.archived",
        "thread.deleted",
        "thread.turn-interrupt-requested",
        "thread.session-stop-requested",
        "thread.settled",
      ].includes(event.type)
        ? stopThread(ThreadId.makeUnsafe(event.aggregateId)).pipe(
            Effect.andThen(changed(ThreadId.makeUnsafe(event.aggregateId))),
            Effect.andThen(dispatcher.notify(ThreadId.makeUnsafe(event.aggregateId))),
            Effect.catchCause(() => Effect.logWarning("PR watches could not be stopped")),
          )
        : Effect.void,
    ).pipe(Effect.forkScoped);
    yield* sweep.pipe(Effect.repeat(Schedule.spaced("2 minutes")), Effect.forkScoped);
  });
  return {
    list,
    startWatch,
    stopWatch,
    stopThread,
    sweep,
    start,
    changes: Stream.fromPubSub(changes),
  };
});

export const PullRequestWatchServiceLive = Layer.effect(
  PullRequestWatchService,
  makePullRequestWatchService,
);
