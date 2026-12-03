import type { ThreadId, WorkflowModelSlot } from "@t3tools/contracts";

import type {
  WorkflowPhaseStepSummary,
  WorkflowPhaseSummary,
} from "../workflow/workflowTimelineTypes";

/** A workflow step's run state, as its sidebar row shows it. */
export type WorkflowSidebarStepState = WorkflowPhaseStepSummary["state"];

export interface WorkflowSidebarRow<T> {
  thread: T;
  /** The label inside its phase group ("A Cross" under Reviews). */
  label: string;
  /** The step's own label ("Review A Cross"), for a row shown outside a group. */
  fullLabel: string;
  /** The thread's latest step state; null for a thread no phase names. */
  stepState: WorkflowSidebarStepState | null;
}

/**
 * A step with no thread to open yet: a plan review waiting for one of the run's review slots
 * (`pending`), one being launched (`active`), or one that failed before its thread was
 * created (`error`). Listed under its phase, but nothing to open.
 */
export interface WorkflowSidebarThreadlessStep {
  /** Unique within its phase. */
  id: string;
  label: string;
  fullLabel: string;
  state: Exclude<WorkflowSidebarStepState, "completed">;
  modelSlot: WorkflowModelSlot | null;
}

export type WorkflowSidebarGroup<T> =
  | {
      kind: "phase";
      id: string;
      label: string;
      state: WorkflowSidebarStepState;
      rows: readonly WorkflowSidebarRow<T>[];
      /** The phase's unfinished steps without a thread, in step order, after `rows`. */
      threadless: readonly WorkflowSidebarThreadlessStep[];
    }
  | {
      /** A phase none of whose steps has a thread yet: shown, but nothing to open. */
      kind: "pending";
      id: string;
      label: string;
      state: WorkflowSidebarStepState;
      stepCount: number;
      modelSlot: WorkflowModelSlot | null;
    };

/**
 * A step label without the phase word it repeats, when more than one word is left:
 * "Review A Cross" under "Reviews" is "A Cross"; "Code Review A" under "Code Review" stays.
 */
export function shortWorkflowStepLabel(phaseLabel: string, stepLabel: string): string {
  const singular = phaseLabel.endsWith("s") ? phaseLabel.slice(0, -1) : phaseLabel;
  const prefix = `${singular} `.toLowerCase();
  if (!stepLabel.toLowerCase().startsWith(prefix)) return stepLabel;
  const rest = stepLabel.slice(prefix.length).trim();
  return rest.split(/\s+/).length > 1 ? rest : stepLabel;
}

/** An error wins, then a running row, then all done; anything else is still pending. */
export function workflowGroupState(
  states: ReadonlyArray<WorkflowSidebarStepState | null>,
): WorkflowSidebarStepState {
  if (states.includes("error")) return "error";
  if (states.includes("active")) return "active";
  if (states.every((state) => state === null || state === "completed")) return "completed";
  return "pending";
}

/**
 * A workflow's threads grouped by the phase that first names them, in pipeline order. A
 * thread appears once, so a phase that only reuses earlier threads (Revision reruns the
 * Branch A/B authors) gets no group; its progress shows on those threads' rows, whose state
 * is their latest started step's. A phase with no thread steps yet becomes a `pending` group.
 * Unfinished steps whose thread doesn't exist yet are listed as `threadless`; a step whose
 * thread is in `snoozedThreadIds` exists elsewhere, so it only counts toward the state.
 * Threads no phase names come last, one per group, labelled by `labelForUnmatched`.
 */
export function groupWorkflowThreadsByPhase<T extends { id: ThreadId }>(
  phases: readonly WorkflowPhaseSummary[],
  threads: readonly T[],
  labelForUnmatched: (thread: T) => string,
  snoozedThreadIds: ReadonlySet<ThreadId> = new Set(),
): WorkflowSidebarGroup<T>[] {
  const threadById = new Map(threads.map((thread) => [thread.id, thread] as const));
  const stepStateByThreadId = new Map<ThreadId, WorkflowSidebarStepState>();
  for (const phase of phases) {
    for (const step of phase.steps) {
      if (step.threadId === null) continue;
      // A later step that has started replaces an earlier state; a pending one never does.
      if (step.state !== "pending" || !stepStateByThreadId.has(step.threadId)) {
        stepStateByThreadId.set(step.threadId, step.state);
      }
    }
  }

  const claimed = new Set<ThreadId>();
  const groups: WorkflowSidebarGroup<T>[] = [];
  for (const phase of phases) {
    const rows: WorkflowSidebarRow<T>[] = [];
    // Steps of this phase without a row (no thread yet, or a snoozed one) still count toward
    // its state, so a phase whose second half hasn't started doesn't read as done.
    const rowlessStates: WorkflowSidebarStepState[] = [];
    // Unfinished rowless steps are listed: waiting for a slot, launching, or failed to launch.
    const threadless: WorkflowSidebarThreadlessStep[] = [];
    const addRowless = (step: WorkflowPhaseStepSummary, index: number, listed: boolean) => {
      rowlessStates.push(step.state);
      if (!listed || step.state === "completed") return;
      threadless.push({
        id: `${index}`,
        label: shortWorkflowStepLabel(phase.label, step.label),
        fullLabel: step.label,
        state: step.state,
        modelSlot: step.modelSlot,
      });
    };
    let hasThreadStep = false;
    for (const [index, step] of phase.steps.entries()) {
      if (step.threadId === null) {
        addRowless(step, index, true);
        continue;
      }
      hasThreadStep = true;
      if (claimed.has(step.threadId)) continue;
      claimed.add(step.threadId);
      // Snoozed threads are left out of the workflow's list; a review thread that hasn't been
      // created yet isn't in it either, and only that one is listed.
      const thread = threadById.get(step.threadId);
      if (!thread) {
        addRowless(step, index, !snoozedThreadIds.has(step.threadId));
        continue;
      }
      rows.push({
        thread,
        label: shortWorkflowStepLabel(phase.label, step.label),
        fullLabel: step.label,
        stepState: stepStateByThreadId.get(step.threadId) ?? step.state,
      });
    }
    // A phase with thread steps is grouped while it has anything to list, even before its
    // first thread exists (reviews are requested with reserved thread ids).
    if (rows.length > 0 || (hasThreadStep && threadless.length > 0)) {
      groups.push({
        kind: "phase",
        id: phase.id,
        label: phase.label,
        // The phase's own state counts too: an active phase whose next thread doesn't exist
        // yet stays active. Rows carry later reruns (Authoring runs again during Revision).
        state: workflowGroupState([
          phase.state,
          ...rows.map((row) => row.stepState),
          ...rowlessStates,
        ]),
        rows,
        threadless,
      });
    } else if (!hasThreadStep) {
      groups.push({
        kind: "pending",
        id: phase.id,
        label: phase.label,
        state: phase.state,
        stepCount: phase.steps.length,
        modelSlot: phase.steps.find((step) => step.modelSlot !== null)?.modelSlot ?? null,
      });
    }
  }

  for (const thread of threads) {
    if (claimed.has(thread.id)) continue;
    const label = labelForUnmatched(thread);
    groups.push({
      kind: "phase",
      id: `thread:${thread.id}`,
      label,
      state: "completed",
      rows: [{ thread, label, fullLabel: label, stepState: null }],
      threadless: [],
    });
  }
  return groups;
}

type ActivityThread = { readonly id: ThreadId; readonly lastInteractionAt: string };

/**
 * When a workflow last did something. A finished workflow goes by its newest thread activity
 * (else its update time): `workflow.updatedAt` moves on bookkeeping writes long after the
 * work, so it would read "just now" and never age out of view. An unfinished workflow also
 * counts `updatedAt`, which moves when it advances to a step with no thread yet (a queued
 * implementation, a retry). `activityOf` reads a thread's time, e.g. its live activity,
 * since summaries keep a stale `lastInteractionAt` while the activity order holds.
 */
export function workflowActivityAt<T extends ActivityThread>(input: {
  readonly updatedAt: string;
  readonly threads: readonly T[];
  readonly finished: boolean;
  readonly activityOf?: ((thread: T) => string) | undefined;
}): string {
  const activityOf = input.activityOf ?? ((thread: T) => thread.lastInteractionAt);
  let newest: string | null = null;
  for (const thread of input.threads) {
    const at = activityOf(thread);
    if (newest === null || at > newest) newest = at;
  }
  if (newest === null) return input.updatedAt;
  return input.finished || newest > input.updatedAt ? newest : input.updatedAt;
}

/** A workflow thread's live state, as a collapsed workflow's lines show it. */
export type WorkflowLiveThreadState = "running" | "needs-attention";

/** A live thread status: whether it runs or waits on the user, and the word its line shows. */
export interface WorkflowLiveThreadStatus {
  state: WorkflowLiveThreadState;
  word: string;
}

const WORKFLOW_LIVE_THREAD_STATUS: Readonly<Record<string, WorkflowLiveThreadStatus>> = {
  Working: { state: "running", word: "running" },
  Connecting: { state: "running", word: "connecting" },
  "Pending Approval": { state: "needs-attention", word: "pending approval" },
  "Awaiting Input": { state: "needs-attention", word: "awaiting input" },
};

/** The live status a thread status pill label stands for; null when the thread is idle. */
export function workflowLiveThreadStatus(
  label: string | null | undefined,
): WorkflowLiveThreadStatus | null {
  return label ? (WORKFLOW_LIVE_THREAD_STATUS[label] ?? null) : null;
}

export interface WorkflowLiveThreadLine<T, S extends { state: WorkflowLiveThreadState }> {
  thread: T;
  /** The step's own label ("Implementation", "Review A Cross"). */
  label: string;
  status: S;
}

/**
 * The threads a collapsed workflow lists under its row because they are running or wait on
 * the user, so a follow-up turn doesn't hide behind the fold. A finished workflow lists them
 * all. An unfinished one already names its current step and shows active phases in its strip,
 * so it leaves out the current step's thread and running threads of active steps; a parallel
 * active step that waits on the user is still listed. Those waiting on the user come first,
 * then the newest by `activityOf` (the summaries' `lastInteractionAt` by default).
 */
export function liveWorkflowThreadLines<
  T extends ActivityThread,
  S extends { state: WorkflowLiveThreadState },
>(input: {
  readonly groups: readonly WorkflowSidebarGroup<T>[];
  readonly finished: boolean;
  readonly currentStepThreadId: ThreadId | null;
  readonly liveStatusOf: (thread: T) => S | null;
  readonly activityOf?: ((thread: T) => string) | undefined;
}): WorkflowLiveThreadLine<T, S>[] {
  const activityOf = input.activityOf ?? ((thread: T) => thread.lastInteractionAt);
  const lines: Array<WorkflowLiveThreadLine<T, S> & { at: string }> = [];
  for (const group of input.groups) {
    if (group.kind !== "phase") continue;
    for (const row of group.rows) {
      const status = input.liveStatusOf(row.thread);
      if (status === null) continue;
      if (!input.finished) {
        if (row.thread.id === input.currentStepThreadId) continue;
        if (row.stepState === "active" && status.state === "running") continue;
      }
      lines.push({ thread: row.thread, label: row.fullLabel, status, at: activityOf(row.thread) });
    }
  }
  lines.sort((left, right) => {
    if (left.status.state !== right.status.state) {
      return left.status.state === "needs-attention" ? -1 : 1;
    }
    if (left.at === right.at) return 0;
    return left.at > right.at ? -1 : 1;
  });
  return lines.map(({ thread, label, status }) => ({ thread, label, status }));
}

/** The thread with the newest `lastInteractionAt`, or null when there are none. */
export function newestActivityThread<T extends ActivityThread>(threads: readonly T[]): T | null {
  let newest: T | null = null;
  for (const thread of threads) {
    if (newest === null || thread.lastInteractionAt > newest.lastInteractionAt) newest = thread;
  }
  return newest;
}
