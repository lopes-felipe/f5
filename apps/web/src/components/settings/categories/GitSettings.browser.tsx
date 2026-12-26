import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { serverQueryKeys } from "../../../lib/serverReactQuery";
import { toastManager } from "../../ui/toast";
import { GitSettings } from "./GitSettings";

const mocks = vi.hoisted(() => ({ update: vi.fn(), updateLocal: vi.fn() }));
vi.mock("../../../nativeApi", () => ({
  ensureNativeApi: () => ({ server: { updateSettings: mocks.update } }),
}));
vi.mock("../../../hooks/useSettings", async () => {
  const { AppSettingsSchema } = await import("../../../appSettings");
  const settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    ...AppSettingsSchema.makeUnsafe({}),
  };
  return {
    useSettings: (select?: (value: typeof settings) => unknown) =>
      select ? select(settings) : settings,
    useUpdateSettings: () => ({ updateSettings: mocks.updateLocal }),
  };
});
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: () => null,
}));
vi.mock("../ReviewGuideSettings", () => ({ ReviewGuideSettings: () => null }));
vi.mock("../ThreadSettlementSettings", () => ({ ThreadSettlementSettings: () => null }));
vi.mock("../WorktreeDisposablePathsEditor", () => ({ WorktreeDisposablePathsEditor: () => null }));

it("saves Git and PR Hub refresh intervals from one select each and restores a rejected save", async () => {
  mocks.update.mockReset();
  mocks.update.mockRejectedValue(new Error("Offline"));
  mocks.updateLocal.mockResolvedValue(undefined);
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  queryClient.setQueryData(serverQueryKeys.config(), {
    settings: {
      ...DEFAULT_UNIFIED_SETTINGS,
      prHub: { ...DEFAULT_UNIFIED_SETTINGS.prHub, pollIntervalSeconds: 180 },
    },
    providers: [],
  });
  const screen = await render(
    <QueryClientProvider client={queryClient}>
      <GitSettings />
    </QueryClientProvider>,
  );
  const git = screen.getByRole("combobox", { name: "Auto-refresh git status" });
  await expect.element(git).toHaveTextContent("1 minute");
  await git.click();
  await screen.getByRole("option", { name: "2 minutes", exact: true }).click();
  expect(mocks.updateLocal).toHaveBeenCalledWith({ gitStatusAutoRefreshIntervalSeconds: 120 });

  const prHub = screen.getByRole("combobox", { name: "Auto-refresh PR Hub" });
  await expect.element(prHub).toHaveTextContent("3 minutes");
  await prHub.click();
  await screen.getByRole("option", { name: "Off", exact: true }).click();
  await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
  // Only the changed field is sent, so a second save in flight cannot write old values back.
  expect(mocks.update).toHaveBeenCalledWith({ prHub: { pollIntervalSeconds: 0 } });
  await expect.element(prHub).toHaveTextContent("3 minutes");
});

it("keeps team text typed while a save is in flight and reports a failed save", async () => {
  mocks.update.mockReset();
  mocks.updateLocal.mockResolvedValue(undefined);
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const config = (directReviewTeams: string[]) => ({
    settings: {
      ...DEFAULT_UNIFIED_SETTINGS,
      prHub: { ...DEFAULT_UNIFIED_SETTINGS.prHub, directReviewTeams },
    },
    providers: [],
  });
  queryClient.setQueryData(serverQueryKeys.config(), config([]));
  let land: (settings: unknown) => void = () => {};
  mocks.update.mockImplementationOnce(
    () => new Promise((resolve) => (land = resolve as typeof land)),
  );
  const screen = await render(
    <QueryClientProvider client={queryClient}>
      <GitSettings />
    </QueryClientProvider>,
  );
  const teams = screen.getByRole("textbox", { name: "Teams whose review requests are mine" });
  await teams.fill("@octo/platform");
  await userEvent.tab();
  await vi.waitFor(() =>
    expect(mocks.update).toHaveBeenCalledWith({
      prHub: { directReviewTeams: ["octo/platform"] },
    }),
  );
  // The user goes on typing before the first save answers.
  await teams.fill("octo/platform\nocto/data");
  land(config(["octo/platform"]).settings);
  await expect.element(teams).toHaveValue("octo/platform\nocto/data");

  mocks.update.mockRejectedValue(new Error("Offline"));
  const toast = vi.spyOn(toastManager, "add");
  await teams.click();
  await userEvent.tab();
  await vi.waitFor(() =>
    expect(mocks.update).toHaveBeenLastCalledWith({
      prHub: { directReviewTeams: ["octo/platform", "octo/data"] },
    }),
  );
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith({
      type: "error",
      title: "Could not save pull request settings",
      description: "Offline",
    }),
  );
  // The draft is still there to retry.
  await expect.element(teams).toHaveValue("octo/platform\nocto/data");
});
