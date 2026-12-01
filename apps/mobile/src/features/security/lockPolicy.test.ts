import { expect, it } from "vitest";
import { authenticationPassed, shouldLock } from "./lockPolicy";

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

it("passes phones without a passcode but not a cancel", () => {
  expect(authenticationPassed({ success: true })).toBe(true);
  expect(authenticationPassed({ success: false, error: "passcode_not_set" })).toBe(true);
  expect(authenticationPassed({ success: false, error: "user_cancel" })).toBe(false);
});
