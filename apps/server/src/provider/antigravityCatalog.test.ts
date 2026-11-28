import { describe, expect, it } from "vitest";
import type { AntigravityAuthState } from "./antigravityAuthSupport.ts";
import {
  antigravityCatalogFromState,
  antigravityCatalogModels,
  type AntigravityCatalog,
} from "./antigravityCatalog.ts";
import { buildAntigravityModels } from "./Layers/AntigravityProvider.ts";

const discovered = (): AntigravityCatalog => ({
  revision: 2,
  version: "1.5.15",
  choices: [
    { value: "carbon", name: "Carbon" },
    { value: "neon", name: "Neon" },
    { value: "orchestrator", name: "Orchestrator" },
    { value: "other", name: "Other" },
  ],
  thinking: new Map([
    [
      "neon",
      {
        levels: [
          { value: "low", name: "low" },
          { value: "high", name: "high" },
        ],
        defaultLevel: "high",
      },
    ],
    ["orchestrator", null],
    ["carbon", { levels: [{ value: "medium", name: "medium" }], defaultLevel: undefined }],
  ]),
  advertisedModes: ["auto"],
  lastSuccessAt: "2026-11-28T10:00:00.000Z",
  partial: true,
});

const stateWith = (
  catalog: AntigravityCatalog,
  overrides: Partial<AntigravityAuthState> = {},
): AntigravityAuthState => ({
  version: 1,
  revision: catalog.revision,
  verified: true,
  method: "oauth-personal",
  catalog: {
    revision: catalog.revision,
    version: catalog.version,
    autoAdvertised: true,
    method: "oauth-personal",
    models: antigravityCatalogModels(catalog),
  },
  ...overrides,
});

describe("Antigravity catalog restore", () => {
  it("stores levels only for models that were read", () => {
    expect(antigravityCatalogModels(discovered())).toEqual([
      {
        value: "carbon",
        name: "Carbon",
        thinking: { levels: [{ value: "medium", name: "medium" }] },
      },
      {
        value: "neon",
        name: "Neon",
        thinking: {
          levels: [
            { value: "low", name: "low" },
            { value: "high", name: "high" },
          ],
          defaultLevel: "high",
        },
      },
      { value: "orchestrator", name: "Orchestrator", thinking: null },
      { value: "other", name: "Other" },
    ]);
  });

  // The regression: the status cache was dropped for a configuration-fingerprint mismatch (a new
  // setting) and the first probe published only the placeholder. The catalog now comes from the
  // auth state on boot, rebuild and re-enable, whatever happened to the status cache.
  it("restores the stored catalog for the same revision and runtime version", () => {
    const source = discovered();
    const restored = antigravityCatalogFromState(stateWith(source), "1.5.15");
    expect(restored.choices).toEqual(source.choices);
    expect(restored.thinking).toEqual(source.thinking);
    expect(restored.advertisedModes).toEqual(["auto"]);
    // "other" was never read: partial, and reported as restored rather than discovered.
    expect(restored.partial).toBe(true);
    expect(restored.lastSuccessAt).toBeUndefined();
    expect(buildAntigravityModels(restored.choices, restored.thinking)).toEqual(
      buildAntigravityModels(source.choices, source.thinking),
    );
  });

  it("is complete when every stored model was read", () => {
    const source = discovered();
    source.thinking.set("other", null);
    expect(antigravityCatalogFromState(stateWith(source), "1.5.15").partial).toBe(false);
  });

  it("restores nothing after the account revision or the runtime version changed", () => {
    const source = discovered();
    const revised = antigravityCatalogFromState(stateWith(source, { revision: 3 }), "1.5.15");
    expect(revised.revision).toBe(3);
    expect(revised.choices).toEqual([]);
    const upgraded = antigravityCatalogFromState(stateWith(source), "1.5.16");
    expect(upgraded.version).toBe("1.5.16");
    expect(upgraded.choices).toEqual([]);
    expect(upgraded.advertisedModes).toBeUndefined();
  });

  it("restores nothing from a state written before models were stored", () => {
    const state = stateWith(discovered());
    const { models: _, ...identity } = state.catalog!;
    const restored = antigravityCatalogFromState({ ...state, catalog: identity }, "1.5.15");
    expect(restored.choices).toEqual([]);
    expect(restored.partial).toBe(false);
    // Auto is still carried by the identity alone.
    expect(restored.advertisedModes).toEqual(["auto"]);
  });
});
