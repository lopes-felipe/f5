import { monitorEventLoopDelay } from "node:perf_hooks";
import type { ResourceStall } from "@t3tools/contracts";

const RESOLUTION_MS = 20;
const INTERVAL_MS = 15_000;
export const eventLoopBaselineMs = (bun = process.versions.bun !== undefined) =>
  bun ? 0 : RESOLUTION_MS;

interface DelayInterval {
  readonly p50Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

function openMonitor() {
  const histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  const intervalFrequencies = new Map<number, number>();
  let intervals = 0;
  const stalls: ResourceStall[] = [];
  let worstP99 = 0;
  let maxMs = 0;
  let last: DelayInterval | null = null;
  const lateBy = (nanos: number) => Math.max(0, Math.round(nanos / 1e6) - eventLoopBaselineMs());
  const current = () => ({
    p50Ms: lateBy(histogram.percentile(50)),
    p99Ms: lateBy(histogram.percentile(99)),
    maxMs: lateBy(histogram.max),
  });
  histogram.enable();
  const timer = setInterval(() => {
    last = current();
    maxMs = Math.max(maxMs, last.maxMs);
    worstP99 = Math.max(worstP99, last.p99Ms);
    // A frequency table retains the median since server start even across resets.
    intervalFrequencies.set(last.p50Ms, (intervalFrequencies.get(last.p50Ms) ?? 0) + 1);
    intervals++;
    if (last.maxMs >= 250) {
      stalls.push({ at: new Date().toISOString(), maxMs: last.maxMs });
      if (stalls.length > 50) stalls.shift();
    }
    histogram.reset();
  }, INTERVAL_MS);
  timer.unref();
  return {
    interval: () => last ?? current(),
    stalls: () => [...stalls],
    health: () => {
      const active = current();
      let middle = Math.ceil(intervals / 2);
      let median = active.p50Ms;
      for (const [p50, count] of [...intervalFrequencies].sort((a, b) => a[0] - b[0])) {
        middle -= count;
        if (middle <= 0) {
          median = p50;
          break;
        }
      }
      return {
        p50Ms: median,
        p99Ms: Math.max(worstP99, active.p99Ms),
        maxMs: Math.max(maxMs, active.maxMs),
      };
    },
    close() {
      clearInterval(timer);
      histogram.disable();
    },
  };
}

let monitor: ReturnType<typeof openMonitor> | undefined;
let users = 0;
export function startEventLoopDelayMonitor(): () => void {
  monitor ??= openMonitor();
  users++;
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    if (--users === 0) {
      monitor?.close();
      monitor = undefined;
    }
  };
}

export const readEventLoopDelay = () => monitor?.health() ?? null;
export const readEventLoopInterval = () => monitor?.interval() ?? null;
export const readEventLoopStalls = () => monitor?.stalls() ?? [];
