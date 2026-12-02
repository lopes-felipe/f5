import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

/**
 * Server settings writes that have been sent but not yet answered. `useSettings`
 * applies them on top of the cached server settings so a control reflects the
 * new value in the same frame instead of after the round trip.
 */
export interface PendingServerSettingsPatch {
  readonly id: number;
  readonly patch: ServerSettingsPatch;
}

const EMPTY: ReadonlyArray<PendingServerSettingsPatch> = [];

let pendingPatches: ReadonlyArray<PendingServerSettingsPatch> = EMPTY;
let nextPatchId = 1;
const listeners = new Set<() => void>();

function publish(next: ReadonlyArray<PendingServerSettingsPatch>): void {
  pendingPatches = next.length === 0 ? EMPTY : next;
  for (const listener of listeners) listener();
}

/** The pending patches, oldest first. The array identity changes on every add or remove. */
export function readPendingServerSettings(): ReadonlyArray<PendingServerSettingsPatch> {
  return pendingPatches;
}

export function subscribePendingServerSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Records a sent patch and returns its id for `removePendingServerSettings`. */
export function addPendingServerSettings(patch: ServerSettingsPatch): number {
  const id = nextPatchId++;
  publish([...pendingPatches, { id, patch }]);
  return id;
}

export function removePendingServerSettings(id: number): void {
  if (!pendingPatches.some((entry) => entry.id === id)) return;
  publish(pendingPatches.filter((entry) => entry.id !== id));
}

/** The server settings as they will be once every pending patch is applied. */
export function applyPendingServerSettings(
  settings: ServerSettings,
  pending: ReadonlyArray<PendingServerSettingsPatch>,
): ServerSettings {
  let next = settings;
  for (const entry of pending) next = applyServerSettingsPatch(next, entry.patch);
  return next;
}

/** Test helper: drops every pending patch. */
export function resetPendingServerSettingsForTests(): void {
  publish(EMPTY);
}
