import "../index.css";
import { WS_METHODS, type RemoteEnvironmentView } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const state = vi.hoisted(() => ({ row: undefined as RemoteEnvironmentView | undefined }));
const request = vi.hoisted(() => vi.fn<(method: string, input?: unknown) => Promise<unknown>>());
const navigate = vi.hoisted(() => vi.fn());
vi.mock("../environmentConnections", () => ({ useObservedEnvironmentRow: () => state.row }));
vi.mock("../remoteEnvironments", () => ({ remoteEnvironmentRequest: request }));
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
