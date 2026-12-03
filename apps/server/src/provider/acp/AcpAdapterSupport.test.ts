import { describe, expect, it } from "vitest";
import * as EffectAcpErrors from "effect-acp/errors";
import { ProviderDriverKind } from "@t3tools/contracts";

import { acpPermissionOutcome, mapAcpToAdapterError } from "./AcpAdapterSupport.ts";
import {
  AntigravityAccountChangedError,
  AntigravityCredentialReadError,
  AntigravityAuthStateUnreadableError,
} from "../antigravityAuthSupport.ts";
import { AntigravityUpdateRequiredError } from "../AntigravityInstallation.ts";

describe("AcpAdapterSupport", () => {
  it("explains model-write invalid params without echoing provider diagnostics", () => {
    const mapped = mapAcpToAdapterError(
      "acp",
      "thread" as never,
      "session/set_config_option",
      EffectAcpErrors.AcpRequestError.invalidParams("private provider diagnostic"),
      undefined,
      false,
      "reasoning-xl",
    );
    expect(mapped).toMatchObject({
      detail:
        'The agent did not accept the model "reasoning-xl". Choose another model for this provider, then retry.',
      deliveryCertainty: "not_sent",
      deliveryRetryable: false,
    });
    expect(JSON.stringify(mapped)).not.toContain("private provider diagnostic");
    expect(
      mapAcpToAdapterError(
        "acp",
        "thread" as never,
        "session/set_config_option",
        EffectAcpErrors.AcpRequestError.authRequired("Please sign in"),
        undefined,
        false,
        "reasoning-xl",
      ).message,
    ).toContain("Please sign in");
  });

  it.each([
    [new AntigravityAccountChangedError(), true],
    [new AntigravityCredentialReadError(), false],
    [new AntigravityAuthStateUnreadableError(undefined), false],
    [new AntigravityUpdateRequiredError("1", "2"), false],
  ] as const)("carries a pre-session failure through delivery mapping (%s)", (cause, retryable) => {
    const error = new EffectAcpErrors.AcpTransportError({ cause, detail: cause.message });
    expect(
      mapAcpToAdapterError("antigravity", "thread" as never, "session/start", error),
    ).toMatchObject({
      detail: expect.stringContaining(cause.message),
      deliveryCertainty: "not_sent",
      deliveryRetryable: retryable,
    });
  });
  it("maps ACP approval decisions to permission outcomes", () => {
    const options = [
      { kind: "allow_once", optionId: "once-id", name: "Allow" },
      { kind: "allow_always", optionId: "always-id", name: "Always" },
      { kind: "reject_once", optionId: "reject-id", name: "Reject" },
    ] as const;
    expect(acpPermissionOutcome("accept", options)).toBe("once-id");
    expect(acpPermissionOutcome("acceptForSession", options)).toBe("always-id");
    expect(acpPermissionOutcome("acceptForSession", [options[0], options[2]])).toBe("once-id");
    expect(acpPermissionOutcome("decline", options)).toBe("reject-id");
    expect(acpPermissionOutcome("acceptForSession", [options[2]])).toBeUndefined();
    expect(acpPermissionOutcome("cancel", options)).toBeUndefined();
  });

  it("maps ACP request errors to provider adapter request errors", () => {
    const error = mapAcpToAdapterError(
      ProviderDriverKind.make("cursor"),
      "thread-1" as never,
      "session/prompt",
      new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: "Invalid params",
      }),
    );

    expect(error._tag).toBe("ProviderAdapterRequestError");
    expect(error.message).toContain("Invalid params");
  });
});

it("bounds setup errors but preserves scrubbed runtime diagnostics", () => {
  const error = EffectAcpErrors.AcpRequestError.authRequired("Usage limit: secret");
  const scrub = (value: string) => value.replaceAll("secret", "[redacted]");
  expect(
    mapAcpToAdapterError("cursor", "t" as never, "session/new", error, scrub, true).message,
  ).toContain("ACP_REQUEST_FAILED (-32000)");
  expect(
    mapAcpToAdapterError("cursor", "t" as never, "session/prompt", error, scrub).message,
  ).toContain("Usage limit: [redacted]");
});

it("keeps non-catalog setup failures readable with a scrubbed diagnostic cause", () => {
  const error = EffectAcpErrors.AcpRequestError.authRequired("Authentication required: secret");
  const mapped = mapAcpToAdapterError("cursor", "t" as never, "session/new", error, (value) =>
    value.replaceAll("secret", "[redacted]"),
  );
  expect(mapped.message).toContain("Authentication required: [redacted]");
  expect(mapped.cause).toMatchObject({
    code: -32000,
    message: "Authentication required: [redacted]",
  });
  expect(JSON.stringify(mapped)).not.toContain("secret");
});
