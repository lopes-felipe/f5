import { isDeepStrictEqual } from "node:util";
import type * as EffectAcpSchema from "effect-acp/schema";
import { deriveToolActivityPresentation } from "@t3tools/shared/toolActivity";
import type { ToolLifecycleItemType } from "@t3tools/contracts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface AcpSessionMode {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpSessionModeState {
  readonly currentModeId: string;
  readonly availableModes: ReadonlyArray<AcpSessionMode>;
}

export interface AcpToolCallState {
  readonly toolCallId: string;
  readonly kind?: string;
  readonly title?: string;
  readonly status?: "pending" | "inProgress" | "completed" | "failed";
  readonly command?: string;
  readonly detail?: string;
  readonly data: Record<string, unknown>;
}

export interface AcpPlanUpdate {
  readonly explanation?: string | null;
  readonly plan: ReadonlyArray<{
    readonly step: string;
    readonly status: "pending" | "inProgress" | "completed";
  }>;
}

export interface AcpPermissionRequest {
  readonly kind: string | "unknown";
  readonly detail?: string;
  readonly toolCall?: AcpToolCallState;
}

export type AcpParsedSessionEvent =
  | {
      readonly _tag: "NoticeReceived";
      readonly severity: string;
      readonly title: string;
      readonly description?: string;
      readonly rawPayload: unknown;
    }
  | { readonly _tag: "TransportTerminated"; readonly message: string }
  | {
      readonly _tag: "SlashCommandsUpdated";
      readonly commands: ReadonlyArray<{
        name: string;
        description: string;
        argumentHint?: string;
      }>;
    }
  | {
      readonly _tag: "ModeChanged";
      readonly modeId: string;
    }
  | {
      /** Context-window sample (`usage_update`); not a billable fact. */
      readonly _tag: "UsageUpdated";
      readonly used: number;
      readonly size: number;
    }
  | {
      readonly _tag: "AssistantItemStarted";
      readonly itemId: string;
    }
  | {
      readonly _tag: "AssistantItemCompleted";
      readonly itemId: string;
    }
  | {
      readonly _tag: "PlanUpdated";
      readonly payload: AcpPlanUpdate;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "ToolCallUpdated";
      readonly toolCall: AcpToolCallState;
      readonly rawPayload: unknown;
    }
  | {
      /** `session_info_update`: the agent's own title for the session. */
      readonly _tag: "SessionInfoUpdated";
      readonly title: string;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "ContentDelta";
      readonly streamKind?: "assistant_text" | "reasoning_text";
      readonly itemId?: string;
      readonly text: string;
      readonly rawPayload: unknown;
    };

type AcpSessionSetupResponse =
  | EffectAcpSchema.LoadSessionResponse
  | EffectAcpSchema.NewSessionResponse
  | EffectAcpSchema.ResumeSessionResponse;

type AcpToolCallUpdate = Extract<
  EffectAcpSchema.SessionNotification["update"],
  { readonly sessionUpdate: "tool_call" | "tool_call_update" }
>;

type AcpSelectConfigOption = Extract<
  EffectAcpSchema.SessionConfigOption,
  { readonly type: "select" }
>;

/**
 * The one config option that lists and selects models. Discovery, current
 * selection and startup writes must all use it, or a model offered in the
 * picker can be written to a different option and fail validation. ACP
 * resolves options in the same category by array order; an uncategorized
 * `model` select is the fallback for agents that omit the category.
 */
export function findModelConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): AcpSelectConfigOption | undefined {
  const selects = (configOptions ?? []).filter(
    (option): option is AcpSelectConfigOption =>
      option.type === "select" && option.id.trim().length > 0,
  );
  return (
    selects.find((option) => option.category === "model") ??
    selects.find((option) => option.id.trim() === "model")
  );
}

export function extractModelConfigId(sessionResponse: AcpSessionSetupResponse): string | undefined {
  return findModelConfigOption(sessionResponse.configOptions)?.id.trim();
}

export function findSessionConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  configId: string,
): EffectAcpSchema.SessionConfigOption | undefined {
  if (!configOptions) {
    return undefined;
  }
  const normalizedConfigId = configId.trim();
  if (!normalizedConfigId) {
    return undefined;
  }
  return configOptions.find((option) => option.id.trim() === normalizedConfigId);
}

export function collectSessionConfigOptionValues(
  configOption: EffectAcpSchema.SessionConfigOption,
): ReadonlyArray<string> {
  if (configOption.type !== "select") {
    return [];
  }
  return configOption.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

export function parseSessionModeState(
  sessionResponse: AcpSessionSetupResponse,
): AcpSessionModeState | undefined {
  const modes = sessionResponse.modes;
  if (!modes) return undefined;
  const currentModeId = modes.currentModeId.trim();
  if (!currentModeId) {
    return undefined;
  }
  const availableModes = modes.availableModes
    .map((mode) => {
      const id = mode.id.trim();
      const name = mode.name.trim();
      if (!id || !name) {
        return undefined;
      }
      const description = mode.description?.trim() || undefined;
      return description !== undefined
        ? ({ id, name, description } satisfies AcpSessionMode)
        : ({ id, name } satisfies AcpSessionMode);
    })
    .filter((mode): mode is AcpSessionMode => mode !== undefined);
  if (availableModes.length === 0) {
    return undefined;
  }
  return {
    currentModeId,
    availableModes,
  };
}

function normalizePlanStepStatus(raw: unknown): "pending" | "inProgress" | "completed" {
  switch (raw) {
    case "completed":
      return "completed";
    case "in_progress":
    case "inProgress":
      return "inProgress";
    default:
      return "pending";
  }
}

function normalizeToolCallStatus(
  raw: unknown,
  fallback?: "pending" | "inProgress" | "completed" | "failed",
): "pending" | "inProgress" | "completed" | "failed" | undefined {
  switch (raw) {
    case "pending":
      return "pending";
    case "in_progress":
    case "inProgress":
      return "inProgress";
    case "completed":
      return "completed";
    case "failed":
    case "cancelled":
      return "failed";
    default:
      return fallback;
  }
}

function normalizeCommandValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts = value
    .map((entry) => (typeof entry === "string" && entry.trim().length > 0 ? entry.trim() : null))
    .filter((entry): entry is string => entry !== null);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function extractCommandFromTitle(title: string | undefined): string | undefined {
  if (!title) {
    return undefined;
  }
  const match = /`([^`]+)`/.exec(title);
  return match?.[1]?.trim() || undefined;
}

/** The command a tool call's raw input carries, by the fields every ACP adapter recognises. */
export function toolCallRawInputCommand(rawInput: unknown): string | undefined {
  if (!isRecord(rawInput)) return undefined;
  // Antigravity sends `CommandLine` with a generic `run_command` title, so without it an
  // approval card would show the tool name instead of the command being approved.
  const directCommand = normalizeCommandValue(
    rawInput.command ?? rawInput.CommandLine ?? rawInput.command_line ?? rawInput.commandLine,
  );
  if (directCommand) {
    return directCommand;
  }
  const executable = typeof rawInput.executable === "string" ? rawInput.executable.trim() : "";
  const args = normalizeCommandValue(rawInput.args);
  if (executable && args) {
    return `${executable} ${args}`;
  }
  return executable || undefined;
}

function extractToolCallCommand(rawInput: unknown, title: string | undefined): string | undefined {
  return toolCallRawInputCommand(rawInput) ?? extractCommandFromTitle(title);
}

// Some ACP agents (observed with Grok's CLI) resend the ENTIRE accumulated tool-call
// output on every `tool_call_update` notification instead of a delta, so a redrawing
// terminal progress bar can balloon a single tool call to hundreds of KB per update at
// several updates per second. Cap what we retain/emit to a bounded tail so one busy tool
// call cannot flood runtime event ingestion. We always keep the tail: `tool_call_update`
// deltas routinely omit `kind`, so there is no reliable way to tell a redrawing terminal
// from another tool here, and the end is the useful part of any live-growing output.
const TOOL_CALL_CONTENT_MAX_CHARS = 8_000;
const TOOL_CALL_CONTENT_TRUNCATION_MARKER = "[Earlier output truncated]\n\n";

function boundToolCallOutputText(text: string): string {
  if (text.length <= TOOL_CALL_CONTENT_MAX_CHARS) {
    return text;
  }
  const tail = text.slice(text.length - TOOL_CALL_CONTENT_MAX_CHARS);
  return `${TOOL_CALL_CONTENT_TRUNCATION_MARKER}${tail}`;
}

const RAW_OUTPUT_TEXT_FIELDS = ["content", "stdout", "stderr", "output"] as const;

// `rawOutput` is provider-defined and, for terminal-shaped tools, mirrors the same
// cumulative text-growth problem as `content` (see the comment above). Bound its known
// text-bearing fields the same way so a chatty provider cannot smuggle unbounded output
// through this field instead.
function boundToolCallRawOutput(rawOutput: unknown, depth = 0): unknown {
  if (typeof rawOutput === "string") return boundToolCallOutputText(rawOutput);
  if (!isRecord(rawOutput)) {
    return rawOutput;
  }
  let changed = false;
  const bounded: Record<string, unknown> = { ...rawOutput };
  for (const field of RAW_OUTPUT_TEXT_FIELDS) {
    const value = rawOutput[field];
    if (typeof value === "string" && value.length > TOOL_CALL_CONTENT_MAX_CHARS) {
      bounded[field] = boundToolCallOutputText(value);
      changed = true;
    }
  }
  if (depth < 4) {
    if (isRecord(rawOutput.Result)) {
      bounded.Result = boundToolCallRawOutput(rawOutput.Result, depth + 1);
      changed = true;
    }
    if (Array.isArray(rawOutput.results)) {
      bounded.results = rawOutput.results.map((result) =>
        boundToolCallRawOutput(result, depth + 1),
      );
      changed = true;
    }
  }
  return changed ? bounded : rawOutput;
}

interface ExtractedToolCallContent {
  readonly text: string | undefined;
  readonly content: ReadonlyArray<EffectAcpSchema.ToolCallContent> | undefined;
}

function toolCallContentText(entry: EffectAcpSchema.ToolCallContent): string | undefined {
  if (entry.type !== "content" || entry.content.type !== "text") {
    return undefined;
  }
  return entry.content.text;
}

function extractTextContentFromToolCallContent(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined,
): ExtractedToolCallContent {
  if (!content) {
    return { text: undefined, content: undefined };
  }
  const chunks: Array<string> = [];
  for (const entry of content) {
    const text = toolCallContentText(entry)?.trim();
    if (text) {
      chunks.push(text);
    }
  }
  if (chunks.length === 0) {
    return { text: undefined, content };
  }
  const joined = chunks.join("\n");
  if (joined.length <= TOOL_CALL_CONTENT_MAX_CHARS) {
    return { text: joined, content };
  }
  const bounded = boundToolCallOutputText(joined);
  // Collapse the text entries into a single bounded one at the final contributing text entry,
  // and leave every other entry kind (diffs, images, resource links) in its original relative
  // order. The retained tail came from that text entry, so placing it there also preserves its
  // ordering relative to interleaved non-text content and ignores later blank text entries.
  const lastContributingTextIndex = content.reduce(
    (lastIndex, entry, index) => (toolCallContentText(entry)?.trim() ? index : lastIndex),
    -1,
  );
  const boundedContent = content.flatMap((entry, index) => {
    if (toolCallContentText(entry) === undefined) {
      return [entry];
    }
    if (index !== lastContributingTextIndex) {
      return [];
    }
    return [{ type: "content", content: { type: "text", text: bounded } } as const];
  });
  return { text: bounded, content: boundedContent };
}

function normalizeToolKind(kind: unknown): string | undefined {
  return typeof kind === "string" && kind.trim().length > 0 ? kind.trim() : undefined;
}

function canonicalItemTypeFromAcpToolKind(kind: string | undefined): ToolLifecycleItemType {
  switch (kind) {
    case "execute":
      return "command_execution";
    case "edit":
    case "delete":
    case "move":
      return "file_change";
    case "search":
    case "fetch":
      return "web_search";
    default:
      return "dynamic_tool_call";
  }
}

// This label is display-only. Preserve the native title and kind for permission checks.
function lazyMcpLabel(call: {
  readonly rawInput?: unknown;
  readonly title?: string | null | undefined;
}) {
  const name = "name" in call ? call.name : undefined;
  if (
    name !== "call_mcp_tool" &&
    !(name === undefined && /^(?:Run )?call_mcp_tool$/.test(call.title ?? ""))
  )
    return undefined;
  const raw = call.rawInput;
  if (!isRecord(raw) || Object.keys(raw).length !== 3 || !isRecord(raw.Arguments)) return undefined;
  const validName = (value: unknown): value is string =>
    typeof value === "string" && /^[\w.-]{1,128}$/.test(value);
  return validName(raw.ServerName) && validName(raw.ToolName)
    ? `${raw.ServerName} / ${raw.ToolName}`
    : undefined;
}

/** Retain native tool fields separately from the display presentation used by timeline rows. */
function makeToolCallState(
  input: {
    readonly toolCallId: string;
    readonly name?: unknown;
    readonly title?: string | null | undefined;
    readonly kind?: EffectAcpSchema.ToolKind | null | undefined;
    readonly status?: EffectAcpSchema.ToolCallStatus | null | undefined;
    readonly rawInput?: unknown;
    readonly rawOutput?: unknown;
    readonly content?: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined;
    readonly locations?: ReadonlyArray<EffectAcpSchema.ToolCallLocation> | null | undefined;
  },
  options?: {
    readonly fallbackStatus?: "pending" | "inProgress" | "completed" | "failed";
  },
): AcpToolCallState | undefined {
  const toolCallId = input.toolCallId.trim();
  if (!toolCallId) {
    return undefined;
  }
  const title = input.title?.trim() || undefined;
  const label = lazyMcpLabel(input);
  const monitor =
    isRecord(input.rawInput) &&
    typeof input.rawInput.variant === "string" &&
    input.rawInput.variant.trim().toLowerCase() === "monitor";
  const kind = monitor ? "execute" : normalizeToolKind(input.kind);
  const command =
    extractToolCallCommand(input.rawInput, monitor ? undefined : title) ??
    (kind === "execute" && isRecord(input.rawOutput)
      ? normalizeCommandValue(input.rawOutput.command)
      : undefined);
  const extractedContent = extractTextContentFromToolCallContent(input.content);
  const textContent = extractedContent.text;
  const normalizedTitle =
    title && title.toLowerCase() !== "terminal" && title.toLowerCase() !== "tool call"
      ? title
      : undefined;
  const data: Record<string, unknown> = { toolCallId };
  if (title) data.title = title;
  if (kind) {
    data.kind = kind;
  }
  if (command) {
    data.command = command;
  }
  if (input.rawInput !== undefined) {
    data.rawInput = input.rawInput;
  }
  if (input.rawOutput !== undefined) {
    data.rawOutput = boundToolCallRawOutput(input.rawOutput);
  }
  if (input.content !== undefined) {
    data.content = extractedContent.content ?? input.content;
  }
  if (input.locations !== undefined) {
    data.locations = input.locations;
  }
  const fallbackDetail = command ?? normalizedTitle ?? textContent;
  const hasPresentationSeed =
    title !== undefined ||
    kind !== undefined ||
    command !== undefined ||
    normalizedTitle !== undefined ||
    textContent !== undefined;
  const presentation = hasPresentationSeed
    ? deriveToolActivityPresentation({
        itemType: canonicalItemTypeFromAcpToolKind(kind),
        title,
        detail: fallbackDetail,
        data,
        fallbackSummary: title ?? "Tool",
      })
    : undefined;
  const status = normalizeToolCallStatus(input.status, options?.fallbackStatus);
  return {
    toolCallId,
    ...(kind ? { kind } : {}),
    ...(label ? { title: label } : presentation?.summary ? { title: presentation.summary } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(presentation?.detail ? { detail: presentation.detail } : {}),
    data,
  };
}

function parseTypedToolCallState(
  event: AcpToolCallUpdate,
  options?: {
    readonly fallbackStatus?: "pending" | "inProgress" | "completed" | "failed";
  },
): AcpToolCallState | undefined {
  return makeToolCallState(
    {
      toolCallId: event.toolCallId,
      name: "name" in event ? event.name : undefined,
      title: event.title,
      kind: event.kind,
      status: event.status,
      rawInput: event.rawInput,
      rawOutput: event.rawOutput,
      content: event.content,
      locations: event.locations,
    },
    options,
  );
}

export function mergeToolCallState(
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
): AcpToolCallState {
  const nextKind = typeof next.data.kind === "string" ? next.data.kind : undefined;
  const kind = nextKind ?? previous?.kind;
  const title =
    lazyMcpLabel({
      title: typeof next.data.title === "string" ? next.data.title : undefined,
      rawInput: next.data.rawInput ?? previous?.data.rawInput,
    }) ??
    next.title ??
    previous?.title;
  const status = next.status ?? previous?.status;
  const output = next.data.rawOutput;
  const command =
    next.command ??
    (kind === "execute" && isRecord(output) ? normalizeCommandValue(output.command) : undefined) ??
    previous?.command;
  const detail = next.detail ?? previous?.detail;
  return {
    toolCallId: next.toolCallId,
    ...(kind ? { kind } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(detail ? { detail } : {}),
    data: {
      ...previous?.data,
      ...next.data,
      ...(command ? { command } : {}),
    },
  };
}

// Even with bounded content (see TOOL_CALL_CONTENT_MAX_CHARS above), a redrawing terminal
// can still shift its bounded tail window on nearly every notification, which would emit
// a runtime event per redraw. Coalesce those: only emit early when the tool call's detail
// has grown meaningfully since the last emission, otherwise batch up to a small number of
// skipped updates before emitting anyway. Argument-only progress uses the same batch
// limit. Lifecycle, title and structured output changes always emit immediately.
const TOOL_CALL_UPDATE_MIN_DETAIL_GROWTH_CHARS = 256;
const TOOL_CALL_UPDATE_COALESCE_LIMIT = 10;

export interface AcpToolCallEmitDecisionInput {
  readonly previous: AcpToolCallState | undefined;
  readonly next: AcpToolCallState;
  readonly lastEmittedDetailLength: number | undefined;
  readonly skippedSinceEmit: number;
}

export interface AcpToolCallEmitDecision {
  readonly emit: boolean;
  readonly skippedSinceEmit: number;
}

function hasToolCallValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return value !== undefined && value !== null;
}

const GENERIC_TOOL_CALL_TITLES = new Set(
  ["execute", "read", "edit", "search", "other"].map((kind) =>
    deriveToolActivityPresentation({
      itemType: canonicalItemTypeFromAcpToolKind(kind),
      data: { kind },
    }).summary.toLowerCase(),
  ),
);

function isEmptyToolPlaceholder(state: AcpToolCallState): boolean {
  if (
    state.detail ||
    state.command ||
    [state.data.rawInput, state.data.rawOutput, state.data.content, state.data.locations].some(
      hasToolCallValue,
    )
  )
    return false;
  const title = state.title?.trim().toLowerCase();
  return !title || GENERIC_TOOL_CALL_TITLES.has(title) || title === "tool call";
}

export function decideToolCallUpdateEmission(
  input: AcpToolCallEmitDecisionInput,
): AcpToolCallEmitDecision {
  const { previous, next, lastEmittedDetailLength, skippedSinceEmit } = input;
  if (next.status === "completed" || next.status === "failed") {
    return { emit: true, skippedSinceEmit: 0 };
  }
  // Empty native placeholders stay hidden until useful metadata or completion.
  if (isEmptyToolPlaceholder(next)) return { emit: false, skippedSinceEmit };
  // Lifecycle and structured output must stay live even without printable detail.
  // Native JSON snapshots often clone unchanged objects, so compare their values.
  if (
    previous === undefined ||
    previous.status !== next.status ||
    previous.title !== next.title ||
    !isDeepStrictEqual(previous.data.rawOutput, next.data.rawOutput)
  ) {
    return { emit: true, skippedSinceEmit: 0 };
  }
  if (!next.detail || previous.detail === next.detail) {
    if (isDeepStrictEqual(previous.data, next.data)) {
      return { emit: false, skippedSinceEmit };
    }
    // File arguments and diffs can grow while the displayed detail stays fixed.
    // Keep a periodic snapshot without persisting every native argument chunk.
    return skippedSinceEmit + 1 >= TOOL_CALL_UPDATE_COALESCE_LIMIT
      ? { emit: true, skippedSinceEmit: 0 }
      : { emit: false, skippedSinceEmit: skippedSinceEmit + 1 };
  }
  const grewMeaningfully =
    lastEmittedDetailLength === undefined ||
    Math.abs(next.detail.length - lastEmittedDetailLength) >=
      TOOL_CALL_UPDATE_MIN_DETAIL_GROWTH_CHARS;
  if (grewMeaningfully || skippedSinceEmit + 1 >= TOOL_CALL_UPDATE_COALESCE_LIMIT) {
    return { emit: true, skippedSinceEmit: 0 };
  }
  return { emit: false, skippedSinceEmit: skippedSinceEmit + 1 };
}

/** Omitted fields may be supplied by the tracked call; explicit nulls stay cleared. */
export function withTrackedPermissionToolCall(
  params: EffectAcpSchema.RequestPermissionRequest,
  tracked: AcpToolCallState | undefined,
): EffectAcpSchema.RequestPermissionRequest {
  if (!tracked) return params;
  return {
    ...params,
    toolCall: {
      ...params.toolCall,
      ...(params.toolCall.title === undefined && typeof tracked.data.title === "string"
        ? { title: tracked.data.title }
        : {}),
      ...(params.toolCall.kind === undefined && tracked.kind === "execute"
        ? { kind: "execute" as const }
        : {}),
      ...(params.toolCall.rawInput === undefined && tracked.data.rawInput !== undefined
        ? { rawInput: tracked.data.rawInput }
        : {}),
    },
  };
}

export function parsePermissionRequest(
  params: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionRequest {
  const toolCall = makeToolCallState(
    {
      toolCallId: params.toolCall.toolCallId,
      name: "name" in params.toolCall ? params.toolCall.name : undefined,
      title: params.toolCall.title,
      kind: params.toolCall.kind,
      status: params.toolCall.status,
      rawInput: params.toolCall.rawInput,
      rawOutput: params.toolCall.rawOutput,
      content: params.toolCall.content,
      locations: params.toolCall.locations,
    },
    { fallbackStatus: "pending" },
  );
  const kind = normalizeToolKind(params.toolCall.kind) ?? "unknown";
  const nativeTitle = params.toolCall.title?.trim();
  const detail =
    lazyMcpLabel(params.toolCall) ??
    toolCall?.command ??
    (nativeTitle && !["terminal", "tool call"].includes(nativeTitle.toLowerCase())
      ? nativeTitle
      : undefined) ??
    toolCall?.title ??
    toolCall?.detail ??
    (typeof params.sessionId === "string" ? `Session ${params.sessionId}` : undefined);
  return {
    kind,
    ...(detail ? { detail } : {}),
    ...(toolCall ? { toolCall } : {}),
  };
}

// The parsed AcpToolCallState already carries bounded content (see makeToolCallState /
// extractTextContentFromToolCallContent above), but the raw JSON-RPC notification is also
// threaded through as `rawPayload` for logging/debugging and ends up persisted on the
// runtime event. Substitute the same bounded `content`/`rawOutput` there so an oversized
// cumulative update cannot smuggle the unbounded buffer back in through the raw payload.
function boundToolCallRawPayload(
  params: EffectAcpSchema.SessionNotification,
  update: AcpToolCallUpdate,
  toolCall: AcpToolCallState,
): unknown {
  const boundedContent = toolCall.data.content;
  const boundedRawOutput = toolCall.data.rawOutput;
  const contentBounded = update.content !== undefined && boundedContent !== update.content;
  const rawOutputBounded = update.rawOutput !== undefined && boundedRawOutput !== update.rawOutput;
  if (!contentBounded && !rawOutputBounded) {
    return params;
  }
  return {
    ...params,
    update: {
      ...update,
      ...(contentBounded ? { content: boundedContent } : {}),
      ...(rawOutputBounded ? { rawOutput: boundedRawOutput } : {}),
    },
  };
}

/**
 * A permission request with its `rawOutput` and text `content` bounded like tool-call updates,
 * for logging and publishing. Decide on the original request; persist this one.
 */
export function boundPermissionRequestPayload(
  params: EffectAcpSchema.RequestPermissionRequest,
): EffectAcpSchema.RequestPermissionRequest {
  const toolCall = params.toolCall;
  const rawOutput =
    toolCall.rawOutput === undefined ? undefined : boundToolCallRawOutput(toolCall.rawOutput);
  const content = Array.isArray(toolCall.content)
    ? (extractTextContentFromToolCallContent(toolCall.content).content ?? toolCall.content)
    : toolCall.content;
  const rawOutputBounded = rawOutput !== toolCall.rawOutput;
  const contentBounded = content !== toolCall.content;
  if (!rawOutputBounded && !contentBounded) return params;
  return {
    ...params,
    toolCall: {
      ...toolCall,
      ...(rawOutputBounded ? { rawOutput } : {}),
      ...(contentBounded ? { content } : {}),
    },
  };
}

export function parseSessionUpdateEvent(params: EffectAcpSchema.SessionNotification): {
  readonly modeId?: string;
  readonly events: ReadonlyArray<AcpParsedSessionEvent>;
} {
  const upd = params.update;
  const events: Array<AcpParsedSessionEvent> = [];
  let modeId: string | undefined;

  switch (upd.sessionUpdate) {
    case "notice": {
      const title = upd.title.trim().slice(0, 1024);
      const description = upd.description?.trim().slice(0, 4096);
      if (title)
        events.push({
          _tag: "NoticeReceived",
          severity: upd.severity.trim().slice(0, 64) || "info",
          title,
          ...(description ? { description } : {}),
          rawPayload: params,
        });
      break;
    }
    case "current_mode_update": {
      modeId = upd.currentModeId.trim();
      if (modeId) {
        events.push({
          _tag: "ModeChanged",
          modeId,
        });
      }
      break;
    }
    case "plan": {
      const plan = upd.entries.map((entry, index) => ({
        step: entry.content.trim().length > 0 ? entry.content.trim() : `Step ${index + 1}`,
        status: normalizePlanStepStatus(entry.status),
      }));
      if (plan.length > 0) {
        events.push({
          _tag: "PlanUpdated",
          payload: {
            plan,
          },
          rawPayload: params,
        });
      }
      break;
    }
    case "tool_call": {
      const toolCall = parseTypedToolCallState(upd, {
        fallbackStatus: "pending",
      });
      if (toolCall) {
        events.push({
          _tag: "ToolCallUpdated",
          toolCall,
          rawPayload: boundToolCallRawPayload(params, upd, toolCall),
        });
      }
      break;
    }
    case "tool_call_update": {
      const toolCall = parseTypedToolCallState(upd);
      if (toolCall) {
        events.push({
          _tag: "ToolCallUpdated",
          toolCall,
          rawPayload: boundToolCallRawPayload(params, upd, toolCall),
        });
      }
      break;
    }
    case "usage_update": {
      // Decoded tolerantly: finite nonnegative usage and a positive window, else ignored.
      const used: unknown = (upd as { used?: unknown }).used;
      const size: unknown = (upd as { size?: unknown }).size;
      if (
        typeof used === "number" &&
        typeof size === "number" &&
        Number.isFinite(used) &&
        Number.isFinite(size) &&
        used >= 0 &&
        size > 0
      )
        events.push({ _tag: "UsageUpdated", used: Math.round(used), size: Math.round(size) });
      break;
    }
    case "available_commands_update": {
      events.push({
        _tag: "SlashCommandsUpdated",
        commands: upd.availableCommands.map((command) => ({
          name: command.name,
          description: command.description,
          ...(command.input?.hint ? { argumentHint: command.input.hint } : {}),
        })),
      });
      break;
    }
    case "session_info_update": {
      const title = upd.title?.trim().slice(0, 256);
      if (title) events.push({ _tag: "SessionInfoUpdated", title, rawPayload: params });
      break;
    }
    case "agent_thought_chunk":
    case "agent_message_chunk": {
      if (upd.content.type === "text" && upd.content.text.length > 0) {
        events.push({
          _tag: "ContentDelta",
          text: upd.content.text,
          ...(upd.sessionUpdate === "agent_thought_chunk"
            ? { streamKind: "reasoning_text" as const }
            : {}),
          rawPayload: params,
        });
      }
      break;
    }
    default:
      break;
  }

  return { ...(modeId !== undefined ? { modeId } : {}), events };
}
