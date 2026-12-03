import { expect, it } from "vitest";
import fixtures from "../../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";
import type { Thread } from "../threads/status";
import { triage } from "./triage";

const base = fixtures.methods.getThreadShells.response.threads[0] as Thread;
const now = Date.parse("2026-12-01T12:00:00Z");

function thread(
  id: string,
  change: Omit<Partial<Thread>, "attention"> & { attention?: Partial<Thread["attention"]> },
) {
  return {
    ...base,
    id,
    title: id,
    sessionStatus: null,
    activeTurnId: null,
    ...change,
    attention: {
      ...base.attention,
      pendingApprovalRequestIds: [],
      ...change.attention,
    },
  } as Thread;
}

it("orders decisions first, then running, review and recent", () => {
  const shell = {
    snapshotSequence: 1,
    backendIncarnation: "i",
    projects: [{ id: "project-fixture", name: "F5" }],
    threads: [
      thread("idle", { latestActivityAt: "2026-12-01T11:00:00Z" }),
      thread("plan", { attention: { planReady: true } }),
      thread("approval", { attention: { pendingApprovalRequestIds: ["r"] } }),
      thread("running", { sessionStatus: "running" }),
      thread("done", {
        latestTurn: { turnId: "t", state: "completed", completedAt: "2026-12-01T11:30:00Z" },
      }),
      thread("settled", { settledAt: "2026-12-01T00:00:00Z" }),
      thread("snoozed", { snoozedUntil: "2026-12-02T00:00:00Z" }),
      thread("workflow-stage", { workflowRole: "planner", attention: { planReady: true } }),
    ],
  };
  const { sections, counts } = triage(shell, { "": "2026-12-01T00:00:00Z" }, now);
  expect(
    sections.map((section) => [section.key, section.data.map((item) => item.thread.id)]),
  ).toEqual([
    ["needs", ["approval", "plan"]],
    ["running", ["running"]],
    ["review", ["done"]],
    ["recent", ["idle"]],
  ]);
  expect(counts).toEqual({ needsYou: 2, running: 1, review: 1 });
  expect(sections[0]!.data[0]!.projectName).toBe("F5");
});

it("treats completions as read until visits load", () => {
  const shell = {
    snapshotSequence: 1,
    backendIncarnation: "i",
    projects: [],
    threads: [
      thread("done", {
        latestTurn: { turnId: "t", state: "completed", completedAt: "2026-12-01T11:30:00Z" },
      }),
    ],
  };
  expect(triage(shell, null, now).sections.map((section) => section.key)).toEqual(["recent"]);
});
