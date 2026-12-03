import { makeGitHubRequestQueue, type GitHubPriority } from "./githubRequestQueue.ts";
import { Effect, Option, ServiceMap } from "effect";
import type { SourceControlRateLimit, PrHubSchedulerState } from "@t3tools/contracts";
import { GitHubCliError } from "./Errors.ts";
import { enforceGitHubRequestPolicy } from "./githubRequestPolicy.ts";

/** Only explicit read synchronization opts in. Writes and passive polls never retry. */
export class GitHubSyncWait extends ServiceMap.Service<GitHubSyncWait, boolean>()(
  "t3/git/githubRequestScheduler/GitHubSyncWait",
) {}

export class GitHubRequestPriority extends ServiceMap.Service<
  GitHubRequestPriority,
  GitHubPriority
>()("t3/git/githubRequestScheduler/GitHubRequestPriority") {}
export type GitHubResource = "rest" | "search" | "graphql" | "write";

const DEFERRED_OPERATION = "schedule";

/**
 * The scheduler held this request back (a retry window, a budget, or a full queue) and sent
 * nothing. The caller's work resumes on a later poll, so this is pacing and not a failed request.
 */
export const isDeferredGitHubRequest = (error: GitHubCliError) =>
  error.operation === DEFERRED_OPERATION;

interface Budget {
  windowStart: number;
  minuteStart: number;
  searchMinute: number;
  used: Record<Exclude<GitHubResource, "write">, number>;
  quota: Partial<Record<Exclude<GitHubResource, "write">, SourceControlRateLimit>>;
  reserve: Partial<Record<Exclude<GitHubResource, "write">, number>>;
  rateLimitedUntil: number;
  /** Transport failures (no answer from GitHub) pause every request to the host. */
  networkBlockedUntil: number;
  failures: number;
  /**
   * GitHub answered with a 5xx. Often only heavy search or GraphQL queries are timing out, so
   * this pauses passive work but still admits interactive requests.
   */
  serverErrorUntil: number;
  serverFailures: number;
  queued: number;
  schedule: ReturnType<typeof makeGitHubRequestQueue>;
}

/** Passive admission failures leave resumable work for the next poll. */
export function makeGitHubRequestScheduler(now = Date.now, random = Math.random) {
  const hosts = new Map<string, Budget>();
  const budgetFor = (host: string) => {
    let budget = hosts.get(host);
    if (!budget) {
      budget = {
        windowStart: now(),
        minuteStart: now(),
        searchMinute: 0,
        used: { rest: 0, search: 0, graphql: 0 },
        quota: {},
        reserve: {},
        rateLimitedUntil: 0,
        networkBlockedUntil: 0,
        failures: 0,
        serverErrorUntil: 0,
        serverFailures: 0,
        queued: 0,
        schedule: makeGitHubRequestQueue(),
      };
      hosts.set(host, budget);
    }
    return budget;
  };
  /** When requests at this urgency may run again; interactive work skips server-error pauses. */
  const blockedUntil = (budget: Budget, interactive = false) =>
    Math.max(
      budget.rateLimitedUntil,
      budget.networkBlockedUntil,
      interactive ? 0 : budget.serverErrorUntil,
    );
  const deferred = (until: number, detail: string) =>
    new GitHubCliError({
      operation: DEFERRED_OPERATION,
      kind: "rate_limited",
      detail,
      rateLimit: {
        retryAfterSeconds: Math.max(1, Math.ceil((until - now()) / 1000)),
        resetAt: new Date(until).toISOString(),
      },
    });

  const run = <A, E, R>(
    host: string,
    resource: GitHubResource,
    effect: Effect.Effect<A, E, R>,
    weights?: { readonly searchPages?: number; readonly graphql?: boolean },
  ): Effect.Effect<A, E | GitHubCliError, R> =>
    Effect.gen(function* () {
      const priority = yield* Effect.serviceOption(GitHubRequestPriority);
      const urgency = Option.getOrElse(priority, () => "interactive" as const);
      const background = urgency !== "interactive";
      const budget = budgetFor(host);
      const admission = Effect.gen(function* () {
        const timestamp = now();
        if (timestamp - budget.windowStart >= 180_000) {
          budget.windowStart = timestamp;
          budget.used = { rest: 0, search: 0, graphql: 0 };
          budget.reserve = {};
        }
        if (timestamp - budget.minuteStart >= 60_000) {
          budget.minuteStart = timestamp;
          budget.searchMinute = 0;
        }
        if (blockedUntil(budget, !background) > timestamp)
          return yield* deferred(
            blockedUntil(budget, !background),
            "GitHub requests are waiting for the retry window.",
          );
        if (resource !== "write") {
          const resources =
            weights?.graphql && resource !== "graphql"
              ? [resource, "graphql" as const]
              : [resource];
          for (const quotaResource of resources) {
            const quota = budget.quota[quotaResource];
            const reset = quota?.resetAt ? Date.parse(quota.resetAt) : timestamp + 60_000;
            if (background && quota?.remaining != null && reset > timestamp)
              budget.reserve[quotaResource] ??= Math.ceil(quota.remaining * 0.2);
            if (
              quota?.remaining != null &&
              reset > timestamp &&
              (quota.remaining === 0 ||
                (background && quota.remaining <= (budget.reserve[quotaResource] ?? 0)))
            )
              return yield* deferred(
                quota.remaining === 0 ? reset : Math.min(reset, budget.windowStart + 180_000),
                "GitHub quota is reserved for interactive work until the next budget window.",
              );
          }
          const limit = { rest: 60, search: 30, graphql: 500 }[resource];
          const units = resource === "search" ? Math.max(1, weights?.searchPages ?? 1) : 1;
          if (
            background &&
            (budget.used[resource] + units > limit ||
              (weights?.graphql && budget.used.graphql >= 500))
          )
            return yield* deferred(
              budget.windowStart + 180_000,
              "PR monitoring reached its request budget; remaining work will resume.",
            );
          if (background && resource === "search" && budget.searchMinute >= 10)
            return yield* deferred(
              budget.minuteStart + 60_000,
              "PR monitoring reached its search budget; remaining pages will resume.",
            );
          if (background) {
            budget.used[resource] += units;
            if (weights?.graphql && resource !== "graphql") budget.used.graphql++;
            if (resource === "search") budget.searchMinute++;
          }
        }
      });
      return yield* Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (budget.queued >= 128)
            return Effect.fail(
              deferred(now() + 30_000, "GitHub request queue is full; retry shortly."),
            );
          budget.queued++;
          return Effect.void;
        }),
        () =>
          Effect.gen(function* () {
            const wait = yield* Effect.serviceOption(GitHubSyncWait);
            while (true) {
              const attempt = yield* budget.schedule(
                urgency,
                resource === "write",
                Effect.gen(function* () {
                  const denied = yield* admission.pipe(
                    Effect.as(null),
                    Effect.catch((error) => Effect.succeed(error)),
                  );
                  if (denied) return { admitted: false as const, error: denied };
                  // Failures after this point are returned directly; never replay dispatched work.
                  return { admitted: true as const, value: yield* effect };
                }),
              );
              if (attempt.admitted) return attempt.value;
              const until = Date.parse(attempt.error.rateLimit?.resetAt ?? "");
              if (
                resource === "write" ||
                budget.networkBlockedUntil > now() ||
                (background && budget.serverErrorUntil > now()) ||
                !Option.getOrElse(wait, () => false) ||
                !Number.isFinite(until)
              )
                return yield* attempt.error;
              yield* enforceGitHubRequestPolicy(Effect.sleep(Math.max(1, until - now())), false);
            }
          }),
        () =>
          Effect.sync(() => {
            budget.queued--;
          }),
      );
    });
  const record = (
    host: string,
    resource: GitHubResource,
    result: { status: number; rateLimit: SourceControlRateLimit },
    cost = 1,
    graphql = resource === "graphql",
    /** The request ran at interactive urgency; see the success branch below. */
    interactive = false,
  ) => {
    const budget = budgetFor(host);
    const quotaResource = graphql ? "graphql" : resource === "write" ? null : resource;
    if (quotaResource) {
      if (budget.quota[quotaResource]?.resetAt !== result.rateLimit.resetAt)
        delete budget.reserve[quotaResource];
      budget.quota[quotaResource] = result.rateLimit;
    }
    if (graphql && Number.isFinite(cost) && cost > 0)
      budget.used.graphql += Math.max(0, cost - (resource === "write" ? 0 : 1));
    if (
      result.status === 429 ||
      (result.status === 403 &&
        (result.rateLimit.remaining === 0 || result.rateLimit.retryAfterSeconds != null))
    ) {
      const reset = result.rateLimit.resetAt ? Date.parse(result.rateLimit.resetAt) : now();
      budget.rateLimitedUntil = Math.max(
        budget.rateLimitedUntil,
        now() + (result.rateLimit.retryAfterSeconds ?? 30) * 1000,
        reset,
      );
    } else if (result.status >= 500) serverFailure(host);
    else if (result.status < 400) {
      // Any answer proves the network works. Only passive work proves the endpoints a server
      // error paused are healthy again: light interactive reads often succeed during a partial
      // outage, and must not undo the passive backoff.
      budget.failures = 0;
      if (!interactive) budget.serverFailures = 0;
    }
  };
  const backoff = (failures: number) =>
    Math.min(900_000, 30_000 * 2 ** Math.min(5, failures - 1)) * (0.8 + random() * 0.4);
  // A new failure can extend a pause but never shorten one already running.
  const networkFailure = (host: string) => {
    const budget = budgetFor(host);
    budget.failures++;
    budget.networkBlockedUntil = Math.max(
      budget.networkBlockedUntil,
      now() + backoff(budget.failures),
    );
  };
  const serverFailure = (host: string) => {
    const budget = budgetFor(host);
    budget.serverFailures++;
    budget.serverErrorUntil = Math.max(
      budget.serverErrorUntil,
      now() + backoff(budget.serverFailures),
    );
  };
  /**
   * The pause requests at this urgency face, if any. A server-error pause reads as "network" so
   * the PR Hub status contract stays the same; the reason is whichever pause ends last.
   */
  const cooldownOf = (budget: Budget, interactive: boolean, timestamp: number) => {
    const network = Math.max(budget.networkBlockedUntil, interactive ? 0 : budget.serverErrorUntil);
    const until = Math.max(network, budget.rateLimitedUntil);
    if (until <= timestamp) return null;
    return {
      until,
      reason: budget.rateLimitedUntil >= network ? ("rate-limit" as const) : ("network" as const),
    };
  };
  /** `status` reports the passive view; admission gates ask with their own urgency. */
  const cooldown = (host: string, interactive: boolean) =>
    cooldownOf(budgetFor(host), interactive, now());
  const status = (host: string): PrHubSchedulerState => {
    const budget = budgetFor(host);
    const timestamp = now();
    const currentWindow = timestamp - budget.windowStart < 180_000;
    const active = cooldownOf(budget, false, timestamp);
    return {
      retryAt: active ? new Date(active.until).toISOString() : null,
      cooldownReason: active?.reason ?? null,
      activeOrQueuedRequests: budget.queued,
      resources: (["rest", "search", "graphql"] as const).map((resource) => {
        const quota = budget.quota[resource];
        const used = currentWindow ? budget.used[resource] : 0;
        const windowLimit = { rest: 60, search: 30, graphql: 500 }[resource];
        let resume = Math.max(
          blockedUntil(budget),
          used >= windowLimit ? budget.windowStart + 180_000 : 0,
        );
        if (
          resource === "search" &&
          timestamp - budget.minuteStart < 60_000 &&
          budget.searchMinute >= 10
        )
          resume = Math.max(resume, budget.minuteStart + 60_000);
        if (
          quota?.remaining != null &&
          quota.resetAt &&
          Date.parse(quota.resetAt) > timestamp &&
          quota.remaining <= (currentWindow ? (budget.reserve[resource] ?? 0) : 0)
        )
          resume = Math.max(
            resume,
            quota.remaining === 0
              ? Date.parse(quota.resetAt)
              : Math.min(Date.parse(quota.resetAt), budget.windowStart + 180_000),
          );
        const quotaExpired = quota?.resetAt != null && Date.parse(quota.resetAt) <= timestamp;
        return {
          resource,
          used,
          windowLimit,
          remaining: quotaExpired ? null : (quota?.remaining ?? null),
          resetAt: quotaExpired ? null : (quota?.resetAt ?? null),
          resumeAt: resume > timestamp ? new Date(resume).toISOString() : null,
        };
      }),
    };
  };
  return { run, record, networkFailure, serverFailure, cooldown, status };
}

export const githubRequestScheduler = makeGitHubRequestScheduler();

/**
 * Discovery loops use this before skipping work, preserving passive deferral. It sees the same
 * pauses `run` would apply at the caller's urgency, so interactive refreshes are not held back by
 * a server-error pause that only defers passive work.
 */
export function githubCooldownActive(
  host: string,
  scheduler: Pick<
    ReturnType<typeof makeGitHubRequestScheduler>,
    "cooldown"
  > = githubRequestScheduler,
) {
  return Effect.gen(function* () {
    const wait = yield* Effect.serviceOption(GitHubSyncWait);
    const priority = yield* Effect.serviceOption(GitHubRequestPriority);
    const interactive = Option.getOrElse(priority, () => "interactive" as const) === "interactive";
    while (true) {
      const active = scheduler.cooldown(host, interactive);
      if (!active) return false;
      if (active.reason === "network" || !Option.getOrElse(wait, () => false)) return true;
      yield* enforceGitHubRequestPolicy(
        Effect.sleep(Math.max(1, active.until - Date.now())),
        false,
      ).pipe(Effect.catch(() => Effect.interrupt));
    }
  });
}
