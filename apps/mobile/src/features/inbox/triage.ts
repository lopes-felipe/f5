import type { MobileShell } from "@t3tools/contracts/mobile/v1";
import { compareThreadsByActivity } from "@t3tools/shared/threadOrdering";
import {
  isActive,
  NEEDS_YOU_ORDER,
  threadState,
  type Thread,
  type ThreadState,
  type Visits,
} from "../threads/status";

export interface TriageItem {
  readonly thread: Thread;
  readonly state: ThreadState;
  readonly projectName: string | undefined;
}

export interface TriageSection {
  readonly key: "needs" | "running" | "review" | "recent";
  readonly title: string;
  readonly data: readonly TriageItem[];
}

export const RECENT_LIMIT = 20;

function byActivity(a: TriageItem, b: TriageItem) {
  return compareThreadsByActivity(
    { ...a.thread, lastInteractionAt: a.thread.latestActivityAt },
    { ...b.thread, lastInteractionAt: b.thread.latestActivityAt },
  );
}

/**
 * The Inbox queue: what needs a decision (approvals, then questions, plans and failures), what is
 * running, what finished since this phone last looked, then a short list of recent conversations.
 */
export function triage(
  shell: typeof MobileShell.Type | null,
  visits: Visits,
  now: number,
): { sections: TriageSection[]; counts: { needsYou: number; running: number; review: number } } {
  const projects = new Map(shell?.projects.map((project) => [project.id, project.name]));
  const items = (shell?.threads ?? [])
    .filter((thread) => isActive(thread, now))
    .map((thread) => ({
      thread,
      state: threadState(thread, visits),
      projectName: thread.projectId ? projects.get(thread.projectId) : undefined,
    }))
    .sort(byActivity);
  const needs = items
    .filter((item) => NEEDS_YOU_ORDER.includes(item.state))
    .sort((a, b) => NEEDS_YOU_ORDER.indexOf(a.state) - NEEDS_YOU_ORDER.indexOf(b.state));
  const running = items.filter((item) => item.state === "working");
  const review = items.filter((item) => item.state === "unread");
  const recent = items.filter((item) => item.state === "idle").slice(0, RECENT_LIMIT);
  const sections: TriageSection[] = [
    { key: "needs" as const, title: "Needs you", data: needs },
    { key: "running" as const, title: "Running", data: running },
    { key: "review" as const, title: "Ready for review", data: review },
    { key: "recent" as const, title: "Recent", data: recent },
  ].filter((section) => section.data.length > 0);
  return {
    sections,
    counts: { needsYou: needs.length, running: running.length, review: review.length },
  };
}
