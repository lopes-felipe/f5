import { ProviderInstanceId, ThreadId, TurnId } from "@t3tools/contracts";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Scope } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqliteClient from "../persistence/NodeSqliteClient.ts";
import { expect, it } from "vitest";
import { MAX_NATIVE_CONTINUATION_REQUESTS } from "./continuationPolicy.ts";
import {
  makeProviderContinuationRequests,
  ProviderContinuationRequests,
  ProviderContinuationRequestsLive,
  type ProviderContinuationRequest,
} from "./ProviderContinuationRequests.ts";
const request = (id: string, clearIfCurrent = Effect.void): ProviderContinuationRequest => ({
  requestId: id,
  threadId: ThreadId.make(id),
  providerInstanceId: ProviderInstanceId.make("pi"),
  generation: "generation",
  createdAt: 100,
  previousTurnId: TurnId.make("previous"),
  runtimeMode: "approval-required",
  model: "default",
  status: Effect.succeed("pending"),
  dispatchIfCurrent: (effect) => effect.pipe(Effect.map(Option.some)),
  clearIfCurrent,
});
it("deduplicates an exact offer and fences a replacement while its predecessor is in flight", async () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeProviderContinuationRequests;
        const first = request("thread");
        expect(yield* broker.offer(first)).toBe(true);
        expect(yield* broker.offer(first)).toBe(true);
        expect(yield* broker.take).toBe(first);
        const replacement = request("thread");
        expect(yield* broker.offer(replacement)).toBe(false);
        yield* broker.settle(replacement);
        expect(yield* broker.offer(replacement)).toBe(false);
        yield* broker.settle(first);
        expect(yield* broker.offer(replacement)).toBe(true);
        expect(yield* broker.take).toBe(replacement);
      }),
    ),
  ));
it("bounds queued and in-flight requests together and reclaims their native owner on close", async () => {
  let cleared = 0;
  await Effect.runPromise(
    Effect.gen(function* () {
      const owner = yield* Scope.make("sequential");
      const broker = yield* makeProviderContinuationRequests.pipe(Scope.provide(owner));
      for (let i = 0; i < 64; i++) {
        expect(
          yield* broker.offer(
            request(
              `thread-${i}`,
              Effect.sync(() => {
                cleared++;
              }),
            ),
          ),
        ).toBe(true);
        yield* broker.take;
      }
      expect(yield* broker.offer(request("overflow"))).toBe(false);
      yield* Scope.close(owner, Exit.void);
      expect(cleared).toBe(64);
      expect(yield* broker.offer(request("closed"))).toBe(false);
    }),
  );
});

it("keeps a replacement Pi wake pending while the previous rejection is being recorded", async () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const broker = yield* ProviderContinuationRequests;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE projection_planning_workflows (summary_json TEXT, workflow_json TEXT, deleted_at TEXT)`;
      yield* sql`CREATE TABLE thread_orchestrator_runs (id TEXT PRIMARY KEY, active INTEGER)`;
      yield* sql`CREATE TABLE thread_orchestrator_submissions (run_id TEXT,thread_id TEXT,fenced INTEGER)`;
      yield* sql`CREATE TABLE workflow_background_launches (thread_id TEXT, activation_id TEXT,
        item_id TEXT, origin TEXT, instance TEXT, phase TEXT, handling TEXT, outcome TEXT,
        needs_result INTEGER, started INTEGER, consumer TEXT, PRIMARY KEY(thread_id,activation_id))`;
      const stage = JSON.stringify({
        implementation: { threadId: "thread", status: "implementing" },
      });
      yield* sql`INSERT INTO projection_planning_workflows VALUES (${stage},${stage},NULL)`;
      const checking = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let first = true;
      const old = {
        ...request("thread"),
        status: Effect.gen(function* () {
          if (first) {
            first = false;
            yield* Deferred.succeed(checking, undefined);
            yield* Deferred.await(finish);
          }
          return "closed" as const;
        }),
      };
      expect(yield* broker.offer(old)).toBe(true);
      yield* broker.take;
      const settling = yield* broker.settle(old).pipe(Effect.forkChild);
      yield* Deferred.await(checking);
      const next = { ...request("thread"), requestId: "replacement" };
      expect(yield* broker.offer(next)).toBe(true);
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(settling);
      expect(broker.pendingFor(next.threadId)).toBe(next);
      expect(
        yield* sql`SELECT item_id,outcome FROM workflow_background_launches ORDER BY rowid`,
      ).toEqual([
        { item_id: "thread", outcome: "interrupted" },
        { item_id: "replacement", outcome: "completed" },
      ]);
      // The worker must retain ownership during a transient rejection write failure.
      yield* sql`CREATE TRIGGER transient_failure BEFORE UPDATE ON workflow_background_launches
        BEGIN SELECT RAISE(ABORT, 'busy'); END`;
      const rejecting = yield* broker.settle(next).pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(broker.pendingFor(next.threadId)).toBe(next);
      yield* sql`DROP TRIGGER transient_failure`;
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(rejecting);
      expect(broker.pendingFor(next.threadId)).toBeUndefined();
      expect(
        yield* sql`SELECT outcome FROM workflow_background_launches WHERE item_id='replacement'`,
      ).toEqual([{ outcome: "interrupted" }]);
      // Settled requests may still occupy queue slots when the worker is behind.
      for (let i = 1; i < MAX_NATIVE_CONTINUATION_REQUESTS; i++) {
        const entry = request(`queued-${i}`);
        expect(yield* broker.offer(entry)).toBe(true);
        yield* broker.settle(entry);
      }
      const overflow = { ...request("thread"), requestId: "overflow" };
      expect(yield* broker.offer(overflow)).toBe(false);
      expect(broker.pendingFor(overflow.threadId)).toBeUndefined();
      expect(
        yield* sql`SELECT outcome FROM workflow_background_launches WHERE item_id='overflow'`,
      ).toEqual([{ outcome: "interrupted" }]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          ProviderContinuationRequestsLive.pipe(Layer.provideMerge(SqliteClient.layerMemory())),
          TestClock.layer(),
        ),
      ),
      Effect.scoped,
    ),
  ));

it("allows a subsequent wake after adoption without an old settlement removing the new owner", async () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeProviderContinuationRequests;
        let adopted = false;
        const old = {
          ...request("thread"),
          status: Effect.sync(() => (adopted ? ("adopted" as const) : ("pending" as const))),
        };
        yield* broker.offer(old);
        yield* broker.take;
        adopted = true;
        const next = request("thread");
        expect(yield* broker.offer(next)).toBe(true);
        yield* broker.settle(old);
        expect(yield* broker.offer(request("thread"))).toBe(false);
        expect(yield* broker.take).toBe(next);
      }),
    ),
  ));
