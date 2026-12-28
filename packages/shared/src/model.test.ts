import {
  formatModelDisplayName,
  createReportedClaudeModelCapabilities,
  createReportedCodexModelCapabilities,
  resolveCodexEffectiveReasoningEffort,
  resolveModelCapabilities,
} from "./model";
import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import { ModelSelection } from "@t3tools/contracts";
import { createModelCapabilities, getProviderOptionDescriptors } from "./model";

it("accepts imported legacy Ultracode selections and translates them into effort plus a toggle", () => {
  const selection = Schema.decodeUnknownSync(ModelSelection)({
    instanceId: "claudeAgent",
    model: "claude-opus-5",
    options: [{ id: "effort", value: "ultracode" }],
  });
  const caps = createModelCapabilities({
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "ultracode", label: "Ultracode" },
        ],
      },
    ],
  });
  expect(getProviderOptionDescriptors({ caps, selections: selection.options })).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "effort", currentValue: "xhigh" }),
      expect.objectContaining({ id: "ultracode", currentValue: true }),
    ]),
  );
});
import {
  CLAUDE_CODE_EFFORT_OPTIONS,
  DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER,
  MODEL_OPTIONS_BY_PROVIDER,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
  type ProviderKind,
} from "@t3tools/contracts";

import {
  claudeModelOptionsToProviderOptionSelections,
  DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS,
  estimateContextTokensAfterMessageUpdate,
  estimateModelContextWindowTokens,
  estimateMessageContextCharacters,
  getClaudeContextWindowTokens,
  getDefaultModel,
  getEffectiveClaudeCodeEffort,
  getDefaultReasoningEffort,
  getModelOptions,
  getReasoningEffortOptions,
  normalizeClaudeModelOptions,
  normalizeClaudeContextWindow,
  normalizeModelSlug,
  normalizeCustomModelSlug,
  roughTokenEstimateFromCharacters,
  resolveSelectableModel,
  resolveCodexReasoningEffortForModel,
  resolveModelSlug,
  supportsClaudeAdaptiveReasoning,
  supportsClaudeContextWindow,
  supportsClaudeFastMode,
  supportsClaudeMaxEffort,
  supportsClaudeThinkingToggle,
  supportsClaudeUltrathinkKeyword,
} from "./model";

it.each(["opus", "sonnet"])(
  "uses native 1M context and medium effort for Claude %s 5.6",
  (family) => {
    const slug = `claude-${family}-5-6`;
    expect(normalizeModelSlug(`${family}-5.6`, "claudeAgent")).toBe(slug);
    expect(normalizeModelSlug(family, "claudeAgent")).toBe(`claude-${family}-5-5`);
    expect(estimateModelContextWindowTokens(slug, "claudeAgent")).toBe(1_000_000);
    expect(getDefaultReasoningEffort("claudeAgent", slug)).toBe("medium");
    expect(resolveModelCapabilities("claudeAgent", slug)).toMatchObject({
      supportsFastMode: false,
      supportsThinkingToggle: false,
      supportsContextWindow: false,
    });
    const reported = createReportedClaudeModelCapabilities({ value: slug, supportsFastMode: true });
    expect(resolveModelCapabilities("claudeAgent", slug, reported).supportsFastMode).toBe(true);
  },
);

describe("Claude Opus 5.5", () => {
  it.each(["opus", "claude-opus", "opus-5.5", "opus-5-5", "claude-opus-5.5", "claude-opus-5-5"])(
    "normalizes %s with stale context suffixes",
    (alias) => {
      for (const suffix of ["", "[1m]", "[200k]"]) {
        expect(normalizeModelSlug(` ${alias}${suffix} `, "claudeAgent")).toBe("claude-opus-5-5");
      }
    },
  );

  it("uses native 1M and six efforts without unsupported controls", () => {
    const model = "claude-opus-5-5";
    expect(estimateModelContextWindowTokens(model, "claudeAgent")).toBe(1_000_000);
    expect(getReasoningEffortOptions("claudeAgent", model)).toEqual(CLAUDE_CODE_EFFORT_OPTIONS);
    expect(getDefaultReasoningEffort("claudeAgent", model)).toBe("medium");
    expect(supportsClaudeFastMode(model)).toBe(true);
    expect(supportsClaudeContextWindow(model)).toBe(false);
    expect(supportsClaudeThinkingToggle(model)).toBe(false);
    expect(
      normalizeClaudeModelOptions(model, {
        effort: "xhigh",
        contextWindow: "200k",
        fastMode: true,
        thinking: false,
      }),
    ).toEqual({ effort: "xhigh", fastMode: true });
    expect(normalizeClaudeModelOptions(model, { effort: "medium" })).toBeUndefined();
  });
});

describe("Claude Fable 5.2", () => {
  it.each([
    "fable",
    "claude-fable",
    "fable-5.2",
    "fable-5-2",
    "claude-fable-5.2",
    "claude-fable-5-2",
  ])("normalizes %s with stale context suffixes", (alias) => {
    for (const suffix of ["", "[1m]", "[200k]"]) {
      expect(normalizeModelSlug(` ${alias}${suffix} `, "claudeAgent")).toBe("claude-fable-5-2");
    }
  });

  it("uses native 1M and six efforts without unsupported controls", () => {
    const model = "claude-fable-5-2";
    expect(estimateModelContextWindowTokens(model, "claudeAgent")).toBe(1_000_000);
    expect(getReasoningEffortOptions("claudeAgent", model)).toEqual(CLAUDE_CODE_EFFORT_OPTIONS);
    expect(getDefaultReasoningEffort("claudeAgent", model)).toBe("high");
    expect(supportsClaudeFastMode(model)).toBe(false);
    expect(supportsClaudeContextWindow(model)).toBe(false);
    expect(supportsClaudeThinkingToggle(model)).toBe(false);
    expect(
      normalizeClaudeModelOptions(model, {
        effort: "xhigh",
        contextWindow: "200k",
        fastMode: true,
        thinking: false,
      }),
    ).toEqual({ effort: "xhigh" });
    expect(normalizeClaudeModelOptions(model, { effort: "high" })).toBeUndefined();
  });
});

describe("Claude Fable 5.1", () => {
  it.each(["fable-5.1", "fable-5-1", "claude-fable-5.1", "claude-fable-5-1"])(
    "normalizes %s with stale context suffixes",
    (alias) => {
      for (const suffix of ["", "[1m]", "[200k]"]) {
        expect(normalizeModelSlug(` ${alias}${suffix} `, "claudeAgent")).toBe("claude-fable-5-1");
      }
    },
  );

  it("uses native 1M and six efforts without unsupported controls", () => {
    const model = "claude-fable-5-1";
    expect(estimateModelContextWindowTokens(model, "claudeAgent")).toBe(1_000_000);
    expect(getReasoningEffortOptions("claudeAgent", model)).toEqual(CLAUDE_CODE_EFFORT_OPTIONS);
    expect(getDefaultReasoningEffort("claudeAgent", model)).toBe("high");
    expect(supportsClaudeFastMode(model)).toBe(false);
    expect(supportsClaudeContextWindow(model)).toBe(false);
    expect(supportsClaudeThinkingToggle(model)).toBe(false);
    expect(
      normalizeClaudeModelOptions(model, {
        effort: "xhigh",
        contextWindow: "200k",
        fastMode: true,
        thinking: false,
      }),
    ).toEqual({ effort: "xhigh" });
    expect(normalizeClaudeModelOptions(model, { effort: "high" })).toBeUndefined();
  });
});

describe("normalizeCustomModelSlug", () => {
  it("cleans Claude context suffixes without migrating alias-shaped custom names", () => {
    expect(normalizeCustomModelSlug(" opus-5[1m] ", "claudeAgent")).toBe("opus-5");
    expect(normalizeCustomModelSlug(" opus-5[200k] ", "claudeAgent")).toBe("opus-5");
    expect(normalizeCustomModelSlug(" gpt-5.3 ", "codex")).toBe("gpt-5.3");
    expect(normalizeCustomModelSlug("custom[1m]", "opencode")).toBe("custom[1m]");
    expect(normalizeCustomModelSlug(" ")).toBeNull();
    expect(normalizeCustomModelSlug(null)).toBeNull();
  });
});

describe("normalizeModelSlug", () => {
  it("maps known aliases to canonical slugs", () => {
    expect(normalizeModelSlug("5.6")).toBe("gpt-5.6-sol");
    expect(normalizeModelSlug("gpt-5.6")).toBe("gpt-5.6-sol");
    expect(normalizeModelSlug("5.5")).toBe("gpt-5.5");
    expect(normalizeModelSlug("5.3")).toBe("gpt-5.3-codex");
    expect(normalizeModelSlug("gpt-5.3")).toBe("gpt-5.3-codex");
    expect(normalizeModelSlug("fable", "claudeAgent")).toBe("claude-fable-5-2");
    expect(normalizeModelSlug("fable-5", "claudeAgent")).toBe("claude-fable-5");
    expect(normalizeModelSlug("claude-fable", "claudeAgent")).toBe("claude-fable-5-2");
    expect(normalizeModelSlug("sonnet", "claudeAgent")).toBe("claude-sonnet-5-5");
    expect(normalizeModelSlug("sonnet-5", "claudeAgent")).toBe("claude-sonnet-5");
    expect(normalizeModelSlug("claude-sonnet-5.0", "claudeAgent")).toBe("claude-sonnet-5");
    expect(normalizeModelSlug("claude-sonnet-5-0", "claudeAgent")).toBe("claude-sonnet-5");
    expect(normalizeModelSlug("sonnet-4.6", "claudeAgent")).toBe("claude-sonnet-4-6");
    expect(normalizeModelSlug("opus", "claudeAgent")).toBe("claude-opus-5-5");
    expect(normalizeModelSlug("opus-5", "claudeAgent")).toBe("claude-opus-5");
    expect(normalizeModelSlug("claude-opus-5.0", "claudeAgent")).toBe("claude-opus-5");
    expect(normalizeModelSlug("claude-opus-5-0", "claudeAgent")).toBe("claude-opus-5");
    expect(normalizeModelSlug("opus-4.8", "claudeAgent")).toBe("claude-opus-4-8");
    expect(normalizeModelSlug("claude-opus-4.8", "claudeAgent")).toBe("claude-opus-4-8");
    expect(normalizeModelSlug("opus-4.6", "claudeAgent")).toBe("claude-opus-4-6");
    expect(normalizeModelSlug("opus-4.5", "claudeAgent")).toBe("claude-opus-4-5");
    expect(normalizeModelSlug("claude-opus-4.5", "claudeAgent")).toBe("claude-opus-4-5");
  });

  it("returns null for empty or missing values", () => {
    expect(normalizeModelSlug("")).toBeNull();
    expect(normalizeModelSlug("   ")).toBeNull();
    expect(normalizeModelSlug(null)).toBeNull();
    expect(normalizeModelSlug(undefined)).toBeNull();
  });

  it("preserves non-aliased model slugs", () => {
    expect(normalizeModelSlug("gpt-5.2")).toBe("gpt-5.2");
    expect(normalizeModelSlug("gpt-5.2-codex")).toBe("gpt-5.2-codex");
  });

  it("strips Claude Code context-window suffixes from Claude model slugs", () => {
    expect(normalizeModelSlug("claude-fable-5[1m]", "claudeAgent")).toBe("claude-fable-5");
    expect(normalizeModelSlug("claude-fable-5[200k]", "claudeAgent")).toBe("claude-fable-5");
    expect(normalizeModelSlug("opus-5[1m]", "claudeAgent")).toBe("claude-opus-5");
    expect(normalizeModelSlug("claude-opus-5[200k]", "claudeAgent")).toBe("claude-opus-5");
  });

  it("does not leak prototype properties as aliases", () => {
    expect(normalizeModelSlug("toString")).toBe("toString");
    expect(normalizeModelSlug("constructor")).toBe("constructor");
  });
});

describe("resolveModelSlug", () => {
  it("returns default only when the model is missing", () => {
    expect(resolveModelSlug(undefined)).toBe(DEFAULT_MODEL_BY_PROVIDER.codex);
    expect(resolveModelSlug(null)).toBe(DEFAULT_MODEL_BY_PROVIDER.codex);
  });

  it("preserves unknown custom models", () => {
    expect(resolveModelSlug("gpt-4.1")).toBe(DEFAULT_MODEL_BY_PROVIDER.codex);
    expect(resolveModelSlug("custom/internal-model")).toBe(DEFAULT_MODEL_BY_PROVIDER.codex);
  });

  it("resolves only supported model options", () => {
    for (const model of MODEL_OPTIONS_BY_PROVIDER.codex) {
      expect(resolveModelSlug(model.slug)).toBe(model.slug);
    }
  });
  it("keeps codex defaults for backward compatibility", () => {
    expect(getDefaultModel()).toBe(DEFAULT_MODEL_BY_PROVIDER.codex);
    expect(getModelOptions()).toEqual(MODEL_OPTIONS_BY_PROVIDER.codex);
  });

  it("makes Claude Opus 5.5 the Claude default while exposing prior releases", () => {
    expect(getDefaultModel("claudeAgent")).toBe(DEFAULT_MODEL_BY_PROVIDER.claudeAgent);
    expect(DEFAULT_MODEL_BY_PROVIDER.claudeAgent).toBe("claude-opus-5-5");
    expect(getModelOptions("claudeAgent").map((option) => option.slug)).toEqual([
      "claude-opus-5-5",
      "claude-opus-5-6",
      "claude-opus-5",
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-sonnet-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-opus-4-5",
      "claude-sonnet-4-6",
      "claude-haiku-5-5",
      "claude-haiku-4-5",
    ]);
  });

  it("makes GPT-6.1 Sol the Codex default and first catalog entry", () => {
    expect(DEFAULT_MODEL_BY_PROVIDER.codex).toBe("gpt-6.1-sol");
    expect(getModelOptions("codex").map((option) => option.slug)).toEqual([
      "gpt-6.1-sol",
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.5",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.3-codex",
      "gpt-5.3-codex-spark",
      "gpt-5.2-codex",
      "gpt-5.2",
    ]);
  });
});

it("only resolves persistent for an explicit catalog option", () => {
  for (const slug of [
    ...getModelOptions("codex").map((model) => model.slug),
    "openai.gpt-6.3-astra",
    "unknown",
  ]) {
    expect(getReasoningEffortOptions("codex", slug)).not.toContain("persistent");
  }
  const capabilities = (efforts: string[]) =>
    createReportedCodexModelCapabilities({
      model: "gpt-6.3-astra",
      defaultReasoningEffort: "persistent",
      supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
    });
  expect(resolveCodexEffectiveReasoningEffort("gpt-6.3-astra", "persistent")).toBe("ultra");
  expect(
    resolveCodexEffectiveReasoningEffort("gpt-6.3-astra", "persistent", capabilities(["ultra"])),
  ).toBe("ultra");
  const reported = capabilities(["persistent", "ultra"]);
  expect(resolveCodexEffectiveReasoningEffort("gpt-6.3-astra", "persistent", reported)).toBe(
    "persistent",
  );
  expect(resolveCodexEffectiveReasoningEffort("gpt-6.3-astra", undefined, reported)).toBe("ultra");
  // A restored descriptor may predate the catalog parser's default normalization.
  const restored = {
    ...reported,
    optionDescriptors: reported.optionDescriptors?.map((descriptor) =>
      descriptor.type === "select" && descriptor.id === "reasoningEffort"
        ? { ...descriptor, currentValue: "persistent" }
        : descriptor,
    ),
  };
  expect(resolveCodexEffectiveReasoningEffort("gpt-6.3-astra", undefined, restored)).toBe("ultra");
  expect(resolveCodexEffectiveReasoningEffort("gpt-6.3-astra", "persistent", restored)).toBe(
    "persistent",
  );
});

describe("resolveSelectableModel", () => {
  const options = [
    { slug: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
    { slug: "custom/internal-model", name: "Internal Model" },
  ];

  it("resolves exact slugs before names or aliases", () => {
    expect(resolveSelectableModel("codex", "custom/internal-model", options)).toBe(
      "custom/internal-model",
    );
  });

  it("resolves option names case-insensitively", () => {
    expect(resolveSelectableModel("codex", "internal model", options)).toBe(
      "custom/internal-model",
    );
  });

  it("normalizes aliases before checking available options", () => {
    expect(resolveSelectableModel("codex", "5.3", options)).toBe("gpt-5.3-codex");
  });

  it("rejects missing, empty, or unavailable values", () => {
    expect(resolveSelectableModel("codex", null, options)).toBeNull();
    expect(resolveSelectableModel("codex", "   ", options)).toBeNull();
    expect(resolveSelectableModel("codex", "gpt-5.5", options)).toBeNull();
  });
});

describe("model catalog invariants", () => {
  const providers = Object.keys(MODEL_OPTIONS_BY_PROVIDER) as ProviderKind[];
  const defaultMaps = [DEFAULT_MODEL_BY_PROVIDER, DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER] as const;

  it.each(providers)("keeps the %s text-generation default round-trippable", (provider) => {
    const model = DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER[provider];
    expect(normalizeModelSlug(model, provider)).toBe(model);
  });

  it.each(providers)("keeps %s built-in slugs unique and round-trippable", (provider) => {
    const slugs = MODEL_OPTIONS_BY_PROVIDER[provider].map((model) => model.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const slug of slugs) {
      expect(normalizeModelSlug(slug, provider)).toBe(slug);
    }
  });

  it.each(providers)("keeps %s defaults and aliases inside the built-in catalog", (provider) => {
    const slugs = new Set<string>(MODEL_OPTIONS_BY_PROVIDER[provider].map((model) => model.slug));
    for (const defaults of defaultMaps) {
      expect(slugs.has(defaults[provider])).toBe(true);
    }
    // Cursor's models come from the account's live catalog; its static list is only Auto,
    // and its aliases still normalize slugs stored by older versions.
    if (provider === "cursor") return;
    for (const target of Object.values(MODEL_SLUG_ALIASES_BY_PROVIDER[provider])) {
      expect(slugs.has(target)).toBe(true);
    }
  });
});

describe("getReasoningEffortOptions", () => {
  it("returns codex reasoning options for codex", () => {
    expect(getReasoningEffortOptions("codex")).toEqual([
      "ultra",
      "max",
      "xhigh",
      "high",
      "medium",
      "low",
    ]);
  });

  it("omits ultra from GPT-6 Astra while preserving the descending effort order", () => {
    expect(getReasoningEffortOptions("codex", "gpt-6-astra")).toEqual([
      "max",
      "xhigh",
      "high",
      "medium",
      "low",
    ]);
    expect(getReasoningEffortOptions("codex", "gpt-6-astra")).not.toContain("ultra");
  });

  it("keeps all Codex reasoning efforts for GPT-5.6 Sol", () => {
    expect(getReasoningEffortOptions("codex", "gpt-5.6-sol")).toEqual([
      "ultra",
      "max",
      "xhigh",
      "high",
      "medium",
      "low",
    ]);
  });

  it("clamps unsupported Codex efforts toward the nearest weaker supported effort", () => {
    expect(resolveCodexReasoningEffortForModel("gpt-6-astra", "ultra")).toBe("max");
    expect(resolveCodexReasoningEffortForModel("gpt-6-astra", "garbage")).toBe("high");
  });

  it("keeps provider-wide efforts available for custom Codex models", () => {
    expect(resolveCodexReasoningEffortForModel("custom/internal-model", "ultra")).toBe("ultra");
  });

  it("exposes full Claude Fable effort controls", () => {
    expect(getReasoningEffortOptions("claudeAgent", "claude-fable-5")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultrathink",
    ]);
  });

  it("exposes the full Claude Opus 5 effort ladder", () => {
    expect(getReasoningEffortOptions("claudeAgent", "claude-opus-5")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultrathink",
    ]);
  });

  it("exposes full Claude Sonnet 5 effort controls", () => {
    expect(getReasoningEffortOptions("claudeAgent", "claude-sonnet-5")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultrathink",
    ]);
  });

  it("keeps Opus 4.6 effort support without exposing xhigh", () => {
    expect(getReasoningEffortOptions("claudeAgent", "claude-opus-4-6")).toEqual([
      "low",
      "medium",
      "high",
      "max",
      "ultrathink",
    ]);
  });

  it("keeps Opus 4.5 effort support aligned with Opus 4.6", () => {
    expect(getReasoningEffortOptions("claudeAgent", "claude-opus-4-5")).toEqual([
      "low",
      "medium",
      "high",
      "max",
      "ultrathink",
    ]);
  });

  it("exposes full Claude Opus effort controls for Opus 4.7", () => {
    expect(getReasoningEffortOptions("claudeAgent", "claude-opus-4-7")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultrathink",
    ]);
  });

  it("exposes full Claude Opus effort controls for Opus 4.8", () => {
    expect(getReasoningEffortOptions("claudeAgent", "claude-opus-4-8")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultrathink",
    ]);
  });
});

describe("Claude capability predicates", () => {
  it("enables Opus 5 effort and Fast Mode without context or thinking toggles", () => {
    expect(supportsClaudeFastMode("claude-opus-5")).toBe(true);
    expect(supportsClaudeContextWindow("claude-opus-5")).toBe(false);
    expect(supportsClaudeMaxEffort("claude-opus-5")).toBe(true);
    expect(supportsClaudeAdaptiveReasoning("claude-opus-5")).toBe(true);
    expect(supportsClaudeThinkingToggle("claude-opus-5")).toBe(false);
    expect(supportsClaudeUltrathinkKeyword("claude-opus-5")).toBe(true);
  });

  it("enables Sonnet 5 adaptive effort and context controls", () => {
    expect(supportsClaudeFastMode("claude-sonnet-5")).toBe(false);
    expect(supportsClaudeContextWindow("claude-sonnet-5")).toBe(true);
    expect(supportsClaudeMaxEffort("claude-sonnet-5")).toBe(true);
    expect(supportsClaudeAdaptiveReasoning("claude-sonnet-5")).toBe(true);
    expect(supportsClaudeThinkingToggle("claude-sonnet-5")).toBe(false);
    expect(supportsClaudeUltrathinkKeyword("claude-sonnet-5")).toBe(true);
  });
  it("enables Claude Fable 5 effort capabilities while keeping fast mode and thinking off", () => {
    expect(supportsClaudeFastMode("claude-fable-5")).toBe(false);
    expect(supportsClaudeContextWindow("claude-fable-5")).toBe(true);
    expect(supportsClaudeMaxEffort("claude-fable-5")).toBe(true);
    expect(supportsClaudeAdaptiveReasoning("claude-fable-5")).toBe(true);
    expect(supportsClaudeThinkingToggle("claude-fable-5")).toBe(false);
    expect(supportsClaudeUltrathinkKeyword("claude-fable-5")).toBe(true);
  });

  it("enables Claude Opus 4.7 effort capabilities while keeping fast mode off", () => {
    expect(supportsClaudeFastMode("claude-opus-4-7")).toBe(false);
    expect(supportsClaudeMaxEffort("claude-opus-4-7")).toBe(true);
    expect(supportsClaudeAdaptiveReasoning("claude-opus-4-7")).toBe(true);
    expect(supportsClaudeThinkingToggle("claude-opus-4-7")).toBe(false);
    expect(supportsClaudeUltrathinkKeyword("claude-opus-4-7")).toBe(true);
  });

  it("enables Claude Opus 4.8 effort capabilities without built-in Fast Mode", () => {
    // Deprecated by Anthropic (removed 2026-11-30); only an executable report enables it.
    expect(supportsClaudeFastMode("claude-opus-4-8")).toBe(false);
    expect(supportsClaudeMaxEffort("claude-opus-4-8")).toBe(true);
    expect(supportsClaudeAdaptiveReasoning("claude-opus-4-8")).toBe(true);
    expect(supportsClaudeThinkingToggle("claude-opus-4-8")).toBe(false);
    expect(supportsClaudeUltrathinkKeyword("claude-opus-4-8")).toBe(true);
  });

  it("keeps Claude Opus 4.6 effort capabilities while disabling Fast Mode", () => {
    expect(supportsClaudeFastMode("claude-opus-4-6")).toBe(false);
    expect(supportsClaudeMaxEffort("claude-opus-4-6")).toBe(true);
    expect(supportsClaudeAdaptiveReasoning("claude-opus-4-6")).toBe(true);
    expect(supportsClaudeThinkingToggle("claude-opus-4-6")).toBe(false);
    expect(supportsClaudeUltrathinkKeyword("claude-opus-4-6")).toBe(true);
  });

  it("keeps Claude Opus 4.5 effort capabilities while disabling Fast Mode", () => {
    expect(supportsClaudeFastMode("claude-opus-4-5")).toBe(false);
    expect(supportsClaudeContextWindow("claude-opus-4-5")).toBe(false);
    expect(supportsClaudeMaxEffort("claude-opus-4-5")).toBe(true);
    expect(supportsClaudeAdaptiveReasoning("claude-opus-4-5")).toBe(true);
    expect(supportsClaudeThinkingToggle("claude-opus-4-5")).toBe(false);
    expect(supportsClaudeUltrathinkKeyword("claude-opus-4-5")).toBe(true);
  });
});

describe("getDefaultReasoningEffort", () => {
  it("returns provider-scoped defaults", () => {
    expect(getDefaultReasoningEffort("codex")).toBe("high");
  });

  it("uses model-aware Claude defaults", () => {
    expect(getDefaultReasoningEffort("claudeAgent", "claude-opus-5")).toBe("high");
    expect(getDefaultReasoningEffort("claudeAgent", "claude-fable-5")).toBe("high");
    expect(getDefaultReasoningEffort("claudeAgent", "claude-opus-4-8")).toBe("xhigh");
    expect(getDefaultReasoningEffort("claudeAgent", "claude-opus-4-7")).toBe("xhigh");
    expect(getDefaultReasoningEffort("claudeAgent", "claude-opus-4-6")).toBe("high");
    expect(getDefaultReasoningEffort("claudeAgent", "claude-opus-4-5")).toBe("high");
    expect(getDefaultReasoningEffort("claudeAgent", "claude-sonnet-4-6")).toBe("high");
  });
});

describe("getEffectiveClaudeCodeEffort", () => {
  it("passes through explicit Claude session effort levels except ultrathink", () => {
    expect(getEffectiveClaudeCodeEffort("xhigh")).toBe("xhigh");
    expect(getEffectiveClaudeCodeEffort("max")).toBe("max");
    expect(getEffectiveClaudeCodeEffort("ultrathink")).toBeNull();
  });
});

describe("estimateModelContextWindowTokens", () => {
  it("returns the configured context windows for known models", () => {
    expect(estimateModelContextWindowTokens("gpt-6.1-sol")).toBe(1_050_000);
    expect(estimateModelContextWindowTokens("gpt-6-astra")).toBe(1_050_000);
    expect(estimateModelContextWindowTokens("gpt-5.6-sol")).toBe(1_050_000);
    expect(estimateModelContextWindowTokens("gpt-5.6")).toBe(1_050_000);
    expect(estimateModelContextWindowTokens("gpt-5.5")).toBe(1_050_000);
    expect(estimateModelContextWindowTokens("gpt-5.4")).toBe(1_050_000);
    expect(estimateModelContextWindowTokens("gpt-5.4-mini")).toBe(400_000);
    expect(estimateModelContextWindowTokens("claude-fable-5")).toBe(1_000_000);
    expect(estimateModelContextWindowTokens("claude-opus-5")).toBe(1_000_000);
    expect(estimateModelContextWindowTokens("claude-opus-4-8")).toBe(1_000_000);
    expect(estimateModelContextWindowTokens("claude-opus-4-7")).toBe(1_000_000);
    expect(estimateModelContextWindowTokens("claude-opus-4-5")).toBe(1_000_000);
    expect(estimateModelContextWindowTokens("claude-sonnet-4-6")).toBe(1_000_000);
  });

  it("falls back to the default window for unknown or missing models", () => {
    expect(estimateModelContextWindowTokens("custom-model")).toBe(
      DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS,
    );
    expect(estimateModelContextWindowTokens(undefined)).toBe(DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS);
  });

  it("respects the explicit provider when resolving aliases", () => {
    expect(estimateModelContextWindowTokens("gpt-5.3", "codex")).toBe(400_000);
    expect(estimateModelContextWindowTokens("opus", "claudeAgent")).toBe(1_000_000);
    expect(estimateModelContextWindowTokens("sonnet", "claudeAgent")).toBe(1_000_000);
    expect(estimateModelContextWindowTokens("claude-fable-5[1m]", "claudeAgent")).toBe(1_000_000);
  });
});

describe("Claude context window options", () => {
  it("normalizes supported Claude context-window values", () => {
    expect(normalizeClaudeContextWindow("200k")).toBe("200k");
    expect(normalizeClaudeContextWindow(" 1M ")).toBe("1m");
    expect(normalizeClaudeContextWindow("2m")).toBeUndefined();
  });

  it("maps Claude context windows to token windows", () => {
    expect(getClaudeContextWindowTokens("200k")).toBe(200_000);
    expect(getClaudeContextWindowTokens("1m")).toBe(1_000_000);
  });

  it("preserves explicit context windows when normalizing Claude options", () => {
    expect(
      normalizeClaudeModelOptions("claude-fable-5", {
        effort: "max",
        contextWindow: "200k",
      }),
    ).toEqual({ effort: "max", contextWindow: "200k" });
    expect(
      normalizeClaudeModelOptions("claude-fable-5", {
        contextWindow: "1m",
      }),
    ).toEqual({ contextWindow: "1m" });
    expect(
      normalizeClaudeModelOptions("claude-haiku-4-5", {
        contextWindow: "1m",
      }),
    ).toBeUndefined();
  });

  it("converts Claude model options to provider option selections", () => {
    expect(
      claudeModelOptionsToProviderOptionSelections({
        effort: "max",
        contextWindow: "1m",
      }),
    ).toEqual([
      { id: "effort", value: "max" },
      { id: "contextWindow", value: "1m" },
    ]);
    expect(
      claudeModelOptionsToProviderOptionSelections(
        {
          contextWindow: "1m",
        },
        "claude-haiku-4-5",
      ),
    ).toBeUndefined();
  });
});

describe("estimateMessageContextCharacters", () => {
  it("counts text, reasoning text, and attachment names", () => {
    expect(
      estimateMessageContextCharacters({
        text: "Hello",
        reasoningText: "thinking",
        attachmentNames: ["diagram.png", "notes.md"],
      }),
    ).toBe("Hello".length + "thinking".length + "diagram.png, notes.md".length);
  });
});

describe("estimateContextTokensAfterMessageUpdate", () => {
  it("seeds the estimate from a full character total when no snapshot exists", () => {
    expect(
      estimateContextTokensAfterMessageUpdate({
        previousEstimatedContextTokens: null,
        nextMessageCharacters: 12,
        fallbackTotalCharacters: 40,
      }),
    ).toBe(roughTokenEstimateFromCharacters(40));
  });

  it("applies signed deltas when incrementally updating an existing snapshot", () => {
    expect(
      estimateContextTokensAfterMessageUpdate({
        previousEstimatedContextTokens: 1_000,
        previousMessageCharacters: 20,
        nextMessageCharacters: 36,
      }),
    ).toBe(1_004);

    expect(
      estimateContextTokensAfterMessageUpdate({
        previousEstimatedContextTokens: 1_000,
        previousMessageCharacters: 36,
        nextMessageCharacters: 20,
      }),
    ).toBe(996);
  });
});

describe("GPT-6.1 Sol", () => {
  it("supports every Codex effort with High as the default", () => {
    expect(getReasoningEffortOptions("codex", "gpt-6.1-sol")).toEqual([
      "ultra",
      "max",
      "xhigh",
      "high",
      "medium",
      "low",
    ]);
    expect(resolveCodexReasoningEffortForModel("gpt-6.1-sol", "ultra")).toBe("ultra");
    expect(getDefaultReasoningEffort("codex", "gpt-6.1-sol")).toBe("high");
  });
  it.each(["6.1", "gpt-6.1"])("normalizes %s to Sol", (alias) => {
    expect(normalizeModelSlug(alias, "codex")).toBe("gpt-6.1-sol");
  });
});

describe("runtime model currency", () => {
  it.each([
    ["claudeAgent", "claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claudeAgent", "claude-opus-6", "Claude Opus 6"],
    ["claudeAgent", "claude-sonnet-4-20250514", "Claude Sonnet 4"],
    ["codex", "gpt-6-sol", "GPT-6 Sol"],
    ["codex", "gpt-5.3-codex-spark", "GPT-5.3 Codex Spark"],
    ["codex", "internal", undefined],
  ])("formats %s %s", (provider, slug, name) => {
    expect(formatModelDisplayName(provider!, slug!)).toBe(name);
  });
  it("preserves explicit empty effort reports and absent fallback", () => {
    const model = "claude-sonnet-5-5";
    const empty = createReportedClaudeModelCapabilities({
      value: model,
      supportedEffortLevels: [],
    });
    expect(resolveModelCapabilities("claudeAgent", model, empty).effortOptions).toEqual([]);
    const absent = createReportedClaudeModelCapabilities({ value: model });
    expect(resolveModelCapabilities("claudeAgent", model, absent).effortOptions).toContain("max");
    const low = createReportedClaudeModelCapabilities({
      value: model,
      supportedEffortLevels: ["low"],
    });
    expect(resolveModelCapabilities("claudeAgent", model, low).effortOptions).toEqual(["low"]);
  });
  it("maps priority to fast mode", () => {
    expect(
      createReportedCodexModelCapabilities({ model: "gpt-new", serviceTiers: [{ id: "priority" }] })
        .supportsFastMode,
    ).toBe(true);
  });
  it("normalizes new aliases and metadata", () => {
    expect(normalizeModelSlug("6")).toBe("gpt-6-sol");
    expect(normalizeModelSlug("6-luna")).toBe("gpt-6-luna");
    expect(normalizeModelSlug("haiku", "claudeAgent")).toBe("claude-haiku-5-5");
    expect(getDefaultReasoningEffort("claudeAgent", "claude-haiku-5-5")).toBe("medium");
    expect(getDefaultReasoningEffort("claudeAgent", "claude-sonnet-5-5")).toBe("high");
    expect(estimateModelContextWindowTokens("claude-future-9", "claudeAgent")).toBe(200_000);
  });
});

it("keeps ultrathink synthetic only when reported max is available", () => {
  const model = "claude-sonnet-4-6";
  const absent = createReportedClaudeModelCapabilities({ value: model });
  expect(resolveModelCapabilities("claudeAgent", model, absent).effortOptions).toContain(
    "ultrathink",
  );
  const reported = createReportedClaudeModelCapabilities({
    value: model,
    supportedEffortLevels: ["low", "medium", "high"],
  });
  expect(resolveModelCapabilities("claudeAgent", model, reported).effortOptions).toEqual([
    "low",
    "medium",
    "high",
  ]);
  expect(normalizeClaudeModelOptions(model, { effort: "ultrathink" }, reported)).toBeUndefined();
});
