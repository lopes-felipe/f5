import type {
  CodexCollaborationAgentStatus,
  CodexCollaborationTool,
  CompactSubagentState,
  RuntimeItemStatus,
  TurnId,
} from "@t3tools/contracts";

import { classifyCompactCommand } from "@t3tools/shared/commandSummary";
import { isImageOnlyBootstrapPrompt } from "@t3tools/shared/composerSendText";

/** A small pixel band prevents a large viewport from rearming while the reader is in history. */
export const TIMELINE_AT_END_PX = 40;
/** Time constant of the tail-follow glide: about 95% of the way after three of these. */
export const FOLLOW_GLIDE_TAU_MS = 80;
/**
 * Beyond this many viewports from the end, following first jumps to half a viewport
 * short of it and glides the rest, rather than crossing the whole distance.
 */
export const FOLLOW_FAR_VIEWPORTS = 1.5;

/**
 * The next `followNextTailNonce`: the request time (`performance.now()`), kept strictly
 * increasing. The timeline drops a request older than the reader's last scroll away, so
 * a wheel landing between the request and the timeline acting on it is never undone.
 */
export function nextFollowTailRequest(previous: number, now = performance.now()): number {
  return now > previous ? now : previous + 0.001;
}

/** Whether a follow request was made before the reader last scrolled away from the end. */
export function isFollowRequestSuperseded(request: number, lastLeftEndAt: number): boolean {
  return lastLeftEndAt > request;
}

/**
 * One frame of the tail-follow glide: the distance to move toward the end, given the
 * remaining `delta`, the frame's elapsed time and the viewport height.
 */
export function followGlideStep(delta: number, elapsedMs: number, viewportPx: number): number {
  if (delta <= 0.5) return 0;
  if (delta > viewportPx * FOLLOW_FAR_VIEWPORTS) return delta - viewportPx * 0.5;
  // Time-based, so slow frames converge in the same wall time; the cap only
  // bounds the first frame after a paused (background) tab.
  const dt = Math.min(200, Math.max(1, elapsedMs));
  return Math.min(delta, Math.max(1, delta * (1 - Math.exp(-dt / FOLLOW_GLIDE_TAU_MS))));
}

const NO_LIVE_ROWS: ReadonlySet<string> = new Set();

/**
 * Ids of the rows that belong to the running turn, so their growth glides while
 * other rows pin. The running turn is matched by id when it is known (`null`:
 * none is running yet), since automation and continuation turns have no user
 * message and a steering message can land inside the turn. Only when it is
 * unknown do rows after the newest user message count, and with no user message
 * loaded nothing does: the whole list is never live. The working row always is.
 */
export function collectLiveTurnRowIds<Row extends { readonly id: string; readonly kind: string }>(
  rows: ReadonlyArray<Row>,
  input: {
    readonly isWorking: boolean;
    readonly activeTurnId: string | null | undefined;
    readonly turnIdOf: (row: Row) => string | null | undefined;
    readonly isUserMessage: (row: Row) => boolean;
  },
): ReadonlySet<string> {
  if (!input.isWorking) return NO_LIVE_ROWS;
  const live = new Set<string>();
  const working = new Set<string>();
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.kind === "working") {
      live.add(row.id);
      working.add(row.id);
      continue;
    }
    if (input.activeTurnId !== undefined) {
      const turnId = input.turnIdOf(row);
      if (turnId == null) continue;
      // Rows sit in turn order, so the first row of another turn ends the scan.
      if (turnId !== input.activeTurnId) return live;
      live.add(row.id);
      continue;
    }
    if (input.isUserMessage(row)) return live;
    live.add(row.id);
  }
  return input.activeTurnId !== undefined ? live : working;
}

/** How long an appended row's size changes count as new content that glides. */
export const FRESH_ROW_LIVE_MS = 1000;

export interface FreshTailRowState {
  readonly ids: ReadonlyArray<string>;
  readonly known: ReadonlySet<string>;
  /** Rows appended at the tail that are still laying out, with their expiry. */
  readonly fresh: ReadonlyMap<string, number>;
}

/**
 * Tracks rows appended at the tail after the first rows. Prepended history and
 * rows inserted above the last known content row (regrouping) are not new
 * content; the trailing working row may sit below appended rows. Rows that
 * expire or leave the list drop out. Unchanged ids return `previous`.
 */
export function advanceFreshTailRows(
  previous: FreshTailRowState | null,
  rows: ReadonlyArray<{ readonly id: string; readonly kind: string }>,
  now: number,
): FreshTailRowState {
  const sameIds =
    previous !== null &&
    previous.ids.length === rows.length &&
    rows.every((row, index) => row.id === previous.ids[index]);
  if (sameIds) {
    if ([...previous.fresh.values()].every((expiresAt) => expiresAt > now)) return previous;
    return {
      ...previous,
      fresh: new Map([...previous.fresh].filter(([, expiresAt]) => expiresAt > now)),
    };
  }
  const ids = rows.map((row) => row.id);
  const known = new Set(ids);
  const fresh = new Map<string, number>();
  for (const [id, expiresAt] of previous?.fresh ?? []) {
    if (expiresAt > now && known.has(id)) fresh.set(id, expiresAt);
  }
  if (previous && previous.known.size > 0) {
    const lastKnownContentIndex = rows.findLastIndex(
      (row) => row.kind !== "working" && previous.known.has(row.id),
    );
    if (lastKnownContentIndex !== -1) {
      for (const row of rows.slice(lastKnownContentIndex + 1)) {
        if (row.kind !== "working" && !previous.known.has(row.id)) {
          fresh.set(row.id, now + FRESH_ROW_LIVE_MS);
        }
      }
    }
  }
  return { ids, known, fresh };
}

export function hasFreshTailRow(state: FreshTailRowState | null, now: number): boolean {
  if (!state) return false;
  for (const expiresAt of state.fresh.values()) if (expiresAt > now) return true;
  return false;
}

export function isFreshTailRow(state: FreshTailRowState | null, id: string, now: number): boolean {
  return (state?.fresh.get(id) ?? 0) > now;
}

export function timelineIsAtEnd(state: {
  contentLength: number;
  scroll: number;
  scrollLength: number;
}): boolean {
  return state.contentLength - state.scroll - state.scrollLength < TIMELINE_AT_END_PX;
}

import { extractTrailingAttachedFiles } from "../../lib/attachedFiles";
import { formatDuration, matchesWorkLogFilter, type WorkLogEntry } from "../../session-logic";
import type { WorkLogFilter } from "../../appSettings";
import { extractTrailingTerminalContexts } from "../../lib/terminalContext";

export interface TimelineDurationMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt: string;
  completedAt?: string | undefined;
}

export function computeMessageDurationStart(
  messages: ReadonlyArray<TimelineDurationMessage>,
): Map<string, string> {
  const result = new Map<string, string>();
  let lastBoundary: string | null = null;

  for (const message of messages) {
    if (message.role === "user") {
      lastBoundary = message.createdAt;
    }
    result.set(message.id, lastBoundary ?? message.createdAt);
    if (message.role === "assistant" && message.completedAt) {
      lastBoundary = message.completedAt;
    }
  }

  return result;
}

export function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

/** The work-entry fields the classifiers below read. */
export type WorkEntryClassificationSource = Pick<
  WorkLogEntry,
  | "label"
  | "toolTitle"
  | "command"
  | "itemType"
  | "requestKind"
  | "searchSummary"
  | "readPaths"
  | "fileChangeId"
  | "changedFiles"
  | "tone"
  | "subagentType"
>;

export function normalizedWorkEntryHeading(
  workEntry: Pick<WorkLogEntry, "label" | "toolTitle">,
): string {
  return normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label).trim();
}

function collapsePreviewWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** "ToolSearch" → "Tool search"; MCP-style `mcp__server__tool` names keep the tool part. */
export function humanizeToolName(name: string): string {
  const base = name.split("__").findLast((segment) => segment.length > 0) ?? name;
  const words = base
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
  if (words.length === 0) return name;
  const sentence = words.join(" ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`;
}

/** Input fields that say what a call is about, most telling first. */
const DYNAMIC_TOOL_PREVIEW_KEYS = [
  "query",
  "question",
  "url",
  "subject",
  "description",
  "prompt",
  "pattern",
  "skill",
  "name",
  "path",
  "title",
  "taskId",
] as const;

const PREVIEW_PAIR_VALUE_MAX_CHARS = 60;

function formatToolPreviewValue(key: string, value: string): string {
  const collapsed = collapsePreviewWhitespace(value);
  return key === "url" ? collapsed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "") : collapsed;
}

function truncatePreviewValue(value: string): string {
  return value.length > PREVIEW_PAIR_VALUE_MAX_CHARS
    ? `${value.slice(0, PREVIEW_PAIR_VALUE_MAX_CHARS - 1).trimEnd()}…`
    : value;
}

/** Up to three primitive `key: value` pairs; strings optionally quoted. */
export function summarizeToolInputPairs(
  input: Record<string, unknown>,
  options?: { quoteStrings?: boolean },
): string | null {
  const pairs = Object.entries(input)
    .filter(
      ([, value]) =>
        typeof value === "string" || typeof value === "number" || typeof value === "boolean",
    )
    .slice(0, 3)
    .map(([key, value]) => {
      if (typeof value !== "string") return `${key}: ${String(value)}`;
      const text = truncatePreviewValue(collapsePreviewWhitespace(value));
      return `${key}: ${options?.quoteStrings ? `"${text}"` : text}`;
    });
  return pairs.length > 0 ? pairs.join(" · ") : null;
}

/** A decimal literal as `sign|digits|exponent`, without leading or trailing zeros. */
function canonicalDecimal(literal: string): string {
  const match = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!match) return literal;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const digits = `${whole}${fraction}`;
  const leading = digits.length - digits.replace(/^0+/, "").length;
  const significant = digits.slice(leading).replace(/0+$/, "");
  if (significant.length === 0) return "0";
  // Value = 0.significant × 10^(scale), counting from the first significant digit.
  const scale = Number(exponent) + whole.length - leading;
  return `${sign}|${significant}|${scale}`;
}

/**
 * Whether every number literal (outside strings) survives `JSON.parse` exactly. Large
 * integers, long fractions and exponent forms can all be rounded to the nearest double.
 */
function preservesJsonNumbers(text: string): boolean {
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char !== "-" && (char < "0" || char > "9")) continue;
    const literal = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index))?.[0];
    if (!literal) continue;
    const parsed = Number(literal);
    if (!Number.isFinite(parsed)) return false;
    if (canonicalDecimal(String(parsed)) !== canonicalDecimal(literal)) return false;
    index += literal.length - 1;
  }
  return true;
}

/** A JSON object, or null when the text isn't one or parsing would round one of its numbers. */
export function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
  const trimmed = text?.trim();
  if (!trimmed?.startsWith("{") || !preservesJsonNumbers(trimmed)) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function dynamicToolPreview(rest: string): string | null {
  const trimmed = rest.trim();
  if (trimmed.length === 0) return null;
  if (!trimmed.startsWith("{")) return collapsePreviewWhitespace(trimmed);
  const input = parseJsonObject(trimmed);
  if (input) {
    for (const key of DYNAMIC_TOOL_PREVIEW_KEYS) {
      const value = input[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return formatToolPreviewValue(key, value);
      }
    }
    // AskUserQuestion: a failed call keeps its row, so say what it asked.
    const questions = Array.isArray(input.questions)
      ? input.questions
          .map((item) =>
            item && typeof item === "object" ? (item as { question?: unknown }).question : null,
          )
          .filter((text): text is string => typeof text === "string" && text.trim().length > 0)
      : [];
    if (questions.length > 0) return questions.map(collapsePreviewWhitespace).join(" · ");
    return summarizeToolInputPairs(input);
  }
  // The adapter cuts long inputs mid-JSON; read the telling fields out of the prefix.
  for (const key of DYNAMIC_TOOL_PREVIEW_KEYS) {
    const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(trimmed);
    const raw = match?.[1];
    if (!raw || raw.trim().length === 0) continue;
    let value = raw;
    try {
      value = JSON.parse(`"${raw}"`) as string;
    } catch {
      // A cut escape sequence; the raw text still reads fine.
    }
    return formatToolPreviewValue(key, value);
  }
  return null;
}

/** Up to two initials from an MCP server name: "f5_thread" → "FT", "github" → "G". */
export function mcpServerMonogram(serverName: string): string {
  const segments = serverName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_.-]+/)
    .filter((segment) => segment.length > 0);
  const initials = segments
    .slice(0, 2)
    .map((segment) => segment.charAt(0).toUpperCase())
    .join("");
  return initials || "?";
}

export type DynamicToolIconKind = "search" | "web" | "tasks" | "tool";

export interface DynamicToolDescription {
  heading: string;
  preview: string | null;
  icon: DynamicToolIconKind;
}

function dynamicToolIconKind(toolName: string): DynamicToolIconKind {
  const normalized = toolName.toLowerCase();
  if (normalized === "toolsearch") return "search";
  if (normalized === "webfetch") return "web";
  if (normalized.startsWith("task") || normalized === "todowrite") return "tasks";
  return "tool";
}

/**
 * Generic tool calls arrive as "Tool call" with a `ToolName: {json}` detail.
 * Names the tool and previews its input instead; null for every other row.
 */
export function describeDynamicToolEntry(
  workEntry: Pick<WorkLogEntry, "itemType" | "detail" | "label" | "toolTitle">,
): DynamicToolDescription | null {
  if (workEntry.itemType !== "dynamic_tool_call" || !workEntry.detail) return null;
  if (normalizedWorkEntryHeading(workEntry).toLowerCase() !== "tool call") return null;
  // The space after the colon keeps URLs ("https://…") and drive paths ("C:\…") out.
  const match = /^([A-Za-z][\w.-]*):\s+([\s\S]*)$/.exec(workEntry.detail.trim());
  const toolName = match?.[1];
  if (!toolName) return null;
  return {
    heading: humanizeToolName(toolName),
    preview: dynamicToolPreview(match[2] ?? ""),
    icon: dynamicToolIconKind(toolName),
  };
}

export function normalizedSearchSummary(
  workEntry: Pick<WorkLogEntry, "command" | "searchSummary">,
): string | null {
  if (workEntry.command) {
    const commandClassification = classifyCompactCommand(workEntry.command);
    if (commandClassification.kind === "search") {
      return commandClassification.summary;
    }
  }

  const searchSummary = workEntry.searchSummary?.trim();
  return searchSummary && searchSummary.length > 0 ? searchSummary : null;
}

export function isSearchWorkEntry(
  workEntry: Pick<
    WorkLogEntry,
    "command" | "itemType" | "label" | "requestKind" | "searchSummary" | "toolTitle"
  >,
): boolean {
  if (normalizedSearchSummary(workEntry)) {
    return true;
  }

  if (workEntry.requestKind !== "command" && workEntry.itemType !== "command_execution") {
    return false;
  }

  return normalizedWorkEntryHeading(workEntry).toLowerCase().startsWith("searching ");
}

export function isFileReadWorkEntry(
  workEntry: Pick<WorkLogEntry, "label" | "readPaths" | "requestKind" | "toolTitle">,
): boolean {
  if (workEntry.requestKind === "file-read" || (workEntry.readPaths?.length ?? 0) > 0) {
    return true;
  }
  const normalizedLabel = normalizedWorkEntryHeading(workEntry).toLowerCase();
  return normalizedLabel === "read" || normalizedLabel === "read file";
}

export function isFileChangeWorkEntry(
  workEntry: Pick<
    WorkLogEntry,
    "fileChangeId" | "itemType" | "label" | "requestKind" | "toolTitle"
  >,
): boolean {
  if (
    workEntry.fileChangeId ||
    workEntry.requestKind === "file-change" ||
    workEntry.itemType === "file_change"
  ) {
    return true;
  }
  const normalizedLabel = normalizedWorkEntryHeading(workEntry).toLowerCase();
  return normalizedLabel === "file change" || normalizedLabel === "write file";
}

/**
 * How many file-change rows each turn has, from the timeline itself so it holds whether or
 * not exact file-change summaries are loaded or shown. Returns `previous` when nothing
 * changed, so streaming does not invalidate every row.
 */
export function countFileChangeEntriesByTurn(
  entries: ReadonlyArray<
    Pick<
      WorkLogEntry,
      "id" | "fileChangeId" | "itemType" | "label" | "requestKind" | "toolTitle" | "turnId"
    >
  >,
  previous?: Readonly<Record<TurnId, number>>,
): Readonly<Record<TurnId, number>> {
  const idsByTurn = new Map<TurnId, Set<string>>();
  for (const entry of entries) {
    if (!entry.turnId || !isFileChangeWorkEntry(entry)) continue;
    const ids = idsByTurn.get(entry.turnId) ?? new Set<string>();
    ids.add(entry.fileChangeId ?? entry.id);
    idsByTurn.set(entry.turnId, ids);
  }
  const counts: Record<TurnId, number> = {};
  for (const [turnId, ids] of idsByTurn) counts[turnId] = ids.size;
  const keys = Object.keys(counts) as TurnId[];
  if (
    previous &&
    keys.length === Object.keys(previous).length &&
    keys.every((turnId) => previous[turnId] === counts[turnId])
  )
    return previous;
  return counts;
}

/**
 * Whether a row without its own file list may borrow the turn's checkpoint files. Only a
 * turn's sole file-change row may: other rows changed nothing, and with several file
 * changes each would claim every file of the turn.
 */
export function allowsTurnFileFallback(
  entry: Pick<
    WorkLogEntry,
    "fileChangeId" | "itemType" | "label" | "requestKind" | "toolTitle" | "turnId"
  >,
  fileChangeCountByTurnId: Readonly<Record<TurnId, number>> | undefined,
): boolean {
  if (!isFileChangeWorkEntry(entry)) return false;
  return !entry.turnId || (fileChangeCountByTurnId?.[entry.turnId] ?? 0) <= 1;
}

type WorkSummaryBucket = "edit" | "read" | "search" | "command" | "agent" | "tool";

const WORK_SUMMARY_BUCKET_ORDER: ReadonlyArray<WorkSummaryBucket> = [
  "edit",
  "read",
  "search",
  "command",
  "agent",
  "tool",
];

export const WORK_SUMMARY_MAX_BUCKETS = 4;

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

const WORK_SUMMARY_BUCKET_LABEL: Record<WorkSummaryBucket, (count: number) => string> = {
  edit: (count) => `Edited ${plural(count, "file")}`,
  read: (count) => `Read ${plural(count, "file")}`,
  search: (count) => plural(count, "search", "searches"),
  command: (count) => `Ran ${plural(count, "command")}`,
  agent: (count) => plural(count, "agent"),
  tool: (count) => plural(count, "tool call"),
};

function classifyWorkEntryForSummary(entry: WorkEntryClassificationSource): {
  bucket: WorkSummaryBucket;
  paths?: ReadonlyArray<string> | undefined;
} | null {
  // Errors are counted apart (`summarizeWorkGroupIssues`), so they never fold into "N more".
  if (entry.tone === "error") return null;
  if (isFileChangeWorkEntry(entry)) return { bucket: "edit", paths: entry.changedFiles };
  if (isSearchWorkEntry(entry)) return { bucket: "search" };
  if (isFileReadWorkEntry(entry)) {
    // Reads detected from shell commands carry their paths in `changedFiles`.
    return {
      bucket: "read",
      paths: entry.readPaths?.length ? entry.readPaths : entry.changedFiles,
    };
  }
  if (entry.subagentType) return { bucket: "agent" };
  if (entry.command || entry.itemType === "command_execution" || entry.requestKind === "command") {
    return { bucket: "command" };
  }
  if (entry.tone === "tool") return { bucket: "tool" };
  return null;
}

/**
 * One-line summary of a collapsed work group, e.g. "Edited 2 files · Read 5
 * files · Ran 3 commands · 1 more". At most four buckets are named; the rest
 * are counted as "N more". Edits and reads count distinct paths, so a file
 * edited three times is one file; an entry without paths counts once.
 * Thinking, info and error entries are not counted.
 */
export function summarizeWorkGroup(entries: ReadonlyArray<WorkEntryClassificationSource>): string {
  const pathsByBucket = new Map<WorkSummaryBucket, Set<string>>();
  const pathlessCounts = new Map<WorkSummaryBucket, number>();
  const entryCounts = new Map<WorkSummaryBucket, number>();
  for (const entry of entries) {
    const classified = classifyWorkEntryForSummary(entry);
    if (!classified) continue;
    const { bucket, paths } = classified;
    entryCounts.set(bucket, (entryCounts.get(bucket) ?? 0) + 1);
    if (paths && paths.length > 0) {
      const known = pathsByBucket.get(bucket) ?? new Set<string>();
      for (const path of paths) known.add(path);
      pathsByBucket.set(bucket, known);
    } else {
      pathlessCounts.set(bucket, (pathlessCounts.get(bucket) ?? 0) + 1);
    }
  }
  const present = WORK_SUMMARY_BUCKET_ORDER.filter((bucket) => entryCounts.has(bucket));
  if (present.length === 0) {
    return plural(entries.length, "step");
  }
  const named = present.slice(0, WORK_SUMMARY_MAX_BUCKETS);
  const parts = named.map((bucket) =>
    WORK_SUMMARY_BUCKET_LABEL[bucket](
      (pathsByBucket.get(bucket)?.size ?? 0) + (pathlessCounts.get(bucket) ?? 0),
    ),
  );
  const remaining = present
    .slice(WORK_SUMMARY_MAX_BUCKETS)
    .reduce((sum, bucket) => sum + (entryCounts.get(bucket) ?? 0), 0);
  if (remaining > 0) parts.push(`${remaining} more`);
  return parts.join(" · ");
}

export interface WorkGroupIssues {
  readonly errorCount: number;
  readonly warningCount: number;
}

const NO_WORK_GROUP_ISSUES: WorkGroupIssues = { errorCount: 0, warningCount: 0 };

/**
 * Whether a work entry failed outright, as opposed to a softer issue such as a warning.
 * A declined call is the user's choice, so it counts as a warning like a denied review.
 */
export function isWorkEntryError(entry: Pick<WorkLogEntry, "tone" | "status">): boolean {
  return entry.tone === "error" || entry.status === "failed";
}

type WorkGroupIssueSource = Pick<WorkLogEntry, "tone" | "status" | "isIssue" | "warningCount"> & {
  /** Hook and review results shown under the row they belong to. */
  readonly nestedDiagnostics?: ReadonlyArray<WorkGroupIssueSource> | undefined;
};

/** Whether a work entry, or a hook or review nested under it, is an error or other issue. */
export function workEntryHasIssue(entry: WorkGroupIssueSource): boolean {
  return (
    isWorkEntryError(entry) ||
    entry.isIssue === true ||
    (entry.nestedDiagnostics?.some(workEntryHasIssue) ?? false)
  );
}

/**
 * Errors and other issues (warnings, failed hooks) of a work group, shown as pills. Hooks
 * nested under a call count too, and a merged warning counts each time it occurred.
 */
export function summarizeWorkGroupIssues(
  entries: ReadonlyArray<WorkGroupIssueSource>,
): WorkGroupIssues {
  let errorCount = 0;
  let warningCount = 0;
  const count = (entry: WorkGroupIssueSource) => {
    if (isWorkEntryError(entry)) errorCount += 1;
    else if (entry.isIssue) warningCount += entry.warningCount ?? 1;
    for (const diagnostic of entry.nestedDiagnostics ?? []) count(diagnostic);
  };
  for (const entry of entries) count(entry);
  return errorCount === 0 && warningCount === 0
    ? NO_WORK_GROUP_ISSUES
    : { errorCount, warningCount };
}

export function formatWorkGroupIssueCount(count: number, kind: "error" | "warning"): string {
  return plural(count, kind);
}

type WorkEntryTiming = Pick<WorkLogEntry, "createdAt" | "startedAt" | "completedAt" | "status">;

function isTerminalWorkStatus(status: WorkLogEntry["status"]): boolean {
  return status === "completed" || status === "failed" || status === "declined";
}

/**
 * How long a finished call ran. A call folded from several snapshots keeps its first
 * snapshot's `createdAt` and records the finish in `completedAt`; a single completion
 * snapshot carries its start in `startedAt`. Unknown while running or without a start.
 */
export function workEntryDurationMs(entry: WorkEntryTiming): number | undefined {
  if (!isTerminalWorkStatus(entry.status)) return undefined;
  const end = Date.parse(entry.completedAt ?? entry.createdAt);
  const startIso = entry.startedAt ?? (entry.completedAt ? entry.createdAt : undefined);
  if (!startIso) return undefined;
  const start = Date.parse(startIso);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return undefined;
  return end - start;
}

/** A row shows its duration once it took at least this long, or whenever it failed. */
export const WORK_ENTRY_DURATION_MIN_MS = 1_000;

export function shouldShowWorkEntryDuration(
  entry: Pick<WorkLogEntry, "status">,
  durationMs: number | undefined,
): durationMs is number {
  return (
    durationMs !== undefined &&
    (durationMs >= WORK_ENTRY_DURATION_MIN_MS || entry.status === "failed")
  );
}

/** From the group's first start to its last finish; unknown when that is negative. */
export function workGroupDurationMs(
  entries: ReadonlyArray<Pick<WorkLogEntry, "createdAt" | "startedAt" | "completedAt">>,
): number | undefined {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    const entryStart = Date.parse(entry.startedAt ?? entry.createdAt);
    const entryEnd = Date.parse(entry.completedAt ?? entry.createdAt);
    if (!Number.isNaN(entryStart)) start = Math.min(start, entryStart);
    if (!Number.isNaN(entryEnd)) end = Math.max(end, entryEnd);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return end - start;
}

export type WorkGroupMarkdownEntry = Pick<
  WorkLogEntry,
  | "label"
  | "toolTitle"
  | "tone"
  | "status"
  | "isIssue"
  | "command"
  | "changedFiles"
  | "readPaths"
  | "searchSummary"
  | "detail"
> & {
  /** Hook and review results shown under the row; the issues among them are listed too. */
  readonly nestedDiagnostics?:
    | ReadonlyArray<Pick<WorkLogEntry, "label" | "toolTitle" | "tone" | "status" | "isIssue">>
    | undefined;
};

const MARKDOWN_PATHS_MAX = 5;
const MARKDOWN_DETAIL_MAX_CHARS = 160;

/** Text on one line, so it cannot break out of its list item. */
function singleLine(value: string): string {
  return value.replace(/\s*\n\s*/g, " ").trim();
}

/**
 * Inline code that survives backticks and newlines in the value: the fence is one backtick
 * longer than the longest run inside, padded when the value starts or ends with one.
 */
function markdownCode(value: string): string {
  const text = singleLine(value);
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = longestRun > 0 ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Whether a group has anything to copy; thinking rows are left out of the export. */
export function hasWorkGroupMarkdownContent(
  entries: ReadonlyArray<Pick<WorkLogEntry, "tone">>,
): boolean {
  return entries.some((entry) => entry.tone !== "thinking");
}

function sameText(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function workEntryMarkdownPreview(entry: WorkGroupMarkdownEntry, heading: string): string | null {
  if (entry.command) return markdownCode(entry.command);
  const paths = entry.changedFiles?.length ? entry.changedFiles : entry.readPaths;
  if (paths && paths.length > 0) {
    const shown = paths.slice(0, MARKDOWN_PATHS_MAX).map(markdownCode).join(", ");
    const more = paths.length - MARKDOWN_PATHS_MAX;
    return more > 0 ? `${shown} +${more} more` : shown;
  }
  const search = entry.searchSummary ? singleLine(entry.searchSummary) : "";
  if (search) return search;
  const detail = entry.detail?.trim().split("\n")[0]?.trim();
  if (!detail || sameText(detail, heading)) return null;
  return detail.length > MARKDOWN_DETAIL_MAX_CHARS
    ? `${detail.slice(0, MARKDOWN_DETAIL_MAX_CHARS - 1)}…`
    : detail;
}

/**
 * A work group as a Markdown list for pasting into an issue or a chat: one line per step
 * with its command or paths in code spans, failed and declined steps marked. Thinking rows
 * are left out; `issuesOnly` keeps only errors and other issues.
 */
export function formatWorkGroupMarkdown<Entry extends WorkGroupMarkdownEntry>(
  entries: ReadonlyArray<Entry>,
  options: {
    readonly issuesOnly?: boolean;
    readonly durationMs?: number | undefined;
    /** The row's display heading; defaults to its tool title or label. */
    readonly headingOf?: (entry: Entry) => string;
  } = {},
): string {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.tone === "thinking") continue;
    if (options.issuesOnly && !workEntryHasIssue(entry)) continue;
    const heading = singleLine(options.headingOf?.(entry) ?? normalizedWorkEntryHeading(entry));
    const preview = workEntryMarkdownPreview(entry, heading);
    const outcome =
      entry.status === "failed" ? ": failed" : entry.status === "declined" ? ": declined" : "";
    // A command row's heading is often the command itself; say it once, as code.
    const text =
      entry.command && sameText(entry.command, heading)
        ? markdownCode(entry.command)
        : `${heading}${preview ? ` - ${preview}` : ""}`;
    lines.push(`- ${text}${outcome}`);
    for (const diagnostic of entry.nestedDiagnostics ?? []) {
      if (!workEntryHasIssue(diagnostic)) continue;
      lines.push(`  - ${singleLine(normalizedWorkEntryHeading(diagnostic))}`);
    }
  }
  const title =
    options.durationMs !== undefined && options.durationMs >= WORK_ENTRY_DURATION_MIN_MS
      ? `## Work log (${formatDuration(options.durationMs)})`
      : "## Work log";
  return [title, "", ...lines].join("\n");
}

/**
 * The row an issue jump lands on. After a jump whose row is still in view, the next or
 * previous issue row past it. Otherwise the first issue in view or below it going down, and
 * the last one in view or above it going up, so an issue already on screen is reached first.
 * `undefined` at either end.
 */
export function resolveIssueJumpTarget(input: {
  readonly issueRowIndices: ReadonlyArray<number>;
  readonly direction: 1 | -1;
  readonly firstVisibleIndex: number;
  readonly lastVisibleIndex: number;
  readonly lastJumpIndex: number;
}): number | undefined {
  const { issueRowIndices, direction, firstVisibleIndex, lastVisibleIndex, lastJumpIndex } = input;
  if (
    lastJumpIndex >= 0 &&
    lastJumpIndex >= firstVisibleIndex &&
    lastJumpIndex <= lastVisibleIndex
  ) {
    return direction > 0
      ? issueRowIndices.find((index) => index > lastJumpIndex)
      : issueRowIndices.findLast((index) => index < lastJumpIndex);
  }
  return direction > 0
    ? issueRowIndices.find((index) => index >= firstVisibleIndex)
    : issueRowIndices.findLast((index) => index <= lastVisibleIndex);
}

/** Details longer than this, or spanning lines, expand under their row instead of truncating. */
export const WORK_ENTRY_DETAIL_INLINE_MAX_CHARS = 120;

/** Whether a plain row offers its full detail (output, error text, an aside's answer). */
export function isWorkEntryDetailExpandable(
  entry: Pick<WorkLogEntry, "detail" | "tone" | "status" | "activityKind">,
): boolean {
  const detail = entry.detail?.trim();
  if (!detail) return false;
  return (
    entry.activityKind === "native.aside" ||
    isWorkEntryError(entry) ||
    detail.includes("\n") ||
    detail.length > WORK_ENTRY_DETAIL_INLINE_MAX_CHARS
  );
}

/**
 * Index of the newest user message row, or -1. Work groups above it belong to
 * finished turns and may collapse; the latest turn never collapses under the
 * reader.
 */
export function findLastUserMessageRowIndex(
  rows: ReadonlyArray<{ readonly kind: string; readonly message?: { readonly role: string } }>,
): number {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.kind === "message" && row.message?.role === "user") return index;
  }
  return -1;
}

export interface TimelineRowIndexSource {
  readonly id: string;
  readonly groupedEntryIds?: ReadonlyArray<string>;
}

export function buildTimelineEntryRowIndexMap(
  rows: ReadonlyArray<TimelineRowIndexSource>,
): Map<string, number> {
  const map = new Map<string, number>();
  rows.forEach((row, index) => {
    map.set(row.id, index);
    for (const entryId of row.groupedEntryIds ?? []) map.set(entryId, index);
  });
  return map;
}

function evenlySample(values: ReadonlyArray<number>, count: number): number[] {
  if (values.length <= count) return [...values];
  if (count <= 1) return values.length > 0 ? [values[0]!] : [];
  const result: number[] = [];
  for (let index = 0; index < count; index += 1) {
    result.push(values[Math.round((index * (values.length - 1)) / (count - 1))]!);
  }
  return [...new Set(result)];
}

export function sampleTimelineMinimapRowIndices(input: {
  readonly rowCount: number;
  readonly boundaryIndices: ReadonlyArray<number>;
  readonly activeRowIndex: number;
  readonly maxMarkers?: number;
}): number[] {
  const maxMarkers = Math.max(2, input.maxMarkers ?? 200);
  if (input.rowCount <= 0) return [];
  if (input.rowCount <= maxMarkers) {
    return Array.from({ length: input.rowCount }, (_, index) => index);
  }

  const last = input.rowCount - 1;
  const active = Math.min(last, Math.max(0, input.activeRowIndex));
  const mandatory = [
    0,
    ...input.boundaryIndices.filter((index) => index > 0 && index < last),
    active,
    last,
  ].sort((left, right) => left - right);
  const uniqueMandatory = [...new Set(mandatory)];
  const anchors = [...new Set([0, active, last])];
  const keptMandatory =
    uniqueMandatory.length <= maxMarkers
      ? uniqueMandatory
      : [
          ...anchors,
          ...evenlySample(
            uniqueMandatory.filter((index) => !anchors.includes(index)),
            maxMarkers - anchors.length,
          ),
        ].sort((left, right) => left - right);
  if (keptMandatory.length >= maxMarkers) return keptMandatory;

  const remaining = maxMarkers - keptMandatory.length;
  const mandatorySet = new Set(keptMandatory);
  const candidates = Array.from({ length: input.rowCount }, (_, index) => index).filter(
    (index) => !mandatorySet.has(index),
  );
  return [...keptMandatory, ...evenlySample(candidates, remaining)].sort(
    (left, right) => left - right,
  );
}

export function findNearestMinimapMarkerIndex(
  markerRowIndices: ReadonlyArray<number>,
  targetRowIndex: number,
): number {
  if (markerRowIndices.length === 0) return -1;
  let low = 0;
  let high = markerRowIndices.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const value = markerRowIndices[middle]!;
    if (value === targetRowIndex) return middle;
    if (value < targetRowIndex) low = middle + 1;
    else high = middle - 1;
  }
  if (low >= markerRowIndices.length) return markerRowIndices.length - 1;
  if (high < 0) return 0;
  return targetRowIndex - markerRowIndices[high]! <= markerRowIndices[low]! - targetRowIndex
    ? high
    : low;
}

export function resolveActiveTurnRailIndex(
  markerRowIndices: ReadonlyArray<number>,
  activeRowIndex: number,
): number {
  const nearest = findNearestMinimapMarkerIndex(markerRowIndices, activeRowIndex);
  if (nearest < 0) return -1;
  return markerRowIndices[nearest]! > activeRowIndex && nearest > 0 ? nearest - 1 : nearest;
}

export const TIMELINE_TURN_RAIL_ITEM_SPACING = 8;
export const TIMELINE_TURN_RAIL_MIN_ITEMS = 2;
export const TIMELINE_TURN_RAIL_PERSISTENT_GUTTER = 48;
export const TIMELINE_TURN_RAIL_HIT_STRIP_LEFT = 4;
export const TIMELINE_TURN_RAIL_HIT_STRIP_MAX_WIDTH = 40;
export const TIMELINE_TURN_RAIL_EXPANDED_HIT_STRIP_WIDTH = "22rem";

/** Left gutter needed before the turn outline replaces the left tick rail. */
export const TURN_OUTLINE_MIN_GUTTER = 280;
/** Right gutter needed before status cards leave the transcript for the gutter. */
export const GUTTER_CARDS_MIN_GUTTER = 320;
/** Hide a gutter feature this far below its threshold, so a drag across it cannot flicker. */
export const GUTTER_FEATURE_HYSTERESIS = 24;

export function resolveGutterFeature(
  gutterPx: number,
  wasOn: boolean,
  showAt: number,
  hysteresis: number = GUTTER_FEATURE_HYSTERESIS,
): boolean {
  if (!Number.isFinite(gutterPx)) return false;
  return gutterPx >= (wasOn ? showAt - hysteresis : showAt);
}

export function resolveTimelineTurnRailHasPersistentGutter(gutterPx: number): boolean {
  return Number.isFinite(gutterPx) && gutterPx >= TIMELINE_TURN_RAIL_PERSISTENT_GUTTER;
}

export function resolveTimelineTurnRailHitStripWidth(gutterPx: number): number {
  if (!Number.isFinite(gutterPx)) return 0;
  return Math.max(
    0,
    Math.min(
      TIMELINE_TURN_RAIL_HIT_STRIP_MAX_WIDTH,
      Math.floor(gutterPx) - TIMELINE_TURN_RAIL_HIT_STRIP_LEFT,
    ),
  );
}

export function resolveTimelineTurnRailHeightStyle(itemCount: number): string {
  return `min(${Math.max(1, (itemCount - 1) * TIMELINE_TURN_RAIL_ITEM_SPACING)}px, 100%)`;
}

export function resolveTimelineTurnRailTopPercent(index: number, itemCount: number): number {
  if (itemCount <= 1) return 0;
  return (Math.max(0, Math.min(index, itemCount - 1)) / (itemCount - 1)) * 100;
}

export function resolveTimelineTurnRailIndexFromPointer(input: {
  readonly itemCount: number;
  readonly railTop: number;
  readonly railHeight: number;
  readonly pointerY: number;
}): number | null {
  if (input.itemCount <= 0 || input.railHeight <= 0) return null;
  if (input.itemCount === 1) return 0;
  const progress = Math.max(0, Math.min(1, (input.pointerY - input.railTop) / input.railHeight));
  return Math.max(0, Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))));
}

export function resolveTimelineTurnRailInteractiveWidth(
  collapsedWidth: number,
  expanded: boolean,
): number | string {
  return expanded ? TIMELINE_TURN_RAIL_EXPANDED_HIT_STRIP_WIDTH : collapsedWidth;
}

export interface TimelineTurnRailRowSource {
  readonly id: string;
  readonly kind: string;
  readonly createdAt?: string | null;
  readonly showCompletionDivider?: boolean;
  readonly message?: ThoughtOnlyMessageSource & {
    readonly attachments?: ReadonlyArray<{ readonly name: string }>;
  };
}

export interface ThoughtOnlyMessageSource {
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly streaming?: boolean;
  readonly reasoningText?: string;
  readonly reasoningTokens?: number;
}

/** Shown where a finished turn ended on reasoning without any reply text. */
export const FINISHED_WITHOUT_REPLY_LABEL = "Finished without a reply";

/**
 * A finished assistant message that carries only reasoning, such as an ACP
 * agent's thought between two tool calls. It renders as a compact Thought row.
 */
export function isThoughtOnlyAssistantMessage(message: ThoughtOnlyMessageSource): boolean {
  if (message.role !== "assistant" || message.streaming || /\S/.test(message.text)) return false;
  return /\S/.test(message.reasoningText ?? "") || (message.reasoningTokens ?? 0) > 0;
}

export interface TimelineTurnRailItem {
  readonly id: string;
  readonly rowIndex: number;
  readonly createdAt: string | null;
  readonly userText: string | null;
  readonly assistantText: string | null;
}

/** Previews read at most this much of a message, so long responses stay cheap. */
export const TURN_RAIL_PREVIEW_SOURCE_CHARS = 4_096;
/** Displayed previews are cut to this many characters. */
export const TURN_RAIL_PREVIEW_DISPLAY_CHARS = 240;

function compactTurnRailPreview(value: string | null | undefined): string | null {
  const compacted =
    value?.slice(0, TURN_RAIL_PREVIEW_SOURCE_CHARS).replace(/\s+/g, " ").trim() ?? "";
  if (compacted.length === 0) return null;
  return compacted.length > TURN_RAIL_PREVIEW_DISPLAY_CHARS
    ? `${compacted.slice(0, TURN_RAIL_PREVIEW_DISPLAY_CHARS - 1).trimEnd()}…`
    : compacted;
}

// Previews per message object: a message is immutable, and streaming replaces it.
const userPreviewCache = new WeakMap<object, string | null>();
const assistantPreviewCache = new WeakMap<object, string | null>();
const thoughtOnlyCache = new WeakMap<object, boolean>();

function cachedIsThoughtOnly(message: ThoughtOnlyMessageSource): boolean {
  let thoughtOnly = thoughtOnlyCache.get(message);
  if (thoughtOnly === undefined) {
    thoughtOnly = isThoughtOnlyAssistantMessage(message);
    thoughtOnlyCache.set(message, thoughtOnly);
  }
  return thoughtOnly;
}

function cachedPreview(
  cache: WeakMap<object, string | null>,
  message: NonNullable<TimelineTurnRailRowSource["message"]>,
  derive: () => string | null,
): string | null {
  if (cache.has(message)) return cache.get(message)!;
  const preview = derive();
  cache.set(message, preview);
  return preview;
}

function summarizeNames(names: ReadonlyArray<string>): string | null {
  const nonempty = names.map((name) => name.trim()).filter(Boolean);
  if (nonempty.length === 0) return null;
  const shown = nonempty.slice(0, 3).join(", ");
  return nonempty.length > 3 ? `${shown} +${nonempty.length - 3} more` : shown;
}

function resolveTurnRailUserPreview(
  message: NonNullable<TimelineTurnRailRowSource["message"]>,
): string | null {
  // An image-only message previews its images, not the prompt sent in their place.
  const attached = extractTrailingAttachedFiles(
    isImageOnlyBootstrapPrompt(message.text) ? "" : message.text,
  );
  const terminal = extractTrailingTerminalContexts(attached.promptText);
  return (
    compactTurnRailPreview(terminal.promptText) ??
    summarizeNames(attached.filePaths.map((path) => path.split(/[\\/]/).at(-1) ?? path)) ??
    summarizeNames(message.attachments?.map(({ name }) => name) ?? []) ??
    compactTurnRailPreview(terminal.previewTitle)
  );
}

/**
 * One item per user turn, with its prompt and the turn's final assistant
 * text as plain-text previews. A single forward pass; previews are cached per
 * message, so a streaming delta only recomputes the message it replaced.
 */
export function deriveTimelineTurnRailItems(
  rows: ReadonlyArray<TimelineTurnRailRowSource>,
): TimelineTurnRailItem[] {
  const items: TimelineTurnRailItem[] = [];
  let current: {
    id: string;
    rowIndex: number;
    createdAt: string | null;
    userText: string | null;
    assistantText: string | null;
  } | null = null;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    const message = row.kind === "message" ? row.message : undefined;
    if (!message) continue;
    if (message.role === "user") {
      if (current) items.push(current);
      current = {
        id: row.id,
        rowIndex,
        createdAt: row.createdAt ?? null,
        userText: cachedPreview(userPreviewCache, message, () =>
          resolveTurnRailUserPreview(message),
        ),
        assistantText: null,
      };
    } else if (message.role === "assistant" && current && !cachedIsThoughtOnly(message)) {
      current.assistantText = cachedPreview(assistantPreviewCache, message, () =>
        compactTurnRailPreview(message.text),
      );
    }
  }
  if (current) items.push(current);
  return items;
}

/** Completed answers only: commentary and tool output are not answer destinations. */
export function deriveTimelineAssistantRailItems(
  rows: ReadonlyArray<TimelineTurnRailRowSource>,
): TimelineTurnRailItem[] {
  const items: TimelineTurnRailItem[] = [];
  let userText: string | null = null;
  // The newest reply since the last prompt or answer: the destination of a turn that
  // replied and then ended on a thought.
  let lastReply: { row: TimelineTurnRailRowSource; rowIndex: number; preview: string } | null =
    null;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    const message = row.kind === "message" ? row.message : undefined;
    if (!message) continue;
    if (message.role === "user") {
      userText = cachedPreview(userPreviewCache, message, () =>
        resolveTurnRailUserPreview(message),
      );
      lastReply = null;
      continue;
    }
    if (message.role !== "assistant") continue;
    const thoughtOnly = cachedIsThoughtOnly(message);
    const preview = thoughtOnly
      ? null
      : cachedPreview(assistantPreviewCache, message, () => compactTurnRailPreview(message.text));
    if (preview !== null) lastReply = { row, rowIndex, preview };
    if (!row.showCompletionDivider) continue;
    const target =
      thoughtOnly && lastReply
        ? lastReply
        : { row, rowIndex, preview: thoughtOnly ? FINISHED_WITHOUT_REPLY_LABEL : preview };
    items.push({
      id: target.row.id,
      rowIndex: target.rowIndex,
      createdAt: target.row.createdAt ?? null,
      userText,
      assistantText: target.preview,
    });
    lastReply = null;
  }
  return items;
}

/**
 * Each turn's answer: the last answer destination at or after the turn's
 * prompt and before the next one, or null while the turn has none.
 * Both lists are in row order.
 */
export function pairTurnRailAnswers(
  turns: ReadonlyArray<TimelineTurnRailItem>,
  answers: ReadonlyArray<TimelineTurnRailItem>,
): Array<TimelineTurnRailItem | null> {
  const paired: Array<TimelineTurnRailItem | null> = [];
  let next = 0;
  for (let index = 0; index < turns.length; index += 1) {
    const start = turns[index]!.rowIndex;
    const end = turns[index + 1]?.rowIndex ?? Number.POSITIVE_INFINITY;
    let match: TimelineTurnRailItem | null = null;
    while (next < answers.length && answers[next]!.rowIndex < end) {
      if (answers[next]!.rowIndex >= start) match = answers[next]!;
      next += 1;
    }
    paired.push(match);
  }
  return paired;
}

export function resolveCodexCollaborationHeading(
  tool: CodexCollaborationTool,
  status: RuntimeItemStatus | undefined,
  receiverCount: number,
): string {
  const failed = status === "failed" || status === "declined";
  if (failed) {
    return {
      spawnAgent: "Agent spawn failed",
      sendInput: "Message delivery failed",
      resumeAgent: "Agent resume failed",
      wait: "Agent wait failed",
      closeAgent: "Agent close failed",
    }[tool];
  }
  const completed = status === "completed";
  const target =
    receiverCount > 0 ? `${receiverCount} ${receiverCount === 1 ? "agent" : "agents"}` : null;
  switch (tool) {
    case "spawnAgent":
      return completed ? "Spawned agent" : "Spawning agent";
    case "sendInput":
      if (!target) return completed ? "Sent message" : "Sending message";
      return `${completed ? "Sent message to" : "Sending message to"} ${target}`;
    case "resumeAgent":
      return completed ? "Resumed agent" : "Resuming agent";
    case "wait":
      return completed
        ? "Finished waiting"
        : target
          ? `Waiting for ${target}`
          : "Waiting for agents";
    case "closeAgent":
      return completed ? "Closed agent" : "Closing agent";
  }
}

export function resolveCodexCollaborationStatusLabel(
  status: CodexCollaborationAgentStatus,
): string {
  return {
    pendingInit: "Pending",
    running: "Running",
    interrupted: "Interrupted",
    completed: "Completed",
    errored: "Errored",
    shutdown: "Shut down",
    notFound: "Not found",
  }[status];
}

export function formatWorkingTimer(startIso: string, endIso: string): string | null {
  const startedAtMs = Date.parse(startIso);
  const endedAtMs = Date.parse(endIso);
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) {
    return null;
  }

  const elapsedSeconds = Math.max(0, Math.floor((endedAtMs - startedAtMs) / 1000));
  if (elapsedSeconds < 60) {
    return `${elapsedSeconds}s`;
  }

  const hours = Math.floor(elapsedSeconds / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;

  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }

  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/** The working row's label: `Working · 12s`, or `Working…` before the turn has a start. */
export function formatWorkingLabel(createdAt: string | null, nowIso: string): string {
  return createdAt ? `Working · ${formatWorkingTimer(createdAt, nowIso) ?? "0s"}` : "Working…";
}

/** How long a newly appended row keeps its entrance animation. */
export const ROW_ARRIVAL_DURATION_MS = 600;

export interface RowArrivalState {
  readonly threadId: string | null;
  readonly knownIds: ReadonlySet<string>;
  /** The id list `knownIds` was built from; an identical list skips the diff. */
  readonly rowIds?: ReadonlyArray<string>;
  readonly followNextTailNonce: number;
  /** Entering row ids and when their animation ends. */
  readonly entering: ReadonlyMap<string, number>;
}

/**
 * Which rows play the entrance animation. A thread's first rows (its loaded
 * history) are a baseline that never animates, and neither does history
 * prepended above it. A row appended below the first known row enters only
 * while a turn is working or right after a send asked the list to follow the
 * tail, so an idle second batch of loaded history stays still.
 */
export function advanceRowArrivals(
  previous: RowArrivalState | null,
  input: {
    readonly threadId: string | null;
    readonly rowIds: ReadonlyArray<string>;
    readonly isWorking: boolean;
    readonly followNextTailNonce: number;
    readonly now: number;
  },
): RowArrivalState {
  if (!previous || previous.threadId !== input.threadId) {
    return {
      threadId: input.threadId,
      knownIds: new Set(input.rowIds),
      rowIds: input.rowIds,
      followNextTailNonce: input.followNextTailNonce,
      entering: new Map(),
    };
  }
  // Called on every render: an unchanged (memoized) id list with nothing to
  // expire returns without rebuilding any sets.
  if (
    previous.rowIds === input.rowIds &&
    input.followNextTailNonce === previous.followNextTailNonce &&
    [...previous.entering.values()].every((expiresAt) => expiresAt > input.now)
  ) {
    return previous;
  }
  // New rows above the first known row are prepended history. Appended rows
  // can land before a trailing row such as the working indicator, so anything
  // new below the first known row counts as appended.
  const firstKnownIndex =
    previous.knownIds.size === 0 ? -1 : input.rowIds.findIndex((id) => previous.knownIds.has(id));
  const followed = input.followNextTailNonce !== previous.followNextTailNonce;
  const admitsArrivals = input.isWorking || followed;
  const present = new Set(input.rowIds);
  let changed =
    followed ||
    present.size !== previous.knownIds.size ||
    input.rowIds.some((id) => !previous.knownIds.has(id));
  const entering = new Map<string, number>();
  for (const [id, expiresAt] of previous.entering) {
    if (expiresAt > input.now && present.has(id)) entering.set(id, expiresAt);
    else changed = true;
  }
  // Every known row gone (a rewind or reload) leaves nothing to append below.
  if (admitsArrivals && (previous.knownIds.size === 0 || firstKnownIndex !== -1)) {
    for (const id of input.rowIds.slice(firstKnownIndex + 1)) {
      if (previous.knownIds.has(id)) continue;
      entering.set(id, input.now + ROW_ARRIVAL_DURATION_MS);
      changed = true;
    }
  }
  if (!changed) return previous;
  return {
    threadId: input.threadId,
    knownIds: present,
    rowIds: input.rowIds,
    followNextTailNonce: input.followNextTailNonce,
    entering,
  };
}

/** What the "Jump to latest" pill compares against while the reader is away. */
export interface TimelineTailSnapshot {
  readonly rowId: string | null;
  /** Streaming provenance of the tail message's text, when it has one. */
  readonly textEpoch: object | null;
  readonly textRevision: number | null;
  /** The tail message's text, compared by identity when there is no provenance. */
  readonly text: string | null;
}

/**
 * Content that arrived since `baseline`: a new tail row, or more text in the
 * same tail message. Anything else (an elapsed-time tick) is no change.
 */
export function classifyTimelineTailChange(
  baseline: TimelineTailSnapshot,
  current: TimelineTailSnapshot,
): "new-messages" | "response-updated" | null {
  if (current.rowId !== baseline.rowId) return current.rowId === null ? null : "new-messages";
  if (current.textEpoch !== null || baseline.textEpoch !== null) {
    if (current.textEpoch !== baseline.textEpoch) return "response-updated";
    return (current.textRevision ?? 0) > (baseline.textRevision ?? 0) ? "response-updated" : null;
  }
  return current.text !== baseline.text ? "response-updated" : null;
}

/** Inline diffs start open; a row's entry records only the reader's choice. */
export function isInlineFileChangeDiffExpanded(
  workEntryId: string,
  expandedFileChangeDiffs: Record<string, boolean>,
): boolean {
  return expandedFileChangeDiffs[workEntryId] ?? true;
}

export function formatInlineDiffFileCountLabel(fileCount: number): string {
  return fileCount === 1 ? "1 file" : `${fileCount} files`;
}

/** Narrowed copies by entry and filter, so an unchanged row keeps its identity. */
const filteredWorkEntries = new WeakMap<WorkLogEntry, Map<WorkLogFilter, WorkLogEntry | null>>();

/**
 * A plain work group's row under the thread's work log filter. A row shows when it or any
 * hook or review result attached to it matches, and only the matching results stay attached.
 * A pending approval always shows: the agent is waiting on it.
 */
export function applyWorkLogFilterToEntry<T extends WorkLogEntry>(
  entry: T,
  filter: WorkLogFilter,
): T | null {
  if (filter === "all" || entry.pendingApproval) return entry;
  let byFilter = filteredWorkEntries.get(entry);
  if (byFilter?.has(filter)) return byFilter.get(filter) as T | null;
  const nested = entry.nestedDiagnostics ?? [];
  const matchingNested = nested.filter((diagnostic) => matchesWorkLogFilter(diagnostic, filter));
  let result: T | null;
  if (!matchesWorkLogFilter(entry, filter) && matchingNested.length === 0) {
    result = null;
  } else if (matchingNested.length === nested.length) {
    result = entry;
  } else {
    const { nestedDiagnostics: _all, ...rest } = entry;
    result = (
      matchingNested.length > 0 ? { ...rest, nestedDiagnostics: matchingNested } : rest
    ) as T;
  }
  if (!byFilter) {
    byFilter = new Map();
    filteredWorkEntries.set(entry, byFilter);
  }
  byFilter.set(filter, result);
  return result;
}

/** Whether the "Hooks" filter can match anything: a hook row or a hook attached to a call. */
export function workEntryHasHook(entry: WorkLogEntry): boolean {
  return (
    entry.category === "hook" ||
    entry.hookApproval !== undefined ||
    (entry.nestedDiagnostics ?? []).some((diagnostic) => diagnostic.category === "hook")
  );
}

export function deriveCodexCollaborationResponseRows(
  receiverThreadIds: ReadonlyArray<string>,
  states: ReadonlyArray<CompactSubagentState>,
): CompactSubagentState[] {
  const byThreadId = new Map(states.map((state) => [state.threadId, state]));
  return receiverThreadIds.flatMap((threadId) => {
    const state = byThreadId.get(threadId);
    return state ? [state] : [];
  });
}
