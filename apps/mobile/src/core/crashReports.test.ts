import { expect, it, vi } from "vitest";

vi.mock("expo-file-system/legacy", () => ({}));
const { appendCrashReport, crashReportFrom, formatCrashReport, MAX_CRASH_REPORTS } =
  await import("./crashReports");

const context = { fatal: false, route: "/thread/s/t", appVersion: "1.2.0", hostVersion: "0.1.14" };

it("bounds what a crash report keeps", () => {
  const error = new TypeError("word ".repeat(200));
  error.stack = "y".repeat(10_000);
  const report = crashReportFrom(error, { ...context, now: new Date("2026-12-01T00:00:00Z") });
  expect(report.name).toBe("TypeError");
  expect(report.message).toHaveLength(300);
  expect(report.stack).toHaveLength(4000);
  expect(report.at).toBe("2026-12-01T00:00:00.000Z");
  expect(formatCrashReport(report)).toContain("Caught TypeError");
  expect(crashReportFrom("plain", context).message).toBe("plain");
});

it("redacts quoted text and long runs from messages", () => {
  const error = new SyntaxError('Unexpected token in "my secret reply" at ' + "z".repeat(80));
  const report = crashReportFrom(error, { ...context, serverId: "server-a" });
  expect(report.message).toBe('Unexpected token in "…" at …');
  expect(report.serverId).toBe("server-a");
});

it("keeps the newest reports first and caps the list", () => {
  let reports: ReturnType<typeof crashReportFrom>[] = [];
  for (let index = 0; index < MAX_CRASH_REPORTS + 5; index++)
    reports = appendCrashReport(reports, crashReportFrom(new Error(String(index)), context));
  expect(reports).toHaveLength(MAX_CRASH_REPORTS);
  expect(reports[0]!.message).toBe(String(MAX_CRASH_REPORTS + 4));
});
