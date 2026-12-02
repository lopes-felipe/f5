import type { OrchestrationGetLatestSequenceResult } from "@t3tools/contracts";
import { raceWithAbort } from "@t3tools/shared/abortSignal";

/**
 * Safety-net full snapshot while nothing indicates divergence. A full snapshot
 * costs the backend seconds of synchronous SQL and ships the whole read model,
 * so it runs hourly and only while the window is visible. The same age bounds
 * how long a same-incarnation reconnect may resume by replay: both only bound
 * silent reducer divergence, and the server already caps replay size.
 */
export const PERIODIC_FULL_SYNC_INTERVAL_MS = 60 * 60_000;

/**
 * Whether a welcome may resume the same incarnation by replaying events instead
 * of fetching a full snapshot.
 */
export function canResumeWelcomeByReplay(input: {
  readonly connected: boolean;
  readonly previousIncarnation: string | undefined;
  readonly synchronizedIncarnation: string | undefined;
  readonly welcomeIncarnation: string | undefined;
  readonly now: number;
  readonly lastAuthoritativeSnapshotAt: number;
}): boolean {
  return (
    input.connected &&
    input.previousIncarnation !== undefined &&
    input.previousIncarnation === input.synchronizedIncarnation &&
    input.previousIncarnation === input.welcomeIncarnation &&
    input.now - input.lastAuthoritativeSnapshotAt < PERIODIC_FULL_SYNC_INTERVAL_MS
  );
}

interface ReconciliationDeps {
  readonly probe: () => Promise<OrchestrationGetLatestSequenceResult>;
  readonly committedSequence: () => number;
  readonly incarnation: () => string | undefined;
  readonly recoverIncarnation: (incarnation: string) => Promise<void>;
  readonly waitForSequence: (target: number, signal: AbortSignal) => Promise<void>;
  readonly syncSnapshot: () => Promise<void>;
  readonly connected: () => boolean;
  readonly subscribeConnection: (callback: () => void) => () => void;
  readonly scheduler: {
    setTimeout(callback: () => void, milliseconds: number): number;
    clearTimeout(id: number): void;
  };
  readonly now: () => number;
  /** A due periodic snapshot waits until the window is visible again. */
  readonly visible: () => boolean;
  /**
   * When the last authoritative snapshot was applied from any source (welcome,
   * gap or poison recovery). Such a snapshot also restarts the hourly timer, so
   * a reconnect snapshot is never followed by a periodic one.
   */
  readonly lastAuthoritativeSnapshotAt?: () => number;
}

/**
 * One fixed target per minute. Divergence (lag past the deadline or a new
 * incarnation) resynchronizes immediately; hourly visible snapshots still
 * detect silent reducer divergence.
 */
export function startSequenceReconciliation(deps: ReconciliationDeps) {
  let disposed = false;
  let active: AbortController | undefined;
  let lastFullSync = deps.now();
  const cancel = () => active?.abort();
  const unsubscribe = deps.subscribeConnection(() => {
    if (!deps.connected()) cancel();
  });
  let timer: number;
  const run = async () => {
    if (disposed || active || !deps.connected()) return;
    const controller = new AbortController();
    active = controller;
    let deadline: number | undefined;
    try {
      const target = await raceWithAbort(deps.probe(), controller.signal);
      if (controller.signal.aborted || disposed) return;
      if (target.backendIncarnation !== deps.incarnation()) {
        await deps.recoverIncarnation(target.backendIncarnation);
        lastFullSync = deps.now();
        return;
      }
      const lastSnapshot = Math.max(
        lastFullSync,
        deps.lastAuthoritativeSnapshotAt?.() ?? -Infinity,
      );
      if (deps.now() - lastSnapshot >= PERIODIC_FULL_SYNC_INTERVAL_MS && deps.visible()) {
        await deps.syncSnapshot();
        lastFullSync = deps.now();
        return;
      }
      if (deps.committedSequence() >= target.latestSequence) return;
      let expired = false;
      deadline = deps.scheduler.setTimeout(() => {
        expired = true;
        controller.abort();
      }, 5_000);
      try {
        await deps.waitForSequence(target.latestSequence, controller.signal);
      } catch (error) {
        if (!expired) throw error;
        if (!disposed && deps.connected()) {
          await deps.syncSnapshot();
          lastFullSync = deps.now();
        }
      }
    } catch {
      // Disconnect/probe failure cancels this cycle; welcome or the next probe recovers.
    } finally {
      if (deadline !== undefined) deps.scheduler.clearTimeout(deadline);
      if (active === controller) active = undefined;
    }
  };
  const schedule = () => {
    timer = deps.scheduler.setTimeout(() => {
      void run().finally(() => {
        if (!disposed) schedule();
      });
    }, 60_000);
  };
  schedule();
  return {
    run,
    dispose() {
      disposed = true;
      cancel();
      unsubscribe();
      deps.scheduler.clearTimeout(timer);
    },
  };
}
