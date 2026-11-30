import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { ProcessTable } from "@t3tools/shared/processResources";
import { attributeResourceTable } from "../../src/resources/ResourceMonitor.ts";
import { fixture } from "../../../../scripts/lib/performance/fixtures.ts";
import {
  maximumObservation,
  measure,
  metadata,
  percentile95,
  type PerformanceReport,
} from "../../../../scripts/lib/performance/report.ts";

it("measures attribution independently of process-table acquisition", async () => {
  const output = process.env.F5_PERF_REPORT;
  if (!output) throw new Error("Use bun run perf:server resources");
  const smoke = process.env.F5_PERF_SMOKE === "1";
  const method = smoke
    ? { warmups: 1, repetitions: 2 }
    : {
        warmups: fixture.method.warmups,
        repetitions: fixture.method.repetitions,
      };
  const table: ProcessTable = {
    at: Date.now(),
    complete: true,
    probeElapsedMs: 0,
    rows: Array.from({ length: 1000 }, (_, index) => ({
      pid: index + 1,
      ppid: Math.floor((index + 2) / 3),
      name: "fixture",
      startId: String(index),
      startedAt: index,
      rssBytes: 4096,
      cpuTimeMs: index,
    })),
  };
  const owners = new Map();
  expect(attributeResourceTable(table, owners, undefined, 1).attribution.size).toBe(1000);
  const samples = await measure(async () => {
    attributeResourceTable(table, owners, undefined, 1);
  }, method);
  const bound = maximumObservation("resources.attribute p95", percentile95(samples.wallMs), 20);
  const report: PerformanceReport = {
    schemaVersion: 1,
    scope: "server-component",
    mode: smoke ? "smoke" : "measurement",
    metadata: metadata(fileURLToPath(new URL("../../../..", import.meta.url))),
    method,
    measurements: { "resources.attribute": samples },
    observations: [bound],
    notMeasured: ["Process-table acquisition", "Live UI and backend scheduler overhead"],
  };
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  expect(bound.passed).toBe(true);
});
