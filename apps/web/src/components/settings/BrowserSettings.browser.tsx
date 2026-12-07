import "../../index.css";
import { it, expect, vi, beforeEach } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { DEFAULT_UNIFIED_SETTINGS, type ChromeReadiness } from "@t3tools/contracts";
import { BrowserSettings } from "./BrowserSettings";
const api = vi.hoisted(() => ({
  list: vi.fn(),
  select: vi.fn(),
  create: vi.fn(),
  delete: vi.fn(),
  sources: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn(),
  status: vi.fn(),
}));
const nativeApi = vi.hoisted(() => ({
  chrome: {
    listTransactions: async () => [],
    getReadiness: vi.fn<(input: { providerInstanceId: string }) => Promise<ChromeReadiness>>(),
  },
}));
const chromeSettings = vi.hoisted(() => ({ codexEnabled: false, updateSettings: vi.fn() }));
vi.mock("../../nativeApi", () => ({
  readNativeApi: () => nativeApi,
}));
vi.mock("../../hooks/useSettings", () => ({
  useSettings: () => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    linkOpenTarget: "system",
    enableAgentBrowserAccess: true,
    enableCodexChrome: chromeSettings.codexEnabled,
    previewDefaults: { zoomFactor: 1, muted: false, colorScheme: "system" },
    snapShotEnabled: false,
    snapShotShortcut: "Alt+Shift+Command+S",
  }),
  useUpdateSettings: () => ({ updateSettings: chromeSettings.updateSettings }),
}));
beforeEach(() => {
  vi.clearAllMocks();
  chromeSettings.codexEnabled = false;
  nativeApi.chrome.getReadiness.mockImplementation(async ({ providerInstanceId }) => ({
    providerInstanceId,
    provider: "claude",
    eligibility: "off",
    checkedAt: "2026-10-22T00:00:00.000Z",
  }));
  api.select.mockResolvedValue(undefined);
  api.cancel.mockResolvedValue(undefined);
  api.list.mockResolvedValue([
    { id: "default", name: "Default", persistent: true },
    { id: "private", name: "Private", persistent: false },
  ]);
  api.sources.mockResolvedValue([
    {
      id: "fixture",
      name: "Synthetic Firefox",
      available: true,
      profiles: [{ id: "one", name: "Fixture profile" }],
      remediation: "Close the source browser.",
    },
  ]);
  api.start.mockResolvedValue("job");
  api.status.mockResolvedValue({
    id: "job",
    status: "writing",
    imported: 3,
    skipped: 2,
    failed: 0,
  });
  window.desktopBridge = { preview: { profiles: api, browserImport: api } } as never;
});
it("selects profiles for new tabs and exposes incognito without changing existing tabs", async () => {
  await render(<BrowserSettings />);
  await expect.element(page.getByText("Private")).toBeVisible();
  await expect.element(page.getByText("Incognito", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Use for new tabs" }).nth(1).click();
  expect(api.select).toHaveBeenCalledWith("private");
  expect(api.create).not.toHaveBeenCalled();
});
it("shows staged import progress and permits cancellation without touching the target profiles", async () => {
  await render(<BrowserSettings />);
  await page.getByRole("combobox", { name: "Import source" }).click();
  await page.getByRole("option", { name: "Synthetic Firefox" }).click();
  await page.getByRole("combobox", { name: "Source profile" }).click();
  await page.getByRole("option", { name: "Fixture profile" }).click();
  await page.getByRole("button", { name: "Import into new profile" }).click();
  await expect
    .element(page.getByRole("status"))
    .toHaveTextContent("3 imported, 2 skipped, 0 failed");
  await page.getByRole("button", { name: "Cancel import" }).click();
  expect(api.cancel).toHaveBeenCalledWith("job");
  expect(api.delete).not.toHaveBeenCalled();
});

it("shows a closed Chrome gate without macOS instructions and permits turning off a saved setting", async () => {
  chromeSettings.codexEnabled = true;
  nativeApi.chrome.getReadiness.mockImplementation(async ({ providerInstanceId }) => {
    const codex = providerInstanceId === "codex";
    return {
      providerInstanceId,
      provider: codex ? "codex" : "claude",
      eligibility: codex ? "unavailable" : "off",
      certificationUnavailable: true,
      reason: `${codex ? "Codex" : "Claude"} Chrome control is unavailable in F5 on Windows.`,
      checkedAt: "2026-10-22T00:00:00.000Z",
    };
  });
  await render(<BrowserSettings />);
  await expect.element(page.getByText(/Claude Chrome control is unavailable/)).toBeVisible();
  await expect.element(page.getByText(/Codex Chrome control is unavailable/)).toBeVisible();
  await expect
    .element(page.getByText(/Claude creates native-messaging folders/))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByText(/Codex runs the browser runtime itself/))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("switch", { name: "Let Claude use Google Chrome" }))
    .toBeDisabled();
  await page.getByRole("switch", { name: "Let Codex use Google Chrome" }).click();
  expect(chromeSettings.updateSettings).toHaveBeenCalledWith({ enableCodexChrome: false });
});
