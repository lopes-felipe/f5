import {
  EventId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { makeProviderRetryWatch } from "./providerRetryWatch.ts";

const base = {
  provider: "claudeAgent",
  providerInstanceId: ProviderInstanceId.make("claude-test"),
  sessionGeneration: 1,
  threadId: ThreadId.make("retry-thread"),
  turnId: TurnId.make("retry-turn"),
  eventId: EventId.make("retry-event"),
  createdAt: "2026-11-29T00:00:00.000Z",
} as const;
const retry = {
  ...base,
  type: "session.state.changed",
  payload: { state: "running" },
  providerRetry: { status: "running", message: "API unavailable", delayMs: 60_000 },
} satisfies ProviderRuntimeEvent;
const terminal = {
  ...base,
  type: "turn.completed",
  payload: { state: "interrupted" },
} satisfies ProviderRuntimeEvent;

it.effect(
  "interrupts after the retry delay plus fifteen silent minutes and retains the retry error",
  () =>
    Effect.gen(function* () {
      let interrupted = 0;
      const track = makeProviderRetryWatch(yield* Effect.scope, (target, begin) =>
        Effect.sync(() => {
          assert.equal(target.turnId, base.turnId);
          assert.isTrue(begin());
          interrupted++;
        }),
      );
      yield* track(retry);
      yield* TestClock.adjust("15 minutes");
      assert.equal(interrupted, 0);
      yield* track({
        ...base,
        type: "thread.token-usage.updated",
        payload: { usage: {} },
      });
      yield* TestClock.adjust("15 minutes");
      yield* track({
        ...base,
        threadId: ThreadId.make("unrelated-thread"),
        type: "content.delta",
        payload: { streamKind: "assistant_text", delta: "unrelated" },
      });
      assert.equal(interrupted, 0);
      yield* TestClock.adjust("1 minute");
      assert.equal(interrupted, 1);
      assert.deepEqual(yield* track(terminal), {
        ...terminal,
        payload: { state: "failed", errorMessage: "API unavailable" },
      });
    }).pipe(Effect.scoped),
);

for (const provider of ["codex", "muse", "opencode"] as const) {
  it.effect(`leaves the recovered ${provider} turn running past the original retry deadline`, () =>
    Effect.gen(function* () {
      let interrupted = 0;
      const track = makeProviderRetryWatch(yield* Effect.scope, () =>
        Effect.sync(() => {
          interrupted++;
        }),
      );
      yield* track({ ...retry, provider });
      yield* track({
        ...base,
        provider,
        type: "content.delta",
        payload: { streamKind: "assistant_text", delta: "We are back" },
      });
      yield* TestClock.adjust("16 minutes");
      assert.equal(interrupted, 0);
      yield* track({ ...retry, provider });
      yield* track({
        ...base,
        provider,
        type: "request.opened",
        payload: { requestType: "command_execution_approval" },
      });
      yield* TestClock.adjust("16 minutes");
      assert.equal(interrupted, 0);
    }).pipe(Effect.scoped),
  );
}

it.effect("cancels the retry timer on recovery or session replacement", () =>
  Effect.gen(function* () {
    let interruptCount = 0;
    const track = makeProviderRetryWatch(yield* Effect.scope, () =>
      Effect.sync(() => {
        interruptCount++;
      }),
    );
    yield* track(retry);
    yield* track({ ...retry, providerRetry: { status: "settled" } });
    yield* TestClock.adjust("16 minutes");
    yield* track(retry);
    yield* track({ ...retry, sessionGeneration: 2, providerRetry: undefined });
    yield* TestClock.adjust("16 minutes");
    assert.deepEqual(yield* track(terminal), terminal);
    assert.equal(interruptCount, 0);
  }).pipe(Effect.scoped),
);
