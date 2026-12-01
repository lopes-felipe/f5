import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
  readonly startId: string;
  readonly startedAt: number;
  readonly rssBytes: number;
  readonly cpuTimeMs: number;
}

export type ProcessTableFailureKind =
  | "spawn"
  | "exit"
  | "timeout"
  | "parse"
  | "tooLarge"
  | "aborted"
  | "permission";

/** Why a table is incomplete. `detail` never contains process rows. */
export interface ProcessTableFailure {
  readonly kind: ProcessTableFailureKind;
  readonly detail: string;
}

export interface ProcessTable {
  readonly rows: readonly ProcessRow[];
  readonly complete: boolean;
  readonly at: number;
  readonly probeElapsedMs: number;
  readonly probePid?: number;
  readonly failure?: ProcessTableFailure;
  /** Rows the probe printed that could not be parsed (tolerated up to a bound). */
  readonly skippedRows?: number;
}

export interface ProcessProbeOptions {
  readonly timeoutMs: number;
  readonly maxBufferBytes: number;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
}

export type ProcessProbeRunner = (
  command: string,
  args: string[],
  options: ProcessProbeOptions,
) => Promise<{
  stdout: string;
  code: number | null;
  pid?: number;
  /** Optional diagnostics; a runner that resolves non-zero exits should pass them. */
  stderr?: string;
  timedOut?: boolean;
}>;

const MAX_ROWS = 8_192;
const MAX_BYTES = 4 * 1024 * 1024;
const lines = (output: string) => output.trim().split(/\r?\n/).filter(Boolean);
const validInt = (value: number) => Number.isSafeInteger(value) && value >= 0;
const psMonths = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const executableName = (value: string) =>
  path.posix
    .basename(value.trim().replaceAll("\\", "/"))
    .replace(/[\x00-\x1f\x7f]/g, "")
    .slice(0, 64);

export const identityKey = (row: ProcessRow) => row.pid + ":" + row.startId;

function processRow(
  pid: number,
  ppid: number,
  resident: number,
  cpu: number,
  startedAt: number,
  startId: string,
  command: string,
): ProcessRow | null {
  const name = executableName(command) || "(unknown)";
  return pid > 0 &&
    [pid, ppid, resident, startedAt].every(validInt) &&
    Number.isFinite(cpu) &&
    cpu >= 0
    ? { pid, ppid, name, rssBytes: resident, cpuTimeMs: cpu, startedAt, startId }
    : null;
}

function parsePsCpu(value: string): number {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value);
  if (!match) return NaN;
  return (
    ((Number(match[1] ?? 0) * 24 + Number(match[2] ?? 0)) * 3_600 +
      Number(match[3]) * 60 +
      Number(match[4])) *
    1_000
  );
}

/** One-line, bounded, control-character-free text for logs and the UI. */
export function processFailureDetail(value: string, maxLength = 200): string {
  return value
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

/** Unparsed rows a table may skip and still count as complete: 1% of rows, at least one. */
export const toleratedSkippedRows = (rowCount: number) => Math.max(1, Math.floor(rowCount / 100));

interface ParsedRows {
  rows: ProcessRow[];
  complete: boolean;
  skippedRows: number;
  failure?: ProcessTableFailure;
}

function parseRows(
  output: string,
  parse: (line: string) => ProcessRow | null,
  selfPid: number,
): ParsedRows {
  const rows: ProcessRow[] = [];
  if (Buffer.byteLength(output) > MAX_BYTES)
    return {
      rows,
      complete: false,
      skippedRows: 0,
      failure: { kind: "tooLarge", detail: `output exceeds ${MAX_BYTES} bytes` },
    };
  const entries = lines(output);
  if (entries.length > MAX_ROWS)
    return {
      rows,
      complete: false,
      skippedRows: 0,
      failure: { kind: "tooLarge", detail: `${entries.length} rows exceed ${MAX_ROWS}` },
    };
  for (const entry of entries) {
    const row = parse(entry);
    if (row) rows.push(row);
  }
  const skippedRows = entries.length - rows.length;
  // A process name or start time `ps` prints in an unexpected shape loses
  // only that process; the table stays usable for everything else.
  const failure: ProcessTableFailure | undefined = !rows.some((row) => row.pid === selfPid)
    ? {
        kind: "parse",
        detail: `the backend's own process was not among ${rows.length} parsed rows (${skippedRows} unparsed)`,
      }
    : skippedRows > toleratedSkippedRows(entries.length)
      ? { kind: "parse", detail: `${skippedRows} of ${entries.length} rows could not be parsed` }
      : undefined;
  return { rows, complete: failure === undefined, skippedRows, ...(failure ? { failure } : {}) };
}

export function parseMacPs(output: string, selfPid = process.pid) {
  return parseRows(
    output,
    (line) => {
      const match =
        /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d+)\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})(?:\s+(.*))?$/.exec(
          line,
        );
      if (!match) return null;
      const month = psMonths.indexOf(match[5]!);
      const day = Number(match[6]);
      const year = Number(match[10]);
      const hour = Number(match[7]);
      const minute = Number(match[8]);
      const second = Number(match[9]);
      const startedAt = Date.UTC(year, month, day, hour, minute, second);
      if (
        month < 0 ||
        new Date(startedAt).getUTCMonth() !== month ||
        hour > 23 ||
        minute > 59 ||
        second > 59
      )
        return null;
      return processRow(
        Number(match[1]),
        Number(match[2]),
        Number(match[3]) * 1024,
        parsePsCpu(match[4]!),
        startedAt,
        String(startedAt),
        match[11] ?? "",
      );
    },
    selfPid,
  );
}

export function parseLinuxStat(text: string, pageSize: number, ticks: number, bootMs: number) {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 1 || close <= open) return null;
  const fields = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  if (fields.length < 22 || fields[0] === "Z" || fields[0] === "X") return null;
  const startedAt = bootMs + Math.floor((Number(fields[19]) * 1000) / ticks);
  return processRow(
    Number(text.slice(0, open)),
    Number(fields[1]),
    Number(fields[21]) * pageSize,
    ((Number(fields[11]) + Number(fields[12])) * 1000) / ticks,
    startedAt,
    bootMs + "/" + fields[19],
    text.slice(open + 1, close),
  );
}

export function parseWindowsCim(output: string, selfPid = process.pid): ParsedRows {
  const entries = lines(output);
  if (Buffer.byteLength(output) > MAX_BYTES)
    return {
      rows: [],
      complete: false,
      skippedRows: 0,
      failure: { kind: "tooLarge", detail: `output exceeds ${MAX_BYTES} bytes` },
    };
  if (entries.pop() !== "END") {
    return {
      rows: [],
      complete: false,
      skippedRows: 0,
      failure: { kind: "parse", detail: "the process query output ended early" },
    };
  }
  return parseRows(
    entries.join("\n"),
    (line) => {
      const [pid, ppid, name, rss, user, kernel, start, ...extra] = line.split("|");
      if (
        extra.length ||
        ![pid, ppid, rss, user, kernel, start].every((value) => /^\d+$/.test(value ?? ""))
      ) {
        return null;
      }
      const cpu = Number(BigInt(user!) + BigInt(kernel!)) / 10_000;
      return processRow(Number(pid), Number(ppid), Number(rss), cpu, Number(start), start!, name!);
    },
    selfPid,
  );
}

export const windowsProcessQuery = String.raw`Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize,UserModeTime,KernelModeTime,CreationDate | ForEach-Object {
  if ($_.ProcessId -gt 0 -and $_.CreationDate) {
    $start = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()
    "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)|$($_.WorkingSetSize)|$($_.UserModeTime)|$($_.KernelModeTime)|$start"
  }
}
'END'`;

function classifyProbeError(error: unknown, signal?: AbortSignal): ProcessTableFailure {
  const message = processFailureDetail(
    error instanceof Error ? error.message : String(error ?? "unknown error"),
  );
  if (signal?.aborted) return { kind: "aborted", detail: "the read was cancelled" };
  if (/timed out|expired/i.test(message)) return { kind: "timeout", detail: message };
  if (/output limit|too large|maxBuffer|exceed/i.test(message))
    return { kind: "tooLarge", detail: message };
  if (/EACCES|EPERM|not permitted|permission denied/i.test(message))
    return { kind: "permission", detail: message };
  return { kind: "spawn", detail: message || "the probe could not start" };
}

/** One collector per consumer. Linux system constants are resolved once. */
export function createProcessTableReader(runner: ProcessProbeRunner, platform = process.platform) {
  let verifiedPageSize: number | undefined;
  let verifiedTicks: number | undefined;
  return async (signal?: AbortSignal): Promise<ProcessTable> => {
    const started = performance.now();
    let result: Pick<ProcessTable, "rows" | "complete" | "probePid" | "failure" | "skippedRows"> = {
      rows: [],
      complete: false,
    };
    const options = {
      timeoutMs: platform === "win32" ? 5000 : 2000,
      maxBufferBytes: MAX_BYTES,
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      signal,
    };
    try {
      if (platform === "linux") {
        const getconf = async (name: string) => {
          const probe = await runner("getconf", [name], options).catch(() => null);
          const value = Number(probe?.stdout.trim());
          return !signal?.aborted && probe?.code === 0 && validInt(value) && value > 0
            ? value
            : undefined;
        };
        const [pageSize, ticks, entries, stat] = await Promise.all([
          verifiedPageSize ?? getconf("PAGESIZE"),
          verifiedTicks ?? getconf("CLK_TCK"),
          readdir("/proc"),
          readFile("/proc/stat", { encoding: "utf8", signal }),
        ]);
        verifiedPageSize ??= pageSize;
        verifiedTicks ??= ticks;
        if (pageSize === undefined || ticks === undefined)
          throw new Error("Missing Linux process units");
        const bootSeconds = /^btime (\d+)$/m.exec(stat)?.[1];
        if (!bootSeconds) throw new Error("Missing Linux boot time");
        const pids = entries.filter((entry) => /^\d+$/.test(entry));
        if (pids.length > MAX_ROWS) throw new Error("Process table too large");
        const rows: ProcessRow[] = [];
        let inaccessible = false;
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(16, pids.length) }, async () => {
            while (!signal?.aborted && next < pids.length) {
              const pid = pids[next++]!;
              const stat = await readFile("/proc/" + pid + "/stat", {
                encoding: "utf8",
                signal,
              }).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT" || error.code === "ESRCH") return "";
                if (error.code === "EACCES" || error.code === "EPERM") {
                  inaccessible = true;
                  return "";
                }
                throw error;
              });
              const row = parseLinuxStat(stat, pageSize, ticks, Number(bootSeconds) * 1_000);
              if (row) rows.push(row);
            }
          }),
        );
        const failure: ProcessTableFailure | undefined = signal?.aborted
          ? { kind: "aborted", detail: "the read was cancelled" }
          : inaccessible
            ? { kind: "permission", detail: "some /proc/<pid>/stat entries were not readable" }
            : !rows.some((row) => row.pid === process.pid)
              ? { kind: "parse", detail: "the backend's own process was not in /proc" }
              : undefined;
        result = { rows, complete: failure === undefined, ...(failure ? { failure } : {}) };
      } else {
        const windows = platform === "win32";
        const probe = await runner(
          windows ? "powershell.exe" : "ps",
          windows
            ? [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                '$ErrorActionPreference="Stop"; ' + windowsProcessQuery,
              ]
            : ["-axo", "pid=,ppid=,rss=,time=,lstart=,comm="],
          options,
        );
        const parsed = windows ? parseWindowsCim(probe.stdout) : parseMacPs(probe.stdout);
        const stderr = processFailureDetail(probe.stderr ?? "");
        const failure: ProcessTableFailure | undefined = signal?.aborted
          ? { kind: "aborted", detail: "the read was cancelled" }
          : probe.timedOut
            ? { kind: "timeout", detail: `no result within ${options.timeoutMs} ms` }
            : probe.code !== 0
              ? {
                  kind: "exit",
                  detail: processFailureDetail(
                    `exit code ${probe.code ?? "null"}${stderr ? `: ${stderr}` : ""}`,
                  ),
                }
              : parsed.failure;
        result = {
          rows: parsed.rows,
          complete: failure === undefined,
          skippedRows: parsed.skippedRows,
          ...(failure ? { failure } : {}),
          ...(probe.pid === undefined ? {} : { probePid: probe.pid }),
        };
      }
    } catch (error) {
      // The caller treats failure as a break in observation coverage.
      result = { rows: [], complete: false, failure: classifyProbeError(error, signal) };
    }
    return { ...result, at: Date.now(), probeElapsedMs: performance.now() - started };
  };
}

export function cpuPercentBetween(
  previous: ReadonlyMap<string, number>,
  rows: readonly ProcessRow[],
  elapsedMs: number,
): Map<string, number> {
  const result = new Map<string, number>();
  if (elapsedMs <= 0) return result;
  for (const row of rows) {
    const key = identityKey(row);
    const before = previous.get(key);
    if (before !== undefined && row.cpuTimeMs >= before) {
      result.set(key, ((row.cpuTimeMs - before) * 100) / elapsedMs);
    }
  }
  return result;
}

export function attributeTree<T>(
  rows: readonly ProcessRow[],
  roots: ReadonlyMap<number, T>,
): Map<number, T> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const parent = byPid.get(row.ppid);
    if (row.pid === row.ppid || (parent && parent.startedAt > row.startedAt)) continue;
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row);
    else children.set(row.ppid, [row]);
  }
  const attributed = new Map(roots);
  const pending = [...roots.keys()];
  for (let index = 0; index < pending.length; index++) {
    const pid = pending[index]!;
    const owner = attributed.get(pid)!;
    for (const child of children.get(pid) ?? []) {
      if (attributed.has(child.pid)) continue;
      attributed.set(child.pid, owner);
      pending.push(child.pid);
    }
  }
  return attributed;
}

export function descendantsOf(rows: readonly ProcessRow[], pid: number): Set<number> {
  return new Set(attributeTree(rows, new Map([[pid, true]])).keys());
}
