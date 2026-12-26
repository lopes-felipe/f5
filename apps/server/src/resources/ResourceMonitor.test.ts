import { ThreadId } from "@t3tools/contracts";
import type { ProcessRow, ProcessTable } from "@t3tools/shared/processResources";
import { Duration, Effect, Metric } from "effect";
import { describe, expect, it } from "vitest";
import {
  attributeResourceTable,
  COARSE_RESOURCE_INTERVAL_MS,
  describeProcessTableFailure,
  makeProcessTableFailureLogGate,
  makeResourcePressure,
} from "./ResourceMonitor.ts";
import { makeProcessOwners } from "./processOwners.ts";
import { makeProcessTableSampler } from "./processTableSampler.ts";
import { diffResourceActivity, projectResourceActivity } from "./resourceActivity.ts";

const row = (pid: number, ppid: number, startedAt = 1000, name = "fixture"): ProcessRow => ({
  pid,
  ppid,
  startedAt,
  startId: String(startedAt),
  rssBytes: 1024,
  cpuTimeMs: 100,
  name,
});
const table = (rows: readonly ProcessRow[], at = 5000): ProcessTable => ({
  rows,
  at,
  complete: true,
  probeElapsedMs: 1,
});

describe("resource attribution", () => {
  it("retains an agent child that outlives its parent, including a newly started descendant", () => {
    const owners = makeProcessOwners();
    const threadId = ThreadId.makeUnsafe("thread");
    const unregister = owners.register(20, { kind: "agent", threadId, label: "Claude" }, 1000);
    const first = attributeResourceTable(
      table([row(10, 1), row(20, 10), row(30, 20, 2500)]),
      new Map(),
      owners,
      10,
    );
    expect(first.attribution.get(30)).toMatchObject({ group: "agent", threadId, orphaned: false });
    unregister();
    const second = attributeResourceTable(
      table([row(10, 1), row(20, 10, 6000), row(30, 1, 2500), row(50, 30, 6500)]),
      first.known,
      owners,
      10,
    );
    expect(second.attribution.get(20)).toMatchObject({ group: "other", threadId: null });
    expect(second.attribution.get(30)).toMatchObject({ group: "agent", threadId, orphaned: true });
    expect(second.attribution.get(50)).toMatchObject({ group: "agent", threadId, orphaned: true });
    const ended = attributeResourceTable(table([row(10, 1)]), second.known, owners, 10);
    expect(ended.known.size).toBe(0);
  });

  it("checks spawn time, binds once, and excludes the probe subtree", () => {
    const owners = makeProcessOwners();
    const owner = {
      kind: "terminal" as const,
      threadId: ThreadId.makeUnsafe("terminal"),
      label: "Terminal",
    };
    owners.register(20, owner, 4000);
    expect(owners.resolve(row(20, 10))).toBeUndefined();
    const live = row(20, 10, 4500);
    const processTable = {
      ...table([row(10, 1), live, row(21, 20, 4501, "codex"), row(40, 10), row(41, 40)]),
      probePid: 40,
    };
    const current = attributeResourceTable(processTable, new Map(), owners, 10);
    expect(current.attribution.get(21)).toMatchObject({
      group: "terminal",
      threadId: owner.threadId,
    });
    expect(current.rows.map(({ pid }) => pid)).toEqual([10, 20, 21]);
    expect(owners.resolve(row(20, 10, 4700))).toBeUndefined();
  });
});

it("shares a live probe, uses cache-only terminal reads, and backs off after failures", async () => {
  let now = 5000;
  let pending = Promise.withResolvers<ProcessTable>();
  let runs = 0;
  const sampler = makeProcessTableSampler(
    () => {
      runs++;
      return pending.promise;
    },
    () => now,
  );
  const first = sampler.read({ maxAgeMs: 2000 });
  expect(sampler.read({ maxAgeMs: 0 })).toBe(first);
  expect(sampler.peek(2000)).toBeUndefined();
  pending.resolve(table([row(1, 0)], now));
  await first;
  expect(await sampler.read({ maxAgeMs: 2000 })).toBe(await first);
  expect(sampler.peek(2000)).toBe(await first);
  now += 2000;
  pending = Promise.withResolvers();
  const expired = sampler.read({ maxAgeMs: 2000 });
  pending.resolve({ ...table([], now), complete: false });
  await expired;
  expect(sampler.peek(2000)).toBeUndefined();
  expect((await sampler.read({ maxAgeMs: 2000 })).complete).toBe(false);
  expect(runs).toBe(2);
  now += 15_000;
  pending = Promise.withResolvers();
  const retry = sampler.read({ maxAgeMs: 2000 });
  expect(runs).toBe(3);
  pending.resolve(table([row(1, 0)], now));
  expect((await retry).complete).toBe(true);
  sampler.close();
});

it("records why a probe rejected and why a closed sampler returns nothing", async () => {
  const sampler = makeProcessTableSampler(
    () => Promise.reject(new Error("spawn ps EPERM\nsecond line")),
    () => 1,
  );
  // Same classification as the reader.
  expect((await sampler.read({ maxAgeMs: 0 })).failure).toEqual({
    kind: "permission",
    detail: "spawn ps EPERM second line",
  });
  sampler.close();
  expect((await sampler.read({ maxAgeMs: 0 })).failure?.kind).toBe("aborted");
});

it("describes enumeration failures and logs each distinct reason once until recovery", () => {
  const permission = { kind: "exit" as const, detail: "exit code 1: ps: operation not permitted" };
  expect(describeProcessTableFailure(permission)).toBe(
    "Process enumeration failed: exit: exit code 1: ps: operation not permitted",
  );
  expect(describeProcessTableFailure(null)).toBe("Process enumeration failed.");
  const gate = makeProcessTableFailureLogGate();
  expect(gate.shouldLog(permission)).toBe(true);
  expect(gate.shouldLog({ ...permission })).toBe(false);
  expect(gate.shouldLog({ kind: "timeout", detail: "no result within 2000 ms" })).toBe(true);
  expect(gate.shouldLog({ kind: "timeout", detail: "no result within 2000 ms" })).toBe(false);
  // Changing counts don't make a reason distinct, and alternating reasons log once each.
  const parse = (unparsed: number, total: number) => ({
    kind: "parse" as const,
    detail: `${unparsed} of ${total} rows could not be parsed`,
  });
  expect(gate.shouldLog(parse(3, 400))).toBe(true);
  expect(gate.shouldLog(parse(5, 412))).toBe(false);
  expect(gate.shouldLog(permission)).toBe(false);
  expect(gate.shouldLog(parse(4, 401))).toBe(false);
  gate.recovered();
  expect(gate.shouldLog({ kind: "timeout", detail: "no result within 2000 ms" })).toBe(true);
  expect(gate.shouldLog(parse(1, 2))).toBe(true);
});

it("requires sustained pressure, clears with hysteresis and resets admission at gaps", () => {
  const assess = makeResourcePressure();
  const values = (eventLoop: number) => ({ eventLoop, memory: null, cpu: null });
  const interval = COARSE_RESOURCE_INTERVAL_MS;
  const resumedAt = 2 * interval + 1;
  const highAt = resumedAt + 120_000;
  const coolingAt = highAt + 2 * interval;
  const clearedAt = coolingAt + 120_000;

  expect(assess(0, values(600)).level).toBe("elevated");
  expect(assess(resumedAt, values(600)).level).toBe("elevated");
  for (let at = resumedAt + interval; at < highAt; at += interval)
    expect(assess(at, values(600)).level).toBe("elevated");
  expect(assess(highAt, values(600))).toEqual({ level: "high", reasons: ["eventLoop"] });
  expect(assess(highAt + interval, values(410)).level).toBe("high");
  for (let at = coolingAt; at < clearedAt; at += interval)
    expect(assess(at, values(100)).level).toBe("high");
  expect(assess(clearedAt, values(100)).level).toBe("ok");
});

it("projects the default metric registry with no exporter and drops unknown labels", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const requests = Metric.withAttributes(Metric.counter("t3_rpc_requests_total"), {
        method: "git.status",
        privateValue: "/private",
      });
      const duration = Metric.withAttributes(Metric.timer("t3_rpc_request_duration"), {
        method: "git.status",
        privateValue: "/private",
      });
      const privateMetric = Metric.counter("f5_test_outside_resource_allowlist");
      yield* Metric.update(requests, 1);
      yield* Metric.update(duration, Duration.millis(10));
      const before = projectResourceActivity(yield* Metric.snapshot);
      yield* Metric.update(requests, 2);
      yield* Metric.update(duration, Duration.millis(20));
      yield* Metric.update(privateMetric, 200);
      const after = projectResourceActivity(yield* Metric.snapshot);
      expect(diffResourceActivity(before, after, 2000)).toEqual([
        { key: "rpc", count: 2, totalMs: 20, intervalMs: 2000 },
        { key: "rpc.git.status", count: 2, totalMs: 20, intervalMs: 2000 },
      ]);
      expect(diffResourceActivity(after, before, 2000)).toEqual([]);
    }),
  );
});
