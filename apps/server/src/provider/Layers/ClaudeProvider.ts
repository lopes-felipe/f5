import type { CustomModelSetting } from "@t3tools/contracts";
import { customModelSlug } from "@t3tools/shared/customModels";
import { parseClaudeAuthStatusFromOutput, AUTH_TIMEOUT_MS } from "./ProviderHealth";
import { toTitleCaseWords, claudeSubscriptionLabel } from "../claudeSubscription.ts";
import {
  MODEL_OPTIONS_BY_PROVIDER,
  type ClaudeSettings,
  type ClaudeUsageAnalysis,
  type ClaudeUsageAnalysisWindow,
  type ClaudeBuiltInModelSlug,
  type ModelCapabilities,
  type ModelSelection,
  ProviderDriverKind,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { Clock, Effect, Exit, FileSystem, Option, Path, Result } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import {
  formatModelDisplayName,
  createClaudeModelCapabilities,
  createModelCapabilities,
  createReportedClaudeModelCapabilities,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  normalizeModelSlug,
  resolveClaudeModelEffort,
  resolveModelCapabilities,
  supportsClaudeContextWindow,
} from "@t3tools/shared/model";
import {
  query as claudeQuery,
  type SlashCommand as ClaudeSlashCommand,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import {
  buildServerProvider,
  detailFromResult,
  isCommandMissingCause,
  mergeReportedProviderModels,
  providerModelsFromSettings,
  type ReportedProviderModel,
  spawnAndCollect,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import { claudeSettingsDelivery } from "../claudeExecutableVersion.ts";
import { compareCliVersions } from "../cliVersion.ts";
import {
  makeClaudeEnvironment,
  readClaudeSettingsBaseUrl,
  readClaudeSettingsEnv,
} from "../Drivers/ClaudeHome.ts";
import {
  resolveClaudeCliInvocation,
  claudeCliSpawnEnvironment,
  resolveClaudeSdkExecutableOptions,
} from "../claudeSdkExecutable.ts";
import { hasClaudeManagedMcpConfig } from "../claudeInventory.ts";
import { AccountUsageReadError, accountUsageErrorCode } from "../../usage/accountUsageErrors.ts";
import { normalizeClaudeAccountUsage } from "../../usage/claudeAccountUsage.ts";
import { CommandNotFoundError } from "../../spawn/resolveCommand.ts";

const DEFAULT_CLAUDE_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const PROVIDER = ProviderDriverKind.make("claudeAgent");
// Cold CLI startup on Windows can exceed the shared four-second probe deadline.
const CLAUDE_VERSION_CHECK_TIMEOUT_MS = 20_000;
const CLAUDE_PRESENTATION = {
  displayName: "Claude",
  showInteractionModeToggle: true,
} as const;
const BUILT_IN_MODELS = MODEL_OPTIONS_BY_PROVIDER.claudeAgent.map((model) => ({
  ...model,
  isCustom: false,
  capabilities: createClaudeModelCapabilities(model.slug),
}));

const CLAUDE_5_6_MIN_VERSION = "2.1.354";
const CLAUDE_VERSION = /\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/;
const CLAUDE_VERSION_ONLY = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;

interface ClaudeModelVersionGate {
  readonly slug: ClaudeBuiltInModelSlug;
  readonly name: string;
  readonly minVersion: string;
  readonly requiresKnownVersion?: boolean;
}

export const VERSION_GATED_CLAUDE_MODELS: readonly ClaudeModelVersionGate[] = [
  {
    slug: "claude-opus-5-6",
    name: "Claude Opus 5.6",
    minVersion: CLAUDE_5_6_MIN_VERSION,
    requiresKnownVersion: true,
  },
  {
    slug: "claude-sonnet-5-6",
    name: "Claude Sonnet 5.6",
    minVersion: CLAUDE_5_6_MIN_VERSION,
    requiresKnownVersion: true,
  },
  { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", minVersion: "2.1.299" },
  { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5", minVersion: "2.1.299" },
  { slug: "claude-fable-5-2", name: "Claude Fable 5.2", minVersion: "2.1.290" },
  { slug: "claude-opus-5-5", name: "Claude Opus 5.5", minVersion: "2.1.280" },
  { slug: "claude-fable-5-1", name: "Claude Fable 5.1", minVersion: "2.1.257" },
  { slug: "claude-opus-5", name: "Claude Opus 5", minVersion: "2.1.220" },
  { slug: "claude-fable-5", name: "Claude Fable 5", minVersion: "2.1.170" },
  { slug: "claude-sonnet-5", name: "Claude Sonnet 5", minVersion: "2.1.170" },
  { slug: "claude-opus-4-8", name: "Claude Opus 4.8", minVersion: "2.1.154" },
  { slug: "claude-opus-4-7", name: "Claude Opus 4.7", minVersion: "2.1.111" },
] as const;

function isClaudeModelSupportedAtVersion(
  gate: ClaudeModelVersionGate,
  version: string | null | undefined,
): boolean {
  return version && CLAUDE_VERSION_ONLY.test(version)
    ? compareCliVersions(version, gate.minVersion) >= 0
    : !gate.requiresKnownVersion;
}

export function getBuiltInClaudeModelsForVersion(
  version: string | null | undefined,
): ReadonlyArray<ServerProviderModel> {
  const unsupported = new Set<string>(
    VERSION_GATED_CLAUDE_MODELS.filter(
      (gate) => !isClaudeModelSupportedAtVersion(gate, version),
    ).map((gate) => gate.slug),
  );
  return unsupported.size === 0
    ? BUILT_IN_MODELS
    : BUILT_IN_MODELS.map((model) => ({ ...model, isUnlisted: unsupported.has(model.slug) }));
}

function formatClaudeUpgradeMessage(version: string | null): string | undefined {
  const gate = VERSION_GATED_CLAUDE_MODELS.find(
    (candidate) => !isClaudeModelSupportedAtVersion(candidate, version),
  );
  if (!gate) return undefined;
  if (!version) {
    return `F5 could not verify the Claude Code version. ${gate.name} requires v${gate.minVersion} or newer.`;
  }
  return `Claude Code v${version} is too old for ${gate.name}. Upgrade to v${gate.minVersion} or newer to access it.`;
}

/**
 * Model gating for the version a live session reports (`claude_code_version`), which can
 * differ from the probed `--version` (wrappers, PATH changes). Undefined when allowed.
 */
export function claudeSessionModelGateMessage(
  model: string | null | undefined,
  version: string | null | undefined,
): string | undefined {
  const slug = normalizeModelSlug(model, "claudeAgent");
  const gate = VERSION_GATED_CLAUDE_MODELS.find((candidate) => candidate.slug === slug);
  if (!gate || isClaudeModelSupportedAtVersion(gate, version)) return undefined;
  if (!version || !CLAUDE_VERSION_ONLY.test(version)) {
    return `F5 could not verify the Claude Code version. ${gate.name} requires v${gate.minVersion} or newer.`;
  }
  return `This session runs Claude Code v${version}, which is too old for ${gate.name}. Upgrade to v${gate.minVersion} or newer.`;
}

function isClaudeModelGatedOut(
  slug: string | null | undefined,
  version: string | null | undefined,
): boolean {
  if (!slug) return false;
  const gate = VERSION_GATED_CLAUDE_MODELS.find((candidate) => candidate.slug === slug);
  return gate ? !isClaudeModelSupportedAtVersion(gate, version) : false;
}

function getProviderClaudeModelsForVersion(
  version: string | null | undefined,
  customModels: ReadonlyArray<CustomModelSetting>,
): ReadonlyArray<ServerProviderModel> {
  const filteredCustomModels = customModels.filter((candidate) => {
    const normalized = normalizeModelSlug(customModelSlug(candidate), "claudeAgent");
    return !isClaudeModelGatedOut(normalized, version);
  });
  return providerModelsFromSettings(
    getBuiltInClaudeModelsForVersion(version),
    PROVIDER,
    filteredCustomModels,
    DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  );
}

export function getClaudeModelCapabilities(model: string | null | undefined): ModelCapabilities {
  const slug = normalizeModelSlug(model, "claudeAgent");
  return (
    BUILT_IN_MODELS.find((candidate) => candidate.slug === slug)?.capabilities ??
    DEFAULT_CLAUDE_MODEL_CAPABILITIES
  );
}

export function resolveClaudeEffort(
  caps: ModelCapabilities,
  raw: string | null | undefined,
  model?: string,
): string | undefined {
  if (model && resolveModelCapabilities("claudeAgent", model, caps).source === "unknown") {
    return resolveClaudeModelEffort(model, raw, caps) ?? undefined;
  }
  if (
    model &&
    !caps.optionDescriptors?.some((descriptor) => descriptor.id === "effort") &&
    caps.supportsEffort !== false
  ) {
    const explicit = resolveClaudeModelEffort(model, raw, caps);
    if (explicit) return explicit;
  }
  const descriptors = getProviderOptionDescriptors({
    caps,
    ...(raw ? { selections: [{ id: "effort", value: raw }] } : {}),
  });
  const effortDescriptor = descriptors.find((descriptor) => descriptor.id === "effort");
  const value = getProviderOptionCurrentValue(effortDescriptor);
  return typeof value === "string" ? value : undefined;
}

/**
 * Normalize a resolved Claude effort value into one suitable for the Claude
 * CLI's `--effort` flag.
 *
 * Like getEffectiveClaudeCodeEffort in @t3tools/shared/model, preserves wire
 * effort values (including xhigh) and omits ultrathink, which is applied to
 * the prompt by applyClaudePromptEffortPrefix. An absent effort omits the flag.
 */
export function normalizeClaudeCliEffort(effort: string | null | undefined): string | undefined {
  if (!effort || effort === "ultrathink") {
    return undefined;
  }
  return effort;
}

export function resolveClaudeApiModelId(modelSelection: ModelSelection): string {
  const model = normalizeModelSlug(modelSelection.model, "claudeAgent") ?? modelSelection.model;
  switch (getModelSelectionStringOptionValue(modelSelection, "contextWindow")) {
    case "1m":
      return supportsClaudeContextWindow(model) ? `${model}[1m]` : model;
    default:
      return model;
  }
}

function normalizeClaudeAuthMethod(authMethod: string | undefined): string | undefined {
  const normalized = authMethod?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;
  if (
    normalized === "apikey" ||
    normalized === "anthropicapikey" ||
    normalized === "anthropicauthtoken"
  ) {
    return "apiKey";
  }
  return undefined;
}

function formatClaudeSubscriptionAuthLabel(subscriptionType: string): string {
  const subscriptionLabel =
    claudeSubscriptionLabel(subscriptionType) ?? toTitleCaseWords(subscriptionType);
  const normalized = subscriptionLabel.toLowerCase().replace(/[\s_-]+/g, "");

  if (normalized.startsWith("claude") && normalized.endsWith("subscription")) {
    return subscriptionLabel;
  }
  if (normalized.startsWith("claude")) {
    return `${subscriptionLabel} Subscription`;
  }
  if (normalized.endsWith("subscription")) {
    return `Claude ${subscriptionLabel}`;
  }
  return `Claude ${subscriptionLabel} Subscription`;
}

function claudeAuthMetadata(input: {
  readonly subscriptionType: string | undefined;
  readonly authMethod: string | undefined;
}): { readonly type: string; readonly label: string } | undefined {
  if (normalizeClaudeAuthMethod(input.authMethod) === "apiKey") {
    return {
      type: "apiKey",
      label: "Claude API Key",
    };
  }

  if (input.subscriptionType) {
    return {
      type: input.subscriptionType,
      label: formatClaudeSubscriptionAuthLabel(input.subscriptionType),
    };
  }

  return undefined;
}

/** An HTTP(S) `ANTHROPIC_BASE_URL` other than Anthropic's own API host. */
export function isCustomClaudeApiEndpoint(baseUrl: string | undefined): boolean {
  const endpoint = URL.parse(baseUrl?.trim() ?? "");
  return (
    endpoint !== null &&
    (endpoint.protocol === "http:" || endpoint.protocol === "https:") &&
    endpoint.hostname !== "" &&
    endpoint.hostname !== "api.anthropic.com"
  );
}

// ── SDK capability probe ────────────────────────────────────────────

function nonEmptyProbeString(value: string): string | undefined {
  const candidate = value.trim();
  return candidate ? candidate : undefined;
}

export type ClaudeCapabilitiesProbe = {
  readonly modelCatalogFetchedAt?: string;
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  /** Canonical Claude ids and selectable gateway ids reported during initialization. */
  readonly models?: ReadonlyArray<ClaudeReportedModel>;
};

export type ClaudeReportedModel = ReportedProviderModel;

type ClaudeInitializationModel = NonNullable<
  Awaited<ReturnType<ReturnType<typeof claudeQuery>["initializationResult"]>>["models"]
>[number];

/**
 * Native Claude models keep canonical ids. Gateway selections retain their
 * selectable value, including context suffixes and aliases accepted by the gateway.
 */
export function parseClaudeInitializationModels(
  models: ReadonlyArray<ClaudeInitializationModel> | undefined,
  customModels: ReadonlyArray<CustomModelSetting> = [],
): ReadonlyArray<ClaudeReportedModel> {
  const comparisonId = (id: string) =>
    normalizeModelSlug(id.replace(/\[[^\]]*\]$/, "").trim(), "claudeAgent")?.toLowerCase();
  const known = new Set([
    ...BUILT_IN_MODELS.map((model) => comparisonId(model.slug)),
    ...customModels.map((model) => comparisonId(customModelSlug(model))),
  ]);
  const bySlug = new Map<string, ClaudeReportedModel>();
  for (const model of models ?? []) {
    const value = nonEmptyProbeString(model.value);
    if (!value) continue;
    const resolved = nonEmptyProbeString(model.resolvedModel ?? "");
    const native =
      value.startsWith("claude-") ||
      (resolved?.startsWith("claude-") &&
        (value === "default" || normalizeModelSlug(value, "claudeAgent")?.startsWith("claude-")));
    if (
      !native &&
      (value === "default" || [value, resolved].some((id) => id && known.has(comparisonId(id))))
    )
      continue;
    const slug = native
      ? normalizeModelSlug(
          (resolved?.startsWith("claude-") ? resolved : value).replace(/\[[^\]]*\]$/, "").trim(),
          "claudeAgent",
        )
      : value;
    if (!slug || bySlug.has(slug)) continue;
    bySlug.set(slug, {
      slug,
      name:
        formatModelDisplayName("claudeAgent", slug) ??
        nonEmptyProbeString(model.displayName) ??
        slug,
      capabilities: createReportedClaudeModelCapabilities({
        value: slug,
        ...(model.supportsEffort !== undefined ? { supportsEffort: model.supportsEffort } : {}),
        ...(model.supportedEffortLevels
          ? { supportedEffortLevels: model.supportedEffortLevels }
          : {}),
        ...(model.supportsAdaptiveThinking !== undefined
          ? { supportsAdaptiveThinking: model.supportsAdaptiveThinking }
          : {}),
        ...(model.supportsFastMode !== undefined
          ? { supportsFastMode: model.supportsFastMode }
          : {}),
        ...(model.supportsAutoMode !== undefined
          ? { supportsAutoMode: model.supportsAutoMode }
          : {}),
      }),
    });
  }
  return [...bySlug.values()];
}

function parseClaudeInitializationCommands(
  commands: ReadonlyArray<ClaudeSlashCommand> | undefined,
): ReadonlyArray<ServerProviderSlashCommand> {
  return dedupeSlashCommands(
    (commands ?? []).flatMap((command) => {
      const name = nonEmptyProbeString(command.name);
      if (!name) {
        return [];
      }

      const description = nonEmptyProbeString(command.description);
      const argumentHint = nonEmptyProbeString(command.argumentHint);

      return [
        {
          name,
          ...(description ? { description } : {}),
          ...(argumentHint ? { input: { hint: argumentHint } } : {}),
        } satisfies ServerProviderSlashCommand,
      ];
    }),
  );
}

function dedupeSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const commandsByName = new Map<string, ServerProviderSlashCommand>();

  for (const command of commands) {
    const name = nonEmptyProbeString(command.name);
    if (!name) {
      continue;
    }

    const key = name.toLowerCase();
    const existing = commandsByName.get(key);
    if (!existing) {
      commandsByName.set(key, {
        ...command,
        name,
      });
      continue;
    }

    commandsByName.set(key, {
      ...existing,
      ...(existing.description
        ? {}
        : command.description
          ? { description: command.description }
          : {}),
      ...(existing.input?.hint
        ? {}
        : command.input?.hint
          ? { input: { hint: command.input.hint } }
          : {}),
    });
  }

  return [...commandsByName.values()];
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export function claudeGatewayDiscoveryGraceMs(
  environment: Readonly<Record<string, unknown>>,
): number {
  const enabled = String(environment.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY ?? "")
    .trim()
    .toLowerCase();
  if (
    !enabled ||
    enabled === "0" ||
    enabled === "false" ||
    !String(environment.ANTHROPIC_BASE_URL ?? "").trim()
  )
    return 0;
  const configured = Number(environment.CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 3_000;
}

/**
 * Run a prompt-free control query in the configured server authentication context.
 *
 * We pass a never-yielding AsyncIterable so no user message reaches stdin.
 * Initialization alone is local; usage control calls can contact the provider
 * and scan local transcripts. Abort after the operation, allowing an explicit
 * grace period only on successful machine model probes.
 */
export function withClaudeProbeQuery<A>(
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  use: (
    query: ReturnType<typeof claudeQuery>,
  ) => Promise<A> | Effect.Effect<A, AccountUsageReadError>,
  options: {
    readonly createQuery?: typeof claudeQuery;
    readonly cwd?: string;
    /** Whole-operation budget; the default fits status probes. */
    readonly timeoutMs?: number;
    /** Machine model probes allow Claude Code's background gateway cache refresh to finish. */
    readonly gatewayDiscoveryGraceMs?: number;
  } = {},
) {
  return Effect.suspend(() => {
    const abort = new AbortController();
    const abortProbe = Effect.sync(() => {
      if (!abort.signal.aborted) abort.abort();
    });
    const graceMs = options.gatewayDiscoveryGraceMs ?? 0;
    const cwd = options.cwd ?? process.cwd();
    return Effect.gen(function* () {
      const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
      const q = yield* Effect.tryPromise({
        try: async (signal) => {
          const executableOptions = await resolveClaudeSdkExecutableOptions(
            claudeSettings.binaryPath,
            claudeEnvironment,
            process.platform,
            cwd,
          );
          const settingsDelivery = await claudeSettingsDelivery(
            claudeSettings.binaryPath,
            claudeEnvironment,
            cwd,
          );
          signal.throwIfAborted();
          const q = (options.createQuery ?? claudeQuery)({
            // Never yield: closing stdin before the control request can terminate the CLI.
            // oxlint-disable-next-line require-yield
            prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
              await waitForAbortSignal(abort.signal);
            })(),
            options: {
              persistSession: false,
              ...executableOptions,
              cwd,
              abortController: abort,
              settingSources: ["user", "project", "local"],
              allowedTools: [],
              settingsDelivery,
              settings: { disableAllHooks: true },
              mcpServers: {},
              // Claude refuses the strict flag next to a managed-mcp.json,
              // which already excludes every other MCP source.
              ...(hasClaudeManagedMcpConfig() ? {} : { strictMcpConfig: true }),
              env: {
                ...claudeEnvironment,
                ENABLE_CLAUDEAI_MCP_SERVERS: "false",
                FORCE_CODE_TERMINAL: undefined,
                CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
                CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
              },
              stderr: () => {},
            },
          });
          return q;
        },
        catch: (error) => new AccountUsageReadError(accountUsageErrorCode(error)),
      });
      return yield* Effect.suspend(() => {
        const operation = use(q);
        return Effect.isEffect(operation)
          ? operation
          : Effect.tryPromise({
              try: () => operation,
              catch: (error) => new AccountUsageReadError(accountUsageErrorCode(error)),
            });
      });
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && graceMs > 0
          ? Effect.sleep(graceMs).pipe(Effect.andThen(abortProbe), Effect.forkDetach, Effect.asVoid)
          : abortProbe,
      ),
      Effect.timeoutOption(options.timeoutMs ?? 8_000),
      Effect.flatMap((result) =>
        Option.isSome(result)
          ? Effect.succeed(result.value)
          : Effect.fail(new AccountUsageReadError("timeout")),
      ),
    );
  });
}

export const CLAUDE_USAGE_ANALYSIS_TIMEOUT_MS = 60_000;

/** Only instance-level model/usage probes warm the gateway model cache. */
function withClaudeMachineProbeQuery<A>(
  settings: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  use: (q: ReturnType<typeof claudeQuery>) => Promise<A> | Effect.Effect<A, AccountUsageReadError>,
  options: { readonly createQuery?: typeof claudeQuery; readonly cwd?: string },
) {
  return Effect.gen(function* () {
    const childEnv = yield* makeClaudeEnvironment(settings, environment);
    const settingsEnv = yield* readClaudeSettingsEnv(settings, childEnv, options.cwd);
    return yield* withClaudeProbeQuery(settings, environment, use, {
      ...options,
      gatewayDiscoveryGraceMs: claudeGatewayDiscoveryGraceMs({ ...childEnv, ...settingsEnv }),
    });
  });
}

function normalizeClaudeUsageAnalysisWindow(value: unknown): ClaudeUsageAnalysisWindow | null {
  if (!value || typeof value !== "object") return null;
  const window = value as Record<string, unknown>;
  const count = (raw: unknown) =>
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 0;
  const pct = (raw: unknown) =>
    typeof raw === "number" && Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) : 0;
  const text = (raw: unknown) =>
    typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
  const rows = (raw: unknown) =>
    Array.isArray(raw)
      ? raw.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
      : [];
  return {
    requestCount: count(window.request_count),
    sessionCount: count(window.session_count),
    behaviors: rows(window.behaviors).flatMap((row) => {
      const key = text(row.key);
      return key ? [{ key, pct: pct(row.pct), count: count(row.count) }] : [];
    }),
    // `fix` is not offered: the account card has no session, and F5 owns effort.
    recommendations: rows(window.recommendations).flatMap((row) => {
      const key = text(row.key);
      const title = text(row.title);
      const detail = text(row.detail);
      return key && title ? [{ key, pct: pct(row.pct), title, ...(detail ? { detail } : {}) }] : [];
    }),
  };
}

/** Reads `behaviors` from the experimental usage response; never its rate limits. */
export function normalizeClaudeUsageAnalysis(
  response: unknown,
  analyzedAt: string,
): ClaudeUsageAnalysis {
  const behaviors =
    response && typeof response === "object"
      ? (response as { behaviors?: unknown }).behaviors
      : undefined;
  const windows =
    behaviors && typeof behaviors === "object" ? (behaviors as Record<string, unknown>) : {};
  return {
    analyzedAt,
    day: normalizeClaudeUsageAnalysisWindow(windows.day),
    week: normalizeClaudeUsageAnalysisWindow(windows.week),
  };
}

/**
 * On-demand Analyze usage: the same experimental usage call as the account probe, but
 * with the local transcript scan that fills `behaviors`, within a 60 s budget.
 */
export const analyzeClaudeUsage = (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  options: { readonly createQuery?: typeof claudeQuery; readonly cwd?: string } = {},
) =>
  withClaudeProbeQuery(
    claudeSettings,
    environment,
    (q) =>
      Effect.gen(function* () {
        const read = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
        if (typeof read !== "function")
          return yield* Effect.fail(new AccountUsageReadError("unsupported"));
        const response = yield* Effect.tryPromise({
          try: () => read.call(q, {}),
          catch: (error) => new AccountUsageReadError(accountUsageErrorCode(error)),
        });
        return normalizeClaudeUsageAnalysis(
          response,
          new Date(yield* Clock.currentTimeMillis).toISOString(),
        );
      }),
    { ...options, timeoutMs: CLAUDE_USAGE_ANALYSIS_TIMEOUT_MS },
  );

export function claudeCapabilitiesFromInitialization(
  init: Awaited<ReturnType<ReturnType<typeof claudeQuery>["initializationResult"]>>,
  customModels: ReadonlyArray<CustomModelSetting> = [],
): ClaudeCapabilitiesProbe {
  const account = init.account;
  return {
    email: account?.email,
    subscriptionType: account?.subscriptionType,
    tokenSource: account?.tokenSource,
    slashCommands: parseClaudeInitializationCommands(init.commands),
    models: parseClaudeInitializationModels(init.models, customModels),
  };
}

const probeClaudeCapabilities = (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv = process.env,
  options: { readonly createQuery?: typeof claudeQuery; readonly cwd?: string } = {},
) =>
  withClaudeMachineProbeQuery(
    claudeSettings,
    environment,
    async (q) =>
      claudeCapabilitiesFromInitialization(
        await q.initializationResult(),
        claudeSettings.customModels,
      ),
    options,
  ).pipe(
    Effect.result,
    Effect.flatMap((result) =>
      Result.isSuccess(result)
        ? Clock.currentTimeMillis.pipe(
            Effect.map((now) => ({
              ...result.success,
              modelCatalogFetchedAt: new Date(now).toISOString(),
            })),
          )
        : Effect.succeed(undefined),
    ),
  );

export const probeClaudeAccountUsage = (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  options: {
    readonly createQuery?: typeof claudeQuery;
    readonly cwd?: string;
    readonly onCapabilities?: (value: ClaudeCapabilitiesProbe) => Effect.Effect<void>;
  } = {},
) =>
  withClaudeMachineProbeQuery(
    claudeSettings,
    environment,
    (q) =>
      Effect.gen(function* () {
        const init = yield* Effect.tryPromise({
          try: () => q.initializationResult(),
          catch: (error) => new AccountUsageReadError(accountUsageErrorCode(error)),
        });
        const capabilities = {
          ...claudeCapabilitiesFromInitialization(init, claudeSettings.customModels),
          modelCatalogFetchedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
        };
        if (options.onCapabilities) yield* options.onCapabilities(capabilities);
        const read = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
        if (typeof read !== "function")
          return yield* Effect.fail(new AccountUsageReadError("unsupported"));
        const response = yield* Effect.tryPromise({
          // Only the rate limits are read, so skip the local transcript scan that fills
          // `behaviors`: with a few GB of transcripts it outlasts the deadline.
          try: () => read.call(q, { skipBehaviors: true }),
          // Only a rejection from this operation can prove unsupported usage RPCs.
          catch: (error) =>
            new AccountUsageReadError(
              error instanceof Error &&
                /unknown (request|subtype)|unsupported|not supported|unrecognized/i.test(
                  error.message,
                )
                ? "unsupported"
                : accountUsageErrorCode(error),
            ),
        });
        return yield* Effect.try({
          try: () => normalizeClaudeAccountUsage(response),
          catch: (error) => new AccountUsageReadError(accountUsageErrorCode(error)),
        });
      }),
    options,
  );

const runClaudeCommand = Effect.fn("runClaudeCommand")(function* (
  claudeSettings: ClaudeSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
) {
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const invocation = yield* Effect.tryPromise({
    try: () => resolveClaudeCliInvocation(claudeSettings.binaryPath, args, claudeEnvironment),
    catch: (cause) =>
      cause instanceof CommandNotFoundError
        ? cause
        : new CommandNotFoundError(claudeSettings.binaryPath, String(cause)),
  });
  const command = ChildProcess.make(invocation.file, [...invocation.args], {
    env: claudeCliSpawnEnvironment(invocation, claudeEnvironment),
    ...(cwd ? { cwd } : {}),
  });
  return yield* spawnAndCollect(claudeSettings.binaryPath, command);
});

export const checkClaudeProviderStatus = Effect.fn("checkClaudeProviderStatus")(function* (
  claudeSettings: ClaudeSettings,
  resolveCapabilities?: (
    claudeSettings: ClaudeSettings,
  ) => Effect.Effect<ClaudeCapabilitiesProbe | undefined>,
  environment: NodeJS.ProcessEnv = process.env,
  /** Where the CLI probes run; wrappers that scope themselves to their cwd can refuse $HOME. */
  cwd?: string,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | Path.Path | FileSystem.FileSystem
> {
  const checkedAt = new Date().toISOString();
  const unknownVersionModels = getProviderClaudeModelsForVersion(null, claudeSettings.customModels);

  if (!claudeSettings.enabled) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: false,
      checkedAt,
      modelCatalog: { status: "failed" },
      models: unknownVersionModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude is disabled in T3 Code settings.",
      },
    });
  }

  const versionProbe = yield* runClaudeCommand(
    claudeSettings,
    ["--version"],
    environment,
    cwd,
  ).pipe(Effect.timeoutOption(CLAUDE_VERSION_CHECK_TIMEOUT_MS), Effect.result);

  if (Result.isFailure(versionProbe)) {
    const error = versionProbe.failure;
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      modelCatalog: { status: "failed" },
      models: unknownVersionModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Claude Agent CLI (`claude`) is not installed or not on PATH."
          : `Failed to execute Claude Agent CLI health check: ${error instanceof Error ? error.message : String(error)}.`,
      },
    });
  }

  if (Option.isNone(versionProbe.success)) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      modelCatalog: { status: "failed" },
      models: unknownVersionModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message:
          "Claude Agent CLI is installed but failed to run. Timed out while running command.",
      },
    });
  }

  const version = versionProbe.success.value;
  const parsedVersion = `${version.stdout}\n${version.stderr}`.match(CLAUDE_VERSION)?.[1] ?? null;
  const modelsForParsedVersion = getProviderClaudeModelsForVersion(
    parsedVersion,
    claudeSettings.customModels,
  );
  if (version.code !== 0) {
    const detail = detailFromResult(version);
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      modelCatalog: { status: "failed" },
      models: modelsForParsedVersion,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unknown" },
        message: detail
          ? `Claude Agent CLI is installed but failed to run. ${detail}`
          : "Claude Agent CLI is installed but failed to run.",
      },
    });
  }

  const upgradeMessage = formatClaudeUpgradeMessage(parsedVersion);

  const capabilities = resolveCapabilities
    ? yield* resolveCapabilities(claudeSettings).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  const slashCommands = capabilities?.slashCommands ?? [];
  const dedupedSlashCommands = dedupeSlashCommands(slashCommands);
  const eligibleReportedModels = capabilities?.models?.filter(
    (model) =>
      !VERSION_GATED_CLAUDE_MODELS.some(
        (gate) =>
          gate.slug === model.slug &&
          gate.requiresKnownVersion &&
          !isClaudeModelSupportedAtVersion(gate, parsedVersion),
      ),
  );
  const reportedModels = mergeReportedProviderModels(
    modelsForParsedVersion,
    eligibleReportedModels,
  );

  // SDK initialization and model discovery work without credentials. Only the
  // account probe can establish whether this instance is signed in.
  const authProbe = yield* runClaudeCommand(
    claudeSettings,
    ["auth", "status"],
    environment,
    cwd,
  ).pipe(
    Effect.timeout(AUTH_TIMEOUT_MS),
    Effect.map(parseClaudeAuthStatusFromOutput),
    Effect.orElseSucceed(() => ({
      authStatus: "unknown" as const,
      message: "Could not verify Claude authentication status. Recheck the account.",
    })),
  );
  // First-party account state cannot verify credentials for a custom endpoint.
  const customApiEndpoint = isCustomClaudeApiEndpoint(
    yield* readClaudeSettingsBaseUrl(claudeSettings, environment, cwd),
  );
  if (
    authProbe.authStatus !== "authenticated" &&
    !(customApiEndpoint && authProbe.authStatus === "unauthenticated")
  ) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      modelCatalog: capabilities
        ? { status: "menu", lastSuccessAt: capabilities.modelCatalogFetchedAt ?? checkedAt }
        : { status: "failed" },
      models: reportedModels,
      slashCommands: dedupedSlashCommands,
      probe: {
        installed: true,
        version: parsedVersion,
        status: authProbe.authStatus === "unauthenticated" ? "error" : "warning",
        auth: { status: authProbe.authStatus },
        message: [authProbe.message, upgradeMessage].filter(Boolean).join(" "),
      },
    });
  }

  const authMetadata =
    (customApiEndpoint ? { type: "customEndpoint", label: "Custom API endpoint" } : undefined) ??
    claudeAuthMetadata({
      subscriptionType: capabilities?.subscriptionType,
      authMethod: capabilities?.tokenSource,
    });
  return buildServerProvider({
    presentation: CLAUDE_PRESENTATION,
    enabled: claudeSettings.enabled,
    checkedAt,
    modelCatalog: capabilities
      ? { status: "menu", lastSuccessAt: capabilities.modelCatalogFetchedAt ?? checkedAt }
      : { status: "failed" },
    models: reportedModels,
    slashCommands: dedupedSlashCommands,
    probe: {
      installed: true,
      version: parsedVersion,
      status: "ready",
      auth: {
        status: "authenticated",
        ...(capabilities?.email ? { email: capabilities.email } : {}),
        ...(authMetadata ? authMetadata : {}),
      },
      ...(upgradeMessage ? { message: upgradeMessage } : {}),
    },
  });
});

export const makePendingClaudeProvider = (claudeSettings: ClaudeSettings): ServerProviderDraft => {
  const checkedAt = new Date().toISOString();
  const models = getProviderClaudeModelsForVersion(null, claudeSettings.customModels);

  if (!claudeSettings.enabled) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude is disabled in T3 Code settings.",
      },
    });
  }

  return buildServerProvider({
    presentation: CLAUDE_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Claude provider status has not been checked in this session yet.",
    },
  });
};

export { probeClaudeCapabilities };
