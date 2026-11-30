import type { ProcessMetric } from "electron";
import type { DesktopProcessMetrics } from "@t3tools/contracts";

export function createDesktopProcessMetrics(read: () => Electron.ProcessMetric[], now = Date.now) {
  let previous = new Map<string, number>();
  let previousAt: number | undefined;
  let latest: DesktopProcessMetrics | undefined;
  const label = (metric: ProcessMetric) => {
    switch (metric.type) {
      case "Browser":
        return "Main";
      case "Tab":
        return "Window";
      case "GPU":
        return "GPU";
      case "Utility":
        return metric.name ? "Utility · " + metric.name.slice(0, 64) : "Utility";
      default:
        return "Helper";
    }
  };
  return (): DesktopProcessMetrics => {
    const at = now();
    const elapsed = previousAt === undefined ? null : at - previousAt;
    if (latest && elapsed !== null && elapsed >= 0 && elapsed < 1_000) return latest;
    const next = new Map<string, number>();
    const rows = new Map<number, DesktopProcessMetrics["processes"][number]>();
    for (const metric of read()) {
      if (rows.has(metric.pid)) continue;
      const identity = metric.pid + ":" + metric.creationTime;
      const cpu = metric.cpu.cumulativeCPUUsage;
      const baseline = previous.get(identity);
      if (cpu !== undefined && Number.isFinite(cpu)) next.set(identity, cpu);
      rows.set(metric.pid, {
        pid: metric.pid,
        label: label(metric),
        cpuPercent:
          elapsed &&
          elapsed > 0 &&
          elapsed <= 15_000 &&
          cpu !== undefined &&
          Number.isFinite(cpu) &&
          baseline !== undefined &&
          cpu >= baseline
            ? (100_000 * (cpu - baseline)) / elapsed
            : null,
        residentBytes: Number.isFinite(metric.memory?.workingSetSize)
          ? metric.memory.workingSetSize * 1024
          : null,
      });
    }
    previous = next;
    previousAt = at;
    latest = { at: new Date(at).toISOString(), processes: [...rows.values()] };
    return latest;
  };
}
