import { describe, expect, it } from "vitest";
import {
  STALLED_CONTINUE_PREFIX,
  stalledTurnDecision,
  stalledTurnPrompt,
  type StalledTurnInput,
  type StalledTurnMessage,
} from "./stalledTurn.ts";

const assistant = (text: string, turnId = "turn-2"): StalledTurnMessage => ({
  messageId: `assistant:${turnId}`,
  role: "assistant",
  turnId,
  text,
});
const user = (messageId: string, turnId: string): StalledTurnMessage => ({
  messageId,
  role: "user",
  turnId,
  text: "continue",
});
const input = (
  text: string,
  overrides: Partial<StalledTurnInput> & { thread?: Partial<StalledTurnInput["thread"]> } = {},
): StalledTurnInput => ({
  turnId: "turn-2",
  policyMode: "pr",
  planInTurn: false,
  recent: [assistant(text), user("user:1", "turn-2")],
  ...overrides,
  thread: {
    latestTurnId: "turn-2",
    latestTurnState: "completed",
    workflow: false,
    interactionMode: "default",
    inactive: false,
    busy: false,
    awaitingUser: false,
    ...overrides.thread,
  },
});

describe("stalledTurnDecision", () => {
  it.each([
    "Typecheck passes. Running the full checks:",
    "Phase 2 is committed. Next: wire the settings UI.",
    "Pushed the fix. While that runs, I'll update the docs.",
    "Done with the parser…",
  ])("asks the classifier about %j", (text) => {
    expect(stalledTurnDecision(input(text))).toEqual({ kind: "classify", tail: text });
  });

  it.each([
    ["All tests pass and the PR is up to date.", "ends-closed"],
    ["Should I also migrate the old rows?", "question"],
    ["Opened https://github.com/o/r/pull/12. Next: nothing.", "handed-back"],
    ["", "no-reply"],
  ])("skips %j (%s)", (text, reason) => {
    expect(stalledTurnDecision(input(text))).toEqual({ kind: "skip", reason });
  });

  it("only acts under a delivery policy, on the completed latest turn", () => {
    const text = "Running the checks:";
    expect(stalledTurnDecision(input(text, { policyMode: "off" })).kind).toBe("skip");
    expect(stalledTurnDecision(input(text, { thread: { latestTurnId: "turn-3" } }))).toEqual({
      kind: "skip",
      reason: "not-completed",
    });
    expect(
      stalledTurnDecision(input(text, { thread: { latestTurnState: "interrupted" } })),
    ).toEqual({
      kind: "skip",
      reason: "not-completed",
    });
  });

  it.each([
    [{ thread: { workflow: true } }, "workflow"],
    [{ thread: { interactionMode: "plan" } }, "plan-mode"],
    [{ thread: { inactive: true } }, "inactive"],
    [{ thread: { busy: true } }, "busy"],
    [{ thread: { awaitingUser: true } }, "awaiting-user"],
    [{ planInTurn: true }, "plan-proposed"],
  ] as const)("skips a thread that is not idle and unattended (%j)", (overrides, reason) => {
    expect(stalledTurnDecision(input("Running the checks:", overrides))).toEqual({
      kind: "skip",
      reason,
    });
  });

  it("stops after two automatic continues in a row", () => {
    const text = "Running the checks:";
    const continued = (n: number) =>
      Array.from({ length: n }, (_, index) => [
        assistant("Next: more", `turn-${index}`),
        user(`${STALLED_CONTINUE_PREFIX}thread:turn-${index}`, `turn-${index + 1}`),
      ]).flat();
    expect(
      stalledTurnDecision(input(text, { recent: [assistant(text), ...continued(1)] })).kind,
    ).toBe("classify");
    expect(
      stalledTurnDecision(input(text, { recent: [assistant(text), ...continued(2)] })),
    ).toEqual({ kind: "skip", reason: "limit" });
    // A human message resets the streak.
    expect(
      stalledTurnDecision(
        input(text, {
          recent: [assistant(text), user("user:9", "turn-2"), ...continued(2)],
        }),
      ).kind,
    ).toBe("classify");
  });

  it("only reads the final reply of this turn", () => {
    expect(
      stalledTurnDecision(input("", { recent: [assistant("Running the checks:", "turn-1")] })),
    ).toEqual({ kind: "skip", reason: "no-reply" });
  });
});

it("frames the final message for the classifier", () => {
  const prompt = stalledTurnPrompt("Running the checks:");
  expect(prompt).toContain('"unfinished"');
  expect(prompt).toContain("<final_message>\nRunning the checks:\n</final_message>");
});
