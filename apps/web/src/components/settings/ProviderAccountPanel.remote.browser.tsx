import "../../index.css";
import { ProviderInstanceId, type ProviderAccountEvent } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const REMOTE = "a".repeat(32);
const mocks = vi.hoisted(() => ({
  loginStart: vi.fn(),
  cancel: vi.fn(async (_input: unknown) => {}),
  forward: vi.fn(),
  close: vi.fn(async () => {}),
  subscribedTo: undefined as string | undefined,
  listener: null as null | ((event: typeof ProviderAccountEvent.Type) => void),
}));
vi.mock("../../nativeApi", async (importOriginal) => {
  const api = {
    profiles: {
      loginStart: mocks.loginStart,
      cancel: mocks.cancel,
      input: vi.fn(async () => {}),
      logout: vi.fn(),
      accountStatus: vi.fn(),
    },
  };
  return {
    ...(await importOriginal<typeof import("../../nativeApi")>()),
    readNativeApi: () => api,
  };
});
vi.mock("../../wsNativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../wsNativeApi")>()),
  onProviderAccountEvent: (
    listener: (event: typeof ProviderAccountEvent.Type) => void,
    environmentId?: string,
  ) => {
    mocks.listener = listener;
    mocks.subscribedTo = environmentId;
    return () => {
      if (mocks.listener === listener) mocks.listener = null;
    };
  },
}));
vi.mock("../../remotePreview", () => ({
  forwardCallbackPort: mocks.forward,
  closeRemoteForward: mocks.close,
}));

const { ProviderAccountPanel } = await import("./ProviderAccountPanel");
const instanceId = ProviderInstanceId.makeUnsafe("codex");

beforeEach(() => {
  mocks.loginStart.mockReset().mockResolvedValue({ handle: "login-1", callbackPort: 1455 });
  mocks.forward.mockReset().mockResolvedValue({
    remotePort: 1455,
    localPort: 1455,
    localUrl: "http://127.0.0.1:1455",
  });
  mocks.close.mockClear();
  mocks.cancel.mockClear();
});
afterEach(() => {
  document.body.innerHTML = "";
});

it("signs in on the remote and holds the callback forward until the login exits", async () => {
  await render(
    <ProviderAccountPanel instanceId={instanceId} environmentId={REMOTE} driver="codex" />,
  );
  expect(mocks.subscribedTo).toBe(REMOTE);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await vi.waitFor(() =>
    expect(mocks.loginStart).toHaveBeenCalledWith({ instanceId, environmentId: REMOTE }),
  );
  await vi.waitFor(() => expect(mocks.forward).toHaveBeenCalledWith(REMOTE, 1455));
  expect(mocks.close).not.toHaveBeenCalled();
  mocks.listener?.({ handle: "login-1", instanceId, type: "exited", data: "0" });
  await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledWith(REMOTE, 1455));
});

it("cancels the remote login when the callback port is busy on this computer", async () => {
  mocks.forward.mockRejectedValue(
    new Error("Port 1455 on this computer is in use or could not be forwarded."),
  );
  await render(
    <ProviderAccountPanel instanceId={instanceId} environmentId={REMOTE} driver="codex" />,
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect
    .element(page.getByText(/in use or could not be forwarded\. Free port 1455/))
    .toBeVisible();
  expect(mocks.cancel).toHaveBeenCalledWith({ handle: "login-1", environmentId: REMOTE });
});

it("keeps local sign-in unchanged and never forwards", async () => {
  await render(<ProviderAccountPanel instanceId={instanceId} driver="codex" />);
  expect(mocks.subscribedTo).toBeUndefined();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await vi.waitFor(() => expect(mocks.loginStart).toHaveBeenCalledWith({ instanceId }));
  expect(mocks.forward).not.toHaveBeenCalled();
});
