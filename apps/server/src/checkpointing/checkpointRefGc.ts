import { CheckpointRef } from "@t3tools/contracts";
import { Effect } from "effect";

import type { CheckpointStoreShape } from "./Services/CheckpointStore.ts";
import { CHECKPOINT_REFS_PREFIX } from "./Utils.ts";

/** Archived threads keep rewind for this long; afterwards their checkpoint refs are removed. */
export const CHECKPOINT_REF_GC_ARCHIVED_RETENTION_DAYS = 30;
/** Refs per `update-ref --stdin` transaction. */
export const CHECKPOINT_REF_GC_BATCH_SIZE = 1_000;

const DAY_MS = 86_400_000;

export interface CheckpointRefGcThread {
  readonly id: string;
  readonly deletedAt: string | null;
  readonly archivedAt: string | null;
}

/**
 * Whether the collector removes the checkpoint refs of a thread this profile
 * knows: deleted threads, and threads archived longer than the retention.
 */
export function checkpointRefsCollectible(
  thread: Pick<CheckpointRefGcThread, "deletedAt" | "archivedAt">,
  now: number,
  archivedRetentionDays: number = CHECKPOINT_REF_GC_ARCHIVED_RETENTION_DAYS,
): boolean {
  if (thread.deletedAt !== null) return true;
  if (thread.archivedAt === null) return false;
  const archivedAt = Date.parse(thread.archivedAt);
  return Number.isFinite(archivedAt) && now - archivedAt > archivedRetentionDays * DAY_MS;
}

/**
 * The thread id encoded in a checkpoint ref, or null when the ref is not a
 * well-formed thread checkpoint. Both `<prefix>/<thread>/turn/<n>` and the
 * nested-repository `...-repo-<sha256>` form carry the thread in segment 4.
 */
export function checkpointRefThreadId(ref: string): string | null {
  if (!ref.startsWith(`${CHECKPOINT_REFS_PREFIX}/`)) return null;
  const segment = ref.slice(CHECKPOINT_REFS_PREFIX.length + 1).split("/")[0];
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  const decoded = Buffer.from(segment, "base64url").toString("utf8");
  // Only an exact round trip proves the segment was produced by our encoder.
  if (!decoded || Buffer.from(decoded, "utf8").toString("base64url") !== segment) return null;
  return decoded;
}

export interface CheckpointRefGcPlan {
  readonly remove: ReadonlyArray<string>;
  readonly kept: number;
}

/**
 * Selects the refs to remove. Refs of threads this profile does not know are
 * kept: another F5 profile can share the repository and its checkpoint
 * namespace, and purge already removes the refs of threads it purges.
 */
export function planCheckpointRefGc(input: {
  readonly refs: ReadonlyArray<string>;
  readonly threads: ReadonlyArray<CheckpointRefGcThread>;
  readonly now: number;
  readonly archivedRetentionDays?: number;
}): CheckpointRefGcPlan {
  const threads = new Map(input.threads.map((thread) => [thread.id, thread]));
  const remove: string[] = [];
  let kept = 0;
  for (const ref of input.refs) {
    const threadId = checkpointRefThreadId(ref);
    const thread = threadId === null ? undefined : threads.get(threadId);
    if (
      thread !== undefined &&
      checkpointRefsCollectible(thread, input.now, input.archivedRetentionDays)
    )
      remove.push(ref);
    else kept += 1;
  }
  return { remove, kept };
}

export interface CheckpointRefGcResult {
  readonly removed: number;
  readonly kept: number;
  /** Batches Git refused; their refs stay for the next pass. */
  readonly failedBatches: number;
}

/**
 * Removes the planned refs in one repository, a bounded transaction at a time.
 * Each deletion carries the listed object id, so a ref rewritten meanwhile
 * fails its batch instead of being removed.
 */
export const collectRepositoryCheckpointRefs = (input: {
  readonly cwd: string;
  readonly threads: ReadonlyArray<CheckpointRefGcThread>;
  readonly now: number;
  readonly store: Pick<CheckpointStoreShape, "deleteCheckpointRefs"> & {
    readonly listCheckpointRefs: NonNullable<CheckpointStoreShape["listCheckpointRefs"]>;
  };
  readonly batchSize?: number;
}) =>
  Effect.gen(function* () {
    const listed = yield* input.store.listCheckpointRefs({ cwd: input.cwd });
    const plan = planCheckpointRefGc({
      refs: Object.keys(listed),
      threads: input.threads,
      now: input.now,
    });
    const batchSize = Math.max(1, input.batchSize ?? CHECKPOINT_REF_GC_BATCH_SIZE);
    let removed = 0;
    let failedBatches = 0;
    for (let start = 0; start < plan.remove.length; start += batchSize) {
      const batch = plan.remove.slice(start, start + batchSize);
      const expectedOids: Record<string, string> = {};
      for (const ref of batch) expectedOids[ref] = listed[ref]!;
      const deleted = yield* input.store
        .deleteCheckpointRefs({
          cwd: input.cwd,
          checkpointRefs: batch.map((ref) => CheckpointRef.makeUnsafe(ref)),
          expectedOids,
        })
        .pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning("checkpoint ref batch was not removed", {
              refs: batch.length,
              error,
            }).pipe(Effect.as(false)),
          ),
        );
      if (deleted) removed += batch.length;
      else failedBatches += 1;
    }
    return {
      removed,
      kept: plan.kept + (plan.remove.length - removed),
      failedBatches,
    } satisfies CheckpointRefGcResult;
  });
