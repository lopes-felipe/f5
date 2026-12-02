import "../index.css";
import { WS_METHODS, type RemoteEnvironmentView } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { SidebarMenuButton, SidebarProvider } from "./ui/sidebar";

const state = vi.hoisted(() => ({ row: undefined as RemoteEnvironmentView | undefined }));
const request = vi.hoisted(() => vi.fn<(method: string, input?: unknown) => Promise<unknown>>());
const navigate = vi.hoisted(() => vi.fn());
vi.mock("../environmentConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../environmentConnections")>()),
  useObservedEnvironmentRow: () => state.row,
}));
vi.mock("../remoteEnvironments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../remoteEnvironments")>()),
  remoteEnvironmentRequest: request,
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

const { EnvironmentLocationBadge } = await import("./EnvironmentLocationBadge");

const ID = "a".repeat(32);

afterEach(() => {
  state.row = undefined;
  request.mockReset();
  navigate.mockReset();
});

it("renders nothing for this computer", async () => {
  const screen = await render(<EnvironmentLocationBadge environmentId="local" />);
  expect(screen.container.textContent).toBe("");
});

it("shows the remote's status and connects from the hover card", async () => {
  state.row = {
    id: ID,
    name: "devbox",
    routes: [{ kind: "ssh", host: "devbox" }],
    status: "disconnected",
    reason: "SSH connection closed.",
    version: "0.1.14",
  };
  request.mockResolvedValue([]);
  await render(<EnvironmentLocationBadge environmentId={ID} offline prefix="on" />);
  const trigger = page.getByRole("link", { name: "devbox: Offline" });
  await expect.element(trigger).toHaveTextContent("on devbox · Offline");
  await trigger.hover();
  await expect.element(page.getByText("SSH connection closed.")).toBeVisible();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith(WS_METHODS.environmentsConnect, { id: ID }),
  );
  await page.getByRole("button", { name: "Settings" }).click();
  expect(navigate).toHaveBeenCalledWith({ to: "/settings", search: { category: "environments" } });
});

const OFFLINE: RemoteEnvironmentView = {
  id: ID,
  name: "devbox",
  routes: [{ kind: "ssh", host: "devbox" }],
  status: "disconnected",
};

it("keeps clicks and keys inside a sidebar row to itself", async () => {
  state.row = OFFLINE;
  request.mockResolvedValue([{ ...OFFLINE, status: "connected" }]);
  const rowClick = vi.fn();
  const rowKey = vi.fn();
  const rowPointer = vi.fn();
  await render(
    <SidebarProvider>
      <SidebarMenuButton onClick={rowClick} onKeyDown={rowKey} onPointerDown={rowPointer}>
        Project
        <EnvironmentLocationBadge environmentId={ID} />
      </SidebarMenuButton>
    </SidebarProvider>,
  );
  const trigger = page.getByRole("link", { name: "devbox: Offline" });
  await trigger.click();
  await trigger.hover();
  const connect = page.getByRole("button", { name: "Connect", exact: true });
  await connect.click();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  // Keyboard activation from inside the portaled card must not reach the row either.
  for (const [key, calls] of [
    ["{Enter}", 2],
    [" ", 3],
  ] as const) {
    await expect.element(connect).toBeEnabled();
    (connect.element() as HTMLElement).focus();
    await userEvent.keyboard(key);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(calls));
  }
  expect(rowClick).not.toHaveBeenCalled();
  expect(rowKey).not.toHaveBeenCalled();
  expect(rowPointer).not.toHaveBeenCalled();
});

it("shows a failed connect from the returned rows and keeps Cancel available while pending", async () => {
  state.row = OFFLINE;
  let finish: (rows: readonly RemoteEnvironmentView[]) => void = () => {};
  request.mockImplementation((method) =>
    method === WS_METHODS.environmentsConnect
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve([]),
  );
  const screen = await render(<EnvironmentLocationBadge environmentId={ID} />);
  await page.getByRole("link", { name: "devbox: Offline" }).hover();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  // The spinner adds "Loading" to the button's name.
  await expect
    .element(page.getByRole("button", { name: "Loading Connect", exact: true }))
    .toBeDisabled();
  // The service reports the connect in progress; Cancel must not wait for it.
  state.row = { ...OFFLINE, status: "connecting" };
  await screen.rerender(<EnvironmentLocationBadge environmentId={ID} />);
  const cancel = page.getByRole("button", { name: "Cancel" });
  await expect.element(cancel).toBeEnabled();
  await cancel.click();
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith(WS_METHODS.environmentsDisconnect, { id: ID }),
  );
  state.row = { ...OFFLINE, status: "refused", reason: "Host key changed." };
  finish([state.row]);
  await screen.rerender(<EnvironmentLocationBadge environmentId={ID} />);
  await expect.element(page.getByRole("alert")).toHaveTextContent("Host key changed.");
});

it("sends a remote that needs an update to Settings instead of offering Connect", async () => {
  state.row = { ...OFFLINE, status: "update-required" };
  await render(<EnvironmentLocationBadge environmentId={ID} />);
  await page.getByRole("link", { name: "devbox: Needs action" }).hover();
  await expect.element(page.getByRole("button", { name: "Update in Settings" })).toBeVisible();
  expect(page.getByRole("button", { name: "Connect", exact: true }).query()).toBeNull();
});
