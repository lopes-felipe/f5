import { usageResumeTargetAfterCredit } from "./usageResumeAfterCredit.ts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { ProviderInstanceId, UsageAccount } from "@t3tools/contracts";
import { resolveAccountUsageLimit, usageLimitFromWindows } from "../provider/usageLimitMessages.ts";
import { normalizeRateLimits } from "./codexAccountUsage.ts";
import { hasFreshUsageCapacity, scheduledUsageRetryAt } from "./usageGate.ts";

const at = "2026-10-20T12:00:00.000Z";
const now = Date.parse(at);
const section = (kind: string, data: unknown) => ({
  kind,
  outcome: "available",
  snapshot: { fetchedAt: at, data },
  lastAttemptAt: at,
  errorCode: null,
});
const account = (provider: string, sections: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownSync(UsageAccount)({
    key: `${provider}:default`,
    provider,
    providerInstanceId: provider,
    displayName: provider,
    enabled: true,
    refreshState: "idle",
    sections,
  });

describe("usage gate with monthly allowances", () => {
  const codex = (usedPercent: number, resetsAt: number) =>
    account("codex", [
      section("codex-limits", {
        rateLimits: [
          {
            id: "codex",
            name: null,
            planType: "enterprise_cbp_usage_based",
            primary: null,
            secondary: null,
            individual: { usedPercent, windowDurationMins: null, resetsAt },
            credits: null,
          },
        ],
      }),
    ]);
  const selection = { instanceId: ProviderInstanceId.makeUnsafe("codex"), model: "gpt-5" };
  const inTwoDays = Date.parse("2026-10-22T12:00:00.000Z") / 1000;
  const nextMonth = Date.parse("2026-11-01T00:00:00.000Z") / 1000;

  it("gates and resumes monthly spend without manufacturing percentages", () => {
    const snapshot = (reached: boolean) =>
      account("codex", [
        section("codex-limits", {
          rateLimits: [
            {
              id: "codex",
              name: null,
              planType: null,
              primary: null,
              secondary: null,
              credits: null,
              spend: {
                used: "3",
                limit: reached ? "3" : null,
                unit: "usd",
                reached,
                resetsAt: inTwoDays,
              },
            },
          ],
        }),
      ]);
    const limit = {
      windows: [{ id: "codex:spend", label: "monthly spend", resetsAt: null }],
      evidence: "typed",
      resetsAt: null,
      resetSource: "provider",
    } as const;
    expect(hasFreshUsageCapacity([snapshot(true)], selection, now)).toBe(false);
    expect(hasFreshUsageCapacity([snapshot(false)], selection, now)).toBe(true);
    expect(scheduledUsageRetryAt([snapshot(true)], selection, now)).toBe(
      "2026-10-22T12:01:00.000Z",
    );
    expect(
      usageResumeTargetAfterCredit(limit, snapshot(false), new Date(now - 1).toISOString(), now),
    ).toBe(at);
  });

  it("treats a Codex monthly credit allowance as capacity evidence", () => {
    expect(hasFreshUsageCapacity([codex(40, nextMonth)], selection, now)).toBe(true);
    expect(hasFreshUsageCapacity([codex(100, nextMonth)], selection, now)).toBe(false);
  });

  it("recovers a spend stop when a fresh read assigns the shared control to Codex", () => {
    const spark = {
      individualLimit: { used: "3", limit: "4", unit: "usd" },
      spendControlReached: true,
    };
    const rateLimits = normalizeRateLimits({
      rateLimitsByLimitId: {
        spark,
        codex: { ...spark, spendControlReached: false },
        team: { ...spark, individualLimit: { ...spark.individualLimit, limit: "8" } },
      },
    });
    const refreshed = account("codex", [section("codex-limits", { rateLimits })]);
    const failureAt = new Date(now - 1000).toISOString();
    const stopped = usageLimitFromWindows([
      { id: "spark:spend", label: "monthly spend", resetsAt: null },
    ]);
    expect(rateLimits.find(({ id }) => id === "spark")?.spend).toBeUndefined();
    expect(rateLimits.find(({ id }) => id === "codex")?.spend?.bucketAliases).toEqual(["spark"]);
    const sharedOnly = account("codex", [
      section("codex-limits", { rateLimits: rateLimits.filter(({ id }) => id !== "team") }),
    ]);
    expect(resolveAccountUsageLimit(stopped, sharedOnly, failureAt)).toMatchObject({
      windows: [],
      resetsAt: at,
    });
    expect(resolveAccountUsageLimit(stopped, refreshed, failureAt).windows).toEqual([
      { id: "team:spend", label: "monthly spend", resetsAt: null },
    ]);
    expect(usageResumeTargetAfterCredit(stopped, refreshed, failureAt, now)).toBe(at);
    const teamStop = usageLimitFromWindows([
      { id: "team:spend", label: "monthly spend", resetsAt: null },
    ]);
    expect(usageResumeTargetAfterCredit(teamStop, refreshed, failureAt, now)).toBeNull();
  });

  it.each([null, Math.floor(now / 1000) - 1, nextMonth])(
    "retains a rolling quota delay with unusable spend deadline %s",
    (resetsAt) => {
      const snapshot = normalizeRateLimits({
        rateLimits: {
          primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: inTwoDays },
          individualLimit: { used: "4", limit: "4", resetsAt },
          spendControlReached: true,
        },
      });
      const current = account("codex", [section("codex-limits", { rateLimits: snapshot })]);
      expect(hasFreshUsageCapacity([current], selection, now)).toBe(false);
      expect(scheduledUsageRetryAt([current], selection, now)).toBe("2026-10-22T12:01:00.000Z");
    },
  );

  it("retries after an exhausted allowance resets, but only within the horizon", () => {
    expect(scheduledUsageRetryAt([codex(100, inTwoDays)], selection, now)).toBe(
      "2026-10-22T12:01:00.000Z",
    );
    expect(scheduledUsageRetryAt([codex(100, nextMonth)], selection, now)).toBeNull();
  });

  it("never gates Claude on the monthly spend meter", () => {
    const claude = account("claudeAgent", [
      section("claude-usage", {
        subscriptionLabel: null,
        limitsAvailable: true,
        windows: [
          { key: "five_hour", label: "5-hour limit", utilization: 20, resetsAt: null },
          { key: "monthly_spend", label: "Monthly spend", utilization: 104, resetsAt: null },
        ],
        extraUsage: { enabled: true, utilization: 104 },
      }),
    ]);
    const claudeSelection = {
      instanceId: ProviderInstanceId.makeUnsafe("claudeAgent"),
      model: "claude-sonnet-4",
    };
    expect(hasFreshUsageCapacity([claude], claudeSelection, now)).toBe(true);
    expect(scheduledUsageRetryAt([claude], claudeSelection, now)).toBeNull();
  });
});
