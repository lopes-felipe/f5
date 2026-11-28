import type { AntigravityThinkingLevels } from "./acp/AntigravityAcpSupport.ts";
import type {
  AntigravityAuthState,
  AntigravityStoredCatalogModel,
} from "./antigravityAuthSupport.ts";
import { ANTIGRAVITY_STORED_CATALOG_MAX_MODELS } from "./antigravityAuthSupport.ts";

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

/** The catalog's models in storable form: account order, levels only for models that were read. */
export function antigravityCatalogModels(
  entry: AntigravityCatalog,
): AntigravityStoredCatalogModel[] {
  return entry.choices.slice(0, ANTIGRAVITY_STORED_CATALOG_MAX_MODELS).map((choice) => {
    if (!entry.thinking.has(choice.value)) return { value: choice.value, name: choice.name };
    const thinking = entry.thinking.get(choice.value) ?? null;
    return {
      value: choice.value,
      name: choice.name,
      thinking:
        thinking === null
          ? null
          : {
              levels: thinking.levels.map((level) => ({ value: level.value, name: level.name })),
              ...(thinking.defaultLevel ? { defaultLevel: thinking.defaultLevel } : {}),
            },
    };
  });
}
