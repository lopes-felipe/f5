import type { WorkLogFilter, WorkLogMode } from "../appSettings";
import type { WorkLogEntry } from "./types";

export function isWorkLogIssue(entry: WorkLogEntry): boolean {
  if (entry.tone === "error") {
    return true;
  }
  if (entry.activityKind === "runtime.warning") {
    return true;
  }
  if (entry.status === "failed" || entry.status === "declined") {
    return true;
  }
  if (entry.diagnostic?.type === "hook") {
    if (entry.diagnostic.incomplete) {
      return true;
    }
    if (entry.diagnostic.outcome) {
      return entry.diagnostic.outcome !== "success";
    }
    return ["failed", "blocked", "stopped", "error", "cancelled", "incomplete"].includes(
      entry.diagnostic.status,
    );
  }
  if (entry.diagnostic?.type === "approval-review") {
    return ["denied", "timedOut", "aborted", "incomplete"].includes(entry.diagnostic.status);
  }
  return false;
}

/** Whether a work entry passes the work log category filter. */
export function matchesWorkLogFilter(
  entry: Pick<WorkLogEntry, "category" | "isIssue">,
  filter: WorkLogFilter,
): boolean {
  switch (filter) {
    case "tools":
      return entry.category === "tool";
    case "hooks":
      return entry.category === "hook";
    case "issues":
      return entry.isIssue === true;
    case "all":
      return true;
  }
}

/**
 * Whether a work entry shows in the work log mode. Essential mode hides diagnostic starts
 * that completed and every hook or review that went fine.
 */
export function matchesWorkLogMode(entry: WorkLogEntry, mode: WorkLogMode): boolean {
  if (mode === "diagnostics") {
    return true;
  }
  if (
    (entry.activityKind === "hook.started" || entry.activityKind === "approval-review.started") &&
    entry.diagnostic?.incomplete !== true
  ) {
    return false;
  }
  if (entry.diagnostic?.type === "hook" || entry.diagnostic?.type === "approval-review") {
    return isWorkLogIssue(entry);
  }
  return true;
}
