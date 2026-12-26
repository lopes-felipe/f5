import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  readAntigravityAuthState,
  updateAntigravityAuthState,
  type AntigravityAuthState,
} from "./antigravityAuthSupport.ts";
import {
  antigravityCatalogFromState,
  antigravityCatalogModels,
  antigravityObservationApplies,
  withAntigravityCatalog,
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

describe("Antigravity catalog observations", () => {
  const entry = { revision: 2, version: "1.5.16" };
  it("discards a report from a session launched before an in-place runtime update", () => {
    expect(
      antigravityObservationApplies({ accountRevision: 2, runtimeVersion: "1.5.15" }, entry),
    ).toBe(false);
    expect(
      antigravityObservationApplies({ accountRevision: 2, runtimeVersion: "1.5.16" }, entry),
    ).toBe(true);
  });
  it("discards a report from an older account revision, and accepts unknown provenance", () => {
    expect(
      antigravityObservationApplies({ accountRevision: 1, runtimeVersion: "1.5.16" }, entry),
    ).toBe(false);
    expect(antigravityObservationApplies({}, entry)).toBe(true);
  });
});

describe("Antigravity catalog storage", () => {
  it("stores the entry's models with its identity", () => {
    const source = discovered();
    const base: AntigravityAuthState = {
      version: 1,
      revision: 2,
      verified: true,
      method: "oauth-personal",
    };
    expect(withAntigravityCatalog(base, source).catalog).toEqual({
      revision: 2,
      version: "1.5.15",
      autoAdvertised: true,
      method: "oauth-personal",
      models: antigravityCatalogModels(source),
    });
  });

  it("keeps stored models when the entry has no choices yet", () => {
    const source = discovered();
    const state = stateWith(source);
    const { catalog: _, ...withoutCatalog } = state;
    const empty = antigravityCatalogFromState(withoutCatalog, "1.5.15");
    expect(empty.choices).toEqual([]);
    expect(withAntigravityCatalog(state, empty).catalog?.models).toEqual(state.catalog?.models);
    // Not models stored for another runtime version.
    const upgraded = antigravityCatalogFromState(state, "1.5.16");
    expect(withAntigravityCatalog(state, upgraded).catalog?.models).toBeUndefined();
  });

  it("never writes into a state that moved to another account revision", () => {
    const state = stateWith(discovered(), { revision: 3 });
    expect(withAntigravityCatalog(state, discovered())).toBe(state);
  });

  it("reads back what it stores, so saving an unchanged catalog is a no-op", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "f5-agy-catalog-"));
    try {
      const source = discovered();
      // Blank and duplicate values, duplicate and blank levels, and a read with no usable level.
      source.choices = [
        ...source.choices,
        { value: " ", name: "Blank" },
        { value: "neon", name: "Again" },
      ];
      source.thinking.set("neon", {
        levels: [
          { value: "low", name: "low" },
          { value: "low", name: "dup" },
          { value: "", name: "blank" },
        ],
        defaultLevel: "low",
      });
      source.thinking.set("other", {
        levels: [{ value: " ", name: "blank" }],
        defaultLevel: undefined,
      });
      const saved = await updateAntigravityAuthState(directory, (state) =>
        withAntigravityCatalog({ ...state, revision: 2 }, source),
      );
      const read = await readAntigravityAuthState(directory);
      expect(read).toEqual(saved);
      expect(read.catalog?.models?.map((model) => model.value)).toEqual([
        "carbon",
        "neon",
        "orchestrator",
        "other",
      ]);
      expect(read.catalog?.models?.[1]?.thinking).toEqual({
        levels: [{ value: "low", name: "low" }],
        defaultLevel: "low",
      });
      expect(read.catalog?.models?.[3]?.thinking).toBeNull();
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
