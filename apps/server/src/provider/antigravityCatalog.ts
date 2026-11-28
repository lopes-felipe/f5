import type { AntigravityThinkingLevels } from "./acp/AntigravityAcpSupport.ts";
import type {
  AntigravityAuthState,
  AntigravityStoredCatalogModel,
} from "./antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_STORED_CATALOG_MAX_LEVELS,
  ANTIGRAVITY_STORED_CATALOG_MAX_MODELS,
  normalizeAntigravityStoredChoices,
} from "./antigravityAuthSupport.ts";

/** The in-memory model catalog for one account revision and runtime version. */
export interface AntigravityCatalog {
  readonly revision: number;
  readonly version: string | null;
  choices: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  /** `undefined` for a model never observed; `null` for a model with no thinking control. */
  readonly thinking: Map<string, AntigravityThinkingLevels | null>;
  advertisedModes: ReadonlyArray<string> | undefined;
  lastSuccessAt: string | undefined;
  partial: boolean;
}

/** The stored catalog, when it was recorded under the state's revision and this runtime version. */
export function rememberedAntigravityCatalog(
  state: AntigravityAuthState,
  version: string | null,
): AntigravityAuthState["catalog"] {
  return state.catalog &&
    state.catalog.revision === state.revision &&
    state.catalog.version === version
    ? state.catalog
    : undefined;
}

/**
 * Whether a session's catalog report belongs to `entry`. A session from an older account
 * revision can still report after the account advanced, and a session launched before an
 * in-place runtime update reports the old runtime's catalog; neither may be stored as current.
 * An unknown revision or launch version is accepted.
 */
export function antigravityObservationApplies(
  observation: {
    readonly accountRevision?: number | undefined;
    readonly runtimeVersion?: string | null | undefined;
  },
  entry: Pick<AntigravityCatalog, "revision" | "version">,
): boolean {
  return (
    (observation.accountRevision === undefined || observation.accountRevision === entry.revision) &&
    (observation.runtimeVersion === undefined || observation.runtimeVersion === entry.version)
  );
}

/** Complete only when every advertised model's levels were read (`null` counts as read). */
export function isAntigravityCatalogPartial(entry: AntigravityCatalog): boolean {
  return entry.choices.some((choice) => !entry.thinking.has(choice.value));
}

/**
 * A fresh catalog for the state's current revision and this runtime version, seeded from the
 * stored models when they were recorded under the same revision and version. A restored catalog
 * has no `lastSuccessAt`, so the provider card reports it as restored rather than discovered.
 */
export function antigravityCatalogFromState(
  state: AntigravityAuthState,
  version: string | null,
): AntigravityCatalog {
  // Native Auto stays offered across restarts and reconnects while the runtime version and
  // sign-in method that advertised it are unchanged, so saved Auto threads and scheduled tasks
  // keep starting; a session that no longer offers it falls back to Supervised with one warning.
  const autoCarried =
    state.catalog?.autoAdvertised === true &&
    state.catalog.version === version &&
    state.catalog.method !== undefined &&
    state.catalog.method === state.method;
  const entry: AntigravityCatalog = {
    revision: state.revision,
    version,
    choices: [],
    thinking: new Map(),
    advertisedModes: autoCarried ? ["auto"] : undefined,
    lastSuccessAt: undefined,
    partial: false,
  };
  const stored = rememberedAntigravityCatalog(state, version)?.models;
  if (!stored?.length) return entry;
  entry.choices = stored.map((model) => ({ value: model.value, name: model.name }));
  for (const model of stored) {
    if (model.thinking === undefined) continue;
    entry.thinking.set(
      model.value,
      model.thinking === null
        ? null
        : { levels: model.thinking.levels, defaultLevel: model.thinking.defaultLevel },
    );
  }
  entry.partial = isAntigravityCatalogPartial(entry);
  return entry;
}

/**
 * The auth state with `entry` stored as its catalog. A state that moved to another account
 * revision is returned unchanged, and an entry with no choices yet keeps the models stored for
 * the same revision and runtime version.
 */
export function withAntigravityCatalog(
  state: AntigravityAuthState,
  entry: AntigravityCatalog,
): AntigravityAuthState {
  if (state.revision !== entry.revision) return state;
  const models =
    entry.choices.length > 0
      ? antigravityCatalogModels(entry)
      : rememberedAntigravityCatalog(state, entry.version)?.models;
  return {
    ...state,
    catalog: {
      revision: entry.revision,
      version: entry.version,
      autoAdvertised: entry.advertisedModes?.includes("auto") ?? false,
      ...(state.method ? { method: state.method } : {}),
      ...(models?.length ? { models } : {}),
    },
  };
}

/**
 * The catalog's models in storable form: account order, levels only for models that were read.
 * Normalized with the rule decoding applies, so an unchanged catalog reads back equal and a save
 * of it is a no-op.
 */
export function antigravityCatalogModels(
  entry: AntigravityCatalog,
): AntigravityStoredCatalogModel[] {
  const choices = normalizeAntigravityStoredChoices(
    entry.choices,
    ANTIGRAVITY_STORED_CATALOG_MAX_MODELS,
  );
  return choices.map((choice) => {
    if (!entry.thinking.has(choice.value)) return { value: choice.value, name: choice.name };
    const thinking = entry.thinking.get(choice.value) ?? null;
    const levels = normalizeAntigravityStoredChoices(
      thinking?.levels ?? [],
      ANTIGRAVITY_STORED_CATALOG_MAX_LEVELS,
    ).map((level) => ({ value: level.value, name: level.name }));
    return {
      value: choice.value,
      name: choice.name,
      // Read with no usable level shows no control, the same as a model without one.
      thinking:
        thinking === null || levels.length === 0
          ? null
          : {
              levels,
              ...(thinking.defaultLevel?.trim() ? { defaultLevel: thinking.defaultLevel } : {}),
            },
    };
  });
}
