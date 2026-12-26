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
  /** Signal that ended the probe, when it did not exit on its own. */
  signal?: string | null;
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

interface ParsedRows {
  rows: ProcessRow[];
  complete: boolean;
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
      failure: { kind: "tooLarge", detail: `output exceeds ${MAX_BYTES} bytes` },
    };
  const entries = lines(output);
  if (entries.length > MAX_ROWS)
    return {
      rows,
      complete: false,
      failure: { kind: "tooLarge", detail: `${entries.length} rows exceed ${MAX_ROWS}` },
    };
  for (const entry of entries) {
    const row = parse(entry);
    if (row) rows.push(row);
  }
  // Callers rely on a complete table listing every process (ownership memory,
  // the session reaper, terminal activity, cleanup audits), so one unparsed
  // row makes the table incomplete. The detail says how many, never which.
  const unparsed = entries.length - rows.length;
  const failure: ProcessTableFailure | undefined =
    unparsed > 0
      ? { kind: "parse", detail: `${unparsed} of ${entries.length} rows could not be parsed` }
      : !rows.some((row) => row.pid === selfPid)
        ? { kind: "parse", detail: `the backend's own process was not among ${rows.length} rows` }
        : undefined;
  return { rows, complete: failure === undefined, ...(failure ? { failure } : {}) };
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
      failure: { kind: "tooLarge", detail: `output exceeds ${MAX_BYTES} bytes` },
    };
  if (entries.pop() !== "END") {
    return {
      rows: [],
      complete: false,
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

/** Commands the reader runs; error messages that echo them are shortened to the name. */
export interface ProbeCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * Classifies a rejected probe on its full message and errno code. Runner
 * errors echo the whole command line (about 475 characters for the Windows
 * query); it is shortened to the command name before the detail is bounded.
 */
export function classifyProbeError(
  error: unknown,
  signal?: AbortSignal,
  probe?: ProbeCommand,
): ProcessTableFailure {
  if (signal?.aborted) return { kind: "aborted", detail: "the read was cancelled" };
  const raw = error instanceof Error ? error.message : String(error ?? "unknown error");
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
  const echoed = probe ? [probe.command, ...probe.args].join(" ") : "";
  const message = echoed && probe ? raw.replaceAll(echoed, probe.command) : raw;
  const detail = processFailureDetail(message) || "the probe could not start";
  const text = code + " " + raw;
  if (/ETIMEDOUT|timed out|expired/i.test(text)) return { kind: "timeout", detail };
  if (
    /ENOBUFS|ERR_CHILD_PROCESS_STDIO_MAXBUFFER|output limit|buffer limit|too large|maxBuffer/i.test(
      text,
    )
  )
    return { kind: "tooLarge", detail };
  if (/EACCES|EPERM|not permitted|permission denied/i.test(text))
    return { kind: "permission", detail };
  return { kind: "spawn", detail };
}

/** Thrown inside the reader to report a classified failure. */
class ProcessTableError extends Error {
  constructor(readonly failure: ProcessTableFailure) {
    super(failure.detail);
  }
}

function probeExitFailure(
  probe: Awaited<ReturnType<ProcessProbeRunner>>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): ProcessTableFailure | undefined {
  if (signal?.aborted) return { kind: "aborted", detail: "the read was cancelled" };
  if (probe.timedOut) return { kind: "timeout", detail: `no result within ${timeoutMs} ms` };
  if (probe.code === 0) return undefined;
  const stderr = processFailureDetail(probe.stderr ?? "");
  const ended =
    probe.code === null && probe.signal ? `killed by ${probe.signal}` : `exit code ${probe.code}`;
  return { kind: "exit", detail: processFailureDetail(ended + (stderr ? `: ${stderr}` : "")) };
}

/** One collector per consumer. Linux system constants are resolved once. */
export function createProcessTableReader(runner: ProcessProbeRunner, platform = process.platform) {
  let verifiedPageSize: number | undefined;
  let verifiedTicks: number | undefined;
  return async (signal?: AbortSignal): Promise<ProcessTable> => {
    const started = performance.now();
    let result: Pick<ProcessTable, "rows" | "complete" | "probePid" | "failure"> = {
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
        const getconf = async (name: string): Promise<number> => {
          const probe = await runner("getconf", [name], options).catch((error: unknown) => {
            const failure = classifyProbeError(error, signal, { command: "getconf", args: [name] });
            throw new ProcessTableError({
              ...failure,
              detail: `getconf ${name}: ${failure.detail}`,
            });
          });
          const exit = probeExitFailure(probe, options.timeoutMs, signal);
          if (exit)
            throw new ProcessTableError({ ...exit, detail: `getconf ${name}: ${exit.detail}` });
          const value = Number(probe.stdout.trim());
          if (!validInt(value) || value <= 0)
            throw new ProcessTableError({
              kind: "parse",
              detail: `getconf ${name} printed no number`,
            });
          return value;
        };
        const [pageSize, ticks, entries, stat] = await Promise.all([
          verifiedPageSize ?? getconf("PAGESIZE"),
          verifiedTicks ?? getconf("CLK_TCK"),
          readdir("/proc"),
          readFile("/proc/stat", { encoding: "utf8", signal }),
        ]);
        verifiedPageSize ??= pageSize;
        verifiedTicks ??= ticks;
        const bootSeconds = /^btime (\d+)$/m.exec(stat)?.[1];
        if (!bootSeconds)
          throw new ProcessTableError({ kind: "parse", detail: "/proc/stat has no boot time" });
        const pids = entries.filter((entry) => /^\d+$/.test(entry));
        if (pids.length > MAX_ROWS)
          throw new ProcessTableError({
            kind: "tooLarge",
            detail: `/proc lists more than ${MAX_ROWS} processes`,
          });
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
                // The message names the PID; report only the code.
                throw new ProcessTableError({
                  kind: "spawn",
                  detail: `reading a /proc/<pid>/stat entry failed: ${error.code ?? "unknown error"}`,
                });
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
        const command = windows ? "powershell.exe" : "ps";
        const args = windows
          ? [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              '$ErrorActionPreference="Stop"; ' + windowsProcessQuery,
            ]
          : ["-axo", "pid=,ppid=,rss=,time=,lstart=,comm="];
        const probe = await runner(command, args, options).catch((error: unknown) => {
          throw new ProcessTableError(classifyProbeError(error, signal, { command, args }));
        });
        const probePid = probe.pid === undefined ? {} : { probePid: probe.pid };
        // A cancelled, timed-out or failed probe may have printed a truncated
        // table; none of its rows are used.
        const exit = probeExitFailure(probe, options.timeoutMs, signal);
        if (exit) {
          result = { rows: [], complete: false, failure: exit, ...probePid };
        } else {
          const parsed = windows ? parseWindowsCim(probe.stdout) : parseMacPs(probe.stdout);
          result = { ...parsed, ...probePid };
        }
      }
    } catch (error) {
      // The caller treats failure as a break in observation coverage.
      result = {
        rows: [],
        complete: false,
        failure:
          error instanceof ProcessTableError && !signal?.aborted
            ? error.failure
            : classifyProbeError(error, signal),
      };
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
