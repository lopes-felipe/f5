import { describe, expect, it } from "vitest";

import { pairDiagnosticLifecycles } from "./diagnostics";
import { makeEntry, turn } from "../test/workLogFixtures";

const hook = (activityKind: "hook.started" | "hook.completed", status: string) =>
  makeEntry({
    id: activityKind,
    turnId: turn("t1"),
    activityKind,
    tone: "info",
    diagnostic: { type: "hook", id: "h1", status, hookEvent: "preToolUse" },
  });

describe("pairDiagnosticLifecycles", () => {
  it("drops a start once its completion arrives", () => {
    const completed = hook("hook.completed", "completed");
    expect(pairDiagnosticLifecycles([hook("hook.started", "running"), completed])).toEqual([
      completed,
    ]);
  });

  it("marks a start without a completion incomplete and keeps that copy's identity", () => {
    const started = hook("hook.started", "running");
    const [incomplete] = pairDiagnosticLifecycles([started]);
    expect(incomplete).toMatchObject({
      label: "preToolUse (incomplete)",
      isIssue: true,
      diagnostic: { status: "incomplete", incomplete: true },
    });
    expect(pairDiagnosticLifecycles([started])[0]).toBe(incomplete);
  });
});
