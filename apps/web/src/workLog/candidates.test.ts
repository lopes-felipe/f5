import type { OrchestrationThreadActivity, TurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";

import { isWorkLogCandidate, type WorkLogCandidateContext } from "./candidates";
import { makeActivity, turn } from "../test/workLogFixtures";

function context(overrides: Partial<WorkLogCandidateContext> = {}): WorkLogCandidateContext {
  return {
    userInputQuestions: new Map(),
    resolvedUserInputRequestIds: new Set(),
    questionRequestTurnIds: new Set(),
    usageLimitRowByTurn: new Map(),
    suppressCommandToolLifecycle: false,
    runtimeWarningVisibility: "hidden",
    ...overrides,
  };
}

describe("isWorkLogCandidate", () => {
  it("drops bookkeeping activities and checkpoints", () => {
    for (const kind of [
      "runtime.configured",
      "account.updated",
      "account.rate-limits.updated",
      "task.started",
      "task.completed",
    ]) {
      expect(isWorkLogCandidate(makeActivity({ kind }), context())).toBe(false);
    }
    expect(
      isWorkLogCandidate(
        makeActivity({ kind: "info", summary: "Checkpoint captured", tone: "info" }),
        context(),
      ),
    ).toBe(false);
    expect(isWorkLogCandidate(makeActivity({ kind: "tool.completed" }), context())).toBe(true);
  });

  it("keeps tool starts only for collaboration and automation calls", () => {
    expect(isWorkLogCandidate(makeActivity({ kind: "tool.started" }), context())).toBe(false);
    expect(
      isWorkLogCandidate(
        makeActivity({
          kind: "tool.started",
          payload: {
            itemType: "collab_agent_tool_call",
            providerItemId: "collab-1",
            status: "inProgress",
            subagentSenderThreadId: "parent",
            subagentReceiverThreadIds: ["agent-a"],
            codexCollaborationTool: "wait",
          },
        }),
        context(),
      ),
    ).toBe(true);
    expect(
      isWorkLogCandidate(
        makeActivity({
          kind: "tool.started",
          payload: {
            itemType: "mcp_tool_call",
            providerItemId: "computer-1",
            status: "inProgress",
            mcpServerName: "f5_computer",
            computerTool: true,
            mcpToolName: "computer_click",
          },
        }),
        context(),
      ),
    ).toBe(true);
  });

  it("hides ordinary runtime warnings unless they are visible or always shown", () => {
    const warning = (payload: Record<string, unknown>) =>
      makeActivity({ kind: "runtime.warning", tone: "info", payload });
    expect(isWorkLogCandidate(warning({ message: "slow" }), context())).toBe(false);
    expect(
      isWorkLogCandidate(
        warning({ message: "slow" }),
        context({ runtimeWarningVisibility: "summarized" }),
      ),
    ).toBe(true);
    expect(isWorkLogCandidate(warning({ message: "bad", category: "protocol" }), context())).toBe(
      true,
    );
    expect(isWorkLogCandidate(warning({ message: "x", actionable: true }), context())).toBe(true);
    for (const category of ["guardian", "verification"]) {
      expect(isWorkLogCandidate(warning({ message: "check", category }), context())).toBe(true);
    }
  });

  it("drops benign Codex stderr even when warnings are visible", () => {
    const stderr = makeActivity({
      kind: "runtime.warning",
      tone: "info",
      payload: { message: "state db missing rollout path for thread abc", category: "protocol" },
    });
    expect(isWorkLogCandidate(stderr, context({ runtimeWarningVisibility: "summarized" }))).toBe(
      false,
    );
  });

  it("drops an automation call's start that has no provider item id", () => {
    expect(
      isWorkLogCandidate(
        makeActivity({
          kind: "tool.started",
          payload: {
            itemType: "mcp_tool_call",
            status: "inProgress",
            mcpServerName: "f5_computer",
            computerTool: true,
            mcpToolName: "computer_click",
          },
        }),
        context(),
      ),
    ).toBe(false);
  });

  it("drops command tool lifecycles when command rows replace them", () => {
    const command = makeActivity({
      kind: "tool.completed",
      payload: { itemType: "command_execution" },
    });
    expect(isWorkLogCandidate(command, context())).toBe(true);
    expect(isWorkLogCandidate(command, context({ suppressCommandToolLifecycle: true }))).toBe(
      false,
    );
  });

  it("keeps only the usage-limit row that stands for its turn", () => {
    const usageLimit = { provider: "codex", resetsAt: "2026-02-23T05:00:00.000Z" };
    const warning = makeActivity({
      id: "warning",
      kind: "runtime.warning",
      turnId: "t1",
      payload: { message: "limit", usageLimit },
    });
    const error = makeActivity({
      id: "error",
      kind: "runtime.error",
      turnId: "t1",
      tone: "error",
      payload: { message: "limit", usageLimit },
    });
    const usageLimitRowByTurn = new Map<TurnId, OrchestrationThreadActivity>([[turn("t1"), error]]);
    expect(isWorkLogCandidate(error, context({ usageLimitRowByTurn }))).toBe(true);
    // A usage-limit warning is always shown while it stands for its turn, until the error arrives.
    expect(
      isWorkLogCandidate(
        warning,
        context({ usageLimitRowByTurn: new Map([[turn("t1"), warning]]) }),
      ),
    ).toBe(true);
    expect(isWorkLogCandidate(warning, context({ usageLimitRowByTurn }))).toBe(false);
  });

  it("hides an answered question's request and the tool row its card replaces", () => {
    const questions = new Map([["req-1", []]]);
    const requested = makeActivity({
      kind: "user-input.requested",
      turnId: "t1",
      payload: { requestId: "req-1" },
    });
    expect(isWorkLogCandidate(requested, context({ userInputQuestions: questions }))).toBe(true);
    expect(
      isWorkLogCandidate(
        requested,
        context({
          userInputQuestions: questions,
          resolvedUserInputRequestIds: new Set(["req-1"]),
        }),
      ),
    ).toBe(false);

    const askTool = (status: string) =>
      makeActivity({
        kind: "tool.completed",
        turnId: "t1",
        payload: { itemType: "dynamic_tool_call", detail: "AskUserQuestion: Pick one", status },
      });
    const withCard = context({ questionRequestTurnIds: new Set([turn("t1")]) });
    expect(isWorkLogCandidate(askTool("completed"), context())).toBe(true);
    expect(isWorkLogCandidate(askTool("completed"), withCard)).toBe(false);
    expect(isWorkLogCandidate(askTool("failed"), withCard)).toBe(true);
  });

  it("keeps a question tool row with no turn or an error tone", () => {
    const withCard = context({ questionRequestTurnIds: new Set([turn("t1")]) });
    const payload = {
      itemType: "dynamic_tool_call",
      detail: "AskUserQuestion: Pick one",
      status: "completed",
    };
    expect(isWorkLogCandidate(makeActivity({ kind: "tool.completed", payload }), withCard)).toBe(
      true,
    );
    expect(
      isWorkLogCandidate(
        makeActivity({ kind: "tool.completed", turnId: "t1", tone: "error", payload }),
        withCard,
      ),
    ).toBe(true);
  });
});
