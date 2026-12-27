import type { CommandId, MessageId, TurnId, WorkflowStageCompletion } from "@t3tools/contracts";
import { readNativeTaskIdentity } from "@t3tools/shared/nativeTaskIdentity";
import { workflowStageBlock } from "@t3tools/shared/proposedPlan";
import type { WorkflowLaunch } from "../../persistence/Layers/WorkflowBackgroundWork.ts";

type Decision =
  | { kind: "await-turn" }
  | { kind: "await-work"; completion: WorkflowStageCompletion }
  | {
      kind: "await-results";
      completion: WorkflowStageCompletion;
      resume: readonly WorkflowLaunch[];
    }
  | { kind: "recoverable-error"; detail: string }
  | { kind: "ready"; completion: WorkflowStageCompletion; turnId: TurnId; messageId: MessageId };

const passiveTypes = new Set(["monitor", "monitor_mcp", "plan", "dream"]);
const detachable = new Set([...passiveTypes, "shell", "local_bash"]);
const error = (detail: string): Decision => ({ kind: "recoverable-error", detail });

/** The caller establishes dispatch and checkout ownership. Only results actually
 * delivered to this turn can be consumed, even if other tasks have since settled. */
export function evaluateImplementationCompletion(input: {
  stage: WorkflowStageCompletion["stage"];
  root: CommandId | null;
  previous: WorkflowStageCompletion | undefined;
  turn: {
    turnId: TurnId;
    state: string;
    completedAt: string | null;
    processingQuiescedAt?: string | null | undefined;
  } | null;
  output: { id: MessageId; text: string } | undefined;
  settled: boolean;
  blocked: boolean;
  incomplete: boolean;
  launches: readonly WorkflowLaunch[];
  contributing?: readonly TurnId[];
  delivered: readonly string[];
  /** Results already terminal when a resume or intervention started. These
   * require an explicit acknowledgment, unlike a delivered notification. */
  available?: readonly string[];
}): Decision {
  const { stage, root, turn, output, previous } = input;
  if (input.incomplete)
    return error(
      "Provider history is incomplete. Review and recover the implementation thread, then retry.",
    );
  if (!turn || !input.settled || input.blocked || !turn.completedAt) return { kind: "await-turn" };
  if (turn.state !== "completed")
    return error(
      "The implementation turn failed or was interrupted. Inspect the thread and retry.",
    );
  if (!turn.processingQuiescedAt) return { kind: "await-turn" };
  if (!output)
    return error(
      "The turn finished without a finalized response. Inspect the implementation thread and retry.",
    );
  const block = workflowStageBlock(output.text);
  if (block.invalid)
    return error("Invalid workflow_stage declaration. Use exact task IDs and retry.");
  const prior = previous?.stage === stage && previous.root === root ? previous : undefined;
  const turns = [...new Set([...(prior?.turns ?? []), turn.turnId])];
  const passive = new Set(prior?.passive);
  const required = new Set(prior?.required);
  const waiting = new Set(prior?.waiting);
  const processed = new Set(prior?.processed);
  const verified = new Map(prior?.verifiedOutcomes?.map(({ id, outcome }) => [id, outcome]));
  const origins = new Set([...turns, ...(input.contributing ?? [])]);
  const owned = input.launches.filter(
    (task) => task.origin && origins.has(task.origin) && task.phase !== "parent",
  );
  // Native task and collaboration-tool cards may describe one launch.
  const aliases = new Set(
    owned
      .filter((t) => t.tool && t.tool !== t.item)
      .map((t) => JSON.stringify([t.origin, t.generation, t.tool])),
  );
  const tasks = owned.filter((t) => !aliases.has(JSON.stringify([t.origin, t.generation, t.item])));
  const identities = new Set(owned.map((t) => t.id));
  const pending = new Map(prior?.pending.map((p) => [p.id, p.outcome]));
  if (
    prior?.pending.some((p) => !identities.has(p.id)) ||
    [...processed].some((id) => !identities.has(id))
  )
    return error(
      "A required task record is missing. Verify the work in the implementation thread and retry.",
    );
  const resolve = (ref: string) =>
    tasks.filter(
      (t) =>
        t.item === ref ||
        t.tool === ref ||
        t.id === ref ||
        readNativeTaskIdentity(t.item).taskId === ref,
    );
  const resolved = new Set<string>();
  if (block.intent && prior?.assistantMessageId !== output.id) {
    for (const [intent, refs] of Object.entries(block.intent)) {
      for (const ref of refs) {
        const matches = resolve(ref);
        if (intent === "waiting" && !matches.length) {
          waiting.add(ref);
          continue;
        }
        if (intent === "resolved" && !matches.length && waiting.delete(ref)) continue;
        const [task] = matches;
        if (!task || matches.length !== 1)
          return error(`Unknown or ambiguous task ${ref}. Verify the task ID and retry.`);
        if (
          intent === "passive" &&
          (task.origin === turn.turnId || task.outcome === "active") &&
          detachable.has(task.phase ?? "") &&
          !required.has(task.id) &&
          !resolved.has(task.id)
        )
          passive.add(task.id);
        else if (intent === "required" && !passive.has(task.id)) required.add(task.id);
        else if (
          intent === "resolved" &&
          task.outcome !== "active" &&
          !passive.has(task.id) &&
          (input.delivered.includes(task.id) ||
            input.available?.includes(task.id) ||
            task.consumer === turn.turnId ||
            (!task.needsResult && task.origin === turn.turnId))
        ) {
          waiting.delete(ref);
          resolved.add(task.id);
        } else
          return error(
            `Conflicting or premature declaration for ${ref}. Verify the required work and retry.`,
          );
      }
    }
  }
  const outstanding: WorkflowLaunch[] = [];
  for (const task of tasks) {
    if (passive.has(task.id) || (!required.has(task.id) && passiveTypes.has(task.phase ?? "")))
      continue;
    if (processed.has(task.id)) {
      if ((verified.get(task.id) ?? "completed") !== task.outcome && !resolved.has(task.id))
        return error(
          `Task ${task.item} has conflicting terminal results. Verify the work and retry.`,
        );
      if (!resolved.has(task.id)) continue;
    }
    const retained = pending.get(task.id);
    if (retained && retained !== "active" && retained !== task.outcome && !resolved.has(task.id))
      return error(
        `Task ${task.item} has conflicting terminal results. Check the implementation thread and retry.`,
      );
    if (task.outcome === "active") {
      outstanding.push(task);
      continue;
    }
    const delivered = task.consumer === turn.turnId || input.delivered.includes(task.id);
    const deliberateStop =
      task.outcome === "stopped" &&
      task.started &&
      (!task.needsResult || task.consumer === task.origin) &&
      !retained &&
      task.origin === turn.turnId &&
      detachable.has(task.phase ?? "") &&
      !required.has(task.id);
    if (
      resolved.has(task.id) ||
      deliberateStop ||
      (task.outcome === "completed" && task.started && delivered)
    ) {
      processed.add(task.id);
      if (task.outcome !== "completed") verified.set(task.id, task.outcome);
      continue;
    }
    if (task.outcome === "completed" && task.started && !task.needsResult && !retained) continue;
    if (
      delivered ||
      !task.started ||
      (!task.needsResult && task.origin === turn.turnId) ||
      ["expired", "interrupted", "unknown"].includes(task.outcome)
    )
      return error(
        `Task ${task.item} has no verified result (${task.outcome}). Inspect and repair it in the implementation thread, acknowledge its ID with resolved, or retry.`,
      );
    outstanding.push(task);
  }
  if (outstanding.length + waiting.size > 512)
    return error("Too many unresolved tasks. Inspect the implementation thread and retry.");
  const completion: WorkflowStageCompletion = {
    stage,
    root,
    turns,
    revision: prior?.revision ?? 0,
    assistantMessageId: output.id,
    required: [...required],
    passive: [...passive],
    waiting: [...waiting],
    processed: [...processed],
    ...(verified.size
      ? { verifiedOutcomes: [...verified].map(([id, outcome]) => ({ id, outcome })) }
      : {}),
    ...(prior?.waitingSince ? { waitingSince: prior.waitingSince } : {}),
    pending: outstanding.map(({ id, outcome }) => ({ id, outcome })),
    ...(prior?.continuation && !input.delivered.length ? { continuation: prior.continuation } : {}),
  };
  if (outstanding.some((t) => t.outcome === "active")) return { kind: "await-work", completion };
  if (outstanding.length || waiting.size || completion.continuation) {
    return {
      kind: "await-results",
      completion,
      resume: outstanding.every((t) => t.handling === "workflow") ? outstanding : [],
    };
  }
  return { kind: "ready", completion, turnId: turn.turnId, messageId: output.id };
}
