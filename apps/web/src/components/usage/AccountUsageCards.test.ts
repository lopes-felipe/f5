import { describe, expect, it } from "vitest";
import {
  ProviderInstanceId,
  type AccountUsageSection,
  type UsageAccount,
} from "@t3tools/contracts";

import {
  accountStatusText,
  aiCreditsText,
  antigravityLimitsNotice,
  codexSpendTone,
  quotaExhaustedText,
} from "./AccountUsageCards";

type LimitsSection = Extract<AccountUsageSection, { kind: "provider-limits" }>;

const limits = (fields: Partial<LimitsSection> = {}): LimitsSection => ({
  kind: "provider-limits",
  outcome: "unsupported",
  lastAttemptAt: null,
  snapshot: null,
  errorCode: "unsupported",
  ...fields,
});

const account = (
  section: AccountUsageSection,
  provider: UsageAccount["provider"] = "antigravity",
): UsageAccount => ({
  key: `${provider}:test`,
  provider,
  providerInstanceId: ProviderInstanceId.make("test"),
  displayName: "Test",
  enabled: true,
  refreshState: "idle",
  sections: [section],
});

it("compares Codex spend thresholds exactly at different decimal scales", () => {
  expect(codexSpendTone("0.700", "1", false)).toBe("text-warning-foreground");
  expect(codexSpendTone("0.0699999999999999999999", "0.1", false)).toBe("text-muted-foreground");
  expect(codexSpendTone("0.85", "1.000", false)).toBe("text-destructive-foreground");
  expect(codexSpendTone("9" + "0".repeat(309), "1" + "0".repeat(310), false)).toBe(
    "text-destructive-foreground",
  );
  expect(codexSpendTone("999", null, false)).toBe("text-muted-foreground");
});

it("shows the amount and exhaustion in a spend-only Codex overview", () => {
  const codex = account(
    {
      kind: "codex-limits",
      outcome: "available",
      lastAttemptAt: null,
      errorCode: null,
      snapshot: {
        fetchedAt: "2026-12-01T10:00:00.000Z",
        data: {
          rateLimits: [
            {
              id: "codex",
              name: null,
              planType: null,
              primary: null,
              secondary: null,
              credits: null,
              spend: { unit: "usd", used: "10.00", limit: "10", resetsAt: null, reached: true },
            },
          ],
        },
      },
    },
    "codex",
  );
  expect(accountStatusText(codex)).toBe("Monthly spend (USD) · 10.00 / 10 · Limit reached");
});

describe("Antigravity limits text", () => {
  it("names the real reason instead of an unsupported CLI version", () => {
    expect(accountStatusText(account(limits({ readsDisabled: true })))).toBe(
      'Limits are off for this instance. Turn on "Read limits with the Antigravity CLI" in Settings → Providers.',
    );
    expect(accountStatusText(account(limits({ unsupportedReason: "cli-too-old" })))).toBe(
      "Update Antigravity in Settings to read limits.",
    );
    expect(accountStatusText(account(limits({ unsupportedReason: "cli-spends-turn" })))).toBe(
      "This Antigravity version can't report limits without using a turn, so F5 stopped asking. Turn limit reads off and on to try again.",
    );
    expect(accountStatusText(account(limits({ unsupportedReason: "cli-unrecognized" })))).toMatch(
      /wasn't recognised, so F5 stopped asking in case it used a turn\. Turn limit reads off and on/,
    );
    for (const section of [limits({ readsDisabled: true }), limits()])
      expect(accountStatusText(account(section))).not.toMatch(/does not expose/);
  });

  it("shows the AI credits balance a reading carried, including zero", () => {
    const reading = (credits?: { remaining: number }) =>
      limits({
        outcome: "available",
        errorCode: null,
        snapshot: {
          fetchedAt: "2026-12-01T10:00:00.000Z",
          data: { windows: [], ...(credits ? { credits } : {}) },
        },
      });
    expect(aiCreditsText(reading({ remaining: 1250 }))).toBe(
      `AI credits: ${(1250).toLocaleString()}`,
    );
    expect(aiCreditsText(reading({ remaining: 0 }))).toBe("AI credits: 0");
    expect(aiCreditsText(reading())).toBeNull();
    expect(aiCreditsText(limits())).toBeNull();
  });

  it("leaves other providers' unsupported text unchanged", () => {
    const section = limits({ readsDisabled: true });
    expect(antigravityLimitsNotice(account(section, "cursor"), section)).toBeNull();
    expect(accountStatusText(account(section, "cursor"))).toBe(
      "This installed Cursor version does not expose account usage and rate limits.",
    );
  });

  it("leads with a quota stop a turn reported", () => {
    const section = limits({
      readsDisabled: true,
      quotaExhausted: { observedAt: "2026-11-28T12:00:00.000Z", resetsAt: null },
    });
    expect(quotaExhaustedText(section)).toBe("Quota reached during a turn.");
    expect(accountStatusText(account(section))).toBe("Quota reached during a turn.");
    expect(
      quotaExhaustedText(
        limits({
          quotaExhausted: {
            observedAt: "2026-11-28T12:00:00.000Z",
            resetsAt: "2026-11-28T13:00:00.000Z",
          },
        }),
      ),
    ).toMatch(/^Quota reached during a turn · resets .+\.$/);
    expect(quotaExhaustedText(limits())).toBeNull();
  });
});
