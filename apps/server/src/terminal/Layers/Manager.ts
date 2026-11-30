import { registerShutdown, ServerShutdown } from "../../shutdown.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { writeFileStringAtomically } from "../../atomicWrite.ts";
import { createHash, randomUUID } from "node:crypto";
import { killProcessTreeAsync } from "@t3tools/shared/processTree";
import { PROJECT_SCRIPT_ENV_NAMES } from "@t3tools/shared/projectScripts";
import { BoundedTerminalHistory, TERMINAL_HISTORY_MAX_BYTES } from "../BoundedTerminalHistory";
import { neutralizeInheritedHistory, readTerminalHistory } from "../historyPersistence";
import { readTerminalProcessTable, type TerminalProcessTable } from "../processTable";
import { registerProcessOwner } from "../../resources/processOwners.ts";
import {
  ProcessTableSampler,
  supportsResourceProcessTable,
} from "../../resources/processTableSampler.ts";
import { githubTerminalStartup } from "../../git/githubShellStartup";
import { buildAccountExecutionEnvironment } from "../../providerProcessEnv";
import { withBrowserOpenThreadToken } from "../../browser/BrowserOpenThreadToken";
import type { ServerConfigShape } from "../../config";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_TERMINAL_ID,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalWriteInput,
  ThreadId,
  type TerminalEvent,
  type TerminalSessionSnapshot,
} from "@t3tools/contracts";
import { Effect, Encoding, Layer, Option, Schema } from "effect";

import { createLogger } from "../../logger";
import {
  increment,
  terminalRestartsTotal,
  terminalSnapshotsTotal,
  terminalStateChangesTotal,
  terminalSessionsTotal,
} from "../../observability/Metrics.ts";
import {
  PtyAdapter,
  PtyAdapterShape,
  PtySpawnError,
  type PtyExitEvent,
  type PtyProcess,
} from "../Services/PTY";
import { ServerConfig } from "../../config";
import { resolveExecutable } from "../../spawn/resolveCommand.ts";
import {
  terminalOwnerKey,
  ShellCandidate,
  TerminalError,
  TerminalManager,
  TerminalManagerShape,
  TerminalSessionState,
  type TerminalSessionSummary,
  TerminalStartInput,
} from "../Services/Manager";

const DEFAULT_HISTORY_LINE_LIMIT = 5_000;
// Busy terminals write their whole retained history each flush; batching keeps
// that bounded while close and restart still flush the latest output.
const DEFAULT_PERSIST_DEBOUNCE_MS = 250;
const DEFAULT_SUBPROCESS_POLL_INTERVAL_MS = 2_000;
const DEFAULT_PROCESS_KILL_GRACE_MS = 1_000;
const DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS = 128;
const DEFAULT_OPEN_COLS = 120;
const DEFAULT_OPEN_ROWS = 30;
const MULTIPLEXER_ENV_NAMES = new Set([
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
]);
const TERMINAL_ENV_BLOCKLIST = new Set([
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  ...MULTIPLEXER_ENV_NAMES,
]);

const decodeTerminalOpenInput = Schema.decodeUnknownSync(TerminalOpenInput);
const decodeTerminalRestartInput = Schema.decodeUnknownSync(TerminalRestartInput);
const decodeTerminalWriteInput = Schema.decodeUnknownSync(TerminalWriteInput);
const decodeTerminalResizeInput = Schema.decodeUnknownSync(TerminalResizeInput);
const decodeTerminalClearInput = Schema.decodeUnknownSync(TerminalClearInput);
const decodeTerminalCloseInput = Schema.decodeUnknownSync(TerminalCloseInput);

let cachedDefaultWindowsShell: Promise<string> | undefined;

export async function resolveDefaultWindowsShell(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const pwsh = await resolveExecutable("pwsh.exe", environment, { platform: "win32" });
  if (pwsh) return pwsh;

  const systemRoot = environment.SystemRoot ?? environment.SYSTEMROOT ?? "C:\\Windows";
  const windowsPowerShell = path.win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  if (
    await fs.promises.access(windowsPowerShell).then(
      () => true,
      () => false,
    )
  )
    return windowsPowerShell;

  return (
    (await resolveExecutable("powershell.exe", environment, { platform: "win32" })) ??
    environment.ComSpec ??
    environment.COMSPEC ??
    "cmd.exe"
  );
}

function defaultShellResolver(): string | Promise<string> {
  if (process.platform === "win32") {
    cachedDefaultWindowsShell ??= resolveDefaultWindowsShell();
    return cachedDefaultWindowsShell;
  }
  return process.env.SHELL ?? "bash";
}

function normalizeShellCommand(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  if (process.platform === "win32") {
    return trimmed;
  }

  const firstToken = trimmed.split(/\s+/g)[0]?.trim();
  if (!firstToken) return null;
  return firstToken.replace(/^['"]|['"]$/g, "");
}

function shellCandidateFromCommand(command: string | null): ShellCandidate | null {
  if (!command || command.length === 0) return null;
  const shellName = path.basename(command).toLowerCase();
  if (process.platform !== "win32" && shellName === "zsh") {
    return { shell: command, args: ["-o", "nopromptsp"] };
  }
  // Login shells load ~/.bash_profile, matching macOS terminal startup.
  if (process.platform === "darwin" && shellName === "bash") {
    return { shell: command, args: ["-l"] };
  }
  return { shell: command };
}

function formatShellCandidate(candidate: ShellCandidate): string {
  if (!candidate.args || candidate.args.length === 0) return candidate.shell;
  return `${candidate.shell} ${candidate.args.join(" ")}`;
}

function uniqueShellCandidates(candidates: Array<ShellCandidate | null>): ShellCandidate[] {
  const seen = new Set<string>();
  const ordered: ShellCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = formatShellCandidate(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(candidate);
  }
  return ordered;
}

async function resolveShellCandidates(
  shellResolver: () => string | Promise<string>,
): Promise<ShellCandidate[]> {
  const requested = shellCandidateFromCommand(normalizeShellCommand(await shellResolver()));

  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
    return uniqueShellCandidates([
      requested,
      shellCandidateFromCommand(await resolveExecutable("pwsh.exe", process.env)),
      shellCandidateFromCommand(
        path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ),
      shellCandidateFromCommand("powershell.exe"),
      shellCandidateFromCommand(process.env.ComSpec ?? process.env.COMSPEC ?? null),
      shellCandidateFromCommand("cmd.exe"),
    ]);
  }

  return uniqueShellCandidates([
    requested,
    shellCandidateFromCommand(normalizeShellCommand(process.env.SHELL)),
    shellCandidateFromCommand("/bin/zsh"),
    shellCandidateFromCommand("/bin/bash"),
    shellCandidateFromCommand("/bin/sh"),
    shellCandidateFromCommand("zsh"),
    shellCandidateFromCommand("bash"),
    shellCandidateFromCommand("sh"),
  ]);
}

function isRetryableShellSpawnError(error: unknown): boolean {
  return Schema.is(PtySpawnError)(error) && error.reason === "notFound";
}

function legacySafeThreadId(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function toSafeThreadId(threadId: string): string {
  return `terminal_${Encoding.encodeBase64Url(threadId)}`;
}

const MAX_FILE_NAME_BYTES = 255;
function hashHistoryId(id: string): string {
  return createHash("sha256").update(id).digest("base64url");
}

// "~" is outside both the base64url alphabet and legacySafeThreadId's output.
function hashedThreadPart(threadId: string): string {
  return `terminal_sha256~${hashHistoryId(threadId)}`;
}

function hasLegacyHistoryPath(threadId: string): boolean {
  const legacyId = legacySafeThreadId(threadId);
  // Legacy names starting with "terminal_" can alias current history filenames.
  // Compare case-insensitively to also exclude filesystem aliases.
  return (
    !legacyId.toLowerCase().startsWith("terminal_") &&
    Buffer.byteLength(`${legacyId}.log`) <= MAX_FILE_NAME_BYTES
  );
}

function toSessionKey(threadId: string, terminalId: string): string {
  return `${terminalOwnerKey({ kind: "thread", threadId })}\u0000${terminalId}`;
}

const EXCLUDED_F5_SERVER_ENV_KEYS = new Set<string>([
  "F5_AUTH_TOKEN",
  "F5_MODE",
  "F5_PORT",
  "F5_HOST",
  "F5_NO_BROWSER",
  "F5_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
  "F5_STATE_DIR",
  "F5_HOME",
  "F5_LOG_WS_EVENTS",
  "F5_LOG_THREAD_OPEN_TIMINGS",
  "F5_LOG_PROJECTION_TIMINGS",
]);

function shouldExcludeTerminalEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  if (
    /^F5_(?:LAUNCHER_|UPDATE_|STANDALONE(?:_DIR)?$|INSTALL_ROOT$)/.test(normalizedKey) ||
    EXCLUDED_F5_SERVER_ENV_KEYS.has(normalizedKey) ||
    normalizedKey.startsWith("T3CODE_")
  ) {
    return true;
  }
  if (normalizedKey.startsWith("VITE_")) {
    return true;
  }
  return TERMINAL_ENV_BLOCKLIST.has(normalizedKey);
}

function createTerminalSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeEnv?: Record<string, string> | null,
): NodeJS.ProcessEnv {
  const spawnEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
    spawnEnv[key] = value;
  }
  if (runtimeEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      spawnEnv[key] = value;
    }
  }
  // Both terminal clients support 24-bit color; preserve explicit overrides.
  if (!spawnEnv.COLORTERM) spawnEnv.COLORTERM = "truecolor";
  disableFishTerminalQueries(spawnEnv);
  return spawnEnv;
}

/**
 * fish 4.1+ can wait 10s at startup for a DA1 reply before a renderer attaches.
 * Skip the query unless the user or provider already chose `query-term` or `no-query-term`.
 */
export function disableFishTerminalQueries(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): void {
  const key =
    platform === "win32"
      ? (Object.keys(env).find((candidate) => candidate.toLowerCase() === "fish_features") ??
        "fish_features")
      : "fish_features";
  const features = env[key];
  if (features?.includes("query-term")) return;
  env[key] = features ? `${features},no-query-term` : "no-query-term";
}

function explicitTerminalRuntimeEnvOf(
  runtimeEnv: Record<string, string> | null,
): Record<string, string> | null {
  if (!runtimeEnv) return null;
  return Object.fromEntries(
    Object.entries(runtimeEnv).filter(
      ([key]) =>
        PROJECT_SCRIPT_ENV_NAMES.some((name) => name === key.toUpperCase()) ||
        MULTIPLEXER_ENV_NAMES.has(key.toUpperCase()),
    ),
  );
}

function normalizedRuntimeEnv(
  env: Record<string, string> | undefined,
): Record<string, string> | null {
  if (!env) return null;
  const entries = Object.entries(env);
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)));
}

function recordTerminalMetric(effect: Effect.Effect<void>): void {
  try {
    Effect.runSync(effect);
  } catch {
    return;
  }
}

interface TerminalManagerEvents {
  event: [event: TerminalEvent];
}

interface TerminalManagerOptions {
  accountConfig?: ServerConfigShape;
  logsDir?: string;
  historyLineLimit?: number;
  ptyAdapter: PtyAdapterShape;
  shellResolver?: () => string | Promise<string>;
  processTableReader?: () => Promise<TerminalProcessTable>;
  activityTableReader?: (maxAgeMs: number) => Promise<TerminalProcessTable | null>;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  maxRetainedInactiveSessions?: number;
  writeHistory?: (filePath: string, history: string) => Promise<void>;
}

export class TerminalManagerRuntime extends EventEmitter<TerminalManagerEvents> {
  private readonly epoch = randomUUID();
  private closing = false;
  private disposal: Promise<void> | undefined;
  private readonly evicting = new Set<string>();
  private readonly writeHistory: (filePath: string, history: string) => Promise<void>;
  private nextGeneration = 0;
  private readonly revisions = new Map<string, { generation: number; revision: number }>();
  private readonly sessions = new Map<string, TerminalSessionState>();
  private readonly accountConfig: ServerConfigShape | undefined;
  private readonly inputRevisions = new WeakMap<TerminalSessionState, number>();
  private readonly logsDir: string;
  private readonly historyLineLimit: number;
  private readonly ptyAdapter: PtyAdapterShape;
  private readonly shellResolver: () => string | Promise<string>;
  private readonly persistQueues = new Map<string, Promise<void>>();
  private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingPersistHistory = new Map<string, BoundedTerminalHistory>();
  private readonly threadLocks = new Map<string, Promise<void>>();
  private readonly persistDebounceMs: number;
  private processTableReadFailed = false;
  private readonly processTableReader: () => Promise<TerminalProcessTable>;
  private readonly activityTableReader:
    | NonNullable<TerminalManagerOptions["activityTableReader"]>
    | undefined;
  private readonly subprocessPollIntervalMs: number;
  private readonly processKillGraceMs: number;
  private readonly maxRetainedInactiveSessions: number;
  private subprocessPollTimer: ReturnType<typeof setInterval> | null = null;
  private subprocessPollInFlight = false;
  private readonly sourceStops = new WeakMap<PtyProcess, Promise<void>>();
  private readonly killEscalationTimers = new Map<PtyProcess, ReturnType<typeof setTimeout>>();
  private readonly logger = createLogger("terminal");

  constructor(options: TerminalManagerOptions) {
    super();
    this.accountConfig = options.accountConfig;
    this.writeHistory =
      options.writeHistory ??
      ((filePath, contents) =>
        Effect.runPromise(
          // Live scrollback flushes frequently and can use the OS writeback schedule.
          writeFileStringAtomically({ filePath, contents, durable: false }).pipe(
            Effect.provide(NodeServices.layer),
          ),
        ));
    this.logsDir = options.logsDir ?? path.resolve(process.cwd(), ".logs", "terminals");
    this.historyLineLimit = options.historyLineLimit ?? DEFAULT_HISTORY_LINE_LIMIT;
    this.ptyAdapter = options.ptyAdapter;
    this.shellResolver = options.shellResolver ?? defaultShellResolver;
    this.persistDebounceMs = DEFAULT_PERSIST_DEBOUNCE_MS;
    this.processTableReader = options.processTableReader ?? readTerminalProcessTable;
    this.activityTableReader = options.activityTableReader;
    this.subprocessPollIntervalMs =
      options.subprocessPollIntervalMs ?? DEFAULT_SUBPROCESS_POLL_INTERVAL_MS;
    this.processKillGraceMs = options.processKillGraceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS;
    this.maxRetainedInactiveSessions =
      options.maxRetainedInactiveSessions ?? DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS;
    fs.mkdirSync(this.logsDir, { recursive: true });
  }

  async open(raw: TerminalOpenInput): Promise<TerminalSessionSnapshot> {
    const input = decodeTerminalOpenInput(raw);
    return this.runWithThreadLock(input.threadId, async () => {
      await this.assertValidCwd(input.cwd);

      const sessionKey = toSessionKey(input.threadId, input.terminalId);
      const existing = this.sessions.get(sessionKey);
      if (!existing) {
        await this.flushPersistQueue(input.threadId, input.terminalId);
        const inherited = await this.readHistory(input.threadId, input.terminalId);
        // The previous shell is gone; reset the terminal modes its history leaves on.
        const neutralized = neutralizeInheritedHistory(
          inherited.value(),
          this.historyLineLimit,
          TERMINAL_HISTORY_MAX_BYTES,
        );
        let history = inherited;
        if (neutralized !== inherited.value()) {
          history = new BoundedTerminalHistory(this.historyLineLimit);
          history.append(neutralized);
        }
        // Restored bytes belong to a dead process, never to the new shell's parser state.
        history.finish();
        const cols = input.cols ?? DEFAULT_OPEN_COLS;
        const rows = input.rows ?? DEFAULT_OPEN_ROWS;
        const session: TerminalSessionState = {
          threadId: input.threadId,
          terminalId: input.terminalId,
          cwd: input.cwd,
          status: "starting",
          pid: null,
          history,
          exitCode: null,
          exitSignal: null,
          updatedAt: new Date().toISOString(),
          cols,
          rows,
          process: null,
          unsubscribeData: null,
          unsubscribeExit: null,
          hasRunningSubprocess: false,
          runtimeEnv: normalizedRuntimeEnv(input.env),
          stopOnSettle: input.stopOnSettle ?? false,
        };
        this.sessions.set(sessionKey, session);
        this.evictInactiveSessionsIfNeeded();
        await this.startSession(session, { ...input, cols, rows }, "started");
        return this.snapshot(session, input.maxHistoryBytes);
      }

      if (input.stopOnSettle !== undefined) existing.stopOnSettle = input.stopOnSettle;
      const nextRuntimeEnv = normalizedRuntimeEnv(input.env);
      const currentRuntimeEnv = existing.runtimeEnv;
      const targetCols = input.cols ?? existing.cols;
      const targetRows = input.rows ?? existing.rows;
      const runtimeEnvChanged =
        JSON.stringify(currentRuntimeEnv) !== JSON.stringify(nextRuntimeEnv);

      if (existing.cwd !== input.cwd || runtimeEnvChanged) {
        await this.stopProcess(existing);
        existing.cwd = input.cwd;
        existing.runtimeEnv = nextRuntimeEnv;
        existing.history.clear();
        this.emitEvent({
          type: "cleared",
          threadId: existing.threadId,
          terminalId: existing.terminalId,
          createdAt: new Date().toISOString(),
        });
        await this.persistHistory(existing.threadId, existing.terminalId, existing.history.value());
      } else if (existing.status === "exited" || existing.status === "error") {
        existing.runtimeEnv = nextRuntimeEnv;
        existing.history.clear();
        this.emitEvent({
          type: "cleared",
          threadId: existing.threadId,
          terminalId: existing.terminalId,
          createdAt: new Date().toISOString(),
        });
        await this.persistHistory(existing.threadId, existing.terminalId, existing.history.value());
      } else if (currentRuntimeEnv !== nextRuntimeEnv) {
        existing.runtimeEnv = nextRuntimeEnv;
      }

      if (!existing.process) {
        await this.startSession(
          existing,
          { ...input, cols: targetCols, rows: targetRows },
          "started",
        );
        return this.snapshot(existing, input.maxHistoryBytes);
      }

      if (existing.cols !== targetCols || existing.rows !== targetRows) {
        existing.cols = targetCols;
        existing.rows = targetRows;
        existing.process.resize(targetCols, targetRows);
        existing.updatedAt = new Date().toISOString();
        this.emitEvent({
          type: "resized",
          threadId: existing.threadId,
          terminalId: existing.terminalId,
          createdAt: existing.updatedAt,
          cols: targetCols,
          rows: targetRows,
        });
      }

      return this.snapshot(existing, input.maxHistoryBytes);
    });
  }

  async write(raw: TerminalWriteInput): Promise<void> {
    const input = decodeTerminalWriteInput(raw);
    const session = this.requireSession(input.threadId, input.terminalId);
    if (!session.process || session.status !== "running") {
      if (session.status === "exited") {
        return;
      }
      throw new Error(
        `Terminal is not running for thread: ${input.threadId}, terminal: ${input.terminalId}`,
      );
    }
    this.inputRevisions.set(session, (this.inputRevisions.get(session) ?? 0) + 1);
    session.process.write(input.data);
  }

  async resize(raw: TerminalResizeInput): Promise<void> {
    const input = decodeTerminalResizeInput(raw);
    const session = this.requireSession(input.threadId, input.terminalId);
    if (!session.process || session.status !== "running") {
      throw new Error(
        `Terminal is not running for thread: ${input.threadId}, terminal: ${input.terminalId}`,
      );
    }
    session.cols = input.cols;
    session.rows = input.rows;
    session.updatedAt = new Date().toISOString();
    session.process.resize(input.cols, input.rows);
    this.emitEvent({
      type: "resized",
      threadId: input.threadId,
      terminalId: input.terminalId,
      createdAt: session.updatedAt,
      cols: input.cols,
      rows: input.rows,
    });
  }

  async clear(raw: TerminalClearInput): Promise<void> {
    const input = decodeTerminalClearInput(raw);
    await this.runWithThreadLock(input.threadId, async () => {
      const session = this.requireSession(input.threadId, input.terminalId);
      session.history.clear();
      session.updatedAt = new Date().toISOString();
      this.emitEvent({
        type: "cleared",
        threadId: input.threadId,
        terminalId: input.terminalId,
        createdAt: new Date().toISOString(),
      });
      await this.persistHistory(input.threadId, input.terminalId, session.history.value());
    });
  }

  async restart(raw: TerminalRestartInput): Promise<TerminalSessionSnapshot> {
    const input = decodeTerminalRestartInput(raw);
    return this.runWithThreadLock(input.threadId, async () => {
      await this.assertValidCwd(input.cwd);

      const sessionKey = toSessionKey(input.threadId, input.terminalId);
      let session = this.sessions.get(sessionKey);
      if (!session) {
        const cols = input.cols ?? DEFAULT_OPEN_COLS;
        const rows = input.rows ?? DEFAULT_OPEN_ROWS;
        session = {
          threadId: input.threadId,
          terminalId: input.terminalId,
          cwd: input.cwd,
          status: "starting",
          pid: null,
          history: new BoundedTerminalHistory(this.historyLineLimit),
          exitCode: null,
          exitSignal: null,
          updatedAt: new Date().toISOString(),
          cols,
          rows,
          process: null,
          unsubscribeData: null,
          unsubscribeExit: null,
          hasRunningSubprocess: false,
          runtimeEnv: normalizedRuntimeEnv(input.env),
          stopOnSettle: false,
        };
        this.sessions.set(sessionKey, session);
        this.evictInactiveSessionsIfNeeded();
      } else {
        await this.stopProcess(session);
        session.cwd = input.cwd;
        session.runtimeEnv = normalizedRuntimeEnv(input.env);
      }

      const cols = input.cols ?? session.cols;
      const rows = input.rows ?? session.rows;

      session.history.clear();
      this.emitEvent({
        type: "cleared",
        threadId: input.threadId,
        terminalId: input.terminalId,
        createdAt: new Date().toISOString(),
      });
      await this.persistHistory(input.threadId, input.terminalId, session.history.value());
      await this.startSession(session, { ...input, cols, rows }, "restarted");
      return this.snapshot(session);
    });
  }

  async close(raw: TerminalCloseInput): Promise<void> {
    const input = decodeTerminalCloseInput(raw);
    await this.runWithThreadLock(input.threadId, async () => {
      if (input.terminalId) {
        await this.closeSession(input.threadId, input.terminalId, input.deleteHistory === true);
        return;
      }

      const threadSessions = this.sessionsForThread(input.threadId);
      for (const session of threadSessions) {
        await this.stopProcess(session);
        this.sessions.delete(toSessionKey(session.threadId, session.terminalId));
        this.revisions.delete(toSessionKey(session.threadId, session.terminalId));
      }
      await Promise.all(
        threadSessions.map((session) =>
          this.flushPersistQueue(session.threadId, session.terminalId),
        ),
      );

      if (input.deleteHistory) {
        await this.deleteAllHistoryForThread(input.threadId);
      }
      this.updateSubprocessPollingState();
    });
  }

  async closeOnSettleForThread(threadId: string): Promise<void> {
    await this.runWithThreadLock(threadId, async () => {
      for (const session of this.sessionsForThread(threadId)) {
        if (session.stopOnSettle) await this.closeSession(threadId, session.terminalId, false);
      }
    });
    await this.closeIdleForThread(threadId);
  }

  async closeIdleForThread(threadId: string): Promise<void> {
    await this.runWithThreadLock(threadId, async () => {
      const captured = this.sessionsForThread(threadId).map((session) => ({
        session,
        pid: session.pid,
        revision: this.inputRevisions.get(session) ?? 0,
      }));
      if (!captured.length) return;
      // Probe failure leaves every session intact. A cached activity bit cannot prove idle.
      const table = await this.processTableReader();
      for (const { session, pid, revision } of captured) {
        if (
          this.sessions.get(toSessionKey(threadId, session.terminalId)) !== session ||
          session.pid !== pid ||
          session.status === "starting" ||
          (this.inputRevisions.get(session) ?? 0) !== revision ||
          (pid !== null && table.has(pid))
        )
          continue;
        await this.closeSession(threadId, session.terminalId, false);
      }
      this.updateSubprocessPollingState();
    });
  }

  listSessions(): TerminalSessionSummary[] {
    return [...this.sessions.values()].map((session) => ({
      threadId: session.threadId,
      terminalId: session.terminalId,
      cwd: session.cwd,
      status: session.status,
    }));
  }

  flush(): Promise<void> {
    return Promise.all(
      [...this.sessions.values()].map((session) =>
        this.flushPersistQueue(session.threadId, session.terminalId),
      ),
    ).then(() => undefined);
  }

  dispose(deadline = Date.now() + 1_800): Promise<void> {
    if (this.disposal) return this.disposal;
    this.closing = true;
    this.stopSubprocessPolling();
    for (const timer of this.persistTimers.values()) clearTimeout(timer);
    this.persistTimers.clear();
    this.disposal = this.finishDisposal(deadline);
    return this.disposal;
  }

  private async finishDisposal(deadline: number): Promise<void> {
    const withinBudget = async (work: Promise<unknown>, phase: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          work,
          new Promise<void>((resolve) => {
            timer = setTimeout(
              () => {
                this.logger.warn("terminal shutdown phase incomplete", { phase });
                resolve();
              },
              Math.max(0, deadline - Date.now()),
            );
          }),
        ]);
      } catch (error) {
        this.logger.warn("terminal shutdown phase failed", { phase, error: String(error) });
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    await withinBudget(Promise.all([...this.threadLocks.values()]), "admission");
    const sessions = [...this.sessions.values()];
    await withinBudget(
      Promise.all(
        sessions.map((session) => this.flushPersistQueue(session.threadId, session.terminalId)),
      ),
      "initial history flush",
    );
    await withinBudget(
      Promise.all(sessions.map((session) => this.stopProcess(session, deadline))),
      "source closure",
    );
    for (const session of sessions) {
      if (session.history.finish())
        this.queuePersist(session.threadId, session.terminalId, session.history);
      this.cleanupProcessHandles(session);
      session.process = null;
    }
    await withinBudget(
      Promise.all(
        sessions.map((session) => this.flushPersistQueue(session.threadId, session.terminalId)),
      ),
      "final history flush",
    );
    for (const timer of this.killEscalationTimers.values()) clearTimeout(timer);
    this.killEscalationTimers.clear();
    this.sessions.clear();
    this.revisions.clear();
    this.removeAllListeners();
    // Pending writes retain their own ownership until they settle, including a
    // failed write's dirty snapshot. They are never erased to report success.
  }

  private async startSession(
    session: TerminalSessionState,
    input: TerminalStartInput,
    eventType: "started" | "restarted",
  ): Promise<void> {
    await this.stopProcess(session);

    session.status = "starting";
    session.cwd = input.cwd;
    session.cols = input.cols;
    session.rows = input.rows;
    session.exitCode = null;
    session.exitSignal = null;
    session.hasRunningSubprocess = false;
    session.updatedAt = new Date().toISOString();

    let ptyProcess: PtyProcess | null = null;
    let startedShell: string | null = null;
    try {
      recordTerminalMetric(
        increment(terminalSessionsTotal, {
          lifecycle: eventType,
        }),
      );
      const shellCandidates = await resolveShellCandidates(this.shellResolver);
      // A thread's terminals follow its access mode for browser opens, like its agent.
      const terminalEnv = withBrowserOpenThreadToken(
        createTerminalSpawnEnv(
          this.accountConfig
            ? buildAccountExecutionEnvironment({
                purpose: "terminal",
                profile: this.accountConfig.profile,
                stateDir: this.accountConfig.stateDir,
                baseEnv: process.env,
                ...(session.runtimeEnv ? { overrides: session.runtimeEnv } : {}),
              })
            : process.env,
          // Restore intentional script/multiplexer overrides after filtering the
          // account environment; inherited pane identities remain excluded.
          this.accountConfig
            ? explicitTerminalRuntimeEnvOf(session.runtimeEnv)
            : session.runtimeEnv,
        ),
        session.threadId,
      );
      let lastSpawnError: unknown = null;

      const spawnWithCandidate = (candidate: ShellCandidate) => {
        const defaultStartup =
          this.accountConfig && this.accountConfig.profile?.isDefault !== false
            ? githubTerminalStartup(
                candidate.shell,
                candidate.args,
                terminalEnv,
                this.accountConfig.stateDir,
              )
            : undefined;
        return Effect.runPromise(
          this.ptyAdapter.spawn({
            shell: candidate.shell,
            ...(this.accountConfig?.profile?.isDefault === false
              ? {
                  args: (() => {
                    const name = candidate.shell
                      .split(/[\\/]/)
                      .at(-1)
                      ?.toLowerCase()
                      .replace(/\.exe$/, "");
                    const args = (candidate.args ?? []).filter(
                      (arg) => arg !== "-l" && arg !== "--login",
                    );
                    if (name === "bash")
                      return [
                        "--noprofile",
                        "--norc",
                        ...args,
                        ...(args.includes("-i") ? [] : ["-i"]),
                      ];
                    if (name === "zsh") return ["-f", ...args];
                    if (name === "powershell" || name === "pwsh")
                      return ["-NoLogo", "-NoProfile", ...args];
                    if (name === "fish") return ["--no-config", ...args];
                    if (name === "cmd") return ["/d", ...args];
                    return candidate.args ?? [];
                  })(),
                }
              : defaultStartup
                ? { args: defaultStartup.args }
                : candidate.args
                  ? { args: candidate.args }
                  : {}),
            cwd: session.cwd,
            cols: session.cols,
            rows: session.rows,
            env: defaultStartup?.env ?? terminalEnv,
          }),
        );
      };

      const trySpawn = async (
        candidates: ShellCandidate[],
        index = 0,
      ): Promise<{ process: PtyProcess; shellLabel: string } | null> => {
        if (index >= candidates.length) {
          return null;
        }
        const candidate = candidates[index];
        if (!candidate) {
          return null;
        }

        try {
          const process = await spawnWithCandidate(candidate);
          return { process, shellLabel: formatShellCandidate(candidate) };
        } catch (error) {
          lastSpawnError = error;
          if (!isRetryableShellSpawnError(error)) {
            throw error;
          }
          return trySpawn(candidates, index + 1);
        }
      };

      const spawnResult = await trySpawn(shellCandidates);
      if (spawnResult) {
        ptyProcess = spawnResult.process;
        startedShell = spawnResult.shellLabel;
      }

      if (!ptyProcess) {
        const detail =
          lastSpawnError instanceof Error ? lastSpawnError.message : "Terminal start failed";
        const tried =
          shellCandidates.length > 0
            ? ` Tried shells: ${shellCandidates.map((candidate) => formatShellCandidate(candidate)).join(", ")}.`
            : "";
        throw new Error(`${detail}.${tried}`.trim());
      }

      if (this.closing) {
        ptyProcess.kill("SIGKILL");
        throw new Error("Terminal manager is shutting down");
      }
      session.process = ptyProcess;
      session.pid = ptyProcess.pid;
      session.unregisterOwner = registerProcessOwner(ptyProcess.pid, {
        kind: "terminal",
        threadId: ThreadId.makeUnsafe(session.threadId),
        label: "Terminal",
      });
      session.status = "running";
      session.updatedAt = new Date().toISOString();
      session.unsubscribeData = ptyProcess.onData((data) => {
        if (session.process === ptyProcess) this.onProcessData(session, data);
      });
      session.unsubscribeExit = ptyProcess.onExit((event) => {
        if (session.process === ptyProcess) this.onProcessExit(session, event);
      });
      this.updateSubprocessPollingState();
      this.emitEvent({
        type: eventType,
        threadId: session.threadId,
        terminalId: session.terminalId,
        createdAt: new Date().toISOString(),
        snapshot: this.snapshot(session),
      });
    } catch (error) {
      if (ptyProcess) {
        this.killProcessWithEscalation(ptyProcess, session.threadId, session.terminalId);
      }
      session.status = "error";
      this.cleanupProcessHandles(session);
      session.pid = null;
      session.process = null;
      session.hasRunningSubprocess = false;
      session.updatedAt = new Date().toISOString();
      this.evictInactiveSessionsIfNeeded();
      this.updateSubprocessPollingState();
      const message = error instanceof Error ? error.message : "Terminal start failed";
      this.emitEvent({
        type: "error",
        threadId: session.threadId,
        terminalId: session.terminalId,
        createdAt: new Date().toISOString(),
        message,
      });
      this.logger.error("failed to start terminal", {
        threadId: session.threadId,
        terminalId: session.terminalId,
        error: message,
        ...(startedShell ? { shell: startedShell } : {}),
      });
    }
  }

  private onProcessData(session: TerminalSessionState, data: string): void {
    session.history.append(data);
    session.updatedAt = new Date().toISOString();
    this.queuePersist(session.threadId, session.terminalId, session.history);
    this.emitEvent({
      type: "output",
      threadId: session.threadId,
      terminalId: session.terminalId,
      createdAt: new Date().toISOString(),
      data,
    });
  }

  private onProcessExit(session: TerminalSessionState, event: PtyExitEvent): void {
    if (session.history.finish())
      this.queuePersist(session.threadId, session.terminalId, session.history);
    this.clearKillEscalationTimer(session.process);
    // Intentional stops still drain output/decoder state. Their owner completes
    // cleanup and emits restarted/opened, rather than closing the user's tab.
    if (session.process && this.sourceStops.has(session.process)) return;
    this.cleanupProcessHandles(session);
    session.process = null;
    session.pid = null;
    session.hasRunningSubprocess = false;
    session.status = "exited";
    session.exitCode = Number.isInteger(event.exitCode) ? event.exitCode : null;
    session.exitSignal = Number.isInteger(event.signal) ? event.signal : null;
    session.updatedAt = new Date().toISOString();
    this.emitEvent({
      type: "exited",
      threadId: session.threadId,
      terminalId: session.terminalId,
      createdAt: new Date().toISOString(),
      exitCode: session.exitCode,
      exitSignal: session.exitSignal,
    });
    this.evictInactiveSessionsIfNeeded();
    this.updateSubprocessPollingState();
  }

  /** Keep source listeners alive through graceful termination and decoder finish. */
  private stopProcess(session: TerminalSessionState, deadline = Date.now() + 1_800): Promise<void> {
    const source = session.process;
    if (!source) return Promise.resolve();
    const existing = this.sourceStops.get(source);
    if (existing) return existing;
    const completion = Promise.withResolvers<void>();
    this.sourceStops.set(source, completion.promise);
    void this.stopProcessSource(session, source, deadline).then(
      completion.resolve,
      completion.reject,
    );
    return completion.promise;
  }

  private async stopProcessSource(
    session: TerminalSessionState,
    source: PtyProcess,
    deadline: number,
  ): Promise<void> {
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let sourceDeadline: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    let finished = false;
    let treeStop: Promise<unknown> = Promise.resolve();
    await new Promise<void>((resolve) => {
      const finish = () => {
        if (finished) return;
        finished = true;
        if (escalation) clearTimeout(escalation);
        if (sourceDeadline) clearTimeout(sourceDeadline);
        unsubscribe();
        resolve();
      };
      const kill = (signal: string) => {
        try {
          source.kill(signal);
        } catch (error) {
          this.logger.warn("failed to stop terminal source", { signal, error: String(error) });
        }
      };
      unsubscribe = source.onExit(finish);
      escalation = setTimeout(
        () => kill("SIGKILL"),
        Math.min(this.processKillGraceMs, Math.max(0, deadline - Date.now() - 100)),
      );
      sourceDeadline = setTimeout(
        () => {
          this.logger.warn("terminal source did not close before deadline", {
            threadId: session.threadId,
            terminalId: session.terminalId,
          });
          kill("SIGKILL");
          finish();
        },
        Math.max(0, deadline - Date.now() - 50),
      );
      if (globalThis.process.platform === "win32") {
        // Discover descendants before closing ConPTY; never block the event loop
        // or spend a new timeout after the shared shutdown budget expires.
        treeStop = killProcessTreeAsync(
          {
            pid: source.pid,
            kill: (signal) => {
              source.kill(signal);
              return true;
            },
          },
          {
            isGroupLeader: false,
            graceful: false,
            timeoutMs: Math.max(1, deadline - Date.now() - 100),
          },
        ).then((result) => {
          if (result.usedFallback)
            this.logger.warn("terminal descendant cleanup used fallback", {
              threadId: session.threadId,
              terminalId: session.terminalId,
            });
          if (!finished) kill("SIGKILL");
        });
      } else kill("SIGTERM");
    });
    await treeStop;
    if (session.process === source) {
      if (session.history.finish())
        this.queuePersist(session.threadId, session.terminalId, session.history);
      this.cleanupProcessHandles(session);
      session.process = null;
      session.pid = null;
      session.hasRunningSubprocess = false;
      session.status = "exited";
      session.updatedAt = new Date().toISOString();
    }
    this.evictInactiveSessionsIfNeeded();
    this.updateSubprocessPollingState();
  }

  private cleanupProcessHandles(session: TerminalSessionState): void {
    session.unregisterOwner?.();
    session.unregisterOwner = undefined;
    session.unsubscribeData?.();
    session.unsubscribeData = null;
    session.unsubscribeExit?.();
    session.unsubscribeExit = null;
  }

  private clearKillEscalationTimer(process: PtyProcess | null): void {
    if (!process) return;
    const timer = this.killEscalationTimers.get(process);
    if (!timer) return;
    clearTimeout(timer);
    this.killEscalationTimers.delete(process);
  }

  private killProcessWithEscalation(
    process: PtyProcess,
    threadId: string,
    terminalId: string,
  ): void {
    this.clearKillEscalationTimer(process);
    if (globalThis.process.platform === "win32") {
      // Discover descendants before closing ConPTY, while their parent still exists.
      void killProcessTreeAsync(
        {
          pid: process.pid,
          kill: (signal) => {
            process.kill(signal);
            return true;
          },
        },
        { isGroupLeader: false, graceful: false },
      ).then((result) => {
        if (result.usedFallback)
          this.logger.warn("failed to stop terminal descendants; closed terminal process", {
            threadId,
            terminalId,
            taskkillStatus: result.taskkillStatus,
          });
        try {
          process.kill();
        } catch {
          /* ConPTY may already have exited. */
        }
      });
      return;
    }
    try {
      process.kill("SIGTERM");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn("failed to kill terminal process", {
        threadId,
        terminalId,
        signal: "SIGTERM",
        error: message,
      });
      return;
    }

    const timer = setTimeout(() => {
      this.killEscalationTimers.delete(process);
      try {
        process.kill("SIGKILL");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn("failed to force-kill terminal process", {
          threadId,
          terminalId,
          signal: "SIGKILL",
          error: message,
        });
      }
    }, this.processKillGraceMs);
    timer.unref?.();
    this.killEscalationTimers.set(process, timer);
  }

  private evictInactiveSessionsIfNeeded(): void {
    if (this.closing) return;
    const inactiveSessions = [...this.sessions.values()].filter(
      (session) => session.status === "exited" || session.status === "error",
    );
    if (inactiveSessions.length <= this.maxRetainedInactiveSessions) {
      return;
    }

    inactiveSessions.sort(
      (left, right) =>
        left.updatedAt.localeCompare(right.updatedAt) ||
        left.threadId.localeCompare(right.threadId) ||
        left.terminalId.localeCompare(right.terminalId),
    );
    const toEvict = inactiveSessions.length - this.maxRetainedInactiveSessions;
    for (const session of inactiveSessions.slice(0, toEvict)) {
      const key = toSessionKey(session.threadId, session.terminalId);
      if (this.evicting.has(key)) continue;
      this.evicting.add(key);
      void this.flushPersistQueue(session.threadId, session.terminalId)
        .then(() => {
          if (
            this.sessions.get(key) !== session ||
            (session.status !== "exited" && session.status !== "error")
          )
            return;
          this.sessions.delete(key);
          this.revisions.delete(key);
        })
        .catch((error) => {
          this.logger.warn("terminal eviction deferred after history failure", {
            error: String(error),
          });
        })
        .finally(() => {
          this.evicting.delete(key);
        });
    }
  }

  private queuePersist(
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ): void {
    const persistenceKey = toSessionKey(threadId, terminalId);
    this.pendingPersistHistory.set(persistenceKey, history);
    this.schedulePersist(threadId, terminalId);
  }

  private async persistHistory(
    threadId: string,
    terminalId: string,
    history: string,
  ): Promise<void> {
    const persistenceKey = toSessionKey(threadId, terminalId);
    this.clearPersistTimer(threadId, terminalId);
    this.pendingPersistHistory.delete(persistenceKey);
    await this.enqueuePersistWrite(threadId, terminalId, history);
  }

  private enqueuePersistWrite(
    threadId: string,
    terminalId: string,
    history: string,
  ): Promise<void> {
    const persistenceKey = toSessionKey(threadId, terminalId);
    const task = async () => {
      await this.writeHistory(this.historyPath(threadId, terminalId), history);
    };
    const previous = this.persistQueues.get(persistenceKey) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(task)
      .catch((error) => {
        if (!this.pendingPersistHistory.has(persistenceKey)) {
          const retained =
            this.sessions.get(persistenceKey)?.history ??
            new BoundedTerminalHistory(this.historyLineLimit);
          if (!this.sessions.has(persistenceKey)) retained.append(history);
          this.pendingPersistHistory.set(persistenceKey, retained);
        }
        this.logger.warn("failed to persist terminal history", {
          threadId,
          terminalId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      });
    this.persistQueues.set(persistenceKey, next);
    const finalized = next.finally(() => {
      if (this.persistQueues.get(persistenceKey) === next) {
        this.persistQueues.delete(persistenceKey);
      }
      if (
        this.pendingPersistHistory.has(persistenceKey) &&
        !this.persistTimers.has(persistenceKey)
      ) {
        this.schedulePersist(threadId, terminalId);
      }
    });
    void finalized.catch(() => undefined);
    return finalized;
  }

  private schedulePersist(threadId: string, terminalId: string): void {
    const persistenceKey = toSessionKey(threadId, terminalId);
    if (
      this.closing ||
      this.persistTimers.has(persistenceKey) ||
      this.persistQueues.has(persistenceKey)
    )
      return;
    const timer = setTimeout(() => {
      this.persistTimers.delete(persistenceKey);
      const pendingHistory = this.pendingPersistHistory.get(persistenceKey);
      if (pendingHistory === undefined) return;
      this.pendingPersistHistory.delete(persistenceKey);
      void this.enqueuePersistWrite(threadId, terminalId, pendingHistory.value()).catch(
        () => undefined,
      );
    }, this.persistDebounceMs);
    this.persistTimers.set(persistenceKey, timer);
  }

  private clearPersistTimer(threadId: string, terminalId: string): void {
    const persistenceKey = toSessionKey(threadId, terminalId);
    const timer = this.persistTimers.get(persistenceKey);
    if (!timer) return;
    clearTimeout(timer);
    this.persistTimers.delete(persistenceKey);
  }

  private async readHistory(threadId: string, terminalId: string): Promise<BoundedTerminalHistory> {
    const nextPath = this.historyPath(threadId, terminalId);
    try {
      const { history, truncated } = await readTerminalHistory(nextPath, this.historyLineLimit);
      if (truncated) await this.writeHistory(nextPath, history.value());
      return history;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    if (terminalId !== DEFAULT_TERMINAL_ID || !hasLegacyHistoryPath(threadId)) {
      return new BoundedTerminalHistory(this.historyLineLimit);
    }

    const legacyPath = this.legacyHistoryPath(threadId);
    try {
      const { history } = await readTerminalHistory(legacyPath, this.historyLineLimit);

      // Migrate legacy transcript filename to the terminal-scoped path.
      await this.writeHistory(nextPath, history.value());
      try {
        await fs.promises.rm(legacyPath, { force: true });
      } catch (cleanupError) {
        this.logger.warn("failed to remove legacy terminal history", {
          threadId,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }

      return history;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return new BoundedTerminalHistory(this.historyLineLimit);
      }
      throw error;
    }
  }

  private async deleteHistory(threadId: string, terminalId: string): Promise<void> {
    const deletions = [fs.promises.rm(this.historyPath(threadId, terminalId), { force: true })];
    if (terminalId === DEFAULT_TERMINAL_ID && hasLegacyHistoryPath(threadId)) {
      deletions.push(fs.promises.rm(this.legacyHistoryPath(threadId), { force: true }));
    }
    try {
      await Promise.all(deletions);
    } catch (error) {
      this.logger.warn("failed to delete terminal history", {
        threadId,
        terminalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async flushPersistQueue(threadId: string, terminalId: string): Promise<void> {
    const persistenceKey = toSessionKey(threadId, terminalId);
    this.clearPersistTimer(threadId, terminalId);

    while (true) {
      const pendingHistory = this.pendingPersistHistory.get(persistenceKey);
      if (pendingHistory !== undefined) {
        this.pendingPersistHistory.delete(persistenceKey);
        await this.enqueuePersistWrite(threadId, terminalId, pendingHistory.value());
      }

      const pending = this.persistQueues.get(persistenceKey);
      if (!pending) {
        return;
      }
      await pending.catch(() => undefined);
    }
  }

  private updateSubprocessPollingState(): void {
    const hasRunningSessions = [...this.sessions.values()].some(
      (session) => session.status === "running" && session.pid !== null,
    );
    if (hasRunningSessions) {
      this.ensureSubprocessPolling();
      return;
    }
    this.stopSubprocessPolling();
  }

  private ensureSubprocessPolling(): void {
    if (this.subprocessPollTimer) return;
    this.subprocessPollTimer = setInterval(() => {
      void this.pollSubprocessActivity();
    }, this.subprocessPollIntervalMs);
    this.subprocessPollTimer.unref?.();
    void this.pollSubprocessActivity();
  }

  private stopSubprocessPolling(): void {
    if (!this.subprocessPollTimer) return;
    clearInterval(this.subprocessPollTimer);
    this.subprocessPollTimer = null;
  }

  private async pollSubprocessActivity(): Promise<void> {
    if (this.subprocessPollInFlight) return;

    const runningSessions = [...this.sessions.values()]
      .filter(
        (session): session is TerminalSessionState & { pid: number } =>
          session.status === "running" && Number.isInteger(session.pid),
      )
      .map((session) => ({ session, terminalPid: session.pid }));
    if (runningSessions.length === 0) {
      this.stopSubprocessPolling();
      return;
    }

    this.subprocessPollInFlight = true;
    try {
      const table =
        (await this.activityTableReader?.(this.subprocessPollIntervalMs).catch(() => null)) ??
        (await this.processTableReader());
      if (this.processTableReadFailed) {
        this.logger.info("terminal process table reads recovered");
        this.processTableReadFailed = false;
      }
      for (const { session, terminalPid } of runningSessions) {
        const hasRunningSubprocess = table.has(terminalPid);
        const liveSession = this.sessions.get(toSessionKey(session.threadId, session.terminalId));
        if (
          liveSession !== session ||
          liveSession.status !== "running" ||
          liveSession.pid !== terminalPid
        ) {
          continue;
        }
        if (liveSession.hasRunningSubprocess === hasRunningSubprocess) {
          continue;
        }

        liveSession.hasRunningSubprocess = hasRunningSubprocess;
        liveSession.updatedAt = new Date().toISOString();
        this.emitEvent({
          type: "activity",
          threadId: liveSession.threadId,
          terminalId: liveSession.terminalId,
          createdAt: new Date().toISOString(),
          hasRunningSubprocess,
        });
      }
    } catch (error) {
      if (!this.processTableReadFailed)
        this.logger.warn("failed to read terminal process table; retaining previous activity", {
          error: error instanceof Error ? error.message : String(error),
        });
      this.processTableReadFailed = true;
    } finally {
      this.subprocessPollInFlight = false;
    }
  }

  private async assertValidCwd(cwd: string): Promise<void> {
    if (!path.isAbsolute(cwd)) throw new Error(`Terminal cwd must be absolute: ${cwd}`);
    let stats: fs.Stats;
    try {
      stats = await fs.promises.stat(cwd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Terminal cwd does not exist: ${cwd}`, { cause: error });
      }
      throw error;
    }
    if (!stats.isDirectory()) {
      throw new Error(`Terminal cwd is not a directory: ${cwd}`);
    }
  }

  private async closeSession(
    threadId: string,
    terminalId: string,
    deleteHistory: boolean,
  ): Promise<void> {
    const key = toSessionKey(threadId, terminalId);
    const session = this.sessions.get(key);
    if (session) {
      await this.stopProcess(session);
      this.sessions.delete(key);
      this.revisions.delete(key);
    }
    this.updateSubprocessPollingState();
    await this.flushPersistQueue(threadId, terminalId);
    if (deleteHistory) {
      await this.deleteHistory(threadId, terminalId);
    }
  }

  private sessionsForThread(threadId: string): TerminalSessionState[] {
    return [...this.sessions.values()].filter((session) => session.threadId === threadId);
  }

  private async deleteAllHistoryForThread(threadId: string): Promise<void> {
    const threadParts = [toSafeThreadId(threadId), hashedThreadPart(threadId)];
    const legacyName = hasLegacyHistoryPath(threadId)
      ? `${legacySafeThreadId(threadId)}.log`
      : null;
    try {
      const entries = await fs.promises.readdir(this.logsDir, { withFileTypes: true });
      const removals = entries
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .filter(
          (name) =>
            name === legacyName ||
            threadParts.some((part) => name === `${part}.log` || name.startsWith(`${part}_`)),
        )
        .map((name) => fs.promises.rm(path.join(this.logsDir, name), { force: true }));
      await Promise.all(removals);
    } catch (error) {
      this.logger.warn("failed to delete terminal histories for thread", {
        threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requireSession(threadId: string, terminalId: string): TerminalSessionState {
    const session = this.sessions.get(toSessionKey(threadId, terminalId));
    if (!session) {
      throw new Error(`Unknown terminal thread: ${threadId}, terminal: ${terminalId}`);
    }
    return session;
  }

  readSnapshot(input: {
    threadId: string;
    terminalId?: string;
    maxHistoryBytes?: number | undefined;
  }): TerminalSessionSnapshot | null {
    recordTerminalMetric(increment(terminalSnapshotsTotal, {}));
    const session = this.sessions.get(
      toSessionKey(input.threadId, input.terminalId ?? DEFAULT_TERMINAL_ID),
    );
    return session ? this.snapshot(session, input.maxHistoryBytes) : null;
  }

  private revision(session: { threadId: string; terminalId: string }) {
    const key = toSessionKey(session.threadId, session.terminalId);
    let state = this.revisions.get(key);
    if (!state) {
      state = { generation: ++this.nextGeneration, revision: 0 };
      this.revisions.set(key, state);
    }
    return state;
  }

  private snapshot(
    session: TerminalSessionState,
    maxHistoryBytes?: number,
  ): TerminalSessionSnapshot {
    const { history, historySequenceState } = session.history.snapshot(maxHistoryBytes);
    return {
      epoch: this.epoch,
      ...this.revision(session),
      threadId: session.threadId,
      terminalId: session.terminalId,
      cwd: session.cwd,
      status: session.status,
      pid: session.pid,
      history,
      ...(session.status === "running" && historySequenceState ? { historySequenceState } : {}),
      cols: session.cols,
      rows: session.rows,
      exitCode: session.exitCode,
      exitSignal: session.exitSignal,
      updatedAt: session.updatedAt,
    };
  }

  private emitEvent(
    event: TerminalEvent extends infer E
      ? E extends TerminalEvent
        ? Omit<E, "epoch" | "generation" | "revision">
        : never
      : never,
  ): void {
    const state = this.revision(event);
    if (event.type === "started" || event.type === "restarted")
      state.generation = ++this.nextGeneration;
    state.revision++;
    recordTerminalMetric(increment(terminalStateChangesTotal, { eventType: event.type }));
    const version = { epoch: this.epoch, ...state };
    // No await between snapshot capture, revision and publication.
    this.emit("event", {
      ...event,
      ...version,
      ...("snapshot" in event ? { snapshot: { ...event.snapshot, ...version } } : {}),
    });
  }

  private historyPath(threadId: string, terminalId: string): string {
    const isDefault = terminalId === DEFAULT_TERMINAL_ID;
    const encoded = `${toSafeThreadId(threadId)}${isDefault ? "" : "_" + Encoding.encodeBase64Url(terminalId)}.log`;
    if (encoded.length <= MAX_FILE_NAME_BYTES) return path.join(this.logsDir, encoded);
    return path.join(
      this.logsDir,
      `${hashedThreadPart(threadId)}${isDefault ? "" : "_" + hashHistoryId(terminalId)}.log`,
    );
  }

  private legacyHistoryPath(threadId: string): string {
    return path.join(this.logsDir, `${legacySafeThreadId(threadId)}.log`);
  }

  private async runWithThreadLock<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("Terminal manager is shutting down");
    const ownerKey = terminalOwnerKey({ kind: "thread", threadId });
    const previous = this.threadLocks.get(ownerKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.threadLocks.set(ownerKey, current);
    await previous.catch(() => undefined);
    try {
      if (this.closing) throw new Error("Terminal manager is shutting down");
      return await task();
    } finally {
      release();
      if (this.threadLocks.get(ownerKey) === current) {
        this.threadLocks.delete(ownerKey);
      }
    }
  }
}

export const TerminalManagerLive = Layer.effect(
  TerminalManager,
  Effect.gen(function* () {
    const accountConfig = yield* ServerConfig;
    const { terminalLogsDir } = accountConfig;

    const ptyAdapter = yield* PtyAdapter;
    const sampler = yield* Effect.serviceOption(ProcessTableSampler);
    const shutdown = yield* Effect.serviceOption(ServerShutdown);
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new TerminalManagerRuntime({
            logsDir: terminalLogsDir,
            ptyAdapter,
            accountConfig,
            ...(supportsResourceProcessTable && Option.isSome(sampler)
              ? {
                  activityTableReader: async (maxAgeMs: number) => {
                    const table = sampler.value.peek(maxAgeMs);
                    return table ? new Set(table.rows.map((row) => row.ppid)) : null;
                  },
                }
              : {}),
          }),
      ),
      (r) => Effect.promise(() => r.dispose(Option.getOrUndefined(shutdown)?.deadline)),
    );

    yield* registerShutdown("terminal-history", "flush", () =>
      Effect.promise(() => runtime.flush()),
    );
    yield* registerShutdown("terminals", "producers", (deadline) =>
      Effect.promise(() => runtime.dispose(deadline)),
    );

    const openTerminal = Effect.fn("terminal.open")(function* (input: TerminalOpenInput) {
      const terminalId = input.terminalId ?? DEFAULT_TERMINAL_ID;
      yield* Effect.annotateCurrentSpan({
        "terminal.thread_id": input.threadId,
        "terminal.id": terminalId,
        "terminal.cwd": input.cwd,
        "terminal.operation": "open",
      });
      const snapshot = yield* Effect.tryPromise({
        try: () => runtime.open(input),
        catch: (cause) => new TerminalError({ message: "Failed to open terminal", cause }),
      });
      yield* Effect.annotateCurrentSpan({
        "terminal.outcome": snapshot.status,
      });
      return snapshot;
    });

    const restartTerminal = Effect.fn("terminal.restart")(function* (input: TerminalRestartInput) {
      const terminalId = input.terminalId ?? DEFAULT_TERMINAL_ID;
      yield* Effect.annotateCurrentSpan({
        "terminal.thread_id": input.threadId,
        "terminal.id": terminalId,
        "terminal.cwd": input.cwd,
        "terminal.operation": "restart",
      });
      yield* increment(terminalRestartsTotal, {
        scope: "thread",
      });
      const snapshot = yield* Effect.tryPromise({
        try: () => runtime.restart(input),
        catch: (cause) => new TerminalError({ message: "Failed to restart terminal", cause }),
      });
      yield* Effect.annotateCurrentSpan({
        "terminal.outcome": snapshot.status,
      });
      return snapshot;
    });

    return {
      snapshot: (input) => Effect.sync(() => runtime.readSnapshot(input)),
      open: (input) => openTerminal(input).pipe(Effect.withSpan("terminal.open")),
      write: (input) =>
        Effect.tryPromise({
          try: () => runtime.write(input),
          catch: (cause) => new TerminalError({ message: "Failed to write to terminal", cause }),
        }),
      resize: (input) =>
        Effect.tryPromise({
          try: () => runtime.resize(input),
          catch: (cause) => new TerminalError({ message: "Failed to resize terminal", cause }),
        }),
      clear: (input) =>
        Effect.tryPromise({
          try: () => runtime.clear(input),
          catch: (cause) => new TerminalError({ message: "Failed to clear terminal", cause }),
        }),
      restart: (input) => restartTerminal(input).pipe(Effect.withSpan("terminal.restart")),
      close: (input) =>
        Effect.tryPromise({
          try: () => runtime.close(input),
          catch: (cause) => new TerminalError({ message: "Failed to close terminal", cause }),
        }),
      closeIdleForThread: (threadId) =>
        Effect.tryPromise({
          try: () => runtime.closeIdleForThread(threadId),
          catch: (cause) =>
            new TerminalError({ message: "Could not verify and close idle terminals", cause }),
        }),
      closeOnSettleForThread: (threadId) =>
        Effect.tryPromise({
          try: () => runtime.closeOnSettleForThread(threadId),
          catch: (cause) =>
            new TerminalError({ message: "Could not close settled terminals", cause }),
        }),
      createAccountProcess: (input) =>
        ptyAdapter
          .spawn(input)
          .pipe(
            Effect.mapError(
              (cause) => new TerminalError({ message: "Unable to start account setup", cause }),
            ),
          ),
      subscribe: (listener) =>
        Effect.sync(() => {
          runtime.on("event", listener);
          return () => {
            runtime.off("event", listener);
          };
        }),
      listSessions: Effect.sync(() => runtime.listSessions()),
      dispose: Effect.promise(() => runtime.dispose()),
    } satisfies TerminalManagerShape;
  }),
);
