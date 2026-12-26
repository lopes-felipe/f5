import { automationToolSurface } from "@t3tools/shared/computerAction";

import { providerCallKey } from "./callKeys";
import type { WorkLogEntry } from "./types";

function workEntryVisibleSignature(entry: WorkLogEntry): string {
  return JSON.stringify({
    htmlRender: entry.htmlRender,
    mcpApp: entry.mcpApp?.reference.attachmentId,
    label: entry.label,
    toolTitle: entry.toolTitle,
    itemType: entry.itemType,
    requestKind: entry.requestKind,
    detail: entry.detail,
    imagePath: entry.imagePath,
    command: entry.command,
    cwd: entry.cwd,
    readPaths: entry.readPaths ?? [],
    lineSummary: entry.lineSummary,
    searchSummary: entry.searchSummary,
    changedFiles: entry.changedFiles ?? [],
    fileChangeId: entry.fileChangeId,
    subagentType: entry.subagentType,
    subagentDescription: entry.subagentDescription,
    subagentPrompt: entry.subagentPrompt,
    subagentResult: entry.subagentResult,
    subagentModel: entry.subagentModel,
    reasoningEffort: entry.reasoningEffort,
    subagentThreadId: entry.subagentThreadId,
    subagentPath: entry.subagentPath,
    subagentSenderThreadId: entry.subagentSenderThreadId,
    subagentReceiverThreadIds: entry.subagentReceiverThreadIds ?? [],
    codexCollaborationTool: entry.codexCollaborationTool,
    subagentStatesTruncated: entry.subagentStatesTruncated,
    mcpServerName: entry.mcpServerName,
    mcpServerLabel: entry.mcpServerLabel,
    mcpToolName: entry.mcpToolName,
    computerTool: entry.computerTool,
    computerStep: entry.computerStep,
    mcpInput: entry.mcpInput,
    mcpResult: entry.mcpResult,
    mcpImages: entry.mcpImages?.map((image) => image.attachmentId) ?? [],
    mcpImagesOmitted: entry.mcpImagesOmitted,
  });
}

export function dedupeProviderItemWorkLogEntries(
  entries: ReadonlyArray<WorkLogEntry>,
): WorkLogEntry[] {
  const deduped: Array<WorkLogEntry | null> = [];
  const latestByProviderItemId = new Map<
    string,
    {
      index: number;
      signature: string;
      fileless?: { looseSignature: string; detail: string | undefined };
    }
  >();
  const terminalTieKeys = new Set<string>();

  for (const entry of entries) {
    if (!entry.providerItemId) {
      deduped.push(entry);
      continue;
    }

    // A non-terminal snapshot sorting after its item's terminal entry with
    // the same createdAt is an ordering artifact: providers can emit the
    // final update and the completion in the same millisecond, and without an
    // activity sequence the tie falls back to random ids. Keeping it would
    // regress a finished item to in-progress and hide its inline diff. A
    // later-stamped in-progress update (a task backgrounded after its tool
    // result, or a reused item id in another turn) is real and stays.
    const callKey = providerCallKey(entry.turnId, entry.providerItemId);
    const tieKey = JSON.stringify([callKey, entry.createdAt]);
    if (workEntryLifecyclePrecedence(entry) === TERMINAL_LIFECYCLE_PRECEDENCE) {
      terminalTieKeys.add(tieKey);
    } else if (terminalTieKeys.has(tieKey)) {
      continue;
    }

    const signature = workEntryVisibleSignature(entry);
    // A file change can learn its files, and the path shown as its detail, only
    // when it completes (Antigravity sends the diff on `completed`); any
    // provider's fileless snapshot is the same row as the later one. A snapshot
    // that already listed files keeps its row when the list changes.
    const isFileChange = entry.itemType === "file_change" || entry.requestKind === "file-change";
    const { detail: _detail, ...withoutDetail } = entry;
    const looseSignature = isFileChange
      ? workEntryVisibleSignature({ ...withoutDetail, changedFiles: [] })
      : undefined;
    const previous = latestByProviderItemId.get(callKey);
    const learnedFiles =
      previous?.fileless !== undefined &&
      previous.fileless.looseSignature === looseSignature &&
      (previous.fileless.detail === undefined || previous.fileless.detail === entry.detail);
    if (previous && (previous.signature === signature || learnedFiles)) {
      deduped[previous.index] = null;
    }

    deduped.push(entry);
    latestByProviderItemId.set(callKey, {
      index: deduped.length - 1,
      signature,
      ...(looseSignature !== undefined && (entry.changedFiles ?? []).length === 0
        ? { fileless: { looseSignature, detail: entry.detail } }
        : {}),
    });
  }

  return deduped.filter((entry): entry is WorkLogEntry => entry !== null);
}

const TERMINAL_LIFECYCLE_PRECEDENCE = 2;

function workEntryLifecyclePrecedence(entry: WorkLogEntry): number {
  if (entry.status === "completed" || entry.status === "failed" || entry.status === "declined") {
    return TERMINAL_LIFECYCLE_PRECEDENCE;
  }
  if (entry.activityKind === "tool.updated") return 1;
  return 0;
}

/** Merged snapshots by their two inputs, so an unchanged call keeps its entry identity. */
const coalescedSnapshots = new WeakMap<WorkLogEntry, WeakMap<WorkLogEntry, WorkLogEntry>>();
const inlineMessageReceipts = new WeakMap<WorkLogEntry, WorkLogEntry>();

export function stripDeliveredDraft(entry: WorkLogEntry): WorkLogEntry {
  if (
    !entry.mcpInput ||
    entry.status !== "completed" ||
    entry.mcpToolName !== "send_to_user" ||
    !/^f5_thread(?:_\d+)?$/.test(entry.mcpServerName ?? "")
  )
    return entry;
  const cached = inlineMessageReceipts.get(entry);
  if (cached) return cached;
  const { mcpInput: _draft, ...receipt } = entry;
  inlineMessageReceipts.set(entry, receipt);
  return receipt;
}

function mergeProviderItemSnapshot(existing: WorkLogEntry, entry: WorkLogEntry): WorkLogEntry {
  let byLater = coalescedSnapshots.get(existing);
  const cached = byLater?.get(entry);
  if (cached) return cached;
  const laterDefined = Object.fromEntries(
    Object.entries(entry).filter(([, value]) => value !== undefined),
  ) as Partial<WorkLogEntry>;
  const laterWins = workEntryLifecyclePrecedence(entry) >= workEntryLifecyclePrecedence(existing);
  const lifecycleWinner = laterWins ? entry : existing;
  const merged: WorkLogEntry = {
    ...existing,
    ...laterDefined,
    id: existing.id,
    createdAt: existing.createdAt,
    tone: lifecycleWinner.tone,
    label: lifecycleWinner.label,
    ...(lifecycleWinner.activityKind ? { activityKind: lifecycleWinner.activityKind } : {}),
    ...(lifecycleWinner.status ? { status: lifecycleWinner.status } : {}),
    // `createdAt` stays the first snapshot's, so the finish time needs its own field.
    ...(laterWins && workEntryLifecyclePrecedence(entry) === TERMINAL_LIFECYCLE_PRECEDENCE
      ? { completedAt: entry.createdAt }
      : {}),
  };
  if (!byLater) {
    byLater = new WeakMap();
    coalescedSnapshots.set(existing, byLater);
  }
  byLater.set(entry, merged);
  return merged;
}

/**
 * Folds every snapshot of one collaboration, computer/preview or MCP call into a single entry
 * that keeps the first snapshot's id and position, so a session card counts one action per
 * call and a card keeps its row (and expansion) when the call finishes.
 */
export function coalesceProviderItemSnapshots(
  entries: ReadonlyArray<WorkLogEntry>,
): WorkLogEntry[] {
  const result: WorkLogEntry[] = [];
  const indexByProviderItemId = new Map<string, number>();
  for (const entry of entries) {
    if (
      !entry.providerItemId ||
      (!entry.codexCollaborationTool &&
        !automationToolSurface(entry) &&
        entry.itemType !== "mcp_tool_call")
    ) {
      result.push(entry);
      continue;
    }
    const callKey = providerCallKey(entry.turnId, entry.providerItemId);
    const existingIndex = indexByProviderItemId.get(callKey);
    if (existingIndex === undefined) {
      indexByProviderItemId.set(callKey, result.length);
      result.push(entry);
      continue;
    }
    result[existingIndex] = mergeProviderItemSnapshot(result[existingIndex]!, entry);
  }
  return result;
}
