import * as Path from "effect/Path";
import * as AcpError from "./errors";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";
import * as RpcClient from "effect/unstable/rpc/RpcClient";
import { AgentRpcs } from "./rpc";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { it, assert } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as AcpSchema from "./_generated/schema.gen";
import * as AcpProtocol from "./protocol";
import {
  encodeJsonl,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResponse,
} from "./_internal/shared";
import { makeInMemoryStdio, makeTerminationError, makeChildStdio } from "./_internal/stdio";

const SessionCancelNotification = jsonRpcNotification(
  "session/cancel",
  AcpSchema.CancelNotification,
);
const SessionUpdateNotification = jsonRpcNotification(
  "session/update",
  AcpSchema.SessionNotification,
);
const ElicitationCompleteNotification = jsonRpcNotification(
  "session/elicitation/complete",
  AcpSchema.ElicitationCompleteNotification,
);
const RequestPermissionRequest = jsonRpcRequest(
  "session/request_permission",
  AcpSchema.RequestPermissionRequest,
);
const RequestPermissionResponse = jsonRpcResponse(AcpSchema.RequestPermissionResponse);
const ExtRequest = jsonRpcRequest("x/test", Schema.Struct({ hello: Schema.String }));
const ExtResponse = jsonRpcResponse(Schema.Struct({ ok: Schema.Boolean }));

const mockPeerPath = Effect.map(Effect.service(Path.Path), (path) =>
  path.join(import.meta.dirname, "../test/fixtures/acp-mock-peer.ts"),
);

it.effect("delivers session notices through the wire decoder", () =>
  Effect.gen(function* () {
    const { stdio, input } = yield* makeInMemoryStdio();
    const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
      stdio,
      serverRequestMethods: new Set(),
    });
    yield* Queue.offer(
      input,
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "session-1",
            update: { sessionUpdate: "notice", severity: "warning", title: "Skipped skill" },
          },
        }) + "\n",
      ),
    );
    const notifications = yield* transport.incoming.pipe(Stream.take(1), Stream.runCollect);
    assert.equal(notifications[0]?._tag, "SessionUpdate");
    if (notifications[0]?._tag === "SessionUpdate") {
      assert.deepEqual(notifications[0].params.update, {
        sessionUpdate: "notice",
        severity: "warning",
        title: "Skipped skill",
      });
    }
  }).pipe(Effect.scoped),
);

it.effect("delivers cancelled tool notifications as failed through the wire decoder", () =>
  Effect.gen(function* () {
    const { stdio, input } = yield* makeInMemoryStdio();
    const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
      stdio,
      serverRequestMethods: new Set(),
    });
    for (const sessionUpdate of ["tool_call", "tool_call_update"] as const) {
      yield* Queue.offer(
        input,
        new TextEncoder().encode(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "session-1",
              update: {
                sessionUpdate,
                toolCallId: "tool-1",
                title: "Run sleep 60",
                kind: "execute",
                status: "cancelled",
              },
            },
          }) + "\n",
        ),
      );
    }
    const notifications = yield* transport.incoming.pipe(Stream.take(2), Stream.runCollect);
    assert.equal(notifications.length, 2);
    for (const notification of notifications) {
      assert.equal(notification._tag, "SessionUpdate");
      const params = notification.params as AcpSchema.SessionNotification;
      assert.equal((params.update as { status?: string }).status, "failed");
    }
  }).pipe(Effect.scoped),
);

for (const framing of ["complete", "split", "unterminated"] as const) {
  it.effect(`preserves a native JSON-RPC refusal in a ${framing} frame`, () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        nativeRequestErrors: true,
      });
      const pending = yield* transport
        .request("authenticate", {})
        .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
      const request = JSON.parse(yield* Queue.take(output));
      const message = "No browser is available here (fixture)";
      const frame = new TextEncoder().encode(
        JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message } }) +
          (framing === "unterminated" ? "" : "\n"),
      );
      if (framing === "split") yield* Queue.offer(input, frame.subarray(0, 6));
      yield* Queue.offer(input, framing === "split" ? frame.subarray(6) : frame);
      if (framing === "unterminated") yield* Queue.end(input);
      const error = yield* Fiber.join(pending);
      assert.instanceOf(error, AcpError.AcpRequestError);
      assert.equal(error.message, message);
    }).pipe(Effect.scoped),
  );
}

it.effect("delivers native and tagged failures to a typed authenticate request", () =>
  Effect.gen(function* () {
    const { stdio, input, output } = yield* makeInMemoryStdio();
    const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
      stdio,
      serverRequestMethods: new Set(),
      nativeRequestErrors: true,
    });
    const rpc = yield* RpcClient.make(AgentRpcs).pipe(
      Effect.provideService(RpcClient.Protocol, transport.clientProtocol),
    );
    const failure = { code: -32603, message: "fixture refusal" };
    for (const error of [
      failure,
      { ...failure, _tag: "Cause", data: [{ _tag: "Fail", error: failure }] },
    ]) {
      const pending = yield* rpc
        .authenticate({ methodId: "test" })
        .pipe(Effect.flip, Effect.forkScoped);
      const { id } = JSON.parse(yield* Queue.take(output));
      yield* Queue.offer(
        input,
        new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, error }) + "\n"),
      );
      assert.deepInclude(yield* Fiber.join(pending), failure);
    }
  }).pipe(Effect.scoped),
);

it.effect("preserves a tagged Effect defect when native errors are enabled", () =>
  Effect.gen(function* () {
    const { stdio, input } = yield* makeInMemoryStdio();
    const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
      stdio,
      serverRequestMethods: new Set(),
      nativeRequestErrors: true,
    });
    const received = yield* Deferred.make<unknown>();
    yield* transport.clientProtocol
      .run((message) => Deferred.succeed(received, message).pipe(Effect.asVoid))
      .pipe(Effect.forkScoped);
    yield* Queue.offer(
      input,
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          error: { _tag: "Defect", code: -32603, message: "fixture", data: "native defect" },
        }) + "\n",
      ),
    );
    assert.deepEqual(yield* Deferred.await(received), { _tag: "Defect", defect: "native defect" });
  }).pipe(Effect.scoped),
);
it("frames large fragmented lines and streaming UTF-8 without losing the tail", () => {
  const frame = AcpProtocol.makeAcpLineFramer();
  const chunk = "x".repeat(4096);
  for (let i = 0; i < 1024; i++) assert.equal(frame(chunk), "");
  const utf8 = new TextEncoder().encode("🙂");
  assert.equal(frame(utf8.slice(0, 2)), "");
  assert.equal(frame(utf8.slice(2)), "");
  assert.equal(frame("\nsecond\nthird"), chunk.repeat(1024) + "🙂\nsecond\n");
  assert.equal(frame("\n"), "third\n");
  assert.equal(frame("last"), "");
  assert.equal(frame(), "last\n");
  assert.equal(frame(), "");
});

it.effect(
  "bounds an unread diagnostic stream while delivering every notification to its handler",
  () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const delivered = yield* Deferred.make<void>();
      let count = 0;
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onNotification: () =>
          Effect.gen(function* () {
            if (++count === 100) yield* Deferred.succeed(delivered, undefined);
          }),
      });
      for (let index = 0; index < 100; index++) {
        yield* Queue.offer(
          input,
          yield* encodeJsonl(SessionUpdateNotification, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "session-1",
              update: {
                sessionUpdate: "plan",
                entries: [{ content: String(index), priority: "high", status: "in_progress" }],
              },
            },
          }),
        );
      }
      yield* Deferred.await(delivered);
      const retained = yield* transport.incoming.pipe(Stream.take(32), Stream.runCollect);
      assert.equal(count, 100);
      assert.equal(retained.length, 32);
      const first = retained[0]?.params as { update: { entries: Array<{ content: string }> } };
      assert.equal(first.update.entries[0]?.content, "68");
    }).pipe(Effect.scoped),
);

const makeHandle = (env?: Record<string, string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const command = ChildProcess.make("bun", ["run", yield* mockPeerPath], {
      cwd: path.join(import.meta.dirname, ".."),
      shell: false,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    return yield* spawner.spawn(command);
  });

it.layer(NodeServices.layer)("effect-acp protocol", (it) => {
  it.effect(
    "emits exact JSON-RPC notifications and decodes inbound session/update and elicitation completion",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
        });

        const notifications =
          yield* Deferred.make<ReadonlyArray<AcpProtocol.AcpIncomingNotification>>();
        yield* transport.incoming.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.flatMap((notificationChunk) => Deferred.succeed(notifications, notificationChunk)),
          Effect.forkScoped,
        );

        yield* transport.notify("session/cancel", { sessionId: "session-1" });
        const outbound = yield* Queue.take(output);
        assert.deepEqual(
          yield* Schema.decodeEffect(Schema.fromJsonString(SessionCancelNotification))(outbound),
          {
            jsonrpc: "2.0",
            method: "session/cancel",
            params: {
              sessionId: "session-1",
            },
          },
        );

        yield* Queue.offer(
          input,
          yield* encodeJsonl(SessionUpdateNotification, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "session-1",
              update: {
                sessionUpdate: "plan",
                entries: [
                  {
                    content: "Inspect repository",
                    priority: "high",
                    status: "in_progress",
                  },
                ],
              },
            },
          }),
        );

        yield* Queue.offer(
          input,
          yield* encodeJsonl(ElicitationCompleteNotification, {
            jsonrpc: "2.0",
            method: "session/elicitation/complete",
            params: {
              elicitationId: "elicitation-1",
            },
          }),
        );

        const [update, completion] = yield* Deferred.await(notifications);
        assert.equal(update?._tag, "SessionUpdate");
        assert.equal(completion?._tag, "ElicitationComplete");
      }),
  );

  it.effect("drops a session/update that fails to decode and keeps the session running", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const events: Array<AcpProtocol.AcpProtocolLogEvent> = [];
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        logIncoming: true,
        logger: (event) => Effect.sync(() => events.push(event)),
      });
      const received = yield* Deferred.make<AcpProtocol.AcpIncomingNotification>();
      yield* transport.incoming.pipe(
        Stream.take(1),
        Stream.runForEach((notification) => Deferred.succeed(received, notification)),
        Effect.forkScoped,
      );

      // A usage_update without its required fields, as a newer or buggy agent may send.
      yield* Queue.offer(
        input,
        new TextEncoder().encode(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "session-1", update: { sessionUpdate: "usage_update" } },
          })}\n`,
        ),
      );
      yield* Queue.offer(
        input,
        yield* encodeJsonl(SessionUpdateNotification, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "session-1",
            update: {
              sessionUpdate: "plan",
              entries: [{ content: "Still here", priority: "high", status: "in_progress" }],
            },
          },
        }),
      );

      const notification = yield* Deferred.await(received);
      assert.equal(notification._tag, "SessionUpdate");
      assert.isTrue(
        events.some(
          (event) =>
            event.stage === "decode_failed" &&
            (event.payload as { method?: string }).method === "session/update",
        ),
      );
    }),
  );

  it.effect("logs outgoing notifications when logOutgoing is enabled", () =>
    Effect.gen(function* () {
      const { stdio } = yield* makeInMemoryStdio();
      const events: Array<AcpProtocol.AcpProtocolLogEvent> = [];
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        logOutgoing: true,
        logger: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      });

      yield* transport.notify("session/cancel", { sessionId: "session-1" });

      assert.deepEqual(events, [
        {
          direction: "outgoing",
          stage: "decoded",
          payload: {
            _tag: "Request",
            id: "",
            tag: "session/cancel",
            payload: {
              sessionId: "session-1",
            },
            headers: [],
          },
        },
        {
          direction: "outgoing",
          stage: "raw",
          payload:
            '{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"session-1"},"id":"","headers":[]}\n',
        },
      ]);
    }),
  );

  it.effect("fails notification encoding through the declared ACP error channel", () =>
    Effect.gen(function* () {
      const { stdio } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });

      const bigintError = yield* transport.notify("x/test", 1n).pipe(Effect.flip);
      assert.instanceOf(bigintError, AcpError.AcpProtocolParseError);
      assert.equal(bigintError.detail, "Failed to encode ACP message");

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const circularError = yield* transport.notify("x/test", circular).pipe(Effect.flip);
      assert.instanceOf(circularError, AcpError.AcpProtocolParseError);
      assert.equal(circularError.detail, "Failed to encode ACP message");
    }),
  );

  it.effect("supports generic extension requests over the patched transport", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });

      const response = yield* transport
        .request("x/test", { hello: "world" })
        .pipe(Effect.forkScoped);
      const outbound = yield* Queue.take(output);
      assert.deepEqual(yield* Schema.decodeEffect(Schema.fromJsonString(ExtRequest))(outbound), {
        jsonrpc: "2.0",
        id: 1,
        method: "x/test",
        params: {
          hello: "world",
        },
        headers: [],
      });

      yield* Queue.offer(
        input,
        yield* encodeJsonl(ExtResponse, {
          jsonrpc: "2.0",
          id: 1,
          result: {
            ok: true,
          },
        }),
      );

      const resolved = yield* Fiber.join(response);
      assert.deepEqual(resolved, { ok: true });
    }),
  );

  it.effect("preserves zero-valued ids for inbound core client requests", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(["session/request_permission"]),
      });
      const inboundRequest = yield* Deferred.make<unknown>();

      yield* transport.serverProtocol
        .run((_clientId, message) => Deferred.succeed(inboundRequest, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      yield* Queue.offer(
        input,
        yield* encodeJsonl(RequestPermissionRequest, {
          jsonrpc: "2.0",
          id: 0,
          method: "session/request_permission",
          params: {
            sessionId: "session-1",
            toolCall: {
              toolCallId: "tool-1",
              title: "Allow mock action",
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
          headers: [],
        }),
      );

      const message = yield* Deferred.await(inboundRequest);
      assert.deepEqual(message, {
        _tag: "Request",
        id: "0",
        tag: "session/request_permission",
        payload: {
          sessionId: "session-1",
          toolCall: {
            toolCallId: "tool-1",
            title: "Allow mock action",
          },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        headers: [],
      });

      yield* transport.serverProtocol.send(0, {
        _tag: "Exit",
        requestId: "0",
        exit: {
          _tag: "Success",
          value: {
            outcome: {
              outcome: "selected",
              optionId: "allow",
            },
          },
        },
      });

      const outbound = yield* Queue.take(output);
      assert.deepEqual(
        yield* Schema.decodeEffect(Schema.fromJsonString(RequestPermissionResponse))(outbound),
        {
          jsonrpc: "2.0",
          id: 0,
          result: {
            outcome: {
              outcome: "selected",
              optionId: "allow",
            },
          },
        },
      );
    }),
  );

  it.effect("cleans up interrupted extension requests before a late response arrives", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });
      const lateResponse = yield* Deferred.make<unknown>();

      yield* transport.clientProtocol
        .run((message) => Deferred.succeed(lateResponse, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      const response = yield* transport
        .request("x/test", { hello: "world" })
        .pipe(Effect.forkScoped);
      const outbound = yield* Queue.take(output);
      assert.deepEqual(yield* Schema.decodeEffect(Schema.fromJsonString(ExtRequest))(outbound), {
        jsonrpc: "2.0",
        id: 1,
        method: "x/test",
        params: {
          hello: "world",
        },
        headers: [],
      });

      yield* Fiber.interrupt(response);
      yield* Queue.offer(
        input,
        yield* encodeJsonl(ExtResponse, {
          jsonrpc: "2.0",
          id: 1,
          result: {
            ok: true,
          },
        }),
      );

      const message = yield* Deferred.await(lateResponse);
      assert.deepEqual(message, {
        _tag: "Exit",
        requestId: "1",
        exit: {
          _tag: "Success",
          value: {
            ok: true,
          },
        },
      });
    }),
  );

  it.effect("routes a final response without a newline before stdout termination", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const logs: Array<AcpProtocol.AcpProtocolLogEvent> = [];
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        logIncoming: true,
        logger: (event) =>
          Effect.sync(() => {
            logs.push(event);
          }),
      });
      const pending = yield* transport.request("x/test", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(
        input,
        new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}'),
      );
      yield* Queue.end(input);
      assert.deepEqual(yield* Fiber.join(pending), { ok: true });
      assert.isTrue(
        logs.some(
          (event) =>
            event.direction === "incoming" &&
            event.stage === "decoded" &&
            Array.isArray(event.payload) &&
            event.payload.length > 0,
        ),
      );
    }),
  );

  it.effect("fails pending and later requests when stdout closes before process exit", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      const logs: Array<AcpProtocol.AcpProtocolLogEvent> = [];
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        terminationError: Effect.never,
        logIncoming: true,
        logger: (event) =>
          Effect.sync(() => {
            logs.push(event);
          }),
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport
        .request("x/test", {})
        .pipe(Effect.flip, Effect.orDie, Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(input, new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"result":'));
      yield* Queue.end(input);
      const error = yield* Deferred.await(termination);
      assert.instanceOf(error, AcpError.AcpTransportError);
      assert.isTrue(logs.some((event) => event.stage === "decode_failed"));
      assert.include(error.message, "input stream ended");
      assert.strictEqual(yield* Fiber.join(pending), error);
      assert.strictEqual(
        yield* transport.request("x/test", {}).pipe(Effect.flip, Effect.orDie),
        error,
      );
      assert.strictEqual(
        yield* transport.notify("session/cancel", { sessionId: "session-1" }).pipe(Effect.flip),
        error,
      );
    }),
  );

  it.effect("propagates the real child exit code when the input stream ends", () =>
    Effect.gen(function* () {
      const handle = yield* makeHandle({ ACP_MOCK_EXIT_IMMEDIATELY_CODE: "7" });
      const firstMessage = yield* Deferred.make<unknown>();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio: makeChildStdio(handle),
        terminationError: makeTerminationError(handle),
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      yield* transport.clientProtocol
        .run((message) => Deferred.succeed(firstMessage, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      const message = yield* Deferred.await(firstMessage);
      const exitError = yield* Deferred.await(termination);
      assert.instanceOf(exitError, AcpError.AcpProcessExitedError);
      assert.equal((exitError as AcpError.AcpProcessExitedError).code, 7);
      assert.equal((message as { readonly _tag?: string })._tag, "ClientProtocolError");
      const defect = (message as { readonly error: { readonly reason: unknown } }).error.reason as {
        readonly _tag: string;
        readonly cause: unknown;
      };
      assert.equal(defect._tag, "RpcClientDefect");
      assert.instanceOf(defect.cause, AcpError.AcpProcessExitedError);
      assert.equal((defect.cause as AcpError.AcpProcessExitedError).code, 7);
    }),
  );

  it.effect("does not emit a second process-exit error after a decode failure", () =>
    Effect.gen(function* () {
      const handle = yield* makeHandle({
        ACP_MOCK_MALFORMED_OUTPUT: "1",
        ACP_MOCK_MALFORMED_OUTPUT_EXIT_CODE: "23",
      });
      const terminationCalls = yield* Ref.make(0);
      const firstMessage = yield* Deferred.make<unknown>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio: makeChildStdio(handle),
        terminationError: makeTerminationError(handle),
        serverRequestMethods: new Set(),
        onTermination: () => Ref.update(terminationCalls, (count) => count + 1),
      });

      yield* transport.clientProtocol
        .run((message) => Deferred.succeed(firstMessage, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      const message = yield* Deferred.await(firstMessage);
      assert.equal(yield* Ref.get(terminationCalls), 1);
      assert.equal((message as { readonly _tag?: string })._tag, "ClientProtocolError");
      const defect = (message as { readonly error: { readonly reason: unknown } }).error.reason as {
        readonly _tag: string;
        readonly cause: unknown;
      };
      assert.equal(defect._tag, "RpcClientDefect");
      assert.instanceOf(defect.cause, AcpError.AcpProtocolParseError);
    }),
  );

  it.effect("fails pending extension requests with the propagated exit code", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        terminationError: Effect.succeed(new AcpError.AcpProcessExitedError({ code: 0 })),
        serverRequestMethods: new Set(),
      });

      const response = yield* transport
        .request("x/test", { hello: "world" })
        .pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.end(input);

      const error = yield* Fiber.join(response).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected request to fail after process exit"),
        }),
      );
      assert.instanceOf(error, AcpError.AcpProcessExitedError);
      assert.equal(error.code, 0);
    }),
  );
});
