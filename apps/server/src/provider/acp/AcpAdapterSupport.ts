import {
  type ProviderApprovalDecision,
  type ProviderKind,
  type ThreadId,
} from "@t3tools/contracts";
import { Schema } from "effect";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import {
  ProviderAdapterRequestError,
  ProviderAdapterProcessError,
  type ProviderAdapterError,
} from "../Errors.ts";

import {
  AntigravityReconnectRequired,
  AntigravityAccountChangedError,
  AntigravityCredentialReadError,
  AntigravityAuthStateUnreadableError,
} from "../antigravityAuthSupport.ts";
import { AntigravityPermissionConflict } from "../readOnlyProjectConfig.ts";
import { AntigravityUpdateRequiredError } from "../AntigravityInstallation.ts";

export function isAntigravityStartupError(error: EffectAcpErrors.AcpError) {
  return (
    Schema.is(EffectAcpErrors.AcpTransportError)(error) &&
    (error.cause instanceof AntigravityReconnectRequired ||
      error.cause instanceof AntigravityAccountChangedError ||
      error.cause instanceof AntigravityCredentialReadError ||
      error.cause instanceof AntigravityAuthStateUnreadableError ||
      error.cause instanceof AntigravityPermissionConflict ||
      error.cause instanceof AntigravityUpdateRequiredError)
  );
}

const setupFailures = new WeakSet<EffectAcpErrors.AcpError>();
export function rememberAcpSetupFailure(error: EffectAcpErrors.AcpError): void {
  setupFailures.add(error);
}

/** Preserve scrubbed diagnostics unless setup could echo an installed private catalog. */
export function mapAcpToAdapterError(
  provider: ProviderKind,
  threadId: ThreadId,
  method: string,
  error: EffectAcpErrors.AcpError,
  scrubDiagnostic: (value: string) => string = (value) => value,
  sensitiveConfiguration = false,
  selectedModel?: string,
): ProviderAdapterError {
  if (selectedModel && error._tag === "AcpRequestError" && error.code === -32602) {
    return new ProviderAdapterRequestError({
      provider,
      method,
      detail: `The agent did not accept the model "${scrubDiagnostic(selectedModel).slice(0, 1000)}". Choose another model for this provider, then retry.`,
      deliveryCertainty: "not_sent",
      deliveryRetryable: false,
      cause: { _tag: error._tag, code: error.code },
    });
  }
  if (provider === "antigravity" && isAntigravityStartupError(error))
    return new ProviderAdapterRequestError({
      provider,
      method,
      detail: scrubDiagnostic(error.message),
      deliveryCertainty: "not_sent",
      deliveryRetryable: error.cause instanceof AntigravityAccountChangedError,
    });
  const setup =
    sensitiveConfiguration &&
    (["session/new", "session/load", "session/resume"].includes(method) ||
      setupFailures.has(error));
  const detail = scrubDiagnostic(error.message).slice(0, 2000);
  const cause = setup
    ? undefined
    : {
        _tag: error._tag,
        message: detail,
        ...(Schema.is(EffectAcpErrors.AcpRequestError)(error) ? { code: error.code } : {}),
      };
  if (Schema.is(EffectAcpErrors.AcpProcessExitedError)(error)) {
    return new ProviderAdapterProcessError({
      provider,
      threadId,
      ...(cause ? { cause } : {}),
      detail: setup ? "ACP_PROCESS_EXITED" : detail,
    });
  }
  if (Schema.is(EffectAcpErrors.AcpRequestError)(error)) {
    return new ProviderAdapterRequestError({
      provider,
      method,
      ...(cause ? { cause } : {}),
      detail: setup ? `ACP_REQUEST_FAILED (${error.code})` : detail,
    });
  }
  return new ProviderAdapterRequestError({
    provider,
    method,
    ...(cause ? { cause } : {}),
    detail: setup ? "ACP_TRANSPORT_FAILED" : detail,
  });
}

export function acpPermissionOutcome(
  decision: ProviderApprovalDecision,
  options: ReadonlyArray<EffectAcpSchema.PermissionOption>,
): string | undefined {
  const option = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    options.find((entry) => entry.kind === kind)?.optionId.trim() || undefined;
  switch (decision) {
    case "acceptForSession":
      // Grok remembers the approved operation for the session even when the
      // agent can only acknowledge this particular request with allow_once.
      return option("allow_always") ?? option("allow_once");
    case "accept":
      return option("allow_once");
    case "decline":
      return option("reject_once");
    default:
      return undefined;
  }
}
