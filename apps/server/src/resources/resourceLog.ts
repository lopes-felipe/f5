import { chmod, mkdir, open, rename } from "node:fs/promises";
import type {
  ResourceActivityRow,
  ResourceGroup,
  ResourcePressure,
  ResourceSample,
  ResourceStall,
  ResourceThreadUsage,
} from "@t3tools/contracts";
import path from "node:path";

export const resourceLogPath = (logsDir: string) =>
  path.join(logsDir, "observability", "resources.ndjson");
const WINDOW_MS = 60_000;

export interface ResourceWindow {
  windowStart: string;
  windowEnd: string;
  coveredMs: number;
  serverCoveredMs: number;
  treeCpuSeconds: number;
  residentSamples: number;
  cpuSecondsByGroup: Partial<Record<ResourceGroup, number>>;
  peakResidentByGroup: Partial<Record<ResourceGroup, number>>;
  peakResidentTotal: number;
  averageResidentBytes: number;
  peakCpuPercent: number;
  threads: { id: string; cpuSeconds: number; peakResident: number }[];
  threadsTruncated: boolean;
  stalls: readonly ResourceStall[];
  pressure: { maxLevel: ResourcePressure["level"]; reasons: ResourcePressure["reasons"] };
  activity: readonly ResourceActivityRow[];
  server: { heapUsedPeak: number; eluAvg: number | null };
  observerCpuSeconds: number;
}

interface HistorySample {
  at: number;
  coveredMs: number;
  serverCoveredMs: number;
  complete: boolean;
  totals: ResourceSample;
  groups: readonly (ResourceSample & { group: ResourceGroup })[];
  threads: readonly ResourceThreadUsage[];
  pressure: ResourcePressure;
  heapUsed: number;
  elu: number | null;
  observerCpuPercent: number | null;
}

export function makeResourceLog(logsDir: string, maxBytes = 5 * 1024 * 1024) {
  const filename = resourceLogPath(logsDir);
  const ignoreMissing = (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  };
  let size: number | undefined;
  const append = async (line: string) => {
    if (size === undefined) {
      await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
      await Promise.all(
        [filename + ".1", filename + ".2"].map((file) => chmod(file, 0o600).catch(ignoreMissing)),
      );
      const file = await open(filename, "a", 0o600);
      try {
        await file.chmod(0o600);
        size = (await file.stat()).size;
      } finally {
        await file.close();
      }
    }
    const bytes = Buffer.byteLength(line);
    if (size > 0 && size + bytes > maxBytes) {
      await rename(filename + ".1", filename + ".2").catch(ignoreMissing);
      await rename(filename, filename + ".1").catch(ignoreMissing);
      size = 0;
    }
    const file = await open(filename, "a", 0o600);
    try {
      await file.chmod(0o600);
      await file.writeFile(line);
      size += bytes;
    } finally {
      await file.close();
    }
  };
  let current: HistorySample[] = [];
  const levels = ["ok", "elevated", "high"] as const;
  return {
    reset() {
      current = [];
    },
    async add(
      sample: HistorySample,
      activity: () => readonly ResourceActivityRow[],
      stalls: readonly ResourceStall[],
    ) {
      const start = current[0]?.at ?? sample.at;
      current.push(sample);
      if (sample.at - start < WINDOW_MS) return false;
      const window: ResourceWindow = {
        windowStart: new Date(start).toISOString(),
        windowEnd: new Date(sample.at).toISOString(),
        coveredMs: 0,
        serverCoveredMs: 0,
        treeCpuSeconds: 0,
        residentSamples: 0,
        cpuSecondsByGroup: {},
        peakResidentByGroup: {},
        peakResidentTotal: 0,
        averageResidentBytes: 0,
        peakCpuPercent: 0,
        threads: [],
        threadsTruncated: false,
        stalls: stalls.filter(
          (stall) => Date.parse(stall.at) > start && Date.parse(stall.at) <= sample.at,
        ),
        pressure: { maxLevel: "ok", reasons: [] },
        activity: activity(),
        server: { heapUsedPeak: 0, eluAvg: null },
        observerCpuSeconds: 0,
      };
      const reasons = new Set<ResourcePressure["reasons"][number]>();
      const threads = new Map<string, ResourceWindow["threads"][number]>();
      let eluSum = 0;
      let eluSamples = 0;
      for (const point of current) {
        const integrate = point.at === start ? 0 : point.coveredMs / 100_000;
        const integrateServer = point.at === start ? 0 : point.serverCoveredMs / 100_000;
        if (point.at !== start) window.coveredMs += point.coveredMs;
        if (point.at !== start) window.serverCoveredMs += point.serverCoveredMs;
        for (const group of point.groups) {
          window.cpuSecondsByGroup[group.group] =
            (window.cpuSecondsByGroup[group.group] ?? 0) +
            (group.cpuPercent ?? 0) * (group.group === "server" ? integrateServer : integrate);
          window.peakResidentByGroup[group.group] = Math.max(
            window.peakResidentByGroup[group.group] ?? 0,
            group.residentBytes ?? 0,
          );
        }
        for (const thread of point.threads) {
          const row = threads.get(thread.threadId) ?? {
            id: thread.threadId,
            cpuSeconds: 0,
            peakResident: 0,
          };
          row.cpuSeconds += (thread.cpuPercent ?? 0) * integrate;
          row.peakResident = Math.max(row.peakResident, thread.residentBytes ?? 0);
          threads.set(thread.threadId, row);
        }
        if (point.complete) {
          window.treeCpuSeconds += (point.totals.cpuPercent ?? 0) * integrate;
          window.peakCpuPercent = Math.max(window.peakCpuPercent, point.totals.cpuPercent ?? 0);
          if (point.totals.residentBytes !== null) {
            window.peakResidentTotal = Math.max(
              window.peakResidentTotal,
              point.totals.residentBytes,
            );
            window.averageResidentBytes += point.totals.residentBytes;
            window.residentSamples++;
          }
        }
        window.server.heapUsedPeak = Math.max(window.server.heapUsedPeak, point.heapUsed);
        window.observerCpuSeconds += (point.observerCpuPercent ?? 0) * integrate;
        if (point.elu !== null) {
          eluSum += point.elu;
          eluSamples++;
        }
        if (levels.indexOf(point.pressure.level) > levels.indexOf(window.pressure.maxLevel))
          window.pressure.maxLevel = point.pressure.level;
        for (const reason of point.pressure.reasons) reasons.add(reason);
      }
      window.pressure.reasons = [...reasons];
      if (window.residentSamples) window.averageResidentBytes /= window.residentSamples;
      window.server.eluAvg = eluSamples ? eluSum / eluSamples : null;
      const ordered = [...threads.values()]
        .filter((row) => row.cpuSeconds >= 1)
        .sort((a, b) => b.cpuSeconds - a.cpuSeconds);
      window.threadsTruncated = ordered.length > 50;
      window.threads = ordered.slice(0, 50);
      current = [sample];
      await append(JSON.stringify(window) + "\n");
      return true;
    },
  };
}
