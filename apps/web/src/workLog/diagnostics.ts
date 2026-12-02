import { providerCallKey } from "./callKeys";
import type { WorkLogEntry } from "./types";

/** Incomplete copies by their started entry, which they derive from alone. */
const incompleteDiagnosticCache = new WeakMap<WorkLogEntry, WorkLogEntry>();

export function pairDiagnosticLifecycles(entries: ReadonlyArray<WorkLogEntry>): WorkLogEntry[] {
  const completedKeys = new Set(
    entries.flatMap((entry) => {
      if (
        !entry.diagnostic ||
        (entry.activityKind !== "hook.completed" &&
          entry.activityKind !== "approval-review.completed")
      ) {
        return [];
      }
      return [providerCallKey(entry.turnId, entry.diagnostic.type + ":" + entry.diagnostic.id)];
    }),
  );

  return entries.flatMap((entry) => {
    if (
      !entry.diagnostic ||
      (entry.activityKind !== "hook.started" && entry.activityKind !== "approval-review.started")
    ) {
      return [entry];
    }
    const key = providerCallKey(entry.turnId, entry.diagnostic.type + ":" + entry.diagnostic.id);
    if (completedKeys.has(key)) {
      return [];
    }
    const cached = incompleteDiagnosticCache.get(entry);
    if (cached) return [cached];
    const label =
      entry.diagnostic.type === "hook"
        ? `${entry.diagnostic.hookEvent ?? "Hook"} (incomplete)`
        : `${entry.diagnostic.actionType ?? "Approval"} review (incomplete)`;
    const incomplete: WorkLogEntry = {
      ...entry,
      label,
      isIssue: true,
      diagnostic: {
        ...entry.diagnostic,
        status: "incomplete",
        incomplete: true,
      },
    };
    incompleteDiagnosticCache.set(entry, incomplete);
    return [incomplete];
  });
}
