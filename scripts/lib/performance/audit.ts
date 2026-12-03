import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { availableParallelism, cpus, release, tmpdir, totalmem } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import {
  attributeTree,
  createProcessTableReader,
  identityKey,
  windowsProcessQuery,
  type ProcessRow,
} from "@t3tools/shared/processResources";
import { killProcessTreeAsync } from "@t3tools/shared/processTree";
import { createWindowsProcessProbe } from "@t3tools/shared/windowsProcessProbe";
import { runProcessProbe } from "./processProbe.ts";

const presets = {
  "test-full": ["bun", "run", "test:full"],
  "git-extended": ["bun", "run", "test:server:git:extended"],
  "web-build": ["bun", "run", "--cwd", "apps/web", "build"],
} as const;

function parseArgs(args: readonly string[]) {
  const separator = args.indexOf("--");
  const options = separator === -1 ? args : args.slice(0, separator);
  const command = separator === -1 ? [] : args.slice(separator + 1);
  const flags = new Map<string, string>();
  let accounting = false;
  for (let index = 0; index < options.length; index++) {
    const arg = options[index]!;
    if (arg === "--accounting") {
      accounting = true;
      continue;
    }
    const match = /^--(workload|label|output)(?:=(.*))?$/.exec(arg);
    const value = match && (match[2] ?? options[++index]);
    if (!match || !value || value.startsWith("--")) throw new Error("Invalid audit option: " + arg);
    flags.set(match[1]!, value);
  }
  const workload = flags.get("workload");
  if (workload && !Object.hasOwn(presets, workload))
    throw new Error("Unknown workload: " + workload);
  if (workload && separator !== -1) throw new Error("Use a workload preset or a command after --");
  const invocation = workload ? presets[workload as keyof typeof presets] : command;
  if (!invocation.length) throw new Error("Specify --workload or pass a command after --");
  const label = flags.get("label") ?? workload ?? "command";
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(label))
    throw new Error("Expected a lowercase slug for --label");
  if (accounting && process.platform === "win32")
    throw new Error("--accounting requires POSIX /usr/bin/time");
  return { invocation, label, workload, output: flags.get("output"), accounting };
}

type ProcessClass = "bun" | "node" | "git" | "vitest" | "tsc" | "esbuild" | "other";
const maxRetainedSamples = 3_600;
const maxRetainedProcessRows = 50_000;

function classify(name: string): ProcessClass {
  const executable = name.toLowerCase().replace(/\.exe$/, "");
  if (executable === "vitest" || /^node \(vitest(?: \d+)?\)$/.test(executable)) return "vitest";
  if (
    executable === "bun" ||
    executable === "node" ||
    executable === "git" ||
    executable === "tsc" ||
    executable === "esbuild"
  )
    return executable;
  return "other";
}

interface ObservedProcess {
  readonly pid: number;
  name: string;
  class: ProcessClass;
  cpuSeconds: number;
  peakResidentBytes: number;
}

export async function runAudit(args: readonly string[], root: string): Promise<number> {
  const options = parseArgs(args);
  const startedAt = new Date().toISOString();
  const output = path.resolve(
    root,
    options.output ??
      ".performance/audit-" + options.label + "-" + startedAt.replaceAll(":", "-") + ".json",
  );
  await mkdir(path.dirname(output), { recursive: true });
  const reportFile = await open(output, "wx", 0o600);
  const windowsProbe =
    process.platform === "win32" ? createWindowsProcessProbe(windowsProcessQuery) : null;
  const readTable = createProcessTableReader(windowsProbe?.run ?? runProcessProbe);
  const observed = new Map<string, ObservedProcess>();
  const previous = new Map<string, { cpuTimeMs: number; class: ProcessClass }>();
  const known = new Set<string>();
  const cpuSecondsByClass: Record<ProcessClass | "unattributed", number> = {
    bun: 0,
    node: 0,
    git: 0,
    vitest: 0,
    tsc: 0,
    esbuild: 0,
    other: 0,
    unattributed: 0,
  };
  let rootIdentity: string | undefined;
  let samplesFailed = 0;
  let samplesAttempted = 0;
  let retainedProcessRows = 0;
  let lastSampleComplete = false;
  let peakProcessCount = 0;
  let peakResidentBytes = 0;
  let interrupted: "SIGINT" | "SIGTERM" | null = null;
  let cleanupIncomplete = false;
  let exitCode = 1;
  let workloadWallMs = 0;
  let accounting: Record<string, unknown> | null = null;
  let workDir: string | undefined;
  let spawnError: string | undefined;
  let stopActive: (() => Promise<void>) | undefined;
  let cleanup: Promise<void> | undefined;
  let escalate: (() => void) | undefined;
  let finalized = false;
  const samples: Array<{
    at: number;
    complete: boolean;
    probeElapsedMs: number;
    processes: Array<ProcessRow & { orphaned: boolean }>;
  }> = [];
  const onSignal = (signal: "SIGINT" | "SIGTERM") => {
    if (finalized) return;
    if (interrupted) {
      escalate?.();
      return;
    }
    interrupted ??= signal;
    cleanup ??= stopActive?.();
  };
  const interrupt = () => onSignal("SIGINT");
  const terminate = () => onSignal("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);

  const launch = async (command: readonly string[], sample: boolean, env: NodeJS.ProcessEnv) => {
    const abort = new AbortController();
    const started = performance.now();
    const child = spawn(command[0]!, command.slice(1), {
      cwd: root,
      env,
      detached: process.platform !== "win32",
      stdio: sample ? "inherit" : ["inherit", "inherit", "pipe"],
    });
    let launcherLive = true;
    let drainUntil = 0;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const ownsPosixGroup = async (pid: number) => {
      if (launcherLive) return true;
      if (known.size === 0) return false;
      const groups = await runProcessProbe("ps", ["-axo", "pid=,pgid="], {
        timeoutMs: 500,
        maxBufferBytes: 512 * 1024,
        env: process.env,
      }).catch(() => null);
      if (groups?.code !== 0) return false;
      const members = new Set(
        groups.stdout.split("\n").flatMap((line) => {
          const [member, group] = line.trim().split(/\s+/).map(Number);
          return member !== undefined && group === pid ? [member] : [];
        }),
      );
      if (members.size === 0) return false;
      const table = await readTable();
      return (
        table.complete &&
        table.rows.some((row) => members.has(row.pid) && known.has(identityKey(row)))
      );
    };
    stopActive = async () => {
      abort.abort();
      let terminationConfirmed = false;
      if (child.pid !== undefined) {
        if (process.platform === "win32") {
          if (launcherLive) {
            const result = await killProcessTreeAsync(child, {
              isGroupLeader: true,
              graceful: false,
            });
            terminationConfirmed = result.terminated && !result.usedFallback;
          }
        } else if (await ownsPosixGroup(child.pid)) {
          const pid = child.pid;
          const signalGroup = (signal: NodeJS.Signals) => {
            try {
              process.kill(-pid, signal);
              return true;
            } catch {
              return false;
            }
          };
          let forceRequested = false;
          escalate = () => {
            forceRequested = true;
            if (launcherLive) signalGroup("SIGKILL");
          };
          terminationConfirmed = signalGroup("SIGTERM");
          await delay(300);
          escalate = undefined;
          if (await ownsPosixGroup(pid)) {
            if (!forceRequested || !launcherLive) signalGroup("SIGKILL");
            await delay(50);
          }
        }
      }
      const verification = await readTable();
      cleanupIncomplete ||=
        !verification.complete ||
        (!terminationConfirmed && known.size === 0) ||
        verification.rows.some((row) => known.has(identityKey(row)));
    };
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      stderr = (stderr + chunk.toString("utf8")).slice(-16384);
    });
    const exited = new Promise<number>((resolve) => {
      child.once("error", (error) => {
        spawnError = error.message;
        launcherLive = false;
        abort.abort();
        resolve(1);
      });
      child.once("exit", (code, signal) => {
        launcherLive = false;
        if (sample && known.size > 0 && !interrupted) {
          drainUntil = performance.now() + 3_000;
          drainTimer = setTimeout(() => abort.abort(), 3_000);
        } else abort.abort();
        resolve(code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1));
      });
    });
    if (interrupted) cleanup ??= stopActive();
    const sampling = (async () => {
      if (!sample || child.pid === undefined) return;
      while (!abort.signal.aborted && (launcherLive || performance.now() < drainUntil)) {
        const before = performance.now();
        const table = await readTable(abort.signal);
        if (abort.signal.aborted) break;
        samplesAttempted++;
        lastSampleComplete = table.complete;
        const processes: (typeof samples)[number]["processes"] = [];
        if (table.complete) {
          const rootRow = launcherLive
            ? table.rows.find((row) => row.pid === child.pid)
            : undefined;
          if (rootRow && rootIdentity === undefined) rootIdentity = identityKey(rootRow);
          const attached = attributeTree(
            table.rows,
            new Map<number, boolean>(
              rootRow && identityKey(rootRow) === rootIdentity ? [[rootRow.pid, false]] : [],
            ),
          );
          const orphanRoots = new Map<number, boolean>();
          for (const row of table.rows) {
            if (!attached.has(row.pid) && known.has(identityKey(row)))
              orphanRoots.set(row.pid, true);
          }
          const owners = attributeTree(table.rows, new Map([...orphanRoots, ...attached]));
          const managed = table.rows.filter((row) => owners.has(row.pid));
          known.clear();
          const current = new Map<string, { cpuTimeMs: number; class: ProcessClass }>();
          let resident = 0;
          for (const row of managed) {
            const key = identityKey(row);
            known.add(key);
            const processClass = classify(row.name);
            current.set(key, { cpuTimeMs: row.cpuTimeMs, class: processClass });
            const prior = previous.get(key);
            const stats = observed.get(key) ?? {
              pid: row.pid,
              name: row.name,
              class: processClass,
              cpuSeconds: 0,
              peakResidentBytes: 0,
            };
            if (prior !== undefined && prior.cpuTimeMs <= row.cpuTimeMs) {
              const seconds = (row.cpuTimeMs - prior.cpuTimeMs) / 1_000;
              stats.cpuSeconds += seconds;
              cpuSecondsByClass[prior.class === processClass ? processClass : "unattributed"] +=
                seconds;
            }
            stats.name = row.name;
            stats.class = processClass;
            stats.peakResidentBytes = Math.max(stats.peakResidentBytes, row.rssBytes);
            observed.set(key, stats);
            resident += row.rssBytes;
            processes.push({ ...row, orphaned: owners.get(row.pid) === true });
          }
          previous.clear();
          for (const [key, cpu] of current) previous.set(key, cpu);
          peakProcessCount = Math.max(peakProcessCount, processes.length);
          peakResidentBytes = Math.max(peakResidentBytes, resident);
        } else {
          samplesFailed++;
          previous.clear();
        }
        if (
          samples.length === samplesAttempted - 1 &&
          samples.length < maxRetainedSamples &&
          retainedProcessRows + processes.length <= maxRetainedProcessRows
        ) {
          retainedProcessRows += processes.length;
          samples.push({
            at: table.at,
            complete: table.complete,
            probeElapsedMs: table.probeElapsedMs,
            processes,
          });
        }
        if (!launcherLive && table.complete && known.size === 0) break;
        await delay(Math.max(0, 1000 - (performance.now() - before)), undefined, {
          signal: abort.signal,
        }).catch(() => undefined);
      }
    })();
    const code = await exited;
    const wallMs = performance.now() - started;
    await sampling;
    clearTimeout(drainTimer);
    await cleanup;
    if (sample && !interrupted && known.size > 0) cleanupIncomplete = true;
    // The time utility writes its accounting to stderr as it exits.
    if (child.stderr && !child.stderr.readableEnded) {
      await Promise.race([
        new Promise<void>((resolve) => child.stderr!.once("end", resolve)),
        delay(500),
      ]);
      child.stderr.destroy();
    }
    stopActive = undefined;
    return { code, wallMs, stderr };
  };

  try {
    workDir = await mkdtemp(path.join(tmpdir(), "f5-perf-audit-"));
    const stageFile = path.join(workDir, "stages.ndjson");
    const env = { ...process.env };
    delete env.F5_PERF_STAGE_EVENTS;
    if (options.workload === "test-full") env.F5_PERF_STAGE_EVENTS = stageFile;
    const version = (file: string, args: string[]) =>
      spawnSync(file, args, {
        cwd: root,
        encoding: "utf8",
        timeout: 2000,
        maxBuffer: 16384,
      }).stdout?.trim() || null;
    const commit = version("git", ["rev-parse", "HEAD"]);
    const runtimeVersions = {
      node: version("node", ["--version"]),
      bun: version("bun", ["--version"]),
      git: version("git", ["--version"]),
    };
    if (!interrupted) {
      const run = await launch(options.invocation, true, env);
      exitCode = run.code;
      workloadWallMs = run.wallMs;
    }
    if (options.accounting && !interrupted && !spawnError) {
      delete env.F5_PERF_STAGE_EVENTS;
      const run = await launch(["/usr/bin/time", "-p", ...options.invocation], false, {
        ...env,
        LC_ALL: "C",
      });
      const timing = /(?:^|\n)real\s+([\d.]+)\s*\nuser\s+([\d.]+)\s*\nsys\s+([\d.]+)\s*$/.exec(
        run.stderr,
      );
      accounting = {
        scope: "workload plus waited-for descendants",
        exitCode: run.code,
        wallMs: run.wallMs,
        cpuSeconds: timing ? Number(timing[2]) + Number(timing[3]) : null,
      };
    }
    const stageEvents = await readFile(stageFile, "utf8").then(
      (text) =>
        text
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown),
      () => [],
    );
    // Signals received after this point belong to report I/O, not the workload.
    finalized = true;
    if (interrupted) exitCode = interrupted === "SIGINT" ? 130 : 143;
    const entries = [...observed.values()];
    const hasCompleteSample = samplesAttempted > samplesFailed;
    await reportFile.writeFile(
      JSON.stringify(
        {
          version: 1,
          startedAt,
          command: options.invocation,
          label: options.label,
          commit,
          host: {
            os: process.platform,
            release: release(),
            arch: process.arch,
            logicalCpus: cpus().length,
            availableParallelism: availableParallelism(),
            totalMemoryBytes: totalmem(),
          },
          runtimeVersions,
          workloadConfig: {
            preset: options.workload ?? null,
            cadenceMs: 1000,
            ci: process.env.CI ?? null,
            vitestMaxWorkers: process.env.VITEST_MAX_WORKERS ?? null,
            f5TestMaxWorkers: process.env.F5_TEST_MAX_WORKERS ?? null,
          },
          wallMs: workloadWallMs,
          exitCode,
          interrupted,
          cleanupIncomplete,
          spawnError,
          peakResidentBytes: hasCompleteSample ? peakResidentBytes : null,
          residentIsEstimate: true,
          peakProcessCount: hasCompleteSample ? peakProcessCount : null,
          observedCpuSecondsByClass: hasCompleteSample ? cpuSecondsByClass : null,
          rankingStatus: "unverified for processes that finish between samples",
          topByCpu: entries.toSorted((a, b) => b.cpuSeconds - a.cpuSeconds).slice(0, 15),
          topByPeakResident: entries
            .toSorted((a, b) => b.peakResidentBytes - a.peakResidentBytes)
            .slice(0, 15),
          coverage: {
            postLauncherDrainLimitMs: 3_000,
            identitiesRemainingAtEnd: !interrupted && lastSampleComplete ? known.size : null,
            samplesAttempted,
            samplesFailed,
            rawSamplesOmitted: samplesAttempted - samples.length,
            maxRetainedSamples,
            maxRetainedProcessRows,
            gaps: samples.filter((entry) => !entry.complete).map((entry) => entry.at),
          },
          accounting,
          samples,
          stageEvents,
        },
        null,
        2,
      ) + "\n",
    );
    console.log("Audit report: " + output);
    return exitCode;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    windowsProbe?.close();
    await reportFile.close();
    if (workDir) await rm(workDir, { recursive: true, force: true });
  }
}
