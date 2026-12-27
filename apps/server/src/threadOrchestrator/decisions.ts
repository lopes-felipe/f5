import {
  ThreadId,
  type CoordinatorRun,
  type CoordinatorTask,
  type CoordinatorAction,
  type Delegation,
} from "@t3tools/contracts";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";

export const terminal = (r: CoordinatorRun) =>
  ["completed", "stopped", "failed"].includes(r.status);
export const done = (t: CoordinatorTask) => ["succeeded", "failed", "cancelled"].includes(t.status);
export const paused = (r: CoordinatorRun, reason: string): CoordinatorRun => ({
  ...r,
  status: "paused",
  reason,
});
export const batch = (r: CoordinatorRun) => r.tasks.filter((t) => t.generation === r.generation);
export function account(r: CoordinatorRun, now: number): CoordinatorRun {
  const active =
    ["deciding", "dispatching", "waiting"].includes(r.status) &&
    !(r.status === "waiting" && batch(r).every((t) => done(t) || t.status === "blocked"));
  return {
    ...r,
    updatedAt: now,
    activeMs: r.activeMs + (active ? Math.min(75000, Math.max(0, now - r.updatedAt)) : 0),
  };
}
export function extend(r: CoordinatorRun): CoordinatorRun {
  return {
    ...r,
    limits: {
      ...r.limits,
      tasks: Math.min(30, r.limits.tasks + 5),
      turns: Math.min(30, r.limits.turns + 5),
      hours: Math.min(8, r.limits.hours + 1),
    },
  };
}
export function next(r: CoordinatorRun): CoordinatorRun {
  if (r.turns >= r.limits.turns) return paused(r, "Decision turn limit reached.");
  if (r.activeMs >= r.limits.hours * 3600000) return paused(r, "Active time limit reached.");
  return {
    ...r,
    status: "deciding",
    generation: r.generation + 1,
    turns: r.turns + 1,
    reason: undefined,
    checkpoint: undefined,
  };
}
function currentTarget(r: CoordinatorRun, target: CoordinatorTask) {
  const same = r.tasks.filter((t) => t.threadId === target.threadId);
  return same.every(done) && same.findLast((t) => t.status === "succeeded")?.id === target.id;
}
export function resolveTask(r: CoordinatorRun, d: Delegation): Delegation {
  const owned = (id: string) => r.tasks.find((t) => t.id === id);
  for (const id of d.contextTaskIds ?? [])
    if (owned(id)?.status !== "succeeded")
      throw new Error("Context must belong to a successful task in this run.");
  if (d.contextTaskIds?.length && (d.kind === "implementation" || d.kind === "retry"))
    throw new Error(
      "Implementation uses the approved plan. Retries preserve their original context.",
    );
  if (!("target" in d)) return d;
  const target = owned(d.target);
  if (!target) throw new Error("Unknown task.");
  if (d.kind === "retry") {
    if (target.status !== "failed")
      throw new Error("Only definitively failed tasks can be retried.");
    if (
      target.request.kind === "follow_up" &&
      target.threadId &&
      r.tasks.some((t) => t.threadId === target.threadId && t.evidence?.worktree)
    )
      throw new Error(
        "Inspect the failed correction and capture a fresh implementation checkpoint before retrying.",
      );
    if (r.tasks.some((t) => t.retryOf === target.id && t.status !== "cancelled"))
      throw new Error("Retry the most recent attempt.");
    return { ...target.request, title: d.title };
  }
  if (target.status !== "succeeded" || target.evidence?.unavailable)
    throw new Error("Task evidence is unavailable.");
  const prior = target.request;
  if (d.kind === "follow_up") {
    if (prior.kind === "planning")
      return {
        ...prior,
        title: d.title,
        requirement: prior.requirement,
        contextTaskIds: [
          target.id,
          ...(d.contextTaskIds ?? []).filter((id) => id !== target.id),
        ].slice(0, 5),
      };
    if (!target.threadId || !["research", "implementation", "follow_up"].includes(prior.kind))
      throw new Error("This task does not accept follow-ups.");
    if (!currentTarget(r, target)) throw new Error("Use the latest result on this thread.");
  } else if (d.kind === "implementation") {
    if (
      prior.kind !== "planning" ||
      !target.workflowId ||
      r.tasks.some(
        (t) =>
          t.request.kind === "implementation" &&
          t.request.target === target.id &&
          t.status !== "cancelled",
      )
    )
      throw new Error("Choose an unused owned plan.");
  } else if (!target.evidence?.worktree || !currentTarget(r, target))
    throw new Error("Review requires the current implementation patch.");
  return d;
}
export function validate(r: CoordinatorRun, a: CoordinatorAction) {
  if (a.kind !== "delegate") return [];
  if (a.tasks.length > 1 && a.tasks.some((t) => t.kind !== "research"))
    throw new Error("Only research can run in parallel.");
  return a.tasks.map((t) => resolveTask(r, t));
}
function signature(d: Delegation) {
  const { title: _, ...rest } = d;
  return canonicalJsonHash({
    ...rest,
    ...("requirement" in rest
      ? { requirement: rest.requirement.trim().toLowerCase().replace(/\s+/g, " ") }
      : {}),
    ...("prompt" in rest ? { prompt: rest.prompt.trim().toLowerCase().replace(/\s+/g, " ") } : {}),
  });
}
export function reserve(
  r: CoordinatorRun,
  a: CoordinatorAction,
  uuid: () => string,
): CoordinatorRun {
  if (a.kind === "finish") return { ...r, status: "completed", reason: a.summary };
  if (a.kind === "ask_user")
    return {
      ...r,
      status: "awaiting_user",
      checkpoint: { id: uuid(), kind: "product", question: a.question, choices: a.choices },
    };
  const requests = validate(r, a);
  if (r.tasks.length + requests.length > r.limits.tasks)
    return paused(r, "Delegation limit reached.");
  const tasks: CoordinatorTask[] = [];
  for (const [index, request] of requests.entries()) {
    const original = a.tasks[index]!;
    const retry =
      original.kind === "retry" ? r.tasks.find((t) => t.id === original.target) : undefined;
    const target = "target" in request ? r.tasks.find((t) => t.id === request.target) : undefined;
    if (
      request.kind === "follow_up" &&
      target?.evidence?.worktree &&
      r.tasks.filter(
        (t) =>
          t.threadId === target.threadId &&
          t.request.kind === "follow_up" &&
          (t.status !== "cancelled" || !!t.approved),
      ).length >= 2
    )
      return paused(r, "Correction limit reached.");
    const prior = [...r.tasks.slice(r.acknowledgedTasks ?? 0), ...tasks]
      .filter((t) => t.status !== "cancelled")
      .slice(-2);
    if (prior.length === 2 && prior.every((t) => signature(t.request) === signature(request)))
      return paused(r, "Repeated delegation. Acknowledge before continuing.");
    const workflow = ["planning", "investigation", "code_review"].includes(request.kind);
    tasks.push({
      id: uuid(),
      request,
      generation: r.generation,
      status: "reserved",
      preview: "",
      ...(original.kind === "follow_up" && request.kind === "planning"
        ? { revisionPrompt: original.prompt }
        : {}),
      ...(retry ? { retryOf: retry.id, revisionPrompt: retry.revisionPrompt } : {}),
      ...(retry && (retry.workflowId || request.kind === "implementation")
        ? { workflowId: retry.workflowId, threadId: retry.threadId, destination: retry.destination }
        : workflow
          ? { workflowId: "coordinated-" + uuid() }
          : {
              threadId:
                request.kind === "follow_up" ? target?.threadId : ThreadId.makeUnsafe(uuid()),
            }),
    });
  }
  return { ...r, status: "dispatching", tasks: [...r.tasks, ...tasks] };
}
