import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Stdio from "effect/Stdio";
import * as RpcClient from "effect/unstable/rpc/RpcClient";
import * as RpcClientError from "effect/unstable/rpc/RpcClientError";
import * as RpcMessage from "effect/unstable/rpc/RpcMessage";
import * as RpcSerialization from "effect/unstable/rpc/RpcSerialization";
import * as RpcServer from "effect/unstable/rpc/RpcServer";

import * as AcpSchema from "./schema";
import { CLIENT_METHODS } from "./_generated/meta.gen";
import * as AcpError from "./errors";
import { isolateNotificationHandler } from "./_internal/shared";

export interface AcpProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

export type AcpIncomingNotification =
  | {
      readonly _tag: "SessionUpdate";
      readonly method: typeof CLIENT_METHODS.session_update;
      readonly params: typeof AcpSchema.SessionNotification.Type;
    }
  | {
      readonly _tag: "ElicitationComplete";
      readonly method: typeof CLIENT_METHODS.session_elicitation_complete | "elicitation/complete";
      readonly params: typeof AcpSchema.ElicitationCompleteNotification.Type;
    }
  | {
      readonly _tag: "ExtNotification";
      readonly method: string;
      readonly params: unknown;
    };

export interface AcpPatchedProtocolOptions {
  readonly nativeRequestErrors?: boolean;
  readonly stdio: Stdio.Stdio;
  readonly terminationError?: Effect.Effect<AcpError.AcpError>;
  readonly serverRequestMethods: ReadonlySet<string>;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (event: AcpProtocolLogEvent) => Effect.Effect<void, never>;
  readonly onNotification?: (
    notification: AcpIncomingNotification,
  ) => Effect.Effect<void, AcpError.AcpError, never>;
  readonly onExtRequest?: (
    method: string,
    params: unknown,
  ) => Effect.Effect<unknown, AcpError.AcpError, never>;
  readonly onTermination?: (error: AcpError.AcpError) => Effect.Effect<void, never, never>;
}

export interface AcpPatchedProtocol {
  readonly clientProtocol: RpcClient.Protocol["Service"];
  readonly serverProtocol: RpcServer.Protocol["Service"];
  readonly incoming: Stream.Stream<AcpIncomingNotification>;
  readonly request: (method: string, payload: unknown) => Effect.Effect<unknown, AcpError.AcpError>;
  readonly notify: (method: string, payload: unknown) => Effect.Effect<void, AcpError.AcpError>;
}

const decodeSessionUpdateSchema = Schema.decodeUnknownEffect(AcpSchema.SessionNotification);
const decodeSessionUpdate = (payload: unknown) => {
  // Some agents send cancelled even though the pinned ACP schema has no such status.
  // Keep the compatibility mapping specific to tool calls; validate everything else.
  // Persisted rawPayload also contains the normalized status; incoming wire logs retain the original.
  if (typeof payload === "object" && payload !== null && "update" in payload) {
    const update = payload.update;
    if (
      typeof update === "object" &&
      update !== null &&
      "sessionUpdate" in update &&
      (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
      "status" in update &&
      update.status === "cancelled"
    ) {
      return decodeSessionUpdateSchema({ ...payload, update: { ...update, status: "failed" } });
    }
  }
  return decodeSessionUpdateSchema(payload);
};
const decodeElicitationComplete = Schema.decodeUnknownEffect(
  AcpSchema.ElicitationCompleteNotification,
);
const parserFactory = RpcSerialization.ndJsonRpc();
const decoder = new TextDecoder();

/** Scan only newly received text; incomplete large lines must not be rescanned. */
export function makeAcpLineFramer() {
  const utf8 = new TextDecoder();
  let buffer = "";
  return (bytes?: string | Uint8Array): string => {
    if (bytes === undefined) {
      const tail = buffer + utf8.decode();
      buffer = "";
      return tail.trim() ? tail + "\n" : "";
    }
    const chunk = typeof bytes === "string" ? bytes : utf8.decode(bytes, { stream: true });
    const end = chunk.lastIndexOf("\n");
    if (end === -1) {
      buffer += chunk;
      return "";
    }
    const complete = buffer + chunk.slice(0, end + 1);
    buffer = chunk.slice(end + 1);
    return complete;
  };
}

function normalizeAcpWireMessages(
  data: string | Uint8Array,
  messages: ReadonlyArray<RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded>,
  nativeRequestErrors: boolean,
): ReadonlyArray<RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded> {
  if (messages.length === 0) {
    return messages;
  }

  const raw = typeof data === "string" ? data : decoder.decode(data);
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length !== messages.length) {
    return messages;
  }

  let parsed: ReadonlyArray<unknown>;
  try {
    parsed = lines.map((line) => JSON.parse(line) as unknown);
  } catch {
    return messages;
  }

  return messages.map((message, index) => {
    const rawMessage = parsed[index];
    // Effect represents a plain JSON-RPC error as a defect. ACP methods declare
    // that same wire object as their typed failure. Preserve Effect's own tagged envelopes.
    if (
      nativeRequestErrors &&
      message._tag === "Exit" &&
      message.exit._tag === "Failure" &&
      rawMessage &&
      typeof rawMessage === "object" &&
      "error" in rawMessage &&
      isProtocolError(rawMessage.error) &&
      !("_tag" in rawMessage.error)
    ) {
      return {
        ...message,
        exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: rawMessage.error }] },
      };
    }
    if (
      message._tag !== "Request" ||
      message.id !== "" ||
      typeof rawMessage !== "object" ||
      rawMessage === null ||
      !("id" in rawMessage) ||
      rawMessage.id !== 0 ||
      !("method" in rawMessage)
    ) {
      return message;
    }

    return {
      ...message,
      id: "0",
    };
  });
}

/**
 * First id for typed Effect RPC requests. Starts within signed int32 for SDKs that reject
 * larger numeric ids (the Kotlin ACP SDK decodes ids as `Int`), while staying far above
 * extension ids, which count up from 1.
 */
export const RPC_REQUEST_ID_START = 1n << 30n;

export const makeAcpPatchedProtocol = Effect.fn("makeAcpPatchedProtocol")(function* (
  options: AcpPatchedProtocolOptions,
): Effect.fn.Return<AcpPatchedProtocol, never, Scope.Scope> {
  const parser = parserFactory.makeUnsafe();
  const frameLines = makeAcpLineFramer();
  const serverQueue = yield* Queue.unbounded<RpcMessage.FromClientEncoded>();
  const clientQueue = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  // The handler delivers every notification. This secondary diagnostic stream may have no reader.
  const notificationQueue = yield* Queue.sliding<AcpIncomingNotification>(32);
  const disconnects = yield* Queue.unbounded<number>();
  const outgoing = yield* Queue.unbounded<string | Uint8Array, Cause.Done<void>>();
  const nextRequestId = yield* Ref.make(1n);
  const terminationHandled = yield* Ref.make(false);
  let terminalError: AcpError.AcpError | undefined;
  const extPending = yield* Ref.make(
    new Map<string, Deferred.Deferred<unknown, AcpError.AcpError>>(),
  );
  // Method of each inbound core request awaiting its response, for diagnostics only.
  const serverRequestMethodsById = new Map<string, string>();

  const logProtocol = (event: AcpProtocolLogEvent) => {
    if (event.direction === "incoming" && !options.logIncoming) {
      return Effect.void;
    }
    if (event.direction === "outgoing" && !options.logOutgoing) {
      return Effect.void;
    }
    return (
      options.logger?.(event) ??
      Effect.logDebug("ACP protocol event").pipe(Effect.annotateLogs({ event }))
    );
  };

  const offerOutgoing = Effect.fn("offerOutgoing")(function* (
    message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
  ) {
    if (terminalError) return yield* Effect.fail(terminalError);
    yield* logProtocol({
      direction: "outgoing",
      stage: "decoded",
      payload: message,
    });

    const encoded = yield* Effect.try({
      try: () => parser.encode(message),
      catch: (cause) =>
        new AcpError.AcpProtocolParseError({
          detail: "Failed to encode ACP message",
          cause,
        }),
    });

    if (encoded) {
      yield* logProtocol({
        direction: "outgoing",
        stage: "raw",
        payload: typeof encoded === "string" ? encoded : new TextDecoder().decode(encoded),
      });

      yield* Queue.offer(outgoing, encoded).pipe(Effect.asVoid);
    }
  });

  const resolveExtPending = (
    requestId: string,
    onFound: (deferred: Deferred.Deferred<unknown, AcpError.AcpError>) => Effect.Effect<void>,
  ) =>
    Ref.modify(extPending, (pending) => {
      const deferred = pending.get(requestId);
      if (!deferred) {
        return [Effect.void, pending] as const;
      }
      const next = new Map(pending);
      next.delete(requestId);
      return [onFound(deferred), next] as const;
    }).pipe(Effect.flatten);

  const removeExtPending = (requestId: string) =>
    Ref.update(extPending, (pending) => {
      if (!pending.has(requestId)) {
        return pending;
      }
      const next = new Map(pending);
      next.delete(requestId);
      return next;
    });

  const completeExtPendingFailure = (requestId: string, error: AcpError.AcpError) =>
    resolveExtPending(requestId, (deferred) => Deferred.fail(deferred, error));

  const completeExtPendingSuccess = (requestId: string, value: unknown) =>
    resolveExtPending(requestId, (deferred) => Deferred.succeed(deferred, value));

  const failAllExtPending = (error: AcpError.AcpError) =>
    Ref.getAndSet(extPending, new Map()).pipe(
      Effect.flatMap((pending) =>
        Effect.forEach([...pending.values()], (deferred) => Deferred.fail(deferred, error), {
          discard: true,
        }),
      ),
    );

  const dispatchNotification = (notification: AcpIncomingNotification) => {
    const handler = options.onNotification;
    return Queue.offer(notificationQueue, notification).pipe(
      Effect.andThen(
        handler ? isolateNotificationHandler(() => handler(notification)) : Effect.void,
      ),
      Effect.asVoid,
    );
  };

  const emitClientProtocolError = (error: AcpError.AcpError) =>
    Queue.offer(clientQueue, {
      _tag: "ClientProtocolError",
      error: new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: error.message,
          cause: error,
        }),
      }),
    }).pipe(Effect.asVoid);

  const handleTermination = (classify: () => Effect.Effect<AcpError.AcpError | undefined>) =>
    Ref.modify(terminationHandled, (handled) => {
      if (handled) {
        return [Effect.void, true] as const;
      }
      return [
        Effect.gen(function* () {
          yield* Queue.offer(disconnects, 0);
          const error = yield* classify();
          if (!error) {
            return;
          }
          terminalError = error;
          yield* failAllExtPending(error);
          yield* emitClientProtocolError(error);
          if (options.onTermination) {
            yield* options.onTermination(error);
          }
        }),
        true,
      ] as const;
    }).pipe(Effect.flatten);

  const respondWithSuccess = (requestId: string, value: unknown) =>
    offerOutgoing({
      _tag: "Exit",
      requestId,
      exit: {
        _tag: "Success",
        value,
      },
    });

  const respondWithError = (requestId: string, error: AcpError.AcpRequestError) =>
    offerOutgoing({
      _tag: "Exit",
      requestId,
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: error.toProtocolError(),
          },
        ],
      },
    });

  const handleExtRequest = (message: RpcMessage.RequestEncoded) => {
    const handler = options.onExtRequest;
    if (!handler) {
      return respondWithError(message.id, AcpError.AcpRequestError.methodNotFound(message.tag));
    }
    return Effect.suspend(() => handler(message.tag, message.payload)).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => {
          if (Cause.hasInterrupts(cause)) return Effect.interrupt;
          const failure = Cause.hasDies(cause) ? Option.none() : Cause.findErrorOption(cause);
          if (Option.isSome(failure))
            return respondWithError(message.id, normalizeToRequestError(failure.value));
          return Effect.logError(
            `ACP extension request handler failed for '${message.tag}'`,
            cause,
          ).pipe(
            Effect.andThen(respondWithError(message.id, AcpError.AcpRequestError.internalError())),
          );
        },
        onSuccess: (value) => respondWithSuccess(message.id, value),
      }),
    );
  };

  const warnedDecodeFailures = new Set<string>();
  // A notification has no reply to fail, so one the schema rejects is logged and dropped.
  // Ending the connection over it would kill a working session because one update, possibly
  // from a newer spec, did not parse. An agent repeats a bad shape on every update, so each
  // method is warned about once per connection. The payload is never logged.
  const dropUndecodableNotification = (method: string) => () => {
    const diagnostics = { method, detail: `Invalid ${method} notification payload` };
    const firstOfItsKind = !warnedDecodeFailures.has(method);
    warnedDecodeFailures.add(method);
    return logProtocol({
      direction: "incoming",
      stage: "decode_failed",
      payload: diagnostics,
    }).pipe(
      Effect.andThen(
        firstOfItsKind
          ? Effect.logWarning("Dropped an ACP notification that failed to decode").pipe(
              Effect.annotateLogs(diagnostics),
            )
          : Effect.void,
      ),
    );
  };

  const handleRequestEncoded = (message: RpcMessage.RequestEncoded) => {
    if (message.id === "") {
      if (message.tag === CLIENT_METHODS.session_update) {
        return decodeSessionUpdate(message.payload).pipe(
          Effect.matchEffect({
            onFailure: dropUndecodableNotification(CLIENT_METHODS.session_update),
            onSuccess: (params) =>
              dispatchNotification({
                _tag: "SessionUpdate",
                method: CLIENT_METHODS.session_update,
                params,
              }),
          }),
        );
      }
      if (
        message.tag === CLIENT_METHODS.session_elicitation_complete ||
        message.tag === "elicitation/complete"
      ) {
        const method = message.tag;
        return decodeElicitationComplete(message.payload).pipe(
          Effect.matchEffect({
            onFailure: dropUndecodableNotification(method),
            onSuccess: (params) =>
              dispatchNotification({ _tag: "ElicitationComplete", method, params }),
          }),
        );
      }
      return dispatchNotification({
        _tag: "ExtNotification",
        method: message.tag,
        params: message.payload,
      });
    }

    if (!options.serverRequestMethods.has(message.tag)) {
      return handleExtRequest(message).pipe(
        Effect.catch(() => respondWithError(message.id, AcpError.AcpRequestError.internalError())),
        Effect.asVoid,
      );
    }

    serverRequestMethodsById.set(message.id, message.tag);
    return Queue.offer(serverQueue, message).pipe(Effect.asVoid);
  };

  // Handlers turn their own defects into a typed `Fail` (see `runHandler`), so a response whose
  // cause has a `Die` and no `Fail` failed in the RPC layer: decoding the payload, encoding the
  // handler's response, or a defect alongside an interrupt. The agent sees that as an error and
  // may stop the turn, so leave a trace here. The defect text and payload are never logged: they
  // can hold command lines and file contents.
  const warnOnRpcLayerFailure = (response: RpcMessage.FromServerEncoded) => {
    if (response._tag !== "Exit") return Effect.void;
    const method = serverRequestMethodsById.get(response.requestId);
    serverRequestMethodsById.delete(response.requestId);
    const exit = response.exit;
    if (
      exit._tag !== "Failure" ||
      !exit.cause.some((reason) => reason._tag === "Die") ||
      exit.cause.some((reason) => reason._tag === "Fail")
    )
      return Effect.void;
    return Effect.logWarning(
      "ACP request failed outside its handler (payload decode or response encode)",
      {
        method: method ?? "unknown",
        requestId: response.requestId,
      },
    );
  };

  const handleExitEncoded = (message: RpcMessage.ResponseExitEncoded) =>
    Ref.get(extPending).pipe(
      Effect.flatMap((pending) => {
        if (!pending.has(message.requestId)) {
          return Queue.offer(clientQueue, message).pipe(Effect.asVoid);
        }
        if (message.exit._tag === "Success") {
          return completeExtPendingSuccess(message.requestId, message.exit.value);
        }
        const failure = message.exit.cause.find((entry) => entry._tag === "Fail");
        if (failure && isProtocolError(failure.error)) {
          return completeExtPendingFailure(
            message.requestId,
            AcpError.AcpRequestError.fromProtocolError(failure.error),
          );
        }
        return completeExtPendingFailure(
          message.requestId,
          AcpError.AcpRequestError.internalError("Extension request failed"),
        );
      }),
    );

  const routeDecodedMessage = (
    message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
  ): Effect.Effect<void, AcpError.AcpError> => {
    switch (message._tag) {
      case "Request":
        return handleRequestEncoded(message);
      case "Exit":
        return handleExitEncoded(message);
      case "Chunk":
        return Ref.get(extPending).pipe(
          Effect.flatMap((pending) =>
            pending.has(message.requestId)
              ? completeExtPendingFailure(
                  message.requestId,
                  AcpError.AcpRequestError.internalError(
                    "Streaming extension responses are not supported",
                  ),
                )
              : Queue.offer(clientQueue, message).pipe(Effect.asVoid),
          ),
        );
      case "Defect":
      case "ClientProtocolError":
      case "Pong":
        return Queue.offer(clientQueue, message).pipe(Effect.asVoid);
      case "Interrupt":
        // An interrupted request may never get an `Exit` to clean up after.
        serverRequestMethodsById.delete(message.requestId);
        return Queue.offer(serverQueue, message).pipe(Effect.asVoid);
      case "Eof":
        serverRequestMethodsById.clear();
        return Queue.offer(serverQueue, message).pipe(Effect.asVoid);
      case "Ack":
      case "Ping":
        return Queue.offer(serverQueue, message).pipe(Effect.asVoid);
    }
  };

  yield* options.stdio.stdin.pipe(
    Stream.runForEach((data) =>
      (options.logIncoming
        ? logProtocol({
            direction: "incoming",
            stage: "raw",
            payload: typeof data === "string" ? data : new TextDecoder().decode(data),
          })
        : Effect.void
      ).pipe(
        Effect.flatMap(() =>
          Effect.try({
            try: () => {
              const complete = frameLines(data);
              if (!complete) return [];
              return normalizeAcpWireMessages(
                complete,
                parser.decode(complete) as ReadonlyArray<
                  RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded
                >,
                options.nativeRequestErrors === true,
              );
            },
            catch: (cause) =>
              new AcpError.AcpProtocolParseError({
                detail: "Failed to decode ACP wire message",
                cause,
              }),
          }),
        ),
        Effect.tap((messages) =>
          logProtocol({
            direction: "incoming",
            stage: "decoded",
            payload: messages,
          }),
        ),
        Effect.tapErrorTag("AcpProtocolParseError", (error) =>
          logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: {
              detail: error.detail,
              cause: error.cause,
            },
          }),
        ),
        Effect.flatMap((messages) =>
          Effect.forEach(messages, routeDecodedMessage, {
            discard: true,
          }),
        ),
      ),
    ),
    Effect.andThen(
      Effect.suspend(() => {
        const tail = frameLines();
        let messages: ReadonlyArray<RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded>;
        try {
          messages = normalizeAcpWireMessages(
            tail,
            parser.decode(tail) as typeof messages,
            options.nativeRequestErrors === true,
          );
        } catch (cause) {
          // A truncated final frame is better explained by the child's exit status.
          return logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: { detail: "Failed to decode final ACP wire message", cause },
          });
        }
        return logProtocol({ direction: "incoming", stage: "decoded", payload: messages }).pipe(
          Effect.andThen(Effect.forEach(messages, routeDecodedMessage, { discard: true })),
        );
      }),
    ),
    Effect.matchCauseEffect({
      onFailure: (cause) => {
        if (Cause.hasInterrupts(cause)) return Effect.interrupt;
        const failure = Cause.findErrorOption(cause);
        const error = Option.isSome(failure) ? failure.value : Cause.squash(cause);
        const normalized: AcpError.AcpError = Schema.is(AcpError.AcpError)(error)
          ? error
          : new AcpError.AcpTransportError({
              detail: error instanceof Error ? error.message : String(error),
              cause: error,
            });
        return handleTermination(() => Effect.succeed(normalized));
      },
      onSuccess: () =>
        handleTermination(() => {
          const ended = new AcpError.AcpTransportError({
            detail: "ACP input stream ended",
            cause: new Error("ACP input stream ended"),
          });
          if (!options.terminationError) return Effect.succeed(ended);
          // Stdout may close while the process stays alive. Retain exit diagnostics
          // when available, but never leave requests waiting for that process.
          return options.terminationError.pipe(
            Effect.timeoutOption("250 millis"),
            Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
            Effect.map(Option.getOrElse(() => ended)),
          );
        }),
    }),
    Effect.forkScoped,
  );

  yield* Stream.fromQueue(outgoing).pipe(Stream.run(options.stdio.stdout), Effect.forkScoped);

  const clientProtocol = yield* RpcClient.Protocol.make((write) =>
    Stream.fromQueue(clientQueue).pipe(
      Stream.runForEach((message) => write(message)),
      Effect.forkScoped,
      Effect.as({
        send: (request) => offerOutgoing(request).pipe(Effect.mapError(toRpcClientError)),
        supportsAck: true,
        supportsTransferables: false,
      }),
    ),
  );

  const serverProtocol = yield* RpcServer.Protocol.make((write) =>
    Stream.fromQueue(serverQueue).pipe(
      Stream.runForEach((message) => write(0, message)),
      Effect.forkScoped,
      Effect.as({
        disconnects,
        send: (_clientId, response) =>
          warnOnRpcLayerFailure(response).pipe(
            Effect.andThen(offerOutgoing(response)),
            Effect.orDie,
          ),
        end: (_clientId) => Queue.end(outgoing),
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: true,
      }),
    ),
  );

  const sendNotification = Effect.fn("sendNotification")(function* (
    method: string,
    payload: unknown,
  ) {
    yield* offerOutgoing({
      _tag: "Request",
      id: "",
      tag: method,
      payload,
      headers: [],
    });
  });

  const sendRequest = Effect.fn("sendRequest")(function* (method: string, payload: unknown) {
    const requestId = yield* Ref.modify(
      nextRequestId,
      (current) => [current, current + 1n] as const,
    );
    const deferred = yield* Deferred.make<unknown, AcpError.AcpError>();
    yield* Ref.update(extPending, (pending) => new Map(pending).set(String(requestId), deferred));
    yield* offerOutgoing({
      _tag: "Request",
      id: String(requestId),
      tag: method,
      payload,
      headers: [],
    }).pipe(
      Effect.catch((error) =>
        removeExtPending(String(requestId)).pipe(Effect.andThen(Effect.fail(error))),
      ),
    );
    return yield* Deferred.await(deferred).pipe(
      Effect.onInterrupt(() => removeExtPending(String(requestId))),
    );
  });

  return {
    clientProtocol,
    serverProtocol,
    get incoming() {
      return Stream.fromQueue(notificationQueue);
    },
    request: sendRequest,
    notify: sendNotification,
  } satisfies AcpPatchedProtocol;
});

function isProtocolError(
  value: unknown,
): value is { code: number; message: string; data?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "number" &&
    "message" in value &&
    typeof value.message === "string"
  );
}

function normalizeToRequestError(error: AcpError.AcpError): AcpError.AcpRequestError {
  return Schema.is(AcpError.AcpRequestError)(error)
    ? error
    : AcpError.AcpRequestError.internalError(error.message);
}

function toRpcClientError(error: AcpError.AcpError): RpcClientError.RpcClientError {
  return new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: error.message,
      cause: error,
    }),
  });
}
