import { ProviderDriverKind, RuntimeRequestId, TurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";
import { readToolActivityPayload } from "@t3tools/shared/orchestrationActivityPayload";
import { extractCommandExecutionCommand } from "../../orchestration/ingestion/runtimeIngestionHelpers.ts";

import {
  makeAcpAssistantItemEvent,
  makeAcpContentDeltaEvent,
  makeAcpPlanUpdatedEvent,
  makeAcpNoticeEvent,
  makeAcpRequestOpenedEvent,
  makeAcpRequestResolvedEvent,
  makeAcpToolCallEvent,
} from "./AcpCoreRuntimeEvents.ts";

describe("AcpCoreRuntimeEvents", () => {
  const toolEvent = (toolCall: Parameters<typeof makeAcpToolCallEvent>[0]["toolCall"]) =>
    makeAcpToolCallEvent({
      stamp: { eventId: "event-1" as never, createdAt: "2026-03-27T00:00:00.000Z" },
      provider: ProviderDriverKind.make("antigravity"),
      threadId: "thread-1" as never,
      turnId: TurnId.make("turn-1"),
      toolCall,
      rawPayload: {},
    });

  it.each([
    [{ rawInput: { file_path: "/workspace/mockup.png" } }, "/workspace/mockup.png"],
    [{ locations: [{ path: "images/demo.webp" }] }, "images/demo.webp"],
    [{ rawInput: { path: "README.md" } }, undefined],
    [{ rawInput: { path: "bad\npath.png" } }, undefined],
    [{ rawInput: { path: "https://example.com/image.png" } }, undefined],
    [{ rawInput: { path: "http://example.com/image.png" } }, undefined],
    [{ rawInput: { path: "file:///workspace/image.png" } }, undefined],
  ])("projects ACP image reads through the existing preview payload", (data, imagePath) => {
    const event = toolEvent({ toolCallId: "read", kind: "read", status: "completed", data });
    expect(readToolActivityPayload(event.payload)?.imagePath).toBe(imagePath);
  });

  it("omits the preview of a failed ACP image read", () => {
    const event = toolEvent({
      toolCallId: "read",
      kind: "read",
      status: "failed",
      data: { rawInput: { path: "image.png" } },
    });
    expect(readToolActivityPayload(event.payload)?.imagePath).toBeUndefined();
  });

  it("keeps a commandless execute title separate from shell input", () => {
    const event = toolEvent({
      toolCallId: "execute",
      kind: "execute",
      title: "Ran command",
      status: "inProgress",
      data: { title: "Monitor build" },
    });
    expect(event.payload).toMatchObject({ itemType: "command_execution", title: "Monitor build" });
    if (event.type !== "item.updated") throw new Error("Expected a tool update");
    expect(extractCommandExecutionCommand(event)).toBe("[command unavailable]");
  });

  it("maps session notices to warnings without assistant message events", () => {
    expect(
      makeAcpNoticeEvent({
        stamp: { eventId: "notice-1" as never, createdAt: "2026-11-20T00:00:00.000Z" },
        provider: ProviderDriverKind.make("antigravity"),
        threadId: "thread-1" as never,
        turnId: undefined,
        notice: {
          title: "Skipped skill",
          description: "Could not load SKILL.md",
          severity: "warning",
        },
      }),
    ).toMatchObject({
      type: "runtime.warning",
      payload: {
        message: "Skipped skill\n\nCould not load SKILL.md",
        detail: { severity: "warning" },
        category: "provider",
      },
    });
  });
  it("maps ACP permission requests to canonical runtime events", () => {
    const stamp = { eventId: "event-1" as never, createdAt: "2026-03-27T00:00:00.000Z" };
    const turnId = TurnId.make("turn-1");
    const permissionRequest = {
      kind: "execute" as const,
      detail: "cat package.json",
      toolCall: {
        toolCallId: "tool-1",
        kind: "execute",
        status: "pending" as const,
        command: "cat package.json",
        detail: "cat package.json",
        data: { toolCallId: "tool-1", kind: "execute" },
      },
    };

    expect(
      makeAcpRequestOpenedEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        requestId: RuntimeRequestId.make("request-1"),
        permissionRequest,
        detail: "cat package.json",
        args: { command: ["cat", "package.json"] },
        source: "acp.jsonrpc",
        method: "session/request_permission",
        rawPayload: { sessionId: "session-1" },
      }),
    ).toMatchObject({
      type: "request.opened",
      payload: {
        requestType: "exec_command_approval",
        detail: "cat package.json",
      },
    });

    expect(
      makeAcpRequestResolvedEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        requestId: RuntimeRequestId.make("request-1"),
        permissionRequest,
        decision: "accept",
      }),
    ).toMatchObject({
      type: "request.resolved",
      payload: {
        requestType: "exec_command_approval",
        decision: "accept",
      },
    });
  });

  it("maps ACP core plan, tool-call, and content updates", () => {
    const stamp = { eventId: "event-1" as never, createdAt: "2026-03-27T00:00:00.000Z" };
    const turnId = TurnId.make("turn-1");

    expect(
      makeAcpPlanUpdatedEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        payload: {
          plan: [{ step: "Inspect state", status: "inProgress" }],
        },
        source: "acp.cursor.extension",
        method: "cursor/update_todos",
        rawPayload: { todos: [] },
      }),
    ).toMatchObject({
      type: "turn.plan.updated",
      raw: {
        method: "cursor/update_todos",
      },
    });

    expect(
      makeAcpToolCallEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        toolCall: {
          toolCallId: "tool-1",
          kind: "execute",
          status: "completed",
          title: "Terminal",
          detail: "bun run test",
          data: { command: "bun run test" },
        },
        rawPayload: { sessionId: "session-1" },
      }),
    ).toMatchObject({
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: "completed",
      },
    });

    expect(
      makeAcpContentDeltaEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        itemId: "assistant:session-1:segment:0",
        text: "hello",
        rawPayload: { sessionId: "session-1" },
      }),
    ).toMatchObject({
      type: "content.delta",
      itemId: "assistant:session-1:segment:0",
      payload: {
        delta: "hello",
      },
    });

    expect(
      makeAcpAssistantItemEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        itemId: "assistant:session-1:segment:0",
        lifecycle: "item.started",
      }),
    ).toMatchObject({
      type: "item.started",
      itemId: "assistant:session-1:segment:0",
      payload: {
        itemType: "assistant_message",
        status: "inProgress",
      },
    });
  });
});
