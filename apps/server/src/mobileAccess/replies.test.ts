import { OrchestrationThread, TurnId } from "@t3tools/contracts";
import { activeSteerTurnId } from "@t3tools/shared/providerRuntimeCapabilities";
import { Schema } from "effect";
import { expect, it, vi } from "vitest";
import { createEmptyReadModel } from "../orchestration/projector.ts";
import { makeMobileReplies, mobileReplyRevision } from "./replies.ts";

it("recovers a committed user message when the submission ledger has no receipt", async () => {
  const submit = vi.fn();
  const replies = makeMobileReplies({
    ledger: async () => null,
    projectedUserMessage: async (threadId, messageId) =>
      threadId === "thread" && messageId === "message" ? "hello" : undefined,
    paused: async () => false,
    submit,
  });
  const identity = { threadId: "thread", messageId: "message", submissionId: "submission" };
  expect(await replies.status(identity)).toEqual({ disposition: "started" });
  expect(await replies.status({ ...identity, threadId: "elsewhere" })).toEqual({
    disposition: "unknown",
  });
  const request = {
    ...identity,
    text: "hello",
    intent: "auto",
    replyRevision: "old-revision",
    createdAt: "2026-11-28T00:00:00.000Z",
  };
  expect(await replies.submit(request, undefined, () => true)).toEqual({ disposition: "started" });
  expect(await replies.submit({ ...request, text: "different" }, undefined, () => true)).toEqual({
    disposition: "rejected",
    reason: "id-conflict",
  });
  expect(submit).not.toHaveBeenCalled();
});

it("only admits a steer against the observed, supported turn and rechecks at admission", async () => {
  const at = "2026-11-28T00:00:00.000Z";
  const thread = Schema.decodeUnknownSync(OrchestrationThread)({
    id: "thread",
    projectId: "project",
    title: "Conversation",
    model: "gpt-5-codex",
    runtimeMode: "approval-required",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    deletedAt: null,
    createdAt: at,
    lastInteractionAt: at,
    updatedAt: at,
    messages: [],
    activities: [],
    checkpoints: [],
    session: {
      threadId: "thread",
      status: "running",
      providerName: "codex",
      runtimeMode: "approval-required",
      activeTurnId: "observed-turn",
      lastError: null,
      updatedAt: at,
      capabilities: {
        generation: 1,
        discovery: "static",
        checkedAt: at,
        actions: [{ action: "steer", supported: true }],
      },
    },
  });
  const model = createEmptyReadModel(at);
  const changedTurn = {
    ...thread,
    session: { ...thread.session!, activeTurnId: TurnId.makeUnsafe("next-turn") },
  };
  const changedMode = {
    ...thread,
    session: { ...thread.session!, runtimeMode: "full-access" as const },
  };
  const unsupported = {
    ...thread,
    session: { ...thread.session!, capabilities: null },
  };
  expect(activeSteerTurnId(thread)).toBe("observed-turn");
  expect(activeSteerTurnId(changedMode)).toBeNull();
  expect(activeSteerTurnId(unsupported)).toBeNull();

  const submit = vi.fn<Parameters<typeof makeMobileReplies>[0]["submit"]>(
    async (input, _hash, beforeAdmission) => {
      expect(input.intent).toBe("steer");
      expect(input.command.expectedTurnId).toBe("observed-turn");
      expect(beforeAdmission(thread, model)).toBeUndefined();
      expect(beforeAdmission(changedTurn, model)?.code).toBe("SteerTargetChanged");
      expect(beforeAdmission(changedMode, model)?.code).toBe("SteerTargetChanged");
      expect(beforeAdmission(unsupported, model)?.code).toBe("SteerTargetChanged");
      return { disposition: "steered", sequence: 10, submissionId: input.submissionId };
    },
  );
  const replies = makeMobileReplies({
    ledger: async () => null,
    projectedUserMessage: async () => undefined,
    paused: async () => false,
    submit,
  });
  const request = {
    threadId: thread.id,
    submissionId: "submission",
    messageId: "message",
    text: "Adjust the running task.",
    intent: "steer",
    observedTurnId: "observed-turn",
    replyRevision: mobileReplyRevision(thread),
    createdAt: at,
  };
  for (const stale of [changedTurn, changedMode, unsupported]) {
    expect(await replies.submit(request, stale, () => true)).toEqual({
      disposition: "rejected",
      reason: "stale-turn",
    });
  }
  expect(await replies.submit(request, thread, () => true)).toEqual({ disposition: "steered" });
  expect(submit).toHaveBeenCalledTimes(1);
});
