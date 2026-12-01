import { CommandId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqliteClient from "../../persistence/NodeSqliteClient.ts";
import { nextTurnQueueRoutes } from "./nextTurnQueueRoutes.ts";

it.layer(SqliteClient.layerMemory())("discard queued delivery", (it) => {
  for (const scenario of ["last", "remaining delivery", "racing dispatcher"] as const) {
    it.effect(scenario, () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.makeUnsafe(scenario);
        const started = yield* Deferred.make<void>();
        const first = CommandId.makeUnsafe("first");
        const second = CommandId.makeUnsafe("second");
        yield* sql`CREATE TABLE IF NOT EXISTS deliveries (command_id TEXT PRIMARY KEY, state TEXT NOT NULL)`;
        yield* sql`CREATE TABLE IF NOT EXISTS items (command_id TEXT PRIMARY KEY)`;
        yield* sql`CREATE TABLE IF NOT EXISTS holds (kind TEXT PRIMARY KEY, token TEXT)`;
        yield* sql`DELETE FROM deliveries`;
        yield* sql`DELETE FROM items`;
        yield* sql`DELETE FROM holds`;
        yield* sql`INSERT INTO deliveries VALUES (${first}, 'ambiguous')`;
        yield* sql`INSERT INTO items VALUES (${first})`;
        if (scenario !== "last") yield* sql`INSERT INTO items VALUES (${second})`;
        if (scenario === "remaining delivery")
          yield* sql`INSERT INTO deliveries VALUES (${second}, 'rejected')`;

        const routes = nextTurnQueueRoutes({
          sql,
          runtime: Effect.succeed({
            nextTurnQueueDispatcher: {
              getBlockingDelivery: () =>
                sql<{ commandId: CommandId; state: string }>`
                SELECT command_id AS "commandId", state FROM deliveries
                WHERE state IN ('ambiguous', 'rejected') ORDER BY command_id LIMIT 1
              `.pipe(Effect.map(([row]) => (row ? { ...row, deliveryId: row.commandId } : null))),
              reconcileDeliveryPause: () => Effect.void,
              notify: () => Effect.void,
              getSnapshot: () => Effect.void,
            },
            providerTurnDeliveryWorker: {
              discard: (_threadId: ThreadId, deliveryId: CommandId) =>
                Effect.gen(function* () {
                  yield* sql`UPDATE deliveries SET state = 'abandoned' WHERE command_id = ${deliveryId}`;
                  yield* Deferred.succeed(started, undefined);
                  yield* Effect.yieldNow;
                  return { commandId: deliveryId };
                }),
            },
          }) as never,
          nextTurnQueueStore: {
            discardDelivery: ({ commandId }: { commandId: CommandId }) =>
              sql`DELETE FROM items WHERE command_id = ${commandId}`,
            listByThread: () => sql`SELECT * FROM items`.pipe(Effect.map((items) => ({ items }))),
            placeHold: ({ kind, token }: { kind: string; token?: string }) =>
              sql`INSERT INTO holds VALUES (${kind}, ${token ?? null})`,
          } as never,
          providerService: {} as never,
          getNextTurnQueueSnapshot: () => Effect.die("unused"),
          submitTurnSubmission: () => Effect.die("unused"),
        });
        const observe = Deferred.await(started).pipe(
          Effect.andThen(sql`SELECT kind, token FROM holds`),
        );
        const observer = yield* observe.pipe(Effect.forkScoped({ startImmediately: true }));
        const method = WS_METHODS.nextTurnQueueDiscardDelivery;
        yield* routes[method]({ _tag: method, threadId }, {} as never);
        const expected =
          scenario === "last"
            ? []
            : scenario === "remaining delivery"
              ? [{ kind: "delivery", token: second }]
              : [{ kind: "user", token: null }];
        assert.deepEqual(yield* Fiber.join(observer), expected);
        assert.deepEqual(yield* sql`SELECT kind, token FROM holds`, expected);
      }),
    );
  }
});
