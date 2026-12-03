import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts";
import {
  applyServerSettingsPatch,
  providerInstanceSecretField,
} from "@t3tools/shared/serverSettings";

/**
 * Server settings writes that have been sent but not yet answered. `useSettings`
 * applies them on top of the cached server settings so a control reflects the
 * new value in the same frame instead of after the round trip.
 *
 * Limitation: in a project scope, `useSettings` replaces project-scoped keys with the
 * fetched project settings after applying these patches, so a global write to one of
 * those keys shows once project settings are fetched again.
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

/**
 * A write that never settles must not hide server pushes forever: after this long the
 * patch is dropped and the cached value shows again.
 */
export const PENDING_SERVER_SETTINGS_TIMEOUT_MS = 60_000;

/**
 * The patch as every settings reader may see it: secrets become their stored-reference
 * form (`""` plus the redacted flag), the way server replies carry them, so a raw key
 * stays in the write payload only.
 */
export function redactServerSettingsPatch(patch: ServerSettingsPatch): ServerSettingsPatch {
  let redacted = patch;
  if (patch.textGenerators) {
    redacted = {
      ...redacted,
      textGenerators: Object.fromEntries(
        Object.entries(patch.textGenerators).map(([id, generator]) => [
          id,
          generator.apiKey ? { ...generator, apiKey: "", apiKeyRedacted: true } : generator,
        ]),
      ),
    };
  }
  if (patch.providerInstances) {
    redacted = {
      ...redacted,
      providerInstances: Object.fromEntries(
        Object.entries(patch.providerInstances).map(([id, instance]) => {
          const secret = providerInstanceSecretField(instance?.driver);
          const config = instance?.config as Record<string, unknown> | undefined;
          if (!secret || !config || !config[secret.field]) return [id, instance];
          return [
            id,
            {
              ...instance,
              config: { ...config, [secret.field]: "", [secret.redactedField]: true },
            },
          ];
        }),
      ),
    } as ServerSettingsPatch;
  }
  return redacted;
}

/** Records a sent patch (redacted) and returns its id for `removePendingServerSettings`. */
export function addPendingServerSettings(patch: ServerSettingsPatch): number {
  const id = nextPatchId++;
  publish([...pendingPatches, { id, patch: redactServerSettingsPatch(patch) }]);
  setTimeout(() => removePendingServerSettings(id), PENDING_SERVER_SETTINGS_TIMEOUT_MS);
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
