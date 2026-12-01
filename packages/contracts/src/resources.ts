import { Schema } from "effect";
import { IsoDateTime, NonNegativeInt, ThreadId } from "./baseSchemas";
import { ServerHealthSlowOperation } from "./server";

export const ResourceGroup = Schema.Literals(["server", "agent", "terminal", "tool", "other"]);
export type ResourceGroup = typeof ResourceGroup.Type;
const NonNegative = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));
export const ResourceTotals = Schema.Struct({
  cpuPercent: Schema.NullOr(NonNegative),
  residentBytes: Schema.NullOr(NonNegativeInt),
  processCount: NonNegativeInt,
});
export type ResourceTotals = typeof ResourceTotals.Type;

export const ResourceProcess = Schema.Struct({
  pid: NonNegativeInt,
  parentPid: NonNegativeInt,
  name: Schema.String.check(Schema.isMaxLength(64)),
  group: ResourceGroup,
  cpuPercent: ResourceTotals.fields.cpuPercent,
  residentBytes: ResourceTotals.fields.residentBytes,
  threadId: Schema.NullOr(ThreadId),
  ownerLabel: Schema.NullOr(Schema.String),
  orphaned: Schema.Boolean,
});
export type ResourceProcess = typeof ResourceProcess.Type;

export const ResourceThreadUsage = Schema.Struct({
  threadId: ThreadId,
  ownerLabel: Schema.NullOr(Schema.String),
  ...ResourceTotals.fields,
});
export type ResourceThreadUsage = typeof ResourceThreadUsage.Type;

export const ResourceSample = Schema.Struct({
  at: IsoDateTime,
  ...ResourceTotals.fields,
  gap: Schema.optionalKey(Schema.Boolean),
  breakBefore: Schema.optionalKey(Schema.Boolean),
});
export type ResourceSample = typeof ResourceSample.Type;

export const ResourceActivityKey = Schema.Literals([
  "rpc",
  "rpc.git.status",
  "rpc.nativeOperations.list",
  "rpc.agents.getSnapshot",
  "rpc.server.getResourceUsage",
  "rpc.orchestration.getSnapshot",
  "git",
  "git.status",
  "git.shared",
  "git.waiters",
  "snapshot",
  "terminal.sessions",
  "terminal.snapshots",
  "terminal.restarts",
  "terminal.changes",
  "ws.frames",
  "workspace.reconcile",
  "worker.queue",
]);
export const ResourceActivityRow = Schema.Struct({
  key: ResourceActivityKey,
  count: NonNegativeInt,
  totalMs: Schema.NullOr(NonNegative),
  intervalMs: NonNegative,
  bytes: Schema.optionalKey(NonNegativeInt),
});
export type ResourceActivityRow = typeof ResourceActivityRow.Type;

export const ResourceUsageInput = Schema.Struct({
  view: Schema.Literals(["summary", "live", "processes", "history"]),
  watch: Schema.optionalKey(Schema.Boolean),
  sinceAt: Schema.optionalKey(IsoDateTime),
});
export type ResourceUsageInput = typeof ResourceUsageInput.Type;

export const ResourcePressure = Schema.Struct({
  level: Schema.Literals(["ok", "elevated", "high"]),
  reasons: Schema.Array(Schema.Literals(["memory", "eventLoop", "cpu"])),
});
export type ResourcePressure = typeof ResourcePressure.Type;
export const ResourceStall = Schema.Struct({ at: IsoDateTime, maxMs: NonNegative });
export type ResourceStall = typeof ResourceStall.Type;

/**
 * Why process coverage is missing, without the free-text detail (which can
 * carry stderr). This is what downloaded reports include.
 */
export const ResourceUnavailableKind = Schema.Literals([
  "disabled",
  "stale",
  "warming",
  "spawn",
  "exit",
  "timeout",
  "parse",
  "tooLarge",
  "aborted",
  "permission",
  "unknown",
]);
export type ResourceUnavailableKind = typeof ResourceUnavailableKind.Type;

export const ResourceUsage = Schema.Struct({
  version: Schema.Literal(1),
  sampleId: Schema.String,
  sampledAt: Schema.NullOr(IsoDateTime),
  intervalMs: Schema.NullOr(NonNegative),
  available: Schema.Boolean,
  /** Local display text; may include probe stderr, so it is never exported. */
  unavailableReason: Schema.NullOr(Schema.String),
  unavailableKind: Schema.optionalKey(ResourceUnavailableKind),
  coverage: Schema.Literals(["full", "partial", "self-only"]),
  stale: Schema.Boolean,
  runtime: Schema.Literals(["node", "bun"]),
  backendIncarnation: Schema.String,
  host: Schema.Struct({
    logicalCpuCount: NonNegativeInt,
    totalMemoryBytes: NonNegativeInt,
    loadAverage1m: Schema.NullOr(NonNegative),
  }),
  totals: ResourceTotals,
  groups: Schema.Array(Schema.Struct({ group: ResourceGroup, ...ResourceTotals.fields })),
  pressure: ResourcePressure,
  observer: Schema.Struct({
    probeElapsedMs: Schema.NullOr(NonNegative),
    probeCpuPercent: Schema.NullOr(NonNegative),
    aggregationCpuMs: Schema.optionalKey(NonNegative),
  }),
  eventLoopP99Ms: Schema.NullOr(NonNegative),
  threads: Schema.optionalKey(Schema.Array(ResourceThreadUsage)),
  recent: Schema.optionalKey(Schema.Array(ResourceSample)),
  activity: Schema.optionalKey(Schema.Array(ResourceActivityRow)),
  server: Schema.optionalKey(
    Schema.Struct({
      heapUsedBytes: NonNegativeInt,
      heapLimitBytes: NonNegativeInt,
      uptimeMs: NonNegativeInt,
      eventLoopUtilization: Schema.NullOr(NonNegative),
      eventLoopP50Ms: Schema.NullOr(NonNegative),
      eventLoopP99Ms: Schema.NullOr(NonNegative),
      eventLoopMaxMs: Schema.NullOr(NonNegative),
      slowRouteTotals: Schema.Array(ServerHealthSlowOperation),
      liveAgentProcesses: NonNegativeInt,
      runningTerminals: NonNegativeInt,
    }),
  ),
  processes: Schema.optionalKey(Schema.Array(ResourceProcess)),
  processTotal: Schema.optionalKey(NonNegativeInt),
  history: Schema.optionalKey(Schema.Array(ResourceSample)),
  stalls: Schema.optionalKey(Schema.Array(ResourceStall)),
});
export type ResourceUsage = typeof ResourceUsage.Type;

export const CaptureCpuProfileInput = Schema.Struct({
  durationSeconds: Schema.Literals([10, 30, 60]),
});
export type CaptureCpuProfileInput = typeof CaptureCpuProfileInput.Type;
export const CpuProfileArtifact = Schema.Struct({
  path: Schema.String,
  bytes: NonNegativeInt,
  createdAt: IsoDateTime,
});
export type CpuProfileArtifact = typeof CpuProfileArtifact.Type;
export const CpuProfileArtifacts = Schema.Array(CpuProfileArtifact);

export const DesktopProcessMetrics = Schema.Struct({
  at: IsoDateTime,
  processes: Schema.Array(
    Schema.Struct({
      pid: NonNegativeInt,
      label: Schema.String,
      cpuPercent: ResourceTotals.fields.cpuPercent,
      residentBytes: ResourceTotals.fields.residentBytes,
    }),
  ),
});
export type DesktopProcessMetrics = typeof DesktopProcessMetrics.Type;
