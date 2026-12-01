import { describe, expect, it } from "vitest";

import { matchesWorkLogFilter, matchesWorkLogMode } from "./filters";
import { makeEntry } from "../test/workLogFixtures";

describe("matchesWorkLogMode", () => {
  const hook = (activityKind: string, status: string, outcome?: "success" | "error") =>
    makeEntry({
      id: activityKind,
      activityKind,
      diagnostic: { type: "hook", id: "h", status, ...(outcome ? { outcome } : {}) },
    });

  it("hides completed starts and successful hooks in essential mode only", () => {
    const started = hook("hook.started", "running");
    const ok = hook("hook.completed", "completed", "success");
    const failed = hook("hook.completed", "failed", "error");
    const read = makeEntry({ id: "read" });
    expect([started, ok, failed, read].map((e) => matchesWorkLogMode(e, "essential"))).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect([started, ok, failed, read].every((e) => matchesWorkLogMode(e, "diagnostics"))).toBe(
      true,
    );
  });

  it("keeps starts that never completed in essential mode", () => {
    // Shaped like the copies pairDiagnosticLifecycles makes for unmatched starts.
    const hookStart = makeEntry({
      id: "hook-start",
      activityKind: "hook.started",
      diagnostic: { type: "hook", id: "h", status: "incomplete", incomplete: true },
    });
    const reviewStart = makeEntry({
      id: "review-start",
      activityKind: "approval-review.started",
      diagnostic: { type: "approval-review", id: "r", status: "incomplete", incomplete: true },
    });
    expect(matchesWorkLogMode(hookStart, "essential")).toBe(true);
    expect(matchesWorkLogMode(reviewStart, "essential")).toBe(true);
  });

  it("shows approval reviews in essential mode only when they did not approve", () => {
    const review = (status: string) =>
      makeEntry({
        id: status,
        activityKind: "approval-review.completed",
        diagnostic: { type: "approval-review", id: "r", status },
      });
    expect(
      ["approved", "denied", "timedOut", "aborted"].map((status) =>
        matchesWorkLogMode(review(status), "essential"),
      ),
    ).toEqual([false, true, true, true]);
    expect(matchesWorkLogMode(review("approved"), "diagnostics")).toBe(true);
  });
});

describe("matchesWorkLogFilter", () => {
  it("matches each category chip", () => {
    const tool = makeEntry({ id: "t", category: "tool" });
    const issue = makeEntry({ id: "i", category: "issue", isIssue: true });
    expect(matchesWorkLogFilter(tool, "tools")).toBe(true);
    expect(matchesWorkLogFilter(tool, "issues")).toBe(false);
    expect(matchesWorkLogFilter(issue, "issues")).toBe(true);
    expect(matchesWorkLogFilter(issue, "hooks")).toBe(false);
    expect(matchesWorkLogFilter(issue, "all")).toBe(true);
  });
});
