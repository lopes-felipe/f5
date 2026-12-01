import type { MobileShell } from "@t3tools/contracts/mobile/v1";
import { triage } from "../features/inbox/triage";
import { isActive, type Visits } from "../features/threads/status";
import type { WidgetSnapshot } from "./f5Native";

export const WIDGET_THREADS = 3;
export const SHARE_THREADS = 8;

/**
 * What widgets and the share extension may read. Widget titles and project names are included
 * only while notification previews are on, since widgets show on the Lock Screen. Share targets
 * keep their titles: the share sheet only opens on an unlocked phone, and a list of untitled
 * conversations would be unusable.
 */
export function widgetSnapshot(input: {
  shell: typeof MobileShell.Type;
  serverId: string;
  visits: Visits;
  previews: boolean;
  now: number;
}): WidgetSnapshot {
  const { sections, counts } = triage(input.shell, input.visits, input.now);
  const listed = sections
    .filter((section) => section.key === "needs" || section.key === "running")
    .flatMap((section) => section.data)
    .slice(0, WIDGET_THREADS);
  const recent = input.shell.threads
    .filter((thread) => isActive(thread, input.now) && !thread.workflowRole)
    .toSorted((a, b) => b.latestActivityAt.localeCompare(a.latestActivityAt))
    .slice(0, SHARE_THREADS);
  return {
    updatedAt: new Date(input.now).toISOString(),
    serverId: input.serverId,
    needsYou: counts.needsYou,
    running: counts.running,
    threads: listed.map(({ thread, state, projectName }) => ({
      id: thread.id,
      title: input.previews ? thread.title : null,
      state,
      projectName: input.previews ? (projectName ?? null) : null,
    })),
    shareTargets: [
      ...recent.map((thread) => ({ kind: "thread" as const, id: thread.id, title: thread.title })),
      ...input.shell.projects
        .filter((project) => project.canStartConversation)
        .map((project) => ({ kind: "project" as const, id: project.id, title: project.name })),
    ],
  };
}
