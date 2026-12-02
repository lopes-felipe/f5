import { describe, expect, it, vi } from "vitest";
import {
  remoteEnvironmentPaletteActions,
  runRemoteEnvironmentPaletteAction,
  connectFailure,
  environmentActions,
  formatSyncedAt,
  environmentStatusPill,
  environmentVersionLine,
  formatDuration,
  installProgress,
  relativeTime,
} from "./remoteEnvironmentStatus";

const MB = 1024 ** 2;

describe("environment status presentation", () => {
  it("groups statuses into five pills", () => {
    expect(environmentStatusPill({ status: "connected" })).toEqual({
      label: "Connected",
      tone: "success",
    });
    expect(environmentStatusPill({ status: "installing" }).tone).toBe("info");
    expect(environmentStatusPill({ status: "disconnected" }).label).toBe("Offline");
    for (const status of ["update-required", "client-outdated", "refused"] as const)
      expect(environmentStatusPill({ status }).label).toBe("Needs action");
    expect(environmentStatusPill({ status: "error" }).tone).toBe("error");
  });

  it("joins the version line and omits it before the first connect", () => {
    expect(
      environmentVersionLine({
        version: "0.1.14",
        platform: "linux-arm64",
        updateStaged: "0.1.15",
      }),
    ).toBe("v0.1.14 · linux-arm64 · update 0.1.15 staged");
    expect(environmentVersionLine({})).toBeUndefined();
  });

  it("formats relative times and durations", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    expect(relativeTime("2026-12-01T11:59:30Z", now)).toBe("just now");
    expect(relativeTime("2026-12-01T11:00:00Z", now)).toBe("1 h ago");
    expect(relativeTime("2026-11-28T12:00:00Z", now)).toBe("3 d ago");
    expect(relativeTime(undefined, now)).toBeUndefined();
    expect(formatDuration(42)).toBe("42 s");
    expect(formatDuration(3900)).toBe("1 h 5 min");
  });
});

describe("installProgress", () => {
  it("moves from preparing through uploading to verifying", () => {
    expect(installProgress({ status: "connected" }, [])).toBeUndefined();
    expect(installProgress({ status: "installing", bytesTotal: 100 * MB }, [])).toEqual({
      phase: "Preparing",
    });
    expect(
      installProgress({ status: "installing", bytesReceived: 100 * MB, bytesTotal: 100 * MB }, []),
    ).toMatchObject({ phase: "Verifying and starting", fraction: 1 });
  });

  it("derives rate and ETA from recent samples only", () => {
    const row = { status: "installing" as const, bytesReceived: 48 * MB, bytesTotal: 100 * MB };
    expect(
      installProgress(row, [
        { at: 0, bytes: 0 },
        { at: 20_000, bytes: 16 * MB },
        { at: 24_000, bytes: 32 * MB },
        { at: 28_000, bytes: 48 * MB },
      ]),
    ).toEqual({
      phase: "Uploading",
      fraction: 0.48,
      bytes: "48 MB of 100 MB",
      rate: "4.0 MB/s",
      eta: "13 s left",
    });
    expect(installProgress(row, [{ at: 0, bytes: 48 * MB }])).not.toHaveProperty("rate");
  });

  it("keeps a rate on slow links and drops it when the upload stalls", () => {
    const row = { status: "installing" as const, bytesReceived: 32 * MB, bytesTotal: 100 * MB };
    // One 16 MB chunk every 16 s: the 10 s window holds only the newest sample.
    const slow = [
      { at: 0, bytes: 16 * MB },
      { at: 16_000, bytes: 32 * MB },
    ];
    expect(installProgress(row, slow, 20_000)).toMatchObject({ rate: "1.0 MB/s" });
    // No progress for over a minute: no rate or ETA instead of the old ones.
    const stalled = installProgress(row, slow, 90_000);
    expect(stalled).not.toHaveProperty("rate");
    expect(stalled).not.toHaveProperty("eta");
  });
});

describe("environmentActions", () => {
  it("offers one primary action per status", () => {
    expect(environmentActions({ status: "disconnected" }).primary).toBe("connect");
    expect(environmentActions({ status: "installing" }).primary).toBe("cancel");
    expect(environmentActions({ status: "connected" }).primary).toBe("disconnect");
    expect(environmentActions({ status: "update-required" }).primary).toBe("update");
    expect(environmentActions({ status: "refused" }).primary).toBe("retry");
  });

  it("lists only applicable menu entries", () => {
    // A host without a runtime can still be cleaned of staged uploads and layers.
    expect(environmentActions({ status: "disconnected", installed: false }).menu).toEqual([
      "edit",
      "remove",
      "uninstall",
    ]);
    expect(environmentActions({ status: "connected" }).menu).toEqual([
      "edit",
      "update",
      "stop",
      "remove",
      "uninstall",
    ]);
    expect(
      environmentActions({
        status: "refused",
        outcomeClass: "identity",
        pinnedEnvironmentId: "env" as never,
      }).menu,
    ).toContain("forget");
    expect(environmentActions({ status: "installing" }).menu).toEqual([
      "edit",
      "remove",
      "uninstall",
    ]);
  });
});

describe("remoteEnvironmentPaletteActions", () => {
  it("connects offline remotes, disconnects live ones and always offers add and settings", () => {
    const actions = remoteEnvironmentPaletteActions([
      { id: "a", name: "devbox", status: "connected" },
      { id: "b", name: "arm-vm", status: "refused" },
      { id: "c", name: "slow", status: "installing" },
      { id: "d", name: "old", status: "update-required" },
      { id: "e", name: "newer", status: "client-outdated" },
    ]);
    expect(actions.map((action) => action.title)).toEqual([
      "Disconnect from devbox",
      "Connect to arm-vm",
      "Cancel connecting to slow",
      "Update the runtime on old",
      "Add remote",
      "Open Environments settings",
    ]);
    expect(new Set(actions.map((action) => action.value)).size).toBe(actions.length);
  });
});

describe("formatSyncedAt", () => {
  it("adds the date when the sync was not today", () => {
    const now = new Date(2026, 11, 2, 15, 0);
    const today = formatSyncedAt(new Date(2026, 11, 2, 14, 2).toISOString(), now);
    expect(today).not.toMatch(/Dec/u);
    expect(formatSyncedAt(new Date(2026, 10, 28, 14, 2).toISOString(), now)).toMatch(/28/u);
    expect(formatSyncedAt("garbage", now)).toBe("unknown");
  });
});

describe("runRemoteEnvironmentPaletteAction", () => {
  const setup = () => {
    const deps = {
      connect: vi.fn(async (id: string) => [{ id, status: "connected" as const }]),
      disconnect: vi.fn(async () => []),
      openSettings: vi.fn(async () => undefined),
      openAddRemote: vi.fn(),
      toastError: vi.fn(),
    };
    const actions = remoteEnvironmentPaletteActions([
      { id: "a", name: "devbox", status: "disconnected" },
      { id: "b", name: "live", status: "connected" },
      { id: "c", name: "slow", status: "connecting" },
      { id: "d", name: "old", status: "update-required" },
    ]);
    const find = (value: string) => actions.find((action) => action.value === value)!;
    return { deps, find };
  };

  it("toasts a connect that resolves with a failed row", async () => {
    const { deps, find } = setup();
    deps.connect.mockResolvedValueOnce([
      { id: "a", status: "refused" as never, reason: "Host key changed." } as never,
    ]);
    await runRemoteEnvironmentPaletteAction(find("action:remote-connect:a"), deps);
    expect(deps.toastError).toHaveBeenCalledWith(
      "Could not connect to devbox",
      "Host key changed.",
    );
    deps.toastError.mockClear();
    await runRemoteEnvironmentPaletteAction(find("action:remote-connect:a"), deps);
    expect(deps.toastError).not.toHaveBeenCalled();
  });

  it("toasts a rejected request with the right verb", async () => {
    const { deps, find } = setup();
    deps.disconnect.mockRejectedValue(new Error("Socket closed."));
    await runRemoteEnvironmentPaletteAction(find("action:remote-disconnect:b"), deps);
    expect(deps.toastError).toHaveBeenCalledWith(
      "Could not disconnect from live",
      "Socket closed.",
    );
    await runRemoteEnvironmentPaletteAction(find("action:remote-cancel:c"), deps);
    expect(deps.toastError).toHaveBeenLastCalledWith(
      "Could not cancel connecting to slow",
      "Socket closed.",
    );
  });

  it("opens Settings for updates and settings, and the dialog for add", async () => {
    const { deps, find } = setup();
    await runRemoteEnvironmentPaletteAction(find("action:remote-update:d"), deps);
    await runRemoteEnvironmentPaletteAction(find("action:remote-settings"), deps);
    await runRemoteEnvironmentPaletteAction(find("action:remote-add"), deps);
    expect(deps.openSettings).toHaveBeenCalledTimes(2);
    expect(deps.openAddRemote).toHaveBeenCalledTimes(1);
    expect(deps.connect).not.toHaveBeenCalled();
    expect(deps.disconnect).not.toHaveBeenCalled();
  });
});

describe("connectFailure", () => {
  it("reads failures from the returned rows and ignores success and cancellation", () => {
    const rows = [
      { id: "a", status: "connected" as const },
      { id: "b", status: "refused" as const, reason: "Host key changed." },
      { id: "c", status: "update-required" as const },
      { id: "d", status: "disconnected" as const },
    ];
    expect(connectFailure(rows, "a")).toBeUndefined();
    expect(connectFailure(rows, "b")).toBe("Host key changed.");
    expect(connectFailure(rows, "c")).toBe("The remote could not connect.");
    expect(connectFailure(rows, "d")).toBeUndefined();
    expect(connectFailure(rows, "z")).toBe("The remote is no longer configured.");
  });
});
