import { describe, expect, it } from "vitest";

import { diagnosticCallKeyResolver, providerCallKey } from "./callKeys";
import { item, makeEntry, turn } from "../test/workLogFixtures";

describe("diagnosticCallKeyResolver", () => {
  const diagnostic = (turnId?: string) =>
    makeEntry({
      id: "hook",
      parentProviderItemId: item("call-1"),
      ...(turnId ? { turnId: turn(turnId) } : {}),
    });

  it("attaches a diagnostic to the call with its turn and item id", () => {
    const resolve = diagnosticCallKeyResolver([
      { turnId: turn("t1"), providerItemId: item("call-1") },
    ]);
    expect(resolve(diagnostic("t1"))).toBe(providerCallKey(turn("t1"), "call-1"));
    expect(resolve(diagnostic("t2"))).toBeUndefined();
    expect(resolve(makeEntry({ id: "plain" }))).toBeUndefined();
  });

  it("attaches a turnless diagnostic only when one call has its item id", () => {
    expect(
      diagnosticCallKeyResolver([{ turnId: turn("t1"), providerItemId: item("call-1") }])(
        diagnostic(),
      ),
    ).toBe(providerCallKey(turn("t1"), "call-1"));
    expect(
      diagnosticCallKeyResolver([
        { turnId: turn("t1"), providerItemId: item("call-1") },
        { turnId: turn("t2"), providerItemId: item("call-1") },
      ])(diagnostic()),
    ).toBeUndefined();
  });
});
