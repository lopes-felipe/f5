import type { ProcessMetric } from "electron";
import { expect, it } from "vitest";
import { createDesktopProcessMetrics } from "./desktopProcessMetrics";

it("uses cumulative CPU deltas and matches Electron process creation times", () => {
  const metric = (pid: number, creationTime: number, cumulativeCPUUsage?: number) =>
    ({
      pid,
      creationTime,
      type: "GPU",
      cpu: { cumulativeCPUUsage, percentCPUUsage: 500, idleWakeupsPerSecond: 0 },
      memory: { workingSetSize: 8192 },
    }) as ProcessMetric;
  let now = 1000;
  let metrics = [metric(12, 1, 10), metric(12, 1, 10), metric(13, 1)];
  const read = createDesktopProcessMetrics(
    () => metrics,
    () => now,
  );
  expect(read().processes).toMatchObject([
    { pid: 12, cpuPercent: null, residentBytes: 8192 * 1024, label: "GPU" },
    { pid: 13, cpuPercent: null },
  ]);
  now += 2000;
  metrics = [metric(12, 1, 13), metric(13, 1, 11)];
  expect(read().processes.map((process) => process.cpuPercent)).toEqual([150, null]);
  now += 2000;
  metrics = [metric(12, 2, 20)];
  expect(read().processes[0]?.cpuPercent).toBeNull();
});
