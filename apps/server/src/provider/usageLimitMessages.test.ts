import type { UsageAccount } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";
import {
  claudeGatewayUsageLimit,
  openCodeClaudeUsageLimit,
  claudeLimitState,
  usageLimitMessage,
  usageLimitFromWindows,
  resolveAccountUsageLimit,
} from "./usageLimitMessages.ts";
import {
  formatCodexUsageError,
  mergeCodexLimitSnapshot,
  detectCodexUsageLimit,
  parseCodexTryAgainAt,
} from "./codexErrors.ts";

describe("provider usage-limit messages", () => {
  it("retains spend on sparse updates and preserves distinct monthly limits", () => {
    const snapshot = {
      individualLimit: { used: "3", limit: "4", unit: "usd", remainingPercent: 100 },
      spendControlReached: true,
    };
    const limits = detectCodexUsageLimit({
      message: "usage limit reached",
      errorInfo: "usageLimitReached",
      at: "2026-09-28T00:00:00Z",
      snapshots: [
        {
          ...snapshot,
          individualLimit: { ...snapshot.individualLimit, used: "2" },
          limitId: "spark",
        },
        { ...snapshot, limitId: "codex" },
        { limitId: "team", individualLimit: { used: "0", limit: "0" } },
      ],
    });
    expect(limits?.windows).toEqual([
      { id: "codex:spend", label: "monthly spend", resetsAt: null },
      { id: "team:spend", label: "monthly credit", resetsAt: null },
    ]);
    expect(mergeCodexLimitSnapshot(snapshot, { primary: { usedPercent: 1 } })).toMatchObject(
      snapshot,
    );
    expect(mergeCodexLimitSnapshot(snapshot, { individualLimit: null })).toMatchObject({
      individualLimit: null,
      spendControlReached: null,
    });
    expect(
      detectCodexUsageLimit({
        message: "usage limit reached",
        errorInfo: "usageLimitReached",
        at: "2026-09-28T00:00:00Z",
        snapshots: [
          { ...snapshot, limitId: "spark" },
          {
            ...snapshot,
            limitId: "codex",
            individualLimit: { ...snapshot.individualLimit, used: "2" },
            spendControlReached: false,
          },
        ],
      })?.windows,
    ).toEqual([]);
  });
  it.each(["apiKey", "project", "organization", "gateway"])(
    "recognizes tagged and literal %s spend errors",
    (scope) => {
      const code = scope + "SpendLimitExceeded";
      expect(
        detectCodexUsageLimit({
          message: "usage limit reached",
          errorInfo: { [code]: {} },
          at: "2026-10-01T00:00:00Z",
        }),
      ).toBeNull();
      for (const info of [code, { [code]: {} }])
        expect(formatCodexUsageError("blocked", undefined, "2026-10-01T00:00:00Z", info)).toContain(
          "spend limit was reached",
        );
    },
  );
  it("shows recovery for tagged model errors", () => {
    expect(
      formatCodexUsageError("blocked", undefined, "2026-10-01T00:00:00Z", { modelNotFound: {} }),
    ).toContain("Choose another model");
  });
  it("retains Claude plan limits through OpenCode and ignores unrelated reset text", () => {
    expect(
      openCodeClaudeUsageLimit(
        "You've hit your weekly limit · resets 9pm Resets at 2026-11-02T20:00:00.000Z.",
      )?.resetsAt,
    ).toBe("2026-11-02T20:00:00.000Z");
    expect(openCodeClaudeUsageLimit("You've hit your session limit")?.resetsAt).toBeNull();
    expect(
      openCodeClaudeUsageLimit("Request failed. Resets at 2026-11-02T20:00:00Z."),
    ).toBeUndefined();
  });
  it.each([
    { cooldown: "1h2m3s", seconds: 3723 },
    { cooldown: "4m 6s", seconds: 246 },
    { cooldown: "", seconds: 0 },
  ])("reads a direct Claude gateway 429 cooldown ($cooldown)", ({ cooldown, seconds }) => {
    const at = "2026-11-02T12:00:00.000Z";
    const limit = claudeGatewayUsageLimit(
      {
        subtype: "success",
        is_error: true,
        terminal_reason: "api_error",
        api_error_status: 429,
        result:
          "API Error: Request rejected (429) · cooling down" +
          (cooldown ? " (reset after " + cooldown + ")" : ""),
      },
      at,
    );
    expect(limit?.resetsAt).toBe(
      seconds ? new Date(Date.parse(at) + seconds * 1000).toISOString() : undefined,
    );
  });
  const reset = Date.parse("2026-09-29T12:00:00Z") / 1000;
  it.each([
    { cooldown: "4m 6s", seconds: 246 },
    { cooldown: "1h 2m 3s", seconds: 3723 },
    { cooldown: "7s", seconds: 7 },
    { cooldown: "0s", seconds: 0 },
    { cooldown: "unknown", seconds: 0 },
    { cooldown: "999999999999999999999999h", seconds: 0 },
    { cooldown: "4m 6s", seconds: 0, errorType: "overloaded_error" },
    { cooldown: "4m 6s", seconds: 0, status: 401 },
  ])("reads a wrapped Claude gateway cooldown of $cooldown", (input) => {
    const at = "2026-10-10T10:00:00.000Z";
    const status = input.status ?? 503;
    const limit = claudeGatewayUsageLimit(
      {
        subtype: "success",
        is_error: true,
        terminal_reason: "api_error",
        api_error_status: status,
        result: `API Error: ${status} [claude/claude-opus-5-5] [429]: {"type":"error","error":{"type":"${input.errorType ?? "rate_limit_error"}","message":"Please try again later."}} (reset after ${input.cooldown}).`,
      },
      at,
    );
    if (input.seconds === 0) expect(limit).toBeUndefined();
    else
      expect(limit).toEqual({
        windows: [],
        resetsAt: new Date(Date.parse(at) + input.seconds * 1_000).toISOString(),
        evidence: "message",
        resetSource: "message",
      });
  });
  it("names Claude's rejected window and reset", () => {
    const state = claudeLimitState({
      status: "rejected",
      rateLimitType: "five_hour",
      resetsAt: reset,
    });
    expect(state.blocked).toBe(true);
    expect(state.message).toContain("5-hour");
    expect(state.message).toContain("2026-09-29T12:00:00.000Z");
  });
  it.each(["allowed", "allowed_warning"])("does not block %s overage", (overageStatus) => {
    expect(claudeLimitState({ status: "rejected", overageStatus }).blocked).toBe(false);
  });
  it("clears a rejection when the same window becomes allowed", () => {
    expect(claudeLimitState({ status: "allowed", rateLimitType: "five_hour" })).toMatchObject({
      blocked: false,
      window: "five_hour",
    });
  });
  it.each([null, NaN, Infinity, -1, 1e30])("omits an invalid reset (%s)", (reset) => {
    expect(usageLimitMessage("Claude", undefined, reset)).not.toContain("Resets at");
  });
  it("keeps the main Codex allowance when Spark emits a separate update", () => {
    const original = { primary: { usedPercent: 100, resetsAt: reset, windowDurationMins: 300 } };
    expect(
      mergeCodexLimitSnapshot(undefined, { limitId: "codex_other", primary: { usedPercent: 1 } }),
    ).toMatchObject({ limitId: "codex_other", primary: { usedPercent: 1 } });
    const merged = mergeCodexLimitSnapshot(original, {
      secondary: { usedPercent: 0 },
    });
    expect(merged?.primary).toEqual(original.primary);
    expect(
      formatCodexUsageError("out of credits", merged, "2026-09-28T00:00:00Z", "usageLimitReached"),
    ).toContain("5-hour usage limit");
  });
  it("names the exhausted Enterprise monthly credit limit and its reset", () => {
    const monthlyReset = Date.parse("2026-10-01T00:00:00Z") / 1000;
    const snapshot = {
      limitId: "codex",
      individualLimit: { remainingPercent: 0, resetsAt: monthlyReset },
    };
    expect(
      formatCodexUsageError(
        "usage limit reached",
        snapshot,
        "2026-09-28T00:00:00Z",
        "usageLimitReached",
      ),
    ).toContain("Codex monthly credit usage limit reached. Resets at 2026-10-01T00:00:00.000Z.");
    expect(
      detectCodexUsageLimit({
        message: "usage limit reached",
        errorInfo: "usageLimitReached",
        snapshots: [snapshot],
        at: "2026-09-28T00:00:00Z",
      }),
    ).toEqual({
      windows: [
        { id: "codex:individual", label: "monthly credit", resetsAt: "2026-10-01T00:00:00.000Z" },
      ],
      resetsAt: "2026-10-01T00:00:00.000Z",
      evidence: "typed",
      resetSource: "provider",
    });
    const remaining = mergeCodexLimitSnapshot(snapshot, {
      primary: { usedPercent: 12 },
    });
    expect(remaining?.individualLimit).toEqual(snapshot.individualLimit);
    const replenished = mergeCodexLimitSnapshot(remaining, {
      individualLimit: { remainingPercent: 75, resetsAt: monthlyReset },
    });
    expect(replenished?.individualLimit).toEqual({ remainingPercent: 75, resetsAt: monthlyReset });
    expect(
      mergeCodexLimitSnapshot(replenished, { individualLimit: null })?.individualLimit,
    ).toBeNull();
  });
  it("names the longer blocking Codex window and leaves unrelated errors intact", () => {
    expect(
      formatCodexUsageError(
        "usage limit reached",
        {
          primary: { usedPercent: 100, resetsAt: reset, windowDurationMins: 300 },
          secondary: { usedPercent: 100, resetsAt: reset + 86400, windowDurationMins: 10080 },
        },
        "2026-09-28T00:00:00Z",
        "usageLimitReached",
      ),
    ).toContain("weekly");
    expect(formatCodexUsageError("connection reset", undefined, "2026-09-28T00:00:00Z")).toBe(
      "connection reset",
    );
  });
  it("formats exhaustion using the latest reset across Codex buckets", () => {
    const at = "2026-09-28T00:00:00Z";
    const main = { primary: { usedPercent: 100, resetsAt: reset, windowDurationMins: 300 } };
    const detected = detectCodexUsageLimit({
      message: "usage limit reached",
      at,
      errorInfo: "usageLimitReached",
      snapshots: [
        main,
        {
          limitId: "project",
          individualLimit: { unit: "usd", limit: "1", used: "1", resetsAt: reset + 86400 },
          spendControlReached: true,
        },
      ],
    });
    expect(detected?.resetsAt).toBe(new Date((reset + 86400) * 1000).toISOString());
    expect(formatCodexUsageError("blocked", main, at, "usageLimitReached", detected)).toContain(
      `Codex monthly spend usage limit reached. Resets at ${detected?.resetsAt}.`,
    );
  });
  it("recognizes typed Codex usage failures without matching English text", () => {
    expect(
      formatCodexUsageError(
        "Account unavailable",
        undefined,
        "2026-09-28T00:00:00Z",
        "usageLimitReached",
      ),
    ).toContain("Codex usage limit reached");
  });
});

it.each(["rate limit reached for tokens per minute (TPM)", "usage limit warning; retrying"])(
  "preserves an untyped Codex diagnostic: %s",
  (message) => {
    expect(formatCodexUsageError(message, undefined, "2026-09-28T00:00:00Z")).toBe(message);
  },
);
it("retains the original diagnostic when adding a typed usage hint", () => {
  expect(
    formatCodexUsageError(
      "Detailed provider message",
      undefined,
      "2026-09-28T00:00:00Z",
      "usageLimitReached",
    ),
  ).toMatch(/^Detailed provider message /);
});

it.each([
  [450, "450-minute"],
  [4320, "3-day"],
  [10080, "weekly"],
  [300, "5-hour"],
])("keeps the exact duration for a %s minute window", (minutes, label) => {
  expect(
    formatCodexUsageError(
      "Limit",
      { primary: { usedPercent: 100, resetsAt: 1790683200, windowDurationMins: Number(minutes) } },
      "2026-09-28T00:00:00Z",
      "usageLimitReached",
    ),
  ).toContain(label);
});
it.each([NaN, Infinity, 0, -1])("omits invalid window duration %s", (minutes) => {
  const message = formatCodexUsageError(
    "Limit",
    { primary: { usedPercent: 100, resetsAt: 1790683200, windowDurationMins: minutes } },
    "2026-09-28T00:00:00Z",
    "usageLimitReached",
  );
  expect(message).toContain("Codex usage limit");
  expect(message).not.toMatch(/NaN|Infinity|minute|hour/);
});

it.each(["disk is full", "connection reset", "TPM exceeded; retrying"])(
  "does not mislabel %s with stale limit state",
  (message) => {
    expect(
      formatCodexUsageError(
        message,
        { primary: { usedPercent: 100, resetsAt: 1790683200, windowDurationMins: 300 } },
        "2026-09-28T00:00:00Z",
      ),
    ).toBe(message);
  },
);

it("combines all windows conservatively", () => {
  const first = { id: "five_hour", label: "5-hour", resetsAt: "2026-10-02T01:00:00Z" };
  expect(
    usageLimitFromWindows([first, { ...first, id: "seven_day", resetsAt: "2026-10-04T01:00:00Z" }])
      .resetsAt,
  ).toBe("2026-10-04T01:00:00Z");
  expect(
    usageLimitFromWindows([first, { ...first, id: "unknown", resetsAt: null }]).resetsAt,
  ).toBeNull();
  expect(claudeLimitState({ rateLimitType: "overage", status: "rejected" }).resettable).toBe(false);
});
it.each(["usageLimitReached", { usageLimitReached: {} }, { usageLimitExceeded: {} }])(
  "detects typed Codex failure %j",
  (errorInfo) => {
    expect(
      detectCodexUsageLimit({ message: "blocked", errorInfo, at: "2026-10-01T00:00:00Z" }),
    ).toMatchObject({ evidence: "typed", resetsAt: null });
  },
);
it.each([
  "HTTP 429",
  "rate_limit_error",
  "TPM exceeded",
  "usage limit warning; retrying",
  "authentication usage limit reached",
])("excludes %s", (message) => {
  expect(detectCodexUsageLimit({ message, at: "2026-10-01T00:00:00Z" })).toBeNull();
});
it("excludes workspace spend and credit blocks", () => {
  for (const rateLimitReachedType of ["credits_depleted", "usage_limit_reached"]) {
    expect(
      detectCodexUsageLimit({
        message: "usage limit reached",
        errorInfo: "usageLimitReached",
        snapshots: [{ rateLimitReachedType }],
        at: "2026-10-01T00:00:00Z",
      }),
    ).toBeNull();
  }
});
it("rejects past and distant textual reset dates", () => {
  expect(
    parseCodexTryAgainAt("try again at Oct 5th, 2026 10:23 AM", "2026-10-01T00:00:00Z"),
  ).not.toBeNull();
  expect(
    parseCodexTryAgainAt("try again at Sep 5th, 2026 10:23 AM", "2026-10-01T00:00:00Z"),
  ).toBeNull();
  expect(
    parseCodexTryAgainAt("try again at Nov 5th, 2026 10:23 AM", "2026-10-01T00:00:00Z"),
  ).toBeNull();
});
it("merges partial window fields", () => {
  expect(
    mergeCodexLimitSnapshot(
      { primary: { usedPercent: 100, resetsAt: 42, windowDurationMins: 300 } },
      { primary: { usedPercent: 99 } },
    )?.primary,
  ).toEqual({ usedPercent: 99, resetsAt: 42, windowDurationMins: 300 });
});

it.each([
  [
    "America/Los_Angeles",
    "Oct 5th, 2026 10:23 AM",
    "2026-10-01T00:00:00Z",
    "2026-10-05T17:23:00.000Z",
  ],
  ["Europe/Helsinki", "Oct 5th, 2026 10:23 AM", "2026-10-01T00:00:00Z", "2026-10-05T07:23:00.000Z"],
  [
    "America/Los_Angeles",
    "Nov 1st, 2026 1:30 AM",
    "2026-10-31T00:00:00Z",
    "2026-11-01T08:30:00.000Z",
  ],
  ["Europe/Helsinki", "Oct 25th, 2026 3:30 AM", "2026-10-24T00:00:00Z", "2026-10-25T00:30:00.000Z"],
])("parses Codex local dates in %s including DST boundaries", (zone, date, at, expected) => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = zone;
    expect(parseCodexTryAgainAt(`try again at ${date}.`, at)).toBe(expected);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

it("resolves a rolling Claude reset even when the monthly spend budget is used up", () => {
  const limit = usageLimitFromWindows([{ id: "five_hour", label: "5-hour", resetsAt: null }]);
  const account: UsageAccount = {
    key: "claude:test",
    provider: "claudeAgent",
    providerInstanceId: null,
    displayName: "Claude",
    enabled: true,
    refreshState: "idle",
    sections: [
      {
        kind: "claude-usage",
        outcome: "available",
        lastAttemptAt: "2026-10-01T00:00:01Z",
        errorCode: null,
        snapshot: {
          fetchedAt: "2026-10-01T00:00:01Z",
          data: {
            subscriptionLabel: "Max",
            limitsAvailable: true,
            extraUsage: { enabled: true, utilization: 100 },
            windows: [
              {
                key: "five_hour",
                label: "5-hour",
                utilization: 100,
                resetsAt: "2026-10-01T03:00:00Z",
              },
              { key: "monthly_spend", label: "Monthly spend", utilization: 100, resetsAt: null },
            ],
          },
        },
      },
    ],
  };
  const resolved = resolveAccountUsageLimit(limit, account, "2026-10-01T00:00:00Z");
  expect(resolved.resetsAt).toBe("2026-10-01T03:00:00Z");
  expect(resolved.windows.map((window) => window.id)).toEqual(["five_hour"]);
});

it("leaves a Spark copy of the monthly credit allowance to the main bucket", () => {
  const individualLimit = {
    remainingPercent: 0,
    resetsAt: Date.parse("2026-11-01T00:00:00Z") / 1000,
  };
  expect(
    detectCodexUsageLimit({
      message: "usage limit reached",
      errorInfo: "usageLimitReached",
      snapshots: [{ limitId: "codex_bengalfox", individualLimit }],
      at: "2026-10-01T00:00:00Z",
    })?.windows,
  ).toEqual([]);
});

it.each(["individual", "spend"])(
  "resolves an unknown Codex reset from an exhausted %s credit limit",
  (kind) => {
    const limit = usageLimitFromWindows([
      { id: `codex:${kind}`, label: "monthly credit", resetsAt: null },
    ]);
    const resetsAt = Date.parse("2026-11-01T00:00:00Z") / 1000;
    const account: UsageAccount = {
      key: "codex:test",
      provider: "codex",
      providerInstanceId: null,
      displayName: "Codex",
      enabled: true,
      refreshState: "idle",
      sections: [
        {
          kind: "codex-limits",
          outcome: "available",
          lastAttemptAt: "2026-10-01T00:00:01Z",
          errorCode: null,
          snapshot: {
            fetchedAt: "2026-10-01T00:00:01Z",
            data: {
              rateLimits: [
                {
                  id: "codex",
                  name: null,
                  planType: "enterprise_cbp_usage_based",
                  primary: null,
                  secondary: null,
                  ...(kind === "spend"
                    ? {
                        spend: {
                          unit: "credit" as const,
                          used: "1",
                          limit: "1",
                          resetsAt,
                          reached: true,
                        },
                      }
                    : { individual: { usedPercent: 100, windowDurationMins: null, resetsAt } }),
                  credits: null,
                },
              ],
            },
          },
        },
      ],
    };
    if (kind === "spend") {
      const at = "2026-10-01T00:00:00Z";
      const legacy = usageLimitFromWindows([
        { id: "codex:individual", label: "monthly credit", resetsAt: null },
      ]);
      expect(resolveAccountUsageLimit(legacy, account, at).windows.map((w) => w.id)).toEqual([
        "codex:spend",
      ]);
      const other = { id: "project:spend", label: "monthly spend", resetsAt: null };
      const both = usageLimitFromWindows([...legacy.windows, other]);
      expect(resolveAccountUsageLimit(both, account, at).windows).toContainEqual(other);

      const section = account.sections[0]!;
      if (section.kind !== "codex-limits" || !section.snapshot) throw new Error("expected limits");
      const { fetchedAt, data } = section.snapshot;
      const { spend, ...bucket } = data.rateLimits[0]!;
      const read = (
        rateLimits: typeof data.rateLimits,
        outcome = section.outcome,
      ): UsageAccount => ({
        ...account,
        sections: [{ ...section, outcome, snapshot: { fetchedAt, data: { rateLimits } } }],
      });
      const rolling = {
        ...bucket,
        primary: { usedPercent: 100, resetsAt, windowDurationMins: 300 },
      };
      for (const cap of ["1", null]) {
        const cleared = { ...bucket, spend: { ...spend!, limit: cap, reached: false } };
        expect(resolveAccountUsageLimit(limit, read([cleared]), at)).toMatchObject({
          windows: [],
          resetsAt: fetchedAt,
        });
        expect(
          resolveAccountUsageLimit(legacy, read([{ ...rolling, spend: cleared.spend }]), at),
        ).toMatchObject({
          windows: [{ id: "codex:primary" }],
          resetsAt: "2026-11-01T00:00:00.000Z",
        });
        expect(resolveAccountUsageLimit(both, read([cleared]), at).windows).toEqual([other]);
        expect(resolveAccountUsageLimit(limit, read([cleared], "unavailable"), at)).toBe(limit);
        expect(resolveAccountUsageLimit(limit, read([cleared]), fetchedAt)).toBe(limit);
      }
      expect(resolveAccountUsageLimit(limit, read([bucket]), at)).toBe(limit);
    }
    expect(resolveAccountUsageLimit(limit, account, "2026-10-01T00:00:00Z").windows).toEqual([
      { id: `codex:${kind}`, label: "monthly credit", resetsAt: "2026-11-01T00:00:00.000Z" },
    ]);
  },
);

it("requires a successful fresh account section before resolving unknown resets", () => {
  const limit = usageLimitFromWindows([{ id: "five_hour", label: "5-hour", resetsAt: null }]);
  const account: UsageAccount = {
    key: "claude:test",
    provider: "claudeAgent",
    providerInstanceId: null,
    displayName: "Claude",
    enabled: true,
    refreshState: "idle",
    sections: [
      {
        kind: "claude-usage",
        outcome: "available",
        lastAttemptAt: "2026-10-01T00:00:01Z",
        errorCode: null,
        snapshot: {
          fetchedAt: "2026-10-01T00:00:01Z",
          data: {
            subscriptionLabel: "Max",
            limitsAvailable: true,
            extraUsage: null,
            windows: [
              {
                key: "five_hour",
                label: "5-hour",
                utilization: 100,
                resetsAt: "2026-10-01T03:00:00Z",
              },
              {
                key: "seven_day",
                label: "Weekly",
                utilization: 100,
                resetsAt: "2026-10-05T03:00:00Z",
              },
            ],
          },
        },
      },
    ],
  };
  expect(resolveAccountUsageLimit(limit, account, "2026-10-01T00:00:00Z").resetsAt).toBe(
    "2026-10-05T03:00:00Z",
  );
  expect(resolveAccountUsageLimit(limit, account, "2026-10-01T00:00:02Z").resetsAt).toBeNull();
  const unavailable: UsageAccount = {
    ...account,
    sections: account.sections.map((section) => ({ ...section, outcome: "unavailable" })),
  };
  expect(resolveAccountUsageLimit(limit, unavailable, "2026-10-01T00:00:00Z").resetsAt).toBeNull();
});

describe("Antigravity /usage limits", () => {
  const providerLimits = (
    provider: UsageAccount["provider"],
    windows: ReadonlyArray<{ id: string; usedPercent: number; resetsAt: string | null }>,
  ): UsageAccount => ({
    key: `${provider}:test`,
    provider,
    providerInstanceId: null,
    displayName: provider,
    enabled: true,
    refreshState: "idle",
    sections: [
      {
        kind: "provider-limits",
        outcome: "available",
        lastAttemptAt: "2026-12-01T10:00:05Z",
        errorCode: null,
        snapshot: {
          fetchedAt: "2026-12-01T10:00:05Z",
          data: {
            windows: windows.map((window) => ({ ...window, label: `Gemini · ${window.id}` })),
          },
        },
      },
    ],
  });
  // A quota stop whose turn reported no reset time.
  const stop = { windows: [], resetsAt: null, resetSource: null, evidence: "typed" } as const;

  it("resolves a quota stop's reset from an exhausted window read after it", () => {
    const account = providerLimits("antigravity", [
      { id: "gemini-5h", usedPercent: 100, resetsAt: "2026-12-01T14:07:32Z" },
      { id: "gemini-weekly", usedPercent: 40, resetsAt: "2026-12-08T09:07:32Z" },
    ]);
    const resolved = resolveAccountUsageLimit(stop, account, "2026-12-01T10:00:00Z");
    expect(resolved.resetsAt).toBe("2026-12-01T14:07:32Z");
    expect(resolved.resetSource).toBe("account");
    expect(resolved.windows.map((window) => window.id)).toEqual(["gemini-5h"]);
    expect(resolveAccountUsageLimit(stop, account, "2026-12-01T10:00:06Z").resetsAt).toBeNull();
  });

  it("takes the reset only from the stopped model's quota group", () => {
    const account = providerLimits("antigravity", [
      { id: "gemini-5h", usedPercent: 100, resetsAt: "2026-12-01T14:07:32Z" },
      { id: "3p-weekly", usedPercent: 100, resetsAt: "2026-12-06T09:00:00Z" },
      { id: "3p-5h", usedPercent: 100, resetsAt: null },
    ]);
    const at = "2026-12-01T10:00:00Z";
    const gemini = resolveAccountUsageLimit(stop, account, at, { model: "gemini-4-neon" });
    expect(gemini.resetsAt).toBe("2026-12-01T14:07:32Z");
    expect(gemini.windows.map((window) => window.id)).toEqual(["gemini-5h"]);
    // The Claude & GPT group's unknown 5-hour reset stays unknown for its own stop.
    const claude = resolveAccountUsageLimit(stop, account, at, { model: "claude-opus-5-5" });
    expect(claude.resetsAt).toBeNull();
    expect(claude.windows.map((window) => window.id).sort()).toEqual(["3p-5h", "3p-weekly"]);
    // A model that names no group can't pick between two exhausted groups.
    expect(resolveAccountUsageLimit(stop, account, at, { model: "antigravity-default" })).toBe(
      stop,
    );
    // With a single exhausted group, that group explains any stop.
    const single = providerLimits("antigravity", [
      { id: "gemini-weekly", usedPercent: 100, resetsAt: "2026-12-08T09:07:32Z" },
      { id: "3p-weekly", usedPercent: 20, resetsAt: "2026-12-06T09:00:00Z" },
    ]);
    expect(resolveAccountUsageLimit(stop, single, at).resetsAt).toBe("2026-12-08T09:07:32Z");
  });

  it("ignores windows with quota left and other providers' limits", () => {
    const partial = providerLimits("antigravity", [
      { id: "gemini-5h", usedPercent: 99.5, resetsAt: "2026-12-01T14:07:32Z" },
    ]);
    expect(resolveAccountUsageLimit(stop, partial, "2026-12-01T10:00:00Z").resetsAt).toBeNull();
    const cursor = providerLimits("cursor", [
      { id: "monthly", usedPercent: 100, resetsAt: "2027-01-01T00:00:00Z" },
    ]);
    expect(resolveAccountUsageLimit(stop, cursor, "2026-12-01T10:00:00Z")).toBe(stop);
  });
});
