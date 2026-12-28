import { resetDate } from "../usage/accountUsageJson.ts";
import { codexSpendWindow } from "../usage/codexSpend.ts";
import type { ProviderUsageWindow, RuntimeUsageLimit, UsageAccount } from "@t3tools/contracts";
import { CLAUDE_MONTHLY_SPEND_WINDOW_KEY } from "@t3tools/shared/usageLimit";
/** Provider reset timestamps are epoch seconds; never render an invalid date. */
export function usageLimitMessage(
  provider: string,
  window: string | undefined,
  resetsAt: unknown,
): string {
  const normalized = resetDate(resetsAt, "s");
  const reset = normalized && Date.parse(normalized) > 0 ? ` Resets at ${normalized}.` : "";
  return `${provider} ${window ? `${window} ` : ""}usage limit reached.${reset} Retry after the limit resets.`;
}

export function claudeLimitState(info: Record<string, unknown>): {
  blocked: boolean;
  window: string;
  message: string;
  key: string;
  resettable: boolean;
  structuredWindow: RuntimeUsageLimit["windows"][number];
} {
  const type = typeof info.rateLimitType === "string" ? info.rateLimitType : "unknown";
  const labels: Record<string, string> = {
    five_hour: "5-hour",
    seven_day: "7-day",
    seven_day_opus: "7-day Opus",
    seven_day_sonnet: "7-day Sonnet",
    seven_day_overage_included: "7-day model",
    overage: "overage",
  };
  const overage =
    info.overageStatus === "allowed" ||
    info.overageStatus === "allowed_warning" ||
    info.isUsingOverage === true ||
    info.overageInUse === true;
  return {
    resettable: type !== "overage",
    structuredWindow: {
      id: type,
      label: labels[type] ?? null,
      resetsAt: resetDate(info.resetsAt, "s"),
    },
    blocked: info.status === "rejected" && !overage,
    window: type,
    key: `${type}:${info.resetsAt ?? "unknown"}`,
    message: usageLimitMessage("Claude", labels[type], info.resetsAt),
  };
}

/**
 * The CLI suppresses an unchanged rate_limit_event, but repeats the limit as
 * undeclared `api_error_params.rate_limit_info` on each blocked assistant
 * message. Read it so a quick retry still knows when the limit resets.
 */
export function claudeBlockedAssistantLimit(
  message: unknown,
): ReturnType<typeof claudeLimitState> | undefined {
  const params = asObject(asObject(message)?.api_error_params);
  const info = asObject(params?.rate_limit_info);
  if (!info) return undefined;
  const limit = claudeLimitState(info);
  return limit.blocked ? limit : undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function usageLimitFromWindows(
  windows: RuntimeUsageLimit["windows"],
  evidence: RuntimeUsageLimit["evidence"] = "typed",
  resetSource: RuntimeUsageLimit["resetSource"] = "provider",
): RuntimeUsageLimit {
  const resets = windows.map((window) => window.resetsAt);
  return {
    windows,
    resetsAt:
      windows.length > 0 && resets.every((reset) => reset !== null)
        ? resets.reduce<string | null>(
            (latest, reset) => (!latest || reset! > latest ? reset : latest),
            null,
          )
        : null,
    evidence,
    resetSource,
  };
}

const CLAUDE_GATEWAY_LIMIT =
  /^API Error: 503 \[[^\]\r\n]+\] \[429\]: \{"type":"error","error":\{"type":"rate_limit_error",[^\r\n]*\} \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/;

/** OpenCode's Claude agent reports plan limits as otherwise untyped errors. */
export function openCodeClaudeUsageLimit(message: string): RuntimeUsageLimit | undefined {
  if (!/^You've hit your [^\n·]*\blimit\b/.test(message)) return undefined;
  const reset = /\bResets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\.?\s*$/.exec(message)?.[1];
  return {
    windows: [],
    resetsAt: reset && Number.isFinite(Date.parse(reset)) ? new Date(reset).toISOString() : null,
    evidence: "message",
    resetSource: "message",
  };
}

/**
 * Some Claude gateways (9router) wrap an upstream 429 in a 503 and append the
 * cooldown, with no rate_limit_event. Treat that cooldown as the reset so the
 * queue can resume the turn once it passes.
 */
export function claudeGatewayUsageLimit(
  result: {
    readonly subtype: string;
    readonly is_error?: boolean;
    readonly terminal_reason?: string;
    readonly api_error_status?: number | null;
    readonly result?: string;
  },
  at: string,
): RuntimeUsageLimit | undefined {
  if (
    result.subtype !== "success" ||
    !result.is_error ||
    result.terminal_reason !== "api_error" ||
    (result.api_error_status !== 503 && result.api_error_status !== 429)
  )
    return undefined;
  const text = result.result ?? "";
  const match =
    result.api_error_status === 429 && text.startsWith("API Error:")
      ? /\(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(text)
      : CLAUDE_GATEWAY_LIMIT.exec(text);
  if (!match) return undefined;
  const seconds =
    Number(match[1] ?? 0) * 3_600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  const resetMs = Date.parse(at) + seconds * 1_000;
  if (!(seconds > 0) || !(resetMs < 8.64e15)) return undefined;
  return {
    windows: [],
    resetsAt: new Date(resetMs).toISOString(),
    evidence: "message",
    resetSource: "message",
  };
}

/** An Antigravity `/usage` window's quota group: its id without the window suffix. */
const antigravityQuotaGroup = (windowId: string) => windowId.replace(/-(?:5h|weekly)$/, "");

/** The quota group a model draws from, or undefined when the model doesn't say. */
function antigravityModelGroup(
  model: string | undefined,
  groups: ReadonlySet<string>,
): string | undefined {
  const slug = model?.trim().toLowerCase();
  if (!slug) return undefined;
  if (slug.startsWith("claude-") || slug.startsWith("gpt-")) return "3p";
  if (slug.startsWith("gemini-"))
    return slug.includes("argon") && groups.has("gemini-argon") ? "gemini-argon" : "gemini";
  return undefined;
}

/**
 * The exhausted windows that explain a stop on `model`. Antigravity meters model groups
 * separately, so another group's exhausted window must not set this stop's reset. When the model
 * names no group, only a single exhausted group is trusted; otherwise the reset stays unknown.
 */
function antigravityStopWindows(
  exhausted: ReadonlyArray<ProviderUsageWindow>,
  model: string | undefined,
): RuntimeUsageLimit["windows"][number][] {
  const groups = new Set(exhausted.map((window) => antigravityQuotaGroup(window.id)));
  const group = antigravityModelGroup(model, groups) ?? (groups.size === 1 ? [...groups][0] : null);
  return exhausted
    .filter((window) => antigravityQuotaGroup(window.id) === group)
    .map((window) => ({ id: window.id, label: window.label, resetsAt: window.resetsAt }));
}

/** Only successful account reads made after the failure may resolve its reset. */
export function resolveAccountUsageLimit(
  limit: RuntimeUsageLimit,
  account: UsageAccount,
  at: string,
  /** The stopped turn's model, which picks Antigravity's quota group. */
  options: { readonly model?: string | undefined } = {},
): RuntimeUsageLimit {
  const windows: RuntimeUsageLimit["windows"][number][] = [];
  const replaced = new Set<string>();
  let spendClearedAt: string | undefined;
  for (const section of account.sections) {
    if (
      section.outcome !== "available" ||
      !section.snapshot ||
      Date.parse(section.snapshot.fetchedAt) <= Date.parse(at)
    )
      continue;
    if (section.kind === "claude-usage") {
      for (const window of section.snapshot.data.windows) {
        // A spent budget has no reset; it must not hide a rolling window's reset.
        if (window.key === CLAUDE_MONTHLY_SPEND_WINDOW_KEY) continue;
        if (window.utilization !== null && window.utilization >= 100)
          windows.push({ id: window.key, label: window.label, resetsAt: window.resetsAt });
      }
    } else if (section.kind === "codex-limits") {
      for (const bucket of section.snapshot.data.rateLimits) {
        const spend = codexSpendWindow(bucket);
        if (spend) {
          const { id, matchingIds, label, resetsAt } = spend;
          for (const matchingId of matchingIds) replaced.add(matchingId);
          if (spend.reached) windows.push({ id, label, resetsAt });
          else if (limit.windows.some((window) => matchingIds.includes(window.id)))
            spendClearedAt = section.snapshot.fetchedAt;
        }
        for (const name of ["primary", "secondary", "individual"] as const) {
          if (name === "individual" && spend?.matchingIds.includes(`${bucket.id}:individual`))
            continue;
          const window = bucket[name];
          if (window && window.usedPercent >= 100)
            windows.push({
              id: `${bucket.id}:${name}`,
              label: bucket.name,
              resetsAt: resetDate(window.resetsAt, "s"),
            });
        }
      }
    } else if (section.kind === "provider-limits" && account.provider === "antigravity") {
      // Antigravity's `/usage` windows; other providers' limits don't explain a stop.
      windows.push(
        ...antigravityStopWindows(
          section.snapshot.data.windows.filter((window) => window.usedPercent >= 100),
          options.model,
        ),
      );
    }
  }
  if (!windows.length && !spendClearedAt) return limit;
  // Preserve unknown exhausted windows reported by the provider; a missing
  // account bucket cannot prove that a window has reset.
  const byId = new Map(
    limit.windows.filter((window) => !replaced.has(window.id)).map((window) => [window.id, window]),
  );
  for (const window of windows)
    byId.set(window.id, { ...window, label: window.label ?? byId.get(window.id)?.label ?? null });
  const merged = [...byId.values()];
  const resolved = usageLimitFromWindows(merged, limit.evidence, "account");
  // With the last blocker cleared, the observation time is the earliest safe retry.
  return !merged.length && spendClearedAt ? { ...resolved, resetsAt: spendClearedAt } : resolved;
}
