import "../../index.css";
import type { ServerConfigUpdatedPayload, ServerProvider } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const REMOTE = "b".repeat(32);
const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  configListener: null as null | ((payload: never) => void),
  configEnvironment: undefined as string | undefined,
  panels: [] as Array<Record<string, unknown>>,
}));
vi.mock("../../nativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../nativeApi")>()),
  readNativeApi: () => ({ server: { getConfig: mocks.getConfig } }),
}));
vi.mock("../../wsNativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../wsNativeApi")>()),
  onServerConfigUpdated: (listener: (payload: never) => void, environmentId?: string) => {
    mocks.configListener = listener;
    mocks.configEnvironment = environmentId;
    return () => {
      if (mocks.configListener === listener) mocks.configListener = null;
    };
  },
}));
// The account panel has its own tests; here only what it is given matters.
vi.mock("./ProviderAccountPanel", () => ({
  ProviderAccountPanel: (props: Record<string, unknown>) => {
    mocks.panels.push(props);
    return (
      <button type="button" onClick={() => (props.onAccountChanged as () => void)()}>
        Account actions for {String(props.instanceId)}
      </button>
    );
  },
}));

const { RemoteProviderAccounts } = await import("./RemoteProviderAccounts");

function provider(overrides: Partial<ServerProvider> & Pick<ServerProvider, "driver">) {
  return {
    instanceId: overrides.driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-02T00:00:00.000Z",
    models: [],
    ...overrides,
  } as unknown as ServerProvider;
}

beforeEach(() => {
  mocks.getConfig.mockReset();
  mocks.panels.length = 0;
  mocks.configListener = null;
});
afterEach(() => {
  document.body.innerHTML = "";
});

it("lists the host's enabled providers and offers account actions only where they work", async () => {
  mocks.getConfig.mockResolvedValue({
    providers: [
      provider({
        driver: "codex" as never,
        auth: { status: "authenticated", email: "me@host" } as never,
      }),
      provider({ driver: "opencode" as never, auth: { status: "unknown" } as never }),
      provider({ driver: "cursor" as never, harnessVariant: "sdk" }),
      provider({ driver: "claudeAgent" as never, installed: false }),
      provider({ driver: "antigravity" as never, enabled: false }),
    ],
  });
  await render(<RemoteProviderAccounts environmentId={REMOTE} name="build box" />);
  expect(mocks.getConfig).toHaveBeenCalledWith(REMOTE);
  await expect.element(page.getByText("me@host")).toBeVisible();
  await expect.element(page.getByText("Not installed")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Account actions for codex" }))
    .toBeVisible();
  // opencode and Cursor's SDK harness have no account commands; they get a read-only row.
  await expect
    .element(
      page.getByText("F5 cannot sign this provider in on build box. Configure it there.").first(),
    )
    .toBeVisible();
  expect(mocks.panels.map((props) => props.instanceId)).toEqual(["codex"]);
  expect(mocks.panels[0]).toMatchObject({
    environmentId: REMOTE,
    driver: "codex",
    status: "authenticated",
    cancelOnUnmount: true,
  });
  await expect.element(page.getByText("Antigravity")).not.toBeInTheDocument();
});

it("passes no status while the host does not know it, so both actions stay available", async () => {
  mocks.getConfig.mockResolvedValue({
    providers: [provider({ driver: "codex" as never, auth: { status: "unknown" } as never })],
  });
  await render(<RemoteProviderAccounts environmentId={REMOTE} name="build box" />);
  await vi.waitFor(() => expect(mocks.panels.length).toBeGreaterThan(0));
  expect(mocks.panels.at(-1)?.status).toBeUndefined();
});

it("reloads after an account change and follows the host's provider updates", async () => {
  mocks.getConfig.mockResolvedValue({ providers: [provider({ driver: "codex" as never })] });
  await render(<RemoteProviderAccounts environmentId={REMOTE} name="build box" />);
  await expect.element(page.getByText("Signed in")).toBeVisible();
  expect(mocks.configEnvironment).toBe(REMOTE);
  await page.getByRole("button", { name: "Account actions for codex" }).click();
  await vi.waitFor(() => expect(mocks.getConfig).toHaveBeenCalledTimes(2));
  // The host refreshes its registry after the CLI exits and pushes the result.
  mocks.configListener?.({
    issues: [],
    providers: [
      provider({ driver: "codex" as never, auth: { status: "unauthenticated" } as never }),
    ],
  } satisfies Partial<ServerConfigUpdatedPayload> as never);
  await expect.element(page.getByText("Signed out")).toBeVisible();
});

it("ignores a snapshot that a newer push or a later load superseded", async () => {
  const answers: Array<(value: unknown) => void> = [];
  mocks.getConfig.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  await render(<RemoteProviderAccounts environmentId={REMOTE} name="build box" />);
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  // The host pushes a sign-out while the mount's load is still in flight.
  mocks.configListener?.({
    issues: [],
    providers: [
      provider({ driver: "codex" as never, auth: { status: "unauthenticated" } as never }),
    ],
  } satisfies Partial<ServerConfigUpdatedPayload> as never);
  await expect.element(page.getByText("Signed out")).toBeVisible();
  // The older snapshot arrives late and must not bring "Signed in" back.
  answers[0]!({ providers: [provider({ driver: "codex" as never })] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await expect.element(page.getByText("Signed out")).toBeVisible();
  // Of two overlapping loads, only the later one's answer is shown.
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByRole("button", { name: "Account actions for codex" }).click();
  await vi.waitFor(() => expect(answers).toHaveLength(3));
  answers[2]!({
    providers: [
      provider({ driver: "codex" as never, auth: { status: "unauthenticated" } as never }),
    ],
  });
  answers[1]!({ providers: [provider({ driver: "codex" as never })] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await expect.element(page.getByText("Signed out")).toBeVisible();
});

it("shows the error and the empty state", async () => {
  mocks.getConfig.mockRejectedValueOnce(new Error("The remote disconnected."));
  await render(<RemoteProviderAccounts environmentId={REMOTE} name="build box" />);
  await expect.element(page.getByRole("alert")).toHaveTextContent("The remote disconnected.");
  mocks.getConfig.mockResolvedValueOnce({ providers: [] });
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect.element(page.getByText("No providers are enabled on build box.")).toBeVisible();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});
