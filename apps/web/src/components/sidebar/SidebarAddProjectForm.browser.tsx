import type { RemoteEnvironmentRecord, RemoteEnvironmentView } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { renderHook } from "vitest-browser-react";

const state = vi.hoisted(() => ({
  rows: [] as readonly RemoteEnvironmentView[],
  onSaved: undefined as ((row: RemoteEnvironmentRecord) => void) | undefined,
}));
vi.mock("../../remoteEnvironments", () => ({
  useRemoteEnvironments: () => ({ enabled: true, rows: state.rows }),
  remoteEnvironmentRequest: vi.fn(),
}));
vi.mock("../RemoteEnvironmentDialogHost", () => ({
  openAddRemoteDialog: (onSaved: (row: RemoteEnvironmentRecord) => void) => {
    state.onSaved = onSaved;
  },
}));
vi.mock("../../nativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../nativeApi")>()),
  readNativeApi: () => undefined,
}));

const { AWAIT_REMOTE_MS, useAddProject } = await import("./SidebarAddProjectForm");

const record = (id: string) =>
  ({ id, name: id, routes: [{ kind: "ssh", host: id }] }) as unknown as RemoteEnvironmentRecord;
const view = (id: string): RemoteEnvironmentView => ({
  id,
  name: id,
  routes: [{ kind: "ssh", host: id }],
  status: "disconnected",
});

const renderAddProject = () =>
  renderHook(() =>
    useAddProject({
      projects: [],
      onProjectAdded: async () => undefined,
      onExistingProject: () => undefined,
    }),
  );

afterEach(() => {
  state.rows = [];
  state.onSaved = undefined;
  vi.useRealTimers();
});

it("selects a remote saved from Add remote before its row arrives", async () => {
  const hook = await renderAddProject();
  await hook.act(() => hook.result.current.setEnvironmentId("add"));
  expect(state.onSaved).toBeDefined();
  await hook.act(() => state.onSaved?.(record("new-remote")));
  expect(hook.result.current.environmentId).toBe("new-remote");
  state.rows = [view("new-remote")];
  await hook.rerender();
  expect(hook.result.current.environmentId).toBe("new-remote");
});

it("falls back to this computer when the saved remote never arrives", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const hook = await renderAddProject();
  await hook.act(() => hook.result.current.setEnvironmentId("add"));
  await hook.act(() => state.onSaved?.(record("deleted-remote")));
  expect(hook.result.current.environmentId).toBe("deleted-remote");
  await hook.act(() => vi.advanceTimersByTime(AWAIT_REMOTE_MS));
  expect(hook.result.current.environmentId).toBe("local");
});

it("drops a selected remote that is removed later", async () => {
  state.rows = [view("devbox")];
  const hook = await renderAddProject();
  await hook.act(() => hook.result.current.setEnvironmentId("devbox"));
  expect(hook.result.current.environmentId).toBe("devbox");
  state.rows = [];
  await hook.rerender();
  expect(hook.result.current.environmentId).toBe("local");
});
