import { afterEach, expect, it, vi } from "vitest";
import { codexSampleStream } from "./CodexSampleStream.ts";
import { buildCodexSampleParams } from "./CodexProtocolHelpers.ts";

afterEach(() => {
  vi.useRealTimers();
});
it("keeps legacy samples nonstreaming and never requests persistent reasoning", () => {
  expect(buildCodexSampleParams("t", "turn", "ask", "persistent")).toEqual({
    threadId: "t",
    expectedTurnId: "turn",
    prompt: "ask",
  });
  expect(buildCodexSampleParams("t", "turn", "ask", "low", true)).toMatchObject({
    stream: true,
    effort: "low",
  });
});
it("coalesces cumulative text, truncates at a UTF-8 boundary and retires pending timers", () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const stream = codexSampleStream(publish);
  stream.append("a");
  stream.append("b");
  vi.advanceTimersByTime(100);
  expect(publish.mock.calls).toEqual([["ab"]]);
  stream.append("界".repeat(12000));
  vi.advanceTimersByTime(100);
  expect(publish.mock.lastCall?.[0]).toBe("ab" + "界".repeat(10666));
  stream.append("after cap");
  vi.advanceTimersByTime(100);
  expect(publish).toHaveBeenCalledTimes(2);
  const cancelled = codexSampleStream(publish);
  cancelled.append("not delivered");
  cancelled.close();
  vi.advanceTimersByTime(100);
  expect(publish).toHaveBeenCalledTimes(2);
});

it("does not split an astral character or skip over it at the cap", () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const stream = codexSampleStream(publish);
  stream.append("x".repeat(31997) + "😀");
  stream.append("y");
  vi.advanceTimersByTime(100);
  expect(publish).toHaveBeenCalledWith("x".repeat(31997));
});
