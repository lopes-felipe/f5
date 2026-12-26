import "../../../index.css";
import {
  F5_PROTOCOL_VERSION,
  type ResourceUsage,
  type ResourceUsageInput,
} from "@t3tools/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { setServerBootstrap } from "../../../protocolState";
import { noteWsConnectionOpened, resetWsConnectionStateForTests } from "../../../wsConnectionState";
import {
  makePerformanceReport,
  PerformanceSettings,
  ResourceLimitsSettings,
} from "./PerformanceSettings";
import { SettingsPanelActiveContext } from "../settingsPanelActive";
import { useResourceView } from "../../../lib/serverReactQuery";

const rpc = vi.hoisted(() => ({ resource: vi.fn(), health: vi.fn() }));
vi.mock("../../../nativeApi", () => ({
  ensureNativeApi: () => ({ server: { getResourceUsage: rpc.resource, getHealth: rpc.health } }),
}));

function bootstrap(capabilities: string[]) {
  setServerBootstrap({
    protocolVersion: F5_PROTOCOL_VERSION,
    capabilities,
    uploadLimits: { attachments: { enabled: false, maxFileBytes: 0 } },
    sendLimits: {
      maxInputChars: 1000,
      maxImagesPerTurn: 1,
      maxImageBytes: 1000,
      maxImageDataUrlChars: 1000,
    },
  });
}

function resource(view: ResourceUsageInput["view"]): ResourceUsage {
  const totals = { residentBytes: 9 * 1024 ** 3, cpuPercent: 115, processCount: 3 };
  return {
    version: 1,
    sampleId: "private-client-incarnation/sample",
    sampledAt: new Date().toISOString(),
    intervalMs: 2000,
    available: false,
    unavailableReason: "Process enumeration failed.",
    coverage: "full",
    stale: true,
    runtime: "node",
    backendIncarnation: "private-client-incarnation",
    host: { logicalCpuCount: 8, loadAverage1m: 3, totalMemoryBytes: 16 * 1024 ** 3 },
    totals,
    groups: [{ group: "agent", ...totals }],
    pressure: { level: "high", reasons: ["memory"] },
    observer: { probeElapsedMs: 3, probeCpuPercent: null },
    eventLoopP99Ms: 12,
    ...(view === "processes"
      ? {
          processes: Array.from({ length: 500 }, (_, index) => ({
            pid: 12345 + index,
            parentPid: 1,
            name: "private-executable-" + index,
            group: "agent" as const,
            cpuPercent: 1,
            residentBytes: 4000,
            threadId: null,
            ownerLabel: "private-owner",
            orphaned: index === 0,
          })),
          processTotal: 550,
        }
      : {}),
  };
}

const mount = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <PerformanceSettings />
    </QueryClientProvider>,
  );

it("retains samples from a skewed backend and breaks the line on resume", async () => {
  bootstrap(["resource-usage"]);
  noteWsConnectionOpened();
  const first = "2026-01-01T00:00:00.000Z";
  const second = "2026-01-01T00:00:02.000Z";
  let at = first;
  rpc.resource.mockImplementation(async () => {
    const usage = resource("live");
    return { ...usage, sampleId: at, sampledAt: at, recent: [{ ...usage.totals, at }] };
  });
  function Points({ enabled }: { enabled: boolean }) {
    const { data } = useResourceView("live", enabled);
    return (
      <output>
        {data?.recent?.map((point) => (point.breakBefore ? "|" : "") + point.at).join(",")}
      </output>
    );
  }
  const screen = await render(<Points enabled />);
  await expect.element(page.getByText(first, { exact: true })).toBeInTheDocument();
  await screen.rerender(<Points enabled={false} />);
  at = second;
  await screen.rerender(<Points enabled />);
  await expect.element(page.getByText(first + ",|" + second, { exact: true })).toBeInTheDocument();
});

afterEach(() => {
  rpc.resource.mockReset();
  rpc.health.mockReset();
  resetWsConnectionStateForTests();
});

it("explains that older servers report no resource usage", async () => {
  bootstrap([]);
  await mount();
  await expect
    .element(page.getByText(/This F5 server does not report resource usage/))
    .toBeInTheDocument();
  // Server health lives on its own System status tab now.
  expect(page.getByRole("heading", { name: "Server health" }).query()).toBeNull();
  expect(rpc.resource).not.toHaveBeenCalled();
});

it("polls visible views, bounds the process table and stops polling while paused", async () => {
  bootstrap(["resource-usage"]);
  noteWsConnectionOpened();
  rpc.resource.mockImplementation(async (input: ResourceUsageInput) => resource(input.view));
  rpc.health.mockResolvedValue({
    uptimeMs: 100,
    rssBytes: 2048,
    heapUsedBytes: 1024,
    eventLoopDelay: null,
    slowRouteThresholdMs: 1000,
    slowStatementThresholdMs: 200,
    slowRoutes: [],
    slowStatementsCollected: true,
    slowStatements: [
      {
        name: "select measured",
        count: 1,
        totalMs: 201,
        maxMs: 201,
        lastAt: new Date().toISOString(),
      },
    ],
  });
  await mount();
  await expect.element(page.getByText(/Stale process data/)).toBeInTheDocument();
  // Resource limits moved to the Agents page.
  await expect
    .element(page.getByRole("heading", { name: "Resource limits" }))
    .not.toBeInTheDocument();
  expect(rpc.resource.mock.calls.map(([input]) => input.view)).not.toContain("processes");
  await page.getByRole("button", { name: "Expand" }).click();
  await expect.element(page.getByText("Parent exited")).toBeInTheDocument();
  await expect
    .element(page.getByText("private-executable-100", { exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Show all (500)" }).click();
  await expect
    .element(page.getByText("private-executable-499", { exact: true }))
    .toBeInTheDocument();
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  const count = rpc.resource.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 2200));
  expect(rpc.resource.mock.calls).toHaveLength(count);
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect.poll(() => rpc.resource.mock.calls.length).toBeGreaterThan(count);
});

it("exports only explicit measurement fields and replaces thread identities", () => {
  const live = {
    ...resource("processes"),
    threads: [
      {
        threadId: "private-thread-id" as NonNullable<ResourceUsage["threads"]>[number]["threadId"],
        ownerLabel: "private-owner",
        cpuPercent: 5,
        residentBytes: 100,
        processCount: 1,
      },
    ],
  };
  const report = JSON.stringify(makePerformanceReport(live, undefined, undefined));
  expect(report).toContain("Thread 1");
  expect(report).not.toContain("private-");
  expect(report).not.toContain("12345");
});

it("labels desktop processes by type and carries only the failure kind, without process IDs or paths", () => {
  const live = {
    ...resource("live"),
    unavailableReason:
      "Process enumeration failed: exit: exit code 1: ps: /Users/someone/private: pid 987654 not permitted",
    unavailableKind: "exit" as const,
  };
  const report = makePerformanceReport(live, undefined, {
    at: "2026-12-01T12:00:00.000Z",
    processes: [
      { pid: 424_242, label: "Window", cpuPercent: 101.7, residentBytes: 1_071_726_592 },
      { pid: 424_243, label: "Utility · Network Service", cpuPercent: 0.1, residentBytes: 1 },
    ],
  });
  expect(report.unavailableKind).toBe("exit");
  expect(report.desktop).toEqual([
    { label: "Window", cpuPercent: 101.7, residentBytes: 1_071_726_592 },
    { label: "Utility · Network Service", cpuPercent: 0.1, residentBytes: 1 },
  ]);
  const text = JSON.stringify(report);
  expect(text).not.toContain("424242");
  expect(text).not.toContain("987654");
  expect(text).not.toContain("/Users/someone");
});

it("starts sampling from Agents so a fresh server can enable the memory stop", async () => {
  bootstrap(["resource-usage", "resource-controls"]);
  noteWsConnectionOpened();
  // Only a watched live request starts the sampler; until then nothing is available.
  let sampling = false;
  rpc.resource.mockImplementation(async (input: ResourceUsageInput) => {
    if (input.view === "live" && input.watch) sampling = true;
    return { ...resource("live"), available: sampling, stale: !sampling };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const limits = (active: boolean) => (
    <QueryClientProvider client={client}>
      <SettingsPanelActiveContext.Provider value={active}>
        <ResourceLimitsSettings />
      </SettingsPanelActiveContext.Provider>
    </QueryClientProvider>
  );
  // Hidden (another page is open): no watch.
  const screen = await render(limits(false));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(rpc.resource).not.toHaveBeenCalled();
  await screen.rerender(limits(true));
  await expect.element(page.getByLabelText("Agent memory stop limit")).toBeEnabled();
  expect(rpc.resource).toHaveBeenCalledWith(
    expect.objectContaining({ view: "live", watch: true }),
    expect.anything(),
  );
  await screen.unmount();
});
