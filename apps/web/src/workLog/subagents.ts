import type { ProviderItemId } from "@t3tools/contracts";
import { normalizeCodexCollaborationTool } from "@t3tools/shared/orchestrationActivityPayload";

import type { WorkLogEntry } from "./types";

type SubagentCorrelation = Pick<WorkLogEntry, "subagentPath" | "subagentThreadId">;

/** Correlated copies by their source entry, so an unchanged correlation keeps its row. */
const subagentCorrelationCache = new WeakMap<WorkLogEntry, WorkLogEntry>();

function withSubagentMetadata(entry: WorkLogEntry, metadata: SubagentCorrelation): WorkLogEntry {
  const subagentThreadId = metadata.subagentThreadId ?? entry.subagentThreadId;
  const subagentPath = metadata.subagentPath ?? entry.subagentPath;
  // A parent already correlated by an earlier child keeps its row as more children arrive.
  if (entry.subagentThreadId === subagentThreadId && entry.subagentPath === subagentPath) {
    return entry;
  }
  const cached = subagentCorrelationCache.get(entry);
  if (
    cached &&
    cached.subagentThreadId === subagentThreadId &&
    cached.subagentPath === subagentPath
  ) {
    return cached;
  }
  const correlated = { ...entry, ...metadata };
  subagentCorrelationCache.set(entry, correlated);
  return correlated;
}

export function correlateSubagentActivities(entries: ReadonlyArray<WorkLogEntry>): WorkLogEntry[] {
  const correlated = [...entries];
  const dropped = new Set<number>();
  const spawnParentIndexByAgentThreadId = new Map<string, number>();
  const latestParentIndexByAgentThreadId = new Map<string, number>();
  const metadataByProviderItemId = new Map<
    ProviderItemId,
    Pick<WorkLogEntry, "subagentPath" | "subagentThreadId">
  >();
  entries.forEach((entry, index) => {
    if (entry.activityKind !== "subagent.activity") {
      const correlatedMetadata = entry.providerItemId
        ? metadataByProviderItemId.get(entry.providerItemId)
        : undefined;
      if (correlatedMetadata) {
        correlated[index] = withSubagentMetadata(entry, correlatedMetadata);
      }
      const normalizedSubagentType = normalizeCodexCollaborationTool(entry.subagentType);
      for (const threadId of entry.subagentReceiverThreadIds ?? []) {
        latestParentIndexByAgentThreadId.set(threadId, index);
        if (normalizedSubagentType === "spawnAgent") {
          spawnParentIndexByAgentThreadId.set(threadId, index);
        }
      }
      return;
    }

    if (!entry.subagentThreadId) {
      return;
    }
    const parentIndex =
      spawnParentIndexByAgentThreadId.get(entry.subagentThreadId) ??
      latestParentIndexByAgentThreadId.get(entry.subagentThreadId);
    if (parentIndex === undefined || parentIndex === index) {
      return;
    }
    const parent = correlated[parentIndex];
    if (!parent) {
      return;
    }
    const metadata = {
      subagentThreadId: entry.subagentThreadId,
      ...(entry.subagentPath ? { subagentPath: entry.subagentPath } : {}),
    };
    correlated[parentIndex] = withSubagentMetadata(parent, metadata);
    if (parent.providerItemId) {
      metadataByProviderItemId.set(parent.providerItemId, metadata);
    }
    // Hide the child only from the compact work-log rollup. The Agents panel
    // derives its own index from the authoritative activities and retains it.
    dropped.add(index);
  });
  return correlated.filter((_entry, index) => !dropped.has(index));
}
