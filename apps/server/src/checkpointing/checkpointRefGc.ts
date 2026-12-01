import { CheckpointRef } from "@t3tools/contracts";
import { Effect } from "effect";

import type { CheckpointStoreShape } from "./Services/CheckpointStore.ts";
import { CHECKPOINT_REFS_PREFIX } from "./Utils.ts";

/**
 * With storage cleanup on, archived threads keep full rewind for this long;
 * afterwards only their newest checkpoint per repository stays.
 */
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
 * Whether the collector removes checkpoint refs of a thread this profile
 * knows. Deleted threads always qualify (F5 has no undelete). Archived threads
 * qualify only when `archivedRetentionDays` is set (storage cleanup is on) and
 * they have been archived longer than that.
 */
export function checkpointRefsCollectible(
  thread: Pick<CheckpointRefGcThread, "deletedAt" | "archivedAt">,
  now: number,
  archivedRetentionDays: number | null,
): boolean {
  if (thread.deletedAt !== null) return true;
  if (thread.archivedAt === null || archivedRetentionDays === null) return false;
  const archivedAt = Date.parse(thread.archivedAt);
  return Number.isFinite(archivedAt) && now - archivedAt > archivedRetentionDays * DAY_MS;
}

export interface ParsedCheckpointRef {
  readonly threadId: string;
  readonly turn: number;
  /** `""` for the workspace root, else the nested repository's `-repo-<sha256>` suffix. */
  readonly scope: string;
}

const CHECKPOINT_REF_PATTERN = new RegExp(
  `^${CHECKPOINT_REFS_PREFIX}/([A-Za-z0-9_-]+)/turn/(0|[1-9][0-9]{0,8})(-repo-[0-9a-f]{64})?$`,
);

/**
 * Parses `<prefix>/<thread>/turn/<n>` with an optional nested-repository
 * `-repo-<sha256>` suffix. Anything else in the namespace is not ours to judge.
 */
export function parseCheckpointRef(ref: string): ParsedCheckpointRef | null {
  const match = CHECKPOINT_REF_PATTERN.exec(ref);
  if (!match) return null;
  const segment = match[1]!;
  const decoded = Buffer.from(segment, "base64url").toString("utf8");
  // Only an exact round trip proves the segment was produced by our encoder.
  if (!decoded || Buffer.from(decoded, "utf8").toString("base64url") !== segment) return null;
  return { threadId: decoded, turn: Number(match[2]), scope: match[3] ?? "" };
}

/** The thread id encoded in a well-formed checkpoint ref, else null. */
export function checkpointRefThreadId(ref: string): string | null {
  return parseCheckpointRef(ref)?.threadId ?? null;
}

export interface CheckpointRefGcPlan {
  readonly remove: ReadonlyArray<string>;
  readonly kept: number;
}

/**
 * Selects the refs to remove.
 * - Deleted threads lose every ref.
 * - Archived threads past the retention keep their newest turn per repository
 *   scope. Resuming an unarchived thread then finds its baseline instead of
 *   capturing today's workspace under an old turn's name, and older turns
 *   report their checkpoint as unavailable.
 * - Refs of threads this profile does not know are kept: another F5 profile
 *   can share the repository and its checkpoint namespace.
 */
export function planCheckpointRefGc(input: {
  readonly refs: ReadonlyArray<string>;
  readonly threads: ReadonlyArray<CheckpointRefGcThread>;
  readonly now: number;
  readonly archivedRetentionDays: number | null;
}): CheckpointRefGcPlan {
  const threads = new Map(input.threads.map((thread) => [thread.id, thread]));
  const candidates: Array<{ ref: string; parsed: ParsedCheckpointRef; deleted: boolean }> = [];
  // Newest turn per archived thread and scope.
  const newest = new Map<string, number>();
  let kept = 0;
  for (const ref of input.refs) {
    const parsed = parseCheckpointRef(ref);
    const thread = parsed === null ? undefined : threads.get(parsed.threadId);
    if (
      parsed === null ||
      thread === undefined ||
      !checkpointRefsCollectible(thread, input.now, input.archivedRetentionDays)
    ) {
      kept += 1;
      continue;
    }
    const deleted = thread.deletedAt !== null;
    candidates.push({ ref, parsed, deleted });
    if (!deleted) {
      const key = parsed.threadId + "\u0000" + parsed.scope;
      newest.set(key, Math.max(newest.get(key) ?? -1, parsed.turn));
    }
  }
  const remove: string[] = [];
  for (const { ref, parsed, deleted } of candidates) {
    if (!deleted && newest.get(parsed.threadId + "\u0000" + parsed.scope) === parsed.turn) {
      kept += 1;
      continue;
    }
    remove.push(ref);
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
 * Before each batch the plan is checked against the current threads, so a
 * thread unarchived meanwhile keeps its refs. Each deletion carries the listed
 * object id, so a ref rewritten meanwhile fails its batch instead of being
 * removed.
 */
export const collectRepositoryCheckpointRefs = <E, R>(input: {
  readonly cwd: string;
  /** The current threads; read once for the plan and again before every batch. */
  readonly readThreads: Effect.Effect<ReadonlyArray<CheckpointRefGcThread>, E, R>;
  readonly now: () => number;
  readonly archivedRetentionDays: number | null;
  readonly store: Pick<CheckpointStoreShape, "deleteCheckpointRefs"> & {
    readonly listCheckpointRefs: NonNullable<CheckpointStoreShape["listCheckpointRefs"]>;
  };
  readonly batchSize?: number;
}) =>
  Effect.gen(function* () {
    const listed = yield* input.store.listCheckpointRefs({ cwd: input.cwd });
    const refs = Object.keys(listed);
    const planFor = (threads: ReadonlyArray<CheckpointRefGcThread>) =>
      planCheckpointRefGc({
        refs,
        threads,
        now: input.now(),
        archivedRetentionDays: input.archivedRetentionDays,
      });
    const plan = planFor(yield* input.readThreads);
    const batchSize = Math.max(1, input.batchSize ?? CHECKPOINT_REF_GC_BATCH_SIZE);
    let removed = 0;
    let failedBatches = 0;
    for (let start = 0; start < plan.remove.length; start += batchSize) {
      const current = new Set(planFor(yield* input.readThreads).remove);
      const batch = plan.remove.slice(start, start + batchSize).filter((ref) => current.has(ref));
      if (batch.length === 0) continue;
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
      kept: refs.length - removed,
      failedBatches,
    } satisfies CheckpointRefGcResult;
  });
