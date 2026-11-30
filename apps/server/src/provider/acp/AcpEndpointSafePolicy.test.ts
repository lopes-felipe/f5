import { describe, expect, it } from "vitest";

import { acpEndpointSafeRefusal } from "./AcpEndpointSafePolicy.ts";

const context = { cwd: "/work/repo", homeDirectory: "/Users/dev" };

describe("acpEndpointSafeRefusal", () => {
  it("refuses a risky command from a Bash-shaped execute request", () => {
    expect(
      acpEndpointSafeRefusal(
        { kind: "execute", rawInput: { variant: "Bash", command: "ps aux" } },
        context,
      ),
    ).toEqual(expect.any(String));
  });

  it("refuses a risky command from an Antigravity-shaped execute request", () => {
    expect(
      acpEndpointSafeRefusal(
        { kind: "execute", rawInput: { CommandLine: "cat ~/.ssh/id_ed25519" } },
        context,
      ),
    ).toEqual(expect.any(String));
  });

  it("uses the request's own working directory when it names one", () => {
    const rawInput = { command: "rm -rf build", cwd: "/work/repo" };
    expect(acpEndpointSafeRefusal({ kind: "execute", rawInput }, context)).toBeUndefined();
    expect(
      acpEndpointSafeRefusal({ kind: "execute", rawInput }, { ...context, cwd: "/elsewhere" }),
    ).toBeUndefined();
  });

  it("lets an ordinary command through", () => {
    expect(
      acpEndpointSafeRefusal({ kind: "execute", rawInput: { command: "bun typecheck" } }, context),
    ).toBeUndefined();
  });

  it("ignores tool calls that are not shell commands", () => {
    expect(
      acpEndpointSafeRefusal({ kind: "read", rawInput: { command: "ps aux" } }, context),
    ).toBeUndefined();
    expect(acpEndpointSafeRefusal({ rawInput: { command: "ps aux" } }, context)).toBeUndefined();
  });

  it("leaves requests with no readable command to the provider's own checks", () => {
    expect(acpEndpointSafeRefusal({ kind: "execute", rawInput: {} }, context)).toBeUndefined();
    expect(acpEndpointSafeRefusal({ kind: "execute" }, context)).toBeUndefined();
  });
});
