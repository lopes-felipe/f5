import { expect, it } from "vitest";
import { connectionNotice, relativeTime, shortAge } from "./connection";

const now = Date.parse("2026-12-01T12:00:00Z");

it("says nothing while ready and explains failures", () => {
  expect(connectionNotice("ready", false)).toBeNull();
  expect(connectionNotice("ready", true)?.label).toBe("Still syncing");
  expect(connectionNotice("syncing", false)?.transient).toBe(true);
  expect(connectionNotice("offline", false)?.label).toBe("Host offline");
  expect(connectionNotice("offline", false, "2026-12-01T11:55:00Z", now)?.label).toBe(
    "Offline · updated 5m ago",
  );
  expect(connectionNotice("update-required", false)?.retry).toBe(false);
});

it("formats ages", () => {
  expect(relativeTime("2026-12-01T11:59:50Z", now)).toBe("now");
  expect(relativeTime("2026-12-01T09:00:00Z", now)).toBe("3h ago");
  expect(shortAge("2026-11-29T12:00:00Z", now)).toBe("2d");
  expect(relativeTime("garbage", now)).toBe("");
});
