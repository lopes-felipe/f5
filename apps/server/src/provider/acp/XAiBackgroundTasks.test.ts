import { describe, expect, it } from "vitest";
import { TurnId } from "@t3tools/contracts";

import {
  buildGrokBackgroundTaskEvents,
  GrokBackgroundTaskCompletions,
  type GrokBackgroundTaskRecord,
} from "./XAiBackgroundTasks.ts";

const turnId = TurnId.make("turn-1");
const monitor = { type: "Monitor", taskId: "monitor-1", timeoutMs: 60_000 };
const shell = { type: "BackgroundTaskStarted", task_id: "shell-1", command: "sleep 40" };

function mapper() {
  const tasks = new Map<string, GrokBackgroundTaskRecord>();
  const update = (
    rawOutput: unknown,
    overrides: Partial<Parameters<typeof buildGrokBackgroundTaskEvents>[0]> = {},
  ) =>
    buildGrokBackgroundTaskEvents({
      tasks,
      toolCallId: "call-1",
      rawInput: { description: "Watch" },
      rawOutput,
      toolCallStatus: "completed",
      turnId,
      ...overrides,
    });
  return { tasks, update };
}

describe("Grok background tasks", () => {
  it("reserves an unmatched completion against its active turn before the ACK arrives", () => {
    const { tasks, update } = mapper();
    const completions = new GrokBackgroundTaskCompletions();
    const notification = { sessionId: "session", update: { task_id: "shell-1" } };
    completions.remember(notification, turnId, tasks);
    expect(completions.reserveUnacknowledged(tasks)[0]).toMatchObject({
      type: "task.started",
      turnId,
      payload: { taskId: "shell-1" },
    });
    completions.remember(notification, turnId, tasks);
    expect(completions.reserveUnacknowledged(tasks)).toEqual([]);
    expect(completions.drain(tasks, turnId)).toEqual([]);
    expect(update(shell, { completions, turnId: undefined })[0]?.turnId).toBe(turnId);
    expect(completions.drain(tasks)[0]).toMatchObject({
      type: "task.completed",
      turnId,
      payload: { disposition: "unobserved" },
    });
  });
  it("keeps an unmatched completion through settlement until a late ACK arrives", () => {
    const { tasks, update } = mapper();
    const completions = new GrokBackgroundTaskCompletions();
    completions.remember({ sessionId: "session", update: { task_id: "shell-1" } });
    expect(completions.drain(tasks, turnId)).toEqual([]);
    expect(update(shell, { completions, turnId: undefined })[0]?.type).toBe("task.started");
    expect(completions.drain(tasks)).toEqual([
      {
        type: "task.completed",
        payload: { taskId: "shell-1", status: "completed", disposition: "unobserved" },
      },
    ]);
  });
  it.each([false, true])(
    "retains a failure through settlement with early completion=%s",
    (early) => {
      const { tasks, update } = mapper();
      const completions = new GrokBackgroundTaskCompletions();
      const failure = {
        sessionId: "session",
        update: {
          task_id: "shell-1",
          task_snapshot: { exit_code: 2, output: "failed\nmore" },
        },
      };
      if (early) completions.remember(failure, turnId, tasks);
      expect(update(shell, { completions, toolCallStatus: "inProgress" })[0]?.type).toBe(
        "task.started",
      );
      if (!early) completions.remember(failure);
      completions.remember({ sessionId: "session", update: { task_id: "shell-1" } });
      expect(tasks.has("shell-1")).toBe(true);
      expect(completions.reserveUnacknowledged(tasks)).toEqual([]);
      expect(completions.drain(tasks, turnId)).toEqual([
        {
          type: "task.completed",
          turnId,
          payload: {
            taskId: "shell-1",
            status: "failed",
            summary: "failed",
            disposition: "unobserved",
          },
        },
      ]);
      expect(tasks.has("shell-1")).toBe(false);
      expect(update(shell, { completions })).toEqual([]);
    },
  );
  it.each([
    [monitor, "monitor-1", "monitor", "Watch"],
    [shell, "shell-1", "shell", "sleep 40"],
  ] as const)("starts and deduplicates %j", (output, id, taskType, description) => {
    const { tasks, update } = mapper();
    expect(update(output)).toEqual([
      {
        type: "task.started",
        turnId,
        payload: { taskId: id, taskType, description, toolUseId: "call-1" },
      },
    ]);
    expect(update(output)).toEqual([]);
    expect(tasks.size).toBe(1);
  });

  it("accepts automatic backgrounding before the tool becomes terminal", () => {
    const { update } = mapper();
    expect(update(shell, { toolCallStatus: "inProgress" })[0]?.type).toBe("task.started");
    expect(update(monitor, { toolCallStatus: "inProgress" })).toEqual([]);
    expect(update(monitor, { toolCallStatus: "failed" })).toEqual([]);
  });

  it("registers a sparse ACK from an execution tool", () => {
    const { update } = mapper();
    expect(
      update({ type: "BackgroundTaskStarted", task_id: "shell-1" }, { toolCallKind: "execute" }),
    ).toEqual([
      {
        type: "task.started",
        turnId,
        payload: {
          taskId: "shell-1",
          taskType: "shell",
          description: "Background command",
          toolUseId: "call-1",
        },
      },
    ]);
  });

  it.each([
    ["running", null, "task.progress", undefined],
    ["pending", null, "task.progress", undefined],
    ["completed", 0, "task.completed", "completed"],
    ["success", 0, "task.completed", "completed"],
    ["succeeded", 0, "task.completed", "completed"],
    ["failed", 1, "task.completed", "failed"],
    ["error", 1, "task.completed", "failed"],
    ["stopped", 137, "task.completed", "stopped"],
    ["killed", 137, "task.completed", "stopped"],
    ["cancelled", 137, "task.completed", "stopped"],
    [undefined, 0, "task.completed", "completed"],
    [undefined, 1, "task.completed", "failed"],
  ])("maps poll status %s / exit %s", (status, exit_code, type, expectedStatus) => {
    const { tasks, update } = mapper();
    update(monitor);
    const events = update({
      type: "TaskOutput",
      Result: {
        task_id: "monitor-1",
        command: "[monitor:Watch]",
        status,
        exit_code,
        output: "\n result\nmore",
      },
    });
    expect(events).toEqual([
      {
        type,
        turnId,
        payload:
          type === "task.progress"
            ? { taskId: "monitor-1", description: "result" }
            : { taskId: "monitor-1", status: expectedStatus, summary: "result" },
      },
    ]);
    expect(tasks.size).toBe(type === "task.progress" ? 1 : 0);
  });

  it.each([undefined, TurnId.make("turn-2")])(
    "does not attribute old tasks to a later turn: %s",
    (laterTurnId) => {
      const { tasks, update } = mapper();
      update(shell);
      const events = update(
        {
          type: "TaskOutput",
          Result: { task_id: "shell-1", command: "sleep 40", status: "completed" },
        },
        { turnId: laterTurnId },
      );
      expect(events).toHaveLength(1);
      expect(events[0]?.turnId).toBeUndefined();
      expect(tasks.size).toBe(0);
    },
  );

  it("starts unknown poll tasks before progress or completion and ignores subagents", () => {
    const { tasks, update } = mapper();
    const events = update({
      type: "TaskOutput",
      MultiResult: {
        results: [
          { task_id: "shell-1", command: "sleep 40", status: "running" },
          { task_id: "monitor-1", command: "[monitor] Watch", status: "completed" },
          { task_id: "agent-1", command: "[subagent:executor] work", status: "running" },
        ],
      },
    });
    expect(events.map(({ type }) => type)).toEqual([
      "task.started",
      "task.progress",
      "task.started",
      "task.completed",
    ]);
    expect(
      events
        .filter((event) => event.type === "task.started")
        .map((event) => event.payload.taskType),
    ).toEqual(["shell", "monitor"]);
    expect([...tasks.keys()]).toEqual(["shell-1"]);
    expect(events.map((event) => event.turnId)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("retires only successfully killed tasks, including mixed results", () => {
    const { tasks, update } = mapper();
    update(shell);
    update(monitor);
    const result = { type: "KillTask", Result: { task_id: "shell-1", outcome: "killed" } };
    expect(update(result, { toolCallStatus: "failed" })).toEqual([]);
    expect(tasks.size).toBe(2);
    const events = update({
      type: "KillTask",
      MultiResult: {
        results: [
          result.Result,
          { task_id: "monitor-1", outcome: "error" },
          { task_id: "unknown", outcome: "killed" },
        ],
      },
    });
    expect(events).toEqual([
      {
        type: "task.completed",
        turnId,
        payload: {
          taskId: "shell-1",
          status: "stopped",
        },
      },
    ]);
    expect([...tasks.keys()]).toEqual(["monitor-1"]);
  });

  it.each([
    null,
    [],
    {},
    { type: "Text", text: "subagent_id: fake\ntype: executor\ndescription: fake" },
    { type: "Monitor", taskId: " " },
    { type: "BackgroundTaskStarted", task_id: "shell-1" },
    {
      type: "TaskOutput",
      MultiResult: {
        results: [null, {}, { task_id: "task", command: "sleep 40", exit_code: Infinity }],
      },
    },
  ])("ignores malformed or unrelated outputs: %j", (output) => {
    const { tasks, update } = mapper();
    expect(update(output)).toEqual([]);
    expect(tasks.size).toBe(0);
  });
});
