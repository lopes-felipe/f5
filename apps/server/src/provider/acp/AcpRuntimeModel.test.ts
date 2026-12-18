import { describe, expect, it } from "vitest";

import type * as EffectAcpSchema from "effect-acp/schema";

import {
  type AcpToolCallState,
  extractModelConfigId,
  findModelConfigOption,
  decideToolCallUpdateEmission,
  mergeToolCallState,
  boundPermissionRequestPayload,
  parsePermissionRequest,
  withTrackedPermissionToolCall,
  parseSessionModeState,
  parseSessionUpdateEvent,
} from "./AcpRuntimeModel.ts";

describe("AcpRuntimeModel", () => {
  it("labels a lazy MCP tool without changing the native permission identity", () => {
    const rawInput = { ServerName: "example", ToolName: "read_status", Arguments: {} };
    const toolCall = {
      toolCallId: "call",
      title: "Run call_mcp_tool",
      kind: "execute" as const,
      rawInput,
    };
    const request = parsePermissionRequest({ sessionId: "session", toolCall, options: [] });
    expect(request).toMatchObject({
      kind: "execute",
      detail: "example / read_status",
      toolCall: { title: "example / read_status", data: { title: toolCall.title, rawInput } },
    });
    expect(
      parseSessionUpdateEvent({
        sessionId: "session",
        update: { ...toolCall, sessionUpdate: "tool_call" },
      }).events[0],
    ).toMatchObject({ toolCall: { title: "example / read_status" } });
    const ambiguous = { ...toolCall, rawInput: { ...rawInput, server: "different" } };
    expect(
      parsePermissionRequest({ sessionId: "session", toolCall: ambiguous, options: [] }).detail,
    ).toBe(toolCall.title);
  });
  it("recognizes command monitors without treating their display titles as commands", () => {
    const monitor = (rawOutput?: unknown) =>
      parseSessionUpdateEvent({
        sessionId: "session",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "monitor",
          kind: "other",
          title: "Monitor terminal \x60build\x60",
          rawInput: { variant: "monitor" },
          rawOutput,
        },
      }).events[0];
    expect(monitor()).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: { kind: "execute" },
    });
    expect(monitor()).not.toHaveProperty("toolCall.command");
    expect(monitor({ command: "bun run build" })).toHaveProperty(
      "toolCall.command",
      "bun run build",
    );
    const started = monitor();
    const update = parseSessionUpdateEvent({
      sessionId: "session",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "monitor",
        rawOutput: { command: "bun run build" },
      },
    }).events[0];
    if (started?._tag !== "ToolCallUpdated" || update?._tag !== "ToolCallUpdated")
      throw new Error("Expected two tool updates");
    expect(mergeToolCallState(started.toolCall, update.toolCall)).toMatchObject({
      kind: "execute",
      command: "bun run build",
      data: { command: "bun run build" },
    });
  });

  it("bounds notices without creating assistant content", () => {
    const result = parseSessionUpdateEvent({
      sessionId: "session",
      update: {
        sessionUpdate: "notice",
        severity: " warning ",
        title: " Skipped skill ",
        description: "x".repeat(5000),
      },
    });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      _tag: "NoticeReceived",
      severity: "warning",
      title: "Skipped skill",
      description: "x".repeat(4096),
    });
    expect(
      parseSessionUpdateEvent({
        sessionId: "session",
        update: { sessionUpdate: "notice", severity: "info", title: "   " },
      }).events,
    ).toEqual([]);
  });
  it("parses session titles and ignores blank ones", () => {
    expect(
      parseSessionUpdateEvent({
        sessionId: "s",
        update: { sessionUpdate: "session_info_update", title: "  Fix the parser  " },
      }).events,
    ).toMatchObject([{ _tag: "SessionInfoUpdated", title: "Fix the parser" }]);
    expect(
      parseSessionUpdateEvent({
        sessionId: "s",
        update: { sessionUpdate: "session_info_update", title: " " },
      }).events,
    ).toEqual([]);
  });
  it("recovers a title-only command from an actually parsed tracked call", () => {
    const parsed = parseSessionUpdateEvent({
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "title-only",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawInput: {},
      },
    });
    const event = parsed.events[0];
    expect(event?._tag).toBe("ToolCallUpdated");
    if (event?._tag !== "ToolCallUpdated") throw new Error("Expected tracked tool call");
    expect(
      parsePermissionRequest(
        withTrackedPermissionToolCall(
          {
            sessionId: "s",
            toolCall: { toolCallId: "title-only" },
            options: [],
          },
          event.toolCall,
        ),
      ),
    ).toMatchObject({ kind: "execute", detail: "git status" });
  });
  it("bounds a permission request's rawOutput and text content for publishing", () => {
    const huge = "x".repeat(50_000);
    const request = {
      sessionId: "s",
      toolCall: {
        toolCallId: "big",
        rawInput: { command: "cat big.log" },
        rawOutput: { output: huge, exitCode: 0 },
        content: [{ type: "content" as const, content: { type: "text" as const, text: huge } }],
      },
      options: [],
    };
    const bounded = boundPermissionRequestPayload(request);
    expect(JSON.stringify(bounded).length).toBeLessThan(20_000);
    expect(bounded.toolCall.rawInput).toEqual({ command: "cat big.log" });
    expect((bounded.toolCall.rawOutput as { exitCode: number }).exitCode).toBe(0);
    // The original stays whole for the policy decision.
    expect(request.toolCall.rawOutput.output).toHaveLength(50_000);
    // Small payloads pass through by reference.
    const small = { ...request, toolCall: { toolCallId: "small", rawOutput: "ok" } };
    expect(boundPermissionRequestPayload(small)).toBe(small);
  });
  it("takes approval detail from Antigravity's CommandLine over a generic tool name", () => {
    for (const key of ["CommandLine", "command_line", "commandLine"])
      expect(
        parsePermissionRequest({
          sessionId: "s",
          toolCall: {
            toolCallId: "agy",
            kind: "execute",
            title: "run_command",
            rawInput: { [key]: "rm -rf build", WaitMsBeforeAsync: 5000 },
          },
          options: [],
        }),
        key,
      ).toMatchObject({ kind: "execute", detail: "rm -rf build" });
  });
  it("fills ID-only approvals but preserves explicit clears and non-execution kinds", () => {
    const tracked = {
      toolCallId: "tool",
      kind: "execute",
      data: { title: "git status", rawInput: { command: "git status" } },
    };
    const request = { sessionId: "session", toolCall: { toolCallId: "tool" }, options: [] };
    expect(parsePermissionRequest(withTrackedPermissionToolCall(request, tracked))).toMatchObject({
      kind: "execute",
      detail: "git status",
    });
    expect(
      withTrackedPermissionToolCall(
        {
          ...request,
          toolCall: {
            toolCallId: "tool",
            kind: null,
            title: null,
            rawInput: null,
          },
        },
        tracked,
      ).toolCall,
    ).toMatchObject({ kind: null, title: null, rawInput: null });
    expect(
      withTrackedPermissionToolCall(request, { ...tracked, kind: "read" }).toolCall.kind,
    ).toBeUndefined();
  });
  it("keeps thinking chunks separate from assistant output", () => {
    expect(
      parseSessionUpdateEvent({
        sessionId: "s",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking" },
        },
      }),
    ).toMatchObject({
      events: [{ _tag: "ContentDelta", text: "Thinking", streamKind: "reasoning_text" }],
    });
  });
  it("retains native slash command names and input hints", () => {
    expect(
      parseSessionUpdateEvent({
        sessionId: "s",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "review", description: "Review changes", input: { hint: "branch" } },
          ],
        },
      }),
    ).toMatchObject({
      events: [
        {
          _tag: "SlashCommandsUpdated",
          commands: [{ name: "review", description: "Review changes", argumentHint: "branch" }],
        },
      ],
    });
  });

  it("parses session mode state from typed ACP session setup responses", () => {
    const modeState = parseSessionModeState({
      sessionId: "session-1",
      modes: {
        currentModeId: " code ",
        availableModes: [
          { id: " ask ", name: " Ask ", description: " Request approval " },
          { id: " code ", name: " Code " },
        ],
      },
      configOptions: [],
    } satisfies EffectAcpSchema.NewSessionResponse);

    expect(modeState).toEqual({
      currentModeId: "code",
      availableModes: [
        { id: "ask", name: "Ask", description: "Request approval" },
        { id: "code", name: "Code" },
      ],
    });
  });

  it("extracts the model config id from typed ACP config options", () => {
    const modelConfigId = extractModelConfigId({
      sessionId: "session-1",
      configOptions: [
        {
          id: "approval",
          name: "Approval Mode",
          category: "permission",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Ask" }],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Auto" }],
        },
      ],
    } satisfies EffectAcpSchema.NewSessionResponse);

    expect(modelConfigId).toBe("model");
  });

  it("discovers and selects models from the same config option", () => {
    const select = (id: string, category?: string) =>
      ({
        id,
        name: id,
        ...(category ? { category } : {}),
        type: "select",
        currentValue: `${id}-current`,
        options: [{ value: `${id}-current`, name: id }],
      }) satisfies EffectAcpSchema.SessionConfigOption;
    const configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
      { id: "model_fast", name: "Fast", category: "model", type: "boolean", currentValue: false },
      select("model"),
      select("llm", "model"),
      select("subagent_llm", "model"),
    ];

    expect(findModelConfigOption(configOptions)?.id).toBe("llm");
    expect(extractModelConfigId({ sessionId: "session-1", configOptions })).toBe("llm");
    expect(findModelConfigOption([select("mode", "mode"), select("model")])?.id).toBe("model");
    expect(findModelConfigOption([select("mode", "mode")])).toBeUndefined();
    expect(findModelConfigOption(undefined)).toBeUndefined();
  });

  it("projects typed ACP tool call updates into runtime events", () => {
    const created = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        title: "Terminal",
        kind: "execute",
        status: "pending",
        rawInput: {
          executable: "bun",
          args: ["run", "typecheck"],
        },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Running checks",
            },
          },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(created.events).toEqual([
      {
        _tag: "ToolCallUpdated",
        toolCall: {
          toolCallId: "tool-1",
          kind: "execute",
          title: "Ran command",
          status: "pending",
          command: "bun run typecheck",
          detail: "bun run typecheck",
          data: {
            toolCallId: "tool-1",
            title: "Terminal",
            kind: "execute",
            command: "bun run typecheck",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
      },
    ]);

    const updated = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        status: "completed",
        rawOutput: { exitCode: 0 },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(updated.events).toHaveLength(1);
    expect(updated.events[0]?._tag).toBe("ToolCallUpdated");
    const createdEvent = created.events[0];
    const updatedEvent = updated.events[0];
    if (createdEvent?._tag === "ToolCallUpdated" && updatedEvent?._tag === "ToolCallUpdated") {
      expect(mergeToolCallState(createdEvent.toolCall, updatedEvent.toolCall)).toMatchObject({
        toolCallId: "tool-1",
        status: "completed",
        title: "Ran command",
        detail: "bun run typecheck",
        command: "bun run typecheck",
      });
    }
  });

  it("ends a tool call that ACP reports as cancelled", () => {
    const toolCall = (status: "in_progress" | "cancelled") => {
      const parsed = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
          toolCallId: "tool-1",
          title: "Run sleep 60",
          kind: "execute",
          status,
        },
      } as EffectAcpSchema.SessionNotification);
      const event = parsed.events[0];
      if (event?._tag !== "ToolCallUpdated") {
        throw new Error("expected a tool call update");
      }
      return event.toolCall;
    };

    const running = toolCall("in_progress");
    const cancelled = mergeToolCallState(running, toolCall("cancelled"));
    expect(cancelled.status).toBe("failed");
    expect(
      decideToolCallUpdateEmission({
        previous: running,
        next: cancelled,
        lastEmittedDetailLength: 0,
        skippedSinceEmit: 0,
      }).emit,
    ).toBe(true);
  });

  it("trims padded current mode updates before emitting a mode change", () => {
    const result = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: " code ",
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(result.modeId).toBe("code");
    expect(result.events).toEqual([
      {
        _tag: "ModeChanged",
        modeId: "code",
      },
    ]);
  });

  it("projects usage_update as a context sample and ignores malformed frames", () => {
    const parse = (update: Record<string, unknown>) =>
      parseSessionUpdateEvent({
        sessionId: "session-1",
        update: { sessionUpdate: "usage_update", ...update },
      } as unknown as EffectAcpSchema.SessionNotification).events;

    expect(parse({ used: 51_234.4, size: 1_048_576 })).toEqual([
      { _tag: "UsageUpdated", used: 51_234, size: 1_048_576 },
    ]);
    for (const malformed of [
      { used: -1, size: 100 },
      { used: 1, size: 0 },
      { used: "1", size: 100 },
      { used: 1, size: Number.POSITIVE_INFINITY },
      { size: 100 },
    ])
      expect(parse(malformed), JSON.stringify(malformed)).toEqual([]);
  });

  it("projects typed ACP plan and content updates", () => {
    const planResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: " Inspect state ", priority: "high", status: "completed" },
          { content: "", priority: "medium", status: "in_progress" },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(planResult.events).toEqual([
      {
        _tag: "PlanUpdated",
        payload: {
          plan: [
            { step: "Inspect state", status: "completed" },
            { step: "Step 2", status: "inProgress" },
          ],
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "plan",
            entries: [
              { content: " Inspect state ", priority: "high", status: "completed" },
              { content: "", priority: "medium", status: "in_progress" },
            ],
          },
        },
      },
    ]);

    const contentResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "hello from acp",
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(contentResult.events).toEqual([
      {
        _tag: "ContentDelta",
        text: "hello from acp",
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "hello from acp",
            },
          },
        },
      },
    ]);
  });

  it("keeps permission request parsing compatible with loose extension payloads", () => {
    const request = parsePermissionRequest({
      sessionId: "session-1",
      options: [
        {
          optionId: "allow-once",
          name: "Allow once",
          kind: "allow_once",
        },
      ],
      toolCall: {
        toolCallId: "tool-1",
        title: "`cat package.json`",
        kind: "execute",
        status: "pending",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Not in allowlist",
            },
          },
        ],
      },
    });

    expect(request).toMatchObject({
      kind: "execute",
      detail: "cat package.json",
      toolCall: {
        toolCallId: "tool-1",
        kind: "execute",
        status: "pending",
        command: "cat package.json",
      },
    });
  });
  it("bounds an oversized cumulative tool_call_update content buffer to a tail window", () => {
    // Mirrors Grok's ACP CLI resending the ENTIRE accumulated terminal output on every
    // tool_call_update notification instead of a delta (see upstream #6556).
    const hugeText = Array.from({ length: 2_000 }, (_, i) => `line ${i}: ${"x".repeat(50)}`).join(
      "\n",
    );
    expect(hugeText.length).toBeGreaterThan(60_000);

    const result = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        // Real ACP `tool_call_update` deltas typically omit `title` (already established by
        // the initial `tool_call`); that is also the shape that surfaces raw content as detail.
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        kind: "other",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: hugeText } }],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(result.events).toHaveLength(1);
    const event = result.events[0];
    if (event?._tag !== "ToolCallUpdated") {
      throw new Error("expected a ToolCallUpdated event");
    }

    expect(event.toolCall.detail).toBeDefined();
    const detail = event.toolCall.detail!;
    // 8000 chars of tail plus the truncation marker, regardless of input size.
    expect(detail.length).toBe(8_028);
    expect(detail.startsWith("[Earlier output truncated]")).toBe(true);
    expect(detail.endsWith(hugeText.slice(-100))).toBe(true);

    // The raw payload threaded through for logging/persistence must not smuggle the full
    // cumulative buffer back in either.
    const rawUpdate = (
      event.rawPayload as {
        readonly update: {
          readonly content: ReadonlyArray<{ readonly content: { text: string } }>;
        };
      }
    ).update;
    expect(rawUpdate.content[0]?.content.text.length).toBeLessThan(8_100);
    expect(JSON.stringify(event).length).toBeLessThan(hugeText.length);
  });

  it.each([
    [undefined, "pending"],
    [undefined, "inProgress"],
    ["unchanged detail", "pending"],
    ["unchanged detail", "inProgress"],
  ] as const)("emits status transitions with detail %s and next status %s", (detail, status) => {
    const previous: AcpToolCallState = {
      toolCallId: "status",
      title: "Inspect repository",
      status: status === "pending" ? "inProgress" : "pending",
      ...(detail ? { detail } : {}),
      data: {},
    };
    expect(
      decideToolCallUpdateEmission({
        previous,
        next: { ...previous, status },
        lastEmittedDetailLength: detail?.length,
        skippedSinceEmit: 0,
      }),
    ).toEqual({ emit: true, skippedSinceEmit: 0 });
  });

  it("emits first tool state and title-only changes without detail text", () => {
    const first: AcpToolCallState = {
      toolCallId: "title",
      title: "Inspect repository",
      status: "pending",
      data: {},
    };
    expect(
      decideToolCallUpdateEmission({
        previous: undefined,
        next: first,
        lastEmittedDetailLength: undefined,
        skippedSinceEmit: 0,
      }).emit,
    ).toBe(true);
    expect(
      decideToolCallUpdateEmission({
        previous: first,
        next: { ...first, title: "Renamed tool" },
        lastEmittedDetailLength: undefined,
        skippedSinceEmit: 4,
      }),
    ).toEqual({ emit: true, skippedSinceEmit: 0 });
  });

  it("emits changed structured output immediately while ignoring identical snapshots", () => {
    const previous: AcpToolCallState = {
      toolCallId: "output",
      status: "inProgress",
      detail: "Tool output",
      data: { rawOutput: { text: "first" } },
    };
    expect(
      decideToolCallUpdateEmission({
        previous,
        next: { ...previous, data: { rawOutput: { text: "other" } } },
        lastEmittedDetailLength: previous.detail?.length,
        skippedSinceEmit: 0,
      }),
    ).toEqual({ emit: true, skippedSinceEmit: 0 });
    expect(
      decideToolCallUpdateEmission({
        previous,
        next: { ...previous, data: { rawOutput: { text: "first" } } },
        lastEmittedDetailLength: previous.detail?.length,
        skippedSinceEmit: 0,
      }),
    ).toEqual({ emit: false, skippedSinceEmit: 0 });
  });

  it.each(["rawInput", "diff"] as const)(
    "samples argument-only %s updates every ten changes and keeps the exact terminal state",
    (kind) => {
      let previous: AcpToolCallState = {
        toolCallId: "arguments",
        title: "Write file",
        status: "inProgress",
        detail: "Write file",
        data: {},
      };
      let skippedSinceEmit = 0;
      const emitted: AcpToolCallState[] = [];
      for (let index = 1; index <= 120; index++) {
        const data =
          kind === "rawInput"
            ? { rawInput: { path: "/fixture/file", content: "x".repeat(index) } }
            : {
                content: [
                  { type: "diff", path: "/fixture/file", oldText: "", newText: "x".repeat(index) },
                ],
              };
        const next = { ...previous, data };
        const decision = decideToolCallUpdateEmission({
          previous,
          next,
          lastEmittedDetailLength: previous.detail?.length,
          skippedSinceEmit,
        });
        skippedSinceEmit = decision.skippedSinceEmit;
        previous = next;
        if (decision.emit) emitted.push(next);
      }
      expect(emitted).toHaveLength(12);
      expect(emitted.at(-1)).toEqual(previous);
      expect(
        decideToolCallUpdateEmission({
          previous,
          next: { ...previous, status: "completed" },
          lastEmittedDetailLength: previous.detail?.length,
          skippedSinceEmit,
        }).emit,
      ).toBe(true);
      // Repeated snapshots must not manufacture progress or spend a sampling slot.
      expect(
        decideToolCallUpdateEmission({
          previous,
          next: JSON.parse(JSON.stringify(previous)),
          lastEmittedDetailLength: previous.detail?.length,
          skippedSinceEmit: 3,
        }),
      ).toEqual({ emit: false, skippedSinceEmit: 3 });
    },
  );

  it.each([
    ["read", "Read file"],
    ["execute", "Ran command"],
    ["edit", "Changed files"],
    ["search", "Searched files"],
    ["other", "Tool"],
    ["other", "Tool call"],
    [undefined, "Read file"],
    [undefined, "Ran command"],
  ] as const)("keeps empty %s/%s placeholders hidden through status changes", (kind, title) => {
    const previous: AcpToolCallState = {
      toolCallId: "placeholder",
      ...(kind ? { kind } : {}),
      title,
      status: "pending",
      data: { rawInput: {} },
    };
    expect(
      decideToolCallUpdateEmission({
        previous: undefined,
        next: previous,
        lastEmittedDetailLength: undefined,
        skippedSinceEmit: 0,
      }).emit,
    ).toBe(false);
    const next = { ...previous, status: "inProgress" as const };
    expect(
      decideToolCallUpdateEmission({
        previous,
        next,
        lastEmittedDetailLength: undefined,
        skippedSinceEmit: 0,
      }).emit,
    ).toBe(false);
    expect(
      decideToolCallUpdateEmission({
        previous: next,
        next: { ...next, status: "completed" },
        lastEmittedDetailLength: undefined,
        skippedSinceEmit: 0,
      }).emit,
    ).toBe(true);
  });

  it("coalesces 1000 rapid cumulative tool_call_update notifications for a redrawing progress bar", () => {
    let previous: AcpToolCallState | undefined;
    let lastEmittedDetailLength: number | undefined;
    let skippedSinceEmit = 0;
    let emittedCount = 0;
    let emittedBytes = 0;
    let notificationBytes = 0;
    let largestEmittedEventBytes = 0;
    let finalDetail: string | undefined;
    let cumulativeBuffer = "";

    for (let i = 0; i < 1_000; i += 1) {
      // Grok resends the FULL accumulated buffer, not a delta, on every redraw.
      cumulativeBuffer += `frame ${i}: ${"#".repeat(50)}\n`;
      const isLast = i === 999;

      const notification = {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-1",
          kind: "other",
          status: isLast ? "completed" : "in_progress",
          content: [{ type: "content", content: { type: "text", text: cumulativeBuffer } }],
        },
      } satisfies EffectAcpSchema.SessionNotification;
      notificationBytes += JSON.stringify(notification).length;

      const { events } = parseSessionUpdateEvent(notification);

      const event = events[0];
      if (event?._tag !== "ToolCallUpdated") {
        continue;
      }

      const merged = mergeToolCallState(previous, event.toolCall);
      const decision = decideToolCallUpdateEmission({
        previous,
        next: merged,
        lastEmittedDetailLength,
        skippedSinceEmit,
      });
      previous = merged;
      skippedSinceEmit = decision.skippedSinceEmit;
      if (decision.emit) {
        emittedCount += 1;
        const eventBytes = JSON.stringify({
          toolCall: merged,
          rawPayload: event.rawPayload,
        }).length;
        emittedBytes += eventBytes;
        largestEmittedEventBytes = Math.max(largestEmittedEventBytes, eventBytes);
        lastEmittedDetailLength = merged.detail?.length;
        finalDetail = merged.detail;
      }
    }

    // The flood as the CLI sends it: 1000 cumulative redraws, ~31.6 MB of JSON.
    expect(notificationBytes).toBeGreaterThan(31_000_000);

    // 1000 cumulative redraws collapse into a fixed, small number of runtime events...
    expect(emittedCount).toBe(114);
    // ...each individually bounded, no matter how long the tool call runs...
    expect(largestEmittedEventBytes).toBeLessThan(25_000);
    // ...so the whole flooding tool call costs ~2.5 MB of runtime events instead of ~31.6 MB.
    expect(emittedBytes).toBeLessThan(2_600_000);
    // ...while the FINAL state (forced by the completed status) still reflects the real,
    // latest output rather than a stale coalesced value.
    expect(finalDetail).toBeDefined();
    expect(finalDetail?.endsWith(`frame 999: ${"#".repeat(50)}`)).toBe(true);
  });

  it("keeps non-text tool call content entries in order when bounding oversized text", () => {
    const hugePrefix = "x".repeat(25_000);
    const hugeTail = "y".repeat(25_000);
    const { events } = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        kind: "edit",
        status: "in_progress",
        content: [
          { type: "content", content: { type: "text", text: hugePrefix } },
          { type: "diff", path: "/repo/file.ts", oldText: "before", newText: "after" },
          { type: "content", content: { type: "text", text: hugeTail } },
          { type: "diff", path: "/repo/other.ts", oldText: "old", newText: "new" },
          { type: "content", content: { type: "text", text: "   " } },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    const event = events[0];
    if (event?._tag !== "ToolCallUpdated") {
      throw new Error("expected a ToolCallUpdated event");
    }
    const content = event.toolCall.data.content as ReadonlyArray<EffectAcpSchema.ToolCallContent>;
    expect(content).toHaveLength(3);
    expect(content[0]).toEqual({
      type: "diff",
      path: "/repo/file.ts",
      oldText: "before",
      newText: "after",
    });
    const lastEntry = content[1];
    if (lastEntry?.type !== "content" || lastEntry.content.type !== "text") {
      throw new Error("expected a bounded text entry");
    }
    expect(lastEntry.content.text.length).toBeLessThan(8_100);
    expect(lastEntry.content.text.endsWith(hugeTail.slice(-100))).toBe(true);
    expect(content[2]).toEqual({
      type: "diff",
      path: "/repo/other.ts",
      oldText: "old",
      newText: "new",
    });
  });

  describe("decideToolCallUpdateEmission", () => {
    const toolCall = (detail: string | undefined, status?: AcpToolCallState["status"]) =>
      ({
        toolCallId: "tool-1",
        title: "Grok Tool",
        ...(status ? { status } : {}),
        ...(detail ? { detail } : {}),
        data: {},
      }) satisfies AcpToolCallState;

    it("always emits terminal (completed/failed) status updates regardless of growth", () => {
      expect(
        decideToolCallUpdateEmission({
          previous: toolCall("same", "inProgress"),
          next: toolCall("same", "completed"),
          lastEmittedDetailLength: 4,
          skippedSinceEmit: 0,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });

      expect(
        decideToolCallUpdateEmission({
          previous: toolCall("same", "inProgress"),
          next: toolCall("same", "failed"),
          lastEmittedDetailLength: 4,
          skippedSinceEmit: 3,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });
    });

    it("preserves a background-task start without printable detail", () => {
      expect(
        decideToolCallUpdateEmission({
          previous: toolCall(undefined, "inProgress"),
          next: {
            ...toolCall(undefined, "inProgress"),
            data: { rawOutput: { type: "BackgroundTaskStarted", taskId: "task" } },
          },
          lastEmittedDetailLength: undefined,
          skippedSinceEmit: 0,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });
    });

    it("skips updates whose bounded detail did not change", () => {
      expect(
        decideToolCallUpdateEmission({
          previous: toolCall("frame 1", "inProgress"),
          next: toolCall("frame 1", "inProgress"),
          lastEmittedDetailLength: 7,
          skippedSinceEmit: 0,
        }),
      ).toEqual({ emit: false, skippedSinceEmit: 0 });
    });

    it("emits immediately when the title changes, even with no growth", () => {
      const decision = decideToolCallUpdateEmission({
        previous: { toolCallId: "tool-1", title: "Reading file", detail: "x", data: {} },
        next: { toolCallId: "tool-1", title: "Ran command", detail: "x", data: {} },
        lastEmittedDetailLength: 1,
        skippedSinceEmit: 0,
      });
      expect(decision).toEqual({ emit: true, skippedSinceEmit: 0 });
    });

    it("coalesces small deltas but forces an emission after the coalesce limit", () => {
      let lastEmittedDetailLength: number | undefined = 0;
      let skippedSinceEmit = 0;
      const emissions: Array<boolean> = [];
      let previous: AcpToolCallState | undefined;

      for (let i = 1; i <= 12; i += 1) {
        // Grows by 1 char per update — well under the 256-char growth threshold, so this
        // exercises the coalesce-count fallback rather than the growth-based trigger.
        const next = toolCall("x".repeat(i), "inProgress");
        const decision = decideToolCallUpdateEmission({
          previous,
          next,
          lastEmittedDetailLength,
          skippedSinceEmit,
        });
        emissions.push(decision.emit);
        skippedSinceEmit = decision.skippedSinceEmit;
        if (decision.emit) {
          lastEmittedDetailLength = next.detail?.length;
        }
        previous = next;
      }

      // First update always emits (no previous state yet); after that, small per-update
      // growth should be coalesced until the coalesce limit forces a periodic emission.
      const emittedIndices = emissions.flatMap((emitted, index) => (emitted ? [index + 1] : []));
      expect(emittedIndices).toEqual([1, 11]);
    });

    it("retains the latest replacement snapshot when equal-length updates are coalesced", () => {
      let previous: AcpToolCallState = toolCall("frame-a", "inProgress");
      const lastEmittedDetailLength = previous.detail?.length;
      let skippedSinceEmit = 0;

      for (const detail of ["frame-b", "frame-c"]) {
        const next = mergeToolCallState(previous, toolCall(detail, "inProgress"));
        const decision = decideToolCallUpdateEmission({
          previous,
          next,
          lastEmittedDetailLength,
          skippedSinceEmit,
        });
        expect(decision.emit).toBe(false);
        skippedSinceEmit = decision.skippedSinceEmit;
        previous = next;
      }

      const completed = mergeToolCallState(previous, toolCall(undefined, "completed"));
      expect(completed.detail).toBe("frame-c");
      expect(
        decideToolCallUpdateEmission({
          previous,
          next: completed,
          lastEmittedDetailLength,
          skippedSinceEmit,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });
    });
  });
});

it("bounds nested Grok Result and MultiResult output in events and raw payloads", () => {
  const text = "x".repeat(100_000);
  const parsed = parseSessionUpdateEvent({
    sessionId: "session",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool",
      status: "completed",
      rawOutput: {
        type: "MultiResult",
        Result: { output: text },
        results: [{ output: text }, { Result: { output: text } }],
      },
    },
  });
  const event = parsed.events[0];
  expect(event?._tag).toBe("ToolCallUpdated");
  if (event?._tag !== "ToolCallUpdated") return;
  expect(JSON.stringify(event)).not.toContain("x".repeat(8100));
  expect(JSON.stringify(event)).toContain("MultiResult");
});
