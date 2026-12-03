/**
 * CheckpointStore - Repository interface for filesystem-backed workspace checkpoints.
 *
 * Owns hidden Git-ref checkpoint capture/restore and diff computation for a
 * workspace thread timeline. It does not store user-facing checkpoint metadata
 * and does not coordinate provider conversation rollback.
 *
 * Uses Effect `ServiceMap.Service` for dependency injection and exposes typed
 * domain errors for checkpoint storage operations.
 *
 * @module CheckpointStore
 */
import { ServiceMap } from "effect";
import type { Effect } from "effect";

import type { CheckpointStoreError } from "../Errors.ts";
import { CheckpointRef } from "@t3tools/contracts";

export interface CaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly excludePaths?: ReadonlyArray<string>;
}

export interface CaptureCheckpointResult {
  /** The commit the checkpoint ref now points at. */
  readonly commitOid: string;
  /**
   * False when a workspace fingerprint cannot stand in for this capture, because the
   * checkpoint does not follow the worktree alone (sparse checkouts, ignored workspaces).
   */
  readonly reusable: boolean;
}

export interface FingerprintWorkspaceInput {
  readonly cwd: string;
  readonly excludePaths?: ReadonlyArray<string>;
  /**
   * A checkpoint commit the workspace must still describe: the fingerprint is null unless
   * the commit changes exactly the paths the workspace listing shows as changed.
   */
  readonly commitOid?: string;
}

export interface ReuseCheckpointInput {
  readonly cwd: string;
  /** The ref whose commit is reused. It must still point at `sourceOid`. */
  readonly sourceRef: CheckpointRef;
  readonly sourceOid: string;
  readonly targetRef: CheckpointRef;
}

export interface RestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  readonly excludePaths?: ReadonlyArray<string>;
}

export interface DiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly options?: {
    readonly ignoreWhitespace?: boolean;
    /** Project-relative base for a repository inside the thread workspace. */
    readonly repositoryPath?: string;
    /**
     * Leave out files a pull, merge or rebase brought in between the checkpoints. A file
     * the turn also edited, committed or resolved stays whole. When the checkpoints carry
     * no HEAD provenance, or the filter cannot run, the complete diff is returned.
     */
    readonly excludeGitImports?: boolean;
    /**
     * Minimize the patch (the default), as a reviewed diff wants. Callers that only count
     * changed lines pass false: Git's configured algorithm is far cheaper on large,
     * repetitive changes.
     */
    readonly minimal?: boolean;
  };
}

export interface DeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
  readonly expectedOids?: Readonly<Record<string, string>>;
}

/**
 * CheckpointStoreShape - Service API for checkpoint capture/restore and diff access.
 */
export interface CheckpointStoreShape {
  /**
   * Check whether cwd is inside a Git worktree.
   */
  readonly isGitRepository: (cwd: string) => Effect.Effect<boolean, CheckpointStoreError>;

  /**
   * Capture a checkpoint commit and store it at the provided checkpoint ref.
   *
   * Uses an isolated temporary Git index and writes a hidden ref.
   */
  readonly captureCheckpoint: (
    input: CaptureCheckpointInput,
  ) => Effect.Effect<CaptureCheckpointResult, CheckpointStoreError>;

  /**
   * A cheap digest of the workspace state a capture would record, or null when the
   * workspace cannot be fingerprinted reliably (unborn HEAD, conflicts, collapsed
   * untracked directories, too many changes, or a Git failure). Equal digests taken at
   * two times mean a capture at either time records the same tree and parent.
   */
  readonly fingerprintWorkspace: (
    input: FingerprintWorkspaceInput,
  ) => Effect.Effect<string | null, CheckpointStoreError>;

  /**
   * Point `targetRef` at the commit `sourceRef` holds, in one ref transaction that first
   * verifies `sourceRef` still points at `sourceOid`. Returns false when it does not.
   */
  readonly reuseCheckpoint: (
    input: ReuseCheckpointInput,
  ) => Effect.Effect<boolean, CheckpointStoreError>;

  /**
   * Check whether a checkpoint ref exists.
   */
  readonly hasCheckpointRef: (
    input: Pick<RestoreCheckpointInput, "cwd" | "checkpointRef">,
  ) => Effect.Effect<boolean, CheckpointStoreError>;

  /** Resolve an exact set of owned refs in one read-only Git invocation. */
  readonly readCheckpointRefs: (input: {
    readonly cwd: string;
    readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
  }) => Effect.Effect<Readonly<Record<string, string>>, CheckpointStoreError>;

  /**
   * Every checkpoint ref in the repository at `cwd`, with its object id, in one
   * read-only Git invocation. Optional so narrow test fakes need not implement it.
   */
  readonly listCheckpointRefs?: (input: {
    readonly cwd: string;
  }) => Effect.Effect<Readonly<Record<string, string>>, CheckpointStoreError>;

  /**
   * Restore workspace/staging state to a checkpoint.
   *
   * Optionally falls back to current `HEAD` when the checkpoint ref is missing.
   */
  readonly restoreCheckpoint: (
    input: RestoreCheckpointInput,
  ) => Effect.Effect<boolean, CheckpointStoreError>;

  /**
   * Compute patch diff between two checkpoint refs.
   *
   * Can optionally treat missing "from" ref as `HEAD`.
   */
  readonly diffCheckpoints: (
    input: DiffCheckpointsInput,
  ) => Effect.Effect<string, CheckpointStoreError>;

  /** Deliver the same decoded patch in order without buffering Git stdout. */
  readonly streamCheckpointDiff: (
    input: DiffCheckpointsInput,
    onText: (text: string) => void,
  ) => Effect.Effect<void, CheckpointStoreError>;

  /**
   * Delete the provided checkpoint refs.
   *
   * Checked transaction: missing refs are tolerated; changed expected refs fail atomically.
   */
  readonly deleteCheckpointRefs: (
    input: DeleteCheckpointRefsInput,
  ) => Effect.Effect<void, CheckpointStoreError>;
}

/**
 * CheckpointStore - Service tag for checkpoint persistence and restore operations.
 */
export class CheckpointStore extends ServiceMap.Service<CheckpointStore, CheckpointStoreShape>()(
  "t3/checkpointing/Services/CheckpointStore",
) {}
