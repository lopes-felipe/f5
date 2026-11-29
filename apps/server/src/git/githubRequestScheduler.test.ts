import { Effect, Fiber } from "effect";
import { describe, expect, it } from "vitest";
import { GitHubRequestPriority, makeGitHubRequestScheduler } from "./githubRequestScheduler.ts";

describe("GitHub host scheduling", () => {
  it("releases queue accounting across repeated interruption", async () => {
    const scheduler = makeGitHubRequestScheduler();
    for (let i = 0; i < 150; i++) {
      const fiber = Effect.runFork(scheduler.run("github.com", "rest", Effect.never));
      await Effect.runPromise(Fiber.interrupt(fiber));
    }
    expect(scheduler.status("github.com").activeOrQueuedRequests).toBe(0);
    expect(await Effect.runPromise(scheduler.run("github.com", "rest", Effect.succeed("ok")))).toBe(
      "ok",
    );
  });
  it("charges every batched search page and accounts for GraphQL search cost", async () => {
    const scheduler = makeGitHubRequestScheduler(() => 0);
    const search = scheduler
      .run("github.com", "search", Effect.succeed(true), { searchPages: 11, graphql: true })
      .pipe(Effect.provideService(GitHubRequestPriority, "background"));
    expect(await Effect.runPromise(search)).toBe(true);
    expect(await Effect.runPromise(search)).toBe(true);
    expect((await Effect.runPromise(search.pipe(Effect.flip))).kind).toBe("rate_limited");
    const points = makeGitHubRequestScheduler(() => 0);
    const page = points
      .run("enterprise", "search", Effect.succeed(true), { graphql: true })
      .pipe(Effect.provideService(GitHubRequestPriority, "background"));
    await Effect.runPromise(page);
    points.record(
      "enterprise",
      "search",
      { status: 200, rateLimit: { remaining: 4000, limit: 5000 } },
      500,
      true,
    );
    expect((await Effect.runPromise(page.pipe(Effect.flip))).kind).toBe("rate_limited");
  });

  it("limits background search and resumes the next budget window", async () => {
    let now = 0;
    const scheduler = makeGitHubRequestScheduler(() => now);
    const request = scheduler
      .run("github.com", "search", Effect.succeed("sent"))
      .pipe(Effect.provideService(GitHubRequestPriority, "background"));
    for (let i = 0; i < 10; i++) expect(await Effect.runPromise(request)).toBe("sent");
    const error = await Effect.runPromise(request.pipe(Effect.flip));
    expect(error.kind).toBe("rate_limited");
    expect(error.rateLimit?.retryAfterSeconds).toBe(60);
    expect(
      await Effect.runPromise(scheduler.run("github.com", "search", Effect.succeed("interactive"))),
    ).toBe("interactive");
    now = 60_000;
    expect(await Effect.runPromise(request)).toBe("sent");
  });
  it("reserves quota for interactive work and honors Retry-After", async () => {
    let now = 0;
    const scheduler = makeGitHubRequestScheduler(() => now);
    scheduler.record("github.com", "rest", {
      status: 200,
      rateLimit: { limit: 100, remaining: 20, resetAt: new Date(60_000).toISOString() },
    });
    const read = scheduler.run("github.com", "rest", Effect.succeed(true));
    expect(
      await Effect.runPromise(
        read.pipe(Effect.provideService(GitHubRequestPriority, "background")),
      ),
    ).toBe(true);
    scheduler.record("github.com", "rest", {
      status: 200,
      rateLimit: { limit: 100, remaining: 4, resetAt: new Date(60_000).toISOString() },
    });
    const error = await Effect.runPromise(
      read.pipe(Effect.provideService(GitHubRequestPriority, "background"), Effect.flip),
    );
    expect(error.kind).toBe("rate_limited");
    expect(scheduler.status("github.com").resources[0]?.resumeAt).toBe(
      new Date(60_000).toISOString(),
    );
    expect(scheduler.status("github.com").resources[0]?.remaining).toBe(4);
    expect(await Effect.runPromise(read)).toBe(true);
    scheduler.record("github.com", "rest", { status: 429, rateLimit: { retryAfterSeconds: 30 } });
    expect((await Effect.runPromise(read.pipe(Effect.flip))).rateLimit?.retryAfterSeconds).toBe(30);
    now = 30_000;
    expect(await Effect.runPromise(read)).toBe(true);
  });
  it("bounds simultaneous writes and reads", async () => {
    const scheduler = makeGitHubRequestScheduler();
    for (const [resource, expected] of [
      ["write", 1],
      ["rest", 2],
    ] as const) {
      let active = 0;
      let maximum = 0;
      const work = Effect.gen(function* () {
        active++;
        maximum = Math.max(maximum, active);
        yield* Effect.sleep(5);
        active--;
      });
      await Effect.runPromise(
        Effect.all(
          Array.from({ length: 8 }, () => scheduler.run("github.com", resource, work)),
          { concurrency: "unbounded" },
        ),
      );
      expect(maximum).toBe(expected);
    }
  });
  it("reopens reserved quota at the monitoring window and reports expired upstream quota as unknown", async () => {
    let now = 0;
    const scheduler = makeGitHubRequestScheduler(() => now);
    const read = scheduler
      .run("github.com", "rest", Effect.succeed(true))
      .pipe(Effect.provideService(GitHubRequestPriority, "background"));
    const resetAt = new Date(600_000).toISOString();
    scheduler.record("github.com", "rest", { status: 200, rateLimit: { remaining: 20, resetAt } });
    await Effect.runPromise(read);
    scheduler.record("github.com", "rest", { status: 200, rateLimit: { remaining: 4, resetAt } });
    expect((await Effect.runPromise(read.pipe(Effect.flip))).rateLimit?.retryAfterSeconds).toBe(
      180,
    );
    expect(scheduler.status("github.com").resources[0]?.resumeAt).toBe(
      new Date(180_000).toISOString(),
    );
    now = 180_000;
    expect(await Effect.runPromise(read)).toBe(true);
    now = 600_000;
    expect(scheduler.status("github.com").resources[0]?.remaining).toBeNull();
    expect(scheduler.status("github.com").resources[0]?.resetAt).toBeNull();
  });
  it("reports the host cooldown for every resource and rejects fallback without dispatch", async () => {
    let now = 0;
    const scheduler = makeGitHubRequestScheduler(
      () => now,
      () => 0.5,
    );
    scheduler.record("github.com", "search", { status: 502, rateLimit: {} }, 1, true);
    let dispatched = 0;
    const fallback = scheduler
      .run(
        "github.com",
        "search",
        Effect.sync(() => ++dispatched),
      )
      .pipe(Effect.provideService(GitHubRequestPriority, "background"));
    expect((await Effect.runPromise(fallback.pipe(Effect.flip))).kind).toBe("rate_limited");
    expect(dispatched).toBe(0);
    expect(scheduler.status("github.com").cooldownReason).toBe("network");
    expect(
      scheduler
        .status("github.com")
        .resources.every((resource) => resource.resumeAt === new Date(30_000).toISOString()),
    ).toBe(true);
    now = 30_000;
    expect(await Effect.runPromise(fallback)).toBe(1);
    expect(
      scheduler.status("github.com").resources.every((resource) => resource.resumeAt === null),
    ).toBe(true);
  });
  it("backs off network failures without retrying operations", async () => {
    let now = 0;
    let calls = 0;
    const scheduler = makeGitHubRequestScheduler(
      () => now,
      () => 0.5,
    );
    const write = scheduler.run(
      "github.com",
      "write",
      Effect.sync(() => {
        calls++;
      }),
    );
    scheduler.networkFailure("github.com");
    expect((await Effect.runPromise(write.pipe(Effect.flip))).rateLimit?.retryAfterSeconds).toBe(
      30,
    );
    expect(calls).toBe(0);
    now = 30_000;
    await Effect.runPromise(write);
    expect(calls).toBe(1);
    scheduler.networkFailure("github.com");
    expect((await Effect.runPromise(write.pipe(Effect.flip))).rateLimit?.retryAfterSeconds).toBe(
      60,
    );
  });
  it("admits interactive work during a server-error pause but defers passive work", async () => {
    let dispatched = 0;
    const scheduler = makeGitHubRequestScheduler(
      () => 0,
      () => 0.5,
    );
    scheduler.record("github.com", "search", { status: 504, rateLimit: {} }, 1, true);
    const request = (resource: "rest" | "write") =>
      scheduler.run(
        "github.com",
        resource,
        Effect.sync(() => ++dispatched),
      );
    expect(await Effect.runPromise(request("rest"))).toBe(1);
    expect(await Effect.runPromise(request("write"))).toBe(2);
    for (const priority of ["background", "cold"] as const) {
      const error = await Effect.runPromise(
        request("rest").pipe(Effect.provideService(GitHubRequestPriority, priority), Effect.flip),
      );
      expect(error.kind).toBe("rate_limited");
      expect(error.rateLimit?.retryAfterSeconds).toBe(30);
    }
    expect(dispatched).toBe(2);
    // A transport failure still pauses everything, interactive work included.
    scheduler.networkFailure("github.com");
    expect((await Effect.runPromise(request("rest").pipe(Effect.flip))).kind).toBe("rate_limited");
    expect(dispatched).toBe(2);
  });
  it("backs off server errors and transport failures separately and resets both on a passive success", async () => {
    let now = 0;
    const scheduler = makeGitHubRequestScheduler(
      () => now,
      () => 0.5,
    );
    const background = scheduler
      .run("github.com", "rest", Effect.succeed(true))
      .pipe(Effect.provideService(GitHubRequestPriority, "background"));
    const retryAfter = async () =>
      (await Effect.runPromise(background.pipe(Effect.flip))).rateLimit?.retryAfterSeconds;
    const serverError = { status: 503, rateLimit: {} };
    scheduler.record("github.com", "rest", serverError);
    scheduler.record("github.com", "rest", serverError);
    expect(await retryAfter()).toBe(60);
    // The first transport failure starts its own backoff at 30 seconds.
    now = 60_000;
    scheduler.networkFailure("github.com");
    expect(await retryAfter()).toBe(30);
    now = 90_000;
    scheduler.record("github.com", "rest", { status: 200, rateLimit: {} });
    scheduler.record("github.com", "rest", serverError);
    expect(await retryAfter()).toBe(30);
    now = 120_000;
    scheduler.networkFailure("github.com");
    expect(await retryAfter()).toBe(30);
  });
  it("keeps the passive backoff through interactive successes and never shortens a pause", async () => {
    const scheduler = makeGitHubRequestScheduler(
      () => 0,
      () => 0.5,
    );
    const background = scheduler
      .run("github.com", "rest", Effect.succeed(true))
      .pipe(Effect.provideService(GitHubRequestPriority, "background"));
    const retryAfter = async () =>
      (await Effect.runPromise(background.pipe(Effect.flip))).rateLimit?.retryAfterSeconds;
    const serverError = { status: 504, rateLimit: {} };
    for (let i = 0; i < 4; i++) scheduler.record("github.com", "graphql", serverError);
    expect(await retryAfter()).toBe(240);
    // A light interactive read succeeds during the partial outage; the next 504 escalates.
    scheduler.record("github.com", "rest", { status: 200, rateLimit: {} }, 1, false, true);
    scheduler.record("github.com", "graphql", serverError);
    expect(await retryAfter()).toBe(480);
    // A passive success resets the escalation, but a fresh failure keeps the running pause.
    scheduler.record("github.com", "rest", { status: 200, rateLimit: {} });
    scheduler.record("github.com", "graphql", serverError);
    expect(await retryAfter()).toBe(480);
    for (let i = 0; i < 3; i++) scheduler.networkFailure("github.com");
    scheduler.record("github.com", "rest", { status: 200, rateLimit: {} });
    scheduler.networkFailure("github.com");
    const interactive = await Effect.runPromise(
      scheduler.run("github.com", "rest", Effect.succeed(true)).pipe(Effect.flip),
    );
    expect(interactive.rateLimit?.retryAfterSeconds).toBe(120);
  });
  it("reports the pause that ends last and lets interactive callers ignore a server-error pause", () => {
    const scheduler = makeGitHubRequestScheduler(
      () => 0,
      () => 0.5,
    );
    scheduler.record("github.com", "search", { status: 504, rateLimit: {} });
    expect(scheduler.cooldown("github.com", true)).toBeNull();
    expect(scheduler.cooldown("github.com", false)).toEqual({ until: 30_000, reason: "network" });
    expect(scheduler.status("github.com")).toMatchObject({
      retryAt: new Date(30_000).toISOString(),
      cooldownReason: "network",
    });
    scheduler.record("github.com", "rest", { status: 429, rateLimit: { retryAfterSeconds: 120 } });
    expect(scheduler.cooldown("github.com", true)).toEqual({
      until: 120_000,
      reason: "rate-limit",
    });
    expect(scheduler.status("github.com")).toMatchObject({
      retryAt: new Date(120_000).toISOString(),
      cooldownReason: "rate-limit",
    });
  });
});
