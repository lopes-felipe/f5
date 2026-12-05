import "../../index.css";
import { ProviderInstanceId, type ProviderAccountEvent } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

type AccountEvent = typeof ProviderAccountEvent.Type;
const REMOTE = "a".repeat(32);
const mocks = vi.hoisted(() => ({
  loginStart: vi.fn(),
  cancel: vi.fn(async (_input: unknown) => {}),
  logout: vi.fn(),
  accountStatus: vi.fn(async (_input: unknown) => ({ status: "authenticated" })),
  refreshProfiles: vi.fn(async () => {}),
  forward: vi.fn(),
  close: vi.fn(async (_environmentId: string, _port: number) => {}),
  listeners: new Set<{
    environmentId: string | undefined;
    listener: (event: never) => void;
    onOwnerLost?: (() => void) | undefined;
  }>(),
}));
function emit(event: AccountEvent) {
  // A copy: a listener may unsubscribe itself while handling the event.
  for (const { listener } of Array.from(mocks.listeners)) listener(event as never);
}
vi.mock("../../nativeApi", async (importOriginal) => {
  const api = {
    profiles: {
      loginStart: mocks.loginStart,
      cancel: mocks.cancel,
      input: vi.fn(async () => {}),
      logout: mocks.logout,
      accountStatus: mocks.accountStatus,
    },
  };
  return {
    ...(await importOriginal<typeof import("../../nativeApi")>()),
    readNativeApi: () => api,
  };
});
vi.mock("../../profileState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../profileState")>()),
  refreshProfiles: mocks.refreshProfiles,
}));
vi.mock("../../wsNativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../wsNativeApi")>()),
  onProviderAccountEvent: (
    listener: (event: never) => void,
    environmentId?: string,
    onOwnerLost?: () => void,
  ) => {
    const entry = { environmentId, listener, onOwnerLost };
    mocks.listeners.add(entry);
    return () => mocks.listeners.delete(entry);
  },
}));
vi.mock("../../remotePreview", () => ({
  forwardCallbackPort: mocks.forward,
  closeCallbackForward: mocks.close,
}));

const { ProviderAccountPanel } = await import("./ProviderAccountPanel");
const { heldSignInCallbacks } = await import("../../remoteSignInForward");
const instanceId = ProviderInstanceId.makeUnsafe("codex");
const FORWARD = { remotePort: 1455, localPort: 1455, localUrl: "http://127.0.0.1:1455" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  mocks.loginStart.mockReset().mockResolvedValue({ handle: "login-1", callbackPort: 1455 });
  mocks.forward.mockReset().mockResolvedValue(FORWARD);
  mocks.logout.mockReset().mockResolvedValue({ handle: "logout-1" });
  mocks.close.mockClear();
  mocks.cancel.mockClear();
  mocks.accountStatus.mockClear();
  mocks.refreshProfiles.mockClear();
});
afterEach(() => {
  document.body.innerHTML = "";
  // Every test ends its logins, so no forward may outlive it.
  expect(heldSignInCallbacks()).toEqual([]);
});

it("signs in on the remote and holds the callback forward until the login exits", async () => {
  await render(
    <ProviderAccountPanel instanceId={instanceId} environmentId={REMOTE} driver="codex" />,
  );
  expect([...mocks.listeners].map((entry) => entry.environmentId)).toContain(REMOTE);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await vi.waitFor(() =>
    expect(mocks.loginStart).toHaveBeenCalledWith({ instanceId, environmentId: REMOTE }),
  );
  await vi.waitFor(() => expect(mocks.forward).toHaveBeenCalledWith(REMOTE, 1455));
  expect(mocks.close).not.toHaveBeenCalled();
  emit({ handle: "login-1", instanceId, type: "exited", data: "0" });
  await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledWith(REMOTE, 1455));
});

it("ends the sign-in and frees the forward when the host's socket is replaced", async () => {
  const onLoginFinished = vi.fn();
  await render(
    <ProviderAccountPanel
      instanceId={instanceId}
      environmentId={REMOTE}
      driver="codex"
      onLoginFinished={onLoginFinished}
    />,
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await vi.waitFor(() => expect(mocks.forward).toHaveBeenCalledWith(REMOTE, 1455));
  await expect.element(page.getByText("Signing in")).toBeVisible();
  // The host cancels the login with the old socket; its exit never reaches this computer.
  for (const { onOwnerLost } of Array.from(mocks.listeners)) onOwnerLost?.();
  await expect.element(page.getByText(/connection to this host dropped/)).toBeVisible();
  await expect.element(page.getByText("Signing in")).not.toBeInTheDocument();
  expect(onLoginFinished).toHaveBeenCalledWith(false);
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
  expect(mocks.close).not.toHaveBeenCalled();
});

it("closes the forward once it opens when the login exited meanwhile, reporting it once", async () => {
  const forward = deferred<typeof FORWARD>();
  mocks.forward.mockReturnValue(forward.promise);
  const finished = vi.fn();
  await render(
    <ProviderAccountPanel
      instanceId={instanceId}
      environmentId={REMOTE}
      driver="codex"
      onLoginFinished={finished}
    />,
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await vi.waitFor(() => expect(mocks.forward).toHaveBeenCalled());
  emit({ handle: "login-1", instanceId, type: "exited", data: "0" });
  expect(finished).toHaveBeenCalledExactlyOnceWith(true);
  expect(mocks.close).not.toHaveBeenCalled();
  forward.resolve(FORWARD);
  await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledWith(REMOTE, 1455));
  expect(finished).toHaveBeenCalledOnce();
  await expect.element(page.getByText("Signing in")).not.toBeInTheDocument();
});

it("cancels the login when the dialog closes while the forward opens, then frees the port", async () => {
  const forward = deferred<typeof FORWARD>();
  mocks.forward.mockReturnValue(forward.promise);
  const screen = await render(
    <ProviderAccountPanel
      instanceId={instanceId}
      environmentId={REMOTE}
      driver="codex"
      cancelOnUnmount
    />,
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await vi.waitFor(() => expect(mocks.forward).toHaveBeenCalled());
  await screen.unmount();
  expect(mocks.cancel).toHaveBeenCalledWith({ handle: "login-1", environmentId: REMOTE });
  forward.resolve(FORWARD);
  // The panel is gone, but the forward still follows the login it belongs to.
  emit({ handle: "login-1", instanceId, type: "exited", data: "130" });
  await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledWith(REMOTE, 1455));
});

it("cancels a remote login that started after its panel closed, without forwarding", async () => {
  const started = deferred<{ handle: string; callbackPort: number }>();
  mocks.loginStart.mockReturnValue(started.promise);
  const screen = await render(
    <ProviderAccountPanel instanceId={instanceId} environmentId={REMOTE} driver="codex" />,
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await vi.waitFor(() => expect(mocks.loginStart).toHaveBeenCalled());
  await screen.unmount();
  started.resolve({ handle: "login-1", callbackPort: 1455 });
  await vi.waitFor(() =>
    expect(mocks.cancel).toHaveBeenCalledWith({ handle: "login-1", environmentId: REMOTE }),
  );
  expect(mocks.forward).not.toHaveBeenCalled();
});

it("refuses Codex browser sign-in on a runtime that does not report the callback port", async () => {
  mocks.loginStart.mockResolvedValue({ handle: "login-1" });
  await render(
    <ProviderAccountPanel instanceId={instanceId} environmentId={REMOTE} driver="codex" />,
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.element(page.getByText(/needs a newer F5 runtime there/)).toBeVisible();
  expect(mocks.cancel).toHaveBeenCalledWith({ handle: "login-1", environmentId: REMOTE });
  expect(mocks.forward).not.toHaveBeenCalled();
});

it("refuses Antigravity's Google sign-in on a remote but keeps API-key Connect", async () => {
  const antigravity = ProviderInstanceId.makeUnsafe("antigravity");
  const screen = await render(
    <ProviderAccountPanel
      instanceId={antigravity}
      environmentId={REMOTE}
      driver="antigravity"
      authType="google"
    />,
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.element(page.getByText(/Use a Gemini API key for Antigravity/)).toBeVisible();
  // Refused before the login starts, so nothing hangs on the host.
  expect(mocks.loginStart).not.toHaveBeenCalled();
  await screen.rerender(
    <ProviderAccountPanel
      instanceId={antigravity}
      environmentId={REMOTE}
      driver="antigravity"
      authType="gemini-api-key"
    />,
  );
  mocks.loginStart.mockResolvedValue({ handle: "login-1" });
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await vi.waitFor(() =>
    expect(mocks.loginStart).toHaveBeenCalledWith({
      instanceId: antigravity,
      environmentId: REMOTE,
    }),
  );
  emit({ handle: "login-1", instanceId: antigravity, type: "exited", data: "0" });
});

it("keeps device-code sign-in on such a runtime", async () => {
  mocks.loginStart.mockResolvedValue({ handle: "login-1" });
  await render(
    <ProviderAccountPanel instanceId={instanceId} environmentId={REMOTE} driver="codex" />,
  );
  await page.getByRole("button", { name: "Use device code" }).click();
  await vi.waitFor(() =>
    expect(mocks.loginStart).toHaveBeenCalledWith({
      instanceId,
      method: "device-code",
      environmentId: REMOTE,
    }),
  );
  await expect.element(page.getByText("Signing in")).toBeVisible();
  expect(mocks.cancel).not.toHaveBeenCalled();
  emit({ handle: "login-1", instanceId, type: "exited", data: "0" });
});

it("reports account changes after sign-out and Recheck without touching local profiles", async () => {
  const changed = vi.fn();
  const finished = vi.fn();
  await render(
    <ProviderAccountPanel
      instanceId={instanceId}
      environmentId={REMOTE}
      driver="codex"
      status="authenticated"
      onLoginFinished={finished}
      onAccountChanged={changed}
    />,
  );
  await expect
    .element(page.getByRole("button", { name: "Sign in", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Sign out" }).click();
  await vi.waitFor(() =>
    expect(mocks.logout).toHaveBeenCalledWith({ instanceId, environmentId: REMOTE }),
  );
  await expect.element(page.getByText("Signing in")).toBeVisible();
  emit({ handle: "logout-1", instanceId, type: "exited", data: "0" });
  expect(changed).toHaveBeenCalledOnce();
  // A sign-out is not a sign-in: nothing resends a message for it.
  expect(finished).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Recheck" }).click();
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  expect(mocks.accountStatus).toHaveBeenCalledWith({ instanceId, environmentId: REMOTE });
  expect(mocks.refreshProfiles).not.toHaveBeenCalled();
});

it("keeps local sign-in unchanged and never forwards", async () => {
  await render(<ProviderAccountPanel instanceId={instanceId} driver="codex" />);
  expect([...mocks.listeners].map((entry) => entry.environmentId)).toEqual([undefined]);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await vi.waitFor(() => expect(mocks.loginStart).toHaveBeenCalledWith({ instanceId }));
  expect(mocks.forward).not.toHaveBeenCalled();
  emit({ handle: "login-1", instanceId, type: "exited", data: "0" });
});
