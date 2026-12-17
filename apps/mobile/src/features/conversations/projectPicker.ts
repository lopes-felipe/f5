import type { MobileShell } from "@t3tools/contracts/mobile/v1";
import { matchesTerms } from "./browse";

type Shell = typeof MobileShell.Type;
export type PickerProject = Shell["projects"][number] & { latestActivityAt: string | null };

/** Projects a conversation can start in, most recently active first, filtered by name. */
export function startableProjects(shell: Shell | null, query: string): PickerProject[] {
  if (!shell) return [];
  const latest = new Map<string, string>();
  for (const thread of shell.threads) {
    if (!thread.projectId) continue;
    const previous = latest.get(thread.projectId);
    if (!previous || thread.latestActivityAt > previous)
      latest.set(thread.projectId, thread.latestActivityAt);
  }
  return shell.projects
    .filter((project) => project.canStartConversation && matchesTerms(query, [project.name]))
    .map((project) => ({ ...project, latestActivityAt: latest.get(project.id) ?? null }))
    .sort((a, b) =>
      a.latestActivityAt === b.latestActivityAt
        ? a.name.localeCompare(b.name)
        : (b.latestActivityAt ?? "").localeCompare(a.latestActivityAt ?? ""),
    );
}
