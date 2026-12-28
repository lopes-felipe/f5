import { Effect, Schema, SchemaTransformation } from "effect";
import { TrimmedNonEmptyString } from "./baseSchemas";
import { ProviderKind } from "./orchestration";

export const CODEX_STATIC_REASONING_EFFORT_OPTIONS = [
  "ultra",
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
] as const;
export const CODEX_REASONING_EFFORT_OPTIONS = [
  "persistent",
  ...CODEX_STATIC_REASONING_EFFORT_OPTIONS,
] as const;
export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORT_OPTIONS)[number];
export const CLAUDE_CODE_EFFORT_OPTIONS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultrathink",
] as const;
export type ClaudeCodeEffort = (typeof CLAUDE_CODE_EFFORT_OPTIONS)[number];
export const CURSOR_REASONING_OPTIONS = ["low", "medium", "high", "max", "xhigh"] as const;
export type CursorReasoningOption = (typeof CURSOR_REASONING_OPTIONS)[number];
export const MUSE_REASONING_EFFORT_OPTIONS = ["low", "medium", "high"] as const;
export type MuseReasoningEffort = (typeof MUSE_REASONING_EFFORT_OPTIONS)[number];
export type ProviderReasoningEffort =
  | CodexReasoningEffort
  | ClaudeCodeEffort
  | CursorReasoningOption
  | MuseReasoningEffort;

export const CodexModelOptions = Schema.Struct({
  cyberAccessProgram: Schema.optional(Schema.Literals(["standard", "daybreakBlue", "daybreakRed"])),
  reasoningEffort: Schema.optional(Schema.Literals(CODEX_REASONING_EFFORT_OPTIONS)),
  fastMode: Schema.optional(Schema.Boolean),
});
export type CodexModelOptions = typeof CodexModelOptions.Type;

export const ClaudeModelOptions = Schema.Struct({
  ultracode: Schema.optional(Schema.Boolean),
  thinking: Schema.optional(Schema.Boolean),
  effort: Schema.optional(Schema.Literals(CLAUDE_CODE_EFFORT_OPTIONS)),
  fastMode: Schema.optional(Schema.Boolean),
  contextWindow: Schema.optional(Schema.String),
});
export type ClaudeModelOptions = typeof ClaudeModelOptions.Type;

export const CursorModelOptions = Schema.Struct({
  reasoning: Schema.optional(Schema.Literals(CURSOR_REASONING_OPTIONS)),
  fastMode: Schema.optional(Schema.Boolean),
  thinking: Schema.optional(Schema.Boolean),
  contextWindow: Schema.optional(Schema.String),
});
export type CursorModelOptions = typeof CursorModelOptions.Type;

export const OpenCodeModelOptions = Schema.Struct({
  variant: Schema.optional(TrimmedNonEmptyString),
  agent: Schema.optional(TrimmedNonEmptyString),
});
export type OpenCodeModelOptions = typeof OpenCodeModelOptions.Type;

export const MuseModelOptions = Schema.Struct({
  reasoningEffort: Schema.optional(Schema.Literals(MUSE_REASONING_EFFORT_OPTIONS)),
});
export type MuseModelOptions = typeof MuseModelOptions.Type;

export const PI_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export const PiModelOptions = Schema.Struct({
  thinking: Schema.optional(Schema.Literals(PI_THINKING_LEVELS)),
});
export type PiModelOptions = typeof PiModelOptions.Type;

/** Antigravity thinking level: a value the selected model lists in its `thought_level` option. */
export const AntigravityModelOptions = Schema.Struct({
  thinking: Schema.optional(TrimmedNonEmptyString),
});
export type AntigravityModelOptions = typeof AntigravityModelOptions.Type;

export const ProviderModelOptions = Schema.Struct({
  codex: Schema.optional(CodexModelOptions),
  claudeAgent: Schema.optional(ClaudeModelOptions),
  cursor: Schema.optional(CursorModelOptions),
  opencode: Schema.optional(OpenCodeModelOptions),
  grok: Schema.optional(Schema.Struct({})),
  antigravity: Schema.optional(AntigravityModelOptions),
  muse: Schema.optional(MuseModelOptions),
  acp: Schema.optional(Schema.Struct({})),
  pi: Schema.optional(PiModelOptions),
});
export type ProviderModelOptions = typeof ProviderModelOptions.Type;

export const ProviderOptionDescriptorType = Schema.Literals(["select", "boolean"]);
export type ProviderOptionDescriptorType = typeof ProviderOptionDescriptorType.Type;

export const ProviderOptionChoice = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  isDefault: Schema.optional(Schema.Boolean),
});
export type ProviderOptionChoice = typeof ProviderOptionChoice.Type;

const ProviderOptionDescriptorBase = {
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
} as const;

export const SelectProviderOptionDescriptor = Schema.Struct({
  ...ProviderOptionDescriptorBase,
  type: Schema.Literal("select"),
  options: Schema.Array(ProviderOptionChoice),
  currentValue: Schema.optional(TrimmedNonEmptyString),
  promptInjectedValues: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type SelectProviderOptionDescriptor = typeof SelectProviderOptionDescriptor.Type;

export const BooleanProviderOptionDescriptor = Schema.Struct({
  ...ProviderOptionDescriptorBase,
  type: Schema.Literal("boolean"),
  currentValue: Schema.optional(Schema.Boolean),
});
export type BooleanProviderOptionDescriptor = typeof BooleanProviderOptionDescriptor.Type;

export const ProviderOptionDescriptor = Schema.Union([
  SelectProviderOptionDescriptor,
  BooleanProviderOptionDescriptor,
]);
export type ProviderOptionDescriptor = typeof ProviderOptionDescriptor.Type;

export const ProviderOptionSelectionValue = Schema.Union([TrimmedNonEmptyString, Schema.Boolean]);
export type ProviderOptionSelectionValue = typeof ProviderOptionSelectionValue.Type;

export const ProviderOptionSelection = Schema.Struct({
  id: TrimmedNonEmptyString,
  value: ProviderOptionSelectionValue,
});
export type ProviderOptionSelection = typeof ProviderOptionSelection.Type;

const LegacyProviderOptionSelectionsObject = Schema.Record(Schema.String, Schema.Unknown);

const ProviderOptionSelectionsFromLegacyObject = LegacyProviderOptionSelectionsObject.pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformOrFail({
      decode: (record) => Effect.succeed(coerceLegacyOptionsObjectToArray(record)),
      encode: (selections) => Effect.succeed(canonicalSelectionsToLegacyObject(selections)),
    }),
  ),
);

export const ProviderOptionSelections = Schema.Union([
  Schema.Array(ProviderOptionSelection),
  ProviderOptionSelectionsFromLegacyObject,
]);
export type ProviderOptionSelections = typeof ProviderOptionSelections.Type;

function coerceLegacyOptionsObjectToArray(
  record: Record<string, unknown>,
): ReadonlyArray<ProviderOptionSelection> {
  const entries: Array<ProviderOptionSelection> = [];
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const id = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!id) continue;
    if (typeof rawValue === "string") {
      const trimmed = rawValue.trim();
      if (trimmed) entries.push({ id, value: trimmed });
    } else if (typeof rawValue === "boolean") {
      entries.push({ id, value: rawValue });
    }
  }
  return entries;
}

function canonicalSelectionsToLegacyObject(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const { id, value } of selections) {
    out[id] = value;
  }
  return out;
}

export const ModelServiceTier = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
});
export type ModelServiceTier = typeof ModelServiceTier.Type;

export const ModelCapabilitiesSource = Schema.Literals(["built-in", "reported"]);
export type ModelCapabilitiesSource = typeof ModelCapabilitiesSource.Type;

export const ModelCapabilities = Schema.Struct({
  inputModalities: Schema.optional(Schema.Array(Schema.Literals(["text", "image", "audio"]))),
  optionDescriptors: Schema.optional(Schema.Array(ProviderOptionDescriptor)),
  /**
   * `reported` when the executable (Claude SDK initialization, Codex
   * `model/list`) described this model. Reported capabilities override
   * built-in metadata for the same slug; absent means built-in.
   */
  source: Schema.optional(ModelCapabilitiesSource),
  /**
   * Explicit executable reports. Each is tri-state: `true`/`false` when the
   * executable said so, absent when it did not report the fact (F5 metadata
   * then decides).
   */
  supportsEffort: Schema.optional(Schema.Boolean),
  supportsFastMode: Schema.optional(Schema.Boolean),
  supportsAdaptiveThinking: Schema.optional(Schema.Boolean),
  supportsAutoMode: Schema.optional(Schema.Boolean),
  serviceTiers: Schema.optional(Schema.Array(ModelServiceTier)),
  defaultServiceTier: Schema.optional(TrimmedNonEmptyString),
  /** Model the executable recommends upgrading to; advisory only. */
  upgradeTo: Schema.optional(TrimmedNonEmptyString),
});
export type ModelCapabilities = typeof ModelCapabilities.Type;

type ModelOption = {
  readonly slug: string;
  readonly name: string;
};

export const MODEL_OPTIONS_BY_PROVIDER = {
  codex: [
    // NOTE: first codex entry must equal DEFAULT_MODEL_BY_PROVIDER.codex.
    { slug: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
    { slug: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
    { slug: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
    { slug: "gpt-6-astra", name: "GPT-6 Astra" },
    { slug: "gpt-6-sol", name: "GPT-6 Sol" },
    { slug: "gpt-6-luna", name: "GPT-6 Luna" },
    { slug: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { slug: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
    { slug: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
    { slug: "gpt-5.5", name: "GPT-5.5" },
    { slug: "gpt-5.4", name: "GPT-5.4" },
    { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
    { slug: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
    { slug: "gpt-5.3-codex-spark", name: "GPT-5.3 Codex Spark" },
    { slug: "gpt-5.2-codex", name: "GPT-5.2 Codex" },
    { slug: "gpt-5.2", name: "GPT-5.2" },
  ],
  claudeAgent: [
    // NOTE: first claudeAgent entry must equal DEFAULT_MODEL_BY_PROVIDER.claudeAgent.
    { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { slug: "claude-opus-5-6", name: "Claude Opus 5.6" },
    { slug: "claude-opus-5", name: "Claude Opus 5" },
    { slug: "claude-fable-5-2", name: "Claude Fable 5.2" },
    { slug: "claude-fable-5-1", name: "Claude Fable 5.1" },
    { slug: "claude-fable-5", name: "Claude Fable 5" },
    { slug: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
    { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { slug: "claude-sonnet-5", name: "Claude Sonnet 5" },
    { slug: "claude-opus-4-8", name: "Claude Opus 4.8" },
    { slug: "claude-opus-4-7", name: "Claude Opus 4.7" },
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
    { slug: "claude-opus-4-5", name: "Claude Opus 4.5" },
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    { slug: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
  ],
  // The server publishes the account's catalog from Cursor; Auto is all that is known
  // without it.
  cursor: [{ slug: "auto", name: "Auto" }],
  opencode: [{ slug: "openai/gpt-5", name: "OpenAI GPT-5" }],
  grok: [{ slug: "grok-build", name: "Grok Build" }],
  antigravity: [{ slug: "antigravity-default", name: "Antigravity Default" }],
  muse: [{ slug: "muse-spark-1.3", name: "Muse Spark 1.3" }],
  acp: [{ slug: "acp-default", name: "Agent default" }],
  pi: [{ slug: "default", name: "Pi default" }],
} as const satisfies Record<ProviderKind, readonly ModelOption[]>;
export type ModelOptionsByProvider = typeof MODEL_OPTIONS_BY_PROVIDER;
export type ClaudeBuiltInModelSlug = ModelOptionsByProvider["claudeAgent"][number]["slug"];

type BuiltInModelSlug = ModelOptionsByProvider[ProviderKind][number]["slug"];
export type ModelSlug = BuiltInModelSlug | (string & {});

export const DEFAULT_MODEL_BY_PROVIDER = {
  codex: "gpt-6.1-sol",
  claudeAgent: "claude-opus-5-5",
  cursor: "auto",
  opencode: "openai/gpt-5",
  grok: "grok-build",
  antigravity: "antigravity-default",
  muse: "muse-spark-1.3",
  acp: "acp-default",
  pi: "default",
} as const satisfies Record<ProviderKind, ModelSlug>;

export const DEFAULT_MODEL = DEFAULT_MODEL_BY_PROVIDER.codex;

export const DEFAULT_GIT_TEXT_GENERATION_MODEL = "gpt-6-luna" as const;

export const DEFAULT_PR_ADVISORY_MODEL = "gpt-5.6-sol" as const;

export const DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER = {
  codex: DEFAULT_GIT_TEXT_GENERATION_MODEL,
  claudeAgent: "claude-haiku-5-5",
  cursor: "auto",
  opencode: "openai/gpt-5",
  grok: "grok-build",
  antigravity: "antigravity-default",
  muse: "muse-spark-1.3",
  acp: "acp-default",
  pi: "default",
} as const satisfies Record<ProviderKind, ModelSlug>;

export const DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER = {
  codex: DEFAULT_GIT_TEXT_GENERATION_MODEL,
  claudeAgent: "claude-haiku-5-5",
  cursor: "auto",
  opencode: "opencode/big-pickle",
  grok: "grok-build",
  antigravity: "antigravity-default",
  muse: "muse-spark-1.3",
  acp: "acp-default",
  pi: "default",
} as const satisfies Record<ProviderKind, ModelSlug>;

export const MODEL_SLUG_ALIASES_BY_PROVIDER = {
  codex: {
    "6": "gpt-6-sol",
    "gpt-6": "gpt-6-sol",
    "6-luna": "gpt-6-luna",
    "6.3-astra": "gpt-6.3-astra",
    "6.2-sol": "gpt-6.2-sol",
    "6.2-astra": "gpt-6.2-astra",
    "6.1-terra": "gpt-6.1-terra",
    "6.3": "gpt-6.3-astra",
    "gpt-6.3": "gpt-6.3-astra",
    "6.2": "gpt-6.2-sol",
    "gpt-6.2": "gpt-6.2-sol",
    "6.1": "gpt-6.1-sol",
    "gpt-6.1": "gpt-6.1-sol",
    "5.6": "gpt-5.6-sol",
    "gpt-5.6": "gpt-5.6-sol",
    "5.6-terra": "gpt-5.6-terra",
    "5.6-luna": "gpt-5.6-luna",
    "5.5": "gpt-5.5",
    "5.4": "gpt-5.4",
    "5.3": "gpt-5.3-codex",
    "gpt-5.3": "gpt-5.3-codex",
    "5.3-spark": "gpt-5.3-codex-spark",
    "gpt-5.3-spark": "gpt-5.3-codex-spark",
  },
  claudeAgent: {
    fable: "claude-fable-5-2",
    "fable-5.2": "claude-fable-5-2",
    "fable-5-2": "claude-fable-5-2",
    "claude-fable-5.2": "claude-fable-5-2",
    "fable-5.1": "claude-fable-5-1",
    "fable-5-1": "claude-fable-5-1",
    "claude-fable-5.1": "claude-fable-5-1",
    "fable-5": "claude-fable-5",
    "claude-fable": "claude-fable-5-2",
    opus: "claude-opus-5-5",
    "opus-5.6": "claude-opus-5-6",
    "opus-5-6": "claude-opus-5-6",
    "claude-opus-5.6": "claude-opus-5-6",
    "opus-5.5": "claude-opus-5-5",
    "opus-5-5": "claude-opus-5-5",
    "claude-opus-5.5": "claude-opus-5-5",
    "claude-opus": "claude-opus-5-5",
    "opus-5": "claude-opus-5",
    "claude-opus-5.0": "claude-opus-5",
    "claude-opus-5-0": "claude-opus-5",
    "opus-4.8": "claude-opus-4-8",
    "claude-opus-4.8": "claude-opus-4-8",
    "opus-4.7": "claude-opus-4-7",
    "claude-opus-4.7": "claude-opus-4-7",
    "opus-4.6": "claude-opus-4-6",
    "claude-opus-4.6": "claude-opus-4-6",
    "claude-opus-4-6-20251117": "claude-opus-4-6",
    "opus-4.5": "claude-opus-4-5",
    "claude-opus-4.5": "claude-opus-4-5",
    "claude-opus-4-5": "claude-opus-4-5",
    sonnet: "claude-sonnet-5-5",
    "sonnet-5.6": "claude-sonnet-5-6",
    "sonnet-5-6": "claude-sonnet-5-6",
    "claude-sonnet-5.6": "claude-sonnet-5-6",
    "sonnet-5.5": "claude-sonnet-5-5",
    "sonnet-5-5": "claude-sonnet-5-5",
    "claude-sonnet-5.5": "claude-sonnet-5-5",
    "sonnet-5": "claude-sonnet-5",
    "claude-sonnet-5.0": "claude-sonnet-5",
    "claude-sonnet-5-0": "claude-sonnet-5",
    "sonnet-4.6": "claude-sonnet-4-6",
    "claude-sonnet-4.6": "claude-sonnet-4-6",
    "claude-sonnet-4-6-20251117": "claude-sonnet-4-6",
    haiku: "claude-haiku-5-5",
    "haiku-5.5": "claude-haiku-5-5",
    "haiku-5-5": "claude-haiku-5-5",
    "claude-haiku-5.5": "claude-haiku-5-5",
    "haiku-4.5": "claude-haiku-4-5",
    "claude-haiku-4.5": "claude-haiku-4-5",
    "claude-haiku-4-5-20251001": "claude-haiku-4-5",
  },
  cursor: {
    composer: "composer-2",
    "composer-1.5": "composer-1.5",
    "composer-1": "composer-1.5",
    "opus-4.6-thinking": "claude-opus-4-6",
    "opus-4.6": "claude-opus-4-6",
    "sonnet-4.6-thinking": "claude-sonnet-4-6",
    "sonnet-4.6": "claude-sonnet-4-6",
    "opus-4.5-thinking": "claude-opus-4-5",
    "opus-4.5": "claude-opus-4-5",
  },
  opencode: {},
  grok: {},
  antigravity: {},
  muse: {},
  acp: {},
  pi: {},
} as const satisfies Record<ProviderKind, Record<string, ModelSlug>>;

export const PROVIDER_DISPLAY_NAMES = {
  codex: "Codex",
  claudeAgent: "Claude",
  cursor: "Cursor",
  opencode: "OpenCode",
  grok: "Grok",
  antigravity: "Antigravity",
  muse: "Muse Code",
  acp: "Custom ACP agent",
  pi: "Pi",
} as const satisfies Record<ProviderKind, string>;

export const REASONING_EFFORT_OPTIONS_BY_PROVIDER = {
  codex: CODEX_STATIC_REASONING_EFFORT_OPTIONS,
  claudeAgent: CLAUDE_CODE_EFFORT_OPTIONS,
  cursor: CURSOR_REASONING_OPTIONS,
  opencode: [],
  grok: [],
  antigravity: [],
  muse: MUSE_REASONING_EFFORT_OPTIONS,
  acp: [],
  pi: [],
} as const satisfies Record<ProviderKind, readonly ProviderReasoningEffort[]>;

export const DEFAULT_REASONING_EFFORT_BY_PROVIDER = {
  codex: "high",
  claudeAgent: "high",
  cursor: "high",
  opencode: "high",
  grok: "high",
  antigravity: "high",
  muse: "high",
  acp: "high",
  pi: "high",
} as const satisfies Record<ProviderKind, ProviderReasoningEffort>;
