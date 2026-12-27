import { RuntimeTaskId, type ProviderRuntimeEvent } from "@t3tools/contracts";
import type { AcpToolCallState } from "./AcpRuntimeModel.ts";
import {
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
} from "./AntigravityChildWork.ts";
type TaskEvent = Pick<
  Extract<ProviderRuntimeEvent, { type: "task.started" | "task.progress" | "task.completed" }>,
  "type" | "payload"
>;

/** start_subagent completes when the batch launches, not when its agents finish. */
export class AntigravityTasks {
  private readonly active = new Set<string>();
  private readonly detached = new Set<string>();
  private readonly awaitingParent = new Set<string>();
  private generation = 0;
  get taskIds(): readonly string[] {
    return [...this.active];
  }
  settleDetached(
    outcomes: ReadonlyMap<string, "active" | "completed" | "stopped">,
    observed = this.taskIds,
    parentCompleted = true,
  ): TaskEvent[] {
    return observed.flatMap((id): TaskEvent[] => {
      if (!this.active.has(id)) return [];
      const detached = this.detached.has(id);
      const outcome = outcomes.get(id);
      if (outcome === "active") return [];
      this.active.delete(id);
      this.detached.delete(id);
      this.awaitingParent.delete(id);
      return [
        {
          type: "task.completed",
          payload: {
            taskId: RuntimeTaskId.make(id),
            status: outcome ?? (parentCompleted && !detached ? "completed" : "stopped"),
            ...(!outcome && detached
              ? { disposition: "unknown" as const }
              : !outcome && parentCompleted
                ? { disposition: "parent" as const }
                : {}),
            summary:
              outcome === "completed"
                ? "Native child reported back."
                : outcome === "stopped"
                  ? "Native child was stopped."
                  : "Turn ended. Individual agent status is unavailable.",
          },
        },
      ];
    });
  }
  get inactivityPauseGeneration(): number | null {
    return this.awaitingParent.size > 0 ? this.generation : null;
  }
  noteParentProgress(): void {
    this.awaitingParent.clear();
  }
  update(tool: AcpToolCallState, raw: unknown): TaskEvent[] {
    const update = raw && typeof raw === "object" && "update" in raw ? raw.update : undefined;
    const meta =
      update && typeof update === "object" && "_meta" in update ? update._meta : undefined;
    if (
      meta &&
      typeof meta === "object" &&
      "is_mcp_tool_call" in meta &&
      meta.is_mcp_tool_call === true
    )
      return [];
    if (tool.kind && tool.kind !== "other") return [];
    if (
      !this.active.has(tool.toolCallId) &&
      tool.title !== "Running start_subagent" &&
      tool.title !== "Run start_subagent?" &&
      tool.title !== "Running invoke_subagent" &&
      tool.title !== "Run invoke_subagent?"
    )
      return [];
    const taskId = RuntimeTaskId.make(tool.toolCallId);
    if (tool.title === "Running invoke_subagent" || tool.title === "Run invoke_subagent?")
      this.detached.add(tool.toolCallId);
    const events: TaskEvent[] = [];
    if (!this.active.has(tool.toolCallId)) {
      this.active.add(tool.toolCallId);
      this.awaitingParent.add(tool.toolCallId);
      this.generation++;
      events.push({
        type: "task.started",
        payload: {
          taskId,
          taskType: "subagent",
          ...(() => {
            const launches = antigravitySubagentLaunches(tool.data.rawInput);
            const launch = launches ? describeAntigravitySubagentLaunches(launches) : undefined;
            return {
              description: launch?.title ?? "Antigravity subagent batch",
              ...(launch ? { prompt: launch.prompt } : {}),
            };
          })(),
        },
      });
    }
    const output =
      typeof tool.data.rawOutput === "string" ? tool.data.rawOutput.trim().slice(-8000) : "";
    if (tool.status === "failed") {
      this.active.delete(tool.toolCallId);
      this.detached.delete(tool.toolCallId);
      this.awaitingParent.delete(tool.toolCallId);
      events.push({
        type: "task.completed",
        payload: { taskId, status: "failed", ...(output ? { summary: output } : {}) },
      });
    } else
      events.push({
        type: "task.progress",
        payload: {
          taskId,
          description: output || "Subagent batch running; individual agent status is unavailable.",
        },
      });
    return events;
  }
  finish(parentCompleted = false): TaskEvent[] {
    return this.settleDetached(new Map(), this.taskIds, parentCompleted);
  }
}
