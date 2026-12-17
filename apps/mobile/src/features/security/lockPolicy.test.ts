import { expect, it } from "vitest";
import { authenticationOutcome, shouldLock } from "./lockPolicy";

it("locks on a cold start and after the chosen time away", () => {
  const now = 10 * 60_000;
  expect(shouldLock({ enabled: false, afterMinutes: 0, backgroundedAt: null, now })).toBe(false);
  expect(shouldLock({ enabled: true, afterMinutes: 5, backgroundedAt: null, now })).toBe(true);
  expect(
    shouldLock({ enabled: true, afterMinutes: 5, backgroundedAt: now - 4 * 60_000, now }),
  ).toBe(false);
  expect(
    shouldLock({ enabled: true, afterMinutes: 5, backgroundedAt: now - 5 * 60_000, now }),
  ).toBe(true);
  expect(shouldLock({ enabled: true, afterMinutes: 0, backgroundedAt: now, now })).toBe(true);
});

it("never passes a phone without a passcode, and tells a cancel from a failure", () => {
  expect(authenticationOutcome({ success: true })).toBe("passed");
  expect(authenticationOutcome({ success: false, error: "passcode_not_set" })).toBe("unavailable");
  expect(authenticationOutcome({ success: false, error: "not_enrolled" })).toBe("unavailable");
  expect(authenticationOutcome({ success: false, error: "user_cancel" })).toBe("cancelled");
  expect(authenticationOutcome({ success: false, error: "authentication_failed" })).toBe("failed");
});
