import { describe, expect, it } from "vitest";

import { formatAbsoluteTimeLabel, formatRelativeTimeLabel } from "./relativeTime";

const NOW = Date.parse("2026-03-25T12:00:00.000Z");

describe("formatRelativeTimeLabel", () => {
  it("formats recent timestamps across the supported ranges", () => {
    expect(formatRelativeTimeLabel("2026-03-25T11:59:30.000Z", NOW)).toBe("just now");
    expect(formatRelativeTimeLabel("2026-03-25T11:55:00.000Z", NOW)).toBe("5m ago");
    expect(formatRelativeTimeLabel("2026-03-25T09:00:00.000Z", NOW)).toBe("3h ago");
    expect(formatRelativeTimeLabel("2026-03-20T12:00:00.000Z", NOW)).toBe("5d ago");
  });

  it("measures against the given clock, not the system time", () => {
    const later = NOW + 10 * 60_000;
    expect(formatRelativeTimeLabel("2026-03-25T11:59:30.000Z", later)).toBe("10m ago");
  });

  it("returns an empty label for invalid timestamps", () => {
    expect(formatRelativeTimeLabel("", NOW)).toBe("");
    expect(formatRelativeTimeLabel("not-an-iso-timestamp", NOW)).toBe("");
  });
});

describe("formatAbsoluteTimeLabel", () => {
  it("returns a locale-formatted date-time for valid timestamps", () => {
    const label = formatAbsoluteTimeLabel("2026-03-25T12:00:00.000Z");
    expect(label).not.toBe("");
    // Year should always be present regardless of locale.
    expect(label).toMatch(/2026/);
  });

  it("returns an empty label for invalid timestamps", () => {
    expect(formatAbsoluteTimeLabel("")).toBe("");
    expect(formatAbsoluteTimeLabel("not-an-iso-timestamp")).toBe("");
  });
});
