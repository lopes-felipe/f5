import { randomUUID } from "node:crypto";
import { loadavg, availableParallelism, cpus, totalmem } from "node:os";
import path from "node:path";
import { performance, type EventLoopUtilization } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import {
  ResourceGroup,
  ThreadId,
  type ResourcePressure,
  type ResourceProcess,
  type ResourceSample,
  type ResourceThreadUsage,
  type ResourceTotals,
  type ResourceUnavailableKind,
  type ResourceUsage,
  type ResourceUsageInput,
} from "@t3tools/contracts";
import {
  attributeTree,
  cpuPercentBetween,
  descendantsOf,
  identityKey,
  type ProcessTable,
  type ProcessTableFailure,
} from "@t3tools/shared/processResources";
import {
  Array as Arr,
  Clock,
  Effect,
  FileSystem,
  Layer,
  Metric,
  Schedule,
  Schema,
  ServiceMap,
} from "effect";
import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import { readEventLoopInterval, readEventLoopStalls } from "../observability/eventLoopDelay.ts";
import { readServerHealth } from "../observability/serverHealth.ts";
import { sampleResourceWorkerQueueEntries } from "../observability/Metrics.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { processOwners } from "./processOwners.ts";
import { ProcessTableSampler, supportsResourceProcessTable } from "./processTableSampler.ts";
import { diffResourceActivity, projectResourceActivity } from "./resourceActivity.ts";
import { makeResourceLog } from "./resourceLog.ts";

export const COARSE_RESOURCE_INTERVAL_MS = process.platform === "win32" ? 60_000 : 15_000;
const FINE_INTERVAL_MS = process.platform === "win32" ? 5_000 : 2_000;
const ORPHAN_LIMIT = 2_000;
const THREAD_LIMIT = 50;
const PROCESS_LIMIT = 500;
const groups = ResourceGroup.literals;
const tools = new Set(["git", "rg", "ps", "powershell", "getconf"]);
const agents = new Set([
  "claude",
  "codex",
  "cursor-agent",
  "opencode",
  "pi",
  "muse",
  "grok",
  "antigravity",
  "gemini",
]);
const hostCpuCount = cpus().length || availableParallelism();
const hostMemory = totalmem();
const iso = (value: number) => new Date(value).toISOString();

const Attribution = Schema.Struct({
  group: ResourceGroup,
  threadId: Schema.NullOr(ThreadId),
  ownerLabel: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
});
type Attribution = typeof Attribution.Type;
type Ownership = Attribution & { orphaned: boolean };
const rememberedSchema = Schema.Array(Schema.Tuple([Schema.String, Attribution])).check(
  Schema.isMaxLength(ORPHAN_LIMIT),
);

export function attributeResourceTable(
  table: ProcessTable,
  remembered: ReadonlyMap<string, Attribution>,
  ownerRegistry = processOwners,
  rootPid = process.pid,
) {
  const excluded =
    table.probePid === undefined ? new Set<number>() : descendantsOf(table.rows, table.probePid);
  const rows = table.rows.filter((row) => !excluded.has(row.pid));
  const serverTree = descendantsOf(rows, rootPid);
  const roots = new Map<number, Ownership>([
    [rootPid, { group: "server", threadId: null, ownerLabel: null, orphaned: false }],
  ]);
  for (const row of rows) {
    if (row.pid === rootPid) continue;
    const owner = ownerRegistry.resolve(row, table.at);
    if (owner) {
      roots.set(row.pid, {
        group: owner.kind,
        threadId: owner.threadId,
        ownerLabel: owner.label,
        orphaned: !serverTree.has(row.pid),
      });
    } else if (serverTree.has(row.pid)) {
      if (row.ppid !== rootPid) continue;
      const name = row.name.toLowerCase().replace(/\.exe$/, "");
      roots.set(row.pid, {
        group: tools.has(name) ? "tool" : agents.has(name) ? "agent" : "other",
        threadId: null,
        ownerLabel: null,
        orphaned: false,
      });
    } else {
      const prior = remembered.get(identityKey(row));
      if (prior) roots.set(row.pid, { ...prior, orphaned: true });
    }
  }
  const attribution = attributeTree(rows, roots);
  const known = new Map<string, Attribution>();
  const candidates = rows
    .filter((row) => attribution.has(row.pid) && row.pid !== rootPid)
    .sort(
      (a, b) =>
        Number(attribution.get(b.pid)!.orphaned) - Number(attribution.get(a.pid)!.orphaned) ||
        a.startedAt - b.startedAt,
    );
  for (const row of candidates) {
    const owner = attribution.get(row.pid);
    if (
      owner &&
      (owner.orphaned || owner.group === "agent" || owner.group === "terminal") &&
      known.size < ORPHAN_LIMIT
    ) {
      const { orphaned: _orphaned, ...identity } = owner;
      known.set(identityKey(row), identity);
    }
  }
  return { rows, attribution, known };
}

export function makeResourcePressure() {
  type Reason = ResourcePressure["reasons"][number];
  const thresholds: Record<Reason, number> = {
    memory: Math.max(8 * 1024 ** 3, hostMemory / 2),
    cpu: 100 * Math.max(2, hostCpuCount / 2),
    eventLoop: 500,
  };
  const states = new Map<Reason, { since: number | null; active: boolean }>();
  let lastAt: number | undefined;
  return (at: number, values: Record<Reason, number | null>): ResourcePressure => {
    const gap = lastAt !== undefined && at - lastAt > COARSE_RESOURCE_INTERVAL_MS * 2;
    lastAt = at;
    const active: Reason[] = [];
    const elevated: Reason[] = [];
    for (const reason of Object.keys(thresholds) as Reason[]) {
      const threshold = thresholds[reason];
      const value = values[reason];
      const state = states.get(reason) ?? { since: null, active: false };
      if (gap) state.since = null;
      if (value !== null && (state.active ? value < threshold * 0.8 : value >= threshold)) {
        state.since ??= at;
        if (at - state.since >= 120_000) {
          state.active = !state.active;
          state.since = null;
        }
      } else {
        state.since = null;
      }
      states.set(reason, state);
      if (state.active) active.push(reason);
      if (value !== null && value >= (reason === "eventLoop" ? 200 : threshold * 0.6))
        elevated.push(reason);
    }
    return {
      level: active.length ? "high" : elevated.length ? "elevated" : "ok",
      reasons: active.length ? active : elevated,
    };
  };
}

function aggregate(processes: readonly ResourceTotals[]): ResourceTotals {
  let cpuPercent: number | null = null;
  let residentBytes: number | null = null;
  let processCount = 0;
  for (const row of processes) {
    if (row.cpuPercent !== null) cpuPercent = (cpuPercent ?? 0) + row.cpuPercent;
    if (row.residentBytes !== null) residentBytes = (residentBytes ?? 0) + row.residentBytes;
    processCount += row.processCount;
  }
  return { cpuPercent, residentBytes, processCount };
}

type ResourceGroupTotals = ResourceTotals & { group: ResourceGroup };
type ProcessUsage = ResourceProcess & { processCount: 1 };
interface Sample {
  at: number;
  self: ProcessUsage;
  available: boolean;
  complete: boolean;
  failure: ProcessTableFailure | null;
  intervalMs: number | null;
  observer: ResourceUsage["observer"];
  descendants: ProcessUsage[];
  groups: ResourceGroupTotals[];
  totals: ResourceTotals;
  threads: ResourceThreadUsage[];
  activity?: ResourceUsage["activity"];
  server: NonNullable<ResourceUsage["server"]>;
  agentRss: Map<ThreadId, number>;
}
interface Baseline {
  at: number;
  cpu: NodeJS.CpuUsage;
  elu: EventLoopUtilization;
  table: Map<string, number> | null;
  tableAt: number | null;
  probeCpu: { key: string; cpuTimeMs: number } | null;
}
interface Cadence {
  baseline?: Baseline;
  latest?: Sample;
  lastGood?: Sample;
  ring: ResourceSample[];
}

export interface CoarseResourceUsage {
  at: number;
  complete: boolean;
  groups: readonly ResourceGroupTotals[];
  agentSubtreeRss: (threadId: ThreadId) => number | undefined;
  managedAgentResidentBytes: number;
}

export class ResourceMonitor extends ServiceMap.Service<
  ResourceMonitor,
  {
    usage: (input: ResourceUsageInput) => Effect.Effect<ResourceUsage>;
    latestCoarse: () => CoarseResourceUsage | null;
  }
>()("t3/resources/ResourceMonitor") {}

/** The Performance page's coverage reason for an incomplete process table. */
export function describeProcessTableFailure(failure: ProcessTableFailure | null): string {
  return failure
    ? `Process enumeration failed: ${failure.kind}: ${failure.detail}`
    : "Process enumeration failed.";
}

const MAX_LOGGED_FAILURE_KEYS = 32;

/**
 * Logs each distinct enumeration failure once, again only after a recovery.
 * Counts in a detail (rows, exit codes, bytes) don't make a failure distinct,
 * and failures that alternate are each logged once.
 */
export function makeProcessTableFailureLogGate() {
  const logged = new Set<string>();
  return {
    shouldLog(failure: ProcessTableFailure | null): boolean {
      const key = failure ? failure.kind + "\u0000" + failure.detail.replace(/\d+/g, "#") : "";
      if (logged.has(key)) return false;
      if (logged.size >= MAX_LOGGED_FAILURE_KEYS) return false;
      logged.add(key);
      return true;
    },
    recovered() {
      logged.clear();
    },
  };
}

const processCpu = Metric.gauge("f5_process_cpu_percent");
const processRss = Metric.gauge("f5_process_rss_bytes");
const processCount = Metric.gauge("f5_process_count");

const makeResourceMonitor = Effect.gen(function* () {
  const sampler = yield* ProcessTableSampler;
  const config = yield* ServerConfig;
  const settings = yield* ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const ownerFile = path.join(config.stateDir, "resources", "owned-processes.json");
  const loaded = yield* fs.readFileString(ownerFile).pipe(Effect.option);
  let remembered = new Map<string, Attribution>();
  if (loaded._tag === "Some" && loaded.value.length < 512 * 1024) {
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(rememberedSchema))(
      loaded.value,
    );
    if (decoded._tag === "Some") remembered = new Map(decoded.value);
  }
  let stored = JSON.stringify([...remembered]);
  const incarnation = randomUUID();
  const coarse: Cadence = { ring: [] };
  const fine: Cadence = { ring: [] };
  const log = makeResourceLog(config.logsDir);
  const assessPressure = makeResourcePressure();
  const heapLimitBytes = getHeapStatistics().heap_size_limit;
  let pressure: ResourcePressure = { level: "ok", reasons: [] };
  let watchUntil = 0;
  let fineActivity: { at: number; rows: ReturnType<typeof projectResourceActivity> } | undefined;
  let windowActivity: typeof fineActivity;
  let completedWindowActivity: ResourceUsage["activity"];
  let loggingFailed = false;
  let priorAvailability: boolean | undefined;
  const failureLog = makeProcessTableFailureLogGate();

  const sample = (state: Cadence, isCoarse: boolean, logging = false) =>
    Effect.gen(function* () {
      const table = supportsResourceProcessTable
        ? yield* Effect.promise(() => sampler.read({ maxAgeMs: FINE_INTERVAL_MS - 250 }))
        : null;
      const at = yield* Clock.currentTimeMillis;
      const complete = table?.complete ?? false;
      const prev = state.baseline;
      const delta = prev ? at - prev.at : 0;
      if (prev && delta === 0) return;
      if (delta < 0) {
        state.ring.length = 0;
        delete state.lastGood;
        if (isCoarse) {
          log.reset();
          windowActivity = undefined;
          completedWindowActivity = undefined;
        }
      }
      const elapsed =
        prev && delta > 0 && delta <= (isCoarse ? COARSE_RESOURCE_INTERVAL_MS * 2 : 15_000)
          ? delta
          : null;
      const cpu = process.cpuUsage();
      const memory = process.memoryUsage();
      const elu = performance.eventLoopUtilization();
      const self: ProcessUsage = {
        pid: process.pid,
        parentPid: process.ppid,
        name: process.versions.bun ? "bun" : "node",
        group: "server",
        threadId: null,
        ownerLabel: null,
        orphaned: false,
        processCount: 1,
        residentBytes: memory.rss,
        cpuPercent:
          elapsed && prev
            ? Math.max(
                0,
                (cpu.user + cpu.system - prev.cpu.user - prev.cpu.system) / (10 * elapsed),
              )
            : null,
      };
      const descendants: ProcessUsage[] = [];
      const agentRss = new Map<ThreadId, number>();
      let currentTable: Baseline["table"] = null;
      let probeCpu: Baseline["probeCpu"] = null;
      let probePercent: number | null = null;
      if (table?.rows.length) {
        const tree = attributeResourceTable(table, remembered);
        const tableElapsed = prev?.tableAt != null ? table.at - prev.tableAt : 0;
        const percents =
          complete && prev?.table && elapsed
            ? cpuPercentBetween(prev.table, tree.rows, tableElapsed)
            : new Map<string, number>();
        if (complete) currentTable = new Map();
        const probe = table.rows.find((row) => row.pid === table.probePid);
        if (probe) {
          probeCpu = { key: identityKey(probe), cpuTimeMs: probe.cpuTimeMs };
          if (prev?.table && elapsed && tableElapsed > 0) {
            const previousTime = prev.probeCpu?.key === probeCpu.key ? prev.probeCpu.cpuTimeMs : 0;
            probePercent = Math.max(0, ((probeCpu.cpuTimeMs - previousTime) * 100) / tableElapsed);
          }
        }
        for (const row of tree.rows) {
          const owner = tree.attribution.get(row.pid);
          if (!owner || row.pid === process.pid) continue;
          const key = identityKey(row);
          currentTable?.set(key, row.cpuTimeMs);
          const usage: ProcessUsage = {
            pid: row.pid,
            parentPid: row.ppid,
            name: row.name,
            ...owner,
            processCount: 1,
            cpuPercent: percents.get(key) ?? null,
            residentBytes: row.rssBytes,
          };
          descendants.push(usage);
          if (owner.group === "agent" && owner.threadId && !owner.orphaned) {
            agentRss.set(owner.threadId, (agentRss.get(owner.threadId) ?? 0) + row.rssBytes);
          }
        }
        if (complete) remembered = tree.known;
      }
      state.baseline = {
        at,
        cpu,
        elu,
        table: currentTable,
        tableAt: table?.complete ? table.at : null,
        probeCpu,
      };
      const byGroup = Arr.groupBy([self, ...descendants], (row) => row.group);
      const groupTotals = (complete ? groups : groups.filter((group) => byGroup[group])).map(
        (group) => {
          const members = byGroup[group];
          return {
            group,
            ...(members
              ? aggregate(members)
              : { residentBytes: 0, cpuPercent: null, processCount: 0 }),
          };
        },
      );
      const totals = aggregate(groupTotals);
      const byThread = Arr.groupBy(
        descendants.filter((row) => row.threadId),
        (row) => row.threadId!,
      );
      const threads = Object.values(byThread)
        .map((processes) => ({
          threadId: processes[0].threadId!,
          ownerLabel:
            processes.find((row) => row.group === "agent")?.ownerLabel ?? processes[0].ownerLabel,
          ...aggregate(processes),
        }))
        .sort((left, right) => (right.residentBytes ?? 0) - (left.residentBytes ?? 0));
      const health = readServerHealth(at, memory);
      const loop = readEventLoopInterval();
      const server = {
        heapUsedBytes: memory.heapUsed,
        heapLimitBytes,
        uptimeMs: health.uptimeMs,
        eventLoopUtilization:
          elapsed && prev ? performance.eventLoopUtilization(elu, prev.elu).utilization : null,
        eventLoopP50Ms: health.eventLoopDelay?.p50Ms ?? null,
        eventLoopP99Ms: loop?.p99Ms ?? null,
        eventLoopMaxMs: health.eventLoopDelay?.maxMs ?? null,
        slowRouteTotals: health.slowRoutes,
        ...processOwners.counts(),
      };
      const aggregationCpu = process.cpuUsage(cpu);
      const next: Sample = {
        at,
        self,
        intervalMs: elapsed,
        available: complete || !supportsResourceProcessTable,
        complete,
        failure: complete ? null : (table?.failure ?? null),
        observer: {
          probeElapsedMs: table?.probeElapsedMs ?? null,
          probeCpuPercent: probePercent,
          aggregationCpuMs: (aggregationCpu.user + aggregationCpu.system) / 1000,
        },
        descendants,
        groups: groupTotals,
        totals,
        threads,
        server,
        agentRss,
      };
      if (!isCoarse) {
        yield* sampleResourceWorkerQueueEntries;
        const projection = projectResourceActivity(yield* Metric.snapshot);
        if (elapsed && fineActivity)
          next.activity = diffResourceActivity(fineActivity.rows, projection, at - fineActivity.at);
        fineActivity = { at, rows: projection };
      }
      state.latest = next;
      if (complete) state.lastGood = next;
      state.ring.push({
        at: iso(at),
        ...totals,
        ...(!complete && supportsResourceProcessTable ? { gap: true } : {}),
      });
      const cutoff = at - (isCoarse ? 3600_000 : 300_000);
      while (state.ring[0] && Date.parse(state.ring[0].at) < cutoff) state.ring.shift();
      if (!isCoarse) return;

      if (!next.available) {
        if (failureLog.shouldLog(next.failure))
          yield* Effect.logWarning("Resource process table unavailable", {
            reason: next.failure?.kind ?? "unknown",
            detail: next.failure?.detail ?? "no reason was reported",
          });
      } else if (priorAvailability === false) {
        failureLog.recovered();
        yield* Effect.logInfo("Resource process table recovered");
      }
      priorAvailability = next.available;
      pressure = assessPressure(at, {
        memory: complete ? totals.residentBytes : null,
        cpu: complete ? totals.cpuPercent : null,
        eventLoop: loop?.p99Ms ?? null,
      });
      for (const { group, cpuPercent, residentBytes, processCount: count } of groupTotals) {
        if (cpuPercent !== null)
          yield* Metric.update(Metric.withAttributes(processCpu, { group }), cpuPercent);
        if (residentBytes !== null)
          yield* Metric.update(Metric.withAttributes(processRss, { group }), residentBytes);
        if (complete || group === "server")
          yield* Metric.update(Metric.withAttributes(processCount, { group }), count);
      }
      if (complete && logging) {
        const durableKeys = new Set(
          table!.rows.filter((row) => at - row.startedAt >= 60_000).map(identityKey),
        );
        const contents = JSON.stringify(
          [...remembered]
            .filter(([key]) => durableKeys.has(key))
            .sort(([left], [right]) => left.localeCompare(right)),
        );
        if (contents !== stored) {
          yield* writeFileStringAtomically({ filePath: ownerFile, contents, durable: false }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                stored = contents;
              }),
            ),
            Effect.catch(() => Effect.void),
          );
        }
      }
      let currentWindow: ResourceUsage["activity"];
      if (!windowActivity || at - windowActivity.at >= 60_000) {
        yield* sampleResourceWorkerQueueEntries;
        const projection = projectResourceActivity(yield* Metric.snapshot);
        if (windowActivity) {
          currentWindow = diffResourceActivity(
            windowActivity.rows,
            projection,
            at - windowActivity.at,
          );
          completedWindowActivity = currentWindow;
        }
        windowActivity = { at, rows: projection };
      }
      if (!logging) {
        log.reset();
        return;
      }
      try {
        const flushed = yield* Effect.tryPromise(() =>
          log.add(
            {
              at,
              coveredMs: complete && prev?.table && elapsed ? elapsed : 0,
              serverCoveredMs: elapsed ?? 0,
              complete,
              totals: { at: iso(at), ...totals },
              groups: groupTotals.map((group) => ({ ...group, at: iso(at) })),
              threads,
              pressure,
              heapUsed: memory.heapUsed,
              elu: server.eventLoopUtilization,
              observerCpuPercent: probePercent,
            },
            () => currentWindow ?? [],
            readEventLoopStalls(),
          ),
        ).pipe(Effect.orElseSucceed(() => null));
        if (flushed === null && !loggingFailed) {
          yield* Effect.logWarning("Could not append resource history");
          loggingFailed = true;
        }
        if (flushed) {
          loggingFailed = false;
        }
      } catch {
        if (!loggingFailed) yield* Effect.logWarning("Could not append resource history");
        loggingFailed = true;
      }
    });

  const recoverSample = (state: Cadence) =>
    Effect.catchDefect((error) =>
      Effect.sync(() => {
        delete state.baseline;
        delete state.latest;
      }).pipe(Effect.andThen(Effect.logWarning("Resource sample failed", { error }))),
    );
  yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const policy = yield* settings.getSettings.pipe(Effect.option);
    const config = policy._tag === "Some" ? policy.value : undefined;
    if (
      config?.resourceHistoryLogging ||
      (supportsResourceProcessTable && config?.agentMemoryStopGiB) ||
      watchUntil > now
    )
      yield* sample(coarse, true, config?.resourceHistoryLogging ?? false);
    else {
      delete coarse.baseline;
      log.reset();
      windowActivity = undefined;
    }
  }).pipe(
    recoverSample(coarse),
    Effect.repeat(Schedule.spaced(COARSE_RESOURCE_INTERVAL_MS)),
    Effect.forkScoped,
  );
  yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (watchUntil > now) yield* sample(fine, false);
    else {
      delete fine.baseline;
      fineActivity = undefined;
    }
  }).pipe(recoverSample(fine), Effect.repeat(Schedule.spaced(FINE_INTERVAL_MS)), Effect.forkScoped);

  return {
    latestCoarse: () => {
      const latest = coarse.latest;
      if (!latest) return null;
      return {
        at: latest.at,
        complete: latest.complete,
        groups: latest.groups,
        managedAgentResidentBytes: [...latest.agentRss.values()].reduce((sum, rss) => sum + rss, 0),
        agentSubtreeRss: (threadId) => latest.agentRss.get(threadId),
      };
    },
    usage: (input) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (input.watch && input.view === "live") watchUntil = now + 10_000;
        const source =
          input.view === "summary" ||
          input.view === "history" ||
          !fine.latest ||
          now - fine.latest.at > 15_000
            ? coarse
            : fine;
        const lastSample = source.latest;
        const sampleExpired =
          lastSample &&
          now - lastSample.at > (source === fine ? 15_000 : COARSE_RESOURCE_INTERVAL_MS * 2);
        const latest = sampleExpired ? undefined : lastSample;
        const expired = !coarse.latest || now - coarse.latest.at > COARSE_RESOURCE_INTERVAL_MS * 2;
        const good = source.lastGood;
        const stale = Boolean(
          latest &&
          !latest.complete &&
          good &&
          now - good.at <= (source === fine ? 15_000 : COARSE_RESOURCE_INTERVAL_MS * 2),
        );
        const shown = stale ? good : latest;
        const unavailableKind: ResourceUnavailableKind | undefined = !supportsResourceProcessTable
          ? "disabled"
          : sampleExpired
            ? "stale"
            : !latest
              ? "warming"
              : latest.complete
                ? undefined
                : (latest.failure?.kind ?? "unknown");
        const self = latest?.self;
        const descendants = shown?.descendants ?? [];
        const groupTotals =
          stale && self
            ? (shown?.groups ?? []).map((row) =>
                row.group === "server" ? { ...aggregate([self]), group: row.group } : row,
              )
            : (shown?.groups ?? []);
        const payload: ResourceUsage = {
          version: 1,
          sampleId: incarnation + "/" + (latest?.at ?? "warming"),
          sampledAt: shown ? iso(shown.at) : null,
          intervalMs: latest?.intervalMs ?? null,
          available: latest?.available ?? false,
          unavailableReason: !supportsResourceProcessTable
            ? "Process enumeration is disabled on Windows."
            : sampleExpired
              ? "Resource collection has stopped or is delayed."
              : !latest
                ? "Waiting for the first sample."
                : latest.complete
                  ? null
                  : describeProcessTableFailure(latest.failure),
          ...(unavailableKind ? { unavailableKind } : {}),
          coverage: !supportsResourceProcessTable
            ? "self-only"
            : shown?.complete
              ? "full"
              : "partial",
          stale,
          runtime: process.versions.bun ? "bun" : "node",
          backendIncarnation: incarnation,
          host: {
            logicalCpuCount: hostCpuCount,
            totalMemoryBytes: hostMemory,
            loadAverage1m: process.platform === "win32" ? null : loadavg()[0]!,
          },
          groups: groupTotals,
          totals: aggregate(groupTotals),
          pressure: expired ? { level: "ok", reasons: [] } : pressure,
          observer: latest?.observer ?? { probeElapsedMs: null, probeCpuPercent: null },
          eventLoopP99Ms: latest?.server.eventLoopP99Ms ?? null,
        };
        if (input.view === "live")
          return {
            ...payload,
            threads: shown?.threads.slice(0, THREAD_LIMIT) ?? [],
            recent: fine.ring.filter(
              (point) => !input.sinceAt || Date.parse(point.at) > Date.parse(input.sinceAt),
            ),
            ...(latest ? { server: latest.server } : {}),
            ...(latest?.activity ? { activity: latest.activity } : {}),
          };
        if (input.view === "history")
          return {
            ...payload,
            history: [...coarse.ring],
            stalls: readEventLoopStalls(),
            ...(completedWindowActivity ? { activity: completedWindowActivity } : {}),
          };
        if (input.view === "processes")
          return {
            ...payload,
            processes: [
              ...(self ? [self] : []),
              ...descendants.toSorted((a, b) => (b.residentBytes ?? 0) - (a.residentBytes ?? 0)),
            ].slice(0, PROCESS_LIMIT),
            processTotal: descendants.length + (self ? 1 : 0),
          };
        return payload;
      }),
  } satisfies typeof ResourceMonitor.Service;
});

export const ResourceMonitorLive = Layer.effect(ResourceMonitor, makeResourceMonitor);
