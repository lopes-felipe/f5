import type { WorkLogEntry } from "./types";

/** Counted protocol-warning rows by their first warning, so an unchanged count keeps its row. */
const protocolWarningRowCache = new WeakMap<WorkLogEntry, WorkLogEntry>();

export function coalesceProtocolWarnings(entries: ReadonlyArray<WorkLogEntry>): WorkLogEntry[] {
  const result: WorkLogEntry[] = [];
  const indexBySignature = new Map<string, number>();
  const countByIndex = new Map<number, number>();
  for (const entry of entries) {
    if (entry.activityKind !== "runtime.warning" || entry.warningCategory !== "protocol") {
      result.push(entry);
      continue;
    }
    const payloadSignature = [
      entry.turnId ?? "",
      entry.label,
      entry.warningProtocolMethod ?? "",
      entry.warningProtocolValue ?? "",
      entry.detail ?? "",
    ].join(":");
    const existingIndex = indexBySignature.get(payloadSignature);
    if (existingIndex === undefined) {
      indexBySignature.set(payloadSignature, result.length);
      result.push(entry);
      continue;
    }
    countByIndex.set(existingIndex, (countByIndex.get(existingIndex) ?? 1) + 1);
  }
  for (const [index, count] of countByIndex) {
    const first = result[index]!;
    const cached = protocolWarningRowCache.get(first);
    if (cached?.warningCount === count) {
      result[index] = cached;
      continue;
    }
    const row = { ...first, warningCount: count };
    protocolWarningRowCache.set(first, row);
    result[index] = row;
  }
  return result;
}
