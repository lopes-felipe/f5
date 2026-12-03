import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixtures from "../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";
import type { Detail } from "./model";

const files = vi.hoisted(() => new Map<string, unknown>());
const wiped = vi.hoisted(() => [] as (string | undefined)[]);
vi.mock("./cacheFiles", () => ({
  readCacheFile: async (serverId: string, name: string) => files.get(serverId + "/" + name) ?? null,
  writeCacheFile: async (serverId: string, name: string, value: unknown) => {
    files.set(serverId + "/" + name, JSON.parse(JSON.stringify(value)));
  },
  wipeCache: async (serverId?: string) => {
    wiped.push(serverId);
  },
}));
const { initialModel, useMobileModel } = await import("./model");
const {
  CACHED_MESSAGES,
  decodeCachedSnapshot,
  installSnapshotCache,
  restoreSnapshot,
  snapshotForCache,
} = await import("./snapshotCache");

const shell = {
  snapshotSequence: 1,
  backendIncarnation: "incarnation",
  projects: [{ id: "project-fixture", name: "F5" }],
  threads: fixtures.methods.getThreadShells.response.threads,
} as never as NonNullable<typeof initialModel.shell>;
const tail = fixtures.methods.getThreadTail.response as Record<string, unknown>;
const server = { serverId: "server-a", deviceId: "device-a" } as never;
const threadId = shell.threads[0]!.id;

beforeEach(async () => {
  vi.useFakeTimers();
  useMobileModel.setState(initialModel, true);
  // Let the previous test's queued cache work finish before starting clean.
  await vi.advanceTimersByTimeAsync(0);
  files.clear();
  wiped.length = 0;
});
afterEach(() => vi.useRealTimers());

function detailWith(count: number): Detail {
  return {
    ...tail,
    cursor: "c",
    messages: Array.from({ length: count }, (_, index) => ({
      messageId: "m" + index,
      role: "assistant",
      text: "message " + index,
      streaming: false,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
    })),
  } as never;
}

it("keeps the newest messages without pending requests and round-trips", () => {
  const snapshot = snapshotForCache(
    { server, shell, details: new Map([[threadId, detailWith(80)]]) },
    new Date("2026-12-01T12:00:00Z"),
  )!;
  const [, detail] = snapshot.details[0]!;
  expect(detail.messages).toHaveLength(CACHED_MESSAGES);
  expect(detail.messages[0]!.messageId).toBe("m30");
  expect(detail.hasOlderMessages).toBe(true);
  expect(detail.approvals).toEqual([]);
  expect(detail.cursor).toBeNull();
  const restored = decodeCachedSnapshot(JSON.parse(JSON.stringify(snapshot)), server);
  expect(restored?.details[0]?.[1].messages).toHaveLength(CACHED_MESSAGES);
  expect(
    decodeCachedSnapshot(JSON.parse(JSON.stringify(snapshot)), {
      serverId: "server-b",
      deviceId: "device-a",
    }),
  ).toBeNull();
  expect(decodeCachedSnapshot({ version: 2 }, server)).toBeNull();
  // Pairing the same host again doesn't bring back the old pairing's copy.
  expect(
    decodeCachedSnapshot(JSON.parse(JSON.stringify(snapshot)), {
      serverId: "server-a",
      deviceId: "device-new",
    }),
  ).toBeNull();
});

it("keeps threads cached earlier that are no longer in memory", () => {
  const first = shell.threads[0]!;
  const second = { ...first, id: "thread-second" } as typeof first;
  const both = { ...shell, threads: [first, second] };
  const earlier = snapshotForCache(
    { server, shell: both, details: new Map([[second.id, detailWith(2)]]) },
    new Date(),
  )!;
  const next = snapshotForCache(
    { server, shell: both, details: new Map([[first.id, detailWith(1)]]) },
    new Date(),
    earlier.details,
  )!;
  expect(next.details.map(([id]) => id).toSorted()).toEqual([first.id, second.id].toSorted());
});

it("never writes a snapshot queued before a wipe", async () => {
  installSnapshotCache();
  useMobileModel.setState({ server, shell, details: new Map([[threadId, detailWith(3)]]) });
  useMobileModel.setState({ status: "ready", refreshing: false });
  useMobileModel.setState({ status: "revoked" });
  useMobileModel.setState({ status: "ready" });
  await vi.advanceTimersByTimeAsync(2100);
  expect(wiped).toEqual(["server-a"]);
  expect(files.has("server-a/snapshot.json")).toBe(false);
});

it("restores the next host's copy after forgetting the active one", async () => {
  installSnapshotCache();
  const other = { serverId: "server-b", deviceId: "device-b" } as never;
  files.set("server-b/snapshot.json", {
    version: 1,
    serverId: "server-b",
    deviceId: "device-b",
    savedAt: "2026-12-01T00:00:00Z",
    shell,
    details: [],
  });
  useMobileModel.setState({ server, servers: [server, other] });
  useMobileModel.setState({ ...initialModel, server: other, servers: [other] }, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(wiped).toEqual(["server-a"]);
  expect(useMobileModel.getState().shell?.threads).toHaveLength(shell.threads.length);
});

it("writes after the phone settles, restores offline, and wipes when pairing ends", async () => {
  installSnapshotCache();
  useMobileModel.setState({ server, shell, details: new Map([[threadId, detailWith(3)]]) });
  useMobileModel.setState({ status: "ready", refreshing: false });
  await vi.advanceTimersByTimeAsync(2100);
  expect(files.has("server-a/snapshot.json")).toBe(true);

  useMobileModel.setState({ ...initialModel, server }, true);
  await restoreSnapshot("server-a");
  expect(useMobileModel.getState().shell?.threads).toHaveLength(shell.threads.length);
  expect(useMobileModel.getState().cachedAt).not.toBeNull();

  useMobileModel.setState({ status: "ready" });
  expect(useMobileModel.getState().cachedAt).toBeNull();

  useMobileModel.setState({ status: "revoked" });
  await vi.advanceTimersByTimeAsync(0);
  expect(wiped).toEqual(["server-a"]);
  useMobileModel.setState({ server: null });
  await vi.advanceTimersByTimeAsync(0);
  expect(wiped).toEqual(["server-a", "server-a"]);
});

it("keeps a saved host's copy when switching hosts and restores the next one", async () => {
  installSnapshotCache();
  const other = { serverId: "server-b", deviceId: "device-b" } as never;
  useMobileModel.setState({ server, servers: [server, other], shell });
  useMobileModel.setState({ status: "ready", refreshing: false });
  await vi.advanceTimersByTimeAsync(2100);
  useMobileModel.setState({ ...initialModel, server: other, servers: [other, server] }, true);
  useMobileModel.setState({ ...initialModel, server, servers: [server, other] }, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(wiped).toEqual([]);
  expect(useMobileModel.getState().shell?.threads).toHaveLength(shell.threads.length);
});

it("never replaces live data with the cache", async () => {
  files.set("server-a/snapshot.json", {
    version: 1,
    serverId: "server-a",
    deviceId: "device-a",
    savedAt: "2026-12-01T00:00:00Z",
    shell,
    details: [],
  });
  const live = { ...shell, threads: [] };
  useMobileModel.setState({ server, shell: live }, false);
  await restoreSnapshot("server-a");
  expect(useMobileModel.getState().shell).toBe(live);
  expect(useMobileModel.getState().cachedAt).toBeNull();
});
