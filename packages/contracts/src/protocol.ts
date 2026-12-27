import { Schema } from "effect";
import { NonNegativeInt } from "./baseSchemas";

/** Bump when a client must decode a new union variant or persisted state shape. */
export const F5_PROTOCOL_VERSION = 63;
/**
 * Oldest client protocol this server still accepts. Raise it when a server change stops older
 * clients from decoding pushes or responses, or removes or tightens a request they send.
 * `bun scripts/check-protocol-compat.ts` enforces this; see docs/protocol-compatibility.md.
 */
export const F5_PROTOCOL_MIN_CLIENT = 60;
/**
 * Oldest server protocol this client still accepts on remote environments. Raise it when this
 * client can no longer decode what an older server sends. Local servers always match exactly.
 */
export const F5_PROTOCOL_MIN_SERVER = 60;
export const F5_PROTOCOL_HEADER = "X-F5-Protocol";
export const F5_PROTOCOL_QUERY = "protocol";
/** Carries the client's F5_PROTOCOL_MIN_SERVER so a server can refuse a client it is too old for. */
export const F5_PROTOCOL_MIN_SERVER_QUERY = "minServerProtocol";
export const F5_PROTOCOL_MIN_SERVER_HEADER = "X-F5-Min-Server-Protocol";
/** Protocol headers and values every private HTTP mutation sends; the CORS allowlist uses it. */
export const F5_PROTOCOL_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  [F5_PROTOCOL_HEADER]: String(F5_PROTOCOL_VERSION),
  [F5_PROTOCOL_MIN_SERVER_HEADER]: String(F5_PROTOCOL_MIN_SERVER),
};

/**
 * The first protocol version that serves a method. Unlisted methods exist at every protocol
 * inside the window. Clients refuse to send a listed method to an older remote server.
 */
export const WS_METHOD_SINCE_PROTOCOL: Readonly<Record<string, number>> = {
  "threadOrchestrator.attention": 62,
  "threadOrchestrator.sidebar": 63,
  "threadOrchestrator.get": 61,
  "threadOrchestrator.start": 61,
  "threadOrchestrator.control": 61,
  "threadOrchestrator.respond": 61,
  // Copy settings from another profile (Settings > Data & backup).
  "profiles.readSettingsTransfer": 56,
  "environments.test": 57,
  "environments.suggestHosts": 57,
  "environments.forwardPort": 58,
  "environments.closeForward": 58,
};

/** Whether a client and server at these protocols can talk inside the compatibility window. */
/**
 * Whether a client and server can talk. A server that reports no minimum client protocol
 * predates the window and accepts only its own protocol.
 */
export function protocolsCompatible(input: {
  readonly client: number;
  readonly clientMinServer: number;
  readonly server: number;
  readonly serverMinClient: number | undefined;
}): boolean {
  if (input.serverMinClient === undefined) return input.client === input.server;
  return input.client >= input.serverMinClient && input.server >= input.clientMinServer;
}
export const F5_UPGRADE_REQUIRED_CLOSE_CODE = 4426;
export const F5_UPGRADE_REQUIRED_MESSAGE = "F5 was updated. Reload to continue.";

export const ProtocolUpgradeRequired = Schema.Struct({
  error: Schema.Literal("upgrade-required"),
  protocolVersion: NonNegativeInt,
});

export const ProviderSendLimits = Schema.Struct({
  maxInputChars: NonNegativeInt,
  maxAttachmentBytes: Schema.optional(NonNegativeInt),
  maxFileBytes: Schema.optional(NonNegativeInt),
  maxImagesPerTurn: NonNegativeInt,
  maxImageBytes: NonNegativeInt,
  maxImageDataUrlChars: NonNegativeInt,
});
export type ProviderSendLimits = typeof ProviderSendLimits.Type;

export const ServerBootstrap = Schema.Struct({
  protocolVersion: NonNegativeInt,
  /** Oldest client protocol the server accepts; absent on servers older than the window. */
  minClientProtocolVersion: Schema.optional(NonNegativeInt),
  update: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      outcome: Schema.Literals(["committed", "rolled-back"]),
      version: Schema.String,
    }),
  ),
  capabilities: Schema.Array(Schema.String),
  uploadLimits: Schema.Struct({
    attachments: Schema.Struct({ enabled: Schema.Boolean, maxFileBytes: NonNegativeInt }),
  }),
  sendLimits: ProviderSendLimits,
  providerSendLimits: Schema.optional(Schema.Record(Schema.String, ProviderSendLimits)),
  attachmentLimits: Schema.optional(
    Schema.Struct({
      maxCount: NonNegativeInt,
      maxImageBytes: NonNegativeInt,
      maxImagesBytes: NonNegativeInt,
      maxFileBytes: NonNegativeInt,
      maxTotalBytes: NonNegativeInt,
      clientConcurrency: NonNegativeInt,
      serverConcurrency: NonNegativeInt,
      draftQuotaBytes: NonNegativeInt,
      profileQuotaBytes: NonNegativeInt,
    }),
  ),
});
export type ServerBootstrap = typeof ServerBootstrap.Type;
