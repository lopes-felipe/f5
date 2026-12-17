import type { MobileThreadShell } from "@t3tools/contracts/mobile/v1";
import { hasUnseenCompletion } from "@t3tools/shared/threadAttention";
import type { SFSymbol } from "../../design/icons";
import type { Status } from "../../design/tokens";

export type Thread = typeof MobileThreadShell.Type;
export type Visits = Readonly<Record<string, string>> | null | undefined;

/** What a conversation needs from you, most urgent first. */
export type ThreadState = "approval" | "input" | "plan" | "failed" | "working" | "unread" | "idle";

/** Colours follow F3 in apps/web/src/threadStatus.ts; plan-ready shares warning with approvals. */
export const threadStateDisplay: Record<
  ThreadState,
  { label: string; status: Status | null; sf: SFSymbol }
> = {
  approval: { label: "Approval needed", status: "warning", sf: "exclamationmark.circle.fill" },
  input: { label: "Answer needed", status: "attention", sf: "bubble.left.fill" },
  plan: { label: "Plan ready", status: "warning", sf: "doc.text.fill" },
  failed: { label: "Turn failed", status: "destructive", sf: "xmark.circle.fill" },
  working: { label: "Working", status: "info", sf: "circle.dotted" },
  unread: { label: "Ready for review", status: "success", sf: "checkmark.circle.fill" },
  idle: { label: "Idle", status: null, sf: "circle" },
};

export const NEEDS_YOU_ORDER: readonly ThreadState[] = ["approval", "input", "plan", "failed"];

/** A decision the thread is waiting on, or null. Workflow stage threads surface only requests. */
export function threadDecision(thread: Thread): "approval" | "input" | "plan" | "failed" | null {
  const { pendingApprovalRequestIds, pendingInputRequestIds, planReady, latestFailedTurnId } =
    thread.attention;
  if (pendingApprovalRequestIds.length) return "approval";
  if (pendingInputRequestIds.length) return "input";
  if (thread.workflowRole) return null;
  if (planReady) return "plan";
  if (latestFailedTurnId) return "failed";
  return null;
}

export function isRunning(thread: Thread) {
  return thread.sessionStatus === "running" || thread.sessionStatus === "connecting";
}

/** True when the latest completed turn finished after this phone last opened the thread. */
export function isUnread(thread: Thread, visits: Visits) {
  return (
    !!visits &&
    visits[""] !== undefined &&
    thread.latestTurn?.state === "completed" &&
    hasUnseenCompletion({
      latestTurn: { ...thread.latestTurn, requestedAt: thread.createdAt },
      lastVisitedAt: Object.hasOwn(visits, thread.id) ? visits[thread.id] : visits[""],
    })
  );
}

export function threadState(thread: Thread, visits: Visits): ThreadState {
  const decision = threadDecision(thread);
  if (decision) return decision;
  if (isRunning(thread)) return "working";
  if (isUnread(thread, visits)) return "unread";
  return "idle";
}

/** Conversations shown as active: not archived, settled, side chats or snoozed. */
export function isActive(thread: Thread, now: number) {
  return (
    !thread.archivedAt &&
    !thread.settledAt &&
    !thread.isSideChat &&
    (!thread.snoozedUntil || Date.parse(thread.snoozedUntil) <= now) &&
    (!thread.workflowRole || threadDecision(thread) !== null)
  );
}

/**
 * The Inbox's "Needs you" count, shared by the tab badge, the app badge and widgets. It matches the
 * host's push badge (`pushCounts`), so the badge doesn't change when the app opens.
 */
export function needsYouCount(threads: readonly Thread[], now: number) {
  return threads.filter((thread) => isActive(thread, now) && threadDecision(thread) !== null)
    .length;
}

/** The next time a snoozed thread wakes up, so lists can re-render then. */
export function nextSnoozeExpiry(threads: readonly Thread[], now: number) {
  let next = Infinity;
  for (const thread of threads) {
    const expiry = Date.parse(thread.snoozedUntil ?? "");
    if (expiry > now && expiry < next) next = expiry;
  }
  return next;
}
