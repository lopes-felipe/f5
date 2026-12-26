import "../../index.css";
import { WS_METHODS, type RemoteEnvironmentView } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const state = vi.hoisted(() => ({ rows: [] as RemoteEnvironmentView[] }));
const request = vi.hoisted(() => vi.fn<(method: string, input?: unknown) => Promise<unknown>>());
vi.mock("../../remoteEnvironments", () => ({
  remoteEnvironmentRequest: request,
  useRemoteEnvironments: () => ({ enabled: true, rows: state.rows }),
}));

const { EnvironmentsSettings } = await import("./EnvironmentsSettings");

const row = (fields: Partial<RemoteEnvironmentView>): RemoteEnvironmentView => ({
  id: "a".repeat(32),
  name: "devbox",
  routes: [{ kind: "ssh", host: "devbox" }],
  status: "disconnected",
  ...fields,
});

afterEach(() => {
  request.mockReset();
  state.rows = [];
});

it("shows status, version and a per-row error, and offers only applicable actions", async () => {
  state.rows = [
    row({
      status: "connected",
      version: "0.1.14",
      platform: "linux-arm64",
      updateStaged: "0.1.15",
      providers: ["codex"],
    }),
    row({ id: "b".repeat(32), name: "fresh", installed: false }),
  ];
  request.mockRejectedValue(new Error("The SSH connection failed or the host is unavailable."));
  await render(<EnvironmentsSettings />);
  await expect
    .element(page.getByText("devbox · v0.1.14 · linux-arm64 · update 0.1.15 staged"))
    .toBeVisible();
  await expect.element(page.getByText("Connected", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Offline", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Connect", exact: true }).click();
  expect(request).toHaveBeenCalledWith(WS_METHODS.environmentsConnect, { id: "b".repeat(32) });
  // The error lands on the row that failed, not in a shared line.
  const fresh = page.getByRole("listitem").filter({ hasText: "fresh" });
  await expect.element(fresh.getByRole("alert")).toHaveTextContent("host is unavailable");

  await page.getByRole("button", { name: "More actions for fresh" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Edit…" })).toBeVisible();
  expect(page.getByRole("menuitem", { name: "Stop remote server" }).query()).toBeNull();
  // Uninstall stays, so a host without a runtime can still shed uploads and layers.
  await expect.element(page.getByRole("menuitem", { name: "Uninstall from host…" })).toBeVisible();
});

it("requires the typed name before uninstalling", async () => {
  state.rows = [row({ status: "connected", version: "0.1.14" })];
  request.mockResolvedValue([]);
  await render(<EnvironmentsSettings />);
  await page.getByRole("button", { name: "More actions for devbox" }).click();
  await page.getByRole("menuitem", { name: "Uninstall from host…" }).click();
  const confirm = page.getByRole("button", { name: "Uninstall", exact: true });
  await expect.element(confirm).toBeDisabled();
  await page.getByRole("textbox").fill("devbo");
  await expect.element(confirm).toBeDisabled();
  await page.getByRole("textbox").fill("devbox");
  await confirm.click();
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith(WS_METHODS.environmentsUninstall, {
      id: "a".repeat(32),
      confirmation: "devbox",
    }),
  );
});
