import type { RemoteEnvironmentView } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { renderHook } from "vitest-browser-react";

const retain = vi.hoisted(() =>
  vi.fn<(id: string) => { ready: Promise<void>; release: () => void }>(),
);
vi.mock("../wsNativeApi", () => ({ retainRemoteEnvironment: retain }));

const { useRemoteThreadConnection } = await import("./useRemoteThreadConnection");

const ID = "a".repeat(32);
type Props = { status: RemoteEnvironmentView["status"] | undefined; offline: boolean };

afterEach(() => retain.mockReset());

it("reports a failed retain and retries from the card", async () => {
  const release = vi.fn();
  retain.mockReturnValueOnce({ ready: Promise.reject(new Error("Host down.")), release });
  retain.mockReturnValue({ ready: new Promise(() => {}), release: vi.fn() });
  const hook = await renderHook(() =>
    useRemoteThreadConnection({ environmentId: ID, status: "error", offline: false }),
  );
  await vi.waitFor(() => expect(hook.result.current.error).toBe("Host down."));
  await hook.act(() => hook.result.current.retry());
  expect(retain).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(1);
  expect(hook.result.current.error).toBeNull();
});

it("retries once when the remote connects from another surface", async () => {
  retain.mockReturnValue({ ready: new Promise(() => {}), release: vi.fn() });
  const hook = await renderHook(
    (props?: Props) =>
      useRemoteThreadConnection({
        environmentId: ID,
        status: props?.status,
        offline: props?.offline ?? true,
      }),
    { initialProps: { status: "disconnected", offline: true } },
  );
  expect(retain).toHaveBeenCalledTimes(1);
  await hook.rerender({ status: "connecting", offline: true });
  expect(retain).toHaveBeenCalledTimes(1);
  await hook.rerender({ status: "connected", offline: true });
  await vi.waitFor(() => expect(retain).toHaveBeenCalledTimes(2));
  // Staying connected does not keep retrying.
  await hook.rerender({ status: "connected", offline: true });
  expect(retain).toHaveBeenCalledTimes(2);
});

it("leaves a live thread alone when the remote reconnects", async () => {
  retain.mockReturnValue({ ready: new Promise(() => {}), release: vi.fn() });
  const hook = await renderHook(
    (props?: Props) =>
      useRemoteThreadConnection({
        environmentId: ID,
        status: props?.status,
        offline: props?.offline ?? false,
      }),
    { initialProps: { status: "connecting", offline: false } },
  );
  await hook.rerender({ status: "connected", offline: false });
  expect(retain).toHaveBeenCalledTimes(1);
});

it("does nothing for this computer", async () => {
  await renderHook(() =>
    useRemoteThreadConnection({ environmentId: "local", status: undefined, offline: false }),
  );
  expect(retain).not.toHaveBeenCalled();
});
