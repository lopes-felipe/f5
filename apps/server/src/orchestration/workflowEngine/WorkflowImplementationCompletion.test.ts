import { CommandId, MessageId, TurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";
import type { WorkflowLaunch } from "../../persistence/Layers/WorkflowBackgroundWork.ts";
import { evaluateImplementationCompletion } from "./WorkflowImplementationCompletion.ts";

const origin = TurnId.makeUnsafe("root");
const consumer = TurnId.makeUnsafe("consume");
const shell: WorkflowLaunch = {
  id: "activation",
  item: "render",
  origin,
  instance: "test",
  generation: 1,
  phase: "shell",
  tool: "tool",
  handling: "workflow",
  outcome: "active",
  needsResult: 1,
  consumer: null,
  started: 1,
};
const at = "2026-01-01T00:00:00.000Z";
const turn = { turnId: origin, completedAt: at, state: "completed", processingQuiescedAt: at };
function output(intent?: unknown, id = "message") {
  return {
    id: MessageId.makeUnsafe(id),
    text: intent
      ? `Done.\n<workflow_stage>\n${JSON.stringify(intent)}\n</workflow_stage>`
      : "Done.",
  };
}
type Input = Parameters<typeof evaluateImplementationCompletion>[0];
const evaluate = (overrides: Partial<Input> = {}) =>
  evaluateImplementationCompletion({
    stage: "implementation",
    root: CommandId.makeUnsafe("request"),
    previous: undefined,
    turn,
    output: output(),
    settled: true,
    blocked: false,
    incomplete: false,
    launches: [],
    delivered: [],
    ...overrides,
  });

describe("implementation and Apply Reviews completion", () => {
  it("requires finalized quiesced output even without work", () => {
    expect(evaluate().kind).toBe("ready");
    expect(evaluate({ turn: { ...turn, processingQuiescedAt: null } }).kind).toBe("await-turn");
    expect(evaluate({ blocked: true }).kind).toBe("await-turn");
    expect(evaluate({ settled: false }).kind).toBe("await-turn");
    expect(evaluate({ output: undefined }).kind).toBe("recoverable-error");
    expect(evaluate({ incomplete: true }).kind).toBe("recoverable-error");
    expect(evaluate({ turn: { ...turn, state: "interrupted" } }).kind).toBe("recoverable-error");
  });
  it("never treats a result arriving during a continuation as observed by it", () => {
    const second = { ...shell, id: "second", item: "snapshot", tool: null };
    const first = { ...shell, outcome: "completed", consumer, handling: "native" as const };
    const pending = evaluate({ launches: [first, second] });
    if (pending.kind !== "await-work") throw new Error("Expected outstanding work");
    const next = evaluate({
      previous: pending.completion,
      turn: { ...turn, turnId: consumer },
      output: output(undefined, "verified"),
      launches: [first, { ...second, outcome: "completed" }],
    });
    expect(next).toMatchObject({
      kind: "await-results",
      resume: [{ id: "second" }],
      completion: { processed: ["activation"], pending: [{ id: "second", outcome: "completed" }] },
    });
    expect(evaluate({ previous: pending.completion, launches: [first] }).kind).toBe(
      "recoverable-error",
    );
  });
  it("requires explicit verified resolution of a failed result", () => {
    const failed = { ...shell, outcome: "failed" };
    const waiting = evaluate({ launches: [failed] });
    if (waiting.kind !== "await-results") throw new Error("Expected result processing");
    const followup = {
      previous: waiting.completion,
      turn: { ...turn, turnId: consumer },
      launches: [failed],
      delivered: [shell.id],
    };
    expect(evaluate(followup).kind).toBe("recoverable-error");
    expect(evaluate({ ...followup, output: output({ resolved: ["render"] }, "repair") }).kind).toBe(
      "ready",
    );
    expect(evaluate({ ...followup, launches: [{ ...failed, outcome: "completed" }] }).kind).toBe(
      "recoverable-error",
    );
  });
  it.each(["native", "workflow"] as const)(
    "does not await a nonexistent in-turn wake for %s failures",
    (handling) => {
      for (const outcome of ["stopped", "failed", "interrupted"]) {
        const launches = [{ ...shell, outcome, handling, needsResult: 0 }];
        expect(evaluate({ launches }).kind).toBe(
          outcome === "stopped" ? "ready" : "recoverable-error",
        );
        expect(evaluate({ launches, output: output({ resolved: ["render"] }) }).kind).toBe("ready");
      }
    },
  );
  it("invalidates consumption when a late contradictory result arrives", () => {
    const settled = { ...shell, outcome: "completed", consumer: origin };
    const other = { ...shell, item: "export", id: "other", tool: null };
    const first = evaluate({ launches: [settled, other] });
    if (first.kind !== "await-work") throw new Error("expected pending export");
    expect(first.completion.processed).toEqual([shell.id]);
    expect(
      evaluate({
        previous: first.completion,
        launches: [
          { ...settled, outcome: "unknown" },
          { ...other, outcome: "completed", consumer: origin },
        ],
      }).kind,
    ).toBe("recoverable-error");
  });
  it("only permits explicit recovery of results present at admission", () => {
    const failure = { ...shell, outcome: "interrupted" };
    const pending = evaluate({ launches: [shell] });
    if (pending.kind !== "await-work") throw new Error("expected outstanding work");
    const next = {
      previous: pending.completion,
      turn: { ...turn, turnId: consumer },
      output: output({ resolved: ["render"] }, "repaired"),
      launches: [failure],
    };
    expect(evaluate(next).kind).toBe("recoverable-error");
    expect(evaluate({ ...next, available: [shell.id] }).kind).toBe("ready");
  });
  it("binds declarations to launches, including aliases and explicit monitor intent", () => {
    const monitor = { ...shell, phase: "monitor" };
    expect(evaluate({ launches: [monitor], output: output({ required: ["tool"] }) }).kind).toBe(
      "await-work",
    );
    expect(
      evaluate({ launches: [{ ...shell, phase: "agent" }], output: output({ passive: ["tool"] }) })
        .kind,
    ).toBe("recoverable-error");
    expect(evaluate({ launches: [shell], output: output({ passive: ["missing"] }) }).kind).toBe(
      "recoverable-error",
    );
    expect(
      evaluate({
        launches: [shell, { ...shell, id: "another" }],
        output: output({ passive: ["render"] }),
      }).kind,
    ).toBe("recoverable-error");
    expect(
      evaluate({
        launches: [
          { ...shell, phase: "parent" },
          { ...shell, item: "tool", id: "alias", tool: null },
          { ...shell, id: "native", outcome: "completed", needsResult: 0 },
        ],
      }).kind,
    ).toBe("ready");
  });
  it("keeps untracked work pending until the next owned verification", () => {
    const pending = evaluate({ output: output({ waiting: ["export"] }) });
    if (pending.kind !== "await-results") throw new Error("Expected untracked work");
    expect(pending.resume).toEqual([]);
    const next = { previous: pending.completion, turn: { ...turn, turnId: consumer } };
    expect(evaluate(next).kind).toBe("await-results");
    expect(evaluate({ ...next, output: output({ resolved: ["export"] }, "final") }).kind).toBe(
      "ready",
    );
    expect(evaluate({ ...next, root: CommandId.makeUnsafe("retry") }).kind).toBe("ready");
  });
  it("clears an untracked wait only after verifying the late launch record", () => {
    const pending = evaluate({ output: output({ waiting: ["render"] }) });
    if (pending.kind !== "await-results") throw new Error("Expected untracked work");
    const next = {
      previous: pending.completion,
      turn: { ...turn, turnId: consumer },
      output: output({ resolved: ["render"] }, "verified"),
      launches: [{ ...shell, outcome: "completed" }],
    };
    expect(evaluate(next).kind).toBe("recoverable-error");
    expect(evaluate({ ...next, delivered: [shell.id] })).toMatchObject({
      kind: "ready",
      completion: { waiting: [], processed: [shell.id] },
    });
  });
  it.each(["expired", "interrupted", "unknown"])("fails closed on %s", (outcome) => {
    expect(evaluate({ launches: [{ ...shell, outcome }] }).kind).toBe("recoverable-error");
  });
});
