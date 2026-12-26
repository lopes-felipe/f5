import {
  RuntimeTaskId,
  type ProviderRuntimeTaskStartedEvent,
  type ProviderRuntimeTaskProgressEvent,
  type ProviderRuntimeTaskCompletedEvent,
  type TurnId,
} from "@t3tools/contracts";
import type { XAiTaskCompletion } from "./XAiAcpExtension.ts";

type TaskEvent =
  | Pick<ProviderRuntimeTaskStartedEvent, "type" | "payload" | "turnId">
  | Pick<ProviderRuntimeTaskProgressEvent, "type" | "payload" | "turnId">
  | Pick<ProviderRuntimeTaskCompletedEvent, "type" | "payload" | "turnId">;

export interface GrokBackgroundTaskRecord {
  readonly payload: {
    readonly taskId: RuntimeTaskId;
    readonly taskType: "monitor" | "shell";
    readonly description: string;
    readonly toolUseId?: string;
  };
  readonly turnId: TurnId | undefined;
}

/** The extension notification and tool ACK can reach the adapter in either order. */
export class GrokBackgroundTaskCompletions {
  private readonly pending = new Map<
    string,
    {
      failed: boolean;
      output: string | undefined;
      origin: TurnId | undefined;
      toolId: string | undefined;
      reserved: boolean;
    }
  >();
  private readonly tools = new Map<string, TurnId>();
  private readonly completed = new Set<string>();

  has(taskId: string) {
    return this.completed.has(taskId);
  }

  observeTool(id: string, turnId?: TurnId) {
    if (turnId && !this.tools.has(id)) this.tools.set(id, turnId);
    if (this.tools.size > 512) this.tools.delete(this.tools.keys().next().value!);
  }

  origin(taskId: string, toolId: string) {
    return this.pending.get(taskId)?.origin ?? this.tools.get(toolId);
  }

  remember(
    notification: XAiTaskCompletion,
    turnId?: TurnId,
    tasks?: Map<string, GrokBackgroundTaskRecord>,
  ): void {
    const {
      task_snapshot: snapshot,
      task_id: taskId,
      tool_call_id: toolCallId,
    } = notification.update;
    const id = text(snapshot?.task_id) ?? text(taskId) ?? text(toolCallId);
    if (!id || this.completed.has(id)) return;
    const previous = this.pending.get(id);
    const origin =
      previous?.origin ??
      tasks?.get(id)?.turnId ??
      ((toolCallId && this.tools.get(toolCallId)) || turnId);
    this.pending.set(id, {
      origin,
      toolId: previous?.toolId ?? text(toolCallId),
      reserved: previous?.reserved ?? false,
      failed:
        previous?.failed === true || (snapshot?.exit_code != null && snapshot.exit_code !== 0),
      output: text(snapshot?.output) ?? previous?.output,
    });
    if (this.pending.size > 256) this.pending.delete(this.pending.keys().next().value!);
  }

  // Extension notifications and tool updates travel on separate streams.
  // Let the ACP barrier drain already-received ACKs before reserving only
  // the launches that are still missing at the terminal boundary.
  reserveUnacknowledged(tasks: ReadonlyMap<string, GrokBackgroundTaskRecord>): TaskEvent[] {
    const events: TaskEvent[] = [];
    for (const [id, result] of this.pending) {
      if (!result.origin || result.reserved || tasks.has(id)) continue;
      result.reserved = true;
      events.push({
        type: "task.started",
        turnId: result.origin,
        payload: {
          taskId: RuntimeTaskId.make(id),
          ...(result.toolId ? { toolUseId: result.toolId } : {}),
        },
      });
    }
    return events;
  }

  markCompleted(id: string) {
    this.pending.delete(id);
    this.completed.add(id);
    if (this.completed.size > 256) this.completed.delete(this.completed.values().next().value!);
  }

  drain(tasks: Map<string, GrokBackgroundTaskRecord>, turnId?: TurnId): TaskEvent[] {
    const events: TaskEvent[] = [];
    for (const [id, result] of this.pending) {
      const task = tasks.get(id);
      if (!task) continue;
      tasks.delete(id);
      this.markCompleted(id);
      events.push({
        type: "task.completed",
        ...(task.turnId !== undefined && (task.turnId === turnId || result.origin === task.turnId)
          ? { turnId: task.turnId }
          : {}),
        payload: {
          taskId: task.payload.taskId,
          disposition: "unobserved",
          status: result.failed ? "failed" : "completed",
          ...(result.output ? { summary: result.output.split("\n")[0]!.slice(0, 1000) } : {}),
        },
      });
    }
    return events;
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function lifecycle(status: unknown, exitCode: unknown) {
  switch (text(status)?.toLowerCase()) {
    case "pending":
    case "running":
      return "running";
    case "completed":
    case "success":
    case "succeeded":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "stopped":
    case "killed":
    case "cancelled":
      return "stopped";
    default:
      return typeof exitCode === "number" && Number.isFinite(exitCode)
        ? exitCode === 0
          ? "completed"
          : "failed"
        : undefined;
  }
}

/** Map Grok's discriminated tool results, including notifications after the turn ends. */
export function buildGrokBackgroundTaskEvents(input: {
  readonly tasks: Map<string, GrokBackgroundTaskRecord>;
  readonly completions?: GrokBackgroundTaskCompletions;
  readonly toolCallId: string;
  readonly rawInput: unknown;
  readonly rawOutput: unknown;
  readonly toolCallStatus: string | undefined;
  readonly toolCallKind?: string | undefined;
  readonly turnId?: TurnId | undefined;
}): TaskEvent[] {
  const { tasks, completions, toolCallId, toolCallStatus, turnId } = input;
  completions?.observeTool(toolCallId, turnId);
  const output = record(input.rawOutput);
  const events: TaskEvent[] = [];
  if (
    toolCallStatus !== "completed" &&
    toolCallStatus !== "failed" &&
    output.type !== "BackgroundTaskStarted"
  ) {
    return events;
  }
  const attribution = (task: GrokBackgroundTaskRecord) =>
    task.turnId !== undefined && task.turnId === turnId ? { turnId } : {};
  const start = (
    id: string,
    taskType: "monitor" | "shell",
    description: string,
    toolUseId?: string,
  ) => {
    if (completions?.has(id)) return;
    const known = tasks.get(id);
    if (known) return known;
    const task: GrokBackgroundTaskRecord = {
      payload: {
        taskId: RuntimeTaskId.make(id),
        taskType,
        description,
        ...(toolUseId ? { toolUseId } : {}),
      },
      // Polls can rediscover older tasks without establishing their originating turn.
      turnId: toolUseId ? (completions?.origin(id, toolUseId) ?? turnId) : undefined,
    };
    tasks.set(id, task);
    events.push({
      type: "task.started",
      payload: {
        taskId: task.payload.taskId,
        taskType,
        description,
        ...(toolUseId ? { toolUseId } : {}),
      },
      ...(task.turnId ? { turnId: task.turnId } : {}),
    });
    return task;
  };
  const complete = (
    task: GrokBackgroundTaskRecord,
    status: "completed" | "failed" | "stopped",
    summary?: string,
  ) => {
    tasks.delete(task.payload.taskId);
    completions?.markCompleted(task.payload.taskId);
    events.push({
      type: "task.completed",
      payload: { taskId: task.payload.taskId, status, ...(summary ? { summary } : {}) },
      ...attribution(task),
    });
  };

  if (output.type === "Monitor" && toolCallStatus === "completed") {
    const id = text(output.taskId);
    if (id) start(id, "monitor", text(record(input.rawInput).description) ?? "Monitor", toolCallId);
  } else if (output.type === "BackgroundTaskStarted") {
    const id = text(output.task_id) ?? text(output.taskId);
    const command = text(output.command) ?? text(record(input.rawInput).command);
    if (id && (command || input.toolCallKind === "execute")) {
      const description = command?.split("\n")[0]?.slice(0, 200) ?? "Background command";
      start(id, "shell", description, toolCallId);
    }
  } else if (output.type === "TaskOutput" || output.type === "KillTask") {
    const results = record(output.MultiResult).results;
    for (const value of Array.isArray(results) ? results : [output.Result]) {
      const result = record(value);
      const id = text(result.task_id);
      if (!id) continue;
      if (output.type === "KillTask") {
        const task = tasks.get(id);
        if (task && toolCallStatus === "completed" && result.outcome === "killed")
          complete(task, "stopped");
        continue;
      }
      const command = text(result.command);
      const status = lifecycle(result.status, result.exit_code);
      if (!command || !status || command.startsWith("[subagent:")) continue;
      const task = start(id, /^\[monitor[:\]]/.test(command) ? "monitor" : "shell", command);
      if (!task) continue;
      const summary = text(result.output)
        ?.split("\n")
        .find((line) => line.trim())
        ?.trim();
      if (status === "running") {
        events.push({
          type: "task.progress",
          payload: {
            taskId: task.payload.taskId,
            description: summary ?? task.payload.description,
          },
          ...attribution(task),
        });
      } else {
        complete(task, status, summary);
      }
    }
  }
  return events;
}
