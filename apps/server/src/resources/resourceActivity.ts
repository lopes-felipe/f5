import type { ResourceActivityRow } from "@t3tools/contracts";
import type { Metric } from "effect";

type Key = ResourceActivityRow["key"];
type Projection = Map<Key, { count: number; duration?: number; bytes?: number }>;
const rpcMethods = new Map<string, Key>([
  ["git.status", "rpc.git.status"],
  ["nativeOperation.list", "rpc.nativeOperations.list"],
  ["agents.getSnapshot", "rpc.agents.getSnapshot"],
  ["server.getResourceUsage", "rpc.server.getResourceUsage"],
  ["orchestration.getSnapshot", "rpc.orchestration.getSnapshot"],
]);
const fixedMetrics = new Map<string, Key>([
  ["f5_git_status_shared_runs_total", "git.shared"],
  ["f5_git_slot_waiters", "git.waiters"],
  ["f5_snapshot_read_duration", "snapshot"],
  ["t3_terminal_sessions_total", "terminal.sessions"],
  ["f5_terminal_snapshots_total", "terminal.snapshots"],
  ["t3_terminal_restarts_total", "terminal.restarts"],
  ["f5_terminal_state_changes_total", "terminal.changes"],
  ["f5_ws_push_frame_bytes", "ws.frames"],
  ["f5_workspace_watch_reconcile_checks_total", "workspace.reconcile"],
  ["f5_workspace_watch_reconcile_duration", "workspace.reconcile"],
]);

export function projectResourceActivity(snapshots: readonly Metric.Metric.Snapshot[]): Projection {
  const rows: Projection = new Map();
  for (const metric of snapshots) {
    const keys: Key[] = [];
    if (metric.id === "t3_rpc_requests_total" || metric.id === "t3_rpc_request_duration") {
      keys.push("rpc");
      const method = rpcMethods.get(metric.attributes?.method ?? "");
      if (method) keys.push(method);
    } else if (metric.id === "t3_git_commands_total" || metric.id === "t3_git_command_duration") {
      keys.push("git");
      if (metric.attributes?.operation === "GitCore.statusDetails.status") keys.push("git.status");
    } else if (metric.id === "f5_worker_queue_entries") {
      if (metric.attributes?.worker === "resource-overview") keys.push("worker.queue");
    } else {
      const fixed = fixedMetrics.get(metric.id);
      if (fixed) keys.push(fixed);
    }
    for (const key of keys) {
      const row = rows.get(key) ?? { count: 0 };
      if (metric.type === "Counter") row.count += Number(metric.state.count);
      if (metric.type === "Gauge") row.count += Number(metric.state.value);
      if (metric.type === "Histogram") {
        if (key === "ws.frames") {
          row.count += metric.state.count;
          row.bytes = (row.bytes ?? 0) + metric.state.sum;
        } else {
          row.duration = (row.duration ?? 0) + metric.state.sum;
          if (key === "snapshot") row.count += metric.state.count;
        }
      }
      rows.set(key, row);
    }
  }
  return rows;
}

export function diffResourceActivity(previous: Projection, next: Projection, intervalMs: number) {
  const result: ResourceActivityRow[] = [];
  for (const [key, row] of next) {
    const before = previous.get(key);
    if (!before) continue;
    const count =
      key === "git.waiters" || key === "worker.queue" ? row.count : row.count - before.count;
    const totalMs =
      row.duration === undefined || before.duration === undefined
        ? null
        : row.duration - before.duration;
    const bytes =
      row.bytes === undefined || before.bytes === undefined ? undefined : row.bytes - before.bytes;
    if (
      count < 0 ||
      (totalMs ?? 0) < 0 ||
      (bytes ?? 0) < 0 ||
      (before.duration !== undefined && row.duration === undefined)
    )
      continue;
    result.push({ key, count, totalMs, intervalMs, ...(bytes === undefined ? {} : { bytes }) });
  }
  return result;
}
