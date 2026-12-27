import { updateBootstrapOutcome } from "../distribution/activation";
import { remoteEnvironmentsEnabled } from "../remoteEnvironments/enabled";
import {
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_IMAGE_BYTES,
  ATTACHMENT_MAX_IMAGES_BYTES,
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_TURN_BYTES,
  ATTACHMENT_CLIENT_UPLOAD_CONCURRENCY,
  ATTACHMENT_SERVER_UPLOAD_CONCURRENCY,
  ATTACHMENT_DRAFT_QUOTA_BYTES,
  ATTACHMENT_PROFILE_QUOTA_BYTES,
} from "@t3tools/contracts";
import { providerMaxImages, providerMaxAttachmentBytes } from "@t3tools/shared/attachmentLimits";
import { KNOWN_PROVIDER_KINDS } from "@t3tools/contracts";
import {
  F5_PROTOCOL_MIN_CLIENT,
  F5_PROTOCOL_VERSION,
  protocolsCompatible,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ServerBootstrap,
} from "@t3tools/contracts";

const sendLimits = {
  maxInputChars: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  maxAttachmentBytes: ATTACHMENT_MAX_TURN_BYTES,
  maxFileBytes: ATTACHMENT_MAX_FILE_BYTES,
  maxImagesPerTurn: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  maxImageBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  maxImageDataUrlChars: PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS,
};

/**
 * The bootstrap a server instance advertises. `remoteEnvironments` says whether that instance
 * actually runs the service, so clients never see the capability without its routes.
 */
export const serverBootstrap = (options: {
  readonly localCoordinator?: boolean;
  readonly remoteEnvironments: boolean;
}): ServerBootstrap => ({
  ...SERVER_BOOTSTRAP,
  capabilities: [
    ...(options.remoteEnvironments ? ["remote-environments"] : []),
    ...(options.localCoordinator
      ? ["thread-orchestrator", "thread-orchestrator-attention", "thread-orchestrator-sidebar"]
      : []),
    ...SERVER_BOOTSTRAP.capabilities.filter((capability) => capability !== "remote-environments"),
  ],
});

/** The bootstrap of a server whose remote environments follow the flag and loaded cleanly. */
export const SERVER_BOOTSTRAP: ServerBootstrap = {
  protocolVersion: F5_PROTOCOL_VERSION,
  minClientProtocolVersion: F5_PROTOCOL_MIN_CLIENT,
  ...(updateBootstrapOutcome() ? { update: updateBootstrapOutcome() } : {}),
  capabilities: [
    ...(remoteEnvironmentsEnabled() ? ["remote-environments"] : []),
    "image-attachments",
    "custom-model-metadata",
    "assistant-quotes",
    "repository-issue-links",
    "git-status-progress",
    "resource-usage",
    "resource-controls",
    ...(process.versions.bun ? [] : ["cpu-profile"]),
    // A started thread may switch providers; the server hands the conversation off.
    "provider-context-handoff",
    // On by default. The two open transport/retained-heap gates fail identically
    // without the redesign (docs/reviews/phase-ten-composer-validation.md).
    // `F5_COMPOSER_REDESIGN=0` omits the capability and keeps the legacy layout.
    ...(process.env.F5_COMPOSER_REDESIGN === "0" ? [] : ["composer-redesign"]),
  ],
  uploadLimits: { attachments: { enabled: true, maxFileBytes: ATTACHMENT_MAX_FILE_BYTES } },
  providerSendLimits: Object.fromEntries(
    KNOWN_PROVIDER_KINDS.map((provider) => [
      provider,
      {
        ...sendLimits,
        maxImagesPerTurn: providerMaxImages(provider),
        maxAttachmentBytes: providerMaxAttachmentBytes(provider),
      },
    ]),
  ),
  attachmentLimits: {
    maxCount: ATTACHMENT_MAX_COUNT,
    maxImageBytes: ATTACHMENT_MAX_IMAGE_BYTES,
    maxImagesBytes: ATTACHMENT_MAX_IMAGES_BYTES,
    maxFileBytes: ATTACHMENT_MAX_FILE_BYTES,
    maxTotalBytes: ATTACHMENT_MAX_TURN_BYTES,
    clientConcurrency: ATTACHMENT_CLIENT_UPLOAD_CONCURRENCY,
    serverConcurrency: ATTACHMENT_SERVER_UPLOAD_CONCURRENCY,
    draftQuotaBytes: ATTACHMENT_DRAFT_QUOTA_BYTES,
    profileQuotaBytes: ATTACHMENT_PROFILE_QUOTA_BYTES,
  },
  sendLimits,
};

export const UPGRADE_REQUIRED = {
  error: "upgrade-required",
  protocolVersion: F5_PROTOCOL_VERSION,
} as const;
const parseProtocol = (value: unknown): number | undefined =>
  typeof value === "string" && /^\d{1,6}$/u.test(value) ? Number(value) : undefined;

/**
 * Admits a client. Only a managed remote runtime (`window`) accepts other protocols inside the
 * compatibility window: the local client always runs the same build, so a mismatch there means a
 * stale renderer that must reload. A client that sends no minimum server protocol predates the
 * window and only works with an exactly matching server.
 */
export const protocolAccepted = (
  protocol: unknown,
  minServer: unknown,
  options: { readonly window: boolean },
): boolean => {
  const client = parseProtocol(protocol);
  if (client === undefined) return false;
  if (minServer === undefined) return client === F5_PROTOCOL_VERSION;
  const clientMinServer = parseProtocol(minServer);
  if (clientMinServer === undefined) return false;
  if (!options.window) return client === F5_PROTOCOL_VERSION;
  return protocolsCompatible({
    client,
    clientMinServer,
    server: F5_PROTOCOL_VERSION,
    serverMinClient: F5_PROTOCOL_MIN_CLIENT,
  });
};
