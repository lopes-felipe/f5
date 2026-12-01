import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { ResourceWindow } from "./resourceLog.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isQuantity = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const isQuantityMap = (value: unknown) => isRecord(value) && Object.values(value).every(isQuantity);

function isResourceWindow(value: unknown): value is ResourceWindow {
  if (!isRecord(value) || !isRecord(value.pressure)) return false;
  const level = value.pressure.maxLevel;
  return (
    typeof value.windowStart === "string" &&
    typeof value.windowEnd === "string" &&
    Date.parse(value.windowEnd) > Date.parse(value.windowStart) &&
    isQuantity(value.coveredMs) &&
    isQuantity(value.peakResidentTotal) &&
    [
      value.serverCoveredMs,
      value.treeCpuSeconds,
      value.residentSamples,
      value.averageResidentBytes,
      value.peakCpuPercent,
    ].every((entry) => entry === undefined || isQuantity(entry)) &&
    isQuantityMap(value.cpuSecondsByGroup) &&
    isQuantityMap(value.peakResidentByGroup) &&
    Array.isArray(value.activity) &&
    value.activity.every(
      (row) =>
        isRecord(row) &&
        typeof row.key === "string" &&
        isQuantity(row.count) &&
        isQuantity(row.intervalMs),
    ) &&
    Array.isArray(value.stalls) &&
    value.stalls.every((row) => isRecord(row) && isQuantity(row.maxMs)) &&
    Array.isArray(value.threads) &&
    value.threads.every(
      (row) => isRecord(row) && typeof row.id === "string" && isQuantity(row.cpuSeconds),
    ) &&
    (level === "ok" || level === "elevated" || level === "high")
  );
}

export function parseReportSince(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/.exec(value);
  if (!match) throw new Error("Expected a duration such as 30m, 24h or 2d.");
  const ms =
    Number(match[1]) * (match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : 86_400_000);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error("The duration must be positive.");
  return ms;
}

export async function summarizeResourceHistory(
  filename: string,
  sinceMs: number,
  now = Date.now(),
) {
  const groups = new Map<string, { cpu: number; peak: number }>();
  const threads = new Map<string, number>();
  const rpc = new Map<string, number>();
  const windows: ResourceWindow[] = [];
  let unreadable = 0;
  let rotations = 0;
  for (const file of [filename + ".2", filename + ".1", filename]) {
    if (
      !(await stat(file).then(
        (info) => info.isFile(),
        () => false,
      ))
    )
      continue;
    if (file !== filename) rotations++;
    const stream = createReadStream(file, { encoding: "utf8" });
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of reader) {
      try {
        const row: unknown = JSON.parse(line);
        if (!isResourceWindow(row)) throw new Error("Invalid resource window");
        const start = Date.parse(row.windowStart);
        const end = Date.parse(row.windowEnd);
        if (end > now - sinceMs && start <= now) windows.push(row);
      } catch {
        unreadable++;
      }
    }
  }
  if (!windows.length) return "No resource history for the requested time range.\n";
  windows.sort((a, b) => a.windowStart.localeCompare(b.windowStart));
  let covered = 0;
  let cpu = 0;
  let peakCpu = 0;
  let peakRss = 0;
  let totalMeanRss = 0;
  let residentSamples = 0;
  let serverCovered = 0;
  let truncated = false;
  let git = 0;
  let activityMs = 0;
  let events = 0;
  let inPressure = false;
  let stalls = 0;
  let maxStall = 0;
  for (const row of windows) {
    covered += row.coveredMs;
    serverCovered += row.serverCoveredMs ?? row.coveredMs;
    peakCpu = Math.max(peakCpu, row.peakCpuPercent ?? 0);
    peakRss = Math.max(peakRss, row.peakResidentTotal);
    const samples = row.residentSamples ?? (row.coveredMs > 0 ? 1 : 0);
    residentSamples += samples;
    totalMeanRss += (row.averageResidentBytes ?? row.peakResidentTotal) * samples;
    truncated ||= row.threadsTruncated;
    for (const [group, seconds] of Object.entries(row.cpuSecondsByGroup)) {
      const totals = groups.get(group) ?? { cpu: 0, peak: 0 };
      totals.cpu += seconds;
      totals.peak = Math.max(
        totals.peak,
        row.peakResidentByGroup[group as keyof typeof row.peakResidentByGroup] ?? 0,
      );
      groups.set(group, totals);
      if (row.treeCpuSeconds === undefined) cpu += seconds;
    }
    cpu += row.treeCpuSeconds ?? 0;
    for (const thread of row.threads)
      threads.set(thread.id, (threads.get(thread.id) ?? 0) + thread.cpuSeconds);
    for (const activity of row.activity) {
      if (activity.key === "git") {
        git += activity.count;
        activityMs += activity.intervalMs;
      }
      if (activity.key.startsWith("rpc."))
        rpc.set(activity.key.slice(4), (rpc.get(activity.key.slice(4)) ?? 0) + activity.count);
    }
    for (const stall of row.stalls) {
      stalls++;
      maxStall = Math.max(maxStall, stall.maxMs);
    }
    if (row.pressure.maxLevel === "high" && !inPressure) events++;
    inPressure = row.pressure.maxLevel === "high";
  }
  const formatRss = (bytes: number) => (bytes / 1024 ** 3).toFixed(2) + " GiB";
  const duration = Date.parse(windows.at(-1)!.windowEnd) - Date.parse(windows[0]!.windowStart);
  return (
    [
      "Resource history " + windows[0]!.windowStart + " to " + windows.at(-1)!.windowEnd,
      (covered / 60_000).toFixed(1) +
        " minutes of tree coverage, " +
        (Math.max(0, duration - covered) / 60_000).toFixed(1) +
        " minutes of tree gaps, " +
        (serverCovered / 60_000).toFixed(1) +
        " minutes of server coverage, " +
        rotations +
        " rotated files, " +
        unreadable +
        " unreadable lines",
      "Tree CPU " +
        (covered > 0
          ? ((cpu * 100_000) / covered).toFixed(1) + "% average"
          : "average unavailable") +
        (residentSamples ? ", " + peakCpu.toFixed(1) + "% peak (one core)" : ""),
      residentSamples
        ? formatRss(totalMeanRss / residentSamples) +
          " average tree resident, " +
          formatRss(peakRss) +
          " peak (estimate)"
        : "Tree resident unavailable",
      ...(serverCovered > 0
        ? [
            "Server CPU " +
              (((groups.get("server")?.cpu ?? 0) * 100_000) / serverCovered).toFixed(1) +
              "% average",
          ]
        : []),
      ...[...groups].map(
        ([group, value]) =>
          "  " +
          group +
          "  " +
          (value.cpu / 60).toFixed(2) +
          " CPU-min  " +
          formatRss(value.peak) +
          " peak",
      ),
      "Top threads by CPU-minutes" + (truncated ? " (estimate)" : ""),
      ...[...threads]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([id, seconds]) => "  " + id + "  " + (seconds / 60).toFixed(2)),
      events + " high pressure episodes, " + stalls + " stalls, " + maxStall + " ms longest",
      activityMs
        ? ((git * 60_000) / activityMs).toFixed(1) + " Git commands/min"
        : "Git command rate unavailable",
      "Top recorded RPC methods by count",
      ...[...rpc]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([method, count]) => "  " + method + "  " + count),
    ].join("\n") + "\n"
  );
}
