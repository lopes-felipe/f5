import { codexSpend, codexSpendOwners } from "../usage/codexSpend.ts";
import type { RuntimeUsageLimit } from "@t3tools/contracts";
import { resetDate } from "../usage/accountUsageJson.ts";
import { usageLimitFromWindows, usageLimitMessage } from "./usageLimitMessages.ts";
const UNSUPPORTED_MODEL_RECOVERY_HINT =
  "Choose another model, or upgrade Codex CLI and verify that your account has access.";

export function isUnsupportedCodexModelError(reason: string): boolean {
  const normalized = reason.toLowerCase();
  return (
    /\b(?:unknown|unsupported)\s+(?:requested\s+)?model\b/u.test(normalized) ||
    /\bmodel(?:\s+['"][^'"]+['"])?\s+(?:is\s+)?not supported\b/u.test(normalized) ||
    /\b(?:requested\s+)?model(?:\s+['"][^'"]+['"])?\s+not found\b/u.test(normalized)
  );
}

export function formatCodexUnsupportedModelError(message: string, errorInfo?: unknown): string {
  return codexErrorInfoCode(errorInfo) === "modelNotFound" || isUnsupportedCodexModelError(message)
    ? `${message} ${UNSUPPORTED_MODEL_RECOVERY_HINT}`
    : message;
}

export interface CodexLimitSnapshot {
  limitId?: string | null;
  rateLimitReachedType?: string | null;
  primary?: {
    usedPercent: number;
    resetsAt?: number | null;
    windowDurationMins?: number | null;
  } | null;
  secondary?: {
    usedPercent: number;
    resetsAt?: number | null;
    windowDurationMins?: number | null;
  } | null;
  spendControlReached?: boolean | null;
  /** Sparse notifications leave this allowance unchanged. Explicit null removes it. */
  individualLimit?: {
    unit?: string;
    used?: string;
    limit?: string;
    remainingPercent?: number;
    resetsAt?: number | null;
  } | null;
}

export function mergeCodexLimitSnapshot(
  previous: CodexLimitSnapshot | undefined,
  update: CodexLimitSnapshot,
): CodexLimitSnapshot | undefined {
  return {
    ...previous,
    ...(update.individualLimit !== undefined ? { spendControlReached: null } : {}),
    ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)),
    ...(update.primary ? { primary: { ...previous?.primary, ...update.primary } } : {}),
    ...(update.secondary ? { secondary: { ...previous?.secondary, ...update.secondary } } : {}),
  };
}

export function formatCodexUsageError(
  message: string,
  snapshot: CodexLimitSnapshot | undefined,
  at: string,
  errorInfo?: unknown,
  detected?: RuntimeUsageLimit | null,
): string {
  const exhausted = (
    detected === undefined
      ? snapshot
        ? exhaustedCodexWindows(snapshot)
        : []
      : detected?.resetsAt
        ? detected.windows
        : []
  )
    .filter((window) => window.resetsAt !== null && Date.parse(window.resetsAt) > Date.parse(at))
    .sort((left, right) => Date.parse(right.resetsAt!) - Date.parse(left.resetsAt!))[0];
  const code = codexErrorInfoCode(errorInfo);
  if (code === "apiKeySpendLimitExceeded") return message + " The API key spend limit was reached.";
  if (code === "projectSpendLimitExceeded")
    return message + " The project spend limit was reached.";
  if (code === "organizationSpendLimitExceeded")
    return message + " The organization spend limit was reached.";
  if (code === "gatewaySpendLimitExceeded")
    return message + " The gateway spend limit was reached.";
  if (code === "modelNotFound") return formatCodexUnsupportedModelError(message, errorInfo);
  if (code === "policyCapacityUnavailable" || code === "flexUnavailable")
    return message + " Capacity temporarily unavailable. Retry shortly.";
  if (code === "tooManyDenials")
    return message + " The automatic approval review denial limit was reached.";
  if (code !== "usageLimitReached" && code !== "usageLimitExceeded") return message;
  const label = exhausted?.label ?? undefined;
  const reset = exhausted?.resetsAt ? Date.parse(exhausted.resetsAt) / 1000 : undefined;
  let result = usageLimitMessage("Codex", label, reset);
  if (snapshot?.rateLimitReachedType?.includes("credits_depleted"))
    result += " Ask your workspace owner to add credits to continue sooner.";
  if (snapshot?.rateLimitReachedType?.includes("usage_limit_reached"))
    result += " Ask your workspace owner to review the workspace spend limit.";
  return `${message} ${result}`;
}

export function exhaustedCodexWindows(
  snapshot: CodexLimitSnapshot,
  ownsSpend = true,
): RuntimeUsageLimit["windows"] {
  // The credit allowance is account-wide; Spark repeats it, so only the main bucket owns it.
  const spend = codexSpend(snapshot.individualLimit, snapshot.spendControlReached);
  const individual =
    !spend && (snapshot.limitId ?? "codex") === "codex" ? snapshot.individualLimit : null;
  const monthly =
    individual &&
    typeof individual.remainingPercent === "number" &&
    Number.isFinite(individual.remainingPercent) &&
    individual.remainingPercent <= 0
      ? [
          {
            id: `${snapshot.limitId ?? "codex"}:individual`,
            label: "monthly credit",
            resetsAt: resetDate(individual.resetsAt, "s"),
          },
        ]
      : [];
  const rolling = (["primary", "secondary"] as const).flatMap((name) => {
    const window = snapshot[name];
    if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 100) return [];
    const minutes = window.windowDurationMins;
    const label =
      typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0
        ? minutes === 10080
          ? "weekly"
          : minutes % 1440 === 0
            ? `${minutes / 1440}-day`
            : minutes >= 300 && minutes % 60 === 0
              ? `${minutes / 60}-hour`
              : `${minutes}-minute`
        : null;
    return [
      {
        id: `${snapshot.limitId ?? "codex"}:${name}`,
        label,
        resetsAt: resetDate(window.resetsAt, "s"),
      },
    ];
  });
  if (ownsSpend && spend?.reached)
    return [
      ...rolling,
      {
        id: `${snapshot.limitId ?? "codex"}:spend`,
        label: spend.unit === "credit" ? "monthly credit" : "monthly spend",
        resetsAt: resetDate(spend.resetsAt, "s"),
      },
    ];
  return [...rolling, ...monthly];
}

/** Codex inherits the server timezone; per-instance TZ overrides cannot be inferred here. */
export function parseCodexTryAgainAt(message: string, at: string): string | null {
  const match = /try again at\s+([^\n]+?)(?:[.!](?:\s|$)|$)/i.exec(message);
  if (!match) return null;
  const text = match[1]!.replace(/(\d+)(?:st|nd|rd|th)\b/gi, "$1").trim();
  const reset = resetDate(text);
  const now = Date.parse(at);
  return reset && Date.parse(reset) > now && Date.parse(reset) <= now + 8 * 86400000 ? reset : null;
}

/**
 * Retry exhaustion only says why it failed through the last attempt's HTTP
 * status. Exhaustion on 429 is a usage or rate limit; other statuses stay
 * provider or transport errors.
 */
function isCodexRateLimitRetryExhaustion(errorInfo: unknown): boolean {
  return codexExhaustionHttpStatus(errorInfo) === 429;
}

function codexErrorInfoCode(errorInfo: unknown): string | null {
  if (typeof errorInfo === "string") return errorInfo;
  if (errorInfo === null || typeof errorInfo !== "object") return null;
  return Object.keys(errorInfo)[0] ?? null;
}

function codexExhaustionHttpStatus(errorInfo: unknown): unknown {
  if (errorInfo === null || typeof errorInfo !== "object") return undefined;
  const exhaustion = (errorInfo as { responseTooManyFailedAttempts?: unknown })
    .responseTooManyFailedAttempts;
  return exhaustion !== null && typeof exhaustion === "object"
    ? (exhaustion as { httpStatusCode?: unknown }).httpStatusCode
    : undefined;
}

/** The terminal (non-retrying) `error` notification seen for the active turn. */
export interface CodexTerminalFailureEvidence {
  readonly message: string;
  readonly errorInfo: unknown;
}

/**
 * A failed completion often repeats the turn's terminal `error` notification
 * without its retry-exhaustion status. An explicit status on the completion
 * wins; a missing one is not evidence, so the notification's errorInfo stays.
 */
export function resolveCodexCompletionErrorInfo(input: {
  readonly message: string | undefined;
  readonly errorInfo: unknown;
  readonly previous: CodexTerminalFailureEvidence | undefined;
}): unknown {
  const previous = input.previous;
  if (!previous || (input.message !== undefined && input.message !== previous.message)) {
    return input.errorInfo;
  }
  if (input.errorInfo === undefined || input.errorInfo === null) return previous.errorInfo;
  if (codexErrorInfoCode(input.errorInfo) !== codexErrorInfoCode(previous.errorInfo)) {
    return input.errorInfo;
  }
  const status = codexExhaustionHttpStatus(input.errorInfo);
  return typeof status === "number" ? input.errorInfo : previous.errorInfo;
}

const CODEX_AUTH_FAILURE_PATTERN =
  /\b401\b.*unauthorized|\bunauthorized\b.*\b401\b|refresh token (?:has )?(?:expired|was revoked|is invalid)|access token could not be refreshed|token_expired|refresh_token_(?:expired|reused|invalidated)/i;

/**
 * True when a Codex failure means the ChatGPT or API-key login must be renewed.
 * Typed `unauthorized` (or an HTTP 401) wins; otherwise the CLI's wording decides.
 */
export function isCodexAuthFailure(input: {
  readonly message?: string | null | undefined;
  readonly errorInfo?: unknown;
}): boolean {
  const info = input.errorInfo;
  if (info === "unauthorized") return true;
  if (info !== null && typeof info === "object") {
    if ("unauthorized" in info) return true;
    for (const value of Object.values(info as Record<string, unknown>)) {
      if (
        value !== null &&
        typeof value === "object" &&
        (value as { httpStatusCode?: unknown }).httpStatusCode === 401
      )
        return true;
    }
  }
  const message = input.message ?? "";
  // A rejected API key needs a settings change, not a ChatGPT sign-in.
  if (/usage limit|rate limit|credits|api[ _-]?key/i.test(message)) return false;
  return CODEX_AUTH_FAILURE_PATTERN.test(message);
}

export function detectCodexUsageLimit(input: {
  message: string;
  errorInfo?: unknown;
  snapshots?: ReadonlyArray<
    | CodexLimitSnapshot
    | { snapshot: CodexLimitSnapshot; observedAt: string; spendObservedAt?: string }
  >;
  at: string;
  deferMessageReset?: boolean;
  /** Live account updates observed during this turn are provider evidence. */
  snapshotNotBefore?: string;
}): RuntimeUsageLimit | null {
  if (/\b(?:warning|retrying|will retry|authentication|unauthorized)\b/i.test(input.message))
    return null;
  const info = codexErrorInfoCode(input.errorInfo);
  if (
    info &&
    [
      "apiKeySpendLimitExceeded",
      "projectSpendLimitExceeded",
      "organizationSpendLimitExceeded",
      "gatewaySpendLimitExceeded",
    ].includes(info)
  )
    return null;
  const freshSnapshots = (input.snapshots ?? [])
    .filter(
      (entry) =>
        !("snapshot" in entry) ||
        Date.parse(entry.observedAt) >= Date.parse(input.snapshotNotBefore ?? input.at),
    )
    .map((entry) => {
      if (!("snapshot" in entry)) return entry;
      if (
        entry.spendObservedAt &&
        Date.parse(entry.spendObservedAt) < Date.parse(input.snapshotNotBefore ?? input.at) &&
        codexSpend(entry.snapshot.individualLimit, entry.snapshot.spendControlReached)
      )
        return { ...entry.snapshot, individualLimit: null, spendControlReached: null };
      return entry.snapshot;
    });
  if (
    freshSnapshots.some((entry) =>
      /credits_depleted|usage_limit_reached/.test(entry.rateLimitReachedType ?? ""),
    )
  )
    return null;
  const typed =
    input.errorInfo === "usageLimitExceeded" ||
    input.errorInfo === "usageLimitReached" ||
    (input.errorInfo !== null &&
      typeof input.errorInfo === "object" &&
      ("usageLimitReached" in input.errorInfo || "usageLimitExceeded" in input.errorInfo)) ||
    isCodexRateLimitRetryExhaustion(input.errorInfo);
  if (
    !typed &&
    !/\b(?:hit|reached) your usage limit\b|\busage limit reached\b/i.test(input.message)
  )
    return null;
  const owners = codexSpendOwners(
    freshSnapshots.map((snapshot) => ({
      id: snapshot.limitId ?? "codex",
      spend: codexSpend(snapshot.individualLimit, snapshot.spendControlReached),
    })),
  );
  const windows = freshSnapshots.flatMap((snapshot, index) =>
    exhaustedCodexWindows(snapshot, owners.has(index)),
  );
  const result = usageLimitFromWindows(windows, typed ? "typed" : "message");
  if (result.resetsAt) return result;
  const parsed = input.deferMessageReset ? null : parseCodexTryAgainAt(input.message, input.at);
  return parsed ? { ...result, resetsAt: parsed, resetSource: "message" } : result;
}
