/**
 * TerminalManager - Terminal session orchestration service interface.
 *
 * Owns terminal lifecycle operations, output fanout, and session state
 * transitions for thread-scoped terminals.
 *
 * @module TerminalManager
 */
import {
  TerminalClearInput,
  TerminalCloseInput,
  TerminalEvent,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalSessionSnapshot,
  TerminalSessionStatus,
  TerminalWriteInput,
} from "@t3tools/contracts";
import { PtyProcess } from "./PTY";
import type { BoundedTerminalHistory } from "../BoundedTerminalHistory";
import { Effect, Schema, ServiceMap } from "effect";

export class TerminalError extends Schema.TaggedErrorClass<TerminalError>()("TerminalError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect),
}) {}

export interface TerminalSessionSummary {
  readonly threadId: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly status: TerminalSessionStatus;
}

export interface TerminalSessionState {
  threadId: string;
  terminalId: string;
  cwd: string;
  status: TerminalSessionStatus;
  pid: number | null;
  history: BoundedTerminalHistory;
  exitCode: number | null;
  exitSignal: number | null;
  updatedAt: string;
  cols: number;
  rows: number;
  process: PtyProcess | null;
  unsubscribeData: (() => void) | null;
  unsubscribeExit: (() => void) | null;
  unregisterOwner?: (() => void) | undefined;
  hasRunningSubprocess: boolean;
  runtimeEnv: Record<string, string> | null;
  stopOnSettle: boolean;
}

export interface ShellCandidate {
  shell: string;
  args?: string[];
}

export interface TerminalStartInput extends TerminalOpenInput {
  cols: number;
  rows: number;
}

/**
 * TerminalManagerShape - Service API for terminal session lifecycle operations.
 */
export type TerminalOwner =
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "account"; readonly instanceId: string };
export const terminalOwnerKey = (owner: TerminalOwner) =>
  owner.kind === "thread" ? `thread:${owner.threadId}` : `account:${owner.instanceId}`;

export interface TerminalManagerShape {
  readonly snapshot: (
    input: import("@t3tools/contracts").TerminalSnapshotInput,
  ) => Effect.Effect<TerminalSessionSnapshot | null, TerminalError>;

  /** Internal account PTYs never enter thread history or logging queues. */
  readonly createAccountProcess?: (
    input: import("./PTY").PtySpawnInput,
  ) => Effect.Effect<PtyProcess, TerminalError>;
  /**
   * Open or attach to a terminal session.
   *
   * Reuses an existing session for the same thread/terminal id and restores
   * persisted history on first open.
   */
  readonly open: (
    input: TerminalOpenInput,
  ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

  /**
   * Write input bytes to a terminal session.
   */
  readonly write: (input: TerminalWriteInput) => Effect.Effect<void, TerminalError>;

  /**
   * Resize the PTY backing a terminal session.
   */
  readonly resize: (input: TerminalResizeInput) => Effect.Effect<void, TerminalError>;

  /**
   * Clear terminal output history.
   */
  readonly clear: (input: TerminalClearInput) => Effect.Effect<void, TerminalError>;

  /**
   * Restart a terminal session in place.
   *
   * Always resets history before spawning the new process.
   */
  readonly restart: (
    input: TerminalRestartInput,
  ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

  /**
   * Close an active terminal session.
   *
   * When `terminalId` is omitted, closes all sessions for the thread.
   */
  readonly close: (input: TerminalCloseInput) => Effect.Effect<void, TerminalError>;
  /** Fresh process probe; preserves active processes, new input and terminal history. */
  readonly closeIdleForThread?: (threadId: string) => Effect.Effect<void, TerminalError>;
  readonly closeOnSettleForThread?: (threadId: string) => Effect.Effect<void, TerminalError>;

  /**
   * Live terminal sessions with their working directory. Worktree cleanup and
   * setup cancellation treat a starting or running terminal as a claim.
   */
  readonly listSessions: Effect.Effect<ReadonlyArray<TerminalSessionSummary>>;

  /**
   * Subscribe to terminal runtime events.
   */
  readonly subscribe: (listener: (event: TerminalEvent) => void) => Effect.Effect<() => void>;

  /**
   * Dispose all managed terminal resources.
   */
  readonly dispose: Effect.Effect<void>;
}

/**
 * TerminalManager - Service tag for terminal session orchestration.
 */
export class TerminalManager extends ServiceMap.Service<TerminalManager, TerminalManagerShape>()(
  "t3/terminal/Services/Manager/TerminalManager",
) {}
