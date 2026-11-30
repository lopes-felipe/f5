import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ThreadId, type ResourceUsage } from "@t3tools/contracts";
import { expect, it } from "vitest";
import { makeResourceLog, resourceLogPath } from "./resourceLog.ts";
import { parseReportSince, summarizeResourceHistory } from "./resourceReport.ts";

it("writes bounded minute windows and reports measured coverage and activity", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "f5-resource-log-"));
  try {
    const log = makeResourceLog(dir);
    const start = Date.parse("2026-11-01T00:00:00.000Z");
    const pressure: ResourceUsage["pressure"] = { level: "high", reasons: ["memory"] };
    const rss = 8 * 1024 ** 3;
    for (let offset = 0; offset <= 60_000; offset += 15_000) {
      const at = start + offset;
      const totals = {
        at: new Date(at).toISOString(),
        cpuPercent: 200,
        residentBytes: rss,
        processCount: 55,
      };
      expect(
        await log.add(
          {
            at,
            coveredMs: offset === 30_000 ? 0 : 15_000,
            serverCoveredMs: 15_000,
            complete: true,
            totals,
            pressure,
            groups: [{ ...totals, group: "agent" }],
            threads: Array.from({ length: 55 }, (_, index) => ({
              threadId: ThreadId.makeUnsafe("id-" + index),
              ownerLabel: "private-name",
              cpuPercent: 25,
              residentBytes: 50_000,
              processCount: 1,
            })),
            heapUsed: 100,
            elu: 0.5,
            observerCpuPercent: 0,
          },
          () => [{ key: "git", count: 42, totalMs: 100, intervalMs: 60_000 }],
          [],
        ),
      ).toBe(offset === 60_000);
    }
    const file = resourceLogPath(dir);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain("private-name");
    expect(JSON.parse(text)).toMatchObject({
      coveredMs: 45_000,
      cpuSecondsByGroup: { agent: 90 },
      peakResidentTotal: rss,
      threadsTruncated: true,
    });
    expect(JSON.parse(text).threads).toHaveLength(50);
    await appendFile(file, JSON.stringify({ ...JSON.parse(text), activity: [null] }) + "\n");
    const report = await summarizeResourceHistory(file, parseReportSince("1h"), start + 61_000);
    expect(report).toContain("1 unreadable lines");
    expect(report).toContain("42.0 Git commands/min");
    expect(report).toContain("Top threads by CPU-minutes (estimate)");
    expect(report).toContain("200.0% average");
    expect(await summarizeResourceHistory(file, parseReportSince("1m"), start + 180_000)).toContain(
      "No resource history",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps self-only CPU separate and preserves private modes through rotation", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "f5-resource-self-"));
  try {
    const log = makeResourceLog(dir, 1);
    for (let at = 0; at <= 120_000; at += 15_000) {
      const complete = at === 75_000 || at === 105_000;
      const self = {
        at: new Date(at).toISOString(),
        cpuPercent: 20,
        residentBytes: 2 * 1024 ** 3,
        processCount: 1,
      };
      await log.add(
        {
          at,
          complete,
          coveredMs: 0,
          serverCoveredMs: 15_000,
          totals: { ...self, residentBytes: complete ? 8 * 1024 ** 3 : self.residentBytes },
          groups: [{ ...self, group: "server" }],
          threads: [],
          heapUsed: 10,
          elu: null,
          observerCpuPercent: null,
          pressure: { level: "ok", reasons: [] },
        },
        () => [],
        [],
      );
    }
    const file = resourceLogPath(dir);
    if (process.platform !== "win32") {
      for (const name of [file, file + ".1"]) expect((await stat(name)).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(await readFile(file + ".1", "utf8"))).toMatchObject({
      coveredMs: 0,
      serverCoveredMs: 60_000,
      cpuSecondsByGroup: { server: 12 },
      residentSamples: 0,
    });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
      averageResidentBytes: 8 * 1024 ** 3,
      residentSamples: 2,
    });
    const report = await summarizeResourceHistory(file, 3600_000, 120_000);
    expect(report).toContain("Server CPU 20.0% average");
    expect(report).toContain("8.00 GiB average tree resident");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
