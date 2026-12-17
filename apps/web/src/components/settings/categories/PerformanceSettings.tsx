import type {
  CpuProfileArtifact,
  DesktopProcessMetrics,
  ResourceActivityRow,
  ResourceProcess,
  ResourceSample,
  ResourceTotals,
  ResourceUsage,
} from "@t3tools/contracts";
import { formatByteSize } from "@t3tools/shared/byteSize";
import { useSettingsPanelActive } from "../settingsPanelActive";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useDocumentVisible, useResourceView } from "../../../lib/serverReactQuery";
import { useNow } from "../../../lib/nowTicker";
import { ensureNativeApi } from "../../../nativeApi";
import { useServerCapability } from "../../../protocolState";
import { useThreadSummaries } from "../../../threadSelectors";
import { Button } from "../../ui/button";
import { Switch } from "../../ui/switch";
import { SettingsCard, SettingsRow } from "../SettingsCard";
import { useSettings, useUpdateSettings } from "../../../hooks/useSettings";
import { pickSettings } from "../../../hooks/settingsSelection";

const selectPerformanceSettings = pickSettings([
  "agentIdleStopMinutes",
  "agentMemoryStopGiB",
  "agentProcessPriority",
  "resourceHistoryLogging",
]);

const cpu = (value: number | null | undefined) => (value == null ? "n/a" : value.toFixed(1) + "%");
const bytes = (value: number | null | undefined) => (value == null ? "n/a" : formatByteSize(value));
const delay = (value: number | null | undefined) =>
  value == null ? "n/a" : Math.round(value) + " ms";
const groupLabels = {
  server: "Server",
  agent: "Agents",
  terminal: "Terminals",
  tool: "Tools",
  other: "Other",
};
const pressureLabels = { cpu: "CPU", eventLoop: "event loop", memory: "resident memory" };
const EMPTY_POINTS: readonly ResourceSample[] = [];
const TABLE_CLASS =
  "w-full text-left text-ui [&_th]:pr-4 [&_th]:py-1 [&_th]:font-medium [&_td]:pr-4 [&_td]:py-1.5 [&_td]:border-t [&_td]:border-border";

function TotalsCells({ value }: { value: ResourceTotals }) {
  return (
    <>
      <td>{cpu(value.cpuPercent)}</td>
      <td>{bytes(value.residentBytes)}</td>
      <td>{value.processCount}</td>
    </>
  );
}

function Stats({ values }: { values: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-ui sm:flex sm:flex-wrap">
      {values.map(([name, value]) => (
        <div key={name}>
          <dt className="text-muted-foreground">{name}</dt>
          <dd className="font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ResourceChart({
  points,
  range,
  field,
  gapMs,
}: {
  points: readonly ResourceSample[];
  range: number;
  field: "cpuPercent" | "residentBytes";
  gapMs: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const label = field === "cpuPercent" ? "CPU usage" : "Resident memory";
  const format = field === "cpuPercent" ? cpu : bytes;
  const latest = points.at(-1);
  const end = latest ? Date.parse(latest.at) : Date.now();
  const limit = end - range;
  const visible = points.filter((point) => Date.parse(point.at) >= limit);
  const values = visible.flatMap((point) =>
    point.gap || point[field] === null ? [] : [point[field]],
  );
  const peak = values.length ? Math.max(...values) : null;
  const maximum = Math.max(1, peak ?? 0);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!ctx || !canvas) return;
    const { width, height } = canvas;
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = getComputedStyle(canvas).color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    let previous: number | null = null;
    for (const point of visible) {
      const at = Date.parse(point.at);
      const value = point[field];
      if (value === null || point.gap) {
        previous = null;
        continue;
      }
      const x = (width - 8) * ((at - limit) / range) + 4;
      const y = (height - 10) * (1 - value / maximum) + 5;
      if (point.breakBefore || previous === null || at - previous > gapMs) {
        ctx.moveTo(x - 1, y);
        ctx.lineTo(x + 1, y);
      } else ctx.lineTo(x, y);
      previous = at;
    }
    ctx.stroke();
  });
  return (
    <figure className="min-w-0 rounded-lg border border-border px-3 py-2">
      <figcaption className="flex justify-between gap-2 text-ui">
        <span>{label}</span>
        <span className="text-muted-foreground">Peak {format(peak)}</span>
      </figcaption>
      <canvas
        className="mt-1 h-20 w-full text-primary"
        width={640}
        height={100}
        ref={ref}
        role="img"
        aria-label={label + " over the last " + (range === 300_000 ? "five minutes" : "hour")}
      />
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>{latest ? new Date(limit).toLocaleTimeString() : "Waiting for samples"}</span>
        <span>{latest ? new Date(end).toLocaleTimeString() : ""}</span>
      </div>
    </figure>
  );
}

function DesktopOverview({ metrics }: { metrics: DesktopProcessMetrics | undefined }) {
  const rows = metrics?.processes ?? [];
  const sum = (key: "cpuPercent" | "residentBytes") => {
    const values = rows.flatMap((row) => (row[key] === null ? [] : [row[key]]));
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  };
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <h3 className="text-sm font-medium">F5 app (all windows)</h3>
      {window.desktopBridge?.getProcessMetrics ? (
        <>
          <Stats
            values={[
              ["CPU", cpu(sum("cpuPercent"))],
              ["Resident", bytes(sum("residentBytes"))],
              ["Processes", metrics ? rows.length : "n/a"],
            ]}
          />
          {rows.length ? (
            <details className="text-ui text-muted-foreground">
              <summary>App processes</summary>
              <table className={TABLE_CLASS}>
                <thead>
                  <tr>
                    <th>Process</th>
                    <th>CPU</th>
                    <th>Resident</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.pid}>
                      <td>{row.label}</td>
                      <td>{cpu(row.cpuPercent)}</td>
                      <td>{bytes(row.residentBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          ) : null}
        </>
      ) : (
        <p className="text-ui text-muted-foreground">
          App process metrics require the F5 desktop app.
        </p>
      )}
    </div>
  );
}

function ThreadUsage({ rows }: { rows: NonNullable<ResourceUsage["threads"]> }) {
  const threads = useThreadSummaries();
  const titles = new Map(threads.map((thread) => [thread.id, thread.title]));
  return rows.length ? (
    <div className="overflow-x-auto">
      <table className={TABLE_CLASS}>
        <thead>
          <tr>
            <th>Thread</th>
            <th>Owner</th>
            <th>CPU</th>
            <th>Resident</th>
            <th>Processes</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.threadId}>
              <td className="max-w-64 truncate" title={titles.get(row.threadId)}>
                {titles.has(row.threadId) ? (
                  <Link
                    className="text-primary underline-offset-2 hover:underline"
                    to="/$threadId"
                    params={{ threadId: row.threadId }}
                  >
                    {titles.get(row.threadId)}
                  </Link>
                ) : (
                  "Thread no longer listed"
                )}
              </td>
              <td>{row.ownerLabel ?? "n/a"}</td>
              <TotalsCells value={row} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <p className="text-ui text-muted-foreground">No active processes attributed to threads.</p>
  );
}

function flattenProcesses(rows: readonly ResourceProcess[]) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const children = new Map<number, ResourceProcess[]>();
  for (const row of rows) {
    const siblings = children.get(row.parentPid);
    if (siblings) siblings.push(row);
    else children.set(row.parentPid, [row]);
  }
  const flattened: Array<{ row: ResourceProcess; depth: number }> = [];
  const seen = new Set<number>();
  const visit = (row: ResourceProcess, depth: number) => {
    if (seen.has(row.pid)) return;
    seen.add(row.pid);
    flattened.push({ row, depth });
    for (const child of children.get(row.pid) ?? []) {
      if (child.group === row.group && child.threadId === row.threadId) visit(child, depth + 1);
    }
  };
  for (const row of rows) {
    const parent = byPid.get(row.parentPid);
    if (!parent || parent.group !== row.group || parent.threadId !== row.threadId) visit(row, 0);
  }
  for (const row of rows) visit(row, 0);
  return flattened;
}

function ProcessRows({ usage }: { usage: ResourceUsage | undefined }) {
  const [all, setAll] = useState(false);
  const ordered = flattenProcesses(usage?.processes ?? []);
  return (
    <>
      <div className="overflow-x-auto">
        <table className={TABLE_CLASS}>
          <thead>
            <tr>
              <th>Process</th>
              <th>PID</th>
              <th>Owner</th>
              <th>CPU</th>
              <th>Resident</th>
            </tr>
          </thead>
          <tbody>
            {ordered.slice(0, all ? 500 : 100).map(({ row, depth }) => (
              <tr key={row.pid}>
                <td style={{ paddingInlineStart: Math.min(depth, 8) * 12 }}>
                  {row.name}{" "}
                  {row.orphaned ? (
                    <span className="ml-1 rounded border border-border px-1 text-xs text-muted-foreground">
                      Parent exited
                    </span>
                  ) : null}
                </td>
                <td>{row.pid}</td>
                <td>{row.ownerLabel ?? groupLabels[row.group]}</td>
                <td>{cpu(row.cpuPercent)}</td>
                <td>{bytes(row.residentBytes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!usage ? (
        <p className="mt-2 text-ui text-muted-foreground">Waiting for process data.</p>
      ) : null}
      {ordered.length > 100 ? (
        <Button className="mt-2" size="xs" variant="outline" onClick={() => setAll(!all)}>
          {all ? "Show first 100" : "Show all (" + ordered.length + ")"}
        </Button>
      ) : null}
      {(usage?.processTotal ?? 0) > ordered.length ? (
        <p className="mt-2 text-ui text-muted-foreground">Showing up to 500 processes.</p>
      ) : null}
    </>
  );
}

function ActivityRows({ rows }: { rows: readonly ResourceActivityRow[] }) {
  const [sort, setSort] = useState<"key" | "count" | "totalMs">("count");
  const [ascending, setAscending] = useState(false);
  const ordered = rows.toSorted(
    (a, b) =>
      (ascending ? 1 : -1) *
      (sort === "key" ? a.key.localeCompare(b.key) : (a[sort] ?? -1) - (b[sort] ?? -1)),
  );
  const header = (label: string, field: typeof sort) => (
    <th aria-sort={sort === field ? (ascending ? "ascending" : "descending") : "none"}>
      <button
        className="hover:underline"
        onClick={() => {
          setAscending(field === sort ? !ascending : field === "key");
          setSort(field);
        }}
      >
        {label}
      </button>
    </th>
  );
  return rows.length ? (
    <div className="overflow-x-auto">
      <table className={TABLE_CLASS}>
        <thead>
          <tr>
            {header("Activity", "key")}
            {header("Count", "count")}
            {header("Total time", "totalMs")}
            <th>Interval</th>
          </tr>
        </thead>
        <tbody>
          {ordered.map((row) => (
            <tr key={row.key}>
              <td>{row.key}</td>
              <td>
                {row.count.toLocaleString()}{" "}
                {row.bytes === undefined ? "" : "· " + bytes(row.bytes)}
              </td>
              <td>{delay(row.totalMs)}</td>
              <td>{(row.intervalMs / 1000).toFixed(1)} s</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <p className="text-ui text-muted-foreground">Waiting for an activity interval.</p>
  );
}

function ResourceControls({ canSetMemoryStop }: { canSetMemoryStop: boolean }) {
  const settings = useSettings(selectPerformanceSettings);
  const { updateSettings } = useUpdateSettings();
  const choices = (values: readonly number[], value: number | null) =>
    value !== null && !values.includes(value) ? [...values, value].sort((a, b) => a - b) : values;
  const inputClass = "rounded-md border border-border bg-background px-2 py-1 text-ui";
  return (
    <SettingsCard
      title="Resource limits"
      description="Agent process priority, idle and memory stops, and resource history."
      searchTarget="performance.controls"
    >
      <SettingsRow
        title="Run agents at lower priority"
        description="Applies to agent processes started after this setting changes."
        control={
          <Switch
            aria-label="Run agents at lower priority"
            checked={settings.agentProcessPriority === "below-normal"}
            onCheckedChange={(checked) =>
              updateSettings({ agentProcessPriority: checked ? "below-normal" : "normal" })
            }
          />
        }
      />
      <SettingsRow
        title="Stop idle agent sessions after"
        description="An idle session resumes when you send another message."
        control={
          <select
            className={inputClass}
            aria-label="Stop idle agent sessions after"
            value={settings.agentIdleStopMinutes ?? ""}
            onChange={(event) =>
              updateSettings({
                agentIdleStopMinutes: event.target.value ? Number(event.target.value) : null,
              })
            }
          >
            {choices([10, 30, 60, 120], settings.agentIdleStopMinutes).map((value) => (
              <option key={value} value={value}>
                {value} min
              </option>
            ))}
            <option value="">Never</option>
          </select>
        }
      />
      <SettingsRow
        title="Also stop idle agent sessions when agents use more resident memory than"
        description={
          canSetMemoryStop
            ? "F5 can stop an idle session when managed agent processes exceed this limit."
            : "A complete process sample is required to set a limit. You can clear a saved limit."
        }
        control={
          <select
            className={inputClass}
            aria-label="Agent memory stop limit"
            disabled={!canSetMemoryStop && settings.agentMemoryStopGiB === null}
            value={settings.agentMemoryStopGiB ?? ""}
            onChange={(event) => {
              const value = event.target.value;
              if (!value || canSetMemoryStop) {
                updateSettings({ agentMemoryStopGiB: value ? Number(value) : null });
              }
            }}
          >
            <option value="">Off</option>
            {choices([4, 8, 16], settings.agentMemoryStopGiB).map((value) => (
              <option key={value} value={value} disabled={!canSetMemoryStop}>
                {value} GiB
              </option>
            ))}
          </select>
        }
      />
      <SettingsRow
        title="Keep resource history"
        description="Write a rolling resource summary to this profile’s local logs."
        control={
          <Switch
            aria-label="Keep resource history"
            checked={settings.resourceHistoryLogging}
            onCheckedChange={(checked) => updateSettings({ resourceHistoryLogging: checked })}
          />
        }
      />
    </SettingsCard>
  );
}

function Diagnose({ enabled }: { enabled: boolean }) {
  const supported = useServerCapability("cpu-profile");
  const [duration, setDuration] = useState<10 | 30 | 60>(10);
  const [artifactStatus, setArtifactStatus] = useState<string>();
  const artifacts = useQuery({
    queryKey: ["server", "profiles", "cpu"],
    queryFn: () => ensureNativeApi().server.listProfileArtifacts?.() ?? Promise.resolve([]),
    enabled: supported && enabled,
    refetchOnWindowFocus: false,
  });
  const record = useMutation({
    mutationFn: async () => {
      const profile = await ensureNativeApi().server.captureCpuProfile?.({
        durationSeconds: duration,
      });
      if (!profile) throw new Error("CPU profiling is unavailable.");
      return profile;
    },
    onSuccess: () => void artifacts.refetch(),
  });
  const openArtifact = async (artifact: CpuProfileArtifact) => {
    try {
      if (window.desktopBridge?.revealFile) await window.desktopBridge.revealFile(artifact.path);
      else await navigator.clipboard.writeText(artifact.path);
      setArtifactStatus(
        window.desktopBridge?.revealFile ? "Opened profile location." : "Profile path copied.",
      );
    } catch {
      setArtifactStatus("Could not open or copy the profile path.");
    }
  };
  return (
    <SettingsCard title="Diagnose" searchTarget="performance.diagnose">
      {supported ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="CPU profile duration"
              className="rounded-md border border-border bg-background p-1.5 text-ui"
              value={duration}
              onChange={(event) => setDuration(Number(event.target.value) as typeof duration)}
              disabled={record.isPending}
            >
              <option value={10}>10 seconds</option>
              <option value={30}>30 seconds</option>
              <option value={60}>60 seconds</option>
            </select>
            <Button
              size="sm"
              variant="outline"
              onClick={() => record.mutate()}
              disabled={record.isPending}
            >
              {record.isPending ? "Recording…" : "Record CPU profile"}
            </Button>
          </div>
          {record.error ? (
            <p className="mt-2 text-ui text-destructive" role="alert">
              {record.error.message}
            </p>
          ) : null}
          {(artifacts.data ?? []).map((artifact) => (
            <SettingsRow
              key={artifact.path}
              title={new Date(artifact.createdAt).toLocaleString()}
              description={bytes(artifact.bytes)}
              control={
                <Button size="xs" variant="outline" onClick={() => void openArtifact(artifact)}>
                  {window.desktopBridge?.revealFile ? "Reveal" : "Copy path"}
                </Button>
              }
            />
          ))}
          {artifactStatus ? (
            <p className="mt-2 text-ui text-muted-foreground" role="status">
              {artifactStatus}
            </p>
          ) : null}
        </>
      ) : (
        <p className="text-ui text-muted-foreground">
          CPU profiling requires a supported Node backend.
        </p>
      )}
      <p className="mt-3 text-ui text-muted-foreground">
        Run <code>f5 perf report</code> to summarize local resource history. Operators can capture
        heap snapshots using SIGUSR2 with local diagnostics enabled.
      </p>
    </SettingsCard>
  );
}

export function makePerformanceReport(
  live: ResourceUsage,
  history: ResourceUsage | undefined,
  desktop: DesktopProcessMetrics | undefined,
) {
  return {
    version: "f5-performance-report/v1",
    sampledAt: live.sampledAt,
    coverage: live.coverage,
    available: live.available,
    // Only the failure kind: the displayed reason can quote probe stderr,
    // which may name paths or PIDs.
    unavailableKind: live.unavailableKind ?? null,
    stale: live.stale,
    totals: live.totals,
    groups: live.groups,
    pressure: live.pressure,
    recent: live.recent,
    history: history?.history,
    stalls: history?.stalls,
    activity: live.activity,
    threads: live.threads?.map(({ cpuPercent, residentBytes, processCount }, index) => ({
      label: "Thread " + (index + 1),
      cpuPercent,
      residentBytes,
      processCount,
    })),
    // Labels are Electron process types and service names (Main, Window, GPU,
    // Utility · Network Service), never window titles or URLs.
    desktop: desktop?.processes.map(({ label, cpuPercent, residentBytes }) => ({
      label,
      cpuPercent,
      residentBytes,
    })),
  };
}

function downloadReport(report: ReturnType<typeof makePerformanceReport>) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
  );
  const download = document.createElement("a");
  download.href = url;
  download.download = "f5-performance-report.json";
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ResourcePerformance() {
  const visible = useDocumentVisible();
  const [paused, setPaused] = useState(false);
  const [processesOpen, setProcessesOpen] = useState(false);
  const [hour, setHour] = useState(false);
  const enabled = visible && !paused;
  const watched = useResourceView("live", enabled);
  const live = watched.data;
  const { data: historical } = useResourceView("history", enabled);
  const { data: processes } = useResourceView("processes", enabled && processesOpen);
  const history =
    live?.backendIncarnation === historical?.backendIncarnation ? historical : undefined;
  const processUsage =
    live?.backendIncarnation === processes?.backendIncarnation ? processes : undefined;
  const [desktop, setDesktop] = useState<DesktopProcessMetrics>();
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!enabled || !bridge?.getProcessMetrics) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const data = await bridge.getProcessMetrics!();
        if (active) setDesktop(data);
      } catch {
        if (active) setDesktop(undefined);
      } finally {
        if (active) timer = setTimeout(() => void poll(), 2_000);
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [enabled]);

  const points = (hour ? history?.history : live?.recent) ?? EMPTY_POINTS;
  const range = hour ? 3_600_000 : 300_000;
  const selfOnly = live?.coverage === "self-only";
  const status = !watched.connected
    ? "Disconnected from the server."
    : watched.failed
      ? "Resource samples could not be loaded."
      : live?.stale
        ? "Stale process data · " + (live.unavailableReason ?? "Waiting for another sample.")
        : selfOnly
          ? "Server only · descendant process measurement is unavailable on Windows."
          : !live?.sampledAt
            ? "Warming up · waiting for the first sample."
            : live.coverage === "partial"
              ? "Partial coverage · " + (live.unavailableReason ?? "Some processes are missing.")
              : live.totals.cpuPercent === null
                ? "Warming up · CPU needs two samples."
                : null;
  return (
    <>
      <SettingsCard
        title="Resource overview"
        searchTarget="performance.overview"
        actions={
          <>
            <Button variant="outline" size="xs" onClick={() => setPaused(!paused)}>
              {paused ? "Resume" : "Pause"}
            </Button>
            <Button
              variant="outline"
              size="xs"
              disabled={!live}
              onClick={() => live && downloadReport(makePerformanceReport(live, history, desktop))}
            >
              Download report
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium">This profile’s server and agents</h3>
              {live ? (
                <span
                  className="rounded-full border border-border px-2 py-0.5 text-xs"
                  data-pressure={live.pressure.level}
                >
                  {live.pressure.level === "ok"
                    ? "Normal pressure"
                    : (live.pressure.level === "high" ? "High pressure" : "Elevated pressure") +
                      " · " +
                      live.pressure.reasons.map((reason) => pressureLabels[reason]).join(", ")}
                </span>
              ) : null}
            </div>
            <Stats
              values={[
                ["CPU", cpu(live?.totals.cpuPercent)],
                ["Resident", bytes(live?.totals.residentBytes)],
                ["Processes", live?.sampledAt ? live.totals.processCount : "n/a"],
                ["Event loop p99", delay(live?.eventLoopP99Ms)],
              ]}
            />
            {status ? (
              <p className="text-ui text-muted-foreground" role="status">
                {status}
              </p>
            ) : null}
            {live?.sampledAt ? (
              <p className="text-xs text-muted-foreground">
                {paused ? "Paused · " : ""}Sampled {new Date(live.sampledAt).toLocaleTimeString()} ·{" "}
                {watched.receivedAt !== undefined ? (
                  <SampleReceiptAge receivedAt={watched.receivedAt} ticking={visible} />
                ) : null}
                {live.observer.probeElapsedMs === null
                  ? ""
                  : " Probe " + delay(live.observer.probeElapsedMs) + "."}
                {live.observer.probeCpuPercent == null
                  ? ""
                  : " Probe CPU " + cpu(live.observer.probeCpuPercent) + "."}
                {live.observer.aggregationCpuMs === undefined
                  ? ""
                  : " Aggregation CPU " + live.observer.aggregationCpuMs.toFixed(2) + " ms."}
              </p>
            ) : null}
          </div>
          <DesktopOverview metrics={desktop} />
          <div className="flex gap-2" aria-label="Chart range">
            <Button size="xs" variant="outline" aria-pressed={!hour} onClick={() => setHour(false)}>
              5 min
            </Button>
            <Button size="xs" variant="outline" aria-pressed={hour} onClick={() => setHour(true)}>
              1 h
            </Button>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            <ResourceChart
              field="cpuPercent"
              points={points}
              range={range}
              gapMs={hour ? (selfOnly ? 90_000 : 28_000) : selfOnly ? 9_000 : 3_500}
            />
            <ResourceChart
              field="residentBytes"
              points={points}
              range={range}
              gapMs={hour ? (selfOnly ? 90_000 : 28_000) : selfOnly ? 9_000 : 3_500}
            />
          </div>
          <p className="text-ui text-muted-foreground">
            100% CPU is one core. Resident memory is an estimate that counts shared pages in each
            process. Processes shorter than a sample interval can be missed. The activity counters
            track Git commands separately.
          </p>
        </div>
      </SettingsCard>
      <SettingsCard title="Where it goes" searchTarget="performance.groups">
        <table className={TABLE_CLASS}>
          <thead>
            <tr>
              <th>Group</th>
              <th>CPU</th>
              <th>Resident</th>
              <th>Processes</th>
            </tr>
          </thead>
          <tbody>
            {live?.groups.map((row) => (
              <tr key={row.group}>
                <td>{groupLabels[row.group]}</td>
                <TotalsCells value={row} />
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-ui text-muted-foreground">
          Git commands, last window ·{" "}
          {history?.activity?.find((row) => row.key === "git")?.count ?? "n/a"}
        </p>
      </SettingsCard>
      <SettingsCard title="Threads" searchTarget="performance.threads">
        <ThreadUsage rows={live?.threads ?? []} />
      </SettingsCard>
      <SettingsCard
        title="Processes"
        searchTarget="performance.processes"
        actions={
          <Button
            size="xs"
            variant="outline"
            aria-expanded={processesOpen}
            onClick={() => setProcessesOpen(!processesOpen)}
          >
            {processesOpen ? "Collapse" : "Expand"}
          </Button>
        }
      >
        {processesOpen ? <ProcessRows usage={processUsage} /> : null}
      </SettingsCard>
      <SettingsCard title="Activity" searchTarget="performance.activity">
        <ActivityRows rows={live?.activity ?? []} />
      </SettingsCard>
      {/* Slow requests and event loop delays are on the Health tab. */}
      {live?.server ? (
        <SettingsCard title="Server process">
          <div className="space-y-3">
            <Stats
              values={[
                ["Runtime", live.runtime === "bun" ? "Bun" : "Node"],
                [
                  "Heap",
                  bytes(live.server.heapUsedBytes) + " / " + bytes(live.server.heapLimitBytes),
                ],
                [
                  "Event loop utilization",
                  cpu(
                    live.server.eventLoopUtilization == null
                      ? null
                      : 100 * live.server.eventLoopUtilization,
                  ),
                ],
                ["Typical delay", delay(live.server.eventLoopP50Ms)],
                ["Worst delay", delay(live.server.eventLoopMaxMs)],
                ["Agent processes", live.server.liveAgentProcesses],
                ["Running terminals", live.server.runningTerminals],
              ]}
            />
            {history?.stalls?.length ? (
              <details className="text-ui">
                <summary>Recent event loop stalls ({history.stalls.length})</summary>
                <ul>
                  {history.stalls.toReversed().map((stall) => (
                    <li key={stall.at}>
                      {new Date(stall.at).toLocaleString()} · {delay(stall.maxMs)}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
        </SettingsCard>
      ) : null}
      <Diagnose enabled={enabled} />
    </>
  );
}

function SampleReceiptAge({ receivedAt, ticking }: { receivedAt: number; ticking: boolean }) {
  const age = Math.max(0, Math.floor((useNow(ticking) - receivedAt) / 1000));
  return <>Received {age} s ago.</>;
}

export function PerformanceSettings() {
  const supported = useServerCapability("resource-usage");
  return supported ? (
    <ResourcePerformance />
  ) : (
    <p className="text-ui text-muted-foreground">
      This F5 server does not report resource usage. Update F5 to see it.
    </p>
  );
}

/**
 * Agent resource limits; shown on the Agents page. A complete process sample (from the
 * 30-second summary, not the live view) is needed before a memory stop can be set.
 */
export function ResourceLimitsSettings() {
  const supported = useServerCapability("resource-usage");
  const controls = useServerCapability("resource-controls");
  const visible = useDocumentVisible();
  const panelActive = useSettingsPanelActive();
  // The live view opens a watch, which starts the server's sampler. The summary never does,
  // so on a server with no history logging and no memory stop it would wait forever and the
  // memory stop could never be enabled. Only while this page is on screen: it stays mounted
  // when the user switches pages.
  const { data: live } = useResourceView("live", supported && controls && visible && panelActive);
  if (!supported || !controls) return null;
  return (
    <ResourceControls
      canSetMemoryStop={live?.coverage === "full" && live.available && !live.stale}
    />
  );
}
