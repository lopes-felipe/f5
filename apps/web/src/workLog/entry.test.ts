import type { OrchestrationThreadActivity } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";

import { workLogEntryFromActivity, type WorkLogEntryContext } from "./entry";
import { makeActivity } from "../test/workLogFixtures";

function context(overrides: Partial<WorkLogEntryContext> = {}): WorkLogEntryContext {
  return {
    latestTurnId: undefined,
    runtimeWarningVisibility: "hidden",
    pendingUserInputRequestIds: undefined,
    userInputQuestions: new Map(),
    answeredUserInputRequestIds: new Set(),
    toolCallKeyByActivity: new Map(),
    toolStartedAtByCallKey: new Map(),
    mcpStatusNamesByKey: new Map(),
    ...overrides,
  };
}

describe("workLogEntryFromActivity", () => {
  const command = makeActivity({
    id: "cmd",
    turnId: "t1",
    createdAt: "2026-02-23T00:00:05.000Z",
    payload: {
      itemType: "command_execution",
      providerItemId: "cmd-1",
      status: "failed",
      command: "bun run typecheck",
      detail: "error TS2304 <exited with exit code 2>",
    },
  });

  it("reads a tool call's command, status, category and issue flag", () => {
    expect(workLogEntryFromActivity(command, context())).toMatchObject({
      id: "cmd",
      turnId: "t1",
      providerItemId: "cmd-1",
      command: "bun run typecheck",
      detail: "error TS2304",
      status: "failed",
      category: "tool",
      isIssue: true,
    });
  });

  it("reuses the entry until an input beyond the activity changes", () => {
    const first = workLogEntryFromActivity(command, context());
    expect(workLogEntryFromActivity(command, context())).toBe(first);
    const started = workLogEntryFromActivity(
      command,
      context({
        toolCallKeyByActivity: new Map<OrchestrationThreadActivity, string>([[command, "key"]]),
        toolStartedAtByCallKey: new Map([["key", "2026-02-23T00:00:01.000Z"]]),
      }),
    );
    expect(started).not.toBe(first);
    expect(started.startedAt).toBe("2026-02-23T00:00:01.000Z");
  });

  it("files runtime errors as issues with their message as detail", () => {
    const error = makeActivity({
      kind: "runtime.error",
      tone: "error",
      summary: "Runtime error",
      payload: { message: "Stream closed" },
    });
    expect(workLogEntryFromActivity(error, context())).toMatchObject({
      label: "Runtime error",
      detail: "Stream closed",
      category: "issue",
      isIssue: true,
    });
  });
});
