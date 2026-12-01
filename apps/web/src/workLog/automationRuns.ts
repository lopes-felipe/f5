import type { TurnId } from "@t3tools/contracts";
import { automationToolSurface } from "@t3tools/shared/computerAction";

import { diagnosticCallKeyResolver } from "./callKeys";
import type { WorkLogEntry } from "./types";

const automationRunEntries = new WeakMap<WorkLogEntry, { runId: string; entry: WorkLogEntry }>();

/** Assign boundaries while ordinary work is still present, without mutating cached entries. */
export function preserveAutomationRunBoundaries(
  entries: ReadonlyArray<WorkLogEntry>,
): WorkLogEntry[] {
  let run: { surface: string; turnId: TurnId | undefined; id: string } | undefined;
  const diagnosticCallKey = diagnosticCallKeyResolver(entries.filter((entry) => !entry.diagnostic));
  return entries.map((entry) => {
    // Correlated diagnostics nest under calls; they do not separate timeline rows.
    if (entry.diagnostic && diagnosticCallKey(entry)) return entry;
    const surface = entry.mcpApp || entry.htmlRender ? undefined : automationToolSurface(entry);
    if (!surface) {
      if (entry.tone !== "thinking") run = undefined;
      return entry;
    }
    if (!run || run.surface !== surface || run.turnId !== entry.turnId) {
      run = { surface, turnId: entry.turnId, id: entry.id };
    }
    const cached = automationRunEntries.get(entry);
    if (cached?.runId === run.id) return cached.entry;
    const annotated = { ...entry, automationRunId: run.id };
    automationRunEntries.set(entry, { runId: run.id, entry: annotated });
    return annotated;
  });
}
